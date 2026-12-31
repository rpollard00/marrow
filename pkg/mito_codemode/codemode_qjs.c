#define _GNU_SOURCE
#include "quickjs.h"

#include <pthread.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/random.h>
#include <time.h>

#define BP_QJS_MAX_SESSIONS      64u
#define BP_QJS_DEFAULT_MEM_BYTES (64u * 1024u * 1024u)
#define BP_QJS_DEFAULT_STACK     (512u * 1024u)
#define BP_QJS_DEFAULT_TIMEOUT   5000u
#define BP_QJS_MAX_OUTPUT_CHARS (16u * 1024u * 1024u)
#define BP_QJS_MAX_OUTPUT_ITEMS 100000u
#define BP_QJS_MAX_CONSOLE_BYTES (BP_QJS_MAX_OUTPUT_CHARS + 4096u)
#define BP_QJS_MAX_PENDING_REQS  1024u

#define BP_QJS_STATUS_OK               0
#define BP_QJS_STATUS_TIMEOUT          1
#define BP_QJS_STATUS_OOM              2
#define BP_QJS_STATUS_EXCEPTION        3
#define BP_QJS_STATUS_HOST_CALL_NEEDED 4
#define BP_QJS_STATUS_ERR_HANDLE      -1
#define BP_QJS_STATUS_ERR_TOOBIG      -2

#define BP_QJS_REQ_HOST_CALL     1
#define BP_QJS_REQ_API_QUERY     2
#define BP_QJS_REQ_DESCRIBE_NS   3
#define BP_QJS_REQ_SEARCH_TOOLS  4
#define BP_QJS_REQ_DESCRIBE_TOOL 5
#define BP_QJS_REQ_GLOBAL_CALL   6

#define BP_QJS_SETTLE_JSON       0u
#define BP_QJS_SETTLE_RAW_STRING 1u
#define BP_QJS_SETTLE_UNDEFINED  2u
#define BP_QJS_SETTLE_ERR_PROPS  3u

typedef struct BpBuf {
    char *data;
    size_t len;
    size_t cap;
} BpBuf;

typedef struct BpPendingReq {
    int32_t kind;
    uint64_t call_id;
    char *ns;
    size_t ns_len;
    char *fn_name;
    size_t fn_len;
    char *args_json;
    size_t args_len;
} BpPendingReq;

typedef struct BpQjsSession {
    JSRuntime *rt;
    JSContext *ctx;
    JSValue prelude_api;
    JSValue prelude_run;
    JSValue prelude_settle;
    JSValue prelude_configure;
    JSValue prelude_configure_sandbox;

    size_t max_mem_bytes;
    size_t max_stack_bytes;
    bool deterministic;
    uint32_t seed;
    uint32_t prng_state;
    int64_t start_time_ms;
    int64_t virtual_time_ms;

    uint64_t timeout_ns;
    uint64_t elapsed_ns;
    uint64_t step_start_ns;
    bool in_step;

    bool timed_out;
    bool cancelled;
    bool oom;
    bool output_overflow;
    bool done;
    bool done_ok;
    bool has_return_value;
    uint64_t issued_count;

    BpBuf console_buf;
    size_t console_items;
    size_t output_chars;
    size_t output_items;
    BpBuf output_items_buf;
    BpBuf store_writes_buf;
    BpBuf result_buf;
    BpBuf error_buf;
    BpBuf error_stack_buf;

    BpPendingReq *reqs;
    size_t req_head;
    size_t req_tail;
    size_t req_count;
    size_t req_cap;
    size_t inflight_promises;
} BpQjsSession;

typedef struct BpSlot {
    BpQjsSession *sess;
    uint32_t gen;
    bool in_use;
} BpSlot;

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static BpSlot g_slots[BP_QJS_MAX_SESSIONS];
static uint32_t g_next_gen = 1u;

static inline uint64_t make_handle(uint32_t idx, uint32_t gen) {
    return ((uint64_t)gen << 32) | (uint64_t)(idx + 1u);
}

static BpQjsSession *lookup_session(uint64_t h) {
    if (h == 0) return NULL;
    uint32_t idx = (uint32_t)(h & 0xFFFFFFFFu) - 1u;
    uint32_t gen = (uint32_t)(h >> 32);
    if (idx >= BP_QJS_MAX_SESSIONS) return NULL;
    pthread_mutex_lock(&g_mu);
    BpQjsSession *s = (g_slots[idx].in_use && g_slots[idx].gen == gen) ? g_slots[idx].sess : NULL;
    pthread_mutex_unlock(&g_mu);
    return s;
}

static uint64_t now_monotonic_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ULL + (uint64_t)ts.tv_nsec;
}

static int64_t now_realtime_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    return (int64_t)ts.tv_sec * 1000000000LL + (int64_t)ts.tv_nsec;
}

static uint32_t bp_fnv1a_utf8(const char *s) {
    uint32_t hash = 0x811c9dc5u;
    for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
        hash ^= (uint32_t)*p;
        hash *= 0x01000193u;
    }
    return hash;
}

static uint32_t mulberry32_next(uint32_t *state) {
    uint32_t s = (*state += 0x6D2B79F5u);
    uint32_t t = (s ^ (s >> 15)) * (1u | s);
    t = (t + ((t ^ (t >> 7)) * (61u | t))) ^ t;
    return t ^ (t >> 14);
}

static void bp_buf_free(BpBuf *b) {
    free(b->data);
    b->data = NULL;
    b->len = 0;
    b->cap = 0;
}

static bool bp_buf_reserve(BpBuf *b, size_t need) {
    if (need <= b->cap) return true;
    size_t ncap = b->cap ? b->cap * 2u : 256u;
    while (ncap < need) ncap *= 2u;
    char *p = (char *)realloc(b->data, ncap);
    if (!p) return false;
    b->data = p;
    b->cap = ncap;
    return true;
}

static bool bp_buf_append(BpBuf *b, const char *src, size_t len) {
    if (len == 0) return true;
    if (!bp_buf_reserve(b, b->len + len + 1u)) return false;
    memcpy(b->data + b->len, src, len);
    b->len += len;
    b->data[b->len] = '\0';
    return true;
}

static void bp_buf_set(BpBuf *b, const char *src, size_t len) {
    b->len = 0;
    if (!src || len == 0) {
        if (b->data) b->data[0] = '\0';
        return;
    }
    if (bp_buf_reserve(b, len + 1u)) {
        memcpy(b->data, src, len);
        b->len = len;
        b->data[len] = '\0';
    }
}

static void bp_buf_set_cstr(BpBuf *b, const char *s) {
    if (!s) {
        bp_buf_set(b, NULL, 0);
        return;
    }
    bp_buf_set(b, s, strlen(s));
}

static bool bp_buf_append_json_str(BpBuf *b, const char *src, size_t len) {
    static const char hex[] = "0123456789abcdef";
    if (!bp_buf_append(b, "\"", 1u)) return false;
    for (size_t i = 0; i < len; i++) {
        unsigned char c = (unsigned char)src[i];
        switch (c) {
            case '"':  if (!bp_buf_append(b, "\\\"", 2u)) return false; break;
            case '\\': if (!bp_buf_append(b, "\\\\", 2u)) return false; break;
            case '\b': if (!bp_buf_append(b, "\\b", 2u)) return false; break;
            case '\f': if (!bp_buf_append(b, "\\f", 2u)) return false; break;
            case '\n': if (!bp_buf_append(b, "\\n", 2u)) return false; break;
            case '\r': if (!bp_buf_append(b, "\\r", 2u)) return false; break;
            case '\t': if (!bp_buf_append(b, "\\t", 2u)) return false; break;
            default:
                if (c < 0x20u) {
                    char esc[6] = { '\\', 'u', '0', '0', hex[(c >> 4) & 0xFu], hex[c & 0xFu] };
                    if (!bp_buf_append(b, esc, 6u)) return false;
                } else {
                    if (!bp_buf_append(b, (const char *)&c, 1u)) return false;
                }
                break;
        }
    }
    return bp_buf_append(b, "\"", 1u);
}

static char *bp_dup_str(const char *s, size_t len) {
    char *p = (char *)malloc(len + 1u);
    if (!p) return NULL;
    if (len > 0 && s) memcpy(p, s, len);
    p[len] = '\0';
    return p;
}

static void bp_req_free(BpPendingReq *r) {
    free(r->ns);
    free(r->fn_name);
    free(r->args_json);
    memset(r, 0, sizeof(*r));
}

static bool bp_req_push(BpQjsSession *s, int32_t kind, uint64_t call_id,
                        const char *ns, size_t ns_len,
                        const char *fn, size_t fn_len,
                        const char *args, size_t args_len) {
    if (s->req_count >= BP_QJS_MAX_PENDING_REQS) return false;
    if (s->req_count == s->req_cap) {
        size_t ncap = s->req_cap ? s->req_cap * 2u : 16u;
        BpPendingReq *nreqs = (BpPendingReq *)calloc(ncap, sizeof(BpPendingReq));
        if (!nreqs) return false;
        for (size_t i = 0; i < s->req_count; i++) {
            nreqs[i] = s->reqs[(s->req_head + i) % s->req_cap];
        }
        free(s->reqs);
        s->reqs = nreqs;
        s->req_head = 0;
        s->req_tail = s->req_count;
        s->req_cap = ncap;
    }
    BpPendingReq *slot = &s->reqs[s->req_tail];
    slot->kind = kind;
    slot->call_id = call_id;
    slot->ns = bp_dup_str(ns, ns_len);
    slot->ns_len = ns_len;
    slot->fn_name = bp_dup_str(fn, fn_len);
    slot->fn_len = fn_len;
    slot->args_json = bp_dup_str(args, args_len);
    slot->args_len = args_len;
    if (!slot->ns || !slot->fn_name || !slot->args_json) {
        bp_req_free(slot);
        return false;
    }
    s->req_tail = (s->req_tail + 1u) % s->req_cap;
    s->req_count++;
    s->inflight_promises++;
    return true;
}

/* QuickJS-NG runtime callbacks */
static int bp_qjs_random_bytes(void *opaque, uint8_t *buf, size_t len) {
    BpQjsSession *s = (BpQjsSession *)opaque;
    if (s && s->deterministic) {
        for (size_t i = 0; i < len; i += 4u) {
            uint32_t v = mulberry32_next(&s->prng_state);
            for (size_t b = 0; b < 4u && (i + b) < len; b++) {
                buf[i + b] = (uint8_t)(v >> (b * 8u));
            }
        }
        return 0;
    }
    size_t off = 0;
    while (off < len) {
        ssize_t n = getrandom(buf + off, len - off, 0);
        if (n <= 0) return -1;
        off += (size_t)n;
    }
    return 0;
}

static int64_t bp_qjs_realtime_clock(void *opaque) {
    BpQjsSession *s = (BpQjsSession *)opaque;
    if (s && s->deterministic) {
        return s->virtual_time_ms * 1000000LL;
    }
    return now_realtime_ns();
}

static int64_t bp_qjs_monotonic_clock(void *opaque) {
    BpQjsSession *s = (BpQjsSession *)opaque;
    if (s && s->deterministic) {
        int64_t delta = s->virtual_time_ms - s->start_time_ms;
        if (delta < 0) delta = 0;
        return delta * 1000000LL;
    }
    return (int64_t)now_monotonic_ns();
}

