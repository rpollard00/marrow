#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <openssl/crypto.h>
#include <openssl/evp.h>
#include <openssl/rand.h>
#include <pthread.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* ============================================================================
 * 1. Process-group termination & PID-reuse-safe identity (/proc/<pid>/stat)
 * ============================================================================ */

int32_t bp_sys_killpg(int32_t pgrp, int32_t sig) {
    if (pgrp <= 0) return -EINVAL;
    if (killpg((pid_t)pgrp, sig) != 0) return -errno;
    return 0;
}

int32_t bp_sys_pid_alive(int32_t pid) {
    if (pid <= 0) return 0;
    if (kill((pid_t)pid, 0) != 0) {
        return (errno == EPERM) ? 1 : 0;
    }
    char path[64];
    snprintf(path, sizeof(path), "/proc/%d/stat", pid);
    FILE *f = fopen(path, "r");
    if (f) {
        char buf[512];
        size_t n = fread(buf, 1, sizeof(buf) - 1u, f);
        fclose(f);
        if (n > 0) {
            buf[n] = '\0';
            char *rparen = strrchr(buf, ')');
            if (rparen && rparen[1] == ' ' &&
                (rparen[2] == 'Z' || rparen[2] == 'X' || rparen[2] == 'x')) {
                return 0;
            }
        }
    }
    return 1;
}

/* Reads Linux /proc/<pid>/stat field 22 (starttime in clock ticks since boot).
 * Safely skips field 2 (comm) by locating the LAST ')' in the stat line. */
int32_t bp_sys_proc_start_ticks(int32_t pid, uint64_t *out_ticks) {
    if (out_ticks) *out_ticks = 0;
    if (pid <= 0 || !out_ticks) return -EINVAL;

    char path[64];
    snprintf(path, sizeof(path), "/proc/%d/stat", pid);
    FILE *f = fopen(path, "r");
    if (!f) return -errno;

    char buf[4096];
    size_t n = fread(buf, 1, sizeof(buf) - 1u, f);
    fclose(f);
    if (n == 0) return -ENOENT;
    buf[n] = '\0';

    char *rparen = strrchr(buf, ')');
    if (!rparen || rparen[1] != ' ') return -EINVAL;

    /* After ") ", field 3 (state) is token 1; field 22 (starttime) is token 20. */
    char *p = rparen + 2;
    int field = 3;
    while (*p && field < 22) {
        while (*p && *p != ' ') p++;
        while (*p == ' ') p++;
        field++;
    }
    if (field != 22 || *p < '0' || *p > '9') return -EINVAL;

    char *end = NULL;
    errno = 0;
    unsigned long long ticks = strtoull(p, &end, 10);
    if (errno == ERANGE) return -ERANGE;
    if (*end != ' ') return -EINVAL;
    *out_ticks = (uint64_t)ticks;
    return 0;
}

uint64_t bp_sys_boot_id(uint8_t *out, uint64_t cap) {
    if (!out || cap == 0) return 0;
    FILE *f = fopen("/proc/sys/kernel/random/boot_id", "r");
    if (!f) return 0;
    size_t n = fread(out, 1, (size_t)cap, f);
    fclose(f);
    while (n > 0 && (out[n - 1] == '\n' || out[n - 1] == '\r' || out[n - 1] == ' ')) {
        n--;
    }
    return (uint64_t)n;
}

/* ============================================================================
 * 2. OpenSSL libcrypto primitives (SHA-256, CSPRNG, constant-time compare)
 * ============================================================================ */

int32_t bp_sys_sha256(const uint8_t *data, uint64_t len, uint8_t *out32, uint64_t out_cap) {
    if (!out32 || out_cap < 32u) return -EINVAL;
    unsigned int out_len = 0;
    if (EVP_Digest(data ? data : (const uint8_t *)"", (size_t)len, out32, &out_len, EVP_sha256(), NULL) != 1 || out_len != 32u) {
        return -EIO;
    }
    return 0;
}

int32_t bp_sys_random_bytes(uint8_t *out, uint64_t len) {
    if (!out || len == 0 || len > 1048576u) return -EINVAL;
    if (RAND_bytes(out, (int)len) != 1) return -EIO;
    return 0;
}

int32_t bp_sys_ct_eq(const uint8_t *a, uint64_t a_len, const uint8_t *b, uint64_t b_len) {
    if (a_len != b_len) return 0;
    if (a_len == 0) return 1;
    if (!a || !b) return 0;
    return CRYPTO_memcmp(a, b, (size_t)a_len) == 0 ? 1 : 0;
}

