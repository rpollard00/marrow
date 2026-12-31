#define _GNU_SOURCE
#include <endian.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/un.h>
#include <sys/wait.h>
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
static const size_t BP_IPC_INITIAL_PAYLOAD_CAP = 4096u;
static const uint64_t BP_IPC_WRITE_TIMEOUT_MS = 2000u;
static const uint64_t BP_IPC_LOCK_TIMEOUT_MS = 250u;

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
    for (;;) {
        int wait_ms = -1;
        if (nonblocking) {
            wait_ms = 0;
        } else if (has_deadline) {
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

static int open_socket_parent(const char *path, const char **name) {
    const char *slash = strrchr(path, '/');
    *name = slash ? slash + 1 : path;
    if (**name == '\0') return -EINVAL;

    char parent[sizeof(((struct sockaddr_un *)0)->sun_path)];
    if (!slash) {
        strcpy(parent, ".");
    } else {
        size_t len = (size_t)(slash - path) + 1u;
        memcpy(parent, path, len);
        parent[len] = '\0';
    }
    int fd = open(parent, O_PATH | O_DIRECTORY | O_CLOEXEC);
    return fd < 0 ? -errno : fd;
}

static bool same_inode(const struct stat *a, const struct stat *b) {
    return a->st_dev == b->st_dev && a->st_ino == b->st_ino;
}

static int lock_socket_path(int parent_fd, const char *name) {
    /* The persistent sidecar is a filesystem name, so sun_path does not limit it. */
    char lock_name[sizeof(((struct sockaddr_un *)0)->sun_path) + sizeof(".lock")];
    (void)snprintf(lock_name, sizeof(lock_name), "%s.lock", name);
    int flags = O_RDWR | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC;
    int fd = openat(parent_fd, lock_name, flags | O_CREAT | O_EXCL, 0600);
    bool created = fd >= 0;
    if (fd < 0 && errno == EEXIST) fd = openat(parent_fd, lock_name, flags);
    if (fd < 0) return -errno;

    struct stat st;
    int err;
    if (fstat(fd, &st) != 0) {
        err = errno;
        goto fail;
    }
    if (!S_ISREG(st.st_mode) || st.st_uid != geteuid() || st.st_nlink != 1 ||
        (st.st_mode & 07777 & ~0600) != 0) {
        err = EACCES;
        goto fail;
    }
    if (created && fchmod(fd, 0600) != 0) {
        err = errno;
        goto fail;
    }
    uint64_t deadline_ms = monotonic_ms_now() + BP_IPC_LOCK_TIMEOUT_MS;
    while (flock(fd, LOCK_EX | LOCK_NB) != 0) {
        err = errno;
        if (err != EWOULDBLOCK && err != EINTR) goto fail;
        uint64_t now = monotonic_ms_now();
        if (now >= deadline_ms) {
            err = ETIMEDOUT;
            goto fail;
        }
        uint64_t remaining = deadline_ms - now;
        (void)poll(NULL, 0, remaining < 5u ? (int)remaining : 5);
    }
    struct stat current;
    if (fstatat(parent_fd, lock_name, &current, AT_SYMLINK_NOFOLLOW) != 0) {
        err = errno;
        goto fail;
    }
    if (!same_inode(&st, &current)) {
        err = EAGAIN;
        goto fail;
    }
    return fd;

fail:
    close(fd);
    return -err;
}

/* Callers hold the sidecar lock across the identity check and unlink. */
static int unlink_socket_node(int parent_fd, const char *name, const struct stat *node) {
    struct stat current;
    if (fstatat(parent_fd, name, &current, AT_SYMLINK_NOFOLLOW) != 0) {
        return errno == ENOENT ? 0 : -errno;
    }
    if (!S_ISSOCK(current.st_mode) || !same_inode(&current, node)) return -EADDRINUSE;
    return unlinkat(parent_fd, name, 0) == 0 ? 0 : -errno;
}

static int clear_stale_socket(int parent_fd, const char *name, const struct sockaddr_un *addr) {
    struct stat st;
    if (fstatat(parent_fd, name, &st, AT_SYMLINK_NOFOLLOW) != 0) {
        return errno == ENOENT ? 0 : -errno;
    }
    if (!S_ISSOCK(st.st_mode)) return -EEXIST;
    int probe = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (probe < 0) return -errno;
    int rc = connect(probe, (const struct sockaddr *)addr, sizeof(*addr));
    int err = errno;
    close(probe);
    if (rc == 0 || err == EINPROGRESS || err == EAGAIN || err == EWOULDBLOCK || err == EACCES) {
        return -EADDRINUSE;
    }
    if (err != ECONNREFUSED && err != ENOENT) return -err;
    if (st.st_uid != geteuid()) return -EACCES;
    return unlink_socket_node(parent_fd, name, &st);
}

static int bind_socket_node(int parent_fd, const char *name, int32_t *out_fd, int32_t *out_node_fd) {
    /* Bind inside a private directory on the same filesystem. The procfs path
     * keeps the temporary address short regardless of the public path's length. */
    char stage_dir[64];
    (void)snprintf(stage_dir, sizeof(stage_dir), "/proc/self/fd/%d/.chord-XXXXXX", parent_fd);
    if (!mkdtemp(stage_dir)) return -errno;

    struct sockaddr_un stage_addr = { .sun_family = AF_UNIX };
    (void)snprintf(stage_addr.sun_path, sizeof(stage_addr.sun_path), "%s/socket", stage_dir);
    int fd = -1;
    int node_fd = -1;
    bool bound = false;
    int rc = 0;
    // Acceptors sharing the listener can consume readiness before our accept4.
    fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (fd < 0 || bind(fd, (const struct sockaddr *)&stage_addr, sizeof(stage_addr)) != 0) {
        rc = -errno;
        goto done;
    }
    bound = true;
    node_fd = open(stage_addr.sun_path, O_PATH | O_NOFOLLOW | O_CLOEXEC);
    if (node_fd < 0) {
        rc = -errno;
        goto done;
    }

    /* The filesystem inode differs from the socket fd's inode. Keeping it
     * pinned prevents inode reuse across unlink/rebind until close. */
    struct stat st;
    if (fstat(node_fd, &st) != 0) {
        rc = -errno;
        goto done;
    }
    if (!S_ISSOCK(st.st_mode) || st.st_uid != geteuid()) {
        rc = -EACCES;
        goto done;
    }
    char pinned_path[64];
    (void)snprintf(pinned_path, sizeof(pinned_path), "/proc/self/fd/%d", node_fd);
    if (chmod(pinned_path, 0600) != 0 || listen(fd, 64) != 0 ||
        renameat2(AT_FDCWD, stage_addr.sun_path, parent_fd, name, RENAME_NOREPLACE) != 0) {
        rc = -errno;
        goto done;
    }
    *out_fd = fd;
    *out_node_fd = node_fd;

done:
    if (rc < 0) {
        if (bound) (void)unlink(stage_addr.sun_path);
        if (node_fd >= 0) close(node_fd);
        if (fd >= 0) close(fd);
    }
    (void)rmdir(stage_dir);
    return rc;
}

int32_t bp_chord_sock_listen_owned(const uint8_t *path, uint64_t path_len,
                                   int32_t *out_fd, int32_t *out_node_fd, int32_t *out_parent_fd) {
    if (out_fd) *out_fd = -1;
    if (out_node_fd) *out_node_fd = -1;
    if (out_parent_fd) *out_parent_fd = -1;
    if (!out_fd || !out_node_fd) return -EINVAL;

    struct sockaddr_un addr;
    int rc = fill_sockaddr_un(path, path_len, &addr);
    if (rc < 0) return rc;

    const char *name;
    int parent_fd = open_socket_parent(addr.sun_path, &name);
    if (parent_fd < 0) return parent_fd;
    int lock_fd = lock_socket_path(parent_fd, name);
    if (lock_fd >= 0) {
        rc = clear_stale_socket(parent_fd, name, &addr);
        if (rc == 0) rc = bind_socket_node(parent_fd, name, out_fd, out_node_fd);
        close(lock_fd);
    } else {
        rc = lock_fd;
    }
    if (rc == 0 && out_parent_fd) {
        *out_parent_fd = parent_fd;
    } else {
        close(parent_fd);
    }
    return rc;
}

int32_t bp_chord_sock_listen(const uint8_t *path, uint64_t path_len, int32_t *out_fd) {
    int32_t node_fd;
    int32_t rc = bp_chord_sock_listen_owned(path, path_len, out_fd, &node_fd, NULL);
    if (rc == 0) close(node_fd);
    return rc;
}

int32_t bp_chord_sock_test_lock_listener(const uint8_t *path, uint64_t path_len) {
    struct sockaddr_un addr;
    int rc = fill_sockaddr_un(path, path_len, &addr);
    if (rc < 0) return rc;
    const char *name;
    int parent_fd = open_socket_parent(addr.sun_path, &name);
    if (parent_fd < 0) return parent_fd;
    int lock_fd = lock_socket_path(parent_fd, name);
    close(parent_fd);
    return lock_fd;
}

bool bp_chord_sock_test_is_nonblocking(int32_t fd) {
    int flags = fcntl(fd, F_GETFL, 0);
    return flags >= 0 && (flags & O_NONBLOCK) != 0;
}

void bp_chord_sock_close_listener(int32_t fd, int32_t node_fd, int32_t parent_fd,
                                  const uint8_t *path, uint64_t path_len) {
    struct sockaddr_un addr;
    struct stat st;
    if (fill_sockaddr_un(path, path_len, &addr) == 0 && fstat(node_fd, &st) == 0) {
        const char *slash = strrchr(addr.sun_path, '/');
        const char *name = slash ? slash + 1 : addr.sun_path;
        int lock_fd = lock_socket_path(parent_fd, name);
        if (lock_fd == -EMFILE || lock_fd == -ENFILE) {
            /* The parent is already pinned, so close only needs one free slot. */
            close(fd);
            fd = -1;
            lock_fd = lock_socket_path(parent_fd, name);
        }
        if (lock_fd >= 0) {
            if (fd >= 0) close(fd);
            fd = -1;
            (void)unlink_socket_node(parent_fd, name, &st);
            close(lock_fd);
        }
    }
    close(parent_fd);
    close(node_fd);
    if (fd >= 0) close(fd);
}

/* The Blood regression runs the descriptor limit in a child so the test
 * runner and other threads keep their normal limit. */
int32_t bp_chord_sock_test_pin_exhaustion(const uint8_t *path, uint64_t path_len) {
    pid_t pid = fork();
    if (pid < 0) return -errno;
    if (pid == 0) {
        /* Leave three descriptor slots for the parent directory, lock, and
         * listening socket. Opening the bound filesystem node must fail. */
        struct rlimit limit = { .rlim_cur = 6, .rlim_max = 7 };
        if (setrlimit(RLIMIT_NOFILE, &limit) != 0) _exit(1);
        for (int inherited = 3; inherited < 6; inherited++) (void)close(inherited);
        int32_t fd, node_fd, parent_fd;
        int32_t rc = bp_chord_sock_listen_owned(path, path_len, &fd, &node_fd, &parent_fd);
        if (rc != -EMFILE || fd != -1 || node_fd != -1 || parent_fd != -1) _exit(2);
        for (int expected = 3; expected < 6; expected++) {
            if (open("/dev/null", O_RDONLY | O_CLOEXEC) != expected) _exit(3);
        }
        for (int inherited = 3; inherited < 7; inherited++) (void)close(inherited);
        limit.rlim_cur = 7;
        if (setrlimit(RLIMIT_NOFILE, &limit) != 0) _exit(4);
        if (bp_chord_sock_listen_owned(path, path_len, &fd, &node_fd, &parent_fd) != 0) _exit(5);
        int fillers[4];
        int count = 0;
        while (count < 4) {
            int filler = open("/dev/null", O_RDONLY | O_CLOEXEC);
            if (filler < 0) break;
            fillers[count++] = filler;
        }
        if (count == 4 || errno != EMFILE) _exit(6);
        bp_chord_sock_close_listener(fd, node_fd, parent_fd, path, path_len);
        for (int i = 0; i < count; i++) close(fillers[i]);
        for (int expected = 3; expected < 7; expected++) {
            if (open("/dev/null", O_RDONLY | O_CLOEXEC) != expected) _exit(7);
        }
        _exit(0);
    }
    int status;
    while (waitpid(pid, &status, 0) < 0) {
        if (errno != EINTR) return -errno;
    }
    return WIFEXITED(status) ? WEXITSTATUS(status) : -EIO;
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

        int client_fd = accept4(listen_fd, NULL, NULL, SOCK_CLOEXEC);
        if (client_fd < 0) {
            if (errno == EINTR) continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK || errno == ECONNABORTED) {
                if (nonblocking) return -ETIMEDOUT;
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
    if (result == -EPROTO || result == -EMSGSIZE || result == -ECONNRESET) {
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

    while (cur.payload_got < (size_t)cur.payload_len) {
        if (cur.payload_got == cur.payload_cap) {
            /* Grow only after receiving the previous chunk. An idle peer
             * with a large header reserves at most the initial chunk. */
            size_t cap = cur.payload_cap == 0u ? BP_IPC_INITIAL_PAYLOAD_CAP : cur.payload_cap * 2u;
            if (cap > (size_t)cur.payload_len) cap = (size_t)cur.payload_len;
            uint8_t *next = (uint8_t *)realloc(cur.payload, cap);
            if (!next) return rx_partial_save(&cur, -ENOMEM);
            cur.payload = next;
            cur.payload_cap = cap;
        }
        int32_t rc = recv_progress_cmsg(
            fd,
            cur.payload,
            cur.payload_cap,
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
    }
    if (cur.payload_len > 0u) {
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