static int bp_qjs_tz_offset(void *opaque, int64_t time_ms) {
    (void)time_ms;
    BpQjsSession *s = (BpQjsSession *)opaque;
    if (s && s->deterministic) return 0;
    return 0;
}

static bool bp_qjs_check_timeout(BpQjsSession *s) {
    if (s->timed_out) return true;
    if (s->timeout_ns == 0) return false;
    uint64_t total = s->elapsed_ns;
    if (s->in_step) {
        uint64_t now = now_monotonic_ns();
        if (now > s->step_start_ns) total += (now - s->step_start_ns);
    }
    if (total >= s->timeout_ns) {
        s->timed_out = true;
        return true;
    }
    return false;
}

static int bp_qjs_interrupt_cb(JSContext *ctx, void *opaque) {
    (void)ctx;
    BpQjsSession *s = (BpQjsSession *)opaque;
    if (!s) return 0;
    if (s->done || s->output_overflow || s->cancelled) return 1;
    return bp_qjs_check_timeout(s) ? 1 : 0;
}

static void bp_step_begin(BpQjsSession *s) {
    s->step_start_ns = now_monotonic_ns();
    s->in_step = true;
}

static void bp_step_end(BpQjsSession *s) {
    if (s->in_step) {
        uint64_t now = now_monotonic_ns();
        if (now > s->step_start_ns) s->elapsed_ns += (now - s->step_start_ns);
        s->in_step = false;
    }
}

/* Native bridge functions passed exclusively to the frozen prelude */
static JSValue bp_emit_text_item(JSContext *ctx, JSValueConst val, bool is_console) {
    BpQjsSession *s = (BpQjsSession *)JS_GetContextOpaque(ctx);
    if (!s) return JS_UNDEFINED;
    if (s->done || s->output_overflow || s->cancelled) return JS_UNDEFINED;
    size_t len = 0;
    const char *txt = JS_ToCStringLen(ctx, &len, val);
    if (!txt) return JS_EXCEPTION;
    size_t next_chars = s->output_chars + len;
    size_t next_items = s->output_items + 1u;
    if (next_chars > BP_QJS_MAX_OUTPUT_CHARS || next_items > BP_QJS_MAX_OUTPUT_ITEMS) {
        JS_FreeCString(ctx, txt);
        s->output_overflow = true;
        s->done = true;
        s->done_ok = false;
        const char *limit_msg =
            "RangeError: script output exceeded the limit of 16777216 characters or 100000 text(), image(), and console calls. "
            "Print a summary instead, or write large data to a file with a tool.";
        bp_buf_set_cstr(&s->error_buf, limit_msg);
        return JS_ThrowRangeError(ctx,
            "script output exceeded the limit of 16777216 characters or 100000 text(), image(), and console calls. "
            "Print a summary instead, or write large data to a file with a tool.");
    }
    s->output_chars = next_chars;
    s->output_items = next_items;
    size_t sep = (s->console_buf.len > 0) ? 1u : 0u;
    if (s->console_buf.len + sep + len > BP_QJS_MAX_CONSOLE_BYTES) {
        JS_FreeCString(ctx, txt);
        s->output_overflow = true;
        s->done = true;
        s->done_ok = false;
        bp_buf_set_cstr(&s->error_buf,
            "RangeError: script output exceeded the limit of 16777216 characters or 100000 text(), image(), and console calls. "
            "Print a summary instead, or write large data to a file with a tool.");
        return JS_ThrowRangeError(ctx,
            "script output exceeded the limit of 16777216 characters or 100000 text(), image(), and console calls. "
            "Print a summary instead, or write large data to a file with a tool.");
    }
    if (sep > 0) bp_buf_append(&s->console_buf, "\n", 1u);
    bp_buf_append(&s->console_buf, txt, len);
    s->console_items++;

    if (s->output_items_buf.len > 0) bp_buf_append(&s->output_items_buf, ",", 1u);
    bp_buf_append(&s->output_items_buf, "{\"type\":\"text\",\"console\":", 25u);
    bp_buf_append(&s->output_items_buf, is_console ? "true" : "false", is_console ? 4u : 5u);
    bp_buf_append(&s->output_items_buf, ",\"text\":", 8u);
    bp_buf_append_json_str(&s->output_items_buf, txt, len);
    bp_buf_append(&s->output_items_buf, "}", 1u);

    JS_FreeCString(ctx, txt);
    return JS_UNDEFINED;
}

static JSValue js_bridge_console(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) return JS_UNDEFINED;
    return bp_emit_text_item(ctx, argv[0], true);
}

static JSValue js_bridge_text(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) return JS_UNDEFINED;
    return bp_emit_text_item(ctx, argv[0], false);
}

static JSValue js_bridge_image(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    BpQjsSession *s = (BpQjsSession *)JS_GetContextOpaque(ctx);
    if (!s || argc < 2) return JS_UNDEFINED;
    if (s->done || s->output_overflow || s->cancelled) return JS_UNDEFINED;
    size_t dlen = 0, mlen = 0;
    const char *data = JS_ToCStringLen(ctx, &dlen, argv[0]);
    if (!data) return JS_EXCEPTION;
    const char *mime = JS_ToCStringLen(ctx, &mlen, argv[1]);
    if (!mime) {
        JS_FreeCString(ctx, data);
        return JS_EXCEPTION;
    }
    size_t next_chars = s->output_chars + dlen;
    size_t next_items = s->output_items + 1u;
    if (next_chars > BP_QJS_MAX_OUTPUT_CHARS || next_items > BP_QJS_MAX_OUTPUT_ITEMS) {
        JS_FreeCString(ctx, mime);
        JS_FreeCString(ctx, data);
        s->output_overflow = true;
        s->done = true;
        s->done_ok = false;
        bp_buf_set_cstr(&s->error_buf,
            "RangeError: script output exceeded the limit of 16777216 characters or 100000 text(), image(), and console calls. "
            "Print a summary instead, or write large data to a file with a tool.");
        return JS_ThrowRangeError(ctx,
            "script output exceeded the limit of 16777216 characters or 100000 text(), image(), and console calls. "
            "Print a summary instead, or write large data to a file with a tool.");
    }
    s->output_chars = next_chars;
    s->output_items = next_items;
    if (s->output_items_buf.len > 0) bp_buf_append(&s->output_items_buf, ",", 1u);
    bp_buf_append(&s->output_items_buf, "{\"type\":\"image\",\"mimeType\":", 27u);
    bp_buf_append_json_str(&s->output_items_buf, mime, mlen);
    bp_buf_append(&s->output_items_buf, ",\"data\":", 8u);
    bp_buf_append_json_str(&s->output_items_buf, data, dlen);
    bp_buf_append(&s->output_items_buf, "}", 1u);
    JS_FreeCString(ctx, mime);
    JS_FreeCString(ctx, data);
    return JS_UNDEFINED;
}

static JSValue js_bridge_request(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    BpQjsSession *s = (BpQjsSession *)JS_GetContextOpaque(ctx);
    if (!s || argc < 5) return JS_ThrowTypeError(ctx, "bridge.request expects 5 args");

    int32_t kind = 0;
    int64_t call_id_i64 = 0;
    if (JS_ToInt32(ctx, &kind, argv[0]) < 0) return JS_EXCEPTION;
    if (JS_ToInt64(ctx, &call_id_i64, argv[1]) < 0) return JS_EXCEPTION;

    size_t ns_len = 0, fn_len = 0, args_len = 0;
    const char *ns = JS_ToCStringLen(ctx, &ns_len, argv[2]);
    if (!ns) return JS_EXCEPTION;
    const char *fn = JS_ToCStringLen(ctx, &fn_len, argv[3]);
    if (!fn) {
        JS_FreeCString(ctx, ns);
        return JS_EXCEPTION;
    }
    const char *args = "";
    bool free_args = false;
    if (!JS_IsUndefined(argv[4]) && !JS_IsNull(argv[4])) {
        args = JS_ToCStringLen(ctx, &args_len, argv[4]);
        if (!args) {
            JS_FreeCString(ctx, ns);
            JS_FreeCString(ctx, fn);
            return JS_EXCEPTION;
        }
        free_args = true;
    }

    uint64_t call_id = (uint64_t)call_id_i64;
    if (call_id > s->issued_count) s->issued_count = call_id;
    bool ok = bp_req_push(s, kind, call_id, ns, ns_len, fn, fn_len, args, args_len);
    JS_FreeCString(ctx, ns);
    JS_FreeCString(ctx, fn);
    if (free_args) JS_FreeCString(ctx, args);
    if (!ok) return JS_ThrowRangeError(ctx, "too many pending host calls");
    return JS_UNDEFINED;
}

static JSValue js_bridge_done(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    BpQjsSession *s = (BpQjsSession *)JS_GetContextOpaque(ctx);
    if (!s || argc < 3) return JS_UNDEFINED;

    int ok = JS_ToBool(ctx, argv[0]);
    int is_oom = JS_ToBool(ctx, argv[2]);
    s->done = true;
    s->done_ok = (ok > 0);
    if (is_oom > 0) s->oom = true;

    if (!JS_IsUndefined(argv[1]) && !JS_IsNull(argv[1])) {
        size_t len = 0;
        const char *payload = JS_ToCStringLen(ctx, &len, argv[1]);
        if (payload) {
            if (s->done_ok) {
                bp_buf_set(&s->result_buf, payload, len);
            } else {
                bp_buf_set(&s->error_buf, payload, len);
                if (strstr(payload, "out of memory") != NULL) s->oom = true;
            }
            JS_FreeCString(ctx, payload);
        }
    } else if (s->done_ok) {
        bp_buf_set_cstr(&s->result_buf, "null");
    }
    if (!s->done_ok && argc >= 4 && !JS_IsUndefined(argv[3]) && !JS_IsNull(argv[3])) {
        size_t slen = 0;
        const char *st = JS_ToCStringLen(ctx, &slen, argv[3]);
        if (st) {
            bp_buf_set(&s->error_stack_buf, st, slen);
            JS_FreeCString(ctx, st);
        }
    }
    if (s->done_ok && argc >= 5 && !JS_IsUndefined(argv[4]) && !JS_IsNull(argv[4])) {
        size_t wlen = 0;
        const char *sw = JS_ToCStringLen(ctx, &wlen, argv[4]);
        if (sw) {
            bp_buf_set(&s->store_writes_buf, sw, wlen);
            JS_FreeCString(ctx, sw);
        }
    }
    if (s->done_ok && argc >= 6) {
        s->has_return_value = (JS_ToBool(ctx, argv[5]) > 0);
    }
    return JS_UNDEFINED;
}

static JSValue js_bridge_virtual_now(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    (void)argc;
    (void)argv;
    BpQjsSession *s = (BpQjsSession *)JS_GetContextOpaque(ctx);
    if (!s) return JS_NewFloat64(ctx, 0.0);
    if (s->deterministic) return JS_NewFloat64(ctx, (double)s->virtual_time_ms);
    return JS_NewFloat64(ctx, (double)(now_realtime_ns() / 1000000LL));
}

