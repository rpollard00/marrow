#define _GNU_SOURCE
#include <arpa/inet.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <poll.h>
#include <pthread.h>
#include <pwd.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;

static void se_zero_mem(void *ptr, size_t n) {
    if (ptr == NULL || n == 0) {
        return;
    }
    volatile uint8_t *p = (volatile uint8_t *)ptr;
    for (size_t i = 0; i < n; i++) {
        p[i] = 0;
    }
}

static int se_copy_cstr(const uint8_t *src, size_t len, char *dst, size_t cap) {
    if (cap == 0) {
        return -1;
    }
    if (src == NULL || len == 0) {
        dst[0] = '\0';
        return 0;
    }
    if (len + 1 > cap) {
        return -1;
    }
    if (memchr(src, '\0', len) != NULL) {
        return -1;
    }
    memcpy(dst, src, len);
    dst[len] = '\0';
    return 0;
}

static int se_parse_nul_list(const uint8_t *buf, size_t len, char ***out_arr, size_t *out_count) {
    *out_arr = NULL;
    *out_count = 0;
    if (buf == NULL || len == 0) {
        char **empty = calloc(1, sizeof(char *));
        if (empty == NULL) {
            return -1;
        }
        *out_arr = empty;
        return 0;
    }
    size_t count = 0;
    size_t pos = 0;
    while (pos < len) {
        const uint8_t *nul = memchr(buf + pos, '\0', len - pos);
        size_t slen = nul != NULL ? (size_t)(nul - (buf + pos)) : (len - pos);
        count++;
        pos += slen + (nul != NULL ? 1 : 0);
    }
    char **arr = calloc(count + 1, sizeof(char *));
    if (arr == NULL) {
        return -1;
    }
    pos = 0;
    size_t idx = 0;
    while (pos < len && idx < count) {
        const uint8_t *nul = memchr(buf + pos, '\0', len - pos);
        size_t slen = nul != NULL ? (size_t)(nul - (buf + pos)) : (len - pos);
        char *s = malloc(slen + 1);
        if (s == NULL) {
            for (size_t j = 0; j < idx; j++) {
                free(arr[j]);
            }
            free(arr);
            return -1;
        }
        if (slen > 0) {
            memcpy(s, buf + pos, slen);
        }
        s[slen] = '\0';
        arr[idx++] = s;
        pos += slen + (nul != NULL ? 1 : 0);
    }
    arr[idx] = NULL;
    *out_arr = arr;
    *out_count = idx;
    return 0;
}

static void se_free_str_list(char **arr, size_t count) {
    if (arr == NULL) {
        return;
    }
    for (size_t i = 0; i < count; i++) {
        free(arr[i]);
    }
    free(arr);
}

int32_t bp_se_getpid(void) {
    return (int32_t)getpid();
}

int32_t bp_se_rename_in_dir(int32_t fd, const char *from_name, const char *to_name) {
    return renameat(fd, from_name, fd, to_name) == 0 ? 0 : errno;
}

static int64_t se_clock_ms(clockid_t clock) {
    struct timespec ts;
    if (clock_gettime(clock, &ts) != 0) {
        return 0;
    }
    return (int64_t)ts.tv_sec * 1000LL + (int64_t)(ts.tv_nsec / 1000000L);
}

int64_t bp_se_now_ms(void) {
    return se_clock_ms(CLOCK_MONOTONIC);
}

int64_t bp_se_wall_ms(void) {
    return se_clock_ms(CLOCK_REALTIME);
}

void bp_se_sleep_ms(int32_t ms) {
    if (ms <= 0) {
        return;
    }
    struct timespec req = {
        .tv_sec = ms / 1000,
        .tv_nsec = (long)(ms % 1000) * 1000000L,
    };
    while (nanosleep(&req, &req) == -1 && errno == EINTR) {
    }
}

int32_t bp_se_current_user(uint8_t *out, size_t out_cap, uint64_t *out_len) {
    if (out_len != NULL) {
        *out_len = 0;
    }
    struct passwd pw;
    struct passwd *result = NULL;
    char buf[4096];
    int rc = getpwuid_r(getuid(), &pw, buf, sizeof(buf), &result);
    if (rc != 0 || result == NULL || result->pw_name == NULL) {
        return -1;
    }
    size_t n = strlen(result->pw_name);
    if (n > out_cap) {
        return -1;
    }
    memcpy(out, result->pw_name, n);
    if (out_len != NULL) {
        *out_len = (uint64_t)n;
    }
    return 0;
}

