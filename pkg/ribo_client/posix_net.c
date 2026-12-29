#define _GNU_SOURCE
#include <curl/curl.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <pwd.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

enum {
    BP_OK = 0,
    BP_NO_PI = 1,
    BP_NOT_OWNERS = 2,
    BP_SILENT = 3,
    BP_TOO_LARGE = 4,
    BP_UNEXPECTED = 5,
};

static int copy_c_path(const uint8_t *src, size_t len, char *dst, size_t cap) {
    if (src == NULL || len == 0 || len + 1 > cap) {
        return -1;
    }
    if (memchr(src, '\0', len) != NULL) {
        return -1;
    }
    memcpy(dst, src, len);
    dst[len] = '\0';
    return 0;
}

static int64_t monotonic_ms(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) {
        return 0;
    }
    return (int64_t)ts.tv_sec * 1000LL + (int64_t)(ts.tv_nsec / 1000000L);
}

static int wait_fd(int fd, short events, int64_t deadline_ms) {
    for (;;) {
        int64_t left = deadline_ms - monotonic_ms();
        if (left <= 0) {
            return BP_SILENT;
        }
        if (left > 600000) {
            left = 600000;
        }
        struct pollfd pfd = {
            .fd = fd,
            .events = events,
            .revents = 0,
        };
        int rc = poll(&pfd, 1, (int)left);
        if (rc > 0) {
            return BP_OK;
        }
        if (rc == 0) {
            return BP_SILENT;
        }
        if (errno != EINTR) {
            return BP_UNEXPECTED;
        }
    }
}

static void apply_socket_timeouts(int fd, int32_t timeout_ms) {
    struct timeval tv;
    if (timeout_ms <= 0) {
        timeout_ms = 5000;
    }
    tv.tv_sec = timeout_ms / 1000;
    tv.tv_usec = (timeout_ms % 1000) * 1000;
    (void)setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    (void)setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
}

int32_t bp_unix_exchange(
    const uint8_t *dir_ptr, size_t dir_len,
    const uint8_t *sock_ptr, size_t sock_len,
    const uint8_t *req_ptr, size_t req_len,
    uint8_t *resp_ptr, size_t resp_cap,
    uint64_t *resp_len_out,
    int32_t timeout_ms
) {
    if (resp_len_out != NULL) {
        *resp_len_out = 0;
    }
    if (timeout_ms <= 0) {
        timeout_ms = 5000;
    }

    char dir_path[4096];
    if (copy_c_path(dir_ptr, dir_len, dir_path, sizeof(dir_path)) != 0) {
        return BP_UNEXPECTED;
    }

    char sock_path[4096];
    if (sock_ptr != NULL && sock_len > 0) {
        if (copy_c_path(sock_ptr, sock_len, sock_path, sizeof(sock_path)) != 0) {
            return BP_UNEXPECTED;
        }
    } else {
        size_t trimmed = dir_len;
        while (trimmed > 1 && dir_path[trimmed - 1] == '/') {
            trimmed--;
        }
        int n = snprintf(sock_path, sizeof(sock_path), "%.*s/server.sock", (int)trimmed, dir_path);
        if (n < 0 || (size_t)n >= sizeof(sock_path)) {
            return BP_UNEXPECTED;
        }
    }

    struct stat st;
    if (stat(dir_path, &st) != 0) {
        return BP_NO_PI;
    }
    if (!S_ISDIR(st.st_mode)) {
        return BP_NO_PI;
    }
    uid_t my_uid = getuid();
    if (st.st_uid != my_uid || (st.st_mode & 0077) != 0) {
        return BP_NOT_OWNERS;
    }

    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    size_t slen = strlen(sock_path);
    if (slen == 0 || slen >= sizeof(addr.sun_path)) {
        return BP_UNEXPECTED;
    }
    memcpy(addr.sun_path, sock_path, slen + 1);

    int64_t deadline_ms = monotonic_ms() + (int64_t)timeout_ms;

    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) {
        return BP_UNEXPECTED;
    }
    apply_socket_timeouts(fd, timeout_ms);

    socklen_t addr_len = (socklen_t)(offsetof(struct sockaddr_un, sun_path) + slen + 1);
    if (connect(fd, (const struct sockaddr *)&addr, addr_len) != 0) {
        int err = errno;
        close(fd);
        if (err == ENOENT || err == ECONNREFUSED || err == ENOTSOCK || err == ENOTDIR) {
            return BP_NO_PI;
        }
        if (err == ETIMEDOUT || err == EAGAIN) {
            return BP_SILENT;
        }
        return BP_UNEXPECTED;
    }

    struct ucred cred;
    socklen_t cred_len = sizeof(cred);
    if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cred, &cred_len) != 0) {
        close(fd);
        return BP_NOT_OWNERS;
    }
    if (cred_len != sizeof(cred) || cred.uid != my_uid) {
        close(fd);
        return BP_NOT_OWNERS;
    }

    size_t sent = 0;
    while (sent < req_len) {
        int wrc = wait_fd(fd, POLLOUT, deadline_ms);
        if (wrc != BP_OK) {
            close(fd);
            return wrc;
        }
        ssize_t n = send(fd, req_ptr + sent, req_len - sent, MSG_NOSIGNAL);
        if (n < 0) {
            int err = errno;
            if (err == EINTR) {
                continue;
            }
            close(fd);
            if (err == EAGAIN || err == EWOULDBLOCK) {
                return BP_SILENT;
            }
            return BP_NO_PI;
        }
        if (n == 0) {
            close(fd);
            return BP_NO_PI;
        }
        sent += (size_t)n;
    }

    uint8_t chunk[4096];
    size_t total = 0;
    for (;;) {
        int rrc = wait_fd(fd, POLLIN, deadline_ms);
        if (rrc != BP_OK) {
            close(fd);
            return rrc;
        }
        ssize_t n = recv(fd, chunk, sizeof(chunk), 0);
        if (n < 0) {
            int err = errno;
            if (err == EINTR) {
                continue;
            }
            close(fd);
            if (err == EAGAIN || err == EWOULDBLOCK) {
                return BP_SILENT;
            }
            return BP_NO_PI;
        }
        if (n == 0) {
            close(fd);
            return BP_NO_PI;
        }
        uint8_t *nl = memchr(chunk, '\n', (size_t)n);
        size_t take = (nl != NULL) ? (size_t)(nl - chunk) : (size_t)n;
        if (total + take > resp_cap) {
            close(fd);
            return BP_TOO_LARGE;
        }
        if (take > 0) {
            memcpy(resp_ptr + total, chunk, take);
            total += take;
        }
        if (nl != NULL) {
            close(fd);
            if (resp_len_out != NULL) {
                *resp_len_out = (uint64_t)total;
            }
            return BP_OK;
        }
    }
}