static JSValue js_bridge_virtual_elapsed(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    (void)argc;
    (void)argv;
    BpQjsSession *s = (BpQjsSession *)JS_GetContextOpaque(ctx);
    if (!s) return JS_NewFloat64(ctx, 0.0);
    if (s->deterministic) {
        int64_t d = s->virtual_time_ms - s->start_time_ms;
        return JS_NewFloat64(ctx, (double)(d < 0 ? 0 : d));
    }
    return JS_NewFloat64(ctx, (double)(now_monotonic_ns() / 1000000ULL));
}

static const char *PRELUDE_JS =
"(function (bridge, seed, deterministic) {\n"
"  'use strict';\n"
"  const stringify = JSON.stringify;\n"
"  const parse = JSON.parse;\n"
"  const promiseThen = Promise.prototype.then;\n"
"  const ErrorCtor = Error;\n"
"  const TypeErrorCtor = TypeError;\n"
"  const RangeErrorCtor = RangeError;\n"
"  const MAX_STORE_VALUE_CHARS = 262144;\n"
"  const MAX_STORE_TOTAL_CHARS = 1048576;\n"
"  const STORE_HINT = 'store() is for small state such as IDs or summaries. Show images with image(), keep large data in variables, or write it to a file with a tool.';\n"
"  const IMAGE_HELPER_EXPECTS = 'image expects a non-empty image URL string, an object with image_url, or an image block { type: \"image\", data, mimeType }';\n"
"  const IMAGE_SIGNATURES = [\n"
"    ['image/png', /^iVBORw0KGg/],\n"
"    ['image/jpeg', /^[/]9j[/](?!9)/],\n"
"    ['image/gif', /^R0lGOD[dl]h/],\n"
"    ['image/webp', /^UklG.{8}RUJQ/]\n"
"  ];\n"
"  const pending = new Map();\n"
"  const storeState = new Map();\n"
"  const storeSet = new Map();\n"
"  const storeDel = new Set();\n"
"  let storedChars = 0;\n"
"  let allToolsArr = Object.freeze([]);\n"
"  let nextCallId = 1;\n"
"  let finished = false;\n"
"\n"
"  if (deterministic) {\n"
"    let prngState = seed >>> 0;\n"
"    const mulberry32 = function random() {\n"
"      prngState = (prngState + 0x6D2B79F5) >>> 0;\n"
"      let t = Math.imul(prngState ^ (prngState >>> 15), 1 | prngState);\n"
"      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;\n"
"      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;\n"
"    };\n"
"    Object.defineProperty(Math, 'random', { value: mulberry32, writable: false, enumerable: false, configurable: false });\n"
"    Object.defineProperty(Date, 'now', { value: function now() { return bridge.virtualNow(); }, writable: false, enumerable: false, configurable: false });\n"
"  }\n"
"  Object.defineProperty(globalThis, 'performance', {\n"
"    value: Object.freeze({ now: function now() { return bridge.virtualElapsed(); } }),\n"
"    writable: false, enumerable: true, configurable: false\n"
"  });\n"
"\n"
"  function messageOf(error) {\n"
"    const m = (error.message !== undefined && error.message !== null) ? String(error.message) : '';\n"
"    const match = error.name === 'ReferenceError' ? /^(\\S+) is not initialized$/.exec(m) : null;\n"
"    const name = match ? match[1] : undefined;\n"
"    return name !== undefined && name in globalThis\n"
"      ? m + ': the script declares its own ' + name + ', which hides the global ' + name + '; name the variable differently'\n"
"      : m;\n"
"  }\n"
"\n"
"  function errorText(error) {\n"
"    const m = messageOf(error);\n"
"    const head = m ? (String(error.name) + ': ' + m) : String(error.name);\n"
"    const frames = typeof error.stack === 'string'\n"
"      ? error.stack.split('\\n').filter((line) => line.trim() && !line.includes('codemode-prelude.js'))\n"
"      : [];\n"
"    return [head, ...frames].join('\\n');\n"
"  }\n"
"\n"
"  function formatValue(v) {\n"
"    if (typeof v === 'string') return v;\n"
"    if (v instanceof ErrorCtor) return errorText(v);\n"
"    if (typeof v === 'number') return String(v);\n"
"    try {\n"
"      const j = stringify(v);\n"
"      return j === undefined ? String(v) : j;\n"
"    } catch {\n"
"      return String(v);\n"
"    }\n"
"  }\n"
"\n"
"  function outputText(v) {\n"
"    if (v === undefined || v === null || (typeof v !== 'object' && typeof v !== 'function')) return String(v);\n"
"    const j = stringify(v);\n"
"    return j === undefined ? String(v) : j;\n"
"  }\n"
"  function text(v) {\n"
"    let s;\n"
"    try {\n"
"      s = outputText(v);\n"
"    } catch (e) {\n"
"      throw new TypeErrorCtor(e instanceof ErrorCtor ? e.message : String(e));\n"
"    }\n"
"    if (finished) return;\n"
"    bridge.text(s);\n"
"  }\n"
"\n"
"  function imageUrl(input) {\n"
"    if (typeof input === 'string') return input;\n"
"    if (typeof input !== 'object' || input === null || Array.isArray(input)) {\n"
"      throw new TypeErrorCtor(IMAGE_HELPER_EXPECTS);\n"
"    }\n"
"    if (input.image_url !== undefined) {\n"
"      if (typeof input.image_url !== 'string') throw new TypeErrorCtor(IMAGE_HELPER_EXPECTS);\n"
"      return input.image_url;\n"
"    }\n"
"    if (typeof input.type !== 'string') throw new TypeErrorCtor(IMAGE_HELPER_EXPECTS);\n"
"    if (input.type !== 'image') {\n"
"      throw new TypeErrorCtor('image only accepts image blocks, got \"' + input.type + '\"');\n"
"    }\n"
"    if (typeof input.data !== 'string' || input.data === '') {\n"
"      throw new TypeErrorCtor('image expected image block data');\n"
"    }\n"
"    if (input.data.toLowerCase().startsWith('data:')) return input.data;\n"
"    return 'data:;base64,' + input.data;\n"
"  }\n"
"\n"
"  function image(input) {\n"
"    const url = imageUrl(input);\n"
"    if (url === '') throw new TypeErrorCtor(IMAGE_HELPER_EXPECTS);\n"
"    const colon = url.indexOf(':');\n"
"    const scheme = colon === -1 ? '' : url.slice(0, colon).toLowerCase();\n"
"    if (scheme === 'http' || scheme === 'https') {\n"
"      throw new TypeErrorCtor('remote image URLs are not supported in tool outputs. Pass a base64 data URI instead');\n"
"    }\n"
"    const comma = url.indexOf(',');\n"
"    const header = comma === -1 ? [] : url.slice(colon + 1, comma).split(';');\n"
"    if (scheme !== 'data' || comma === -1 || header.slice(1).every(function (part) { return part.toLowerCase() !== 'base64'; })) {\n"
"      throw new TypeErrorCtor('invalid image output. Pass a base64 data URI instead');\n"
"    }\n"
"    const data = url.slice(comma + 1).replace(/\\s+/g, '');\n"
"    if (data.length === 0 || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {\n"
"      throw new TypeErrorCtor('invalid image output. The image data is not valid base64 (truncated or corrupted?)');\n"
"    }\n"
"    const head = data.slice(0, 16);\n"
"    const sig = IMAGE_SIGNATURES.find(function (entry) { return entry[1].test(head); });\n"
"    if (!sig) {\n"
"      throw new TypeErrorCtor('invalid image output. The image data is not a PNG, JPEG, GIF, or WebP image');\n"
"    }\n"
"    if (finished) return;\n"
"    bridge.image(data, sig[0]);\n"
"  }\n"
"\n"
"  function load(key) {\n"
"    if (typeof key !== 'string') throw new TypeErrorCtor('load() key must be a string');\n"
"    if (!storeState.has(key)) return undefined;\n"
"    const raw = storeState.get(key);\n"
"    return raw === undefined ? undefined : parse(raw);\n"
"  }\n"
"\n"
"  function store(key, value) {\n"
"    if (typeof key !== 'string') throw new TypeErrorCtor('store() key must be a string');\n"
"    const previous = storeState.has(key) ? key.length + storeState.get(key).length : 0;\n"
"    if (value === undefined) {\n"
"      storeState.delete(key);\n"
"      storedChars -= previous;\n"
"      storeSet.delete(key);\n"
"      storeDel.add(key);\n"
"      return;\n"
"    }\n"
"    let serialized;\n"
"    try {\n"
"      serialized = stringify(value);\n"
"    } catch (e) {\n"
"      throw new TypeErrorCtor('store(' + stringify(key) + ') value is not JSON-serializable: ' + formatValue(e));\n"
"    }\n"
"    if (serialized === undefined) {\n"
"      throw new TypeErrorCtor('store(' + stringify(key) + ') value is not JSON-serializable');\n"
"    }\n"
"    if (serialized.length > MAX_STORE_VALUE_CHARS) {\n"
"      throw new RangeErrorCtor('store(' + stringify(key) + ') value has ' + serialized.length + ' characters of JSON, more than the limit of ' + MAX_STORE_VALUE_CHARS + '. ' + STORE_HINT);\n"
"    }\n"
"    const nextTotal = storedChars - previous + key.length + serialized.length;\n"
"    if (nextTotal > MAX_STORE_TOTAL_CHARS) {\n"
"      throw new RangeErrorCtor('store is full: stored values would exceed ' + MAX_STORE_TOTAL_CHARS + ' characters of JSON. Delete keys with store(key, undefined). ' + STORE_HINT);\n"
"    }\n"
"    storeState.set(key, serialized);\n"
"    storedChars = nextTotal;\n"
"    storeSet.set(key, serialized);\n"
"    storeDel.delete(key);\n"
"  }\n"
"\n"
"  function serializeStoreWrites() {\n"
"    if (storeSet.size === 0 && storeDel.size === 0) return '';\n"
"    const setObj = Object.create(null);\n"
"    for (const [k, v] of storeSet.entries()) { setObj[k] = parse(v); }\n"
"    return stringify({ set: setObj, delete: Array.from(storeDel) });\n"
"  }\n"
"\n"
"  function exit() {\n"
"    if (finished) return;\n"
"    finished = true;\n"
"    bridge.done(true, 'null', false, '', serializeStoreWrites(), false);\n"
"    throw new ErrorCtor('__codemode_exit__');\n"
"  }\n"
"\n"
"  const consoleObj = {};\n"
"  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {\n"
"    consoleObj[level] = function (...args) {\n"
"      const line = args.map(formatValue).join(' ');\n"
"      if (finished) return;\n"
"      bridge.console(line);\n"
"    };\n"
"  }\n"
"  Object.freeze(consoleObj);\n"
"  Object.defineProperty(globalThis, 'console', { value: consoleObj, writable: false, enumerable: true, configurable: false });\n"
"  Object.defineProperty(globalThis, 'text', { value: text, writable: false, enumerable: true, configurable: false });\n"
"  Object.defineProperty(globalThis, 'image', { value: image, writable: false, enumerable: true, configurable: false });\n"
"  Object.defineProperty(globalThis, 'load', { value: load, writable: false, enumerable: true, configurable: false });\n"
"  Object.defineProperty(globalThis, 'store', { value: store, writable: false, enumerable: true, configurable: false });\n"
"  Object.defineProperty(globalThis, 'exit', { value: exit, writable: false, enumerable: true, configurable: false });\n"
"  Object.defineProperty(globalThis, 'ALL_TOOLS', { get: function () { return allToolsArr; }, enumerable: true, configurable: false });\n"
"\n"
"  function enqueueRequest(kind, ns, fnName, argsJson, parseJsonResult) {\n"
"    return new Promise((resolve, reject) => {\n"
"      const id = nextCallId++;\n"
"      pending.set(id, { resolve, reject, parseJsonResult, kind });\n"
"      bridge.request(kind, id, ns, fnName, argsJson);\n"
"    });\n"
"  }\n"
"\n"
"  function hostCall(namespace, fn, argsJson) {\n"
"    if (typeof namespace !== 'string' || typeof fn !== 'string') {\n"
"      return Promise.reject(new TypeErrorCtor('hostCall(namespace, fn, argsJson) expects string namespace and fn'));\n"
"    }\n"
"    let serialized;\n"
"    if (argsJson === undefined) serialized = '{}';\n"
"    else if (typeof argsJson === 'string') {\n"
"      let isJson = false;\n"
"      try { parse(argsJson); isJson = true; } catch {}\n"
"      if (isJson) serialized = argsJson;\n"
"      else { try { serialized = stringify(argsJson); } catch (e) { return Promise.reject(e); } }\n"
"    } else {\n"
"      try { serialized = stringify(argsJson); } catch (e) { return Promise.reject(e); }\n"
"    }\n"
"    return enqueueRequest(1, namespace, fn, serialized, true);\n"
"  }\n"
"\n"
"  function api(query, opts) {\n"
"    let q;\n"
"    if (opts !== undefined && opts !== null) {\n"
"      const payload = { target: typeof query === 'string' ? query : String(query) };\n"
"      if (typeof opts === 'string') payload.query = opts;\n"
"      else if (typeof opts === 'object') {\n"
"        if (typeof opts.query === 'string') payload.query = opts.query;\n"
"        if (typeof opts.namespace === 'string') payload.namespace = opts.namespace;\n"
"        if (typeof opts.limit === 'number') payload.limit = opts.limit;\n"
"      }\n"
"      q = stringify(payload);\n"
"    } else if (typeof query === 'string') q = query;\n"
"    else if (query === undefined || query === null) q = '';\n"
"    else {\n"
"      try { q = stringify(query); } catch { q = String(query); }\n"
"    }\n"
"    return enqueueRequest(2, '', 'api', q, false);\n"
"  }\n"
"\n"
"  function describeNamespace(ns) {\n"
"    if (typeof ns !== 'string') {\n"
"      return Promise.reject(new TypeErrorCtor('describeNamespace() expects a namespace name'));\n"
"    }\n"
"    return enqueueRequest(3, ns, 'describeNamespace', '', true);\n"
"  }\n"
"\n"
"  function searchTools(query, opts) {\n"
"    if (typeof query !== 'string') {\n"
"      return Promise.reject(new TypeErrorCtor('searchTools() expects a query string'));\n"
"    }\n"
"    const payload = { query: query };\n"
"    if (opts !== undefined && opts !== null) {\n"
"      if (typeof opts !== 'object') {\n"
"        return Promise.reject(new TypeErrorCtor('searchTools() options must be an object'));\n"
"      }\n"
"      if (opts.limit !== undefined) {\n"
"        if (typeof opts.limit !== 'number' || !Number.isInteger(opts.limit) || opts.limit <= 0) {\n"
"          return Promise.reject(new TypeErrorCtor('searchTools() limit must be a positive integer'));\n"
"        }\n"
"        payload.limit = opts.limit;\n"
"      }\n"
"      if (opts.namespace !== undefined && opts.namespace !== null) {\n"
"        if (typeof opts.namespace !== 'string') {\n"
"          return Promise.reject(new TypeErrorCtor('searchTools() namespace must be a string'));\n"
"        }\n"
"        payload.namespace = opts.namespace;\n"
"      }\n"
"    }\n"
"    return enqueueRequest(4, '', 'searchTools', stringify(payload), true);\n"
"  }\n"
"\n"
"  function describeTool(name) {\n"
"    if (typeof name !== 'string') {\n"
"      return Promise.reject(new TypeErrorCtor('describeTool() expects a tool name'));\n"
"    }\n"
"    return enqueueRequest(5, name, 'describeTool', name, false);\n"
"  }\n"
"\n"
"  const nsProxyCache = new Map();\n"
"  const readOnlySet = function () { return false; };\n"
"  const readOnlyDefine = function () { return false; };\n"
"  const readOnlyDelete = function () { return false; };\n"
"  const readOnlyProto = function () { return null; };\n"
"  function makeNamespaceProxy(ns) {\n"
"    if (nsProxyCache.has(ns)) return nsProxyCache.get(ns);\n"
"    const target = function (args) {\n"
"      return hostCall('', ns, args === undefined ? '{}' : args);\n"
"    };\n"
"    const proxy = new Proxy(target, {\n"
"      apply(_target, _thisArg, argList) {\n"
"        const args = argList.length > 0 ? argList[0] : undefined;\n"
"        return hostCall('', ns, args === undefined ? '{}' : args);\n"
"      },\n"
"      get(_target, prop) {\n"
"        if (typeof prop !== 'string' || prop === 'then' || prop === 'toJSON') return undefined;\n"
"        return makeSubProxy(ns, prop);\n"
"      },\n"
"      has: readOnlySet,\n"
"      set: readOnlySet,\n"
"      defineProperty: readOnlyDefine,\n"
"      deleteProperty: readOnlyDelete,\n"
"      getPrototypeOf: readOnlyProto\n"
"    });\n"
"    nsProxyCache.set(ns, proxy);\n"
"    return proxy;\n"
"  }\n"
"  function makeSubProxy(ns, prop) {\n"
"    const key = ns + '\\0' + prop;\n"
"    if (nsProxyCache.has(key)) return nsProxyCache.get(key);\n"
"    const target = function (args) {\n"
"      return hostCall(ns, prop, args === undefined ? '{}' : args);\n"
"    };\n"
"    const proxy = new Proxy(target, {\n"
"      apply(_target, _thisArg, argList) {\n"
"        const args = argList.length > 0 ? argList[0] : undefined;\n"
"        return hostCall(ns, prop, args === undefined ? '{}' : args);\n"
"      },\n"
"      get(_target, sub) {\n"
"        if (typeof sub !== 'string' || sub === 'then' || sub === 'toJSON') return undefined;\n"
"        return makeSubProxy(ns + '__' + prop, sub);\n"
"      },\n"
"      has: readOnlySet,\n"
"      set: readOnlySet,\n"
"      defineProperty: readOnlyDefine,\n"
"      deleteProperty: readOnlyDelete,\n"
"      getPrototypeOf: readOnlyProto\n"
"    });\n"
"    nsProxyCache.set(key, proxy);\n"
"    return proxy;\n"
"  }\n"
"  const toolsProxy = new Proxy(Object.create(null), {\n"
"    get(_target, prop) {\n"
"      if (typeof prop !== 'string' || prop === 'then' || prop === 'toJSON') return undefined;\n"
"      return makeNamespaceProxy(prop);\n"
"    },\n"
"    has: readOnlySet,\n"
"    set: readOnlySet,\n"
"    defineProperty: readOnlyDefine,\n"
"    deleteProperty: readOnlyDelete,\n"
"    getPrototypeOf: readOnlyProto\n"
"  });\n"
"\n"
"  let activeToolsProxy = toolsProxy;\n"
"  let activeApi = api;\n"
"  Object.defineProperty(globalThis, 'hostCall', { value: hostCall, writable: false, enumerable: true, configurable: false });\n"
"  Object.defineProperty(globalThis, 'api', { get: function () { return activeApi; }, enumerable: true, configurable: false });\n"
"  Object.defineProperty(globalThis, 'describeNamespace', { value: describeNamespace, writable: false, enumerable: true, configurable: false });\n"
"  Object.defineProperty(globalThis, 'searchTools', { value: searchTools, writable: false, enumerable: true, configurable: false });\n"
"  Object.defineProperty(globalThis, 'describeTool', { value: describeTool, writable: false, enumerable: true, configurable: false });\n"
"  Object.defineProperty(globalThis, 'tools', { get: function () { return activeToolsProxy; }, enumerable: true, configurable: false });\n"
"\n"
"  // Lockdown built-in intrinsics with override-mistake-safe accessors.\n"
"  (function lockdown() {\n"
"    const OVERRIDABLE = new Set(['constructor', 'name', 'message', 'toString', 'toLocaleString', 'valueOf', 'toJSON']);\n"
"    const seen = new Set([globalThis]);\n"
"    const queue = [];\n"
"    const add = (value) => {\n"
"      if ((typeof value === 'object' && value !== null) || typeof value === 'function') {\n"
"        if (!seen.has(value)) { seen.add(value); queue.push(value); }\n"
"      }\n"
"    };\n"
"    function allowOverride(object, key, value, enumerable) {\n"
"      const desc = Object.getOwnPropertyDescriptor({\n"
"        get accessor() { return value; },\n"
"        set accessor(next) {\n"
"          if (this === object) throw new TypeErrorCtor('Cannot assign to read only property ' + String(key) + ' of a built-in');\n"
"          if ((typeof this !== 'object' || this === null) && typeof this !== 'function') return;\n"
"          Object.defineProperty(this, key, { value: next, writable: true, enumerable: true, configurable: true });\n"
"        }\n"
"      }, 'accessor');\n"
"      Object.defineProperty(object, key, { get: desc.get, set: desc.set, enumerable, configurable: false });\n"
"      add(desc.get);\n"
"      add(desc.set);\n"
"    }\n"
"    for (const key of Reflect.ownKeys(globalThis)) {\n"
"      const d = Object.getOwnPropertyDescriptor(globalThis, key);\n"
"      add(d.value); add(d.get); add(d.set);\n"
"      if ('value' in d && d.configurable) {\n"
"        Object.defineProperty(globalThis, key, { writable: false, configurable: false });\n"
"      }\n"
"    }\n"
"    add(Object.getPrototypeOf(function* () {}));\n"
"    add(Object.getPrototypeOf(async function () {}));\n"
"    add(Object.getPrototypeOf(async function* () {}));\n"
"    add(Object.getPrototypeOf(Int8Array));\n"
"    add(Object.getPrototypeOf([][Symbol.iterator]()));\n"
"    add(Object.getPrototypeOf(new Map()[Symbol.iterator]()));\n"
"    add(Object.getPrototypeOf(new Set()[Symbol.iterator]()));\n"
"    add(Object.getPrototypeOf(''[Symbol.iterator]()));\n"
"    add(Object.getPrototypeOf(/a/[Symbol.matchAll]('')));\n"
"    if (typeof Iterator === 'function') {\n"
"      if (typeof Iterator.prototype.map === 'function') add(Object.getPrototypeOf([].values().map((x) => x)));\n"
"      if (typeof Iterator.from === 'function') add(Object.getPrototypeOf(Iterator.from({ next() {} })));\n"
"    }\n"
"    while (queue.length > 0) {\n"
"      const obj = queue.pop();\n"
"      add(Object.getPrototypeOf(obj));\n"
"      const descs = Object.getOwnPropertyDescriptors(obj);\n"
"      for (const key of Reflect.ownKeys(descs)) {\n"
"        const d = descs[key];\n"
"        if ('value' in d) {\n"
"          add(d.value);\n"
"          if (d.writable && d.configurable && (obj === Object.prototype || OVERRIDABLE.has(key))) {\n"
"            allowOverride(obj, key, d.value, d.enumerable);\n"
"          }\n"
"        } else { add(d.get); add(d.set); }\n"
"      }\n"
"      Object.freeze(obj);\n"
"    }\n"
"  })();\n"
"\n"
"  function stripPreludeFrames(stack) {\n"
"    if (typeof stack !== 'string') return '';\n"
"    return stack.split('\\n').filter((line) => !line.includes('codemode-prelude.js')).join('\\n').trim();\n"
"  }\n"
"\n"
"  function reportError(err) {\n"
"    if (finished) return;\n"
"    finished = true;\n"
"    let isOom = false;\n"
"    let msg = 'Unknown error';\n"
"    let stack = '';\n"
"    try {\n"
"      if (err instanceof ErrorCtor) {\n"
"        const name = String(err.name);\n"
"        const m = messageOf(err);\n"
"        if (name === 'InternalError' && m.includes('out of memory')) isOom = true;\n"
"        msg = m ? (name + ': ' + m) : name;\n"
"        stack = errorText(err);\n"
"      } else {\n"
"        msg = formatValue(err);\n"
"      }\n"
"    } catch {\n"
"      msg = 'The script threw a value that cannot be described';\n"
"    }\n"
"    bridge.done(false, msg, isOom, stack, '', false);\n"
"  }\n"
"\n"
"  function reportSuccess(value) {\n"
"    if (finished) return;\n"
"    finished = true;\n"
"    let json = 'null';\n"
"    const hasReturn = (value !== undefined);\n"
"    try {\n"
"      if (value !== undefined) {\n"
"        const s = stringify(value);\n"
"        json = s === undefined ? 'null' : s;\n"
"      }\n"
"    } catch (e) {\n"
"      finished = false;\n"
"      reportError(e);\n"
"      return;\n"
"    }\n"
"    bridge.done(true, json, false, '', serializeStoreWrites(), hasReturn);\n"
"  }\n"
"\n"
"  return {\n"
"    configure(storeJson, allToolsJson) {\n"
"      storeState.clear();\n"
"      storeSet.clear();\n"
"      storeDel.clear();\n"
"      storedChars = 0;\n"
"      if (typeof storeJson === 'string' && storeJson !== '') {\n"
"        try {\n"
"          const obj = parse(storeJson);\n"
"          if (obj && typeof obj === 'object' && !Array.isArray(obj)) {\n"
"            for (const k of Object.keys(obj)) {\n"
"              const s = stringify(obj[k]);\n"
"              if (s !== undefined) {\n"
"                storeState.set(k, s);\n"
"                storedChars += k.length + s.length;\n"
"              }\n"
"            }\n"
"          }\n"
"        } catch {}\n"
"      }\n"
"      if (typeof allToolsJson === 'string' && allToolsJson !== '') {\n"
"        try {\n"
"          const arr = parse(allToolsJson);\n"
"          if (Array.isArray(arr)) {\n"
"            for (const item of arr) {\n"
"              if (item && typeof item === 'object') Object.freeze(item);\n"
"            }\n"
"            allToolsArr = Object.freeze(arr);\n"
"          }\n"
"        } catch {}\n"
"      }\n"
"    },\n"
"    configureSandbox(toolsJson, globalsJson, pendingJson, storeJson) {\n"
"      storeState.clear();\n"
"      storeSet.clear();\n"
"      storeDel.clear();\n"
"      storedChars = 0;\n"
"      if (typeof storeJson === 'string' && storeJson !== '') {\n"
"        try {\n"
"          const obj = parse(storeJson);\n"
"          if (obj && typeof obj === 'object' && !Array.isArray(obj)) {\n"
"            for (const k of Object.keys(obj)) {\n"
"              const s = stringify(obj[k]);\n"
"              if (s !== undefined) {\n"
"                storeState.set(k, s);\n"
"                storedChars += k.length + s.length;\n"
"              }\n"
"            }\n"
"          }\n"
"        } catch {}\n"
"      }\n"
"      const toIdent = (name) => {\n"
"        let id = '';\n"
"        for (const ch of name) {\n"
"          const ok = id === '' ? /^[A-Za-z_$]$/.test(ch) : /^[A-Za-z0-9_$]$/.test(ch);\n"
"          id += ok ? ch : '_';\n"
"        }\n"
"        return id === '' ? '_' : id;\n"
"      };\n"
"      const comparable = (name) => name.toLowerCase().replace(/[^a-z0-9]/g, '');\n"
"      const segmentsOf = (name) => name.split('__').map(comparable);\n"
"      const startsWith = (segs, start) => start.every((seg, i) => segs[i] === seg);\n"
"      const caller = (kindNum, name, spread) => function (...args) {\n"
"        return new Promise((resolve, reject) => {\n"
"          let json;\n"
"          try {\n"
"            const payload = spread ? args : args[0];\n"
"            json = payload === undefined ? undefined : stringify(payload);\n"
"          } catch (e) {\n"
"            reject(e);\n"
"            return;\n"
"          }\n"
"          const id = nextCallId++;\n"
"          pending.set(id, { resolve, reject, parseJsonResult: true, kind: kindNum });\n"
"          bridge.request(kindNum, id, '', name, json);\n"
"        });\n"
"      };\n"
"      const apiCaller = function (...args) {\n"
"        return new Promise((resolve, reject) => {\n"
"          let payload;\n"
"          try {\n"
"            if (args.length === 1 && typeof args[0] === 'string') payload = args[0];\n"
"            else if (args.length === 1) {\n"
"              const v = args[0];\n"
"              payload = (v !== null && typeof v === 'object') ? stringify(v) : String(v);\n"
"            } else {\n"
"              const norm = args.map((a) => {\n"
"                if (typeof a === 'string') return a;\n"
"                if (a !== null && typeof a === 'object') return parse(stringify(a));\n"
"                return String(a);\n"
"              });\n"
"              payload = stringify(norm);\n"
"            }\n"
"          } catch (e) {\n"
"            reject(e);\n"
"            return;\n"
"          }\n"
"          const id = nextCallId++;\n"
"          pending.set(id, { resolve, reject, parseJsonResult: true, kind: 6 });\n"
"          bridge.request(6, id, '', 'api', stringify([payload]));\n"
"        });\n"
"      };\n"
"      function guard(target, label, names, hint, fallback, apply) {\n"
"        return new Proxy(target, {\n"
"          apply,\n"
"          get(object, property, receiver) {\n"
"            if (typeof property !== 'string' || property in object || property in Object.prototype || property === 'then' || property === 'toJSON') {\n"
"              return Reflect.get(object, property, receiver);\n"
"            }\n"
"            const wanted = comparable(property);\n"
"            const exact = names.filter((n) => comparable(n) === wanted);\n"
"            if (exact.length === 1) return Reflect.get(object, exact[0], receiver);\n"
"            const found = fallback ? fallback(property) : undefined;\n"
"            if (found !== undefined) return found;\n"
"            const close = exact.length > 0 ? exact : names.filter((n) => wanted && (comparable(n).includes(wanted) || wanted.includes(comparable(n))));\n"
"            let message = label + '.' + property + ' does not exist.';\n"
"            if (close.length > 0) message += ' Did you mean ' + close.slice(0, 5).map((n) => label + '.' + n).join(', ') + '?';\n"
"            else if (names.length <= 20) message += ' Available: ' + names.join(', ') + '.';\n"
"            if (hint) message += ' ' + hint(property);\n"
"            message += ' Check for a member with \"' + property + '\" in ' + label + '.';\n"
"            throw new TypeErrorCtor(message);\n"
"          }\n"
"        });\n"
"      }\n"
"      const parsedTools = (typeof toolsJson === 'string' && toolsJson !== '') ? parse(toolsJson) : [];\n"
"      const parsedGlobals = (typeof globalsJson === 'string' && globalsJson !== '') ? parse(globalsJson) : [];\n"
"      const parsedPending = (typeof pendingJson === 'string' && pendingJson !== '') ? parse(pendingJson) : [];\n"
"      const strictTools = Object.create(null);\n"
"      const nextAll = [];\n"
"      for (const entry of parsedTools) {\n"
"        const name = entry.name;\n"
"        const jsName = (typeof entry.jsName === 'string' && entry.jsName !== '') ? entry.jsName : toIdent(name);\n"
"        const description = typeof entry.description === 'string' ? entry.description : '';\n"
"        const fn = caller(1, name, false);\n"
"        if (!(jsName in strictTools)) {\n"
"          strictTools[jsName] = fn;\n"
"          nextAll.push(Object.freeze({ name: jsName, description }));\n"
"        }\n"
"        if (!(name in strictTools)) strictTools[name] = fn;\n"
"      }\n"
"      Object.freeze(strictTools);\n"
"      allToolsArr = Object.freeze(nextAll);\n"
"      const hasApi = parsedGlobals.some((g) => g.name === 'api');\n"
"      const toolNames = nextAll.map((t) => t.name);\n"
"      const toolSegments = toolNames.map(segmentsOf);\n"
"      const toolsHint = (prefix) => (property) =>\n"
"        hasApi ? 'await api(\"' + prefix + property + '\") shows the APIs it may mean.' : 'ALL_TOOLS lists every tool.';\n"
"      const pendingNamespaces = parsedPending.map((name) => ({ name, segments: segmentsOf(name) }));\n"
"      const namespaces = new Map();\n"
"      function pendingOf(prefix) {\n"
"        const segments = segmentsOf(prefix);\n"
"        let under;\n"
"        for (const ns of pendingNamespaces) {\n"
"          const below = segments.length > ns.segments.length && startsWith(segments, ns.segments);\n"
"          if (below && (under === undefined || ns.segments.length > under.segments.length)) under = ns;\n"
"        }\n"
"        if (under === undefined && !pendingNamespaces.some((ns) => startsWith(ns.segments, segments))) return undefined;\n"
"        const label = 'tools.' + prefix;\n"
"        const target = under === undefined\n"
"          ? function () {}\n"
"          : caller(1, [under.name, ...prefix.split('__').slice(under.segments.length)].join('__'), false);\n"
"        return new Proxy(target, {\n"
"          get(object, property, receiver) {\n"
"            if (typeof property !== 'string' || property === 'then' || property === 'toJSON') return undefined;\n"
"            if (under !== undefined && property in object) return Reflect.get(object, property, receiver);\n"
"            const found = namespaceOf(prefix + '__' + property);\n"
"            if (found === undefined) throw new TypeErrorCtor(label + '.' + property + ' does not exist.');\n"
"            return found;\n"
"          },\n"
"          apply(object, self, args) {\n"
"            if (under !== undefined) return Reflect.apply(object, self, args);\n"
"            throw new TypeErrorCtor(label + ' is a namespace, not a tool: call one of its tools, ' + label + '.<tool>(args).');\n"
"          }\n"
"        });\n"
"      }\n"
"      function namespaceOf(prefix) {\n"
"        if (namespaces.has(prefix)) return namespaces.get(prefix);\n"
"        const members = function () {};\n"
"        const keys = [];\n"
"        const segments = segmentsOf(prefix);\n"
"        toolNames.forEach((name, idx) => {\n"
"          if (toolSegments[idx].length <= segments.length || !startsWith(toolSegments[idx], segments)) return;\n"
"          const key = name.split('__').slice(segments.length).join('__');\n"
"          if (keys.includes(key)) return;\n"
"          keys.push(key);\n"
"          Object.defineProperty(members, key, { value: strictTools[name], enumerable: true });\n"
"        });\n"
"        const label = 'tools.' + prefix;\n"
"        const called = () => {\n"
"          throw new TypeErrorCtor(\n"
"            label + ' is a namespace, not a tool: call one of its tools, ' + label + '.' + keys[0] + '(args). ' +\n"
"              (hasApi ? 'await api(\"' + prefix + '\") shows them.' : 'ALL_TOOLS lists every tool.')\n"
"          );\n"
"        };\n"
"        const value = keys.length === 0\n"
"          ? pendingOf(prefix)\n"
"          : guard(Object.freeze(members), label, keys, toolsHint(prefix + '__'), (p) => namespaceOf(prefix + '__' + p), called);\n"
"        namespaces.set(prefix, value);\n"
"        return value;\n"
"      }\n"
"      activeToolsProxy = guard(strictTools, 'tools', toolNames, toolsHint(''), namespaceOf);\n"
"      const globalNamespaces = new Map();\n"
"      for (const g of parsedGlobals) {\n"
"        const fn = (g.name === 'api' && g.spread === true) ? apiCaller : caller(6, g.name, g.spread === true);\n"
"        const dot = g.name.indexOf('.');\n"
"        if (dot === -1) {\n"
"          if (g.name === 'api') { activeApi = fn; continue; }\n"
"          Object.defineProperty(globalThis, g.name, { value: fn, writable: false, enumerable: true, configurable: false });\n"
"          continue;\n"
"        }\n"
"        const ns = g.name.slice(0, dot);\n"
"        if (!globalNamespaces.has(ns)) globalNamespaces.set(ns, Object.create(null));\n"
"        globalNamespaces.get(ns)[g.name.slice(dot + 1)] = fn;\n"
"      }\n"
"      for (const [ns, members] of globalNamespaces) {\n"
"        Object.freeze(members);\n"
"        const val = guard(members, ns, Object.keys(members));\n"
"        Object.defineProperty(globalThis, ns, { value: val, writable: false, enumerable: true, configurable: false });\n"
"      }\n"
"    },\n"
"    run(fn) {\n"
"      let p;\n"
"      try {\n"
"        p = fn();\n"
"      } catch (e) {\n"
"        reportError(e);\n"
"        return;\n"
"      }\n"
"      promiseThen.call(p, reportSuccess, reportError);\n"
"    },\n"
"    settle(callId, ok, mode, payload, errStruct) {\n"
"      const entry = pending.get(callId);\n"
"      if (!entry) return;\n"
"      pending.delete(callId);\n"
"      if (!ok) {\n"
"        const err = new ErrorCtor(payload);\n"
"        if (typeof errStruct === 'string' && errStruct !== '') {\n"
"          if (mode === 3) {\n"
"            const props = parse(errStruct);\n"
"            for (const key of Object.keys(props)) {\n"
"              if (key === 'name' || key === 'message' || key === 'stack') continue;\n"
"              Object.defineProperty(err, key, { value: props[key], writable: true, enumerable: true, configurable: true });\n"
"            }\n"
"          } else {\n"
"            try { err.structuredOutput = parse(errStruct); } catch { err.structuredOutput = errStruct; }\n"
"          }\n"
"        }\n"
"        entry.reject(err);\n"
"        return;\n"
"      }\n"
"      if (mode === 2) {\n"
"        entry.resolve(undefined);\n"
"        return;\n"
"      }\n"
"      if (mode === 1 || !entry.parseJsonResult) {\n"
"        entry.resolve(payload);\n"
"        return;\n"
"      }\n"
"      if (payload === undefined) {\n"
"        entry.resolve(undefined);\n"
"        return;\n"
"      }\n"
"      let value;\n"
"      try {\n"
"        value = parse(payload);\n"
"      } catch (error) {\n"
"        entry.reject(error);\n"
"        return;\n"
"      }\n"
"      if (entry.kind === 3) {\n"
"        if (value === null) { entry.resolve(undefined); return; }\n"
"        if (value && typeof value === 'object' && !Array.isArray(value)) {\n"
"          if (value.description === '') delete value.description;\n"
"          if (value.instructions === '') delete value.instructions;\n"
"        }\n"
"      }\n"
"      entry.resolve(value);\n"
"    }\n"
"  };\n"
"})\n";