int32_t bp_se_free_port(uint16_t *port_out) {
    if (port_out != NULL) {
        *port_out = 0;
    }
    int fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) {
        return -1;
    }
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    addr.sin_port = 0;
    if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        close(fd);
        return -1;
    }
    socklen_t alen = sizeof(addr);
    if (getsockname(fd, (struct sockaddr *)&addr, &alen) != 0) {
        close(fd);
        return -1;
    }
    uint16_t port = ntohs(addr.sin_port);
    close(fd);
    if (port_out != NULL) {
        *port_out = port;
    }
    return 0;
}

int32_t bp_se_path_exists(const uint8_t *path_ptr, size_t path_len) {
    char path[4096];
    if (se_copy_cstr(path_ptr, path_len, path, sizeof(path)) != 0 || path[0] == '\0') {
        return 0;
    }
    struct stat st;
    return lstat(path, &st) == 0 ? 1 : 0;
}

int32_t bp_se_mkdir_mode(const uint8_t *path_ptr, size_t path_len, uint32_t mode) {
    char path[4096];
    if (se_copy_cstr(path_ptr, path_len, path, sizeof(path)) != 0 || path[0] == '\0') {
        return -1;
    }
    if (mkdir(path, (mode_t)mode) != 0) {
        return -1;
    }
    if (chmod(path, (mode_t)mode) != 0) {
        return -1;
    }
    return 0;
}

int32_t bp_se_chmod(const uint8_t *path_ptr, size_t path_len, uint32_t mode) {
    char path[4096];
    if (se_copy_cstr(path_ptr, path_len, path, sizeof(path)) != 0 || path[0] == '\0') {
        return -1;
    }
    return chmod(path, (mode_t)mode) == 0 ? 0 : -1;
}

int32_t bp_se_unlink(const uint8_t *path_ptr, size_t path_len) {
    char path[4096];
    if (se_copy_cstr(path_ptr, path_len, path, sizeof(path)) != 0 || path[0] == '\0') {
        return -1;
    }
    if (unlink(path) == 0) {
        return 0;
    }
    if (errno == ENOENT) {
        return 0;
    }
    return -1;
}

static int se_rm_rf_c(const char *path) {
    struct stat st;
    if (lstat(path, &st) != 0) {
        if (errno == ENOENT) {
            return 0;
        }
        return -1;
    }
    if (!S_ISDIR(st.st_mode)) {
        return unlink(path) == 0 || errno == ENOENT ? 0 : -1;
    }
    DIR *dir = opendir(path);
    if (dir == NULL) {
        return errno == ENOENT ? 0 : -1;
    }
    int rc = 0;
    struct dirent *ent;
    while ((ent = readdir(dir)) != NULL) {
        if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0) {
            continue;
        }
        char child[4096];
        int n = snprintf(child, sizeof(child), "%s/%s", path, ent->d_name);
        if (n < 0 || (size_t)n >= sizeof(child)) {
            rc = -1;
            continue;
        }
        if (se_rm_rf_c(child) != 0) {
            rc = -1;
        }
    }
    closedir(dir);
    if (rmdir(path) != 0 && errno != ENOENT) {
        rc = -1;
    }
    return rc;
}

int32_t bp_se_rm_rf(const uint8_t *path_ptr, size_t path_len) {
    char path[4096];
    if (se_copy_cstr(path_ptr, path_len, path, sizeof(path)) != 0 || path[0] == '\0') {
        return -1;
    }
    return se_rm_rf_c(path);
}

int32_t bp_se_proc_alive(int32_t pid) {
    if (pid <= 0) {
        return 0;
    }
    if (kill((pid_t)pid, 0) != 0) {
        return 0;
    }
    char stat_path[64];
    snprintf(stat_path, sizeof(stat_path), "/proc/%d/stat", pid);
    int fd = open(stat_path, O_RDONLY | O_CLOEXEC);
    if (fd >= 0) {
        char buf[512];
        ssize_t n = read(fd, buf, sizeof(buf) - 1);
        close(fd);
        if (n > 0) {
            buf[n] = '\0';
            char *rp = strrchr(buf, ')');
            if (rp != NULL && rp[1] == ' ' && (rp[2] == 'Z' || rp[2] == 'X')) {
                return 0;
            }
        }
    }
    return 1;
}