/* ============================================================================
 * 3. Dynamic Blood cdylib loader (`dlopen`/`dlsym`) + Trap Firewall
 * ============================================================================ */

#define BP_DL_MAX_LIBS 64u

typedef int32_t (*bp_plug_bytes_fn)(const uint8_t *req, uint64_t req_len,
                                    uint8_t *resp, uint64_t resp_cap,
                                    uint64_t *out_len, uint64_t out_len_cap);
typedef int32_t (*bp_last_trap_code_fn)(void);
typedef void (*bp_thread_hook_fn)(void);

typedef struct BpDlSlot {
    void *dl;
    bp_last_trap_code_fn last_trap_code;
    bp_thread_hook_fn thread_enter;
    bp_thread_hook_fn thread_leave;
    uint32_t gen;
    bool in_use;
} BpDlSlot;

static pthread_mutex_t g_dl_mu = PTHREAD_MUTEX_INITIALIZER;
static BpDlSlot g_dl_slots[BP_DL_MAX_LIBS];
static uint32_t g_dl_gen = 1u;

static void *resolve_rt_sym(void *dl, const char *prefix, const char *suffix) {
    char name[256];
    const char *p = (prefix && prefix[0]) ? prefix : "blood";
    snprintf(name, sizeof(name), "%s_%s", p, suffix);
    void *s = dlsym(dl, name);
    if (s) return s;
    snprintf(name, sizeof(name), "blood_%s", suffix);
    return dlsym(dl, name);
}

uint64_t bp_dl_open(const uint8_t *path, uint64_t path_len,
                    const uint8_t *prefix, uint64_t prefix_len,
                    int32_t *out_err) {
    if (out_err) *out_err = 0;
    if (!path || path_len == 0 || path_len > 4095 || memchr(path, 0, path_len) ||
        prefix_len > 127 || (prefix_len > 0 && (!prefix || memchr(prefix, 0, prefix_len)))) {
        if (out_err) *out_err = -EINVAL;
        return 0;
    }
    char cpath[4096];
    memcpy(cpath, path, path_len);
    cpath[path_len] = '\0';

    char cprefix[128];
    if (prefix && prefix_len > 0) memcpy(cprefix, prefix, prefix_len);
    cprefix[prefix_len] = '\0';

    void *dl = dlopen(cpath, RTLD_NOW | RTLD_LOCAL);
    if (!dl) {
        if (out_err) *out_err = -ENOENT;
        return 0;
    }

    bp_last_trap_code_fn ltc = (bp_last_trap_code_fn)resolve_rt_sym(dl, cprefix, "cdylib_last_trap");
    if (!ltc) ltc = (bp_last_trap_code_fn)resolve_rt_sym(dl, cprefix, "last_trap_code");
    bp_thread_hook_fn te = (bp_thread_hook_fn)resolve_rt_sym(dl, cprefix, "thread_enter");
    bp_thread_hook_fn tl = (bp_thread_hook_fn)resolve_rt_sym(dl, cprefix, "thread_leave");

    pthread_mutex_lock(&g_dl_mu);
    uint64_t h = 0;
    for (uint32_t i = 0; i < BP_DL_MAX_LIBS; i++) {
        if (!g_dl_slots[i].in_use) {
            uint32_t gen = g_dl_gen++;
            if (g_dl_gen == 0) g_dl_gen = 1u;
            g_dl_slots[i].dl = dl;
            g_dl_slots[i].last_trap_code = ltc;
            g_dl_slots[i].thread_enter = te;
            g_dl_slots[i].thread_leave = tl;
            g_dl_slots[i].gen = gen;
            g_dl_slots[i].in_use = true;
            h = ((uint64_t)gen << 32) | (uint64_t)(i + 1u);
            break;
        }
    }
    pthread_mutex_unlock(&g_dl_mu);
    if (h == 0) {
        dlclose(dl);
        if (out_err) *out_err = -ENOMEM;
    }
    return h;
}

