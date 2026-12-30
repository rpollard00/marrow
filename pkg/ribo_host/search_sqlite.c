// Real SQLite 3 + FTS5 bridge for `marrow.ribo_host`'s `SearchDatabase`
// (`apps/roam/plugins/search/database.ts` + `message-query.ts`).
// Uses explicit 0600 file creation/chmod (never umask(0)) and registers a deterministic
// `split_cjk` UTF-8 scalar function for in-place format 1 -> format 2 upgrades.

#define _POSIX_C_SOURCE 200809L

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <sqlite3.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

// Blood slice header matches Marrow's C ABI (`struct { const uint8_t* ptr; uint64_t len; }`).
typedef struct {
    const uint8_t *ptr;
    uint64_t len;
} BpBytes;

typedef struct {
    uint8_t *ptr;
    uint64_t len;
} BpMutBytes;

static char *dup_cstr(BpBytes b) {
    char *s = (char *)malloc((size_t)b.len + 1u);
    if (!s) return NULL;
    if (b.len > 0u && b.ptr) {
        memcpy(s, b.ptr, (size_t)b.len);
    }
    s[b.len] = '\0';
    return s;
}

static uint32_t utf8_decode(const uint8_t *s, size_t len, size_t *pos) {
    size_t i = *pos;
    if (i >= len) return 0u;
    uint8_t b0 = s[i];
    if (b0 < 0x80u) {
        *pos = i + 1u;
        return b0;
    }
    if ((b0 & 0xE0u) == 0xC0u && i + 1u < len) {
        uint8_t b1 = s[i + 1u];
        if ((b1 & 0xC0u) == 0x80u) {
            *pos = i + 2u;
            return ((uint32_t)(b0 & 0x1Fu) << 6) | (uint32_t)(b1 & 0x3Fu);
        }
    } else if ((b0 & 0xF0u) == 0xE0u && i + 2u < len) {
        uint8_t b1 = s[i + 1u];
        uint8_t b2 = s[i + 2u];
        if ((b1 & 0xC0u) == 0x80u && (b2 & 0xC0u) == 0x80u) {
            *pos = i + 3u;
            return ((uint32_t)(b0 & 0x0Fu) << 12) | ((uint32_t)(b1 & 0x3Fu) << 6) | (uint32_t)(b2 & 0x3Fu);
        }
    } else if ((b0 & 0xF8u) == 0xF0u && i + 3u < len) {
        uint8_t b1 = s[i + 1u];
        uint8_t b2 = s[i + 2u];
        uint8_t b3 = s[i + 3u];
        if ((b1 & 0xC0u) == 0x80u && (b2 & 0xC0u) == 0x80u && (b3 & 0xC0u) == 0x80u) {
            *pos = i + 4u;
            return ((uint32_t)(b0 & 0x07u) << 18) | ((uint32_t)(b1 & 0x3Fu) << 12) |
                   ((uint32_t)(b2 & 0x3Fu) << 6) | (uint32_t)(b3 & 0x3Fu);
        }
    }
    *pos = i + 1u;
    return 0xFFFDu;
}

static size_t utf8_encode(uint32_t cp, uint8_t *out) {
    if (cp < 0x80u) {
        out[0] = (uint8_t)cp;
        return 1u;
    }
    if (cp < 0x800u) {
        out[0] = (uint8_t)(0xC0u | (cp >> 6));
        out[1] = (uint8_t)(0x80u | (cp & 0x3Fu));
        return 2u;
    }
    if (cp < 0x10000u) {
        out[0] = (uint8_t)(0xE0u | (cp >> 12));
        out[1] = (uint8_t)(0x80u | ((cp >> 6) & 0x3Fu));
        out[2] = (uint8_t)(0x80u | (cp & 0x3Fu));
        return 3u;
    }
    out[0] = (uint8_t)(0xF0u | (cp >> 18));
    out[1] = (uint8_t)(0x80u | ((cp >> 12) & 0x3Fu));
    out[2] = (uint8_t)(0x80u | ((cp >> 6) & 0x3Fu));
    out[3] = (uint8_t)(0x80u | (cp & 0x3Fu));
    return 4u;
}

static bool cp_is_mark(uint32_t cp) {
    if (cp >= 0x0300u && cp <= 0x036Fu) return true;
    if (cp >= 0x1AB0u && cp <= 0x1AFFu) return true;
    if (cp >= 0x1DC0u && cp <= 0x1DFFu) return true;
    if (cp >= 0x20D0u && cp <= 0x20FFu) return true;
    if (cp == 0x3099u || cp == 0x309Au) return true;
    if (cp >= 0xFE00u && cp <= 0xFE0Fu) return true;
    if (cp >= 0xFE20u && cp <= 0xFE2Fu) return true;
    if (cp >= 0xE0100u && cp <= 0xE01EFu) return true;
    return false;
}

