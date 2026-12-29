#define _GNU_SOURCE
#include <sqlite3.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <pthread.h>

#define BP_SQL_MAX_DBS   64u
#define BP_SQL_MAX_STMTS 512u

typedef struct BpDbSlot {
    sqlite3 *db;
    uint32_t gen;
    bool in_use;
} BpDbSlot;

typedef struct BpStmtSlot {
    sqlite3_stmt *stmt;
    uint64_t db_handle;
    uint32_t gen;
    bool in_use;
} BpStmtSlot;

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static BpDbSlot g_dbs[BP_SQL_MAX_DBS];
static BpStmtSlot g_stmts[BP_SQL_MAX_STMTS];
static uint32_t g_next_gen = 1u;

static inline uint64_t make_handle(uint32_t idx, uint32_t gen) {
    return ((uint64_t)gen << 32) | (uint64_t)(idx + 1u);
}

static sqlite3 *lookup_db_locked(uint64_t h) {
    if (h == 0) return NULL;
    uint32_t idx = (uint32_t)(h & 0xFFFFFFFFu) - 1u;
    uint32_t gen = (uint32_t)(h >> 32);
    if (idx >= BP_SQL_MAX_DBS) return NULL;
    if (!g_dbs[idx].in_use || g_dbs[idx].gen != gen) return NULL;
    return g_dbs[idx].db;
}

static sqlite3_stmt *lookup_stmt_locked(uint64_t h) {
    if (h == 0) return NULL;
    uint32_t idx = (uint32_t)(h & 0xFFFFFFFFu) - 1u;
    uint32_t gen = (uint32_t)(h >> 32);
    if (idx >= BP_SQL_MAX_STMTS) return NULL;
    if (!g_stmts[idx].in_use || g_stmts[idx].gen != gen) return NULL;
    return g_stmts[idx].stmt;
}

/* flags: bit 0 = read_only, bit 1 = synchronous_full */
uint64_t bp_sql_open(const uint8_t *path, uint64_t path_len, uint32_t flags, int32_t *out_rc) {
    if (out_rc) *out_rc = SQLITE_OK;
    if (!path || path_len == 0 || path_len > 4095) {
        if (out_rc) *out_rc = SQLITE_MISUSE;
        return 0;
    }
    char cpath[4096];
    memcpy(cpath, path, path_len);
    cpath[path_len] = '\0';

    int open_flags = (flags & 1u)
        ? (SQLITE_OPEN_READONLY | SQLITE_OPEN_FULLMUTEX)
        : (SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX);

    sqlite3 *db = NULL;
    int rc = sqlite3_open_v2(cpath, &db, open_flags, NULL);
    if (rc != SQLITE_OK || !db) {
        if (out_rc) *out_rc = rc != SQLITE_OK ? rc : SQLITE_ERROR;
        if (db) sqlite3_close_v2(db);
        return 0;
    }

    sqlite3_busy_timeout(db, 5000);
    if ((flags & 1u) == 0u) {
        const char *pragmas = (flags & 2u)
            ? "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY; PRAGMA wal_autocheckpoint=1000;"
            : "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY; PRAGMA wal_autocheckpoint=1000;";
        char *err = NULL;
        rc = sqlite3_exec(db, pragmas, NULL, NULL, &err);
        if (err) sqlite3_free(err);
        if (rc != SQLITE_OK) {
            if (out_rc) *out_rc = rc;
            sqlite3_close_v2(db);
            return 0;
        }
    } else {
        char *err = NULL;
        (void)sqlite3_exec(db, "PRAGMA query_only=ON; PRAGMA foreign_keys=ON;", NULL, NULL, &err);
        if (err) sqlite3_free(err);
    }

    pthread_mutex_lock(&g_mu);
    uint64_t handle = 0;
    for (uint32_t i = 0; i < BP_SQL_MAX_DBS; i++) {
        if (!g_dbs[i].in_use) {
            uint32_t gen = g_next_gen++;
            if (g_next_gen == 0) g_next_gen = 1u;
            g_dbs[i].db = db;
            g_dbs[i].gen = gen;
            g_dbs[i].in_use = true;
            handle = make_handle(i, gen);
            break;
        }
    }
    pthread_mutex_unlock(&g_mu);
    if (handle == 0) {
        if (out_rc) *out_rc = SQLITE_NOMEM;
        sqlite3_close_v2(db);
    }
    return handle;
}

