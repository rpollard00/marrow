#define _GNU_SOURCE
#include <endian.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

/* ============================================================================
 * Phase P5 `chord.sock` AF_UNIX IPC shim
 *   - AF_UNIX SOCK_STREAM | SOCK_CLOEXEC, 0600 permissions, stale-socket probe
 *   - Mutual SO_PEERCRED UID verification (rejects mismatched UID immediately)
 *   - Length-prefixed binary framing + SCM_RIGHTS / MSG_CMSG_CLOEXEC fd passing
 *   - True nonblocking recv_frame(timeout_ms == 0) with per-fd partial buffering
 * ============================================================================ */

static const uint8_t BP_IPC_MAGIC_0 = 0x43u; /* 'C' */
static const uint8_t BP_IPC_MAGIC_1 = 0x49u; /* 'I' */
static const uint8_t BP_IPC_PROTO_VER = 1u;
static const uint8_t BP_IPC_FLAG_HAS_FD = 1u;
static const size_t BP_IPC_HEADER_SIZE = 12u;
static const uint32_t BP_IPC_MAX_FRAME_BYTES = 16u * 1024u * 1024u;
static const size_t BP_IPC_CMSG_MAX_FDS = 4u;
static const uint64_t BP_IPC_WRITE_TIMEOUT_MS = 2000u;

typedef struct BpRxPartial {
    int32_t fd;
    bool in_use;
    uint8_t hdr[12];
    size_t hdr_got;
    int32_t pending_fd;
    bool hdr_validated;
    uint32_t msg_type;
    uint32_t payload_len;
    uint8_t *payload;
    size_t payload_cap;
    size_t payload_got;
} BpRxPartial;

static pthread_mutex_t g_rx_mu = PTHREAD_MUTEX_INITIALIZER;
static BpRxPartial *g_rx_slots = NULL;
static size_t g_rx_cap = 0u;

static void rx_partial_reset_locked(BpRxPartial *st) {
    st->hdr_got = 0u;
    if (st->pending_fd >= 0) {
        close(st->pending_fd);
        st->pending_fd = -1;
    }
    st->hdr_validated = false;
    st->msg_type = 0u;
    st->payload_len = 0u;
    st->payload_got = 0u;
}

static void rx_partial_release_fd(int32_t fd) {
    if (fd < 0) return;
    pthread_mutex_lock(&g_rx_mu);
    for (size_t i = 0u; i < g_rx_cap; i++) {
        if (g_rx_slots[i].in_use && g_rx_slots[i].fd == fd) {
            rx_partial_reset_locked(&g_rx_slots[i]);
            free(g_rx_slots[i].payload);
            g_rx_slots[i].payload = NULL;
            g_rx_slots[i].payload_cap = 0u;
            g_rx_slots[i].in_use = false;
            g_rx_slots[i].fd = -1;
            break;
        }
    }
    pthread_mutex_unlock(&g_rx_mu);
}

static BpRxPartial *rx_partial_get_locked(int32_t fd) {
    size_t free_idx = g_rx_cap;
    for (size_t i = 0u; i < g_rx_cap; i++) {
        if (g_rx_slots[i].in_use && g_rx_slots[i].fd == fd) {
            return &g_rx_slots[i];
        }
        if (!g_rx_slots[i].in_use && free_idx == g_rx_cap) {
            free_idx = i;
        }
    }
    if (free_idx == g_rx_cap) {
        size_t next_cap = g_rx_cap == 0u ? 16u : g_rx_cap * 2u;
        BpRxPartial *next = (BpRxPartial *)realloc(g_rx_slots, next_cap * sizeof(BpRxPartial));
        if (!next) return NULL;
        for (size_t i = g_rx_cap; i < next_cap; i++) {
            memset(&next[i], 0, sizeof(next[i]));
            next[i].fd = -1;
            next[i].pending_fd = -1;
        }
        g_rx_slots = next;
        free_idx = g_rx_cap;
        g_rx_cap = next_cap;
    }
    BpRxPartial *st = &g_rx_slots[free_idx];
    memset(st, 0, sizeof(*st));
    st->fd = fd;
    st->in_use = true;
    st->pending_fd = -1;
    return st;
}

