#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static bool copy_cstr(const uint8_t *src, uint64_t len, char *dst, size_t cap) {
    if (!src || len == 0 || len >= cap) return false;
    for (uint64_t i = 0; i < len; i++) {
        if (src[i] == 0) return false;
    }
    memcpy(dst, src, (size_t)len);
    dst[len] = '\0';
    return true;
}

static int32_t write_all_fd(int fd, const uint8_t *buf, uint64_t len) {
    uint64_t written = 0;
    while (written < len) {
        ssize_t n = write(fd, buf + written, (size_t)(len - written));
        if (n < 0) {
            if (errno == EINTR) continue;
            return -errno;
        }
        if (n == 0) return -EIO;
        written += (uint64_t)n;
    }
    return 0;
}

/* POSIX file custody. Never change the process umask. */
uint32_t bp_ra_geteuid(void) {
    return (uint32_t)geteuid();
}

int32_t bp_ra_lstat_kind(
    const uint8_t *path, uint64_t path_len,
    uint32_t *out_mode,
    uint32_t *out_uid,
    uint64_t *out_size
) {
    if (out_mode) *out_mode = 0;
    if (out_uid) *out_uid = 0;
    if (out_size) *out_size = 0;
    char cpath[4096];
    if (!copy_cstr(path, path_len, cpath, sizeof(cpath))) return -EINVAL;
    struct stat st;
    if (lstat(cpath, &st) != 0) {
        if (errno == ENOENT) return 0;
        return -errno;
    }
    if (out_mode) *out_mode = (uint32_t)(st.st_mode & 07777);
    if (out_uid) *out_uid = (uint32_t)st.st_uid;
    if (out_size) *out_size = (uint64_t)st.st_size;
    if (S_ISREG(st.st_mode)) return 1;
    if (S_ISDIR(st.st_mode)) return 2;
    if (S_ISLNK(st.st_mode)) return 3;
    return 4;
}

int32_t bp_ra_mkdir_mode(const uint8_t *path, uint64_t path_len, uint32_t mode) {
    char cpath[4096];
    if (!copy_cstr(path, path_len, cpath, sizeof(cpath))) return -EINVAL;
    if (mkdir(cpath, (mode_t)(mode & 07777)) != 0) return -errno;
    if (chmod(cpath, (mode_t)(mode & 07777)) != 0) return -errno;
    return 0;
}

int32_t bp_ra_mkdtemp_private(
    const uint8_t *prefix, uint64_t prefix_len,
    uint8_t *out_path, uint64_t out_cap,
    uint64_t *out_len
) {
    if (out_len) *out_len = 0;
    if (!prefix || !out_path || prefix_len == 0 || prefix_len + 7u >= 4096u || prefix_len + 6u > out_cap) {
        return -EINVAL;
    }
    char tmpl[4096];
    if (!copy_cstr(prefix, prefix_len, tmpl, sizeof(tmpl))) return -EINVAL;
    memcpy(tmpl + prefix_len, "XXXXXX", 7u);
    if (!mkdtemp(tmpl)) return -errno;
    if (chmod(tmpl, 0700) != 0) {
        int e = errno;
        (void)rmdir(tmpl);
        return -e;
    }
    size_t total = strlen(tmpl);
    if (total > out_cap) {
        (void)rmdir(tmpl);
        return -ENOSPC;
    }
    memcpy(out_path, tmpl, total);
    if (out_len) *out_len = (uint64_t)total;
    return 0;
}

int32_t bp_ra_write_file_exclusive_fsync(
    const uint8_t *path, uint64_t path_len,
    const uint8_t *data, uint64_t data_len,
    uint32_t mode
) {
    char cpath[4096];
    if (!copy_cstr(path, path_len, cpath, sizeof(cpath))) return -EINVAL;
    int fd = open(cpath, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, (mode_t)(mode & 07777));
    if (fd < 0) return -errno;
    int32_t rc = 0;
    if (fchmod(fd, (mode_t)(mode & 07777)) != 0) {
        rc = -errno;
    } else if (data_len > 0) {
        rc = write_all_fd(fd, data, data_len);
    }
    if (rc == 0 && fsync(fd) != 0) {
        rc = -errno;
    }
    if (close(fd) != 0 && rc == 0) {
        rc = -errno;
    }
    if (rc != 0) {
        (void)unlink(cpath);
    }
    return rc;
}

/* Exact POSIX_KEY_FILES read sequence from upstream file-vault.ts:
 *   -open(dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
 *   -fstat(dir): uid == geteuid() && (mode & 07777) == 0700
 *   -open(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
 *   -lstat(dir): dev, ino, uid, mode still match opened dir
 *   -fstat(file): S_ISREG, uid == dir.uid, (mode & 07777) in {0400, 0600}, size == expected_len
 *   -read up to expected_len + 1 bytes to detect growth
 * Returns:
 *   >= 0: exact bytes read
 *   -ENOENT (-2): key-missing
 *   -EACCES (-13): access-denied
 *   other negative errno: vault-failed
 */