static void bp_set_filtered_stack(BpBuf *dst, const char *raw) {
    dst->len = 0;
    if (!raw || raw[0] == '\0') {
        if (dst->data) dst->data[0] = '\0';
        return;
    }
    const char *p = raw;
    while (*p != '\0') {
        const char *nl = strchr(p, '\n');
        size_t len = nl ? (size_t)(nl - p) : strlen(p);
        bool is_prelude = false;
        if (len >= 19u) {
            for (size_t i = 0; i + 19u <= len; i++) {
                if (memcmp(p + i, "codemode-prelude.js", 19u) == 0) {
                    is_prelude = true;
                    break;
                }
            }
        }
        if (!is_prelude && len > 0u) {
            if (dst->len > 0u) bp_buf_append(dst, "\n", 1u);
            bp_buf_append(dst, p, len);
        }
        if (!nl) break;
        p = nl + 1;
    }
}

static int32_t bp_classify_exception(BpQjsSession *s) {
    if (s->cancelled) {
        if (s->error_buf.len == 0) bp_buf_set_cstr(&s->error_buf, "Script aborted");
        return BP_QJS_STATUS_EXCEPTION;
    }
    if (s->output_overflow) {
        if (s->error_buf.len == 0) bp_buf_set_cstr(&s->error_buf, "RangeError: script output exceeded 4194304 bytes");
        return BP_QJS_STATUS_EXCEPTION;
    }
    if (s->done && s->done_ok) {
        return BP_QJS_STATUS_OK;
    }
    if (s->timed_out) {
        bp_buf_set_cstr(&s->error_buf, "Execution timed out");
        return BP_QJS_STATUS_TIMEOUT;
    }
    JSValue exc = JS_GetException(s->ctx);
    if (JS_IsNull(exc) || JS_IsUndefined(exc)) {
        s->oom = true;
        bp_buf_set_cstr(&s->error_buf, "InternalError: out of memory");
        return BP_QJS_STATUS_OOM;
    }
    const char *msg = JS_ToCString(s->ctx, exc);
    if (!msg) {
        JS_FreeValue(s->ctx, exc);
        s->oom = true;
        bp_buf_set_cstr(&s->error_buf, "InternalError: out of memory");
        return BP_QJS_STATUS_OOM;
    }
    bp_buf_set_cstr(&s->error_buf, msg);
    if (JS_IsError(exc)) {
        JSValue st_val = JS_GetPropertyStr(s->ctx, exc, "stack");
        if (JS_IsString(st_val)) {
            const char *st = JS_ToCString(s->ctx, st_val);
            if (st) {
                bp_set_filtered_stack(&s->error_stack_buf, st);
                if (strstr(msg, "SyntaxError") != NULL && s->error_stack_buf.len > 0u) {
                    bp_buf_append(&s->error_buf, "\n", 1u);
                    bp_buf_append(&s->error_buf, s->error_stack_buf.data, s->error_stack_buf.len);
                }
                JS_FreeCString(s->ctx, st);
            }
        }
        JS_FreeValue(s->ctx, st_val);
    }
    bool is_oom = (strstr(msg, "out of memory") != NULL);
    bool is_interrupted = (strstr(msg, "interrupted") != NULL);
    JS_FreeCString(s->ctx, msg);
    JS_FreeValue(s->ctx, exc);

    if (s->timed_out || is_interrupted) {
        s->timed_out = true;
        return BP_QJS_STATUS_TIMEOUT;
    }
    if (s->oom || is_oom) {
        s->oom = true;
        return BP_QJS_STATUS_OOM;
    }
    return BP_QJS_STATUS_EXCEPTION;
}