static uint64_t monotonic_ms_now(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0u;
    return (uint64_t)ts.tv_sec * 1000u + (uint64_t)(ts.tv_nsec / 1000000L);
}

static void write_u32_le(uint8_t *dst, uint32_t v) {
    uint32_t wire = htole32(v);
    memcpy(dst, &wire, sizeof(wire));
}

static uint32_t read_u32_le(const uint8_t *src) {
    uint32_t wire;
    memcpy(&wire, src, sizeof(wire));
    return le32toh(wire);
}

static int32_t fill_sockaddr_un(const uint8_t *path, uint64_t path_len, struct sockaddr_un *out_addr) {
    if (!path || path_len == 0u || !out_addr) return -EINVAL;
    if (path_len >= sizeof(out_addr->sun_path)) return -ENAMETOOLONG;
    if (memchr(path, '\0', (size_t)path_len)) return -EINVAL;
    memset(out_addr, 0, sizeof(*out_addr));
    out_addr->sun_family = AF_UNIX;
    memcpy(out_addr->sun_path, path, (size_t)path_len);
    out_addr->sun_path[path_len] = '\0';
    return 0;
}

static int32_t wait_fd_event(int32_t fd, short events, bool has_deadline, uint64_t deadline_ms, bool nonblocking) {
    bool polled_once = false;
    for (;;) {
        int wait_ms = -1;
        if (nonblocking) {
            wait_ms = 0;
        } else if (has_deadline) {
            uint64_t now = monotonic_ms_now();
            if (now >= deadline_ms) {
                if (polled_once) return -ETIMEDOUT;
                wait_ms = 0;
            } else {
                uint64_t rem = deadline_ms - now;
                wait_ms = (rem > (uint64_t)INT32_MAX) ? INT32_MAX : (int)rem;
            }
        }

        struct pollfd pfd;
        pfd.fd = fd;
        pfd.events = events;
        pfd.revents = 0;

        int rc = poll(&pfd, 1u, wait_ms);
        if (rc < 0) {
            if (errno == EINTR) continue;
            return -errno;
        }
        polled_once = true;
        if (rc == 0) return -ETIMEDOUT;
        if ((pfd.revents & POLLNVAL) != 0) return -EBADF;
        return 0;
    }
}

/* ============================================================================
 * 1. Listen / Accept / Connect with SO_PEERCRED verification
 * ============================================================================ */