int32_t bp_realpath(
    const uint8_t *path_ptr, size_t path_len,
    uint8_t *out_ptr, size_t out_cap,
    uint64_t *out_len
) {
    if (out_len != NULL) {
        *out_len = 0;
    }
    char path[4096];
    if (copy_c_path(path_ptr, path_len, path, sizeof(path)) != 0) {
        return -1;
    }
    char *resolved = realpath(path, NULL);
    if (resolved == NULL) {
        return -1;
    }
    size_t rlen = strlen(resolved);
    if (rlen > out_cap) {
        free(resolved);
        return -1;
    }
    memcpy(out_ptr, resolved, rlen);
    free(resolved);
    if (out_len != NULL) {
        *out_len = (uint64_t)rlen;
    }
    return 0;
}

int32_t bp_chmod(const uint8_t *path_ptr, size_t path_len, uint32_t mode) {
    char path[4096];
    if (copy_c_path(path_ptr, path_len, path, sizeof(path)) != 0) {
        return -1;
    }
    return chmod(path, (mode_t)(mode & 07777u)) == 0 ? 0 : -1;
}

int32_t bp_symlink(
    const uint8_t *target_ptr, size_t target_len,
    const uint8_t *link_ptr, size_t link_len
) {
    char target[4096];
    char link_path[4096];
    if (copy_c_path(target_ptr, target_len, target, sizeof(target)) != 0) {
        return -1;
    }
    if (copy_c_path(link_ptr, link_len, link_path, sizeof(link_path)) != 0) {
        return -1;
    }
    if (symlink(target, link_path) == 0) {
        return 0;
    }
    if (errno == EEXIST) {
        char existing[4096];
        ssize_t n = readlink(link_path, existing, sizeof(existing) - 1);
        if (n >= 0) {
            existing[n] = '\0';
            if (strcmp(existing, target) == 0) {
                return 0;
            }
        }
        (void)unlink(link_path);
        return symlink(target, link_path) == 0 ? 0 : -1;
    }
    return -1;
}