int32_t bp_se_proc_comm(int32_t pid, uint8_t *out, size_t out_cap, uint64_t *out_len) {
    if (out_len != NULL) {
        *out_len = 0;
    }
    if (pid <= 0) {
        return -1;
    }
    char comm_path[64];
    snprintf(comm_path, sizeof(comm_path), "/proc/%d/comm", pid);
    int fd = open(comm_path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) {
        return -1;
    }
    char buf[256];
    ssize_t n = read(fd, buf, sizeof(buf));
    close(fd);
    if (n <= 0) {
        return -1;
    }
    size_t len = (size_t)n;
    while (len > 0 && (buf[len - 1] == '\n' || buf[len - 1] == '\r')) {
        len--;
    }
    if (len > out_cap) {
        return -1;
    }
    memcpy(out, buf, len);
    if (out_len != NULL) {
        *out_len = (uint64_t)len;
    }
    return 0;
}

int32_t bp_se_kill(int32_t pid, int32_t sig) {
    if (pid <= 0) {
        return -1;
    }
    return kill((pid_t)pid, sig) == 0 ? 0 : -1;
}

int32_t bp_se_kill_group(int32_t pgid, int32_t sig) {
    if (pgid <= 0) {
        return -1;
    }
    return kill(-(pid_t)pgid, sig) == 0 ? 0 : -1;
}

int32_t bp_se_wait_pid(int32_t pid, int32_t nohang, int32_t *status_out) {
    if (status_out != NULL) {
        *status_out = 0;
    }
    if (pid <= 0) {
        return -1;
    }
    int wstatus = 0;
    int opts = nohang ? WNOHANG : 0;
    pid_t r;
    do {
        r = waitpid((pid_t)pid, &wstatus, opts);
    } while (r == -1 && errno == EINTR);
    if (r == 0) {
        return 0;
    }
    if (r < 0) {
        return -1;
    }
    int32_t code = 1;
    if (WIFEXITED(wstatus)) {
        code = (int32_t)WEXITSTATUS(wstatus);
    } else if (WIFSIGNALED(wstatus)) {
        code = 128 + (int32_t)WTERMSIG(wstatus);
    }
    if (status_out != NULL) {
        *status_out = code;
    }
    return 1;
}

static int se_set_cloexec(int fd) {
    int flags = fcntl(fd, F_GETFD, 0);
    if (flags < 0) {
        return -1;
    }
    return fcntl(fd, F_SETFD, flags | FD_CLOEXEC);
}