int32_t bp_chord_sock_listen(const uint8_t *path, uint64_t path_len, int32_t *out_fd) {
    if (out_fd) *out_fd = -1;
    if (!out_fd) return -EINVAL;

    struct sockaddr_un addr;
    int32_t rc = fill_sockaddr_un(path, path_len, &addr);
    if (rc < 0) return rc;

    /* Cleanly detect stale sockets without clobbering active listeners or non-socket files. */
    struct stat st;
    if (lstat(addr.sun_path, &st) == 0) {
        if (!S_ISSOCK(st.st_mode)) {
            return -EEXIST;
        }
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

    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return -errno;

    /* Best-effort pre-bind mode restriction; authoritative 0600 chmod follows immediately. */
    (void)fchmod(fd, (mode_t)0600);

    if (bind(fd, (const struct sockaddr *)&addr, sizeof(addr)) != 0) {
        int err = errno;
        close(fd);
        return -err;
    }

    if (chmod(addr.sun_path, (mode_t)0600) != 0) {
        int err = errno;
        unlink(addr.sun_path);
        close(fd);
        return -err;
    }

    if (listen(fd, 64) != 0) {
        int err = errno;
        unlink(addr.sun_path);
        close(fd);
        return -err;
    }

    *out_fd = fd;
    return 0;
}

int32_t bp_chord_sock_accept_expect_uid(int32_t listen_fd,
                                        int32_t timeout_ms,
                                        uint32_t expected_uid,
                                        int32_t *out_fd,
                                        uint32_t *out_peer_uid,
                                        int32_t *out_peer_pid) {
    if (out_fd) *out_fd = -1;
    if (out_peer_uid) *out_peer_uid = 0u;
    if (out_peer_pid) *out_peer_pid = -1;
    if (listen_fd < 0 || !out_fd) return -EINVAL;

    bool nonblocking = (timeout_ms == 0);
    bool has_deadline = (timeout_ms > 0);
    uint64_t deadline_ms = has_deadline ? (monotonic_ms_now() + (uint64_t)timeout_ms) : 0u;

    for (;;) {
        int32_t wrc = wait_fd_event(listen_fd, POLLIN, has_deadline, deadline_ms, nonblocking);
        if (wrc < 0) return wrc;

        int client_fd = accept4(listen_fd, NULL, NULL, SOCK_CLOEXEC | (nonblocking ? SOCK_NONBLOCK : 0));
        if (client_fd < 0) {
            if (errno == EINTR) continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK || errno == ECONNABORTED) {
                if (nonblocking) return -ETIMEDOUT;
                continue;
            }
            return -errno;
        }
        if (nonblocking) {
            int fl = fcntl(client_fd, F_GETFL, 0);
            if (fl >= 0 && (fl & O_NONBLOCK) != 0) {
                (void)fcntl(client_fd, F_SETFL, fl & ~O_NONBLOCK);
            }
        }

        struct ucred cred;
        memset(&cred, 0, sizeof(cred));
        socklen_t cred_len = (socklen_t)sizeof(cred);
        if (getsockopt(client_fd, SOL_SOCKET, SO_PEERCRED, &cred, &cred_len) != 0 ||
            cred_len != (socklen_t)sizeof(cred)) {
            int err = errno ? errno : EPROTO;
            close(client_fd);
            return -err;
        }

        if ((uint32_t)cred.uid != expected_uid) {
            close(client_fd);
            return -EACCES;
        }

        *out_fd = client_fd;
        if (out_peer_uid) *out_peer_uid = (uint32_t)cred.uid;
        if (out_peer_pid) *out_peer_pid = (int32_t)cred.pid;
        return 0;
    }
}

int32_t bp_chord_sock_accept(int32_t listen_fd,
                             int32_t timeout_ms,
                             int32_t *out_fd,
                             uint32_t *out_peer_uid,
                             int32_t *out_peer_pid) {
    return bp_chord_sock_accept_expect_uid(
        listen_fd, timeout_ms, (uint32_t)geteuid(), out_fd, out_peer_uid, out_peer_pid);
}

int32_t bp_chord_sock_connect_expect_uid(const uint8_t *path,
                                         uint64_t path_len,
                                         uint32_t expected_uid,
                                         int32_t *out_fd,
                                         uint32_t *out_server_uid,
                                         int32_t *out_server_pid) {
    if (out_fd) *out_fd = -1;
    if (out_server_uid) *out_server_uid = 0u;
    if (out_server_pid) *out_server_pid = -1;
    if (!out_fd) return -EINVAL;

    struct sockaddr_un addr;
    int32_t rc = fill_sockaddr_un(path, path_len, &addr);
    if (rc < 0) return rc;

    /* During a daemon restart the socket can be unlinked or the backlog
       temporarily full. Retry only before sending anything, for at most 75ms. */
    int fd;
    struct stat before, after;
    for (int delay = 5;; delay *= 2) {
        int err;
        if (lstat(addr.sun_path, &before) != 0) {
            err = errno;
        } else {
            if (!S_ISSOCK(before.st_mode)) return -ENOTSOCK;
            fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
            if (fd < 0) return -errno;
            if (connect(fd, (const struct sockaddr *)&addr, sizeof(addr)) == 0) {
                if (lstat(addr.sun_path, &after) == 0 &&
                    before.st_dev == after.st_dev && before.st_ino == after.st_ino) break;
                err = ECONNREFUSED;
            } else {
                err = errno;
            }
            close(fd);
        }
        if (delay > 40 || (err != EINTR && err != EAGAIN &&
                           err != ECONNREFUSED && err != ENOENT)) return -err;
        (void)poll(NULL, 0, delay);
    }

    struct ucred cred;
    memset(&cred, 0, sizeof(cred));
    socklen_t cred_len = (socklen_t)sizeof(cred);
    if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cred, &cred_len) != 0 ||
        cred_len != (socklen_t)sizeof(cred)) {
        int err = errno ? errno : EPROTO;
        close(fd);
        return -err;
    }

    if ((uint32_t)cred.uid != expected_uid) {
        close(fd);
        return -EACCES;
    }

    *out_fd = fd;
    if (out_server_uid) *out_server_uid = (uint32_t)cred.uid;
    if (out_server_pid) *out_server_pid = (int32_t)cred.pid;
    return 0;
}

