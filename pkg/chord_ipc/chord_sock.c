#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdbool.h>
#include <stdint.h>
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
 * ============================================================================ */

static const uint8_t BP_IPC_MAGIC_0 = 0x43u; /* 'C' */
static const uint8_t BP_IPC_MAGIC_1 = 0x49u; /* 'I' */
static const uint8_t BP_IPC_PROTO_VER = 1u;
static const uint8_t BP_IPC_FLAG_HAS_FD = 1u;
static const size_t BP_IPC_HEADER_SIZE = 12u;
static const uint32_t BP_IPC_MAX_FRAME_BYTES = 16u * 1024u * 1024u;
static const size_t BP_IPC_CMSG_MAX_FDS = 4u;

static uint64_t monotonic_ms_now(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0u;
    return (uint64_t)ts.tv_sec * 1000u + (uint64_t)(ts.tv_nsec / 1000000L);
}

static void write_u32_le(uint8_t *dst, uint32_t v) {
    dst[0] = (uint8_t)(v & 0xFFu);
    dst[1] = (uint8_t)((v >> 8u) & 0xFFu);
    dst[2] = (uint8_t)((v >> 16u) & 0xFFu);
    dst[3] = (uint8_t)((v >> 24u) & 0xFFu);
}

static uint32_t read_u32_le(const uint8_t *src) {
    return (uint32_t)src[0]
         | ((uint32_t)src[1] << 8u)
         | ((uint32_t)src[2] << 16u)
         | ((uint32_t)src[3] << 24u);
}

static int32_t fill_sockaddr_un(const uint8_t *path, uint64_t path_len, struct sockaddr_un *out_addr) {
    if (!path || path_len == 0u || !out_addr) return -EINVAL;
    if (path_len >= sizeof(out_addr->sun_path)) return -ENAMETOOLONG;
    for (uint64_t i = 0u; i < path_len; i++) {
        if (path[i] == 0u) return -EINVAL;
    }
    memset(out_addr, 0, sizeof(*out_addr));
    out_addr->sun_family = AF_UNIX;
    memcpy(out_addr->sun_path, path, (size_t)path_len);
    out_addr->sun_path[path_len] = '\0';
    return 0;
}

