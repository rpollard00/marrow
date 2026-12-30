#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <openssl/crypto.h>
#include <openssl/evp.h>
#include <openssl/hmac.h>
#include <openssl/rand.h>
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

/* ============================================================================
 * 1. OpenSSL libcrypto AEAD (AES-256-GCM), HKDF-SHA256, CSPRNG, cleanse
 * ============================================================================ */

int32_t bp_ra_aes256_gcm_encrypt(
    const uint8_t *key, uint64_t key_len,
    const uint8_t *nonce, uint64_t nonce_len,
    const uint8_t *aad, uint64_t aad_len,
    const uint8_t *pt, uint64_t pt_len,
    uint8_t *out_ct, uint64_t out_ct_cap,
    uint8_t *out_tag, uint64_t out_tag_cap
) {
    if (!key || key_len != 32u || !nonce || nonce_len != 12u || !out_tag || out_tag_cap < 16u) {
        return -EINVAL;
    }
    if (pt_len > 0 && (!pt || !out_ct || out_ct_cap < pt_len)) {
        return -EINVAL;
    }
    if (aad_len > 0 && !aad) {
        return -EINVAL;
    }
    if (pt_len > (uint64_t)INT32_MAX || aad_len > (uint64_t)INT32_MAX) {
        return -EOVERFLOW;
    }

    EVP_CIPHER_CTX *ctx = EVP_CIPHER_CTX_new();
    if (!ctx) return -ENOMEM;

    int rc = -EIO;
    int len = 0;
    int final_len = 0;
    uint8_t empty = 0;

    if (EVP_EncryptInit_ex(ctx, EVP_aes_256_gcm(), NULL, NULL, NULL) != 1) goto done;
    if (EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_IVLEN, 12, NULL) != 1) goto done;
    if (EVP_EncryptInit_ex(ctx, NULL, NULL, key, nonce) != 1) goto done;

    if (aad_len > 0) {
        if (EVP_EncryptUpdate(ctx, NULL, &len, aad, (int)aad_len) != 1) goto done;
    }
    if (pt_len > 0) {
        if (EVP_EncryptUpdate(ctx, out_ct, &len, pt, (int)pt_len) != 1) goto done;
    } else {
        if (EVP_EncryptUpdate(ctx, &empty, &len, &empty, 0) != 1) goto done;
    }
    uint8_t tail[16];
    if (EVP_EncryptFinal_ex(ctx, tail, &final_len) != 1) goto done;
    if ((uint64_t)len + (uint64_t)final_len != pt_len) goto done;
    if (EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_GET_TAG, 16, out_tag) != 1) goto done;
    OPENSSL_cleanse(tail, sizeof(tail));
    rc = 0;

done:
    if (rc != 0 && out_ct && out_ct_cap > 0) {
        OPENSSL_cleanse(out_ct, (size_t)(pt_len <= out_ct_cap ? pt_len : out_ct_cap));
    }
    EVP_CIPHER_CTX_free(ctx);
    return rc;
}

int32_t bp_ra_aes256_gcm_decrypt(
    const uint8_t *key, uint64_t key_len,
    const uint8_t *nonce, uint64_t nonce_len,
    const uint8_t *aad, uint64_t aad_len,
    const uint8_t *ct, uint64_t ct_len,
    const uint8_t *tag, uint64_t tag_len,
    uint8_t *out_pt, uint64_t out_pt_cap
) {
    if (!key || key_len != 32u || !nonce || nonce_len != 12u || !tag || tag_len != 16u) {
        return -EINVAL;
    }
    if (ct_len > 0 && (!ct || !out_pt || out_pt_cap < ct_len)) {
        return -EINVAL;
    }
    if (aad_len > 0 && !aad) {
        return -EINVAL;
    }
    if (ct_len > (uint64_t)INT32_MAX || aad_len > (uint64_t)INT32_MAX) {
        return -EOVERFLOW;
    }

    EVP_CIPHER_CTX *ctx = EVP_CIPHER_CTX_new();
    if (!ctx) return -ENOMEM;

    int rc = -EACCES;
    int len = 0;
    int final_len = 0;
    uint8_t empty = 0;
    uint8_t tag_copy[16];
    memcpy(tag_copy, tag, 16);

    if (EVP_DecryptInit_ex(ctx, EVP_aes_256_gcm(), NULL, NULL, NULL) != 1) goto done;
    if (EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_IVLEN, 12, NULL) != 1) goto done;
    if (EVP_DecryptInit_ex(ctx, NULL, NULL, key, nonce) != 1) goto done;

    if (aad_len > 0) {
        if (EVP_DecryptUpdate(ctx, NULL, &len, aad, (int)aad_len) != 1) goto done;
    }
    if (ct_len > 0) {
        if (EVP_DecryptUpdate(ctx, out_pt, &len, ct, (int)ct_len) != 1) goto done;
    } else {
        if (EVP_DecryptUpdate(ctx, &empty, &len, &empty, 0) != 1) goto done;
    }
    if (EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_TAG, 16, tag_copy) != 1) goto done;
    uint8_t tail[16];
    if (EVP_DecryptFinal_ex(ctx, tail, &final_len) != 1) {
        OPENSSL_cleanse(tail, sizeof(tail));
        goto done;
    }
    OPENSSL_cleanse(tail, sizeof(tail));
    if ((uint64_t)len + (uint64_t)final_len != ct_len) goto done;
    rc = 0;