static bool cp_is_cjk(uint32_t cp) {
    if (cp == 0x30FCu || cp == 0xFF70u) return true;
    if (cp >= 0x2E80u && cp <= 0x2EFFu) return true;
    if (cp >= 0x2F00u && cp <= 0x2FDFu) return true;
    if (cp >= 0x3005u && cp <= 0x3007u) return true;
    if (cp >= 0x3040u && cp <= 0x3098u) return true;
    if (cp >= 0x309Bu && cp <= 0x309Fu) return true;
    if (cp >= 0x30A1u && cp <= 0x30FAu) return true;
    if (cp >= 0x30FDu && cp <= 0x30FFu) return true;
    if (cp >= 0x31F0u && cp <= 0x31FFu) return true;
    if (cp >= 0x3400u && cp <= 0x4DBFu) return true;
    if (cp >= 0x4E00u && cp <= 0x9FFFu) return true;
    if (cp >= 0xF900u && cp <= 0xFAFFu) return true;
    if (cp >= 0xFF66u && cp <= 0xFF6Fu) return true;
    if (cp >= 0xFF71u && cp <= 0xFF9Du) return true;
    if (cp >= 0x1100u && cp <= 0x11FFu) return true;
    if (cp >= 0x3130u && cp <= 0x318Fu) return true;
    if (cp >= 0xA960u && cp <= 0xA97Fu) return true;
    if (cp >= 0xAC00u && cp <= 0xD7AFu) return true;
    if (cp >= 0xD7B0u && cp <= 0xD7FFu) return true;
    if (cp >= 0x20000u && cp <= 0x2A6DFu) return true;
    if (cp >= 0x2A700u && cp <= 0x2B73Fu) return true;
    if (cp >= 0x2B740u && cp <= 0x2B81Fu) return true;
    if (cp >= 0x2B820u && cp <= 0x2CEAFu) return true;
    if (cp >= 0x2CEB0u && cp <= 0x2EBEFu) return true;
    if (cp >= 0x30000u && cp <= 0x323AFu) return true;
    return false;
}

static bool cp_is_ln(uint32_t cp) {
    if (cp_is_cjk(cp)) return true;
    if (cp >= '0' && cp <= '9') return true;
    if (cp >= 'A' && cp <= 'Z') return true;
    if (cp >= 'a' && cp <= 'z') return true;
    if (cp >= 0x00C0u && cp <= 0x02AFu && cp != 0x00D7u && cp != 0x00F7u) return true;
    if (cp >= 0x0370u && cp <= 0x052Fu) return true;
    if (cp >= 0x1E00u && cp <= 0x1EFFu) return true;
    if (cp >= 0xFF10u && cp <= 0xFF19u) return true;
    if (cp >= 0xFF21u && cp <= 0xFF3Au) return true;
    if (cp >= 0xFF41u && cp <= 0xFF5Au) return true;
    return false;
}

static bool cp_is_lnm(uint32_t cp) {
    return cp_is_ln(cp) || cp_is_mark(cp);
}

static bool before_gap_after(const uint32_t *cps, size_t count, size_t i) {
    if (!cp_is_cjk(cps[i])) return false;
    size_t j = i + 1u;
    while (j < count && cp_is_mark(cps[j])) {
        j++;
    }
    if (j >= count) return false;
    if (cp_is_lnm(cps[j])) return false;
    j++;
    while (j < count && !cp_is_ln(cps[j])) {
        j++;
    }
    return j < count && cp_is_cjk(cps[j]);
}

