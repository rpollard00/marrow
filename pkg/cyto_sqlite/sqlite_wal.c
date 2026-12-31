#include <sqlite3.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <pthread.h>

#define BP_SQL_MAX_DBS   64u
#define BP_SQL_MAX_STMTS 512u
#define BP_SQL_SLOT_BITS 10u
#define BP_SQL_SLOT_MASK ((1u << BP_SQL_SLOT_BITS) - 1u)

_Static_assert(BP_SQL_MAX_STMTS <= BP_SQL_SLOT_MASK && BP_SQL_MAX_DBS <= BP_SQL_SLOT_MASK,
    "SQLite handle indices must fit their reserved bits");

typedef struct BpDbSlot {
    sqlite3 *db;
    uint64_t handle;
    bool active;
    int has_tx_owner;
    pthread_t tx_owner;
} BpDbSlot;

typedef struct BpStmtSlot {
    sqlite3_stmt *stmt;
    uint64_t handle;
    uint64_t db_handle;
    int terminal;
} BpStmtSlot;

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_idle = PTHREAD_COND_INITIALIZER;
static BpDbSlot g_dbs[BP_SQL_MAX_DBS];
static BpStmtSlot g_stmts[BP_SQL_MAX_STMTS];
static uint64_t g_next_gen = 1u;
static uint64_t g_next_savepoint_id = 1u;

static _Thread_local struct {
    uint64_t db_handle;
    char msg[512];
} g_error;

/* Called under g_mu. Never reissue a handle, even on generation exhaustion. */
static uint64_t make_handle(size_t idx) {
    if (g_next_gen > (UINT64_MAX >> BP_SQL_SLOT_BITS)) return 0;
    return (g_next_gen++ << BP_SQL_SLOT_BITS) | (idx + 1u);
}

static size_t handle_index(uint64_t handle) {
    return (size_t)(handle & BP_SQL_SLOT_MASK) - 1u;
}

static void save_message(uint64_t db_h, const char *msg) {
    size_t n = strlen(msg);
    if (n >= sizeof(g_error.msg)) n = sizeof(g_error.msg) - 1u;
    memcpy(g_error.msg, msg, n);
    g_error.msg[n] = '\0';
    g_error.db_handle = db_h;
}

static int save_error(uint64_t db_h, sqlite3 *db, int rc) {
    const char *msg = db && sqlite3_errcode(db) == rc
        ? sqlite3_errmsg(db) : sqlite3_errstr(rc);
    save_message(db_h, msg ? msg : "SQLite operation failed");
    return rc;
}

/* Reserve a connection for one call. Waits release the registry mutex so
 * other connections can proceed, including those holding a SQLite file lock. */
static BpDbSlot *acquire_db(uint64_t db_h) {
    g_error.msg[0] = '\0';
    size_t idx = handle_index(db_h);
    if (idx >= BP_SQL_MAX_DBS) return NULL;

    BpDbSlot *slot = &g_dbs[idx];
    pthread_mutex_lock(&g_mu);
    while (slot->handle == db_h && slot->active) pthread_cond_wait(&g_idle, &g_mu);
    bool found = slot->handle == db_h;
    if (found) slot->active = true;
    pthread_mutex_unlock(&g_mu);
    return found ? slot : NULL;
}

static void release_db(uint64_t db_h) {
    pthread_mutex_lock(&g_mu);
    g_dbs[handle_index(db_h)].active = false;
    pthread_cond_broadcast(&g_idle);
    pthread_mutex_unlock(&g_mu);
}

/* Called while the connection slot is reserved by the current thread. */
static void update_transaction_owner(BpDbSlot *slot) {
    if (sqlite3_get_autocommit(slot->db) != 0) {
        slot->has_tx_owner = 0;
    } else if (!slot->has_tx_owner) {
        slot->has_tx_owner = 1;
        slot->tx_owner = pthread_self();
    }
}

static BpStmtSlot *acquire_stmt(uint64_t stmt_h) {
    g_error.msg[0] = '\0';
    size_t idx = handle_index(stmt_h);
    if (idx >= BP_SQL_MAX_STMTS) return NULL;

    BpStmtSlot *slot = &g_stmts[idx];
    pthread_mutex_lock(&g_mu);
    uint64_t db_h = slot->handle == stmt_h ? slot->db_handle : 0;
    pthread_mutex_unlock(&g_mu);
    if (!acquire_db(db_h)) return NULL;

    /* The statement may have been finalized while we waited for its DB. */
    pthread_mutex_lock(&g_mu);
    bool found = slot->handle == stmt_h;
    pthread_mutex_unlock(&g_mu);
    if (!found) release_db(db_h);
    return found ? slot : NULL;
}

