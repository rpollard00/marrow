#ifndef BLOODPIE_DESKTOP_SDBUS_LINUX_H
#define BLOODPIE_DESKTOP_SDBUS_LINUX_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct blood_desktop blood_desktop;

typedef enum blood_color_scheme {
    BLOOD_COLOR_SCHEME_NO_PREFERENCE = 0,
    BLOOD_COLOR_SCHEME_DARK = 1,
    BLOOD_COLOR_SCHEME_LIGHT = 2,
} blood_color_scheme;

typedef enum blood_tray_item_kind {
    BLOOD_TRAY_ITEM_ACTION = 0,
    BLOOD_TRAY_ITEM_TOGGLE = 1,
    BLOOD_TRAY_ITEM_SEPARATOR = 2,
    BLOOD_TRAY_ITEM_HEADER = 3,
} blood_tray_item_kind;

typedef struct blood_tray_item {
    int32_t id;
    int32_t kind;
    int32_t checked;
    int32_t enabled;
    const char *label;
    const char *sublabel;
} blood_tray_item;

typedef enum blood_desktop_event_kind {
    BLOOD_DESKTOP_EVENT_NONE = 0,
    BLOOD_DESKTOP_EVENT_COLOR_SCHEME_CHANGED = 1,
    BLOOD_DESKTOP_EVENT_TRAY_ITEM_CLICKED = 2,
    BLOOD_DESKTOP_EVENT_TRAY_ACTIVATED = 3,
    BLOOD_DESKTOP_EVENT_FILE_CHOOSER_RESULT = 4,
    BLOOD_DESKTOP_EVENT_DEEP_LINK_RECEIVED = 5,
} blood_desktop_event_kind;

typedef struct blood_desktop_event_head {
    int32_t kind;
    int32_t code;
    int32_t item_id;
    int32_t reserved;
    uint64_t request_id;
    uint64_t str_a_len;
    uint64_t str_b_len;
} blood_desktop_event_head;

/* Lifecycle */
blood_desktop *blood_desktop_create(const char *app_id, const char *variant);
void blood_desktop_destroy(blood_desktop *ctx);

/* Unified sd-bus session bus handle for main poll() loop */
int blood_desktop_connect_bus(blood_desktop *ctx);
int blood_desktop_get_fd(const blood_desktop *ctx);
int blood_desktop_get_events(const blood_desktop *ctx);
int64_t blood_desktop_get_timeout_ms(const blood_desktop *ctx);
int blood_desktop_process(blood_desktop *ctx);
const char *blood_desktop_get_bus_unique_name(const blood_desktop *ctx);

/* Event queue (polled by Blood; strings stay valid until next poll_event or destroy) */
int blood_desktop_poll_event(blood_desktop *ctx, blood_desktop_event_head *out);
size_t blood_desktop_event_copy_str_a(const blood_desktop *ctx, uint8_t *dst, size_t cap);
size_t blood_desktop_event_copy_str_b(const blood_desktop *ctx, uint8_t *dst, size_t cap);

/* Native launchers first, or xdg-desktop-portal first in sandboxes and with GTK_USE_PORTAL=1. */
int blood_desktop_open_uri(blood_desktop *ctx, const char *uri, const char *activation_token);
int blood_desktop_open_file(blood_desktop *ctx, const char *path, const char *activation_token);
int blood_desktop_open_directory(blood_desktop *ctx, const char *path, const char *activation_token);

/* xdg-desktop-portal: FileChooser */
int blood_desktop_open_file_chooser(
    blood_desktop *ctx,
    const char *title,
    int32_t multiple,
    const char *accept_label,
    uint64_t request_id
);

/* xdg-desktop-portal: Settings (org.freedesktop.appearance / color-scheme) */
int blood_desktop_query_color_scheme(blood_desktop *ctx);
int blood_desktop_subscribe_color_scheme(blood_desktop *ctx);
int blood_desktop_get_color_scheme(const blood_desktop *ctx);

/* org.freedesktop.Notifications (non-blocking; returns 0 no-op if bus unavailable, 1 if queued) */
int blood_desktop_notify(
    blood_desktop *ctx,
    const char *app_name,
    const char *summary,
    const char *body,
    const char *icon_name,
    uint32_t replaces_id,
    int32_t urgency,
    int32_t expire_ms
);

/* KDE StatusNotifierItem + com.canonical.dbusmenu system tray */
int blood_desktop_tray_register(
    blood_desktop *ctx,
    const char *tray_id,
    const char *title,
    const char *icon_name
);
int blood_desktop_tray_set_title(blood_desktop *ctx, const char *title);
int blood_desktop_tray_set_icon(blood_desktop *ctx, const char *icon_name);
int blood_desktop_tray_set_menu(
    blood_desktop *ctx,
    const blood_tray_item *items,
    size_t count
);

/* Single-instance Unix socket ($XDG_RUNTIME_DIR/bloodpie-<variant>.sock, mode 0600) */
int blood_desktop_socket_listen(blood_desktop *ctx, const char *socket_path);
int blood_desktop_socket_get_fd(const blood_desktop *ctx);
int blood_desktop_socket_send(
    const char *socket_path,
    const char *url,
    const char *activation_token
);

/* Cross-platform desktop POSIX helpers: realpath, lstat, modes, links, flock, /proc/<pid>/exe */
int64_t blood_desktop_realpath(const char *path, uint8_t *out, size_t cap);
int blood_desktop_lstat_info(
    const char *path,
    int32_t *out_kind,
    uint64_t *out_size,
    uint32_t *out_mode
);
int blood_desktop_chmod(const char *path, uint32_t mode);
int blood_desktop_fchmod_dir_nofollow(const char *path, uint32_t mode);
int blood_desktop_symlink(const char *target, const char *link_path);
int blood_desktop_hardlink(const char *old_path, const char *new_path);
int blood_desktop_flock_acquire(const char *lock_path);
void blood_desktop_flock_release(int fd);
int64_t blood_desktop_pid_program(int32_t pid, uint8_t *out, size_t cap);

/* Line-oriented AF_UNIX command channel helpers */
int64_t blood_desktop_unix_exchange(
    const char *sock_path,
    const uint8_t *req,
    size_t req_len,
    uint8_t *resp,
    size_t resp_cap,
    int32_t timeout_ms
);
int blood_desktop_unix_bind_listen(const char *sock_path);
int64_t blood_desktop_unix_accept_read(
    int listen_fd,
    uint8_t *req,
    size_t req_cap,
    int32_t timeout_ms,
    int *out_client_fd
);
int blood_desktop_unix_reply_close(int client_fd, const uint8_t *resp, size_t resp_len);
void blood_desktop_unix_close(int fd);

/* Process-group child runner with deadline, SIGTERM grace, SIGKILL, and 1 MiB stream caps */
typedef struct blood_desktop_child_result {
    int32_t end_kind; /* 0 = exited, 1 = signalled, 2 = timed_out, <0 = -errno spawn error */
    int32_t code;     /* exit code or signal number */
    uint64_t out_len;
    uint64_t err_len;
} blood_desktop_child_result;

int blood_desktop_child_run(
    const char *program,
    const uint8_t *args_blob,
    size_t args_len,
    const char *cwd,
    int32_t keep_stdout,
    int32_t deadline_ms,
    int32_t term_grace_ms,
    uint8_t *out_buf,
    size_t out_cap,
    uint8_t *err_buf,
    size_t err_cap,
    blood_desktop_child_result *res
);

#ifdef __cplusplus
}
#endif

#endif /* BLOODPIE_DESKTOP_SDBUS_LINUX_H */