int32_t bp_user_shell(uint8_t *out_ptr, size_t out_cap, uint64_t *out_len) {
    if (out_len != NULL) {
        *out_len = 0;
    }
    struct passwd *pw = getpwuid(getuid());
    if (pw == NULL || pw->pw_shell == NULL || pw->pw_shell[0] == '\0') {
        return -1;
    }
    size_t slen = strlen(pw->pw_shell);
    if (slen > out_cap) {
        return -1;
    }
    memcpy(out_ptr, pw->pw_shell, slen);
    if (out_len != NULL) {
        *out_len = (uint64_t)slen;
    }
    return 0;
}

int32_t bp_is_executable_file(const uint8_t *path_ptr, size_t path_len) {
    char path[4096];
    if (copy_c_path(path_ptr, path_len, path, sizeof(path)) != 0) {
        return 0;
    }
    struct stat st;
    if (stat(path, &st) != 0 || !S_ISREG(st.st_mode)) {
        return 0;
    }
    return access(path, X_OK) == 0 ? 1 : 0;
}

int32_t bp_unix_listen(const uint8_t *sock_ptr, size_t sock_len) {
    char sock_path[4096];
    if (copy_c_path(sock_ptr, sock_len, sock_path, sizeof(sock_path)) != 0) {
        return -1;
    }
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    size_t slen = strlen(sock_path);
    if (slen == 0 || slen >= sizeof(addr.sun_path)) {
        return -1;
    }
    memcpy(addr.sun_path, sock_path, slen + 1);
    (void)unlink(sock_path);
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) {
        return -1;
    }
    socklen_t addr_len = (socklen_t)(offsetof(struct sockaddr_un, sun_path) + slen + 1);
    if (bind(fd, (const struct sockaddr *)&addr, addr_len) != 0) {
        close(fd);
        return -1;
    }
    if (listen(fd, 4) != 0) {
        close(fd);
        (void)unlink(sock_path);
        return -1;
    }
    return fd;
}

typedef struct {
    int listen_fd;
    char reply[4096];
    size_t reply_len;
    char received[4096];
    size_t received_len;
} bp_test_server_ctx;

static void *bp_test_server_thread(void *arg) {
    bp_test_server_ctx *ctx = (bp_test_server_ctx *)arg;
    struct pollfd pfd = { .fd = ctx->listen_fd, .events = POLLIN, .revents = 0 };
    if (poll(&pfd, 1, 5000) > 0) {
        int cfd = accept4(ctx->listen_fd, NULL, NULL, SOCK_CLOEXEC);
        if (cfd >= 0) {
            apply_socket_timeouts(cfd, 5000);
            uint8_t buf[512];
            size_t total = 0;
            while (total + 1 < sizeof(ctx->received)) {
                ssize_t n = recv(cfd, buf, sizeof(buf), 0);
                if (n <= 0) {
                    break;
                }
                uint8_t *nl = memchr(buf, '\n', (size_t)n);
                size_t take = (nl != NULL) ? (size_t)(nl - buf) : (size_t)n;
                if (total + take >= sizeof(ctx->received)) {
                    take = sizeof(ctx->received) - 1 - total;
                }
                if (take > 0) {
                    memcpy(ctx->received + total, buf, take);
                    total += take;
                }
                if (nl != NULL) {
                    break;
                }
            }
            ctx->received_len = total;
            size_t sent = 0;
            while (sent < ctx->reply_len) {
                ssize_t n = send(cfd, ctx->reply + sent, ctx->reply_len - sent, MSG_NOSIGNAL);
                if (n <= 0) {
                    break;
                }
                sent += (size_t)n;
            }
            close(cfd);
        }
    }
    return NULL;
}

int32_t bp_unix_serve_once_start(
    int32_t listen_fd,
    const uint8_t *reply_ptr, size_t reply_len,
    uint64_t *handle_out
) {
    if (handle_out != NULL) {
        *handle_out = 0;
    }
    if (listen_fd < 0 || reply_len > 4096) {
        return -1;
    }
    bp_test_server_ctx *ctx = calloc(1, sizeof(*ctx));
    if (ctx == NULL) {
        return -1;
    }
    ctx->listen_fd = listen_fd;
    if (reply_len > 0) {
        memcpy(ctx->reply, reply_ptr, reply_len);
    }
    ctx->reply_len = reply_len;
    pthread_t th;
    if (pthread_create(&th, NULL, bp_test_server_thread, ctx) != 0) {
        free(ctx);
        return -1;
    }
    (void)pthread_detach(th);
    if (handle_out != NULL) {
        *handle_out = (uint64_t)(uintptr_t)ctx;
    }
    return 0;
}

int32_t bp_unix_close(int32_t fd) {
    if (fd < 0) {
        return 0;
    }
    return close(fd) == 0 ? 0 : -1;
}

static pthread_once_t bp_curl_once = PTHREAD_ONCE_INIT;

