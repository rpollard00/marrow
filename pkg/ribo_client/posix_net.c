#define _GNU_SOURCE
#include <dirent.h>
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

int32_t bp_folder_open(int32_t fd, uint64_t *handle_out) {
    int copy = fcntl(fd, F_DUPFD_CLOEXEC, 0);
    if (copy < 0) {
        return errno;
    }
    DIR *dir = fdopendir(copy);
    if (dir == NULL) {
        int error = errno;
        close(copy);
        return error;
    }
    *handle_out = (uint64_t)(uintptr_t)dir;
    return 0;
}

// Returns the name length, zero at EOF, or a negative errno.
int32_t bp_folder_next(uint64_t handle, uint8_t *name, size_t name_cap, uint8_t *type_out) {
    DIR *dir = (DIR *)(uintptr_t)handle;
    for (;;) {
        errno = 0;
        const struct dirent *entry = readdir(dir);
        if (entry == NULL) {
            return -errno;
        }
        if (strcmp(entry->d_name, ".") == 0 || strcmp(entry->d_name, "..") == 0) {
            continue;
        }
        size_t len = strlen(entry->d_name);
        if (len > name_cap) {
            return -ENAMETOOLONG;
        }
        memcpy(name, entry->d_name, len);
        *type_out = entry->d_type;
        return (int32_t)len;
    }
}

void bp_folder_close(uint64_t handle) {
    closedir((DIR *)(uintptr_t)handle);
}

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

static void close_preserving_errno(int fd) {
    int error = errno;
    close(fd);
    errno = error;
}

static int open_command_dir(char *path, uid_t uid, int *out) {
    // A trailing slash would make the kernel follow a final symlink.
    size_t len = strlen(path);
    while (len > 1 && path[len - 1] == '/') {
        path[--len] = '\0';
    }
    int fd = open(path, O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) {
        return BP_NO_PI;
    }
    struct stat st;
    if (fstat(fd, &st) != 0) {
        close_preserving_errno(fd);
        return BP_NO_PI;
    }
    if (st.st_uid != uid || (st.st_mode & 0077) != 0) {
        close_preserving_errno(fd);
        return BP_NOT_OWNERS;
    }
    *out = fd;
    return BP_OK;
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

    uid_t my_uid = getuid();
    int dir_fd;
    int rc = open_command_dir(dir_path, my_uid, &dir_fd);
    if (rc != BP_OK) {
        return rc;
    }

    const uint8_t *name = (const uint8_t *)"server.sock";
    size_t name_len = sizeof("server.sock") - 1;
    if (sock_len > 0) {
        // The override selects a different socket. Its parent must also be private
        // and held open until connect, even when the path fits in sun_path.
        close_preserving_errno(dir_fd);
        if (sock_ptr == NULL) {
            return BP_UNEXPECTED;
        }
        const uint8_t *slash = memrchr(sock_ptr, '/', sock_len);
        if (slash == NULL) {
            strcpy(dir_path, ".");
            name = sock_ptr;
        } else {
            size_t parent_len = slash == sock_ptr ? 1 : (size_t)(slash - sock_ptr);
            if (copy_c_path(sock_ptr, parent_len, dir_path, sizeof(dir_path)) != 0) {
                return BP_UNEXPECTED;
            }
            name = slash + 1;
        }
        name_len = sock_len - (size_t)(name - sock_ptr);
        rc = open_command_dir(dir_path, my_uid, &dir_fd);
        if (rc != BP_OK) {
            return rc;
        }
    }

    // Resolve the socket relative to the verified inode for every connect.
    // Without procfs, connect returns ENOENT and the exchange reports BP_NO_PI.
    struct sockaddr_un addr = { .sun_family = AF_UNIX };
    int prefix_len = snprintf(addr.sun_path, sizeof(addr.sun_path), "/proc/self/fd/%d/", dir_fd);
    if (prefix_len < 0 || (size_t)prefix_len >= sizeof(addr.sun_path) ||
        name_len >= sizeof(addr.sun_path) - (size_t)prefix_len ||
        copy_c_path(name, name_len, addr.sun_path + prefix_len, sizeof(addr.sun_path) - (size_t)prefix_len) != 0) {
        close_preserving_errno(dir_fd);
        return BP_UNEXPECTED;
    }

    // Only the verified directory's owner can replace this socket entry.
    struct stat st;
    if (fstatat(dir_fd, addr.sun_path + prefix_len, &st, AT_SYMLINK_NOFOLLOW) != 0 || !S_ISSOCK(st.st_mode)) {
        close_preserving_errno(dir_fd);
        return BP_NO_PI;
    }

    int64_t deadline_ms = monotonic_ms() + (int64_t)timeout_ms;

    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) {
        close_preserving_errno(dir_fd);
        return BP_UNEXPECTED;
    }
    apply_socket_timeouts(fd, timeout_ms);

    socklen_t addr_len = (socklen_t)(offsetof(struct sockaddr_un, sun_path) + (size_t)prefix_len + name_len + 1);
    int connected = connect(fd, (const struct sockaddr *)&addr, addr_len);
    int connect_error = errno;
    close_preserving_errno(dir_fd);
    if (connected != 0) {
        close_preserving_errno(fd);
        if (connect_error == ENOENT || connect_error == ECONNREFUSED || connect_error == ENOTSOCK || connect_error == ENOTDIR) {
            return BP_NO_PI;
        }
        if (connect_error == ETIMEDOUT || connect_error == EAGAIN) {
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