static int32_t bp_drain_jobs(BpQjsSession *s) {
    uint32_t jobs = 0;
    while (JS_IsJobPending(s->rt)) {
        JSContext *pctx = NULL;
        int rc = JS_ExecutePendingJob(s->rt, &pctx);
        if (rc < 0) {
            return bp_classify_exception(s);
        }
        if ((++jobs & 31u) == 0u && bp_qjs_check_timeout(s)) {
            bp_buf_set_cstr(&s->error_buf, "Execution timed out");
            return BP_QJS_STATUS_TIMEOUT;
        }
    }
    if (s->cancelled) {
        if (s->error_buf.len == 0) bp_buf_set_cstr(&s->error_buf, "Script aborted");
        return BP_QJS_STATUS_EXCEPTION;
    }
    if (s->output_overflow) {
        if (s->error_buf.len == 0) bp_buf_set_cstr(&s->error_buf, "RangeError: script output exceeded 4194304 bytes");
        return BP_QJS_STATUS_EXCEPTION;
    }
    if (s->done && s->done_ok) {
        return BP_QJS_STATUS_OK;
    }
    if (s->timed_out) {
        bp_buf_set_cstr(&s->error_buf, "Execution timed out");
        return BP_QJS_STATUS_TIMEOUT;
    }
    if (s->oom) {
        if (s->error_buf.len == 0) bp_buf_set_cstr(&s->error_buf, "InternalError: out of memory");
        return BP_QJS_STATUS_OOM;
    }
    if (s->done) {
        return s->done_ok ? BP_QJS_STATUS_OK : BP_QJS_STATUS_EXCEPTION;
    }
    if (s->req_count > 0 || s->inflight_promises > 0) {
        return BP_QJS_STATUS_HOST_CALL_NEEDED;
    }
    bp_buf_set_cstr(&s->error_buf, "Error: script stalled: The script is waiting on a promise that can never settle: no tool call is pending, and timers do not exist here.");
    return BP_QJS_STATUS_EXCEPTION;
}