int32_t bp_chord_sock_connect(const uint8_t *path,
                              uint64_t path_len,
                              int32_t *out_fd,
                              uint32_t *out_server_uid,
                              int32_t *out_server_pid) {
    return bp_chord_sock_connect_expect_uid(
        path, path_len, (uint32_t)geteuid(), out_fd, out_server_uid, out_server_pid);
}

/* ============================================================================
 * 2. Framed Send / Receive with SCM_RIGHTS + MSG_CMSG_CLOEXEC
 * ============================================================================ */

int32_t bp_chord_sock_send_frame(int32_t fd,
                                 uint32_t msg_type,
                                 const uint8_t *payload,
                                 uint64_t payload_len,
                                 int32_t optional_fd) {
    if (fd < 0) return -EBADF;
    if (payload_len > (uint64_t)BP_IPC_MAX_FRAME_BYTES) return -EMSGSIZE;
    if (payload_len > 0u && !payload) return -EINVAL;

    uint8_t hdr[12];
    hdr[0] = BP_IPC_MAGIC_0;
    hdr[1] = BP_IPC_MAGIC_1;
    hdr[2] = BP_IPC_PROTO_VER;
    hdr[3] = (optional_fd >= 0) ? BP_IPC_FLAG_HAS_FD : 0u;
    write_u32_le(hdr + 4u, msg_type);
    write_u32_le(hdr + 8u, (uint32_t)payload_len);

    size_t total = BP_IPC_HEADER_SIZE + (size_t)payload_len;
    size_t sent = 0u;
    bool attach_fd = (optional_fd >= 0);
    uint64_t deadline_ms = monotonic_ms_now() + BP_IPC_WRITE_TIMEOUT_MS;

    union {
        uint8_t buf[CMSG_SPACE(sizeof(int))];
        struct cmsghdr align;
    } ctrl;

    while (sent < total) {
        struct iovec iov[2];
        size_t iovcnt = 0u;

        if (sent < BP_IPC_HEADER_SIZE) {
            iov[iovcnt].iov_base = hdr + sent;
            iov[iovcnt].iov_len = BP_IPC_HEADER_SIZE - sent;
            iovcnt++;
            if (payload_len > 0u) {
                iov[iovcnt].iov_base = (void *)payload;
                iov[iovcnt].iov_len = (size_t)payload_len;
                iovcnt++;
            }
        } else {
            size_t poff = sent - BP_IPC_HEADER_SIZE;
            iov[iovcnt].iov_base = (void *)(payload + poff);
            iov[iovcnt].iov_len = (size_t)payload_len - poff;
            iovcnt++;
        }

        struct msghdr msg;
        memset(&msg, 0, sizeof(msg));
        msg.msg_iov = iov;
        msg.msg_iovlen = iovcnt;

        if (attach_fd) {
            memset(&ctrl, 0, sizeof(ctrl));
            msg.msg_control = ctrl.buf;
            msg.msg_controllen = sizeof(ctrl.buf);
            struct cmsghdr *cmsg = CMSG_FIRSTHDR(&msg);
            cmsg->cmsg_level = SOL_SOCKET;
            cmsg->cmsg_type = SCM_RIGHTS;
            cmsg->cmsg_len = CMSG_LEN(sizeof(int));
            int pass_fd = (int)optional_fd;
            memcpy(CMSG_DATA(cmsg), &pass_fd, sizeof(int));
            msg.msg_controllen = cmsg->cmsg_len;
        }

        if (monotonic_ms_now() >= deadline_ms) {
            /* A stalled writer must never append a new header to a partial payload. */
            (void)shutdown(fd, SHUT_RDWR);
            return -ETIMEDOUT;
        }
        ssize_t n = sendmsg(fd, &msg, MSG_NOSIGNAL | MSG_DONTWAIT);
        if (n < 0) {
            int err = errno;
            if (err == EINTR) continue;
            if (err == EAGAIN || err == EWOULDBLOCK) {
                int32_t rc = wait_fd_event(fd, POLLOUT, true, deadline_ms, false);
                if (rc == 0) continue;
                (void)shutdown(fd, SHUT_RDWR);
                return rc;
            }
            if (sent != 0u) (void)shutdown(fd, SHUT_RDWR);
            return -err;
        }
        if (n == 0) {
            if (sent != 0u) (void)shutdown(fd, SHUT_RDWR);
            return -EPIPE;
        }
        sent += (size_t)n;
        /* SCM_RIGHTS is delivered once with the first byte(s) sent. */
        attach_fd = false;
    }

    return 0;
}