// Writes split_cjk(in[0..in_len]) into a malloc'd buffer returned via *out_ptr/*out_len.
static int split_cjk_utf8(const uint8_t *in, size_t in_len, uint8_t **out_ptr, size_t *out_len) {
    size_t cap = in_len + 16u;
    uint32_t *cps = (uint32_t *)malloc(cap * sizeof(uint32_t));
    if (!cps) return -1;
    size_t count = 0u;
    size_t pos = 0u;
    bool has_cjk = false;
    while (pos < in_len) {
        if (count >= cap) {
            cap *= 2u;
            uint32_t *grown = (uint32_t *)realloc(cps, cap * sizeof(uint32_t));
            if (!grown) {
                free(cps);
                return -1;
            }
            cps = grown;
        }
        uint32_t cp = utf8_decode(in, in_len, &pos);
        if (cp_is_cjk(cp)) has_cjk = true;
        cps[count++] = cp;
    }
    if (!has_cjk) {
        free(cps);
        uint8_t *copy = (uint8_t *)malloc(in_len > 0u ? in_len : 1u);
        if (!copy) return -1;
        if (in_len > 0u) memcpy(copy, in, in_len);
        *out_ptr = copy;
        *out_len = in_len;
        return 0;
    }

    // Worst case per code point: 4 bytes char + 1 byte TOKEN_BREAK + 9 bytes GAP_TOKEN.
    static const uint8_t GAP_BYTES[10] = { 0x1Fu, 0xEEu, 0x80u, 0x80u, 'g', 'a', 'p', 0xEEu, 0x80u, 0x80u };
    size_t out_cap = in_len + count * 10u + 16u;
    uint8_t *out = (uint8_t *)malloc(out_cap);
    if (!out) {
        free(cps);
        return -1;
    }
    size_t o = 0u;
    for (size_t i = 0u; i < count; i++) {
        if (i > 0u) {
            bool prev_cjk = cp_is_cjk(cps[i - 1u]);
            bool cur_cjk = cp_is_cjk(cps[i]);
            bool gap_prev = before_gap_after(cps, count, i - 1u);
            if (!gap_prev && ((prev_cjk && cp_is_ln(cps[i])) || (cp_is_lnm(cps[i - 1u]) && cur_cjk))) {
                out[o++] = 0x1Fu;
            }
        }
        o += utf8_encode(cps[i], out + o);
        if (before_gap_after(cps, count, i)) {
            memcpy(out + o, GAP_BYTES, sizeof(GAP_BYTES));
            o += sizeof(GAP_BYTES);
        }
    }
    free(cps);
    *out_ptr = out;
    *out_len = o;
    return 0;
}

static void sql_split_cjk_fn(sqlite3_context *ctx, int argc, sqlite3_value **argv) {
    if (argc != 1) {
        sqlite3_result_error(ctx, "split_cjk expects 1 argument", -1);
        return;
    }
    if (sqlite3_value_type(argv[0]) == SQLITE_NULL) {
        sqlite3_result_null(ctx);
        return;
    }
    const uint8_t *txt = (const uint8_t *)sqlite3_value_text(argv[0]);
    int n = sqlite3_value_bytes(argv[0]);
    if (n < 0) n = 0;
    uint8_t *out = NULL;
    size_t out_len = 0u;
    if (split_cjk_utf8(txt ? txt : (const uint8_t *)"", (size_t)n, &out, &out_len) != 0) {
        sqlite3_result_error_nomem(ctx);
        return;
    }
    sqlite3_result_text(ctx, (const char *)out, (int)out_len, free);
}

uint64_t blood_host_search_open(BpBytes path, uint32_t read_only, int32_t *out_rc) {
    char *cpath = dup_cstr(path);
    if (!cpath) {
        if (out_rc) *out_rc = SQLITE_NOMEM;
        return 0u;
    }
    if (!read_only) {
        int fd = open(cpath, O_CREAT | O_APPEND | O_WRONLY, 0600);
        if (fd >= 0) {
            (void)fchmod(fd, 0600);
            close(fd);
        }
        (void)chmod(cpath, 0600);
    }
    sqlite3 *db = NULL;
    int flags = read_only ? SQLITE_OPEN_READONLY : (SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE);
    int rc = sqlite3_open_v2(cpath, &db, flags, NULL);
    free(cpath);
    if (rc != SQLITE_OK) {
        if (out_rc) *out_rc = rc;
        if (db) sqlite3_close(db);
        return 0u;
    }
    (void)sqlite3_busy_timeout(db, 5000);
    if (!read_only) {
        rc = sqlite3_create_function_v2(
            db, "split_cjk", 1, SQLITE_UTF8 | SQLITE_DETERMINISTIC, NULL, sql_split_cjk_fn, NULL, NULL, NULL);
        if (rc != SQLITE_OK) {
            if (out_rc) *out_rc = rc;
            sqlite3_close(db);
            return 0u;
        }
    }
    if (out_rc) *out_rc = SQLITE_OK;
    return (uint64_t)(uintptr_t)db;
}

int32_t blood_host_search_close(uint64_t db_h) {
    if (!db_h) return SQLITE_OK;
    sqlite3 *db = (sqlite3 *)(uintptr_t)db_h;
    return sqlite3_close(db);
}