int32_t bp_se_spawn(
    const uint8_t *cwd_ptr, size_t cwd_len,
    const uint8_t *argv_ptr, size_t argv_len,
    const uint8_t *env_ptr, size_t env_len,
    int32_t use_env,
    int32_t setsid_flag,
    int32_t *stdin_fd_out,
    int32_t *stdout_fd_out,
    int32_t *stderr_fd_out,
    int32_t *pid_out,
    int32_t *errno_out
) {
    *stdin_fd_out = -1;
    *stdout_fd_out = -1;
    *stderr_fd_out = -1;
    *pid_out = -1;
    *errno_out = 0;

    char cwd[4096];
    if (se_copy_cstr(cwd_ptr, cwd_len, cwd, sizeof(cwd)) != 0) {
        *errno_out = EINVAL;
        return -1;
    }
    char **argv = NULL;
    size_t argc = 0;
    if (se_parse_nul_list(argv_ptr, argv_len, &argv, &argc) != 0 || argc == 0) {
        se_free_str_list(argv, argc);
        *errno_out = EINVAL;
        return -1;
    }
    char **envp = NULL;
    size_t envc = 0;
    if (use_env) {
        if (se_parse_nul_list(env_ptr, env_len, &envp, &envc) != 0) {
            se_free_str_list(argv, argc);
            *errno_out = EINVAL;
            return -1;
        }
    }

    int in_sock[2] = {-1, -1};
    int out_pipe[2] = {-1, -1};
    int err_pipe[2] = {-1, -1};
    int exec_pipe[2] = {-1, -1};

    if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, in_sock) != 0 ||
        pipe2(out_pipe, O_CLOEXEC) != 0 ||
        pipe2(err_pipe, O_CLOEXEC) != 0 ||
        pipe2(exec_pipe, O_CLOEXEC) != 0) {
        int e = errno;
        if (in_sock[0] >= 0) close(in_sock[0]);
        if (in_sock[1] >= 0) close(in_sock[1]);
        if (out_pipe[0] >= 0) close(out_pipe[0]);
        if (out_pipe[1] >= 0) close(out_pipe[1]);
        if (err_pipe[0] >= 0) close(err_pipe[0]);
        if (err_pipe[1] >= 0) close(err_pipe[1]);
        if (exec_pipe[0] >= 0) close(exec_pipe[0]);
        if (exec_pipe[1] >= 0) close(exec_pipe[1]);
        se_free_str_list(argv, argc);
        se_free_str_list(envp, envc);
        *errno_out = e;
        return -1;
    }

    pid_t pid = fork();
    if (pid < 0) {
        int e = errno;
        close(in_sock[0]); close(in_sock[1]);
        close(out_pipe[0]); close(out_pipe[1]);
        close(err_pipe[0]); close(err_pipe[1]);
        close(exec_pipe[0]); close(exec_pipe[1]);
        se_free_str_list(argv, argc);
        se_free_str_list(envp, envc);
        *errno_out = e;
        return -1;
    }

    if (pid == 0) {
        if (setsid_flag) {
            (void)setsid();
        }
        (void)dup2(in_sock[1], STDIN_FILENO);
        (void)dup2(out_pipe[1], STDOUT_FILENO);
        (void)dup2(err_pipe[1], STDERR_FILENO);
        close(in_sock[0]); close(in_sock[1]);
        close(out_pipe[0]); close(out_pipe[1]);
        close(err_pipe[0]); close(err_pipe[1]);
        close(exec_pipe[0]);
        (void)se_set_cloexec(exec_pipe[1]);
        if (cwd[0] != '\0') {
            if (chdir(cwd) != 0) {
                int e = errno;
                (void)write(exec_pipe[1], &e, sizeof(e));
                _exit(127);
            }
        }
        if (use_env) {
            environ = envp;
        }
        execvp(argv[0], argv);
        int e = errno;
        (void)write(exec_pipe[1], &e, sizeof(e));
        _exit(127);
    }

    close(in_sock[1]);
    close(out_pipe[1]);
    close(err_pipe[1]);
    close(exec_pipe[1]);

    se_free_str_list(argv, argc);
    se_free_str_list(envp, envc);

    int child_errno = 0;
    ssize_t rn;
    do {
        rn = read(exec_pipe[0], &child_errno, sizeof(child_errno));
    } while (rn == -1 && errno == EINTR);
    close(exec_pipe[0]);

    if (rn == (ssize_t)sizeof(child_errno) && child_errno != 0) {
        close(in_sock[0]);
        close(out_pipe[0]);
        close(err_pipe[0]);
        int st = 0;
        while (waitpid(pid, &st, 0) == -1 && errno == EINTR) {
        }
        *errno_out = child_errno;
        return -1;
    }

    *stdin_fd_out = in_sock[0];
    *stdout_fd_out = out_pipe[0];
    *stderr_fd_out = err_pipe[0];
    *pid_out = (int32_t)pid;
    return 0;
}

int32_t bp_se_fd_write_nosigpipe(
    int32_t fd,
    const uint8_t *data, size_t len,
    uint64_t *written_out,
    int32_t *errno_out
) {
    if (written_out != NULL) {
        *written_out = 0;
    }
    if (errno_out != NULL) {
        *errno_out = 0;
    }
    if (fd < 0) {
        if (errno_out != NULL) {
            *errno_out = EBADF;
        }
        return -1;
    }
    size_t sent = 0;
    while (sent < len) {
        ssize_t n = send(fd, data + sent, len - sent, MSG_NOSIGNAL);
        if (n > 0) {
            sent += (size_t)n;
        } else if (n < 0 && errno == EINTR) {
            continue;
        } else {
            if (errno_out != NULL) {
                *errno_out = errno;
            }
            if (written_out != NULL) {
                *written_out = (uint64_t)sent;
            }
            return -1;
        }
    }
    if (written_out != NULL) {
        *written_out = (uint64_t)sent;
    }
    return 0;
}