/* Test helper: write only the frame header (optionally carrying one SCM_RIGHTS
 * descriptor) with no payload bytes, proving header validation precedes body reads. */
int32_t bp_chord_sock_send_header_only(int32_t fd,
                                       uint32_t msg_type,
                                       uint8_t flags,
                                       uint32_t payload_len,
                                       int32_t optional_fd) {
    if (fd < 0) return -EBADF;
    if (payload_len > BP_IPC_MAX_FRAME_BYTES) return -EMSGSIZE;

    uint8_t hdr[12];
    hdr[0] = BP_IPC_MAGIC_0;
    hdr[1] = BP_IPC_MAGIC_1;
    hdr[2] = BP_IPC_PROTO_VER;
    hdr[3] = flags;
    write_u32_le(hdr + 4u, msg_type);
    write_u32_le(hdr + 8u, payload_len);

    size_t sent = 0u;
    bool attach_fd = (optional_fd >= 0);
    uint64_t deadline_ms = monotonic_ms_now() + BP_IPC_WRITE_TIMEOUT_MS;
    union {
        uint8_t buf[CMSG_SPACE(sizeof(int))];
        struct cmsghdr align;
    } ctrl;

    while (sent < BP_IPC_HEADER_SIZE) {
        struct iovec iov;
        iov.iov_base = hdr + sent;
        iov.iov_len = BP_IPC_HEADER_SIZE - sent;

        struct msghdr msg;
        memset(&msg, 0, sizeof(msg));
        msg.msg_iov = &iov;
        msg.msg_iovlen = 1u;

        if (attach_fd) {
            memset(&ctrl, 0, sizeof(ctrl));
            msg.msg_control = ctrl.buf;
            msg.msg_controllen = sizeof(ctrl.buf);
            struct cmsghdr *cmsg = CMSG_FIRSTHDR(&msg);
            cmsg->cmsg_level = SOL_SOCKET;
            cmsg->cmsg_type = SCM_RIGHTS;
            cmsg->cmsg_len = CMSG_LEN(sizeof(int));
            int pass_fd = (int)optional_fd;
            memcpy(CMSG_DATA(cmsg), &pass_fd, sizeof(int));
            msg.msg_controllen = cmsg->cmsg_len;
        }

        if (monotonic_ms_now() >= deadline_ms) {
            (void)shutdown(fd, SHUT_RDWR);
            return -ETIMEDOUT;
        }
        ssize_t n = sendmsg(fd, &msg, MSG_NOSIGNAL | MSG_DONTWAIT);
        if (n < 0) {
            int err = errno;
            if (err == EINTR) continue;
            if (err == EAGAIN || err == EWOULDBLOCK) {
                int32_t rc = wait_fd_event(fd, POLLOUT, true, deadline_ms, false);
                if (rc == 0) continue;
                (void)shutdown(fd, SHUT_RDWR);
                return rc;
            }
            if (sent != 0u) (void)shutdown(fd, SHUT_RDWR);
            return -err;
        }
        if (n == 0) {
            if (sent != 0u) (void)shutdown(fd, SHUT_RDWR);
            return -EPIPE;
        }
        sent += (size_t)n;
        attach_fd = false;
    }
    return 0;
}