int32_t bp_dl_call_bytes(uint64_t h,
                         const uint8_t *sym, uint64_t sym_len,
                         const uint8_t *req, uint64_t req_len,
                         uint8_t *resp, uint64_t resp_cap,
                         uint64_t *out_len,
                         int32_t *out_trap) {
    if (out_len) *out_len = 0;
    if (out_trap) *out_trap = 0;
    if (h == 0 || !sym || sym_len == 0 || sym_len > 255 || memchr(sym, 0, sym_len)) return -EINVAL;

    pthread_mutex_lock(&g_dl_mu);
    uint32_t idx = (uint32_t)(h & 0xFFFFFFFFu) - 1u;
    uint32_t gen = (uint32_t)(h >> 32);
    if (idx >= BP_DL_MAX_LIBS || !g_dl_slots[idx].in_use || g_dl_slots[idx].gen != gen) {
        pthread_mutex_unlock(&g_dl_mu);
        return -EINVAL;
    }
    void *dl = g_dl_slots[idx].dl;
    bp_last_trap_code_fn ltc = g_dl_slots[idx].last_trap_code;
    pthread_mutex_unlock(&g_dl_mu);

    char csym[256];
    memcpy(csym, sym, sym_len);
    csym[sym_len] = '\0';

    bp_plug_bytes_fn fn = (bp_plug_bytes_fn)dlsym(dl, csym);
    if (!fn) return -ENOENT;

    uint64_t written = 0;
    int32_t rc = fn(req, req_len, resp, resp_cap, &written, 1u);
    int32_t trap = ltc ? ltc() : 0;
    if (out_trap) *out_trap = trap;
    if (out_len) *out_len = written;
    return rc;
}

int32_t bp_dl_close(uint64_t h) {
    if (h == 0) return -EINVAL;
    pthread_mutex_lock(&g_dl_mu);
    uint32_t idx = (uint32_t)(h & 0xFFFFFFFFu) - 1u;
    uint32_t gen = (uint32_t)(h >> 32);
    if (idx >= BP_DL_MAX_LIBS || !g_dl_slots[idx].in_use || g_dl_slots[idx].gen != gen) {
        pthread_mutex_unlock(&g_dl_mu);
        return -EINVAL;
    }
    void *dl = g_dl_slots[idx].dl;
    g_dl_slots[idx].dl = NULL;
    g_dl_slots[idx].in_use = false;
    pthread_mutex_unlock(&g_dl_mu);
    return dlclose(dl);
}

/* ============================================================================
 * 4. Production OpenSSL 3/4 TLS 1.2+1.3 client (`http.Tls` backend)
 * ============================================================================ */

#include <fcntl.h>
#include <openssl/err.h>
#include <openssl/ssl.h>
#include <openssl/x509v3.h>
#include <poll.h>
#include <sys/socket.h>
#include <time.h>

#define BP_TLS_MAX_CONNS 128u

#define BP_TLS_OK           0
#define BP_TLS_NEED_WAIT    1
#define BP_TLS_EOF          2
#define BP_TLS_ERR_HANDSHAKE -10
#define BP_TLS_ERR_CERT      -11
#define BP_TLS_ERR_PROTOCOL  -12
#define BP_TLS_ERR_CLOSED    -13
#define BP_TLS_ERR_IO        -14

typedef struct BpTlsSlot {
    SSL_CTX *ctx;
    SSL *ssl;
    int fd;
    bool established;
    uint8_t alpn; /* 0=none, 1=http/1.1, 2=h2 */
    char server_name[256];
    uint32_t gen;
    bool in_use;
} BpTlsSlot;

static pthread_mutex_t g_tls_mu = PTHREAD_MUTEX_INITIALIZER;
static BpTlsSlot g_tls_slots[BP_TLS_MAX_CONNS];
static uint32_t g_tls_gen = 1u;

static uint64_t bp_mono_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ULL + (uint64_t)ts.tv_nsec;
}

static int bp_poll_fd(int fd, short events, int64_t remaining_ns) {
    struct pollfd pfd = { .fd = fd, .events = events, .revents = 0 };
    int timeout_ms = -1;
    if (remaining_ns >= 0) {
        int64_t ms = remaining_ns / 1000000LL;
        if (ms < 1) ms = 1;
        if (ms > 60000) ms = 60000;
        timeout_ms = (int)ms;
    }
    int r;
    do {
        r = poll(&pfd, 1, timeout_ms);
    } while (r < 0 && errno == EINTR);
    return r;
}

static BpTlsSlot *bp_tls_lookup_locked(uint32_t slot, uint32_t gen) {
    if (slot >= BP_TLS_MAX_CONNS) return NULL;
    if (!g_tls_slots[slot].in_use || g_tls_slots[slot].gen != gen) return NULL;
    return &g_tls_slots[slot];
}