static int finish_stmt(BpStmtSlot *slot, int rc) {
    if (rc != SQLITE_OK && rc != SQLITE_ROW && rc != SQLITE_DONE) {
        save_error(slot->db_handle, sqlite3_db_handle(slot->stmt), rc);
    }
    release_db(slot->db_handle);
    return rc;
}

static int check_wal(void *result, int cols, char **values, char **names) {
    (void)names;
    *(bool *)result = cols == 1 && values[0] && sqlite3_stricmp(values[0], "wal") == 0;
    return 0;
}

/* flags: bit 0 = read_only, bit 1 = synchronous_full */
uint64_t bp_sql_open(const uint8_t *path, size_t path_len, uint32_t flags, int32_t *out_rc) {
    g_error.msg[0] = '\0';
    if (out_rc) *out_rc = SQLITE_OK;
    if (!path || path_len == 0 || path_len > 4095) {
        if (out_rc) *out_rc = save_error(0, NULL, SQLITE_MISUSE);
        return 0;
    }
    if (memchr(path, 0, path_len)) {
        save_message(0, "database path contains a NUL byte");
        if (out_rc) *out_rc = SQLITE_MISUSE;
        return 0;
    }
    char cpath[4096];
    memcpy(cpath, path, path_len);
    cpath[path_len] = '\0';

    bool read_only = (flags & 1u) != 0;
    int open_flags = read_only ? SQLITE_OPEN_READONLY : SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE;
    sqlite3 *db = NULL;
    int rc = sqlite3_open_v2(cpath, &db, open_flags | SQLITE_OPEN_FULLMUTEX, NULL);
    if (rc != SQLITE_OK) goto fail;

    rc = sqlite3_busy_timeout(db, 5000);
    if (rc != SQLITE_OK) goto fail;
    int foreign_keys = 0;
    rc = sqlite3_db_config(db, SQLITE_DBCONFIG_ENABLE_FKEY, 1, &foreign_keys);
    if (rc != SQLITE_OK) goto fail;
    if (!foreign_keys) {
        save_message(0, "SQLite did not enable foreign keys for the database");
        rc = SQLITE_ERROR;
        goto close;
    }

    if (read_only) {
        rc = sqlite3_exec(db, "PRAGMA query_only=ON;", NULL, NULL, NULL);
    } else {
        const char *filename = sqlite3_db_filename(db, "main");
        if (filename && filename[0]) {
            bool wal = false;
            rc = sqlite3_exec(db, "PRAGMA journal_mode=WAL;", check_wal, &wal, NULL);
            if (rc != SQLITE_OK) goto fail;
            if (!wal) {
                save_message(0, "SQLite did not enable WAL for the database");
                rc = SQLITE_ERROR;
                goto close;
            }
        }
        const char *pragmas = (flags & 2u)
            ? "PRAGMA synchronous=FULL; PRAGMA temp_store=MEMORY; PRAGMA wal_autocheckpoint=1000;"
            : "PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY; PRAGMA wal_autocheckpoint=1000;";
        rc = sqlite3_exec(db, pragmas, NULL, NULL, NULL);
    }
    if (rc != SQLITE_OK) goto fail;

    pthread_mutex_lock(&g_mu);
    uint64_t handle = 0;
    for (size_t i = 0; i < BP_SQL_MAX_DBS; i++) {
        if (!g_dbs[i].handle) {
            handle = make_handle(i);
            if (handle) g_dbs[i] = (BpDbSlot){ .db = db, .handle = handle };
            break;
        }
    }
    pthread_mutex_unlock(&g_mu);
    if (handle) return handle;
    rc = SQLITE_NOMEM;

fail:
    save_error(0, db, rc);
close:
    if (out_rc) *out_rc = rc;
    sqlite3_close_v2(db);
    return 0;
}

int32_t bp_sql_close(uint64_t db_h) {
    BpDbSlot *slot = acquire_db(db_h);
    if (!slot) return save_error(db_h, NULL, SQLITE_MISUSE);

    /* Detach under the registry lock, then finalize without blocking other DBs. */
    sqlite3_stmt *stmts[BP_SQL_MAX_STMTS];
    size_t count = 0;
    pthread_mutex_lock(&g_mu);
    for (size_t i = 0; i < BP_SQL_MAX_STMTS; i++) {
        if (g_stmts[i].db_handle == db_h) {
            stmts[count++] = g_stmts[i].stmt;
            g_stmts[i] = (BpStmtSlot){0};
        }
    }
    pthread_mutex_unlock(&g_mu);
    for (size_t i = 0; i < count; i++) sqlite3_finalize(stmts[i]);
    int rc = sqlite3_close_v2(slot->db);
    if (rc != SQLITE_OK) save_error(db_h, NULL, rc);

    pthread_mutex_lock(&g_mu);
    *slot = (BpDbSlot){0};
    pthread_cond_broadcast(&g_idle);
    pthread_mutex_unlock(&g_mu);
    return rc;
}