static BpRxPartial rx_partial_take(int32_t fd) {
    BpRxPartial cur;
    memset(&cur, 0, sizeof(cur));
    cur.fd = fd;
    cur.pending_fd = -1;

    pthread_mutex_lock(&g_rx_mu);
    for (size_t i = 0u; i < g_rx_cap; i++) {
        if (g_rx_slots[i].in_use && g_rx_slots[i].fd == fd) {
            cur = g_rx_slots[i];
            memset(&g_rx_slots[i], 0, sizeof(g_rx_slots[i]));
            g_rx_slots[i].fd = -1;
            g_rx_slots[i].pending_fd = -1;
            g_rx_slots[i].in_use = false;
            break;
        }
    }
    pthread_mutex_unlock(&g_rx_mu);
    return cur;
}

static int32_t rx_partial_save(BpRxPartial *cur, int32_t result) {
    if (!cur || cur->fd < 0) return result;
    if (cur->hdr_got == 0u && cur->pending_fd < 0 && !cur->hdr_validated && cur->payload_got == 0u) {
        free(cur->payload);
        cur->payload = NULL;
        cur->payload_cap = 0u;
        return result;
    }
    pthread_mutex_lock(&g_rx_mu);
    BpRxPartial *slot = rx_partial_get_locked(cur->fd);
    if (slot) {
        if (slot->pending_fd >= 0) close(slot->pending_fd);
        free(slot->payload);
        *slot = *cur;
        slot->in_use = true;
    } else {
        if (cur->pending_fd >= 0) close(cur->pending_fd);
        free(cur->payload);
        result = -ENOMEM;
    }
    pthread_mutex_unlock(&g_rx_mu);
    memset(cur, 0, sizeof(*cur));
    cur->fd = -1;
    cur->pending_fd = -1;
    return result;
}

static void rx_partial_discard(BpRxPartial *cur) {
    if (!cur) return;
    if (cur->pending_fd >= 0) {
        close(cur->pending_fd);
        cur->pending_fd = -1;
    }
    free(cur->payload);
    cur->payload = NULL;
    cur->payload_cap = 0u;
    cur->hdr_got = 0u;
    cur->hdr_validated = false;
    cur->payload_len = 0u;
    cur->payload_got = 0u;
}

static int32_t rx_frame_failure(BpRxPartial *cur, int32_t result) {
    rx_partial_discard(cur);
    if (result == -EPROTO || result == -EMSGSIZE) {
        /* Discard unread bytes with the stream after losing a frame boundary. */
        (void)shutdown(cur->fd, SHUT_RDWR);
    }
    return result;
}

static int32_t recv_progress_cmsg(int32_t fd,
                                  uint8_t *dst,
                                  size_t need,
                                  size_t *io_got,
                                  bool allow_fd,
                                  bool is_header,
                                  bool nonblocking,
                                  bool has_deadline,
                                  uint64_t deadline_ms,
                                  int32_t *io_fd) {
    union {
        uint8_t buf[CMSG_SPACE(sizeof(int) * 4u)];
        struct cmsghdr align;
    } ctrl;

    while (*io_got < need) {
        int32_t wrc = wait_fd_event(fd, POLLIN, has_deadline, deadline_ms, nonblocking);
        if (wrc < 0) {
            return wrc;
        }

        struct iovec iov;
        iov.iov_base = dst + *io_got;
        iov.iov_len = need - *io_got;

        memset(&ctrl, 0, sizeof(ctrl));
        struct msghdr msg;
        memset(&msg, 0, sizeof(msg));
        msg.msg_iov = &iov;
        msg.msg_iovlen = 1u;
        msg.msg_control = ctrl.buf;
        msg.msg_controllen = sizeof(ctrl.buf);

        ssize_t n = recvmsg(fd, &msg, MSG_CMSG_CLOEXEC | MSG_DONTWAIT);
        if (n < 0) {
            if (errno == EINTR) continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK) {
                if (nonblocking) return -ETIMEDOUT;
                continue;
            }
            return -errno;
        }

        bool cmsg_err = ((msg.msg_flags & MSG_CTRUNC) != 0);
        for (struct cmsghdr *cmsg = CMSG_FIRSTHDR(&msg);
             cmsg != NULL;
             cmsg = CMSG_NXTHDR(&msg, cmsg)) {
            if (cmsg->cmsg_level == SOL_SOCKET && cmsg->cmsg_type == SCM_RIGHTS) {
                size_t hdr_sz = CMSG_LEN(0);
                if (cmsg->cmsg_len < hdr_sz) {
                    cmsg_err = true;
                    continue;
                }
                size_t data_len = (size_t)cmsg->cmsg_len - hdr_sz;
                size_t n_fds = data_len / sizeof(int);
                const uint8_t *data = (const uint8_t *)CMSG_DATA(cmsg);
                for (size_t i = 0u; i < n_fds; i++) {
                    int rfd = -1;
                    memcpy(&rfd, data + i * sizeof(int), sizeof(int));
                    if (allow_fd && io_fd && *io_fd < 0 && !cmsg_err && i < BP_IPC_CMSG_MAX_FDS) {
                        *io_fd = (int32_t)rfd;
                    } else {
                        if (rfd >= 0) close(rfd);
                        cmsg_err = true;
                    }
                }
            }
        }

        if (cmsg_err) {
            return -EPROTO;
        }

        if (n == 0) {
            /* Clean EOF before any header bytes vs mid-frame truncation. */
            return (is_header && *io_got == 0u) ? -ENODATA : -ECONNRESET;
        }

        *io_got += (size_t)n;
    }

    return 0;
}