int32_t blood_host_search_exec(uint64_t db_h, BpBytes sql) {
    if (!db_h) return SQLITE_MISUSE;
    char *csql = dup_cstr(sql);
    if (!csql) return SQLITE_NOMEM;
    sqlite3 *db = (sqlite3 *)(uintptr_t)db_h;
    int rc = sqlite3_exec(db, csql, NULL, NULL, NULL);
    free(csql);
    return rc;
}

uint64_t blood_host_search_prepare(uint64_t db_h, BpBytes sql, int32_t *out_rc) {
    if (!db_h || sql.len > (uint64_t)INT_MAX) {
        if (out_rc) *out_rc = SQLITE_MISUSE;
        return 0u;
    }
    sqlite3 *db = (sqlite3 *)(uintptr_t)db_h;
    sqlite3_stmt *stmt = NULL;
    int rc = sqlite3_prepare_v2(db, sql.ptr ? (const char *)sql.ptr : "", (int)sql.len, &stmt, NULL);
    if (out_rc) *out_rc = rc;
    if (rc != SQLITE_OK || !stmt) {
        if (stmt) sqlite3_finalize(stmt);
        return 0u;
    }
    return (uint64_t)(uintptr_t)stmt;
}

int32_t blood_host_search_bind_i64(uint64_t stmt_h, int32_t idx, int64_t val) {
    if (!stmt_h) return SQLITE_MISUSE;
    return sqlite3_bind_int64((sqlite3_stmt *)(uintptr_t)stmt_h, idx, val);
}

int32_t blood_host_search_bind_text(uint64_t stmt_h, int32_t idx, BpBytes txt) {
    if (!stmt_h) return SQLITE_MISUSE;
    return sqlite3_bind_text(
        (sqlite3_stmt *)(uintptr_t)stmt_h,
        idx,
        txt.ptr ? (const char *)txt.ptr : "",
        (int)txt.len,
        SQLITE_TRANSIENT);
}

int32_t blood_host_search_step(uint64_t stmt_h) {
    if (!stmt_h) return SQLITE_MISUSE;
    return sqlite3_step((sqlite3_stmt *)(uintptr_t)stmt_h);
}

int32_t blood_host_search_reset(uint64_t stmt_h) {
    if (!stmt_h) return SQLITE_MISUSE;
    return sqlite3_reset((sqlite3_stmt *)(uintptr_t)stmt_h);
}

int32_t blood_host_search_finalize(uint64_t stmt_h) {
    if (!stmt_h) return SQLITE_OK;
    return sqlite3_finalize((sqlite3_stmt *)(uintptr_t)stmt_h);
}

int32_t blood_host_search_col_type(uint64_t stmt_h, int32_t col) {
    if (!stmt_h) return SQLITE_NULL;
    return sqlite3_column_type((sqlite3_stmt *)(uintptr_t)stmt_h, col);
}

int64_t blood_host_search_col_i64(uint64_t stmt_h, int32_t col) {
    if (!stmt_h) return 0;
    return sqlite3_column_int64((sqlite3_stmt *)(uintptr_t)stmt_h, col);
}

int32_t blood_host_search_col_bytes(uint64_t stmt_h, int32_t col, BpMutBytes out, uint64_t *out_len) {
    if (!stmt_h) {
        if (out_len) *out_len = 0u;
        return SQLITE_MISUSE;
    }
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_h;
    int t = sqlite3_column_type(stmt, col);
    if (t == SQLITE_NULL) {
        if (out_len) *out_len = 0u;
        return SQLITE_OK;
    }
    const uint8_t *src = (const uint8_t *)sqlite3_column_text(stmt, col);
    int n = sqlite3_column_bytes(stmt, col);
    if (n < 0) n = 0;
    if (out_len) *out_len = (uint64_t)n;
    if ((uint64_t)n > out.len) {
        return SQLITE_TOOBIG;
    }
    if (n > 0 && src && out.ptr) {
        memcpy(out.ptr, src, (size_t)n);
    }
    return SQLITE_OK;
}

uint64_t blood_host_search_errmsg(uint64_t db_h, BpMutBytes out) {
    if (!db_h || !out.ptr || out.len == 0u) return 0u;
    const char *msg = sqlite3_errmsg((sqlite3 *)(uintptr_t)db_h);
    if (!msg) return 0u;
    size_t n = strlen(msg);
    if (n > (size_t)out.len) n = (size_t)out.len;
    memcpy(out.ptr, msg, n);
    return (uint64_t)n;
}

uint32_t blood_host_search_file_mode(BpBytes path) {
    char *cpath = dup_cstr(path);
    if (!cpath) return 0u;
    struct stat st;
    int rc = stat(cpath, &st);
    free(cpath);
    if (rc != 0) return 0u;
    return (uint32_t)(st.st_mode & 0777);
}