int32_t bp_sql_close(uint64_t db_h) {
    pthread_mutex_lock(&g_mu);
    if (db_h == 0) {
        pthread_mutex_unlock(&g_mu);
        return SQLITE_MISUSE;
    }
    uint32_t idx = (uint32_t)(db_h & 0xFFFFFFFFu) - 1u;
    uint32_t gen = (uint32_t)(db_h >> 32);
    if (idx >= BP_SQL_MAX_DBS || !g_dbs[idx].in_use || g_dbs[idx].gen != gen) {
        pthread_mutex_unlock(&g_mu);
        return SQLITE_MISUSE;
    }
    /* Finalize any dangling statements belonging to this DB handle. */
    for (uint32_t i = 0; i < BP_SQL_MAX_STMTS; i++) {
        if (g_stmts[i].in_use && g_stmts[i].db_handle == db_h) {
            sqlite3_finalize(g_stmts[i].stmt);
            g_stmts[i].stmt = NULL;
            g_stmts[i].db_handle = 0;
            g_stmts[i].in_use = false;
        }
    }
    sqlite3 *db = g_dbs[idx].db;
    g_dbs[idx].db = NULL;
    g_dbs[idx].in_use = false;
    pthread_mutex_unlock(&g_mu);

    return (int32_t)sqlite3_close_v2(db);
}

int32_t bp_sql_exec(uint64_t db_h, const uint8_t *sql, uint64_t sql_len) {
    if (!sql || sql_len == 0) return SQLITE_MISUSE;
    pthread_mutex_lock(&g_mu);
    sqlite3 *db = lookup_db_locked(db_h);
    pthread_mutex_unlock(&g_mu);
    if (!db) return SQLITE_MISUSE;

    char *buf = (char *)malloc((size_t)sql_len + 1u);
    if (!buf) return SQLITE_NOMEM;
    memcpy(buf, sql, (size_t)sql_len);
    buf[sql_len] = '\0';

    char *err = NULL;
    int rc = sqlite3_exec(db, buf, NULL, NULL, &err);
    if (err) sqlite3_free(err);
    free(buf);
    return (int32_t)rc;
}

uint64_t bp_sql_prepare(uint64_t db_h, const uint8_t *sql, uint64_t sql_len, int32_t *out_rc) {
    if (out_rc) *out_rc = SQLITE_OK;
    if (!sql || sql_len == 0 || sql_len > 1048576u) {
        if (out_rc) *out_rc = SQLITE_MISUSE;
        return 0;
    }
    pthread_mutex_lock(&g_mu);
    sqlite3 *db = lookup_db_locked(db_h);
    pthread_mutex_unlock(&g_mu);
    if (!db) {
        if (out_rc) *out_rc = SQLITE_MISUSE;
        return 0;
    }

    sqlite3_stmt *stmt = NULL;
    int rc = sqlite3_prepare_v2(db, (const char *)sql, (int)sql_len, &stmt, NULL);
    if (rc != SQLITE_OK || !stmt) {
        if (out_rc) *out_rc = rc != SQLITE_OK ? rc : SQLITE_ERROR;
        return 0;
    }

    pthread_mutex_lock(&g_mu);
    uint64_t handle = 0;
    for (uint32_t i = 0; i < BP_SQL_MAX_STMTS; i++) {
        if (!g_stmts[i].in_use) {
            uint32_t gen = g_next_gen++;
            if (g_next_gen == 0) g_next_gen = 1u;
            g_stmts[i].stmt = stmt;
            g_stmts[i].db_handle = db_h;
            g_stmts[i].gen = gen;
            g_stmts[i].in_use = true;
            handle = make_handle(i, gen);
            break;
        }
    }
    pthread_mutex_unlock(&g_mu);
    if (handle == 0) {
        if (out_rc) *out_rc = SQLITE_NOMEM;
        sqlite3_finalize(stmt);
    }
    return handle;
}

int32_t bp_sql_bind_i64(uint64_t stmt_h, int32_t idx, int64_t val) {
    pthread_mutex_lock(&g_mu);
    sqlite3_stmt *stmt = lookup_stmt_locked(stmt_h);
    pthread_mutex_unlock(&g_mu);
    if (!stmt) return SQLITE_MISUSE;
    return (int32_t)sqlite3_bind_int64(stmt, idx, (sqlite3_int64)val);
}

int32_t bp_sql_bind_text(uint64_t stmt_h, int32_t idx, const uint8_t *txt, uint64_t len) {
    pthread_mutex_lock(&g_mu);
    sqlite3_stmt *stmt = lookup_stmt_locked(stmt_h);
    pthread_mutex_unlock(&g_mu);
    if (!stmt) return SQLITE_MISUSE;
    return (int32_t)sqlite3_bind_text64(stmt, idx, txt ? (const char *)txt : "", (sqlite3_uint64)len, SQLITE_TRANSIENT, SQLITE_UTF8);
}

int32_t bp_sql_bind_blob(uint64_t stmt_h, int32_t idx, const uint8_t *data, uint64_t len) {
    pthread_mutex_lock(&g_mu);
    sqlite3_stmt *stmt = lookup_stmt_locked(stmt_h);
    pthread_mutex_unlock(&g_mu);
    if (!stmt) return SQLITE_MISUSE;
    return (int32_t)sqlite3_bind_blob64(stmt, idx, data, (sqlite3_uint64)len, SQLITE_TRANSIENT);
}