static void bp_session_free_internal(BpQjsSession *s) {
    if (!s) return;
    if (s->ctx) {
        if (!JS_IsUndefined(s->prelude_configure_sandbox)) JS_FreeValue(s->ctx, s->prelude_configure_sandbox);
        if (!JS_IsUndefined(s->prelude_configure)) JS_FreeValue(s->ctx, s->prelude_configure);
        if (!JS_IsUndefined(s->prelude_run)) JS_FreeValue(s->ctx, s->prelude_run);
        if (!JS_IsUndefined(s->prelude_settle)) JS_FreeValue(s->ctx, s->prelude_settle);
        if (!JS_IsUndefined(s->prelude_api)) JS_FreeValue(s->ctx, s->prelude_api);
        JS_FreeContext(s->ctx);
        s->ctx = NULL;
    }
    if (s->rt) {
        JS_FreeRuntime(s->rt);
        s->rt = NULL;
    }
    if (s->reqs) {
        for (size_t i = 0; i < s->req_count; i++) {
            bp_req_free(&s->reqs[(s->req_head + i) % s->req_cap]);
        }
        free(s->reqs);
    }
    bp_buf_free(&s->console_buf);
    bp_buf_free(&s->output_items_buf);
    bp_buf_free(&s->store_writes_buf);
    bp_buf_free(&s->result_buf);
    bp_buf_free(&s->error_buf);
    bp_buf_free(&s->error_stack_buf);
    free(s);
}