int32_t bp_chord_sock_recv_frame(int32_t fd,
                                 int32_t timeout_ms,
                                 uint32_t *out_msg_type,
                                 uint8_t *buf,
                                 uint64_t buf_cap,
                                 uint64_t frame_limit,
                                 uint64_t *out_len,
                                 int32_t *out_fd) {
    if (out_msg_type) *out_msg_type = 0u;
    if (out_len) *out_len = 0u;
    if (out_fd) *out_fd = -1;
    if (fd < 0 || !out_msg_type || !out_len || !out_fd || (!buf && buf_cap != 0u)) return -EINVAL;

    bool nonblocking = (timeout_ms == 0);
    bool has_deadline = (timeout_ms > 0);
    uint64_t deadline_ms = has_deadline ? (monotonic_ms_now() + (uint64_t)timeout_ms) : 0u;

    BpRxPartial cur = rx_partial_take(fd);

    if (!cur.hdr_validated) {
        int32_t rc = recv_progress_cmsg(
            fd,
            cur.hdr,
            BP_IPC_HEADER_SIZE,
            &cur.hdr_got,
            true,
            true,
            nonblocking,
            has_deadline,
            deadline_ms,
            &cur.pending_fd);
        if (rc < 0) {
            if (rc == -ETIMEDOUT) return rx_partial_save(&cur, rc);
            return rx_frame_failure(&cur, rc);
        }

        if (cur.hdr[0] != BP_IPC_MAGIC_0 || cur.hdr[1] != BP_IPC_MAGIC_1 || cur.hdr[2] != BP_IPC_PROTO_VER) {
            return rx_frame_failure(&cur, -EPROTO);
        }

        uint8_t flags = cur.hdr[3];
        if ((flags & (uint8_t)(~BP_IPC_FLAG_HAS_FD)) != 0u) {
            return rx_frame_failure(&cur, -EPROTO);
        }

        bool expects_fd = (flags & BP_IPC_FLAG_HAS_FD) != 0u;
        if (expects_fd != (cur.pending_fd >= 0)) {
            return rx_frame_failure(&cur, -EPROTO);
        }

        cur.msg_type = read_u32_le(cur.hdr + 4u);
        /* MSG_HELLO through MSG_PONG in lib.blood are contiguous. Reject
         * unknown types and mismatched FD flags before allocating or waiting
         * for their payload. */
        if (cur.msg_type < 1u || cur.msg_type > 6u) {
            return rx_frame_failure(&cur, -EPROTO);
        }
        if (expects_fd != (cur.msg_type == 3u)) {
            return rx_frame_failure(&cur, -EPROTO);
        }
        cur.payload_len = read_u32_le(cur.hdr + 8u);
        if (cur.payload_len > BP_IPC_MAX_FRAME_BYTES) {
            return rx_frame_failure(&cur, -EMSGSIZE);
        }
        /* Hello, Ping and Pong encode a definite one-element CBOR array
         * followed by an unsigned integer. Each item occupies 1..9 bytes,
         * including non-minimal encodings. Never reserve a Wire-sized buffer
         * or park the connection for an impossible control body. */
        if ((cur.msg_type == 1u || cur.msg_type == 5u || cur.msg_type == 6u) &&
            (cur.payload_len < 2u || cur.payload_len > 18u)) {
            return rx_frame_failure(&cur, -EPROTO);
        }
        /* A Wire frame needs its tag byte. Attach and Ready need an array
         * header and at least one byte per tuple field. */
        if ((cur.msg_type == 2u && cur.payload_len < 1u) ||
            (cur.msg_type == 3u && cur.payload_len < 4u) ||
            (cur.msg_type == 4u && cur.payload_len < 3u)) {
            return rx_frame_failure(&cur, -EPROTO);
        }
        cur.hdr_validated = true;
    }

    if ((uint64_t)cur.payload_len > frame_limit) {
        return rx_frame_failure(&cur, -EMSGSIZE);
    }

    if (cur.payload_len > 0u) {
        if (cur.payload_cap < (size_t)cur.payload_len) {
            uint8_t *next = (uint8_t *)realloc(cur.payload, (size_t)cur.payload_len);
            if (!next) return rx_partial_save(&cur, -ENOMEM);
            cur.payload = next;
            cur.payload_cap = (size_t)cur.payload_len;
        }
        int32_t rc = recv_progress_cmsg(
            fd,
            cur.payload,
            (size_t)cur.payload_len,
            &cur.payload_got,
            false,
            false,
            nonblocking,
            has_deadline,
            deadline_ms,
            NULL);
        if (rc < 0) {
            if (rc == -ETIMEDOUT) return rx_partial_save(&cur, rc);
            return rx_frame_failure(&cur, rc);
        }
        if ((uint64_t)cur.payload_len > buf_cap) {
            *out_len = (uint64_t)cur.payload_len;
            return rx_partial_save(&cur, -ENOBUFS);
        }
        memcpy(buf, cur.payload, (size_t)cur.payload_len);
    }

    *out_msg_type = cur.msg_type;
    *out_len = (uint64_t)cur.payload_len;
    *out_fd = cur.pending_fd;
    cur.pending_fd = -1;
    rx_partial_discard(&cur);
    return 0;
}