int32_t bp_sql_in_transaction(uint64_t db_h) {
    BpDbSlot *slot = acquire_db(db_h);
    if (!slot) return 0;
    int32_t active = sqlite3_get_autocommit(slot->db) == 0 &&
        slot->has_tx_owner && pthread_equal(slot->tx_owner, pthread_self());
    release_db(db_h);
    return active;
}

uint64_t bp_sql_next_savepoint_id(void) {
    pthread_mutex_lock(&g_mu);
    uint64_t id = g_next_savepoint_id;
    if (id != 0) g_next_savepoint_id++;
    pthread_mutex_unlock(&g_mu);
    return id;
}

/* Keep the slot reserved across the batch, but observe each transaction
 * boundary, including commits of empty deferred transactions. */
static int exec_statements(BpDbSlot *slot, const char *sql) {
    int rc = SQLITE_OK;
    while (rc == SQLITE_OK && *sql) {
        sqlite3_stmt *stmt = NULL;
        const char *tail = NULL;
        rc = sqlite3_prepare_v2(slot->db, sql, -1, &stmt, &tail);
        if (rc == SQLITE_OK && stmt) {
            while (sqlite3_step(stmt) == SQLITE_ROW) {}
            rc = sqlite3_finalize(stmt);
        }
        update_transaction_owner(slot);
        sql = tail;
    }
    return rc;
}

int32_t bp_sql_exec(uint64_t db_h, const uint8_t *sql, size_t sql_len) {
    BpDbSlot *slot = acquire_db(db_h);
    if (!slot) return save_error(db_h, NULL, SQLITE_MISUSE);

    sqlite3 *db = slot->db;
    int rc = SQLITE_OK;
    if (!sql || sql_len == 0) {
        rc = save_error(db_h, NULL, SQLITE_MISUSE);
    } else if (sql_len > (size_t)sqlite3_limit(db, SQLITE_LIMIT_SQL_LENGTH, -1)) {
        rc = save_error(db_h, NULL, SQLITE_TOOBIG);
    } else if (memchr(sql, 0, sql_len)) {
        save_message(db_h, "SQL contains a NUL byte");
        rc = SQLITE_MISUSE;
    } else {
        /* SQLite's signed SQL length limit above leaves room for the terminator. */
        char *buf = malloc(sql_len + 1u);
        if (!buf) {
            rc = save_error(db_h, NULL, SQLITE_NOMEM);
        } else {
            memcpy(buf, sql, sql_len);
            buf[sql_len] = '\0';
            rc = exec_statements(slot, buf);
            if (rc != SQLITE_OK) save_error(db_h, db, rc);
            free(buf);
        }
    }
    release_db(db_h);
    return rc;
}

uint64_t bp_sql_prepare(uint64_t db_h, const uint8_t *sql, size_t sql_len, int32_t *out_rc) {
    BpDbSlot *slot = acquire_db(db_h);
    int rc = SQLITE_OK;
    uint64_t handle = 0;
    if (!slot) {
        rc = save_error(db_h, NULL, SQLITE_MISUSE);
    } else if (!sql || sql_len == 0 || sql_len > 1048576u) {
        rc = save_error(db_h, NULL, SQLITE_MISUSE);
    } else if (memchr(sql, 0, sql_len)) {
        save_message(db_h, "SQL contains a NUL byte");
        rc = SQLITE_MISUSE;
    } else {
        sqlite3_stmt *stmt = NULL;
        rc = sqlite3_prepare_v2(slot->db, (const char *)sql, (int)sql_len, &stmt, NULL);
        if (rc != SQLITE_OK) {
            save_error(db_h, slot->db, rc);
        } else if (!stmt) {
            save_message(db_h, "SQL does not contain a statement");
            rc = SQLITE_ERROR;
        } else {
            pthread_mutex_lock(&g_mu);
            for (size_t i = 0; i < BP_SQL_MAX_STMTS; i++) {
                if (!g_stmts[i].handle) {
                    handle = make_handle(i);
                    if (handle) g_stmts[i] = (BpStmtSlot){ .stmt = stmt, .handle = handle, .db_handle = db_h };
                    break;
                }
            }
            pthread_mutex_unlock(&g_mu);
            if (!handle) rc = save_error(db_h, NULL, SQLITE_NOMEM);
        }
        if (!handle && stmt) sqlite3_finalize(stmt);
    }
    if (slot) release_db(db_h);
    if (out_rc) *out_rc = rc;
    return handle;
}