uint64_t bp_qjs_create(uint64_t max_mem_bytes, uint64_t max_stack_bytes, uint64_t timeout_ms,
                       uint32_t seed, int64_t start_time_ms, uint32_t deterministic) {
    BpQjsSession *s = (BpQjsSession *)calloc(1, sizeof(BpQjsSession));
    if (!s) return 0;

    s->prelude_api = JS_UNDEFINED;
    s->prelude_run = JS_UNDEFINED;
    s->prelude_settle = JS_UNDEFINED;
    s->prelude_configure = JS_UNDEFINED;
    s->prelude_configure_sandbox = JS_UNDEFINED;
    s->deterministic = (deterministic != 0u);
    s->seed = seed;
    s->prng_state = seed ^ 0x9E3779B9u;
    s->start_time_ms = start_time_ms;
    s->virtual_time_ms = start_time_ms;
    if (timeout_ms >= UINT64_MAX / 1000000ULL) {
        s->timeout_ns = 0;
    } else {
        s->timeout_ns = (timeout_ms == 0 ? (uint64_t)BP_QJS_DEFAULT_TIMEOUT : timeout_ms) * 1000000ULL;
    }

    JSRuntimeOptions opts;
    memset(&opts, 0, sizeof(opts));
    opts.version = JS_RUNTIME_OPTIONS_VERSION;
    opts.random_bytes = bp_qjs_random_bytes;
    opts.random_opaque = s;
    opts.realtime_clock = bp_qjs_realtime_clock;
    opts.monotonic_clock = bp_qjs_monotonic_clock;
    opts.timezone_offset = s->deterministic ? bp_qjs_tz_offset : NULL;
    opts.clock_opaque = s;

    s->rt = JS_NewRuntime3(&opts);
    if (!s->rt) {
        bp_session_free_internal(s);
        return 0;
    }

    size_t mem_limit = (max_mem_bytes == 0) ? (size_t)BP_QJS_DEFAULT_MEM_BYTES : (size_t)max_mem_bytes;
    size_t stack_limit = (max_stack_bytes == 0) ? (size_t)BP_QJS_DEFAULT_STACK : (size_t)max_stack_bytes;
    s->max_mem_bytes = mem_limit;
    s->max_stack_bytes = stack_limit;
    JS_SetMemoryLimit(s->rt, mem_limit);
    JS_SetMaxStackSize(s->rt, stack_limit);
    JS_SetInterruptHandler(s->rt, bp_qjs_interrupt_cb, s);

    s->ctx = JS_NewContextRaw(s->rt);
    if (!s->ctx) {
        bp_session_free_internal(s);
        return 0;
    }

    JS_AddIntrinsicBaseObjects(s->ctx);
    JS_AddIntrinsicDate(s->ctx);
    JS_AddIntrinsicEval(s->ctx);
    JS_AddIntrinsicRegExpCompiler(s->ctx);
    JS_AddIntrinsicRegExp(s->ctx);
    JS_AddIntrinsicJSON(s->ctx);
    JS_AddIntrinsicProxy(s->ctx);
    JS_AddIntrinsicMapSet(s->ctx);
    JS_AddIntrinsicTypedArrays(s->ctx);
    JS_AddIntrinsicPromise(s->ctx);
    JS_AddIntrinsicBigInt(s->ctx);
    JS_AddIntrinsicDOMException(s->ctx);
    JS_AddIntrinsicAToB(s->ctx);
    if (!s->deterministic) {
        JS_AddIntrinsicWeakRef(s->ctx);
    }

    JS_SetContextOpaque(s->ctx, s);

    /* Build private bridge object (never exposed on globalThis) */
    JSValue bridge = JS_NewObject(s->ctx);
    if (JS_IsException(bridge)) {
        bp_session_free_internal(s);
        return 0;
    }
    JS_SetPropertyStr(s->ctx, bridge, "console", JS_NewCFunction(s->ctx, js_bridge_console, "console", 1));
    JS_SetPropertyStr(s->ctx, bridge, "text", JS_NewCFunction(s->ctx, js_bridge_text, "text", 1));
    JS_SetPropertyStr(s->ctx, bridge, "image", JS_NewCFunction(s->ctx, js_bridge_image, "image", 2));
    JS_SetPropertyStr(s->ctx, bridge, "request", JS_NewCFunction(s->ctx, js_bridge_request, "request", 5));
    JS_SetPropertyStr(s->ctx, bridge, "done", JS_NewCFunction(s->ctx, js_bridge_done, "done", 6));
    JS_SetPropertyStr(s->ctx, bridge, "virtualNow", JS_NewCFunction(s->ctx, js_bridge_virtual_now, "virtualNow", 0));
    JS_SetPropertyStr(s->ctx, bridge, "virtualElapsed", JS_NewCFunction(s->ctx, js_bridge_virtual_elapsed, "virtualElapsed", 0));

    JSValue prelude_fn = JS_Eval(s->ctx, PRELUDE_JS, strlen(PRELUDE_JS), "codemode-prelude.js", JS_EVAL_TYPE_GLOBAL);
    if (JS_IsException(prelude_fn)) {
        JS_FreeValue(s->ctx, bridge);
        bp_session_free_internal(s);
        return 0;
    }

    JSValue args[3];
    args[0] = bridge;
    args[1] = JS_NewUint32(s->ctx, s->seed);
    args[2] = JS_NewBool(s->ctx, s->deterministic);
    JSValue api = JS_Call(s->ctx, prelude_fn, JS_UNDEFINED, 3, args);
    JS_FreeValue(s->ctx, args[2]);
    JS_FreeValue(s->ctx, args[1]);
    JS_FreeValue(s->ctx, bridge);
    JS_FreeValue(s->ctx, prelude_fn);

    if (JS_IsException(api)) {
        bp_session_free_internal(s);
        return 0;
    }

    s->prelude_api = api;
    s->prelude_run = JS_GetPropertyStr(s->ctx, api, "run");
    s->prelude_settle = JS_GetPropertyStr(s->ctx, api, "settle");
    s->prelude_configure = JS_GetPropertyStr(s->ctx, api, "configure");
    s->prelude_configure_sandbox = JS_GetPropertyStr(s->ctx, api, "configureSandbox");
    if (!JS_IsFunction(s->ctx, s->prelude_run) ||
        !JS_IsFunction(s->ctx, s->prelude_settle) ||
        !JS_IsFunction(s->ctx, s->prelude_configure) ||
        !JS_IsFunction(s->ctx, s->prelude_configure_sandbox)) {
        bp_session_free_internal(s);
        return 0;
    }

    pthread_mutex_lock(&g_mu);
    uint64_t handle = 0;
    for (uint32_t i = 0; i < BP_QJS_MAX_SESSIONS; i++) {
        if (!g_slots[i].in_use) {
            uint32_t gen = g_next_gen++;
            if (g_next_gen == 0) g_next_gen = 1u;
            g_slots[i].sess = s;
            g_slots[i].gen = gen;
            g_slots[i].in_use = true;
            handle = make_handle(i, gen);
            break;
        }
    }
    pthread_mutex_unlock(&g_mu);
    if (handle == 0) {
        bp_session_free_internal(s);
    }
    return handle;
}

int32_t bp_qjs_destroy(uint64_t h) {
    if (h == 0) return BP_QJS_STATUS_ERR_HANDLE;
    uint32_t idx = (uint32_t)(h & 0xFFFFFFFFu) - 1u;
    uint32_t gen = (uint32_t)(h >> 32);
    if (idx >= BP_QJS_MAX_SESSIONS) return BP_QJS_STATUS_ERR_HANDLE;

    pthread_mutex_lock(&g_mu);
    if (!g_slots[idx].in_use || g_slots[idx].gen != gen) {
        pthread_mutex_unlock(&g_mu);
        return BP_QJS_STATUS_ERR_HANDLE;
    }
    BpQjsSession *s = g_slots[idx].sess;
    g_slots[idx].sess = NULL;
    g_slots[idx].in_use = false;
    pthread_mutex_unlock(&g_mu);

    bp_session_free_internal(s);
    return BP_QJS_STATUS_OK;
}

int32_t bp_qjs_start(uint64_t h, const uint8_t *code, uint64_t code_len) {
    BpQjsSession *s = lookup_session(h);
    if (!s) return BP_QJS_STATUS_ERR_HANDLE;

    const char *prefix = "(async () => {";
    const char *suffix = "\n})";
    size_t pre_len = strlen(prefix);
    size_t suf_len = strlen(suffix);
    size_t total = pre_len + (size_t)code_len + suf_len;
    char *wrapped = (char *)malloc(total + 1u);
    if (!wrapped) {
        s->oom = true;
        bp_buf_set_cstr(&s->error_buf, "InternalError: out of memory");
        return BP_QJS_STATUS_OOM;
    }
    memcpy(wrapped, prefix, pre_len);
    if (code && code_len > 0) memcpy(wrapped + pre_len, code, (size_t)code_len);
    memcpy(wrapped + pre_len + (size_t)code_len, suffix, suf_len);
    wrapped[total] = '\0';

    JS_UpdateStackTop(s->rt);
    bp_step_begin(s);

    JSValue fn = JS_Eval(s->ctx, wrapped, total, "codemode.js", JS_EVAL_TYPE_GLOBAL);
    free(wrapped);
    if (JS_IsException(fn)) {
        int32_t st = bp_classify_exception(s);
        bp_step_end(s);
        return st;
    }

    JSValue arg = fn;
    JSValue ret = JS_Call(s->ctx, s->prelude_run, s->prelude_api, 1, &arg);
    JS_FreeValue(s->ctx, fn);
    if (JS_IsException(ret)) {
        int32_t st = bp_classify_exception(s);
        bp_step_end(s);
        return st;
    }
    JS_FreeValue(s->ctx, ret);

    int32_t st = bp_drain_jobs(s);
    bp_step_end(s);
    return st;
}

