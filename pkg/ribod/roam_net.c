#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <openssl/evp.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/types.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

/* ============================================================================
 * Minimal C23 networking, poll() multiplexing, SO_PEERCRED, atomic file write,
 * signal handling, and OpenSSL EVP_sha1 + base64 RFC 6455 accept key shim.
 * ============================================================================ */

static volatile sig_atomic_t g_roam_stop_requested = 0;

static void roam_sig_handler(int sig) {
    (void)sig;
    g_roam_stop_requested = 1;
}

int32_t bp_roam_net_install_sig_handlers(void) {
    g_roam_stop_requested = 0;
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = roam_sig_handler;
    sigemptyset(&sa.sa_mask);
    sa.sa_flags = 0;
    if (sigaction(SIGTERM, &sa, nullptr) != 0) return -errno;
    if (sigaction(SIGINT, &sa, nullptr) != 0) return -errno;
    if (signal(SIGPIPE, SIG_IGN) == SIG_ERR) return -errno;
    return 0;
}

int32_t bp_roam_net_stop_requested(void) {
    return g_roam_stop_requested != 0 ? 1 : 0;
}

void bp_roam_net_reset_stop_flag(void) {
    g_roam_stop_requested = 0;
}

int32_t bp_roam_net_getpid(void) {
    return (int32_t)getpid();
}

uint32_t bp_roam_net_geteuid(void) {
    return (uint32_t)geteuid();
}

uint32_t bp_roam_net_getegid(void) {
    return (uint32_t)getegid();
}

int64_t bp_roam_net_wall_ms(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_REALTIME, &ts) != 0) return 0;
    return (int64_t)ts.tv_sec * 1000LL + (int64_t)(ts.tv_nsec / 1000000L);
}

uint64_t bp_roam_net_monotonic_ns(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0u;
    return (uint64_t)ts.tv_sec * 1000000000ull + (uint64_t)ts.tv_nsec;
}

static uint64_t monotonic_ms_now(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0u;
    return (uint64_t)ts.tv_sec * 1000ull + (uint64_t)(ts.tv_nsec / 1000000L);
}

static int32_t copy_c_path(const uint8_t *src, uint64_t len, char *dst, size_t cap) {
    if (!src || len == 0u || len + 1u > (uint64_t)cap) return -EINVAL;
    if (memchr(src, '\0', (size_t)len) != nullptr) return -EINVAL;
    memcpy(dst, src, (size_t)len);
    dst[len] = '\0';
    return 0;
}

static int32_t fill_sockaddr_un(const uint8_t *path, uint64_t path_len, struct sockaddr_un *out_addr) {
    if (!path || path_len == 0u || !out_addr) return -EINVAL;
    if (path_len >= sizeof(out_addr->sun_path)) return -ENAMETOOLONG;
    if (memchr(path, '\0', (size_t)path_len) != nullptr) return -EINVAL;
    memset(out_addr, 0, sizeof(*out_addr));
    out_addr->sun_family = AF_UNIX;
    memcpy(out_addr->sun_path, path, (size_t)path_len);
    out_addr->sun_path[path_len] = '\0';
    return 0;
}

/* ============================================================================
 * 1. Loopback TCP HTTP/WS Listener & Client Connect
 * ============================================================================ */

int32_t bp_roam_net_tcp_listen(uint16_t port, int32_t *out_fd, uint16_t *out_port) {
    if (out_fd) *out_fd = -1;
    if (out_port) *out_port = 0u;
    if (!out_fd || !out_port) return -EINVAL;

    int fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (fd < 0) return -errno;

    int one = 1;
    (void)setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));

    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    addr.sin_port = htons(port);

    if (bind(fd, (const struct sockaddr *)&addr, sizeof(addr)) != 0) {
        int err = errno;
        close(fd);
        return -err;
    }

    struct sockaddr_in bound;
    socklen_t blen = sizeof(bound);
    if (getsockname(fd, (struct sockaddr *)&bound, &blen) != 0) {
        int err = errno;
        close(fd);
        return -err;
    }

    if (listen(fd, 64) != 0) {
        int err = errno;
        close(fd);
        return -err;
    }

    *out_fd = fd;
    *out_port = ntohs(bound.sin_port);
    return 0;
}

int32_t bp_roam_net_tcp_accept(int32_t listen_fd, int32_t *out_fd) {
    if (out_fd) *out_fd = -1;
    if (listen_fd < 0 || !out_fd) return -EINVAL;

    for (;;) {
        int cfd = accept4(listen_fd, nullptr, nullptr, SOCK_CLOEXEC | SOCK_NONBLOCK);
        if (cfd < 0) {
            if (errno == EINTR) continue;
            return -errno;
        }
        int one = 1;
        (void)setsockopt(cfd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
        *out_fd = cfd;
        return 0;
    }
}

int32_t bp_roam_net_tcp_connect(uint16_t port, int32_t timeout_ms, int32_t *out_fd) {
    if (out_fd) *out_fd = -1;
    if (port == 0u || !out_fd) return -EINVAL;

    int fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (fd < 0) return -errno;

    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    addr.sin_port = htons(port);

    int rc = connect(fd, (const struct sockaddr *)&addr, sizeof(addr));
    if (rc != 0 && errno != EINPROGRESS) {
        int err = errno;
        close(fd);
        return -err;
    }

    if (rc != 0) {
        int wait = timeout_ms <= 0 ? 5000 : timeout_ms;
        struct pollfd pfd = { .fd = fd, .events = POLLOUT, .revents = 0 };
        for (;;) {
            int prc = poll(&pfd, 1u, wait);
            if (prc < 0) {
                if (errno == EINTR) continue;
                int err = errno;
                close(fd);
                return -err;
            }
            if (prc == 0) {
                close(fd);
                return -ETIMEDOUT;
            }
            break;
        }
        int so_err = 0;
        socklen_t slen = sizeof(so_err);
        if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &so_err, &slen) != 0) {
            int err = errno;
            close(fd);
            return -err;
        }
        if (so_err != 0) {
            close(fd);
            return -so_err;
        }
    }

    int one = 1;
    (void)setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
    *out_fd = fd;
    return 0;
}