int32_t bp_se_fd_read(
    int32_t fd,
    uint8_t *out, size_t out_cap,
    uint64_t *n_out,
    int32_t timeout_ms
) {
    if (n_out != NULL) {
        *n_out = 0;
    }
    if (fd < 0 || out_cap == 0) {
        return -1;
    }
    if (timeout_ms >= 0) {
        struct pollfd pfd = { .fd = fd, .events = POLLIN, .revents = 0 };
        int pr;
        do {
            pr = poll(&pfd, 1, timeout_ms);
        } while (pr == -1 && errno == EINTR);
        if (pr == 0) {
            return 2;
        }
        if (pr < 0) {
            return -1;
        }
    }
    ssize_t n;
    do {
        n = read(fd, out, out_cap);
    } while (n == -1 && errno == EINTR);
    if (n == 0) {
        return 1;
    }
    if (n < 0) {
        return -1;
    }
    if (n_out != NULL) {
        *n_out = (uint64_t)n;
    }
    return 0;
}

int32_t bp_se_fd_shutdown_wr(int32_t fd) {
    if (fd < 0) {
        return 0;
    }
    return shutdown(fd, SHUT_WR) == 0 ? 0 : -1;
}

int32_t bp_se_fd_close(int32_t fd) {
    if (fd < 0) {
        return 0;
    }
    return close(fd) == 0 ? 0 : -1;
}

static void se_watchdog_main(int rd_fd) {
    (void)setsid();
    signal(SIGINT, SIG_IGN);
    signal(SIGHUP, SIG_IGN);
    signal(SIGTERM, SIG_IGN);

    int32_t pgids[256];
    size_t count = 0;
    char line[64];
    size_t llen = 0;
    char buf[256];

    for (;;) {
        ssize_t n = read(rd_fd, buf, sizeof(buf));
        if (n < 0 && errno == EINTR) {
            continue;
        }
        if (n <= 0) {
            break;
        }
        for (ssize_t i = 0; i < n; i++) {
            char c = buf[i];
            if (c == '\n') {
                line[llen] = '\0';
                if (llen >= 2 && (line[0] == '+' || line[0] == '-')) {
                    int32_t pg = (int32_t)strtol(line + 1, NULL, 10);
                    if (pg > 0) {
                        if (line[0] == '+') {
                            int found = 0;
                            for (size_t j = 0; j < count; j++) {
                                if (pgids[j] == pg) {
                                    found = 1;
                                    break;
                                }
                            }
                            if (!found && count < 256) {
                                pgids[count++] = pg;
                            }
                        } else {
                            for (size_t j = 0; j < count; j++) {
                                if (pgids[j] == pg) {
                                    pgids[j] = pgids[--count];
                                    break;
                                }
                            }
                        }
                    }
                }
                llen = 0;
            } else if (llen + 1 < sizeof(line)) {
                line[llen++] = c;
            }
        }
    }
    close(rd_fd);
    for (size_t j = 0; j < count; j++) {
        (void)kill(-(pid_t)pgids[j], SIGTERM);
    }
    if (count > 0) {
        bp_se_sleep_ms(150);
        for (size_t j = 0; j < count; j++) {
            (void)kill(-(pid_t)pgids[j], SIGKILL);
        }
    }
    _exit(0);
}

int32_t bp_se_watchdog_start(int32_t *pipe_wr_out, int32_t *wd_pid_out) {
    *pipe_wr_out = -1;
    *wd_pid_out = -1;
    int pfd[2];
    if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, pfd) != 0) {
        return -1;
    }
    pid_t pid = fork();
    if (pid < 0) {
        close(pfd[0]);
        close(pfd[1]);
        return -1;
    }
    if (pid == 0) {
        close(pfd[0]);
        // Clear CLOEXEC isn't needed because watchdog doesn't exec.
        se_watchdog_main(pfd[1]);
    }
    close(pfd[1]);
    *pipe_wr_out = pfd[0];
    *wd_pid_out = (int32_t)pid;
    return 0;
}