int32_t bp_qjs_peek_pending(uint64_t h, int32_t *out_kind, uint64_t *out_call_id,
                            uint64_t *out_ns_len, uint64_t *out_fn_len, uint64_t *out_args_len) {
    BpQjsSession *s = lookup_session(h);
    if (!s) return BP_QJS_STATUS_ERR_HANDLE;
    if (s->req_count == 0) return 0;
    BpPendingReq *r = &s->reqs[s->req_head];
    if (out_kind) *out_kind = r->kind;
    if (out_call_id) *out_call_id = r->call_id;
    if (out_ns_len) *out_ns_len = (uint64_t)r->ns_len;
    if (out_fn_len) *out_fn_len = (uint64_t)r->fn_len;
    if (out_args_len) *out_args_len = (uint64_t)r->args_len;
    return 1;
}

int32_t bp_qjs_pop_pending(uint64_t h, uint8_t *ns_out, uint64_t ns_cap,
                           uint8_t *fn_out, uint64_t fn_cap,
                           uint8_t *args_out, uint64_t args_cap) {
    BpQjsSession *s = lookup_session(h);
    if (!s) return BP_QJS_STATUS_ERR_HANDLE;
    if (s->req_count == 0) return 0;
    BpPendingReq *r = &s->reqs[s->req_head];
    if (r->ns_len > ns_cap || r->fn_len > fn_cap || r->args_len > args_cap) {
        return BP_QJS_STATUS_ERR_TOOBIG;
    }
    if (r->ns_len > 0 && ns_out) memcpy(ns_out, r->ns, r->ns_len);
    if (r->fn_len > 0 && fn_out) memcpy(fn_out, r->fn_name, r->fn_len);
    if (r->args_len > 0 && args_out) memcpy(args_out, r->args_json, r->args_len);

    bp_req_free(r);
    s->req_head = (s->req_head + 1u) % s->req_cap;
    s->req_count--;
    return 1;
}

int32_t bp_qjs_configure_durable(uint64_t h,
                                 const uint8_t *store_json, uint64_t store_len,
                                 const uint8_t *all_tools_json, uint64_t all_tools_len) {
    BpQjsSession *s = lookup_session(h);
    if (!s) return BP_QJS_STATUS_ERR_HANDLE;
    JSValue args[2];
    args[0] = JS_NewStringLen(s->ctx, store_json ? (const char *)store_json : "", (size_t)store_len);
    args[1] = JS_NewStringLen(s->ctx, all_tools_json ? (const char *)all_tools_json : "", (size_t)all_tools_len);
    JSValue ret = JS_Call(s->ctx, s->prelude_configure, s->prelude_api, 2, args);
    JS_FreeValue(s->ctx, args[1]);
    JS_FreeValue(s->ctx, args[0]);
    if (JS_IsException(ret)) {
        return bp_classify_exception(s);
    }
    JS_FreeValue(s->ctx, ret);
    return BP_QJS_STATUS_OK;
}

int32_t bp_qjs_configure_sandbox(uint64_t h,
                                 const uint8_t *tools_json, uint64_t tools_len,
                                 const uint8_t *globals_json, uint64_t globals_len,
                                 const uint8_t *pending_json, uint64_t pending_len,
                                 const uint8_t *store_json, uint64_t store_len) {
    BpQjsSession *s = lookup_session(h);
    if (!s) return BP_QJS_STATUS_ERR_HANDLE;
    JSValue args[4];
    args[0] = JS_NewStringLen(s->ctx, tools_json ? (const char *)tools_json : "[]", (size_t)tools_len);
    args[1] = JS_NewStringLen(s->ctx, globals_json ? (const char *)globals_json : "[]", (size_t)globals_len);
    args[2] = JS_NewStringLen(s->ctx, pending_json ? (const char *)pending_json : "[]", (size_t)pending_len);
    args[3] = JS_NewStringLen(s->ctx, store_json ? (const char *)store_json : "{}", (size_t)store_len);
    JSValue ret = JS_Call(s->ctx, s->prelude_configure_sandbox, s->prelude_api, 4, args);
    for (int i = 0; i < 4; i++) JS_FreeValue(s->ctx, args[i]);
    if (JS_IsException(ret)) {
        return bp_classify_exception(s);
    }
    JS_FreeValue(s->ctx, ret);
    return BP_QJS_STATUS_OK;
}

int32_t bp_qjs_get_fingerprint(uint64_t h, uint8_t *out, uint64_t cap, uint64_t *out_len) {
    BpQjsSession *s = lookup_session(h);
    if (!s) return BP_QJS_STATUS_ERR_HANDLE;
    char buf[256];
    uint32_t hash = bp_fnv1a_utf8(PRELUDE_JS);
    int n = snprintf(buf, sizeof(buf),
                     "quickjs-wasi native, quickjs %s, prelude %08x, deterministic 1, stack %zu, heap %zu, budget none",
                     JS_GetVersion(), hash, s->max_stack_bytes, s->max_mem_bytes);
    if (n < 0) n = 0;
    uint64_t len = (uint64_t)n;
    if (out_len) *out_len = len;
    if (!out || len > cap) return BP_QJS_STATUS_ERR_TOOBIG;
    memcpy(out, buf, (size_t)len);
    return BP_QJS_STATUS_OK;
}

int32_t bp_qjs_settle_ex(uint64_t h, uint64_t call_id, uint32_t ok, uint32_t mode,
                         const uint8_t *payload, uint64_t payload_len,
                         const uint8_t *err_struct, uint64_t err_struct_len,
                         int64_t virtual_time_ms) {
    BpQjsSession *s = lookup_session(h);
    if (!s) return BP_QJS_STATUS_ERR_HANDLE;
    if (s->cancelled) {
        if (s->error_buf.len == 0) bp_buf_set_cstr(&s->error_buf, "Script aborted");
        return BP_QJS_STATUS_EXCEPTION;
    }

    if (s->deterministic && virtual_time_ms > s->virtual_time_ms) {
        s->virtual_time_ms = virtual_time_ms;
    }
    if (s->inflight_promises > 0) s->inflight_promises--;

    JS_UpdateStackTop(s->rt);
    bp_step_begin(s);

    JSValue args[5];
    args[0] = JS_NewInt64(s->ctx, (int64_t)call_id);
    args[1] = JS_NewBool(s->ctx, ok != 0u);
    args[2] = JS_NewUint32(s->ctx, mode);
    args[3] = JS_NewStringLen(s->ctx, payload ? (const char *)payload : "", (size_t)payload_len);
    args[4] = JS_NewStringLen(s->ctx, err_struct ? (const char *)err_struct : "", (size_t)err_struct_len);
    if (JS_IsException(args[3]) || JS_IsException(args[4])) {
        for (int i = 0; i < 5; i++) JS_FreeValue(s->ctx, args[i]);
        int32_t st = bp_classify_exception(s);
        bp_step_end(s);
        return st;
    }

    JSValue ret = JS_Call(s->ctx, s->prelude_settle, s->prelude_api, 5, args);
    for (int i = 0; i < 5; i++) JS_FreeValue(s->ctx, args[i]);

    if (JS_IsException(ret)) {
        int32_t st = bp_classify_exception(s);
        bp_step_end(s);
        return st;
    }
    JS_FreeValue(s->ctx, ret);

    int32_t st = bp_drain_jobs(s);
    bp_step_end(s);
    return st;
}

int32_t bp_qjs_settle(uint64_t h, uint64_t call_id, uint32_t ok,
                      const uint8_t *payload, uint64_t payload_len, int64_t virtual_time_ms) {
    return bp_qjs_settle_ex(h, call_id, ok, BP_QJS_SETTLE_JSON, payload, payload_len, NULL, 0, virtual_time_ms);
}

int32_t bp_qjs_cancel(uint64_t h) {
    BpQjsSession *s = lookup_session(h);
    if (!s) return BP_QJS_STATUS_ERR_HANDLE;
    s->cancelled = true;
    return BP_QJS_STATUS_OK;
}

static int32_t bp_copy_buf(const BpBuf *src, uint8_t *out, uint64_t cap, uint64_t *out_len) {
    if (out_len) *out_len = (uint64_t)src->len;
    if (src->len == 0) return BP_QJS_STATUS_OK;
    if (!out || (uint64_t)src->len > cap) return BP_QJS_STATUS_ERR_TOOBIG;
    memcpy(out, src->data, src->len);
    return BP_QJS_STATUS_OK;
}

static int32_t bp_copy_json_array_buf(const BpBuf *src, uint8_t *out, uint64_t cap, uint64_t *out_len) {
    uint64_t need = (uint64_t)src->len + 2u;
    if (out_len) *out_len = need;
    if (!out || need > cap) return BP_QJS_STATUS_ERR_TOOBIG;
    out[0] = '[';
    if (src->len > 0) memcpy(out + 1u, src->data, src->len);
    out[1u + src->len] = ']';
    return BP_QJS_STATUS_OK;
}

int32_t bp_qjs_get_output_items(uint64_t h, uint8_t *out, uint64_t cap, uint64_t *out_len) {
    BpQjsSession *s = lookup_session(h);
    if (!s) return BP_QJS_STATUS_ERR_HANDLE;
    return bp_copy_json_array_buf(&s->output_items_buf, out, cap, out_len);
}

int32_t bp_qjs_get_store_writes(uint64_t h, uint8_t *out, uint64_t cap, uint64_t *out_len) {
    BpQjsSession *s = lookup_session(h);
    if (!s) return BP_QJS_STATUS_ERR_HANDLE;
    return bp_copy_buf(&s->store_writes_buf, out, cap, out_len);
}

int32_t bp_qjs_has_return(uint64_t h) {
    BpQjsSession *s = lookup_session(h);
    if (!s) return 0;
    return s->has_return_value ? 1 : 0;
}

uint64_t bp_qjs_issued_count(uint64_t h) {
    BpQjsSession *s = lookup_session(h);
    if (!s) return 0;
    return s->issued_count;
}

int32_t bp_qjs_get_result(uint64_t h, uint8_t *out, uint64_t cap, uint64_t *out_len) {
    BpQjsSession *s = lookup_session(h);
    if (!s) return BP_QJS_STATUS_ERR_HANDLE;
    return bp_copy_buf(&s->result_buf, out, cap, out_len);
}

int32_t bp_qjs_get_error(uint64_t h, uint8_t *out, uint64_t cap, uint64_t *out_len) {
    BpQjsSession *s = lookup_session(h);
    if (!s) return BP_QJS_STATUS_ERR_HANDLE;
    return bp_copy_buf(&s->error_buf, out, cap, out_len);
}

int32_t bp_qjs_get_error_stack(uint64_t h, uint8_t *out, uint64_t cap, uint64_t *out_len) {
    BpQjsSession *s = lookup_session(h);
    if (!s) return BP_QJS_STATUS_ERR_HANDLE;
    return bp_copy_buf(&s->error_stack_buf, out, cap, out_len);
}

int32_t bp_qjs_get_console(uint64_t h, uint8_t *out, uint64_t cap, uint64_t *out_len) {
    BpQjsSession *s = lookup_session(h);
    if (!s) return BP_QJS_STATUS_ERR_HANDLE;
    return bp_copy_buf(&s->console_buf, out, cap, out_len);
}

int64_t bp_qjs_virtual_time_ms(uint64_t h) {
    BpQjsSession *s = lookup_session(h);
    if (!s) return 0;
    return s->virtual_time_ms;
}