done:
    OPENSSL_cleanse(tag_copy, sizeof(tag_copy));
    if (rc != 0 && out_pt && out_pt_cap > 0) {
        OPENSSL_cleanse(out_pt, (size_t)(ct_len <= out_pt_cap ? ct_len : out_pt_cap));
    }
    EVP_CIPHER_CTX_free(ctx);
    return rc;
}

int32_t bp_ra_hkdf_sha256(
    const uint8_t *salt, uint64_t salt_len,
    const uint8_t *ikm, uint64_t ikm_len,
    const uint8_t *info, uint64_t info_len,
    uint8_t *out_okm, uint64_t out_len
) {
    if (!out_okm || out_len == 0 || out_len > 255u * 32u) return -EINVAL;
    if (ikm_len > 0 && !ikm) return -EINVAL;
    if (salt_len > 0 && !salt) return -EINVAL;
    if (salt_len > (uint64_t)INT32_MAX) return -EINVAL;
    if (info_len > 0 && !info) return -EINVAL;

    uint8_t zero_salt[32];
    memset(zero_salt, 0, sizeof(zero_salt));
    const uint8_t *use_salt = (salt_len > 0) ? salt : zero_salt;
    size_t use_salt_len = (salt_len > 0) ? (size_t)salt_len : sizeof(zero_salt);

    uint8_t prk[32];
    unsigned int prk_len = 0;
    if (!HMAC(EVP_sha256(), use_salt, (int)use_salt_len, ikm ? ikm : zero_salt, (size_t)ikm_len, prk, &prk_len) || prk_len != 32u) {
        OPENSSL_cleanse(prk, sizeof(prk));
        return -EIO;
    }

    uint8_t t[32];
    size_t t_len = 0;
    uint64_t pos = 0;
    uint8_t counter = 1;
    int32_t rc = 0;

    while (pos < out_len) {
        size_t msg_len = t_len + (size_t)info_len + 1u;
        uint8_t *msg = malloc(msg_len);
        if (!msg) {
            rc = -ENOMEM;
            break;
        }
        if (t_len > 0) memcpy(msg, t, t_len);
        if (info_len > 0) memcpy(msg + t_len, info, (size_t)info_len);
        msg[t_len + (size_t)info_len] = counter;

        unsigned int out_h = 0;
        bool ok = HMAC(EVP_sha256(), prk, (int)prk_len, msg, msg_len, t, &out_h) != NULL && out_h == 32u;
        OPENSSL_cleanse(msg, msg_len);
        free(msg);
        if (!ok) {
            rc = -EIO;
            break;
        }
        t_len = 32u;
        size_t take = (out_len - pos < 32u) ? (size_t)(out_len - pos) : 32u;
        memcpy(out_okm + pos, t, take);
        pos += take;
        counter++;
    }

    OPENSSL_cleanse(t, sizeof(t));
    OPENSSL_cleanse(prk, sizeof(prk));
    if (rc != 0) OPENSSL_cleanse(out_okm, (size_t)out_len);
    return rc;
}

int32_t bp_ra_cleanse(uint8_t *buf, uint64_t len) {
    if (buf && len > 0) {
        OPENSSL_cleanse(buf, (size_t)len);
    }
    return 0;
}

/* ============================================================================
 * 2. POSIX filesystem custody helpers (O_NOFOLLOW, O_NONBLOCK, fstat, fsync)
 *    Never modifies process umask.
 * ============================================================================ */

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
            OPENSSL_cleanse(out_buf, (size_t)out_cap);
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
    OPENSSL_cleanse(buf, sizeof(buf));
    if (rc == 0 && fsync(dfd) != 0) rc = -errno;
    close(sfd);
    if (close(dfd) != 0 && rc == 0) rc = -errno;
    if (rc != 0) (void)unlink(cdst);
    return rc;
}