int32_t bp_se_tcp_probe(
    const uint8_t *host_ptr, size_t host_len,
    uint16_t port,
    int32_t timeout_ms,
    uint8_t *ip_out, size_t ip_cap,
    uint64_t *ip_len_out,
    int32_t *err_code_out
) {
    if (ip_len_out != NULL) {
        *ip_len_out = 0;
    }
    if (err_code_out != NULL) {
        *err_code_out = 4;
    }
    if (timeout_ms <= 0) {
        timeout_ms = 10000;
    }
    char host[512];
    if (se_copy_cstr(host_ptr, host_len, host, sizeof(host)) != 0 || host[0] == '\0') {
        if (err_code_out != NULL) {
            *err_code_out = 1;
        }
        return -1;
    }
    char port_str[16];
    snprintf(port_str, sizeof(port_str), "%u", (unsigned)port);

    struct addrinfo hints;
    memset(&hints, 0, sizeof(hints));
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;

    struct addrinfo *res = NULL;
    int grc = getaddrinfo(host, port_str, &hints, &res);
    if (grc != 0 || res == NULL) {
        if (err_code_out != NULL) {
            *err_code_out = 1;
        }
        return -1;
    }

    char ipbuf[INET6_ADDRSTRLEN] = {0};
    if (res->ai_family == AF_INET) {
        struct sockaddr_in *s4 = (struct sockaddr_in *)res->ai_addr;
        inet_ntop(AF_INET, &s4->sin_addr, ipbuf, sizeof(ipbuf));
    } else if (res->ai_family == AF_INET6) {
        struct sockaddr_in6 *s6 = (struct sockaddr_in6 *)res->ai_addr;
        inet_ntop(AF_INET6, &s6->sin6_addr, ipbuf, sizeof(ipbuf));
    }
    size_t iplen = strlen(ipbuf);
    if (iplen > 0 && iplen <= ip_cap && ip_out != NULL) {
        memcpy(ip_out, ipbuf, iplen);
        if (ip_len_out != NULL) {
            *ip_len_out = (uint64_t)iplen;
        }
    }

    int fd = socket(res->ai_family, res->ai_socktype | SOCK_NONBLOCK | SOCK_CLOEXEC, res->ai_protocol);
    if (fd < 0) {
        freeaddrinfo(res);
        if (err_code_out != NULL) {
            *err_code_out = 4;
        }
        return -1;
    }
    int crc = connect(fd, res->ai_addr, res->ai_addrlen);
    freeaddrinfo(res);
    if (crc == 0) {
        close(fd);
        if (err_code_out != NULL) {
            *err_code_out = 0;
        }
        return 0;
    }
    if (errno != EINPROGRESS) {
        int e = errno;
        close(fd);
        if (err_code_out != NULL) {
            *err_code_out = (e == ECONNREFUSED) ? 2 : (e == ETIMEDOUT ? 3 : 4);
        }
        return -1;
    }
    struct pollfd pfd = { .fd = fd, .events = POLLOUT, .revents = 0 };
    int pr;
    do {
        pr = poll(&pfd, 1, timeout_ms);
    } while (pr == -1 && errno == EINTR);
    if (pr == 0) {
        close(fd);
        if (err_code_out != NULL) {
            *err_code_out = 3;
        }
        return -1;
    }
    if (pr < 0) {
        close(fd);
        if (err_code_out != NULL) {
            *err_code_out = 4;
        }
        return -1;
    }
    int so_err = 0;
    socklen_t slen = sizeof(so_err);
    if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &so_err, &slen) != 0) {
        close(fd);
        if (err_code_out != NULL) {
            *err_code_out = 4;
        }
        return -1;
    }
    close(fd);
    if (so_err == 0) {
        if (err_code_out != NULL) {
            *err_code_out = 0;
        }
        return 0;
    }
    if (err_code_out != NULL) {
        *err_code_out = (so_err == ECONNREFUSED) ? 2 : (so_err == ETIMEDOUT ? 3 : 4);
    }
    return -1;
}

typedef struct se_grant {
    char id[65];
    uint8_t *secret;
    size_t secret_len;
    int32_t uses;
    struct se_grant *next;
} se_grant;

typedef struct {
    int listen_fd;
    char sock_path[4096];
    pthread_t thread;
    pthread_mutex_t mu;
    int stop;
    se_grant *grants;
} se_askpass_ctx;

static void se_free_grant(se_grant *g) {
    if (g == NULL) {
        return;
    }
    se_zero_mem(g->secret, g->secret_len);
    free(g->secret);
    se_zero_mem(g->id, sizeof(g->id));
    free(g);
}