int32_t bp_ra_read_key_file_posix(
    const uint8_t *dir_path, uint64_t dir_len,
    const uint8_t *file_path, uint64_t file_len,
    uint8_t *out_buf, uint64_t out_cap,
    uint64_t expected_len
) {
    if (!out_buf || out_cap < expected_len + 1u) return -EINVAL;
    char cdir[4096];
    char cfile[4096];
    if (!copy_cstr(dir_path, dir_len, cdir, sizeof(cdir))) return -EINVAL;
    if (!copy_cstr(file_path, file_len, cfile, sizeof(cfile))) return -EINVAL;

    int dir_fd = open(cdir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (dir_fd < 0) {
        int e = errno;
        if (e == ENOENT) return -ENOENT;
        if (e == ELOOP || e == ENOTDIR || e == EACCES || e == EPERM || e == ENXIO) return -EACCES;
        return -e;
    }

    struct stat dir_st;
    if (fstat(dir_fd, &dir_st) != 0) {
        int e = errno;
        close(dir_fd);
        return -e;
    }
    uid_t euid = geteuid();
    if (dir_st.st_uid != euid || (dir_st.st_mode & 07777) != 0700) {
        close(dir_fd);
        return -EACCES;
    }

    int file_fd = open(cfile, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
    if (file_fd < 0) {
        int e = errno;
        close(dir_fd);
        if (e == ENOENT) return -ENOENT;
        if (e == ELOOP || e == ENOTDIR || e == EACCES || e == EPERM || e == ENXIO) return -EACCES;
        return -e;
    }

    struct stat cur_dir_st;
    if (lstat(cdir, &cur_dir_st) != 0) {
        int e = errno;
        close(file_fd);
        close(dir_fd);
        if (e == ENOENT) return -ENOENT;
        return -EACCES;
    }
    if (cur_dir_st.st_dev != dir_st.st_dev ||
        cur_dir_st.st_ino != dir_st.st_ino ||
        cur_dir_st.st_uid != dir_st.st_uid ||
        cur_dir_st.st_mode != dir_st.st_mode) {
        close(file_fd);
        close(dir_fd);
        return -EACCES;
    }

    struct stat file_st;
    if (fstat(file_fd, &file_st) != 0) {
        int e = errno;
        close(file_fd);
        close(dir_fd);
        return -e;
    }
    mode_t fmode = file_st.st_mode & 07777;
    if (!S_ISREG(file_st.st_mode) ||
        file_st.st_uid != dir_st.st_uid ||
        (fmode != 0400 && fmode != 0600) ||
        (uint64_t)file_st.st_size != expected_len) {
        close(file_fd);
        close(dir_fd);
        return -EACCES;
    }

    uint64_t total = 0;
    uint64_t want = expected_len + 1u;
    while (total < want) {
        ssize_t n = read(file_fd, out_buf + total, (size_t)(want - total));
        if (n < 0) {
            if (errno == EINTR) continue;
            int e = errno;
            explicit_bzero(out_buf, (size_t)out_cap);
            close(file_fd);
            close(dir_fd);
            return -e;
        }
        if (n == 0) break;
        total += (uint64_t)n;
    }

    close(file_fd);
    close(dir_fd);
    return (int32_t)total;
}

int32_t bp_ra_read_file_bytes(
    const uint8_t *path, uint64_t path_len,
    uint8_t *out_buf, uint64_t out_cap,
    uint64_t *out_len
) {
    if (out_len) *out_len = 0;
    char cpath[4096];
    if (!copy_cstr(path, path_len, cpath, sizeof(cpath))) return -EINVAL;
    int fd = open(cpath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
    if (fd < 0) return -errno;
    uint64_t total = 0;
    while (total < out_cap) {
        ssize_t n = read(fd, out_buf + total, (size_t)(out_cap - total));
        if (n < 0) {
            if (errno == EINTR) continue;
            int e = errno;
            close(fd);
            return -e;
        }
        if (n == 0) break;
        total += (uint64_t)n;
    }
    close(fd);
    if (out_len) *out_len = total;
    return 0;
}

int32_t bp_ra_fsync_dir(const uint8_t *dir_path, uint64_t dir_len) {
    char cdir[4096];
    if (!copy_cstr(dir_path, dir_len, cdir, sizeof(cdir))) return -EINVAL;
    int fd = open(cdir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) return -errno;
    int32_t rc = 0;
    if (fsync(fd) != 0) rc = -errno;
    if (close(fd) != 0 && rc == 0) rc = -errno;
    return rc;
}

int32_t bp_ra_link_file(
    const uint8_t *src, uint64_t src_len,
    const uint8_t *dst, uint64_t dst_len
) {
    char csrc[4096];
    char cdst[4096];
    if (!copy_cstr(src, src_len, csrc, sizeof(csrc))) return -EINVAL;
    if (!copy_cstr(dst, dst_len, cdst, sizeof(cdst))) return -EINVAL;
    if (link(csrc, cdst) != 0) return -errno;
    return 0;
}

int32_t bp_ra_rename_path(
    const uint8_t *src, uint64_t src_len,
    const uint8_t *dst, uint64_t dst_len
) {
    char csrc[4096];
    char cdst[4096];
    if (!copy_cstr(src, src_len, csrc, sizeof(csrc))) return -EINVAL;
    if (!copy_cstr(dst, dst_len, cdst, sizeof(cdst))) return -EINVAL;
    if (rename(csrc, cdst) != 0) return -errno;
    return 0;
}

int32_t bp_ra_unlink(const uint8_t *path, uint64_t path_len) {
    char cpath[4096];
    if (!copy_cstr(path, path_len, cpath, sizeof(cpath))) return -EINVAL;
    if (unlink(cpath) != 0) return -errno;
    return 0;
}

int32_t bp_ra_rmdir(const uint8_t *path, uint64_t path_len) {
    char cpath[4096];
    if (!copy_cstr(path, path_len, cpath, sizeof(cpath))) return -EINVAL;
    if (rmdir(cpath) != 0) return -errno;
    return 0;
}

int32_t bp_ra_chmod(const uint8_t *path, uint64_t path_len, uint32_t mode) {
    char cpath[4096];
    if (!copy_cstr(path, path_len, cpath, sizeof(cpath))) return -EINVAL;
    if (chmod(cpath, (mode_t)(mode & 07777)) != 0) return -errno;
    return 0;
}

int32_t bp_ra_symlink(
    const uint8_t *target, uint64_t target_len,
    const uint8_t *linkpath, uint64_t linkpath_len
) {
    char ctarget[4096];
    char clink[4096];
    if (!copy_cstr(target, target_len, ctarget, sizeof(ctarget))) return -EINVAL;
    if (!copy_cstr(linkpath, linkpath_len, clink, sizeof(clink))) return -EINVAL;
    if (symlink(ctarget, clink) != 0) return -errno;
    return 0;
}

int32_t bp_ra_readdir_names(
    const uint8_t *dir_path, uint64_t dir_len,
    uint8_t *out_buf, uint64_t out_cap,
    uint64_t *out_len
) {
    if (out_len) *out_len = 0;
    char cdir[4096];
    if (!copy_cstr(dir_path, dir_len, cdir, sizeof(cdir))) return -EINVAL;
    DIR *d = opendir(cdir);
    if (!d) return -errno;
    uint64_t pos = 0;
    int32_t rc = 0;
    struct dirent *ent;
    while ((ent = readdir(d)) != NULL) {
        if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0) continue;
        size_t n = strlen(ent->d_name);
        if (pos + n + 1u > out_cap) {
            rc = -ENOSPC;
            break;
        }
        memcpy(out_buf + pos, ent->d_name, n);
        pos += n;
        out_buf[pos++] = '\n';
    }
    closedir(d);
    if (rc == 0 && out_len) *out_len = pos;
    return rc;
}

int32_t bp_ra_copy_file_mode(
    const uint8_t *src, uint64_t src_len,
    const uint8_t *dst, uint64_t dst_len,
    uint32_t mode
) {
    char csrc[4096];
    char cdst[4096];
    if (!copy_cstr(src, src_len, csrc, sizeof(csrc))) return -EINVAL;
    if (!copy_cstr(dst, dst_len, cdst, sizeof(cdst))) return -EINVAL;
    int sfd = open(csrc, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
    if (sfd < 0) return -errno;
    int dfd = open(cdst, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, (mode_t)(mode & 07777));
    if (dfd < 0) {
        int e = errno;
        close(sfd);
        return -e;
    }
    int32_t rc = 0;
    if (fchmod(dfd, (mode_t)(mode & 07777)) != 0) rc = -errno;
    uint8_t buf[4096];
    while (rc == 0) {
        ssize_t n = read(sfd, buf, sizeof(buf));
        if (n < 0) {
            if (errno == EINTR) continue;
            rc = -errno;
            break;
        }
        if (n == 0) break;
        rc = write_all_fd(dfd, buf, (uint64_t)n);
    }
    explicit_bzero(buf, sizeof(buf));
    if (rc == 0 && fsync(dfd) != 0) rc = -errno;
    close(sfd);
    if (close(dfd) != 0 && rc == 0) rc = -errno;
    if (rc != 0) (void)unlink(cdst);
    return rc;
}