int32_t bp_tls_start(int32_t fd, const uint8_t *host, uint64_t host_len,
                     uint32_t alpn_h2, uint32_t *out_slot, uint32_t *out_gen) {
    if (out_slot) *out_slot = 0;
    if (out_gen) *out_gen = 0;
    if (fd < 0 || !host || host_len == 0 || host_len > 253 || memchr(host, 0, host_len)) {
        return BP_TLS_ERR_PROTOCOL;
    }
    int socket_type;
    socklen_t socket_type_len = sizeof(socket_type);
    if (getsockopt(fd, SOL_SOCKET, SO_TYPE, &socket_type, &socket_type_len) != 0 ||
        socket_type != SOCK_STREAM) {
        return BP_TLS_ERR_IO;
    }

    char chost[256];
    memcpy(chost, host, host_len);
    chost[host_len] = '\0';

    SSL_CTX *ctx = SSL_CTX_new(TLS_client_method());
    if (!ctx) return BP_TLS_ERR_HANDSHAKE;

    SSL_CTX_set_min_proto_version(ctx, TLS1_2_VERSION);
    SSL_CTX_set_verify(ctx, SSL_VERIFY_PEER, NULL);
    if (SSL_CTX_set_default_verify_paths(ctx) != 1) {
        SSL_CTX_free(ctx);
        return BP_TLS_ERR_CERT;
    }
    const char *extra_ca = getenv("SSL_CERT_FILE");
    if (extra_ca && extra_ca[0]) {
        (void)SSL_CTX_load_verify_locations(ctx, extra_ca, NULL);
    } else {
        /* Load standard distro CA bundles so portable binaries built on Arch/OpenSSL 4
           also verify TLS cleanly on Debian/Ubuntu/Fedora/SUSE hosts. */
        static const char *const kCaBundles[] = {
            "/etc/ssl/certs/ca-certificates.crt",
            "/etc/pki/tls/certs/ca-bundle.crt",
            "/etc/ssl/ca-bundle.pem",
            NULL
        };
        for (size_t i = 0; kCaBundles[i] != NULL; ++i) {
            if (access(kCaBundles[i], R_OK) == 0) {
                (void)SSL_CTX_load_verify_locations(ctx, kCaBundles[i], NULL);
                break;
            }
        }
    }

    SSL *ssl = SSL_new(ctx);
    if (!ssl) {
        SSL_CTX_free(ctx);
        return BP_TLS_ERR_HANDSHAKE;
    }

    if (SSL_set_tlsext_host_name(ssl, chost) != 1 || SSL_set1_host(ssl, chost) != 1) {
        SSL_free(ssl);
        SSL_CTX_free(ctx);
        return BP_TLS_ERR_PROTOCOL;
    }
    SSL_set_hostflags(ssl, X509_CHECK_FLAG_NO_PARTIAL_WILDCARDS);

    if (alpn_h2) {
        static const unsigned char k_alpn_both[] = { 2, 'h', '2', 8, 'h', 't', 't', 'p', '/', '1', '.', '1' };
        SSL_set_alpn_protos(ssl, k_alpn_both, sizeof(k_alpn_both));
    } else {
        static const unsigned char k_alpn_h1[] = { 8, 'h', 't', 't', 'p', '/', '1', '.', '1' };
        SSL_set_alpn_protos(ssl, k_alpn_h1, sizeof(k_alpn_h1));
    }

    int fl = fcntl(fd, F_GETFL, 0);
    if (fl < 0 || SSL_set_fd(ssl, fd) != 1 ||
        (!(fl & O_NONBLOCK) && fcntl(fd, F_SETFL, fl | O_NONBLOCK) < 0)) {
        SSL_free(ssl);
        SSL_CTX_free(ctx);
        return BP_TLS_ERR_IO;
    }
    SSL_set_connect_state(ssl);

    pthread_mutex_lock(&g_tls_mu);
    int32_t found = -1;
    uint32_t gen = 0;
    for (uint32_t i = 0; i < BP_TLS_MAX_CONNS; i++) {
        if (!g_tls_slots[i].in_use) {
            gen = g_tls_gen++;
            if (g_tls_gen == 0) g_tls_gen = 1u;
            g_tls_slots[i].ctx = ctx;
            g_tls_slots[i].ssl = ssl;
            g_tls_slots[i].fd = fd;
            g_tls_slots[i].established = false;
            g_tls_slots[i].alpn = 0;
            memcpy(g_tls_slots[i].server_name, chost, host_len + 1u);
            g_tls_slots[i].gen = gen;
            g_tls_slots[i].in_use = true;
            found = (int32_t)i;
            break;
        }
    }
    pthread_mutex_unlock(&g_tls_mu);

    if (found < 0) {
        SSL_free(ssl);
        SSL_CTX_free(ctx);
        return BP_TLS_ERR_IO;
    }
    if (out_slot) *out_slot = (uint32_t)found;
    if (out_gen) *out_gen = gen;
    return BP_TLS_OK;
}