static void *se_askpass_thread(void *arg) {
    se_askpass_ctx *ctx = (se_askpass_ctx *)arg;
    for (;;) {
        struct pollfd pfd = { .fd = ctx->listen_fd, .events = POLLIN, .revents = 0 };
        int pr = poll(&pfd, 1, 50);
        pthread_mutex_lock(&ctx->mu);
        int stopping = ctx->stop;
        pthread_mutex_unlock(&ctx->mu);
        if (stopping) {
            break;
        }
        if (pr <= 0) {
            continue;
        }
        int cfd = accept4(ctx->listen_fd, NULL, NULL, SOCK_CLOEXEC);
        if (cfd < 0) {
            continue;
        }
        char idbuf[128];
        size_t len = 0;
        struct pollfd cpfd = { .fd = cfd, .events = POLLIN, .revents = 0 };
        while (len + 1 < sizeof(idbuf)) {
            if (poll(&cpfd, 1, 1000) <= 0) {
                break;
            }
            ssize_t n = read(cfd, idbuf + len, sizeof(idbuf) - 1 - len);
            if (n <= 0) {
                break;
            }
            len += (size_t)n;
            if (memchr(idbuf, '\n', len) != NULL) {
                break;
            }
        }
        char *nl = memchr(idbuf, '\n', len);
        if (nl != NULL) {
            *nl = '\0';
        } else {
            idbuf[len] = '\0';
        }
        uint8_t *reply = NULL;
        size_t reply_len = 0;
        pthread_mutex_lock(&ctx->mu);
        se_grant **pp = &ctx->grants;
        while (*pp != NULL) {
            if (strcmp((*pp)->id, idbuf) == 0) {
                se_grant *g = *pp;
                if (g->uses > 0) {
                    reply = malloc(g->secret_len);
                    if (reply != NULL && g->secret_len > 0) {
                        memcpy(reply, g->secret, g->secret_len);
                        reply_len = g->secret_len;
                    }
                    g->uses -= 1;
                }
                if (g->uses <= 0) {
                    *pp = g->next;
                    se_free_grant(g);
                }
                break;
            }
            pp = &(*pp)->next;
        }
        pthread_mutex_unlock(&ctx->mu);
        if (reply != NULL && reply_len > 0) {
            size_t sent = 0;
            while (sent < reply_len) {
                ssize_t n = send(cfd, reply + sent, reply_len - sent, MSG_NOSIGNAL);
                if (n <= 0) {
                    break;
                }
                sent += (size_t)n;
            }
            se_zero_mem(reply, reply_len);
        }
        free(reply);
        close(cfd);
    }
    return NULL;
}

int32_t bp_se_askpass_start(const uint8_t *sock_ptr, size_t sock_len, uint64_t *handle_out) {
    if (handle_out != NULL) {
        *handle_out = 0;
    }
    char sock_path[4096];
    if (se_copy_cstr(sock_ptr, sock_len, sock_path, sizeof(sock_path)) != 0 || sock_path[0] == '\0') {
        return -1;
    }
    struct sockaddr_un addr;
    if (sock_len >= sizeof(addr.sun_path)) {
        return -1;
    }
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) {
        return -1;
    }
    (void)unlink(sock_path);
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    memcpy(addr.sun_path, sock_path, sock_len + 1);
    if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        close(fd);
        return -1;
    }
    if (chmod(sock_path, 0600) != 0) {
        close(fd);
        (void)unlink(sock_path);
        return -1;
    }
    if (listen(fd, 16) != 0) {
        close(fd);
        (void)unlink(sock_path);
        return -1;
    }
    se_askpass_ctx *ctx = calloc(1, sizeof(*ctx));
    if (ctx == NULL) {
        close(fd);
        (void)unlink(sock_path);
        return -1;
    }
    ctx->listen_fd = fd;
    memcpy(ctx->sock_path, sock_path, sock_len + 1);
    pthread_mutex_init(&ctx->mu, NULL);
    if (pthread_create(&ctx->thread, NULL, se_askpass_thread, ctx) != 0) {
        pthread_mutex_destroy(&ctx->mu);
        close(fd);
        (void)unlink(sock_path);
        free(ctx);
        return -1;
    }
    if (handle_out != NULL) {
        *handle_out = (uint64_t)(uintptr_t)ctx;
    }
    return 0;
}