int32_t bp_sql_bind_i64(uint64_t stmt_h, int32_t idx, int64_t val) {
    BpStmtSlot *slot = acquire_stmt(stmt_h);
    if (!slot) return SQLITE_MISUSE;
    return finish_stmt(slot, sqlite3_bind_int64(slot->stmt, idx, val));
}

int32_t bp_sql_bind_text(uint64_t stmt_h, int32_t idx, const uint8_t *txt, size_t len) {
    BpStmtSlot *slot = acquire_stmt(stmt_h);
    if (!slot) return SQLITE_MISUSE;

    sqlite3 *db = sqlite3_db_handle(slot->stmt);
    int rc;
    if (!txt && len) {
        rc = save_error(slot->db_handle, NULL, SQLITE_MISUSE);
    } else if (len > (size_t)sqlite3_limit(db, SQLITE_LIMIT_LENGTH, -1)) {
        rc = save_error(slot->db_handle, NULL, SQLITE_TOOBIG);
    } else {
        return finish_stmt(slot, sqlite3_bind_text64(slot->stmt, idx,
            txt ? (const char *)txt : "", len, SQLITE_TRANSIENT, SQLITE_UTF8));
    }
    release_db(slot->db_handle);
    return rc;
}

int32_t bp_sql_bind_blob(uint64_t stmt_h, int32_t idx, const uint8_t *data, size_t len) {
    BpStmtSlot *slot = acquire_stmt(stmt_h);
    if (!slot) return SQLITE_MISUSE;
    if (!data && len) {
        int rc = save_error(slot->db_handle, NULL, SQLITE_MISUSE);
        release_db(slot->db_handle);
        return rc;
    }
    if (len > (size_t)sqlite3_limit(sqlite3_db_handle(slot->stmt), SQLITE_LIMIT_LENGTH, -1)) {
        int rc = save_error(slot->db_handle, NULL, SQLITE_TOOBIG);
        release_db(slot->db_handle);
        return rc;
    }
    if (!len) return finish_stmt(slot, sqlite3_bind_zeroblob(slot->stmt, idx, 0));
    return finish_stmt(slot, sqlite3_bind_blob64(slot->stmt, idx, data, len, SQLITE_TRANSIENT));
}

int32_t bp_sql_bind_null(uint64_t stmt_h, int32_t idx) {
    BpStmtSlot *slot = acquire_stmt(stmt_h);
    if (!slot) return SQLITE_MISUSE;
    return finish_stmt(slot, sqlite3_bind_null(slot->stmt, idx));
}

int32_t bp_sql_step(uint64_t stmt_h) {
    BpStmtSlot *slot = acquire_stmt(stmt_h);
    if (!slot) return SQLITE_MISUSE;
    /* sqlite3_step can implicitly reset and run the SQL again. Keep exhaustion
     * and failures latched until an explicit reset, without losing reset's
     * diagnostic or preventing a caller from retrying a lock conflict. */
    if (slot->terminal) return finish_stmt(slot, slot->terminal);
    int rc = sqlite3_step(slot->stmt);
    if (rc != SQLITE_ROW && rc != SQLITE_BUSY && rc != SQLITE_LOCKED) {
        slot->terminal = rc == SQLITE_DONE ? SQLITE_DONE : SQLITE_MISUSE;
    }
    update_transaction_owner(&g_dbs[handle_index(slot->db_handle)]);
    return finish_stmt(slot, rc);
}

int32_t bp_sql_reset(uint64_t stmt_h) {
    BpStmtSlot *slot = acquire_stmt(stmt_h);
    if (!slot) return SQLITE_MISUSE;

    int rc = sqlite3_reset(slot->stmt);
    slot->terminal = 0;
    if (rc != SQLITE_OK) save_error(slot->db_handle, sqlite3_db_handle(slot->stmt), rc);
    int clear_rc = sqlite3_clear_bindings(slot->stmt);
    if (rc == SQLITE_OK) return finish_stmt(slot, clear_rc);
    release_db(slot->db_handle);
    return rc;
}