/* ============================================================================
 * 2. AF_UNIX server.sock Listener / SO_PEERCRED Accept / Client Connect
 * ============================================================================ */

int32_t bp_roam_net_unix_listen(const uint8_t *path, uint64_t path_len, uint32_t mode, int32_t *out_fd) {
    if (out_fd) *out_fd = -1;
    if (!out_fd) return -EINVAL;

    struct sockaddr_un addr;
    int32_t rc = fill_sockaddr_un(path, path_len, &addr);
    if (rc < 0) return rc;

    /* Probe stale socket cleanly without clobbering active daemon listeners. */
    struct stat st;
    if (lstat(addr.sun_path, &st) == 0) {
        if (!S_ISSOCK(st.st_mode)) return -EEXIST;
        int probe = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
        if (probe < 0) return -errno;
        int crc = connect(probe, (const struct sockaddr *)&addr, sizeof(addr));
        int cerr = errno;
        close(probe);
        if (crc == 0 || cerr == EINPROGRESS || cerr == EAGAIN || cerr == EWOULDBLOCK || cerr == EACCES) {
            return -EADDRINUSE;
        }
        if (cerr != ECONNREFUSED && cerr != ENOENT) {
            return -cerr;
        }
        if (unlink(addr.sun_path) != 0 && errno != ENOENT) {
            return -errno;
        }
    } else if (errno != ENOENT) {
        return -errno;
    }

    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (fd < 0) return -errno;

    socklen_t addr_len = (socklen_t)(offsetof(struct sockaddr_un, sun_path) + strlen(addr.sun_path) + 1u);
    if (bind(fd, (const struct sockaddr *)&addr, addr_len) != 0) {
        int err = errno;
        close(fd);
        return -err;
    }

    if (chmod(addr.sun_path, (mode_t)(mode & 0777u)) != 0) {
        int err = errno;
        close(fd);
        (void)unlink(addr.sun_path);
        return -err;
    }

    if (listen(fd, 32) != 0) {
        int err = errno;
        close(fd);
        (void)unlink(addr.sun_path);
        return -err;
    }

    *out_fd = fd;
    return 0;
}

int32_t bp_roam_net_unix_accept_peercred(
    int32_t listen_fd,
    uint32_t expected_uid,
    int32_t *out_fd,
    uint32_t *out_uid,
    int32_t *out_pid
) {
    if (out_fd) *out_fd = -1;
    if (out_uid) *out_uid = 0u;
    if (out_pid) *out_pid = -1;
    if (listen_fd < 0 || !out_fd) return -EINVAL;

    int cfd = -1;
    for (;;) {
        cfd = accept4(listen_fd, nullptr, nullptr, SOCK_CLOEXEC | SOCK_NONBLOCK);
        if (cfd < 0) {
            if (errno == EINTR) continue;
            return -errno;
        }
        break;
    }

    struct ucred cred;
    socklen_t cred_len = sizeof(cred);
    if (getsockopt(cfd, SOL_SOCKET, SO_PEERCRED, &cred, &cred_len) != 0 || cred_len != sizeof(cred)) {
        int err = errno != 0 ? errno : EACCES;
        close(cfd);
        return -err;
    }

    if (out_uid) *out_uid = (uint32_t)cred.uid;
    if (out_pid) *out_pid = (int32_t)cred.pid;

    if ((uint32_t)cred.uid != expected_uid) {
        close(cfd);
        return -EACCES;
    }

    *out_fd = cfd;
    return 0;
}

int32_t bp_roam_net_unix_connect(
    const uint8_t *path,
    uint64_t path_len,
    uint32_t expected_uid,
    int32_t *out_fd,
    uint32_t *out_uid,
    int32_t *out_pid
) {
    if (out_fd) *out_fd = -1;
    if (out_uid) *out_uid = 0u;
    if (out_pid) *out_pid = -1;
    if (!out_fd) return -EINVAL;

    struct sockaddr_un addr;
    int32_t rc = fill_sockaddr_un(path, path_len, &addr);
    if (rc < 0) return rc;

    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return -errno;

    socklen_t addr_len = (socklen_t)(offsetof(struct sockaddr_un, sun_path) + strlen(addr.sun_path) + 1u);
    if (connect(fd, (const struct sockaddr *)&addr, addr_len) != 0) {
        int err = errno;
        close(fd);
        return -err;
    }

    struct ucred cred;
    socklen_t cred_len = sizeof(cred);
    if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cred, &cred_len) != 0 || cred_len != sizeof(cred)) {
        int err = errno != 0 ? errno : EACCES;
        close(fd);
        return -err;
    }

    if (out_uid) *out_uid = (uint32_t)cred.uid;
    if (out_pid) *out_pid = (int32_t)cred.pid;

    if ((uint32_t)cred.uid != expected_uid) {
        close(fd);
        return -EACCES;
    }

    int flags = fcntl(fd, F_GETFL, 0);
    if (flags >= 0) {
        (void)fcntl(fd, F_SETFL, flags | O_NONBLOCK);
    }

    *out_fd = fd;
    return 0;
}