int32_t bp_se_askpass_grant(
    uint64_t handle,
    const uint8_t *id_ptr, size_t id_len,
    const uint8_t *secret_ptr, size_t secret_len,
    int32_t uses
) {
    if (handle == 0 || id_len == 0 || id_len > 64 || uses <= 0) {
        return -1;
    }
    se_askpass_ctx *ctx = (se_askpass_ctx *)(uintptr_t)handle;
    se_grant *g = calloc(1, sizeof(*g));
    if (g == NULL) {
        return -1;
    }
    memcpy(g->id, id_ptr, id_len);
    g->id[id_len] = '\0';
    g->secret = malloc(secret_len > 0 ? secret_len : 1);
    if (g->secret == NULL) {
        free(g);
        return -1;
    }
    if (secret_len > 0) {
        memcpy(g->secret, secret_ptr, secret_len);
    }
    g->secret_len = secret_len;
    g->uses = uses;
    pthread_mutex_lock(&ctx->mu);
    g->next = ctx->grants;
    ctx->grants = g;
    pthread_mutex_unlock(&ctx->mu);
    return 0;
}

int32_t bp_se_askpass_revoke(uint64_t handle, const uint8_t *id_ptr, size_t id_len) {
    if (handle == 0 || id_len == 0 || id_len > 64) {
        return -1;
    }
    char id[65];
    memcpy(id, id_ptr, id_len);
    id[id_len] = '\0';
    se_askpass_ctx *ctx = (se_askpass_ctx *)(uintptr_t)handle;
    pthread_mutex_lock(&ctx->mu);
    se_grant **pp = &ctx->grants;
    while (*pp != NULL) {
        if (strcmp((*pp)->id, id) == 0) {
            se_grant *g = *pp;
            *pp = g->next;
            se_free_grant(g);
            break;
        }
        pp = &(*pp)->next;
    }
    pthread_mutex_unlock(&ctx->mu);
    return 0;
}

int32_t bp_se_askpass_stop(uint64_t handle) {
    if (handle == 0) {
        return 0;
    }
    se_askpass_ctx *ctx = (se_askpass_ctx *)(uintptr_t)handle;
    pthread_mutex_lock(&ctx->mu);
    ctx->stop = 1;
    pthread_mutex_unlock(&ctx->mu);
    pthread_join(ctx->thread, NULL);
    pthread_mutex_lock(&ctx->mu);
    se_grant *g = ctx->grants;
    ctx->grants = NULL;
    pthread_mutex_unlock(&ctx->mu);
    while (g != NULL) {
        se_grant *next = g->next;
        se_free_grant(g);
        g = next;
    }
    close(ctx->listen_fd);
    (void)unlink(ctx->sock_path);
    pthread_mutex_destroy(&ctx->mu);
    free(ctx);
    return 0;
}

int32_t bp_se_askpass_query(
    const uint8_t *sock_ptr, size_t sock_len,
    const uint8_t *id_ptr, size_t id_len,
    uint8_t *out, size_t out_cap,
    uint64_t *out_len
) {
    if (out_len != NULL) {
        *out_len = 0;
    }
    char sock_path[4096];
    if (se_copy_cstr(sock_ptr, sock_len, sock_path, sizeof(sock_path)) != 0 || sock_path[0] == '\0') {
        return -1;
    }
    struct sockaddr_un addr;
    if (sock_len >= sizeof(addr.sun_path)) {
        return -1;
    }
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) {
        return -1;
    }
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    memcpy(addr.sun_path, sock_path, sock_len + 1);
    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        close(fd);
        return -1;
    }
    size_t qlen = id_len + 1;
    char *q = malloc(qlen);
    if (q == NULL) {
        close(fd);
        return -1;
    }
    if (id_len > 0) {
        memcpy(q, id_ptr, id_len);
    }
    q[id_len] = '\n';
    (void)send(fd, q, qlen, MSG_NOSIGNAL);
    free(q);
    (void)shutdown(fd, SHUT_WR);

    size_t total = 0;
    while (total < out_cap) {
        struct pollfd pfd = { .fd = fd, .events = POLLIN, .revents = 0 };
        if (poll(&pfd, 1, 2000) <= 0) {
            break;
        }
        ssize_t n = read(fd, out + total, out_cap - total);
        if (n <= 0) {
            break;
        }
        total += (size_t)n;
    }
    close(fd);
    if (total == 0) {
        return 1;
    }
    if (out_len != NULL) {
        *out_len = (uint64_t)total;
    }
    return 0;
}