static int32_t wait_fd_event(int32_t fd, short events, bool has_deadline, uint64_t deadline_ms) {
    for (;;) {
        int wait_ms = -1;
        if (has_deadline) {
            uint64_t now = monotonic_ms_now();
            if (now >= deadline_ms) return -ETIMEDOUT;
            uint64_t rem = deadline_ms - now;
            wait_ms = (rem > (uint64_t)INT32_MAX) ? INT32_MAX : (int)rem;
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

    bool has_deadline = (timeout_ms >= 0);
    uint64_t deadline_ms = has_deadline ? (monotonic_ms_now() + (uint64_t)timeout_ms) : 0u;

    for (;;) {
        int32_t wrc = wait_fd_event(listen_fd, POLLIN, has_deadline, deadline_ms);
        if (wrc < 0) return wrc;

        int client_fd = accept4(listen_fd, NULL, NULL, SOCK_CLOEXEC);
        if (client_fd < 0) {
            if (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK || errno == ECONNABORTED) {
                continue;
            }
            return -errno;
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

    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return -errno;

    for (;;) {
        if (connect(fd, (const struct sockaddr *)&addr, sizeof(addr)) == 0) {
            break;
        }
        if (errno == EINTR) continue;
        int err = errno;
        close(fd);
        return -err;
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

        ssize_t n = sendmsg(fd, &msg, MSG_NOSIGNAL);
        if (n < 0) {
            if (errno == EINTR) continue;
            return -errno;
        }
        if (n == 0) {
            return -EPIPE;
        }
        sent += (size_t)n;
        /* SCM_RIGHTS is delivered once with the first byte(s) sent. */
        attach_fd = false;
    }

    return 0;
}

static int32_t recv_exact_cmsg(int32_t fd,
                               uint8_t *dst,
                               size_t need,
                               bool allow_fd,
                               bool is_header,
                               bool has_deadline,
                               uint64_t deadline_ms,
                               int32_t *out_fd) {
    size_t got = 0u;
    int32_t received_fd = -1;

    union {
        uint8_t buf[CMSG_SPACE(sizeof(int) * 4u)];
        struct cmsghdr align;
    } ctrl;

    while (got < need) {
        int32_t wrc = wait_fd_event(fd, POLLIN, has_deadline, deadline_ms);
        if (wrc < 0) {
            if (received_fd >= 0) close(received_fd);
            return wrc;
        }

        struct iovec iov;
        iov.iov_base = dst + got;
        iov.iov_len = need - got;

        memset(&ctrl, 0, sizeof(ctrl));
        struct msghdr msg;
        memset(&msg, 0, sizeof(msg));
        msg.msg_iov = &iov;
        msg.msg_iovlen = 1u;
        msg.msg_control = ctrl.buf;
        msg.msg_controllen = sizeof(ctrl.buf);

        ssize_t n = recvmsg(fd, &msg, MSG_CMSG_CLOEXEC);
        if (n < 0) {
            if (errno == EINTR) continue;
            if (received_fd >= 0) close(received_fd);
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
                    if (allow_fd && received_fd < 0 && !cmsg_err && i < BP_IPC_CMSG_MAX_FDS) {
                        received_fd = (int32_t)rfd;
                    } else {
                        if (rfd >= 0) close(rfd);
                        cmsg_err = true;
                    }
                }
            }
        }

        if (cmsg_err) {
            if (received_fd >= 0) close(received_fd);
            return -EPROTO;
        }

        if (n == 0) {
            if (received_fd >= 0) close(received_fd);
            /* Clean EOF before any header bytes vs mid-frame truncation. */
            return (is_header && got == 0u) ? -ENODATA : -ECONNRESET;
        }

        got += (size_t)n;
    }

    if (out_fd) {
        *out_fd = received_fd;
    } else if (received_fd >= 0) {
        close(received_fd);
    }
    return 0;
}

int32_t bp_chord_sock_recv_frame(int32_t fd,
                                 int32_t timeout_ms,
                                 uint32_t *out_msg_type,
                                 uint8_t *buf,
                                 uint64_t buf_cap,
                                 uint64_t *out_len,
                                 int32_t *out_fd) {
    if (out_msg_type) *out_msg_type = 0u;
    if (out_len) *out_len = 0u;
    if (out_fd) *out_fd = -1;
    if (fd < 0 || !out_msg_type || !out_len || !out_fd) return -EINVAL;

    bool has_deadline = (timeout_ms >= 0);
    uint64_t deadline_ms = has_deadline ? (monotonic_ms_now() + (uint64_t)timeout_ms) : 0u;

    uint8_t hdr[12];
    int32_t got_fd = -1;
    int32_t rc = recv_exact_cmsg(
        fd, hdr, BP_IPC_HEADER_SIZE, true, true, has_deadline, deadline_ms, &got_fd);
    if (rc < 0) return rc;

    if (hdr[0] != BP_IPC_MAGIC_0 || hdr[1] != BP_IPC_MAGIC_1 || hdr[2] != BP_IPC_PROTO_VER) {
        if (got_fd >= 0) close(got_fd);
        return -EPROTO;
    }

    uint8_t flags = hdr[3];
    if ((flags & (uint8_t)(~BP_IPC_FLAG_HAS_FD)) != 0u) {
        if (got_fd >= 0) close(got_fd);
        return -EPROTO;
    }

    bool expects_fd = (flags & BP_IPC_FLAG_HAS_FD) != 0u;
    if (expects_fd && got_fd < 0) {
        return -EPROTO;
    }
    if (!expects_fd && got_fd >= 0) {
        close(got_fd);
        return -EPROTO;
    }

    uint32_t msg_type = read_u32_le(hdr + 4u);
    uint32_t payload_len = read_u32_le(hdr + 8u);
    if (payload_len > BP_IPC_MAX_FRAME_BYTES) {
        if (got_fd >= 0) close(got_fd);
        return -EMSGSIZE;
    }
    if ((uint64_t)payload_len > buf_cap) {
        if (got_fd >= 0) close(got_fd);
        return -EMSGSIZE;
    }

    if (payload_len > 0u) {
        if (!buf) {
            if (got_fd >= 0) close(got_fd);
            return -EINVAL;
        }
        rc = recv_exact_cmsg(
            fd, buf, (size_t)payload_len, false, false, has_deadline, deadline_ms, NULL);
        if (rc < 0) {
            if (got_fd >= 0) close(got_fd);
            return rc;
        }
    }

    *out_msg_type = msg_type;
    *out_len = (uint64_t)payload_len;
    *out_fd = got_fd;
    return 0;
}

void bp_chord_sock_close(int32_t fd) {
    if (fd >= 0) {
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