/* ============================================================================
 * 3. Nonblocking poll() Multiplexer & Stream I/O
 * ============================================================================ */

int32_t bp_roam_net_poll(
    const int32_t *fds,
    uint64_t fds_len,
    uint32_t *out_revents,
    uint64_t revents_len,
    int32_t timeout_ms
) {
    if (fds_len == 0u) {
        if (timeout_ms > 0) {
            (void)poll(NULL, 0, timeout_ms);
        }
        return 0;
    }
    if (!fds || !out_revents || revents_len < fds_len) return -EINVAL;
    if (fds_len > 1024u) return -EINVAL;

    struct pollfd pfds[1024];
    for (uint64_t i = 0u; i < fds_len; i++) {
        pfds[i].fd = fds[i];
        pfds[i].events = fds[i] >= 0 ? POLLIN : 0;
        pfds[i].revents = 0;
        out_revents[i] = 0u;
    }

    int rc = poll(pfds, (nfds_t)fds_len, timeout_ms);
    if (rc < 0) {
        if (errno == EINTR) return 0;
        return -errno;
    }

    for (uint64_t i = 0u; i < fds_len; i++) {
        uint32_t mask = 0u;
        if ((pfds[i].revents & POLLIN) != 0) mask |= 1u;
        if ((pfds[i].revents & (POLLHUP | POLLERR | POLLNVAL)) != 0) mask |= 2u;
        out_revents[i] = mask;
    }
    return (int32_t)rc;
}

int32_t bp_roam_net_read(
    int32_t fd,
    uint8_t *buf,
    uint64_t cap,
    int32_t timeout_ms,
    uint64_t *out_n
) {
    if (out_n) *out_n = 0u;
    if (fd < 0 || !buf || cap == 0u || !out_n) return -EINVAL;

    if (timeout_ms > 0) {
        uint64_t deadline = monotonic_ms_now() + (uint64_t)timeout_ms;
        for (;;) {
            uint64_t now = monotonic_ms_now();
            if (now >= deadline) return -ETIMEDOUT;
            uint64_t rem = deadline - now;
            int wait = rem > 600000u ? 600000 : (int)rem;
            struct pollfd pfd = { .fd = fd, .events = POLLIN, .revents = 0 };
            int prc = poll(&pfd, 1u, wait);
            if (prc < 0) {
                if (errno == EINTR) continue;
                return -errno;
            }
            if (prc == 0) return -ETIMEDOUT;
            break;
        }
    }

    for (;;) {
        ssize_t n = recv(fd, buf, (size_t)cap, 0);
        if (n < 0) {
            if (errno == EINTR) continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK) return -EAGAIN;
            if (errno == ENOTSOCK) {
                ssize_t rn = read(fd, buf, (size_t)cap);
                if (rn < 0) {
                    if (errno == EINTR) continue;
                    if (errno == EAGAIN || errno == EWOULDBLOCK) return -EAGAIN;
                    return -errno;
                }
                *out_n = (uint64_t)rn;
                return 0;
            }
            return -errno;
        }
        *out_n = (uint64_t)n;
        return 0;
    }
}

int32_t bp_roam_net_read_posix_fd(
    int32_t fd,
    uint8_t *buf,
    uint64_t cap,
    int32_t timeout_ms,
    uint64_t *out_n
) {
    if (out_n) *out_n = 0u;
    if (fd < 0 || !buf || cap == 0u || !out_n) return -EINVAL;

    uint64_t deadline = timeout_ms > 0 ? monotonic_ms_now() + (uint64_t)timeout_ms : 0u;
    uint64_t total = 0u;

    while (total < cap) {
        if (timeout_ms > 0) {
            uint64_t now = monotonic_ms_now();
            if (now >= deadline) {
                if (total > 0u) break;
                return -ETIMEDOUT;
            }
            uint64_t rem = deadline - now;
            int wait = rem > 600000u ? 600000 : (int)rem;
            struct pollfd pfd = { .fd = fd, .events = POLLIN, .revents = 0 };
            int prc = poll(&pfd, 1u, wait);
            if (prc < 0) {
                if (errno == EINTR) continue;
                return -errno;
            }
            if (prc == 0) {
                if (total > 0u) break;
                return -ETIMEDOUT;
            }
        }

        ssize_t n = read(fd, buf + total, (size_t)(cap - total));
        if (n < 0) {
            if (errno == EINTR) continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK) {
                if (total > 0u) break;
                if (timeout_ms <= 0) return -EAGAIN;
                continue;
            }
            return -errno;
        }
        if (n == 0) {
            break;
        }
        uint64_t prev = total;
        total += (uint64_t)n;
        if (memchr(buf + prev, '\n', (size_t)n) != nullptr) {
            break;
        }
    }

    *out_n = total;
    return 0;
}