int32_t bp_sql_finalize(uint64_t stmt_h) {
    BpStmtSlot *slot = acquire_stmt(stmt_h);
    if (!slot) return SQLITE_MISUSE;

    uint64_t db_h = slot->db_handle;
    sqlite3_stmt *stmt = slot->stmt;
    sqlite3 *db = sqlite3_db_handle(stmt);
    pthread_mutex_lock(&g_mu);
    *slot = (BpStmtSlot){0};
    pthread_mutex_unlock(&g_mu);
    int rc = sqlite3_finalize(stmt);
    if (rc != SQLITE_OK) save_error(db_h, db, rc);
    release_db(db_h);
    return rc;
}

static bool valid_column(sqlite3_stmt *stmt, int32_t col) {
    return col >= 0 && col < sqlite3_column_count(stmt);
}

int32_t bp_sql_col_type(uint64_t stmt_h, int32_t col) {
    BpStmtSlot *slot = acquire_stmt(stmt_h);
    if (!slot) return SQLITE_NULL;
    sqlite3_stmt *stmt = slot->stmt;
    int type = valid_column(stmt, col) && sqlite3_data_count(stmt) > 0
        ? sqlite3_column_type(stmt, col) : SQLITE_NULL;
    release_db(slot->db_handle);
    return type;
}

int64_t bp_sql_col_i64(uint64_t stmt_h, int32_t col) {
    BpStmtSlot *slot = acquire_stmt(stmt_h);
    if (!slot) return 0;
    sqlite3_stmt *stmt = slot->stmt;
    int64_t val = valid_column(stmt, col) && sqlite3_data_count(stmt) > 0
        ? sqlite3_column_int64(stmt, col) : 0;
    release_db(slot->db_handle);
    return val;
}

static int copy_column(BpStmtSlot *slot, int32_t col, uint8_t *out, size_t cap, uint64_t *out_len) {
    sqlite3_stmt *stmt = slot->stmt;
    uint64_t db_h = slot->db_handle;
    if (!valid_column(stmt, col)) return save_error(db_h, NULL, SQLITE_RANGE);
    if (sqlite3_data_count(stmt) == 0) {
        save_message(db_h, "statement has no current result row");
        return SQLITE_MISUSE;
    }

    int type = sqlite3_column_type(stmt, col);
    if (type == SQLITE_NULL) return SQLITE_OK;
    const void *src = type == SQLITE_BLOB
        ? sqlite3_column_blob(stmt, col) : (const void *)sqlite3_column_text(stmt, col);
    if (!src) {
        /* SQLite returns a null pointer for both an empty BLOB and conversion OOM. */
        sqlite3 *db = sqlite3_db_handle(stmt);
        if (sqlite3_errcode(db) == SQLITE_NOMEM) return save_error(db_h, db, SQLITE_NOMEM);
        if (type == SQLITE_BLOB) return SQLITE_OK;
        return save_error(db_h, NULL, SQLITE_ERROR);
    }
    int bytes = sqlite3_column_bytes(stmt, col);
    if (bytes < 0) return save_error(db_h, NULL, SQLITE_ERROR);
    size_t n = (size_t)bytes;
    if (out_len) *out_len = n;
    if (n > cap || (n && !out)) return save_error(db_h, NULL, SQLITE_TOOBIG);
    if (n) memcpy(out, src, n);
    return SQLITE_OK;
}

int32_t bp_sql_col_bytes(uint64_t stmt_h, int32_t col, uint8_t *out, size_t cap, uint64_t *out_len) {
    if (out_len) *out_len = 0;
    BpStmtSlot *slot = acquire_stmt(stmt_h);
    if (!slot) return SQLITE_MISUSE;
    int rc = copy_column(slot, col, out, cap, out_len);
    release_db(slot->db_handle);
    return rc;
}

int64_t bp_sql_changes(uint64_t db_h) {
    BpDbSlot *slot = acquire_db(db_h);
    if (!slot) return 0;
    int64_t changes = sqlite3_changes64(slot->db);
    release_db(db_h);
    return changes;
}

int64_t bp_sql_last_insert_rowid(uint64_t db_h) {
    BpDbSlot *slot = acquire_db(db_h);
    if (!slot) return 0;
    int64_t rowid = sqlite3_last_insert_rowid(slot->db);
    release_db(db_h);
    return rowid;
}

/* Read the calling thread's most recent diagnostic, copied before releasing the DB. */
uint64_t bp_sql_errmsg(uint64_t db_h, uint8_t *out, size_t cap) {
    if (!out || g_error.db_handle != db_h) return 0;
    size_t n = strlen(g_error.msg);
    if (n > cap) n = cap;
    memcpy(out, g_error.msg, n);
    return n;
}