int32_t bp_sql_bind_null(uint64_t stmt_h, int32_t idx) {
    pthread_mutex_lock(&g_mu);
    sqlite3_stmt *stmt = lookup_stmt_locked(stmt_h);
    pthread_mutex_unlock(&g_mu);
    if (!stmt) return SQLITE_MISUSE;
    return (int32_t)sqlite3_bind_null(stmt, idx);
}

int32_t bp_sql_step(uint64_t stmt_h) {
    pthread_mutex_lock(&g_mu);
    sqlite3_stmt *stmt = lookup_stmt_locked(stmt_h);
    pthread_mutex_unlock(&g_mu);
    if (!stmt) return SQLITE_MISUSE;
    return (int32_t)sqlite3_step(stmt);
}

int32_t bp_sql_reset(uint64_t stmt_h) {
    pthread_mutex_lock(&g_mu);
    sqlite3_stmt *stmt = lookup_stmt_locked(stmt_h);
    pthread_mutex_unlock(&g_mu);
    if (!stmt) return SQLITE_MISUSE;
    sqlite3_clear_bindings(stmt);
    return (int32_t)sqlite3_reset(stmt);
}

int32_t bp_sql_finalize(uint64_t stmt_h) {
    pthread_mutex_lock(&g_mu);
    if (stmt_h == 0) {
        pthread_mutex_unlock(&g_mu);
        return SQLITE_MISUSE;
    }
    uint32_t idx = (uint32_t)(stmt_h & 0xFFFFFFFFu) - 1u;
    uint32_t gen = (uint32_t)(stmt_h >> 32);
    if (idx >= BP_SQL_MAX_STMTS || !g_stmts[idx].in_use || g_stmts[idx].gen != gen) {
        pthread_mutex_unlock(&g_mu);
        return SQLITE_MISUSE;
    }
    sqlite3_stmt *stmt = g_stmts[idx].stmt;
    g_stmts[idx].stmt = NULL;
    g_stmts[idx].db_handle = 0;
    g_stmts[idx].in_use = false;
    pthread_mutex_unlock(&g_mu);
    return (int32_t)sqlite3_finalize(stmt);
}

int32_t bp_sql_col_type(uint64_t stmt_h, int32_t col) {
    pthread_mutex_lock(&g_mu);
    sqlite3_stmt *stmt = lookup_stmt_locked(stmt_h);
    pthread_mutex_unlock(&g_mu);
    if (!stmt) return SQLITE_NULL;
    return (int32_t)sqlite3_column_type(stmt, col);
}

int64_t bp_sql_col_i64(uint64_t stmt_h, int32_t col) {
    pthread_mutex_lock(&g_mu);
    sqlite3_stmt *stmt = lookup_stmt_locked(stmt_h);
    pthread_mutex_unlock(&g_mu);
    if (!stmt) return 0;
    return (int64_t)sqlite3_column_int64(stmt, col);
}

int32_t bp_sql_col_bytes(uint64_t stmt_h, int32_t col, uint8_t *out, uint64_t cap, uint64_t *out_len) {
    if (out_len) *out_len = 0;
    pthread_mutex_lock(&g_mu);
    sqlite3_stmt *stmt = lookup_stmt_locked(stmt_h);
    pthread_mutex_unlock(&g_mu);
    if (!stmt) return SQLITE_MISUSE;
    int t = sqlite3_column_type(stmt, col);
    if (t == SQLITE_NULL) return SQLITE_OK;
    const void *src = (t == SQLITE_BLOB) ? sqlite3_column_blob(stmt, col) : (const void *)sqlite3_column_text(stmt, col);
    int n = sqlite3_column_bytes(stmt, col);
    if (n < 0) return SQLITE_ERROR;
    if (out_len) *out_len = (uint64_t)n;
    if (n == 0) return SQLITE_OK;
    if (!out || (uint64_t)n > cap) return SQLITE_TOOBIG;
    memcpy(out, src, (size_t)n);
    return SQLITE_OK;
}

int64_t bp_sql_changes(uint64_t db_h) {
    pthread_mutex_lock(&g_mu);
    sqlite3 *db = lookup_db_locked(db_h);
    pthread_mutex_unlock(&g_mu);
    if (!db) return 0;
    return (int64_t)sqlite3_changes64(db);
}

int64_t bp_sql_last_insert_rowid(uint64_t db_h) {
    pthread_mutex_lock(&g_mu);
    sqlite3 *db = lookup_db_locked(db_h);
    pthread_mutex_unlock(&g_mu);
    if (!db) return 0;
    return (int64_t)sqlite3_last_insert_rowid(db);
}

uint64_t bp_sql_errmsg(uint64_t db_h, uint8_t *out, uint64_t cap) {
    if (!out || cap == 0) return 0;
    pthread_mutex_lock(&g_mu);
    sqlite3 *db = lookup_db_locked(db_h);
    pthread_mutex_unlock(&g_mu);
    if (!db) return 0;
    const char *msg = sqlite3_errmsg(db);
    if (!msg) return 0;
    size_t n = strlen(msg);
    if (n > (size_t)cap) n = (size_t)cap;
    memcpy(out, msg, n);
    return (uint64_t)n;
}