void bp_chord_sock_close(int32_t fd) {
    if (fd >= 0) {
        rx_partial_release_fd(fd);
        close(fd);
    }
}

/* ============================================================================
 * 3. Small OS Helpers (unlink, fstat size, socket mode, uid/pid, monotonic_ns)
 * ============================================================================ */

int32_t bp_chord_sock_unlink(const uint8_t *path, uint64_t path_len) {
    struct sockaddr_un addr;
    int32_t rc = fill_sockaddr_un(path, path_len, &addr);
    if (rc < 0) return rc;
    if (unlink(addr.sun_path) != 0 && errno != ENOENT) {
        return -errno;
    }
    return 0;
}

int32_t bp_chord_sock_fd_size(int32_t fd, uint64_t *out_size) {
    if (out_size) *out_size = 0u;
    if (fd < 0 || !out_size) return -EINVAL;
    struct stat st;
    if (fstat(fd, &st) != 0) return -errno;
    if (st.st_size < 0) return -EINVAL;
    *out_size = (uint64_t)st.st_size;
    return 0;
}

int32_t bp_chord_sock_file_mode(const uint8_t *path, uint64_t path_len, uint32_t *out_mode) {
    if (out_mode) *out_mode = 0u;
    if (!out_mode) return -EINVAL;
    struct sockaddr_un addr;
    int32_t rc = fill_sockaddr_un(path, path_len, &addr);
    if (rc < 0) return rc;
    struct stat st;
    if (lstat(addr.sun_path, &st) != 0) return -errno;
    *out_mode = (uint32_t)(st.st_mode & 07777u);
    return 0;
}

uint32_t bp_chord_sock_geteuid(void) {
    return (uint32_t)geteuid();
}

int32_t bp_chord_sock_getpid(void) {
    return (int32_t)getpid();
}

uint64_t bp_chord_sock_monotonic_ns(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0u;
    return (uint64_t)ts.tv_sec * 1000000000u + (uint64_t)ts.tv_nsec;
}