int32_t bp_roam_net_write_all(
    int32_t fd,
    const uint8_t *data,
    uint64_t len,
    int32_t timeout_ms
) {
    if (fd < 0) return -EINVAL;
    if (len == 0u) return 0;
    if (!data) return -EINVAL;

    int eff_timeout = timeout_ms <= 0 ? 5000 : timeout_ms;
    uint64_t deadline = monotonic_ms_now() + (uint64_t)eff_timeout;
    uint64_t sent = 0u;

    while (sent < len) {
        ssize_t n = send(fd, data + sent, (size_t)(len - sent), MSG_NOSIGNAL);
        if (n < 0) {
            if (errno == EINTR) continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK) {
                uint64_t now = monotonic_ms_now();
                if (now >= deadline) return -ETIMEDOUT;
                uint64_t rem = deadline - now;
                int wait = rem > 600000u ? 600000 : (int)rem;
                struct pollfd pfd = { .fd = fd, .events = POLLOUT, .revents = 0 };
                int prc = poll(&pfd, 1u, wait);
                if (prc < 0) {
                    if (errno == EINTR) continue;
                    return -errno;
                }
                if (prc == 0) return -ETIMEDOUT;
                continue;
            }
            return -errno;
        }
        if (n == 0) return -EPIPE;
        sent += (uint64_t)n;
    }
    return 0;
}

int32_t bp_roam_net_write_fd(int32_t fd, const uint8_t *data, uint64_t len) {
    if (fd < 0) return -EINVAL;
    if (len == 0u) return 0;
    if (!data) return -EINVAL;
    uint64_t sent = 0u;
    while (sent < len) {
        ssize_t n = write(fd, data + sent, (size_t)(len - sent));
        if (n < 0) {
            if (errno == EINTR) continue;
            return -errno;
        }
        if (n == 0) return -EPIPE;
        sent += (uint64_t)n;
    }
    return 0;
}

void bp_roam_net_close(int32_t fd) {
    if (fd >= 0) {
        close(fd);
    }
}

int32_t bp_roam_net_unlink(const uint8_t *path, uint64_t path_len) {
    char cpath[4096];
    int32_t rc = copy_c_path(path, path_len, cpath, sizeof(cpath));
    if (rc < 0) return rc;
    if (unlink(cpath) != 0 && errno != ENOENT) return -errno;
    return 0;
}

int32_t bp_roam_net_chmod(const uint8_t *path, uint64_t path_len, uint32_t mode) {
    char cpath[4096];
    int32_t rc = copy_c_path(path, path_len, cpath, sizeof(cpath));
    if (rc < 0) return rc;
    if (chmod(cpath, (mode_t)(mode & 07777u)) != 0) return -errno;
    return 0;
}

uint32_t bp_roam_net_umask(uint32_t mask) {
    return (uint32_t)umask((mode_t)(mask & 0777u));
}

int32_t bp_roam_net_file_mode(const uint8_t *path, uint64_t path_len, uint32_t *out_mode) {
    if (out_mode) *out_mode = 0u;
    if (!out_mode) return -EINVAL;
    char cpath[4096];
    int32_t rc = copy_c_path(path, path_len, cpath, sizeof(cpath));
    if (rc < 0) return rc;
    struct stat st;
    if (lstat(cpath, &st) != 0) return -errno;
    *out_mode = (uint32_t)(st.st_mode & 07777u);
    return 0;
}

int32_t bp_roam_net_stat_meta(
    const uint8_t *path,
    uint64_t path_len,
    uint32_t *out_uid,
    uint32_t *out_gid,
    uint32_t *out_mode
) {
    if (out_uid) *out_uid = 0u;
    if (out_gid) *out_gid = 0u;
    if (out_mode) *out_mode = 0u;
    if (!out_uid || !out_gid || !out_mode) return -EINVAL;
    char cpath[4096];
    int32_t rc = copy_c_path(path, path_len, cpath, sizeof(cpath));
    if (rc < 0) return rc;
    struct stat st;
    if (stat(cpath, &st) != 0) return -errno;
    *out_uid = (uint32_t)st.st_uid;
    *out_gid = (uint32_t)st.st_gid;
    *out_mode = (uint32_t)(st.st_mode & 07777u);
    return 0;
}

/* ============================================================================
 * 4. Atomic File Write (`tmp` + `fsync` + `rename`) for `port.json`
 * ============================================================================ */