static void bp_curl_init_global(void) {
    (void)curl_global_init(CURL_GLOBAL_DEFAULT);
}

typedef struct {
    uint8_t *out;
    size_t cap;
    size_t len;
    int overflow;
} bp_cookie_capture;

static int ascii_starts_with_ci(const char *buf, size_t len, const char *prefix) {
    size_t plen = strlen(prefix);
    if (len < plen) {
        return 0;
    }
    for (size_t i = 0; i < plen; i++) {
        unsigned char a = (unsigned char)buf[i];
        unsigned char b = (unsigned char)prefix[i];
        if (a >= 'A' && a <= 'Z') {
            a = (unsigned char)(a + 32);
        }
        if (b >= 'A' && b <= 'Z') {
            b = (unsigned char)(b + 32);
        }
        if (a != b) {
            return 0;
        }
    }
    return 1;
}

static size_t bp_curl_header_cb(char *buffer, size_t size, size_t nitems, void *userdata) {
    size_t total = size * nitems;
    bp_cookie_capture *cap = (bp_cookie_capture *)userdata;
    if (cap->len == 0 && ascii_starts_with_ci(buffer, total, "set-cookie:")) {
        const char *val = buffer + 11;
        size_t vlen = total - 11;
        while (vlen > 0 && (*val == ' ' || *val == '\t')) {
            val++;
            vlen--;
        }
        while (vlen > 0 && (val[vlen - 1] == '\r' || val[vlen - 1] == '\n' || val[vlen - 1] == ' ' || val[vlen - 1] == '\t')) {
            vlen--;
        }
        if (vlen > cap->cap) {
            cap->overflow = 1;
            return total;
        }
        if (vlen > 0) {
            memcpy(cap->out, val, vlen);
            cap->len = vlen;
        }
    }
    return total;
}

static size_t bp_curl_discard_cb(char *ptr, size_t size, size_t nmemb, void *userdata) {
    (void)ptr;
    (void)userdata;
    return size * nmemb;
}

int32_t bp_curl_exchange_cookie(
    const uint8_t *url_ptr, size_t url_len,
    int32_t timeout_ms,
    int32_t *status_out,
    uint8_t *cookie_out, size_t cookie_cap,
    uint64_t *cookie_len_out
) {
    if (status_out != NULL) {
        *status_out = 0;
    }
    if (cookie_len_out != NULL) {
        *cookie_len_out = 0;
    }
    if (timeout_ms <= 0) {
        timeout_ms = 10000;
    }
    char url[8192];
    if (copy_c_path(url_ptr, url_len, url, sizeof(url)) != 0) {
        return BP_UNEXPECTED;
    }

    pthread_once(&bp_curl_once, bp_curl_init_global);

    CURL *curl = curl_easy_init();
    if (curl == NULL) {
        return BP_UNEXPECTED;
    }

    struct curl_slist *headers = NULL;
    headers = curl_slist_append(headers, "Sec-Fetch-Mode: navigate");
    headers = curl_slist_append(headers, "Sec-Fetch-Dest: document");
    headers = curl_slist_append(headers, "Sec-Fetch-Site: none");

    bp_cookie_capture cap = {
        .out = cookie_out,
        .cap = cookie_cap,
        .len = 0,
        .overflow = 0,
    };

    curl_easy_setopt(curl, CURLOPT_URL, url);
    curl_easy_setopt(curl, CURLOPT_HTTPHEADER, headers);
    curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 0L);
    curl_easy_setopt(curl, CURLOPT_TIMEOUT_MS, (long)timeout_ms);
    curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT_MS, (long)timeout_ms);
    curl_easy_setopt(curl, CURLOPT_HEADERFUNCTION, bp_curl_header_cb);
    curl_easy_setopt(curl, CURLOPT_HEADERDATA, &cap);
    curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, bp_curl_discard_cb);
    curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);

    CURLcode res = curl_easy_perform(curl);
    long code = 0;
    if (res == CURLE_OK) {
        curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &code);
    }

    curl_slist_free_all(headers);
    curl_easy_cleanup(curl);

    if (res == CURLE_OPERATION_TIMEDOUT) {
        return BP_SILENT;
    }
    if (res != CURLE_OK) {
        return BP_UNEXPECTED;
    }
    if (cap.overflow) {
        return BP_TOO_LARGE;
    }
    if (status_out != NULL) {
        *status_out = (int32_t)code;
    }
    if (cookie_len_out != NULL) {
        *cookie_len_out = (uint64_t)cap.len;
    }
    return BP_OK;
}