int32_t bp_tls_handshake(uint32_t slot, uint32_t gen, int64_t timeout_ns, uint32_t *out_alpn) {
    if (out_alpn) *out_alpn = 0;
    pthread_mutex_lock(&g_tls_mu);
    BpTlsSlot *s = bp_tls_lookup_locked(slot, gen);
    if (!s) { pthread_mutex_unlock(&g_tls_mu); return BP_TLS_ERR_CLOSED; }
    SSL *ssl = s->ssl;
    int fd = s->fd;
    if (s->established) {
        if (out_alpn) *out_alpn = s->alpn;
        pthread_mutex_unlock(&g_tls_mu);
        return BP_TLS_OK;
    }
    pthread_mutex_unlock(&g_tls_mu);

    uint64_t start = bp_mono_ns();
    for (;;) {
        int r = SSL_do_handshake(ssl);
        if (r == 1) {
            const unsigned char *proto = NULL;
            unsigned int plen = 0;
            SSL_get0_alpn_selected(ssl, &proto, &plen);
            uint8_t alpn = 0;
            if (proto && plen == 2 && memcmp(proto, "h2", 2) == 0) alpn = 2;
            else if (proto && plen == 8 && memcmp(proto, "http/1.1", 8) == 0) alpn = 1;
            pthread_mutex_lock(&g_tls_mu);
            BpTlsSlot *s2 = bp_tls_lookup_locked(slot, gen);
            if (s2) { s2->established = true; s2->alpn = alpn; }
            pthread_mutex_unlock(&g_tls_mu);
            if (out_alpn) *out_alpn = alpn;
            return BP_TLS_OK;
        }
        int err = SSL_get_error(ssl, r);
        if (err == SSL_ERROR_WANT_READ || err == SSL_ERROR_WANT_WRITE) {
            int64_t rem = -1;
            if (timeout_ns >= 0) {
                uint64_t elapsed = bp_mono_ns() - start;
                if ((int64_t)elapsed >= timeout_ns) return BP_TLS_NEED_WAIT;
                rem = timeout_ns - (int64_t)elapsed;
            }
            int pr = bp_poll_fd(fd, (err == SSL_ERROR_WANT_READ) ? POLLIN : POLLOUT, rem);
            if (pr == 0) return BP_TLS_NEED_WAIT;
            if (pr < 0) return BP_TLS_ERR_IO;
            continue;
        }
        long vr = SSL_get_verify_result(ssl);
        if (vr != X509_V_OK) return BP_TLS_ERR_CERT;
        return BP_TLS_ERR_HANDSHAKE;
    }
}

int32_t bp_tls_read(uint32_t slot, uint32_t gen, uint8_t *out, uint64_t cap,
                    int64_t timeout_ns, uint64_t *out_n) {
    if (out_n) *out_n = 0;
    pthread_mutex_lock(&g_tls_mu);
    BpTlsSlot *s = bp_tls_lookup_locked(slot, gen);
    if (!s) { pthread_mutex_unlock(&g_tls_mu); return BP_TLS_ERR_CLOSED; }
    if (!s->established) { pthread_mutex_unlock(&g_tls_mu); return BP_TLS_ERR_PROTOCOL; }
    SSL *ssl = s->ssl;
    int fd = s->fd;
    pthread_mutex_unlock(&g_tls_mu);

    if (cap == 0) return BP_TLS_OK;
    if (cap > 65536u) cap = 65536u;

    uint64_t start = bp_mono_ns();
    for (;;) {
        int n = SSL_read(ssl, out, (int)cap);
        if (n > 0) {
            if (out_n) *out_n = (uint64_t)n;
            return BP_TLS_OK;
        }
        int err = SSL_get_error(ssl, n);
        if (err == SSL_ERROR_ZERO_RETURN) return BP_TLS_EOF;
        if (err == SSL_ERROR_WANT_READ || err == SSL_ERROR_WANT_WRITE) {
            int64_t rem = -1;
            if (timeout_ns >= 0) {
                uint64_t elapsed = bp_mono_ns() - start;
                if ((int64_t)elapsed >= timeout_ns) return BP_TLS_NEED_WAIT;
                rem = timeout_ns - (int64_t)elapsed;
            }
            int pr = bp_poll_fd(fd, (err == SSL_ERROR_WANT_READ) ? POLLIN : POLLOUT, rem);
            if (pr == 0) return BP_TLS_NEED_WAIT;
            if (pr < 0) return BP_TLS_ERR_IO;
            continue;
        }
        if (err == SSL_ERROR_SYSCALL && errno == 0) return BP_TLS_EOF;
        return BP_TLS_ERR_CLOSED;
    }
}