int32_t bp_roam_net_write_file_atomic(
    const uint8_t *dir_ptr,
    uint64_t dir_len,
    const uint8_t *name_ptr,
    uint64_t name_len,
    const uint8_t *data,
    uint64_t data_len,
    uint32_t mode
) {
    char dir_path[3500];
    char file_name[256];
    int32_t rc = copy_c_path(dir_ptr, dir_len, dir_path, sizeof(dir_path));
    if (rc < 0) return rc;
    rc = copy_c_path(name_ptr, name_len, file_name, sizeof(file_name));
    if (rc < 0) return rc;
    if (strchr(file_name, '/') != nullptr) return -EINVAL;

    char tmp_path[4096];
    char final_path[4096];
    int n1 = snprintf(tmp_path, sizeof(tmp_path), "%s/.%s.tmp.%d", dir_path, file_name, (int)getpid());
    int n2 = snprintf(final_path, sizeof(final_path), "%s/%s", dir_path, file_name);
    if (n1 < 0 || (size_t)n1 >= sizeof(tmp_path) || n2 < 0 || (size_t)n2 >= sizeof(final_path)) {
        return -ENAMETOOLONG;
    }

    int fd = open(tmp_path, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, (mode_t)(mode & 0777u));
    if (fd < 0) return -errno;

    uint64_t written = 0u;
    while (written < data_len) {
        ssize_t w = write(fd, data + written, (size_t)(data_len - written));
        if (w < 0) {
            if (errno == EINTR) continue;
            int err = errno;
            close(fd);
            (void)unlink(tmp_path);
            return -err;
        }
        written += (uint64_t)w;
    }

    if (fsync(fd) != 0) {
        int err = errno;
        close(fd);
        (void)unlink(tmp_path);
        return -err;
    }

    if (fchmod(fd, (mode_t)(mode & 0777u)) != 0) {
        int err = errno;
        close(fd);
        (void)unlink(tmp_path);
        return -err;
    }

    if (close(fd) != 0) {
        int err = errno;
        (void)unlink(tmp_path);
        return -err;
    }

    if (rename(tmp_path, final_path) != 0) {
        int err = errno;
        (void)unlink(tmp_path);
        return -err;
    }

    int dir_fd = open(dir_path, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (dir_fd < 0) return -errno;
    int s_rc = fsync(dir_fd);
    int s_err = s_rc != 0 ? errno : 0;
    (void)close(dir_fd);
    if (s_rc != 0) return -s_err;

    return 0;
}

/* ============================================================================
 * 5. RFC 6455 Sec-WebSocket-Accept via OpenSSL EVP_sha1 + EVP_EncodeBlock
 * ============================================================================ */

int32_t bp_roam_net_ws_accept_key(
    const uint8_t *client_key,
    uint64_t key_len,
    uint8_t *out_buf,
    uint64_t out_cap,
    uint64_t *out_len
) {
    if (out_len) *out_len = 0u;
    if (!client_key || key_len == 0u || key_len > 256u || !out_buf || out_cap < 32u || !out_len) {
        return -EINVAL;
    }

    static const char WS_GUID[] = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
    const size_t guid_len = sizeof(WS_GUID) - 1u;

    uint8_t concat[320];
    memcpy(concat, client_key, (size_t)key_len);
    memcpy(concat + key_len, WS_GUID, guid_len);

    unsigned char digest[20];
    unsigned int dlen = 0u;
    if (EVP_Digest(concat, (size_t)key_len + guid_len, digest, &dlen, EVP_sha1(), nullptr) != 1 || dlen != 20u) {
        return -EIO;
    }

    unsigned char b64[32];
    int blen = EVP_EncodeBlock(b64, digest, 20);
    if (blen <= 0 || (uint64_t)blen > out_cap) {
        return -EIO;
    }
    memcpy(out_buf, b64, (size_t)blen);
    *out_len = (uint64_t)blen;
    return 0;
}

/* ============================================================================
 * 6. Nonblocking Wake Pipe, FD Dup (CLOEXEC), and Detached Daemon Fork
 * ============================================================================ */

int32_t bp_roam_net_wake_pipe(int32_t *out_read_fd, int32_t *out_write_fd) {
    if (out_read_fd) *out_read_fd = -1;
    if (out_write_fd) *out_write_fd = -1;
    if (!out_read_fd || !out_write_fd) return -EINVAL;
    int fds[2] = { -1, -1 };
    if (pipe2(fds, O_CLOEXEC | O_NONBLOCK) != 0) {
        return -errno;
    }
    *out_read_fd = (int32_t)fds[0];
    *out_write_fd = (int32_t)fds[1];
    return 0;
}

void bp_roam_net_wake_signal(int32_t write_fd) {
    if (write_fd < 0) return;
    uint8_t b = 1u;
    ssize_t rc = write(write_fd, &b, 1u);
    (void)rc;
}

void bp_roam_net_wake_drain(int32_t read_fd) {
    if (read_fd < 0) return;
    uint8_t buf[64];
    for (;;) {
        ssize_t n = read(read_fd, buf, sizeof(buf));
        if (n <= 0) break;
    }
}

int32_t bp_roam_net_dup_cloexec(int32_t fd) {
    if (fd < 0) return -EBADF;
    int nfd = fcntl(fd, F_DUPFD_CLOEXEC, 0);
    if (nfd < 0) return -errno;
    return (int32_t)nfd;
}

int32_t bp_roam_net_detach_fork(int32_t *out_child_ready_fd, int32_t *out_parent_read_fd) {
    if (out_child_ready_fd) *out_child_ready_fd = -1;
    if (out_parent_read_fd) *out_parent_read_fd = -1;
    if (!out_child_ready_fd || !out_parent_read_fd) return -EINVAL;

    int fds[2] = { -1, -1 };
    if (pipe2(fds, O_CLOEXEC) != 0) return -errno;

    pid_t pid = fork();
    if (pid < 0) {
        int err = errno;
        close(fds[0]);
        close(fds[1]);
        return -err;
    }
    if (pid > 0) {
        close(fds[1]);
        *out_parent_read_fd = (int32_t)fds[0];
        return 1; /* parent */
    }
    close(fds[0]);
    (void)setsid();
    int devnull = open("/dev/null", O_RDWR);
    if (devnull >= 0) {
        (void)dup2(devnull, STDIN_FILENO);
        (void)dup2(devnull, STDOUT_FILENO);
        (void)dup2(devnull, STDERR_FILENO);
        if (devnull > 2) close(devnull);
    }
    *out_child_ready_fd = (int32_t)fds[1];
    return 0; /* child */
}

int32_t bp_roam_net_fsync_dir(const uint8_t *dir_ptr, uint64_t dir_len) {
    char dir_path[4096];
    int32_t rc = copy_c_path(dir_ptr, dir_len, dir_path, sizeof(dir_path));
    if (rc < 0) return rc;
    int fd = open(dir_path, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (fd < 0) return -errno;
    int s_rc = fsync(fd);
    int s_err = s_rc != 0 ? errno : 0;
    (void)close(fd);
    if (s_rc != 0) return -s_err;
    return 0;
}

int32_t bp_roam_net_lstat_meta(
    const uint8_t *path,
    uint64_t path_len,
    uint32_t *out_uid,
    uint32_t *out_gid,
    uint32_t *out_mode,
    int32_t *out_is_symlink
) {
    char cpath[4096];
    int32_t rc = copy_c_path(path, path_len, cpath, sizeof(cpath));
    if (rc < 0) return rc;
    struct stat st;
    if (lstat(cpath, &st) != 0) return -errno;
    if (out_uid) *out_uid = (uint32_t)st.st_uid;
    if (out_gid) *out_gid = (uint32_t)st.st_gid;
    if (out_mode) *out_mode = (uint32_t)(st.st_mode & 07777u);
    if (out_is_symlink) *out_is_symlink = S_ISLNK(st.st_mode) ? 1 : 0;
    return 0;
}

int32_t bp_roam_net_readlink(
    const uint8_t *path,
    uint64_t path_len,
    uint8_t *out_buf,
    uint64_t out_cap,
    uint64_t *out_len
) {
    if (out_len) *out_len = 0u;
    if (!out_buf || out_cap == 0u || !out_len) return -EINVAL;
    char cpath[4096];
    int32_t rc = copy_c_path(path, path_len, cpath, sizeof(cpath));
    if (rc < 0) return rc;
    ssize_t n = readlink(cpath, (char *)out_buf, (size_t)out_cap);
    if (n < 0) return -errno;
    if ((uint64_t)n >= out_cap) return -ENAMETOOLONG;
    *out_len = (uint64_t)n;
    return 0;
}

int32_t bp_roam_net_sha256_hex(
    const uint8_t *data,
    uint64_t data_len,
    uint8_t *out_buf,
    uint64_t out_cap,
    uint64_t *out_len
) {
    if (out_len) *out_len = 0u;
    if (!out_buf || out_cap < 64u || !out_len) return -EINVAL;
    uint8_t digest[EVP_MAX_MD_SIZE];
    unsigned int dlen = 0u;
    if (EVP_Digest(data ? data : (const uint8_t *)"", (size_t)data_len, digest, &dlen, EVP_sha256(), nullptr) != 1 || dlen != 32u) {
        return -EIO;
    }
    static const char hex[] = "0123456789abcdef";
    for (unsigned int i = 0u; i < 32u; i++) {
        out_buf[i * 2u] = (uint8_t)hex[(digest[i] >> 4u) & 0x0fu];
        out_buf[i * 2u + 1u] = (uint8_t)hex[digest[i] & 0x0fu];
    }
    *out_len = 64u;
    return 0;
}

int32_t bp_roam_net_open_ro_nofollow_nonblock(
    const uint8_t *path,
    uint64_t path_len,
    int32_t *out_fd
) {
    if (out_fd) *out_fd = -1;
    if (!out_fd) return -EINVAL;
    char cpath[4096];
    int32_t rc = copy_c_path(path, path_len, cpath, sizeof(cpath));
    if (rc < 0) return rc;
    int fd = open(cpath, O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) return -errno;
    *out_fd = (int32_t)fd;
    return 0;
}

int32_t bp_roam_net_fstat_meta(
    int32_t fd,
    uint32_t *out_mode,
    uint64_t *out_size,
    int64_t *out_mtime_ms,
    int32_t *out_is_reg
) {
    if (fd < 0) return -EBADF;
    struct stat st;
    if (fstat((int)fd, &st) != 0) return -errno;
    if (out_mode) *out_mode = (uint32_t)(st.st_mode & 07777u);
    if (out_size) *out_size = st.st_size >= 0 ? (uint64_t)st.st_size : 0u;
    if (out_mtime_ms) {
        *out_mtime_ms = (int64_t)st.st_mtim.tv_sec * 1000LL + (int64_t)(st.st_mtim.tv_nsec / 1000000LL);
    }
    if (out_is_reg) *out_is_reg = S_ISREG(st.st_mode) ? 1 : 0;
    return 0;
}

int32_t bp_roam_net_read_fd_at_most(
    int32_t fd,
    uint8_t *out_buf,
    uint64_t max_len,
    uint64_t *out_read
) {
    if (out_read) *out_read = 0u;
    if (fd < 0) return -EBADF;
    if (!out_read) return -EINVAL;
    if (max_len == 0u) return 0;
    if (!out_buf) return -EINVAL;
    ssize_t n;
    do {
        n = read((int)fd, out_buf, (size_t)max_len);
    } while (n < 0 && errno == EINTR);
    if (n < 0) return -errno;
    *out_read = (uint64_t)n;
    return 0;
}

int32_t bp_roam_net_close_rc(int32_t fd) {
    if (fd < 0) return -EBADF;
    if (close((int)fd) != 0) return -errno;
    return 0;
}

int32_t bp_roam_net_realpath(
    const uint8_t *path,
    uint64_t path_len,
    uint8_t *out_buf,
    uint64_t out_cap,
    uint64_t *out_len
) {
    if (out_len) *out_len = 0u;
    if (!out_buf || out_cap == 0u || !out_len) return -EINVAL;
    char cpath[4096];
    int32_t rc = copy_c_path(path, path_len, cpath, sizeof(cpath));
    if (rc < 0) return rc;
    char resolved[4096];
    if (!realpath(cpath, resolved)) return -errno;
    uint64_t n = (uint64_t)strlen(resolved);
    if (n > out_cap) return -ENAMETOOLONG;
    memcpy(out_buf, resolved, (size_t)n);
    *out_len = n;
    return 0;
}

int32_t bp_roam_net_mkfifo(const uint8_t *path, uint64_t path_len, uint32_t mode) {
    char cpath[4096];
    int32_t rc = copy_c_path(path, path_len, cpath, sizeof(cpath));
    if (rc < 0) return rc;
    if (mkfifo(cpath, (mode_t)mode) != 0) return -errno;
    return 0;
}

int32_t bp_roam_net_symlink(
    const uint8_t *target,
    uint64_t target_len,
    const uint8_t *linkpath,
    uint64_t linkpath_len
) {
    char ctarget[4096];
    char clink[4096];
    int32_t rc = copy_c_path(target, target_len, ctarget, sizeof(ctarget));
    if (rc < 0) return rc;
    rc = copy_c_path(linkpath, linkpath_len, clink, sizeof(clink));
    if (rc < 0) return rc;
    if (symlink(ctarget, clink) != 0) return -errno;
    return 0;
}

int32_t bp_roam_net_rename(
    const uint8_t *oldpath,
    uint64_t old_len,
    const uint8_t *newpath,
    uint64_t new_len
) {
    char cold[4096];
    char cnew[4096];
    int32_t rc = copy_c_path(oldpath, old_len, cold, sizeof(cold));
    if (rc < 0) return rc;
    rc = copy_c_path(newpath, new_len, cnew, sizeof(cnew));
    if (rc < 0) return rc;
    if (rename(cold, cnew) != 0) return -errno;
    return 0;
}

int32_t bp_roam_net_mkdir_mode(const uint8_t *path, uint64_t path_len, uint32_t mode) {
    char cpath[4096];
    int32_t rc = copy_c_path(path, path_len, cpath, sizeof(cpath));
    if (rc < 0) return rc;
    if (mkdir(cpath, (mode_t)mode) != 0) return -errno;
    return 0;
}

int32_t bp_roam_net_rmdir(const uint8_t *path, uint64_t path_len) {
    char cpath[4096];
    int32_t rc = copy_c_path(path, path_len, cpath, sizeof(cpath));
    if (rc < 0) return rc;
    if (rmdir(cpath) != 0) return -errno;
    return 0;
}

int32_t bp_roam_net_append_file(
    const uint8_t *path,
    uint64_t path_len,
    const uint8_t *data,
    uint64_t data_len
) {
    char cpath[4096];
    int32_t rc = copy_c_path(path, path_len, cpath, sizeof(cpath));
    if (rc < 0) return rc;
    int fd = open(cpath, O_WRONLY | O_APPEND | O_CLOEXEC);
    if (fd < 0) return -errno;
    uint64_t off = 0u;
    while (off < data_len) {
        ssize_t n = write(fd, data + off, (size_t)(data_len - off));
        if (n < 0) {
            if (errno == EINTR) continue;
            int err = errno;
            (void)close(fd);
            return -err;
        }
        off += (uint64_t)n;
    }
    if (close(fd) != 0) return -errno;
    return 0;
}

int32_t bp_roam_net_errno_is_out_of_fds(int32_t rc) {
    int e = rc < 0 ? -rc : rc;
    return (e == EMFILE || e == ENFILE) ? 1 : 0;
}

int32_t bp_roam_net_errno_kind(int32_t rc) {
    /* 0=ok, 1=ENOENT, 2=ENOTDIR, 3=EEXIST, 4=ENOTEMPTY, 5=EACCES/EPERM, 6=EMFILE/ENFILE, 7=other */
    int e = rc < 0 ? -rc : rc;
    if (e == 0) return 0;
    if (e == ENOENT) return 1;
    if (e == ENOTDIR) return 2;
    if (e == EEXIST) return 3;
    if (e == ENOTEMPTY) return 4;
    if (e == EACCES || e == EPERM) return 5;
    if (e == EMFILE || e == ENFILE) return 6;
    return 7;
}

int32_t bp_roam_net_lstat_detail(
    const uint8_t *path,
    uint64_t path_len,
    uint32_t *out_kind,
    uint32_t *out_mode,
    uint32_t *out_uid,
    uint64_t *out_dev,
    uint64_t *out_ino,
    uint64_t *out_size,
    int64_t *out_mtime_ns
) {
    char cpath[4096];
    int32_t rc = copy_c_path(path, path_len, cpath, sizeof(cpath));
    if (rc < 0) return rc;
    struct stat st;
    if (lstat(cpath, &st) != 0) return -errno;
    uint32_t kind = 6u;
    if (S_ISREG(st.st_mode)) kind = 1u;
    else if (S_ISDIR(st.st_mode)) kind = 2u;
    else if (S_ISLNK(st.st_mode)) kind = 3u;
    else if (S_ISSOCK(st.st_mode)) kind = 4u;
    else if (S_ISFIFO(st.st_mode)) kind = 5u;
    if (out_kind) *out_kind = kind;
    if (out_mode) *out_mode = (uint32_t)(st.st_mode & 07777u);
    if (out_uid) *out_uid = (uint32_t)st.st_uid;
    if (out_dev) *out_dev = (uint64_t)st.st_dev;
    if (out_ino) *out_ino = (uint64_t)st.st_ino;
    if (out_size) *out_size = st.st_size >= 0 ? (uint64_t)st.st_size : 0u;
    if (out_mtime_ns) {
        *out_mtime_ns = (int64_t)st.st_mtim.tv_sec * 1000000000LL + (int64_t)st.st_mtim.tv_nsec;
    }
    return 0;
}

int32_t bp_roam_net_utimes_sec(const uint8_t *path, uint64_t path_len, int64_t sec) {
    char cpath[4096];
    int32_t rc = copy_c_path(path, path_len, cpath, sizeof(cpath));
    if (rc < 0) return rc;
    struct timespec ts[2];
    ts[0].tv_sec = (time_t)sec;
    ts[0].tv_nsec = 0;
    ts[1].tv_sec = (time_t)sec;
    ts[1].tv_nsec = 0;
    if (utimensat(AT_FDCWD, cpath, ts, 0) != 0) return -errno;
    return 0;
}

int32_t bp_roam_net_unix_listen_temp(
    const uint8_t *path,
    uint64_t path_len,
    uint32_t mode,
    int32_t *out_fd,
    uint64_t *out_dev,
    uint64_t *out_ino
) {
    if (out_fd) *out_fd = -1;
    if (out_dev) *out_dev = 0u;
    if (out_ino) *out_ino = 0u;
    if (!out_fd) return -EINVAL;

    struct sockaddr_un addr;
    int32_t rc = fill_sockaddr_un(path, path_len, &addr);
    if (rc < 0) return rc;

    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (fd < 0) return -errno;

    socklen_t addr_len = (socklen_t)(offsetof(struct sockaddr_un, sun_path) + strlen(addr.sun_path) + 1u);
    if (bind(fd, (const struct sockaddr *)&addr, addr_len) != 0) {
        int err = errno;
        close(fd);
        return -err;
    }
    if (chmod(addr.sun_path, (mode_t)(mode & 0777u)) != 0) {
        int err = errno;
        close(fd);
        (void)unlink(addr.sun_path);
        return -err;
    }
    if (listen(fd, 32) != 0) {
        int err = errno;
        close(fd);
        (void)unlink(addr.sun_path);
        return -err;
    }
    struct stat st;
    if (lstat(addr.sun_path, &st) == 0) {
        if (out_dev) *out_dev = (uint64_t)st.st_dev;
        if (out_ino) *out_ino = (uint64_t)st.st_ino;
    }
    *out_fd = fd;
    return 0;
}

int32_t bp_roam_net_unix_connect_probe(const uint8_t *path, uint64_t path_len) {
    struct sockaddr_un addr;
    int32_t rc = fill_sockaddr_un(path, path_len, &addr);
    if (rc < 0) return rc;
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (fd < 0) return -errno;
    socklen_t addr_len = (socklen_t)(offsetof(struct sockaddr_un, sun_path) + strlen(addr.sun_path) + 1u);
    int crc = connect(fd, (const struct sockaddr *)&addr, addr_len);
    int cerr = errno;
    close(fd);
    if (crc == 0) return 0;
    return -cerr;
}

int32_t bp_roam_net_flock_try(const uint8_t *path, uint64_t path_len, int32_t *out_fd) {
    if (out_fd) *out_fd = -1;
    if (!out_fd) return -EINVAL;
    char cpath[4096];
    int32_t rc = copy_c_path(path, path_len, cpath, sizeof(cpath));
    if (rc < 0) return rc;
    int fd = open(cpath, O_CREAT | O_RDWR | O_CLOEXEC, 0600);
    if (fd < 0) return -errno;
    if (flock(fd, LOCK_EX | LOCK_NB) != 0) {
        int err = errno;
        close(fd);
        return -err;
    }
    *out_fd = fd;
    return 0;
}

int32_t bp_roam_net_kill_pid(int32_t pid, int32_t sig) {
    if (pid <= 1) return -EINVAL;
    if (kill((pid_t)pid, sig) != 0) return -errno;
    return 0;
}

int32_t bp_roam_net_pid_alive(int32_t pid) {
    if (pid <= 1) return 0;
    int status = 0;
    (void)waitpid((pid_t)pid, &status, WNOHANG);
    if (kill((pid_t)pid, 0) != 0) {
        return (errno == EPERM) ? 1 : 0;
    }
    char proc_path[64];
    snprintf(proc_path, sizeof(proc_path), "/proc/%d/status", (int)pid);
    FILE *fp = fopen(proc_path, "r");
    if (fp) {
        char line[128];
        int is_dead = 0;
        while (fgets(line, sizeof(line), fp) != NULL) {
            if (strncmp(line, "State:", 6) == 0) {
                const char *p = line + 6;
                while (*p == ' ' || *p == '\t') p++;
                if (*p == 'Z' || *p == 'X' || *p == 'x') {
                    is_dead = 1;
                }
                break;
            }
        }
        fclose(fp);
        if (is_dead) return 0;
    }
    return 1;
}

int32_t bp_roam_net_wait_pid_status(int32_t pid, int32_t *out_signal) {
    if (out_signal) *out_signal = 0;
    if (pid <= 1) return -EINVAL;
    int status = 0;
    pid_t w;
    do {
        w = waitpid((pid_t)pid, &status, 0);
    } while (w < 0 && errno == EINTR);
    if (w < 0) return -errno;
    if (WIFSIGNALED(status)) {
        if (out_signal) *out_signal = WTERMSIG(status);
        return 128 + WTERMSIG(status);
    }
    if (WIFEXITED(status)) return WEXITSTATUS(status);
    return -1;
}