int32_t bp_tls_write(uint32_t slot, uint32_t gen, const uint8_t *data, uint64_t len,
                     int64_t timeout_ns, uint64_t *out_n) {
    if (out_n) *out_n = 0;
    pthread_mutex_lock(&g_tls_mu);
    BpTlsSlot *s = bp_tls_lookup_locked(slot, gen);
    if (!s) { pthread_mutex_unlock(&g_tls_mu); return BP_TLS_ERR_CLOSED; }
    if (!s->established) { pthread_mutex_unlock(&g_tls_mu); return BP_TLS_ERR_PROTOCOL; }
    SSL *ssl = s->ssl;
    int fd = s->fd;
    pthread_mutex_unlock(&g_tls_mu);

    if (len == 0) return BP_TLS_OK;
    if (len > 16384u) len = 16384u;

    uint64_t start = bp_mono_ns();
    for (;;) {
        int n = SSL_write(ssl, data, (int)len);
        if (n > 0) {
            if (out_n) *out_n = (uint64_t)n;
            return BP_TLS_OK;
        }
        int err = SSL_get_error(ssl, n);
        if (err == SSL_ERROR_WANT_READ || err == SSL_ERROR_WANT_WRITE) {
            int64_t rem = -1;
            if (timeout_ns >= 0) {
                uint64_t elapsed = bp_mono_ns() - start;
                if ((int64_t)elapsed >= timeout_ns) return BP_TLS_NEED_WAIT;
                rem = timeout_ns - (int64_t)elapsed;
            }
            int pr = bp_poll_fd(fd, (err == SSL_ERROR_WANT_READ) ? POLLIN : POLLOUT, rem);
            if (pr == 0) return BP_TLS_NEED_WAIT;
            if (pr < 0) return BP_TLS_ERR_IO;
            continue;
        }
        return BP_TLS_ERR_CLOSED;
    }
}

int32_t bp_tls_peer_info(uint32_t slot, uint32_t gen, uint8_t *out_host, uint64_t cap,
                         uint64_t *out_len, uint32_t *out_alpn) {
    if (out_len) *out_len = 0;
    if (out_alpn) *out_alpn = 0;
    pthread_mutex_lock(&g_tls_mu);
    BpTlsSlot *s = bp_tls_lookup_locked(slot, gen);
    if (!s) { pthread_mutex_unlock(&g_tls_mu); return BP_TLS_ERR_CLOSED; }
    if (!s->established) { pthread_mutex_unlock(&g_tls_mu); return BP_TLS_ERR_PROTOCOL; }
    size_t n = strlen(s->server_name);
    if (n > (size_t)cap) n = (size_t)cap;
    if (out_host && n > 0) memcpy(out_host, s->server_name, n);
    if (out_len) *out_len = (uint64_t)n;
    if (out_alpn) *out_alpn = s->alpn;
    pthread_mutex_unlock(&g_tls_mu);
    return BP_TLS_OK;
}

static void bp_tls_close_impl(uint32_t slot, uint32_t gen, bool close_fd) {
    pthread_mutex_lock(&g_tls_mu);
    BpTlsSlot *s = bp_tls_lookup_locked(slot, gen);
    if (!s) { pthread_mutex_unlock(&g_tls_mu); return; }
    SSL *ssl = s->ssl;
    SSL_CTX *ctx = s->ctx;
    int fd = s->fd;
    s->ssl = NULL;
    s->ctx = NULL;
    s->fd = -1;
    s->in_use = false;
    pthread_mutex_unlock(&g_tls_mu);

    if (ssl) {
        if (close_fd) (void)SSL_shutdown(ssl);
        SSL_free(ssl);
    }
    if (ctx) SSL_CTX_free(ctx);
    if (close_fd && fd >= 0) close(fd);
}

void bp_tls_close(uint32_t slot, uint32_t gen) {
    bp_tls_close_impl(slot, gen, true);
}

void bp_tls_abort_keep_fd(uint32_t slot, uint32_t gen) {
    bp_tls_close_impl(slot, gen, false);
}
