#define _GNU_SOURCE

#include "sdbus_linux.h"

#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <systemd/sd-bus.h>
#include <time.h>
#include <unistd.h>

#define BLOOD_PORTAL_DEST "org.freedesktop.portal.Desktop"
#define BLOOD_PORTAL_PATH "/org/freedesktop/portal/desktop"
#define BLOOD_PORTAL_OPEN_URI_IFACE "org.freedesktop.portal.OpenURI"
#define BLOOD_PORTAL_FILE_CHOOSER_IFACE "org.freedesktop.portal.FileChooser"
#define BLOOD_PORTAL_SETTINGS_IFACE "org.freedesktop.portal.Settings"
#define BLOOD_PORTAL_REQUEST_IFACE "org.freedesktop.portal.Request"

#define BLOOD_SNI_PATH "/StatusNotifierItem"
#define BLOOD_SNI_IFACE "org.kde.StatusNotifierItem"
#define BLOOD_SNI_WATCHER_DEST "org.kde.StatusNotifierWatcher"
#define BLOOD_SNI_WATCHER_PATH "/StatusNotifierWatcher"
#define BLOOD_SNI_WATCHER_IFACE "org.kde.StatusNotifierWatcher"

#define BLOOD_DBUSMENU_PATH "/MenuBar"
#define BLOOD_DBUSMENU_IFACE "com.canonical.dbusmenu"

#define BLOOD_APPEARANCE_NS "org.freedesktop.appearance"
#define BLOOD_COLOR_SCHEME_KEY "color-scheme"

#define BLOOD_NOTIF_DEST "org.freedesktop.Notifications"
#define BLOOD_NOTIF_PATH "/org/freedesktop/Notifications"
#define BLOOD_NOTIF_IFACE "org.freedesktop.Notifications"
#define BLOOD_MAX_INFLIGHT_NOTIFS 16

#define BLOOD_MAX_SOCK_CLIENTS 8
#define BLOOD_MAX_SOCK_LINE 16384
#define BLOOD_ICON_SIZE 20

typedef struct owned_tray_item {
    int32_t id;
    int32_t effective_id;
    int32_t kind;
    int32_t checked;
    int32_t enabled;
    char *label;
    char *sublabel;
} owned_tray_item;

typedef struct queued_event {
    int32_t kind;
    int32_t code;
    int32_t item_id;
    uint64_t request_id;
    char *str_a;
    char *str_b;
    struct queued_event *next;
} queued_event;

typedef enum portal_kind {
    PORTAL_CHOOSER, PORTAL_URI, PORTAL_FILE, PORTAL_DIRECTORY
} portal_kind;

typedef struct portal_request {
    portal_kind kind;
    blood_desktop *ctx;
    uint64_t request_id;
    char *request_path;
    char *fallback_target;
    sd_bus_slot *signal_slot;
    sd_bus_slot *call_slot;
    struct portal_request *next;
} portal_request;

typedef struct notify_call {
    blood_desktop *ctx;
    sd_bus_slot *call_slot;
    struct notify_call *next;
} notify_call;

typedef struct sock_client {
    int fd;
    size_t len;
    char buf[BLOOD_MAX_SOCK_LINE];
} sock_client;

struct blood_desktop {
    char *app_id;
    char *variant;

    sd_bus *bus;
    sd_bus_slot *settings_slot;
    sd_bus_slot *watcher_slot;
    sd_bus_slot *sni_slot;
    sd_bus_slot *menu_slot;

    int32_t color_scheme;
    uint64_t request_seq;

    char *tray_id;
    char *tray_title;
    char *tray_icon_name;
    int tray_exported;
    uint32_t menu_revision;
    owned_tray_item *menu_items;
    size_t menu_count;

    int listen_fd;
    char *socket_path;
    sock_client clients[BLOOD_MAX_SOCK_CLIENTS];

    portal_request *requests;
    notify_call *notify_calls;
    size_t notify_count;

    queued_event *ev_head;
    queued_event *ev_tail;

    char *polled_a;
    size_t polled_a_len;
    char *polled_b;
    size_t polled_b_len;
};

static char *xstrdup(const char *s) {
    if (!s) {
        return nullptr;
    }
    return strdup(s);
}

static int replace_str(char **dst, const char *src) {
    if (!src) {
        free(*dst);
        *dst = nullptr;
        return 0;
    }
    char *copy = strdup(src);
    if (!copy) {
        return -ENOMEM;
    }
    free(*dst);
    *dst = copy;
    return 0;
}

static void push_event(
    blood_desktop *ctx,
    int32_t kind,
    int32_t code,
    int32_t item_id,
    uint64_t request_id,
    const char *str_a,
    const char *str_b
) {
    if (!ctx) {
        return;
    }
    queued_event *ev = calloc(1, sizeof(*ev));
    if (!ev) {
        return;
    }
    ev->kind = kind;
    ev->code = code;
    ev->item_id = item_id;
    ev->request_id = request_id;
    ev->str_a = str_a ? xstrdup(str_a) : nullptr;
    ev->str_b = str_b ? xstrdup(str_b) : nullptr;
    if ((str_a && !ev->str_a) || (str_b && !ev->str_b)) {
        free(ev->str_a);
        free(ev->str_b);
        free(ev);
        return;
    }
    if (ctx->ev_tail) {
        ctx->ev_tail->next = ev;
    } else {
        ctx->ev_head = ev;
    }
    ctx->ev_tail = ev;
}

static void free_events(blood_desktop *ctx) {
    queued_event *ev = ctx->ev_head;
    while (ev) {
        queued_event *next = ev->next;
        free(ev->str_a);
        free(ev->str_b);
        free(ev);
        ev = next;
    }
    ctx->ev_head = nullptr;
    ctx->ev_tail = nullptr;
}

static void free_menu_items(owned_tray_item *items, size_t count) {
    if (!items) {
        return;
    }
    for (size_t i = 0; i < count; i++) {
        free(items[i].label);
        free(items[i].sublabel);
    }
    free(items);
}

static void free_request(portal_request *c) {
    if (!c) {
        return;
    }
    if (c->signal_slot) {
        sd_bus_slot_unref(c->signal_slot);
    }
    if (c->call_slot) {
        sd_bus_slot_unref(c->call_slot);
    }
    free(c->fallback_target);
    free(c->request_path);
    free(c);
}

static void unlink_request(blood_desktop *ctx, portal_request *target) {
    portal_request **pp = &ctx->requests;
    while (*pp) {
        if (*pp == target) {
            *pp = target->next;
            free_request(target);
            return;
        }
        pp = &(*pp)->next;
    }
}

static bool bp_should_prefer_open_portal(void) {
    const char *snap = getenv("SNAP");
    const char *gtk = getenv("GTK_USE_PORTAL");
    return access("/.flatpak-info", F_OK) == 0 || (snap && *snap) || (gtk && strcmp(gtk, "1") == 0);
}

// Remove only library directories under the mount, keeping host search order.
static bool strip_appimage_libraries(char *path, const char *root) {
    size_t n = strlen(root);
    char *out = path;
    bool kept = false;
    for (char *part = path; part;) {
        size_t len = strcspn(part, ":;");
        if (len < n || strncmp(part, root, n) != 0 || (len > n && part[n] != '/')) {
            if (kept) *out++ = ':';
            memmove(out, part, len);
            out += len;
            kept = true;
        }
        part = part[len] ? part + len + 1 : nullptr;
    }
    *out = '\0';
    return kept;
}

// In the detached child, compact the inherited environment in place. Avoid
// setenv's allocator and locks after forking the multithreaded WebKit host.
static void sanitize_appimage_env_for_external_launcher(void) {
    const char *roots[] = {getenv("MARROW_APPDIR"), getenv("APPDIR")};
    char **out = environ;
    for (char **p = environ; *p; ++p) {
        char *entry = *p;
        if (strncmp(entry, "MARROW_APPDIR=", 14) == 0 ||
            strncmp(entry, "APPDIR=", 7) == 0 || strncmp(entry, "APPIMAGE=", 9) == 0 ||
            strncmp(entry, "ARGV0=", 6) == 0 || strncmp(entry, "OWD=", 4) == 0) continue;
        bool omit = false;
        for (size_t i = 0; i < 2; ++i) {
            const char *root = roots[i];
            if (!root || !*root) continue;
            if (strncmp(entry, "LD_LIBRARY_PATH=", 16) == 0 &&
                !strip_appimage_libraries(entry + 16, root)) omit = true;
            if (strncmp(entry, "PATH=", 5) != 0) continue;
            char *path = entry + 5;
            size_t n = strlen(root);
            while (strncmp(path, root, n) == 0 && strncmp(path + n, "/usr/bin:", 9) == 0) {
                memmove(path, path + n + 9, strlen(path + n + 9) + 1);
            }
            if (strncmp(path, root, n) == 0 && strcmp(path + n, "/usr/bin") == 0) omit = true;
        }
        if (!omit) *out++ = entry;
    }
    *out = nullptr;
}

static void exec_external_launcher(const char *target, portal_kind kind) {
    sanitize_appimage_env_for_external_launcher();
    char *xdg[] = {"xdg-open", (char *)target, nullptr};
    execvp(xdg[0], xdg);
    char *gio[] = {"gio", "open", (char *)target, nullptr};
    execvp(gio[0], gio);
    // Accept a single executable, never a command template or list.
    if (kind == PORTAL_URI) {
        char *browser = getenv("BROWSER");
        const char *allowed = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_./+-";
        if (browser && *browser && browser[strspn(browser, allowed)] == '\0') {
            char *args[] = {browser, (char *)target, nullptr};
            execvp(browser, args);
        }
    }
}

static int spawn_xdg_open_detached(const char *target, portal_kind kind) {
    pid_t pid = fork();
    if (pid < 0) return -errno;
    if (pid == 0) {
        (void)setsid();
        // Launchers can echo entire sign-in URLs. Redirect before creating the
        // pipe so its descriptors are safe even when Ribo started without stdio.
        int devnull = open("/dev/null", O_RDWR);
        if (devnull < 0 || dup2(devnull, STDIN_FILENO) < 0 ||
            dup2(devnull, STDOUT_FILENO) < 0 || dup2(devnull, STDERR_FILENO) < 0) {
            _exit(errno);
        }
        if (devnull > STDERR_FILENO) close(devnull);

        int pipefd[2];
        if (pipe2(pipefd, O_CLOEXEC) < 0) _exit(errno);
        pid_t grand = fork();
        if (grand < 0) _exit(errno);
        if (grand == 0) {
            close(pipefd[0]);
            exec_external_launcher(target, kind);
            int err = errno;
            while (write(pipefd[1], &err, sizeof(err)) < 0 && errno == EINTR) {}
            _exit(127);
        }
        // EOF at exec, independent of when the launcher or browser exits.
        close(pipefd[1]);
        int err;
        ssize_t n;
        do {
            n = read(pipefd[0], &err, sizeof(err));
        } while (n < 0 && errno == EINTR);
        if (n == 0) _exit(0);
        _exit(n == sizeof(err) ? err : EIO);
    }
    int status;
    while (waitpid(pid, &status, 0) < 0) {
        if (errno != EINTR) return -errno;
    }
    if (!WIFEXITED(status)) return -EIO;
    if (WEXITSTATUS(status) != 0) {
        fprintf(stderr, "[ribo] failed to launch xdg-open/gio%s (errno=%d)\n",
                kind == PORTAL_URI ? "/$BROWSER" : "", WEXITSTATUS(status));
    }
    return -WEXITSTATUS(status);
}

static int hex_digit(char c) {
    if (c >= '0' && c <= '9') {
        return c - '0';
    }
    if (c >= 'a' && c <= 'f') {
        return 10 + (c - 'a');
    }
    if (c >= 'A' && c <= 'F') {
        return 10 + (c - 'A');
    }
    return -1;
}

static char *uri_to_local_path(const char *uri) {
    if (!uri) {
        return nullptr;
    }
    const char *raw = uri;
    if (strncmp(uri, "file://", 7) == 0) {
        raw = uri + 7;
        if (strncmp(raw, "localhost/", 10) == 0) {
            raw += 9;
        }
    }
    size_t n = strlen(raw);
    char *out = malloc(n + 1);
    if (!out) {
        return nullptr;
    }
    size_t j = 0;
    for (size_t i = 0; i < n; i++) {
        if (raw[i] == '%' && i + 2 < n) {
            int hi = hex_digit(raw[i + 1]);
            int lo = hex_digit(raw[i + 2]);
            if (hi >= 0 && lo >= 0) {
                char decoded = (char)((hi << 4) | lo);
                if (decoded != '\0') {
                    out[j++] = decoded;
                    i += 2;
                    continue;
                }
            }
        }
        out[j++] = raw[i];
    }
    out[j] = '\0';
    return out;
}

static int32_t normalize_color_scheme(uint32_t v) {
    if (v == 1) {
        return BLOOD_COLOR_SCHEME_DARK;
    }
    if (v == 2) {
        return BLOOD_COLOR_SCHEME_LIGHT;
    }
    return BLOOD_COLOR_SCHEME_NO_PREFERENCE;
}

/* 20x20 Blood-red Concept C nucleated cell ARGB32 tray icon in network byte order
 * per SNI IconPixmap spec, matching web/roam-ui/brand/home/cell.ts. */
static void build_fallback_icon_argb(uint8_t out[BLOOD_ICON_SIZE * BLOOD_ICON_SIZE * 4]) {
    static const char *const cell[BLOOD_ICON_SIZE] = {
        ".......hffrrr.......",
        ".....hhccbbccrr.....",
        "....hfcbaaaaabcdr...",
        "...hfcaaaaaaaaabdr..",
        "..fhbaaaaaaaaaaadr..",
        ".fcbaaraaaaaaaaaacr.",
        ".rcaaaaaaaabbbbaacr.",
        ".rbaaaaaabbccccbabr.",
        "rcaaaaaabccrrrrcbacr",
        "rbaaaaaabdrffffrdabr",
        "raaaraaacrfwhffrdabr",
        "raaaaaaacrfhhffrdacr",
        "rbaaaaaabcrfffrrcacr",
        ".raaaaaaabcrrrrcbcr.",
        ".rbaaaraabbccccbcdr.",
        "..rdaaaaaaabbbbcdr..",
        "...rdbaaaaaaabcdr...",
        "....rrbaaaaabcdr....",
        ".....rrrccccrrr.....",
        ".......rrrrrr.......",
    };
    for (int y = 0; y < BLOOD_ICON_SIZE; y++) {
        for (int x = 0; x < BLOOD_ICON_SIZE; x++) {
            size_t idx = ((size_t)y * BLOOD_ICON_SIZE + (size_t)x) * 4;
            uint32_t hex = 0;
            bool opaque = true;
            switch (cell[y][x]) {
                case 'a': hex = 0x160408u; break;
                case 'b': hex = 0x22060cu; break;
                case 'c': hex = 0x5e0c1au; break;
                case 'd': hex = 0x8f1125u; break;
                case 'r': hex = 0xdc1f3au; break;
                case 'f': hex = 0xff4057u; break;
                case 'h': hex = 0xff5c77u; break;
                case 'w': hex = 0xffc7d0u; break;
                default: opaque = false; break;
            }
            if (opaque) {
                out[idx + 0] = 255u;
                out[idx + 1] = (uint8_t)((hex >> 16) & 0xffu);
                out[idx + 2] = (uint8_t)((hex >> 8) & 0xffu);
                out[idx + 3] = (uint8_t)(hex & 0xffu);
            } else {
                out[idx + 0] = 0;
                out[idx + 1] = 0;
                out[idx + 2] = 0;
                out[idx + 3] = 0;
            }
        }
    }
}

static int sni_get_category(
    sd_bus *bus,
    const char *path,
    const char *interface,
    const char *property,
    sd_bus_message *reply,
    void *userdata,
    sd_bus_error *error
) {
    (void)bus;
    (void)path;
    (void)interface;
    (void)property;
    (void)userdata;
    (void)error;
    return sd_bus_message_append(reply, "s", "ApplicationStatus");
}

static int sni_get_id(
    sd_bus *bus,
    const char *path,
    const char *interface,
    const char *property,
    sd_bus_message *reply,
    void *userdata,
    sd_bus_error *error
) {
    (void)bus;
    (void)path;
    (void)interface;
    (void)property;
    (void)error;
    blood_desktop *ctx = userdata;
    return sd_bus_message_append(reply, "s", ctx->tray_id ? ctx->tray_id : "bloodpie");
}

static int sni_get_title(
    sd_bus *bus,
    const char *path,
    const char *interface,
    const char *property,
    sd_bus_message *reply,
    void *userdata,
    sd_bus_error *error
) {
    (void)bus;
    (void)path;
    (void)interface;
    (void)property;
    (void)error;
    blood_desktop *ctx = userdata;
    return sd_bus_message_append(reply, "s", ctx->tray_title ? ctx->tray_title : "BloodPie");
}

static int sni_get_status(
    sd_bus *bus,
    const char *path,
    const char *interface,
    const char *property,
    sd_bus_message *reply,
    void *userdata,
    sd_bus_error *error
) {
    (void)bus;
    (void)path;
    (void)interface;
    (void)property;
    (void)userdata;
    (void)error;
    return sd_bus_message_append(reply, "s", "Active");
}

static int sni_get_window_id(
    sd_bus *bus,
    const char *path,
    const char *interface,
    const char *property,
    sd_bus_message *reply,
    void *userdata,
    sd_bus_error *error
) {
    (void)bus;
    (void)path;
    (void)interface;
    (void)property;
    (void)userdata;
    (void)error;
    return sd_bus_message_append(reply, "u", (uint32_t)0);
}

static int sni_get_icon_name(
    sd_bus *bus,
    const char *path,
    const char *interface,
    const char *property,
    sd_bus_message *reply,
    void *userdata,
    sd_bus_error *error
) {
    (void)bus;
    (void)path;
    (void)interface;
    (void)property;
    (void)error;
    blood_desktop *ctx = userdata;
    return sd_bus_message_append(reply, "s", ctx->tray_icon_name ? ctx->tray_icon_name : "ribo");
}

static int sni_get_icon_pixmap(
    sd_bus *bus,
    const char *path,
    const char *interface,
    const char *property,
    sd_bus_message *reply,
    void *userdata,
    sd_bus_error *error
) {
    (void)bus;
    (void)path;
    (void)interface;
    (void)property;
    (void)userdata;
    (void)error;
    uint8_t pixels[BLOOD_ICON_SIZE * BLOOD_ICON_SIZE * 4];
    build_fallback_icon_argb(pixels);

    int r = sd_bus_message_open_container(reply, 'a', "(iiay)");
    if (r < 0) {
        return r;
    }
    r = sd_bus_message_open_container(reply, 'r', "iiay");
    if (r < 0) {
        return r;
    }
    r = sd_bus_message_append(reply, "ii", (int32_t)BLOOD_ICON_SIZE, (int32_t)BLOOD_ICON_SIZE);
    if (r < 0) {
        return r;
    }
    r = sd_bus_message_append_array(reply, 'y', pixels, sizeof(pixels));
    if (r < 0) {
        return r;
    }
    r = sd_bus_message_close_container(reply);
    if (r < 0) {
        return r;
    }
    return sd_bus_message_close_container(reply);
}

static int sni_get_menu_path(
    sd_bus *bus,
    const char *path,
    const char *interface,
    const char *property,
    sd_bus_message *reply,
    void *userdata,
    sd_bus_error *error
) {
    (void)bus;
    (void)path;
    (void)interface;
    (void)property;
    (void)userdata;
    (void)error;
    return sd_bus_message_append(reply, "o", BLOOD_DBUSMENU_PATH);
}

static int sni_get_item_is_menu(
    sd_bus *bus,
    const char *path,
    const char *interface,
    const char *property,
    sd_bus_message *reply,
    void *userdata,
    sd_bus_error *error
) {
    (void)bus;
    (void)path;
    (void)interface;
    (void)property;
    (void)userdata;
    (void)error;
    return sd_bus_message_append(reply, "b", 1);
}

static int sni_activate(sd_bus_message *m, void *userdata, sd_bus_error *error) {
    (void)error;
    blood_desktop *ctx = userdata;
    int32_t x = 0;
    int32_t y = 0;
    int r = sd_bus_message_read(m, "ii", &x, &y);
    if (r < 0) {
        return r;
    }
    push_event(ctx, BLOOD_DESKTOP_EVENT_TRAY_ACTIVATED, x, y, 0, nullptr, nullptr);
    return sd_bus_reply_method_return(m, "");
}

static int sni_secondary_activate(sd_bus_message *m, void *userdata, sd_bus_error *error) {
    (void)error;
    blood_desktop *ctx = userdata;
    int32_t x = 0;
    int32_t y = 0;
    int r = sd_bus_message_read(m, "ii", &x, &y);
    if (r < 0) {
        return r;
    }
    push_event(ctx, BLOOD_DESKTOP_EVENT_TRAY_ACTIVATED, x, y, 0, nullptr, nullptr);
    return sd_bus_reply_method_return(m, "");
}

static int sni_context_menu(sd_bus_message *m, void *userdata, sd_bus_error *error) {
    (void)userdata;
    (void)error;
    int32_t x = 0;
    int32_t y = 0;
    int r = sd_bus_message_read(m, "ii", &x, &y);
    if (r < 0) {
        return r;
    }
    return sd_bus_reply_method_return(m, "");
}

static int sni_scroll(sd_bus_message *m, void *userdata, sd_bus_error *error) {
    (void)userdata;
    (void)error;
    int32_t delta = 0;
    const char *orientation = nullptr;
    int r = sd_bus_message_read(m, "is", &delta, &orientation);
    if (r < 0) {
        return r;
    }
    return sd_bus_reply_method_return(m, "");
}

static const sd_bus_vtable sni_vtable[] = {
    SD_BUS_VTABLE_START(0),
    SD_BUS_PROPERTY("Category", "s", sni_get_category, 0, SD_BUS_VTABLE_PROPERTY_CONST),
    SD_BUS_PROPERTY("Id", "s", sni_get_id, 0, SD_BUS_VTABLE_PROPERTY_CONST),
    SD_BUS_PROPERTY("Title", "s", sni_get_title, 0, 0),
    SD_BUS_PROPERTY("Status", "s", sni_get_status, 0, 0),
    SD_BUS_PROPERTY("WindowId", "u", sni_get_window_id, 0, SD_BUS_VTABLE_PROPERTY_CONST),
    SD_BUS_PROPERTY("IconName", "s", sni_get_icon_name, 0, 0),
    SD_BUS_PROPERTY("IconPixmap", "a(iiay)", sni_get_icon_pixmap, 0, SD_BUS_VTABLE_PROPERTY_CONST),
    SD_BUS_PROPERTY("Menu", "o", sni_get_menu_path, 0, SD_BUS_VTABLE_PROPERTY_CONST),
    SD_BUS_PROPERTY("ItemIsMenu", "b", sni_get_item_is_menu, 0, SD_BUS_VTABLE_PROPERTY_CONST),
    SD_BUS_METHOD("Activate", "ii", "", sni_activate, SD_BUS_VTABLE_UNPRIVILEGED),
    SD_BUS_METHOD("SecondaryActivate", "ii", "", sni_secondary_activate, SD_BUS_VTABLE_UNPRIVILEGED),
    SD_BUS_METHOD("ContextMenu", "ii", "", sni_context_menu, SD_BUS_VTABLE_UNPRIVILEGED),
    SD_BUS_METHOD("Scroll", "is", "", sni_scroll, SD_BUS_VTABLE_UNPRIVILEGED),
    SD_BUS_SIGNAL("NewTitle", "", 0),
    SD_BUS_SIGNAL("NewIcon", "", 0),
    SD_BUS_SIGNAL("NewStatus", "s", 0),
    SD_BUS_VTABLE_END
};

static int wants_prop(char **filter, const char *name) {
    if (!filter || !filter[0]) {
        return 1;
    }
    for (size_t i = 0; filter[i]; i++) {
        if (strcmp(filter[i], name) == 0) {
            return 1;
        }
    }
    return 0;
}

static int append_dict_str(sd_bus_message *m, const char *key, const char *val) {
    int r = sd_bus_message_open_container(m, 'e', "sv");
    if (r < 0) {
        return r;
    }
    r = sd_bus_message_append(m, "s", key);
    if (r < 0) {
        return r;
    }
    r = sd_bus_message_append(m, "v", "s", val);
    if (r < 0) {
        return r;
    }
    return sd_bus_message_close_container(m);
}

static int append_dict_bool(sd_bus_message *m, const char *key, int val) {
    int r = sd_bus_message_open_container(m, 'e', "sv");
    if (r < 0) {
        return r;
    }
    r = sd_bus_message_append(m, "s", key);
    if (r < 0) {
        return r;
    }
    r = sd_bus_message_append(m, "v", "b", val ? 1 : 0);
    if (r < 0) {
        return r;
    }
    return sd_bus_message_close_container(m);
}

static int append_dict_i32(sd_bus_message *m, const char *key, int32_t val) {
    int r = sd_bus_message_open_container(m, 'e', "sv");
    if (r < 0) {
        return r;
    }
    r = sd_bus_message_append(m, "s", key);
    if (r < 0) {
        return r;
    }
    r = sd_bus_message_append(m, "v", "i", val);
    if (r < 0) {
        return r;
    }
    return sd_bus_message_close_container(m);
}

static char *format_item_label(const owned_tray_item *item) {
    const char *lbl = item->label ? item->label : "";
    if (item->sublabel && item->sublabel[0] != '\0') {
        size_t n = strlen(lbl) + strlen(item->sublabel) + 8;
        char *buf = malloc(n);
        if (!buf) {
            return nullptr;
        }
        snprintf(buf, n, "%s \xe2\x80\x94 %s", lbl, item->sublabel);
        return buf;
    }
    return xstrdup(lbl);
}

static int append_item_props(
    sd_bus_message *m,
    const owned_tray_item *item,
    char **filter
) {
    int r = sd_bus_message_open_container(m, 'a', "{sv}");
    if (r < 0) {
        return r;
    }
    if (item->kind == BLOOD_TRAY_ITEM_SEPARATOR) {
        if (wants_prop(filter, "type")) {
            r = append_dict_str(m, "type", "separator");
            if (r < 0) {
                return r;
            }
        }
        if (wants_prop(filter, "visible")) {
            r = append_dict_bool(m, "visible", 1);
            if (r < 0) {
                return r;
            }
        }
    } else {
        if (wants_prop(filter, "type")) {
            r = append_dict_str(m, "type", "standard");
            if (r < 0) {
                return r;
            }
        }
        if (wants_prop(filter, "label")) {
            char *display = format_item_label(item);
            if (!display) {
                return -ENOMEM;
            }
            r = append_dict_str(m, "label", display);
            free(display);
            if (r < 0) {
                return r;
            }
        }
        if (wants_prop(filter, "enabled")) {
            int enabled = (item->kind == BLOOD_TRAY_ITEM_HEADER) ? 0 : (item->enabled ? 1 : 0);
            r = append_dict_bool(m, "enabled", enabled);
            if (r < 0) {
                return r;
            }
        }
        if (wants_prop(filter, "visible")) {
            r = append_dict_bool(m, "visible", 1);
            if (r < 0) {
                return r;
            }
        }
        if (item->kind == BLOOD_TRAY_ITEM_TOGGLE) {
            if (wants_prop(filter, "toggle-type")) {
                r = append_dict_str(m, "toggle-type", "checkmark");
                if (r < 0) {
                    return r;
                }
            }
            if (wants_prop(filter, "toggle-state")) {
                r = append_dict_i32(m, "toggle-state", item->checked ? 1 : 0);
                if (r < 0) {
                    return r;
                }
            }
        }
    }
    return sd_bus_message_close_container(m);
}

static int append_root_props(sd_bus_message *m, char **filter) {
    int r = sd_bus_message_open_container(m, 'a', "{sv}");
    if (r < 0) {
        return r;
    }
    if (wants_prop(filter, "children-display")) {
        r = append_dict_str(m, "children-display", "submenu");
        if (r < 0) {
            return r;
        }
    }
    return sd_bus_message_close_container(m);
}

static const owned_tray_item *find_menu_item(const blood_desktop *ctx, int32_t id) {
    for (size_t i = 0; i < ctx->menu_count; i++) {
        if (ctx->menu_items[i].effective_id == id) {
            return &ctx->menu_items[i];
        }
    }
    return nullptr;
}

static int menu_get_layout(sd_bus_message *m, void *userdata, sd_bus_error *error) {
    blood_desktop *ctx = userdata;
    int32_t parent_id = 0;
    int32_t recursion_depth = 0;
    char **prop_names = nullptr;
    sd_bus_message *reply = nullptr;

    int r = sd_bus_message_read(m, "ii", &parent_id, &recursion_depth);
    if (r < 0) {
        return r;
    }
    r = sd_bus_message_read_strv(m, &prop_names);
    if (r < 0) {
        return r;
    }

    r = sd_bus_message_new_method_return(m, &reply);
    if (r < 0) {
        goto out;
    }
    r = sd_bus_message_append(reply, "u", ctx->menu_revision);
    if (r < 0) {
        goto out;
    }
    r = sd_bus_message_open_container(reply, 'r', "ia{sv}av");
    if (r < 0) {
        goto out;
    }

    if (parent_id == 0) {
        r = sd_bus_message_append(reply, "i", (int32_t)0);
        if (r < 0) {
            goto out;
        }
        r = append_root_props(reply, prop_names);
        if (r < 0) {
            goto out;
        }
        r = sd_bus_message_open_container(reply, 'a', "v");
        if (r < 0) {
            goto out;
        }
        if (recursion_depth != 0) {
            for (size_t i = 0; i < ctx->menu_count; i++) {
                const owned_tray_item *item = &ctx->menu_items[i];
                r = sd_bus_message_open_container(reply, 'v', "(ia{sv}av)");
                if (r < 0) {
                    goto out;
                }
                r = sd_bus_message_open_container(reply, 'r', "ia{sv}av");
                if (r < 0) {
                    goto out;
                }
                r = sd_bus_message_append(reply, "i", item->effective_id);
                if (r < 0) {
                    goto out;
                }
                r = append_item_props(reply, item, prop_names);
                if (r < 0) {
                    goto out;
                }
                r = sd_bus_message_open_container(reply, 'a', "v");
                if (r < 0) {
                    goto out;
                }
                r = sd_bus_message_close_container(reply);
                if (r < 0) {
                    goto out;
                }
                r = sd_bus_message_close_container(reply);
                if (r < 0) {
                    goto out;
                }
                r = sd_bus_message_close_container(reply);
                if (r < 0) {
                    goto out;
                }
            }
        }
        r = sd_bus_message_close_container(reply);
        if (r < 0) {
            goto out;
        }
    } else {
        const owned_tray_item *item = find_menu_item(ctx, parent_id);
        if (!item) {
            sd_bus_message_unref(reply);
            reply = nullptr;
            r = sd_bus_error_set(error, SD_BUS_ERROR_UNKNOWN_OBJECT, "unknown menu item id");
            goto out;
        }
        r = sd_bus_message_append(reply, "i", item->effective_id);
        if (r < 0) {
            goto out;
        }
        r = append_item_props(reply, item, prop_names);
        if (r < 0) {
            goto out;
        }
        r = sd_bus_message_open_container(reply, 'a', "v");
        if (r < 0) {
            goto out;
        }
        r = sd_bus_message_close_container(reply);
        if (r < 0) {
            goto out;
        }
    }

    r = sd_bus_message_close_container(reply);
    if (r < 0) {
        goto out;
    }
    r = sd_bus_send(sd_bus_message_get_bus(m), reply, nullptr);

out:
    if (reply) {
        sd_bus_message_unref(reply);
    }
    if (prop_names) {
        for (size_t i = 0; prop_names[i]; i++) {
            free(prop_names[i]);
        }
        free(prop_names);
    }
    return r;
}

static int menu_get_group_properties(sd_bus_message *m, void *userdata, sd_bus_error *error) {
    (void)error;
    blood_desktop *ctx = userdata;
    const int32_t *ids = nullptr;
    size_t n_bytes = 0;
    char **prop_names = nullptr;
    sd_bus_message *reply = nullptr;

    int r = sd_bus_message_read_array(m, 'i', (const void **)&ids, &n_bytes);
    if (r < 0) {
        return r;
    }
    size_t n_ids = n_bytes / sizeof(int32_t);
    r = sd_bus_message_read_strv(m, &prop_names);
    if (r < 0) {
        return r;
    }

    r = sd_bus_message_new_method_return(m, &reply);
    if (r < 0) {
        goto out;
    }
    r = sd_bus_message_open_container(reply, 'a', "(ia{sv})");
    if (r < 0) {
        goto out;
    }

    if (n_ids == 0) {
        for (size_t i = 0; i < ctx->menu_count; i++) {
            r = sd_bus_message_open_container(reply, 'r', "ia{sv}");
            if (r < 0) {
                goto out;
            }
            r = sd_bus_message_append(reply, "i", ctx->menu_items[i].effective_id);
            if (r < 0) {
                goto out;
            }
            r = append_item_props(reply, &ctx->menu_items[i], prop_names);
            if (r < 0) {
                goto out;
            }
            r = sd_bus_message_close_container(reply);
            if (r < 0) {
                goto out;
            }
        }
    } else {
        for (size_t i = 0; i < n_ids; i++) {
            int32_t id = ids[i];
            if (id == 0) {
                r = sd_bus_message_open_container(reply, 'r', "ia{sv}");
                if (r < 0) {
                    goto out;
                }
                r = sd_bus_message_append(reply, "i", (int32_t)0);
                if (r < 0) {
                    goto out;
                }
                r = append_root_props(reply, prop_names);
                if (r < 0) {
                    goto out;
                }
                r = sd_bus_message_close_container(reply);
                if (r < 0) {
                    goto out;
                }
            } else {
                const owned_tray_item *item = find_menu_item(ctx, id);
                if (!item) {
                    continue;
                }
                r = sd_bus_message_open_container(reply, 'r', "ia{sv}");
                if (r < 0) {
                    goto out;
                }
                r = sd_bus_message_append(reply, "i", item->effective_id);
                if (r < 0) {
                    goto out;
                }
                r = append_item_props(reply, item, prop_names);
                if (r < 0) {
                    goto out;
                }
                r = sd_bus_message_close_container(reply);
                if (r < 0) {
                    goto out;
                }
            }
        }
    }

    r = sd_bus_message_close_container(reply);
    if (r < 0) {
        goto out;
    }
    r = sd_bus_send(sd_bus_message_get_bus(m), reply, nullptr);

out:
    if (reply) {
        sd_bus_message_unref(reply);
    }
    if (prop_names) {
        for (size_t i = 0; prop_names[i]; i++) {
            free(prop_names[i]);
        }
        free(prop_names);
    }
    return r;
}

static int menu_get_property(sd_bus_message *m, void *userdata, sd_bus_error *error) {
    blood_desktop *ctx = userdata;
    int32_t id = 0;
    const char *prop = nullptr;
    int r = sd_bus_message_read(m, "is", &id, &prop);
    if (r < 0) {
        return r;
    }
    if (id == 0 && strcmp(prop, "children-display") == 0) {
        return sd_bus_reply_method_return(m, "v", "s", "submenu");
    }
    const owned_tray_item *item = find_menu_item(ctx, id);
    if (!item) {
        return sd_bus_error_set(error, SD_BUS_ERROR_UNKNOWN_OBJECT, "unknown menu item id");
    }
    if (strcmp(prop, "type") == 0) {
        const char *t = (item->kind == BLOOD_TRAY_ITEM_SEPARATOR) ? "separator" : "standard";
        return sd_bus_reply_method_return(m, "v", "s", t);
    }
    if (strcmp(prop, "label") == 0 && item->kind != BLOOD_TRAY_ITEM_SEPARATOR) {
        char *display = format_item_label(item);
        if (!display) {
            return -ENOMEM;
        }
        r = sd_bus_reply_method_return(m, "v", "s", display);
        free(display);
        return r;
    }
    if (strcmp(prop, "enabled") == 0 && item->kind != BLOOD_TRAY_ITEM_SEPARATOR) {
        int en = (item->kind == BLOOD_TRAY_ITEM_HEADER) ? 0 : (item->enabled ? 1 : 0);
        return sd_bus_reply_method_return(m, "v", "b", en);
    }
    if (strcmp(prop, "visible") == 0) {
        return sd_bus_reply_method_return(m, "v", "b", 1);
    }
    if (strcmp(prop, "toggle-type") == 0 && item->kind == BLOOD_TRAY_ITEM_TOGGLE) {
        return sd_bus_reply_method_return(m, "v", "s", "checkmark");
    }
    if (strcmp(prop, "toggle-state") == 0 && item->kind == BLOOD_TRAY_ITEM_TOGGLE) {
        return sd_bus_reply_method_return(m, "v", "i", item->checked ? 1 : 0);
    }
    return sd_bus_error_set(error, SD_BUS_ERROR_UNKNOWN_PROPERTY, "unknown menu property");
}

static void handle_menu_event(blood_desktop *ctx, int32_t id, const char *event_id) {
    if (!event_id || strcmp(event_id, "clicked") != 0 || id == 0) {
        return;
    }
    const owned_tray_item *item = find_menu_item(ctx, id);
    if (!item) {
        return;
    }
    if (item->kind == BLOOD_TRAY_ITEM_SEPARATOR || item->kind == BLOOD_TRAY_ITEM_HEADER) {
        return;
    }
    if (!item->enabled) {
        return;
    }
    push_event(ctx, BLOOD_DESKTOP_EVENT_TRAY_ITEM_CLICKED, 0, item->id, 0, nullptr, nullptr);
}

static int menu_event(sd_bus_message *m, void *userdata, sd_bus_error *error) {
    (void)error;
    blood_desktop *ctx = userdata;
    int32_t id = 0;
    const char *event_id = nullptr;
    uint32_t timestamp = 0;

    int r = sd_bus_message_read(m, "is", &id, &event_id);
    if (r < 0) {
        return r;
    }
    r = sd_bus_message_skip(m, "v");
    if (r < 0) {
        return r;
    }
    r = sd_bus_message_read(m, "u", &timestamp);
    if (r < 0) {
        return r;
    }
    (void)timestamp;
    handle_menu_event(ctx, id, event_id);
    return sd_bus_reply_method_return(m, "");
}

static int menu_event_group(sd_bus_message *m, void *userdata, sd_bus_error *error) {
    (void)error;
    blood_desktop *ctx = userdata;
    int r = sd_bus_message_enter_container(m, 'a', "(isvu)");
    if (r < 0) {
        return r;
    }
    while ((r = sd_bus_message_enter_container(m, 'r', "isvu")) > 0) {
        int32_t id = 0;
        const char *event_id = nullptr;
        uint32_t timestamp = 0;
        r = sd_bus_message_read(m, "is", &id, &event_id);
        if (r < 0) {
            return r;
        }
        r = sd_bus_message_skip(m, "v");
        if (r < 0) {
            return r;
        }
        r = sd_bus_message_read(m, "u", &timestamp);
        if (r < 0) {
            return r;
        }
        (void)timestamp;
        r = sd_bus_message_exit_container(m);
        if (r < 0) {
            return r;
        }
        handle_menu_event(ctx, id, event_id);
    }
    if (r < 0) {
        return r;
    }
    r = sd_bus_message_exit_container(m);
    if (r < 0) {
        return r;
    }
    return sd_bus_reply_method_return(m, "ai", 0);
}

static int menu_about_to_show(sd_bus_message *m, void *userdata, sd_bus_error *error) {
    (void)userdata;
    (void)error;
    int32_t id = 0;
    int r = sd_bus_message_read(m, "i", &id);
    if (r < 0) {
        return r;
    }
    return sd_bus_reply_method_return(m, "b", 0);
}

static int menu_about_to_show_group(sd_bus_message *m, void *userdata, sd_bus_error *error) {
    (void)userdata;
    (void)error;
    const int32_t *ids = nullptr;
    size_t n_bytes = 0;
    int r = sd_bus_message_read_array(m, 'i', (const void **)&ids, &n_bytes);
    if (r < 0) {
        return r;
    }
    return sd_bus_reply_method_return(m, "aiai", 0, 0);
}

static int menu_get_version(
    sd_bus *bus,
    const char *path,
    const char *interface,
    const char *property,
    sd_bus_message *reply,
    void *userdata,
    sd_bus_error *error
) {
    (void)bus;
    (void)path;
    (void)interface;
    (void)property;
    (void)userdata;
    (void)error;
    return sd_bus_message_append(reply, "u", (uint32_t)3);
}

static int menu_get_text_direction(
    sd_bus *bus,
    const char *path,
    const char *interface,
    const char *property,
    sd_bus_message *reply,
    void *userdata,
    sd_bus_error *error
) {
    (void)bus;
    (void)path;
    (void)interface;
    (void)property;
    (void)userdata;
    (void)error;
    return sd_bus_message_append(reply, "s", "ltr");
}

static int menu_get_status(
    sd_bus *bus,
    const char *path,
    const char *interface,
    const char *property,
    sd_bus_message *reply,
    void *userdata,
    sd_bus_error *error
) {
    (void)bus;
    (void)path;
    (void)interface;
    (void)property;
    (void)userdata;
    (void)error;
    return sd_bus_message_append(reply, "s", "normal");
}

static int menu_get_icon_theme_path(
    sd_bus *bus,
    const char *path,
    const char *interface,
    const char *property,
    sd_bus_message *reply,
    void *userdata,
    sd_bus_error *error
) {
    (void)bus;
    (void)path;
    (void)interface;
    (void)property;
    (void)userdata;
    (void)error;
    return sd_bus_message_append(reply, "as", 0);
}

static const sd_bus_vtable menu_vtable[] = {
    SD_BUS_VTABLE_START(0),
    SD_BUS_PROPERTY("Version", "u", menu_get_version, 0, SD_BUS_VTABLE_PROPERTY_CONST),
    SD_BUS_PROPERTY("TextDirection", "s", menu_get_text_direction, 0, SD_BUS_VTABLE_PROPERTY_CONST),
    SD_BUS_PROPERTY("Status", "s", menu_get_status, 0, SD_BUS_VTABLE_PROPERTY_CONST),
    SD_BUS_PROPERTY("IconThemePath", "as", menu_get_icon_theme_path, 0, SD_BUS_VTABLE_PROPERTY_CONST),
    SD_BUS_METHOD("GetLayout", "iias", "u(ia{sv}av)", menu_get_layout, SD_BUS_VTABLE_UNPRIVILEGED),
    SD_BUS_METHOD("GetGroupProperties", "aias", "a(ia{sv})", menu_get_group_properties, SD_BUS_VTABLE_UNPRIVILEGED),
    SD_BUS_METHOD("GetProperty", "is", "v", menu_get_property, SD_BUS_VTABLE_UNPRIVILEGED),
    SD_BUS_METHOD("Event", "isvu", "", menu_event, SD_BUS_VTABLE_UNPRIVILEGED),
    SD_BUS_METHOD("EventGroup", "a(isvu)", "ai", menu_event_group, SD_BUS_VTABLE_UNPRIVILEGED),
    SD_BUS_METHOD("AboutToShow", "i", "b", menu_about_to_show, SD_BUS_VTABLE_UNPRIVILEGED),
    SD_BUS_METHOD("AboutToShowGroup", "ai", "aiai", menu_about_to_show_group, SD_BUS_VTABLE_UNPRIVILEGED),
    SD_BUS_SIGNAL("LayoutUpdated", "ui", 0),
    SD_BUS_SIGNAL("ItemsPropertiesUpdated", "a(ia{sv})a(ias)", 0),
    SD_BUS_VTABLE_END
};

static int read_variant_u32_nested(sd_bus_message *m, uint32_t *out) {
    for (int depth = 0; depth < 3; depth++) {
        char type = 0;
        const char *contents = nullptr;
        int r = sd_bus_message_peek_type(m, &type, &contents);
        if (r <= 0) {
            return -EINVAL;
        }
        if (type == 'u') {
            return sd_bus_message_read(m, "u", out);
        }
        if (type == 'v') {
            r = sd_bus_message_enter_container(m, 'v', contents);
            if (r < 0) {
                return r;
            }
            continue;
        }
        return -EINVAL;
    }
    return -EINVAL;
}

static int on_setting_changed(sd_bus_message *m, void *userdata, sd_bus_error *error) {
    (void)error;
    blood_desktop *ctx = userdata;
    const char *ns = nullptr;
    const char *key = nullptr;
    int r = sd_bus_message_read(m, "ss", &ns, &key);
    if (r < 0) {
        return r;
    }
    if (!ns || !key) {
        return 0;
    }
    if (strcmp(ns, BLOOD_APPEARANCE_NS) != 0 || strcmp(key, BLOOD_COLOR_SCHEME_KEY) != 0) {
        return 0;
    }
    uint32_t raw = 0;
    if (read_variant_u32_nested(m, &raw) < 0) {
        return 0;
    }
    int32_t scheme = normalize_color_scheme(raw);
    ctx->color_scheme = scheme;
    push_event(ctx, BLOOD_DESKTOP_EVENT_COLOR_SCHEME_CHANGED, scheme, 0, 0, nullptr, nullptr);
    return 0;
}

static int on_watcher_register_reply(sd_bus_message *m, void *userdata, sd_bus_error *error) {
    (void)m;
    (void)userdata;
    (void)error;
    return 0;
}

static void register_with_watcher_async(blood_desktop *ctx) {
    if (!ctx || !ctx->bus) {
        return;
    }
    const char *unique = nullptr;
    if (sd_bus_get_unique_name(ctx->bus, &unique) < 0 || !unique) {
        return;
    }
    (void)sd_bus_call_method_async(
        ctx->bus,
        nullptr,
        BLOOD_SNI_WATCHER_DEST,
        BLOOD_SNI_WATCHER_PATH,
        BLOOD_SNI_WATCHER_IFACE,
        "RegisterStatusNotifierItem",
        on_watcher_register_reply,
        ctx,
        "s",
        unique
    );
}

static int on_watcher_owner_changed(sd_bus_message *m, void *userdata, sd_bus_error *error) {
    (void)error;
    blood_desktop *ctx = userdata;
    const char *name = nullptr;
    const char *old_owner = nullptr;
    const char *new_owner = nullptr;
    if (sd_bus_message_read(m, "sss", &name, &old_owner, &new_owner) < 0) {
        return 0;
    }
    if (name && strcmp(name, BLOOD_SNI_WATCHER_DEST) == 0 && new_owner && new_owner[0] != '\0') {
        if (ctx->tray_exported) {
            register_with_watcher_async(ctx);
        }
    }
    return 0;
}

static int on_portal_response(sd_bus_message *m, void *userdata, sd_bus_error *error) {
    (void)error;
    portal_request *c = userdata;
    blood_desktop *ctx = c->ctx;
    uint32_t response = 2;
    char *joined = nullptr;
    size_t joined_len = 0;

    int r = sd_bus_message_read(m, "u", &response);
    if (c->kind != PORTAL_CHOOSER) {
        // Success and explicit user cancellation are terminal.
        if (response >= 2) {
            fprintf(stderr, "[ribo] portal OpenURI returned response=%u%s\n",
                    response, c->fallback_target ? ", falling back to xdg-open" : "");
            if (c->fallback_target) (void)spawn_xdg_open_detached(c->fallback_target, c->kind);
        }
        unlink_request(ctx, c);
        return 0;
    }
    if (r >= 0) {
        r = sd_bus_message_enter_container(m, 'a', "{sv}");
        if (r >= 0) {
            while ((r = sd_bus_message_enter_container(m, 'e', "sv")) > 0) {
                const char *key = nullptr;
                if (sd_bus_message_read(m, "s", &key) < 0) {
                    break;
                }
                if (key && strcmp(key, "uris") == 0) {
                    if (sd_bus_message_enter_container(m, 'v', "as") >= 0) {
                        if (sd_bus_message_enter_container(m, 'a', "s") >= 0) {
                            const char *uri = nullptr;
                            while (sd_bus_message_read(m, "s", &uri) > 0) {
                                char *local = uri_to_local_path(uri);
                                if (!local) {
                                    continue;
                                }
                                size_t l = strlen(local);
                                size_t need = joined_len + (joined_len > 0 ? 1 : 0) + l + 1;
                                char *grown = realloc(joined, need);
                                if (grown) {
                                    joined = grown;
                                    if (joined_len > 0) {
                                        joined[joined_len++] = '\n';
                                    }
                                    memcpy(joined + joined_len, local, l);
                                    joined_len += l;
                                    joined[joined_len] = '\0';
                                }
                                free(local);
                            }
                            sd_bus_message_exit_container(m);
                        }
                        sd_bus_message_exit_container(m);
                    }
                } else {
                    (void)sd_bus_message_skip(m, "v");
                }
                sd_bus_message_exit_container(m);
            }
            sd_bus_message_exit_container(m);
        }
    }

    push_event(
        ctx,
        BLOOD_DESKTOP_EVENT_FILE_CHOOSER_RESULT,
        (int32_t)response,
        0,
        c->request_id,
        joined ? joined : "",
        nullptr
    );
    free(joined);
    unlink_request(ctx, c);
    return 0;
}

static int subscribe_portal_signal(portal_request *c, const char *path) {
    if (c->signal_slot) {
        sd_bus_slot_unref(c->signal_slot);
        c->signal_slot = nullptr;
    }
    if (replace_str(&c->request_path, path) < 0) {
        return -ENOMEM;
    }
    return sd_bus_match_signal(
        c->ctx->bus,
        &c->signal_slot,
        BLOOD_PORTAL_DEST,
        path,
        BLOOD_PORTAL_REQUEST_IFACE,
        "Response",
        on_portal_response,
        c
    );
}

static bool bus_transport_failed(int r) {
    return r == -ENOTCONN || r == -ECONNRESET || r == -ECONNREFUSED ||
           r == -EPIPE || r == -ETIMEDOUT;
}

static int on_portal_call_reply(sd_bus_message *m, void *userdata, sd_bus_error *error) {
    (void)error;
    portal_request *c = userdata;
    const char *path = nullptr;
    if (sd_bus_message_is_method_error(m, nullptr) ||
        sd_bus_message_read(m, "o", &path) <= 0 ||
        (strcmp(c->request_path, path) != 0 && subscribe_portal_signal(c, path) < 0)) {
        if (c->kind != PORTAL_CHOOSER) {
            const sd_bus_error *err = sd_bus_message_get_error(m);
            fprintf(stderr, "[ribo] portal OpenURI error %s\n",
                    err && err->name ? err->name : "InvalidReply");
            if (c->fallback_target &&
                !sd_bus_error_has_name(err, "org.freedesktop.portal.Error.NotAllowed") &&
                !sd_bus_error_has_name(err, SD_BUS_ERROR_ACCESS_DENIED)) {
                (void)spawn_xdg_open_detached(c->fallback_target, c->kind);
            }
        } else {
            push_event(c->ctx, BLOOD_DESKTOP_EVENT_FILE_CHOOSER_RESULT, 2, 0, c->request_id, "", nullptr);
        }
        unlink_request(c->ctx, c);
        return 0;
    }
    c->call_slot = sd_bus_slot_unref(c->call_slot);
    return 0;
}

static int buf_append_char(char **buf, size_t *len, size_t *cap, char ch) {
    if (*len + 2 > *cap) {
        size_t new_cap = (*cap == 0) ? 128 : (*cap * 2);
        char *grown = realloc(*buf, new_cap);
        if (!grown) {
            return -ENOMEM;
        }
        *buf = grown;
        *cap = new_cap;
    }
    (*buf)[(*len)++] = ch;
    (*buf)[*len] = '\0';
    return 0;
}

static int buf_append_str(char **buf, size_t *len, size_t *cap, const char *s) {
    for (size_t i = 0; s[i] != '\0'; i++) {
        int r = buf_append_char(buf, len, cap, s[i]);
        if (r < 0) {
            return r;
        }
    }
    return 0;
}

static int buf_append_json_str(char **buf, size_t *len, size_t *cap, const char *s) {
    int r = buf_append_char(buf, len, cap, '"');
    if (r < 0) {
        return r;
    }
    if (s) {
        for (const unsigned char *p = (const unsigned char *)s; *p != '\0'; p++) {
            unsigned char ch = *p;
            if (ch == '"') {
                r = buf_append_str(buf, len, cap, "\\\"");
            } else if (ch == '\\') {
                r = buf_append_str(buf, len, cap, "\\\\");
            } else if (ch == '\n') {
                r = buf_append_str(buf, len, cap, "\\n");
            } else if (ch == '\r') {
                r = buf_append_str(buf, len, cap, "\\r");
            } else if (ch == '\t') {
                r = buf_append_str(buf, len, cap, "\\t");
            } else if (ch < 0x20) {
                char esc[8];
                snprintf(esc, sizeof(esc), "\\u%04x", (unsigned int)ch);
                r = buf_append_str(buf, len, cap, esc);
            } else {
                r = buf_append_char(buf, len, cap, (char)ch);
            }
            if (r < 0) {
                return r;
            }
        }
    }
    return buf_append_char(buf, len, cap, '"');
}

static void skip_ws(const char **p, const char *end) {
    while (*p < end && isspace((unsigned char)**p)) {
        (*p)++;
    }
}

static int append_utf8_cp(char **buf, size_t *len, size_t *cap, uint32_t cp) {
    if (cp <= 0x7F) {
        return buf_append_char(buf, len, cap, (char)cp);
    }
    if (cp <= 0x7FF) {
        int r = buf_append_char(buf, len, cap, (char)(0xC0 | (cp >> 6)));
        if (r < 0) {
            return r;
        }
        return buf_append_char(buf, len, cap, (char)(0x80 | (cp & 0x3F)));
    }
    int r = buf_append_char(buf, len, cap, (char)(0xE0 | (cp >> 12)));
    if (r < 0) {
        return r;
    }
    r = buf_append_char(buf, len, cap, (char)(0x80 | ((cp >> 6) & 0x3F)));
    if (r < 0) {
        return r;
    }
    return buf_append_char(buf, len, cap, (char)(0x80 | (cp & 0x3F)));
}

static int parse_json_string(const char **p, const char *end, char **out) {
    if (*p >= end || **p != '"') {
        return -EINVAL;
    }
    (*p)++;
    char *buf = nullptr;
    size_t len = 0;
    size_t cap = 0;
    while (*p < end) {
        char ch = *(*p)++;
        if (ch == '"') {
            *out = buf ? buf : xstrdup("");
            return *out ? 0 : -ENOMEM;
        }
        if (ch == '\\') {
            if (*p >= end) {
                free(buf);
                return -EINVAL;
            }
            char esc = *(*p)++;
            int r = 0;
            switch (esc) {
            case '"':
            case '\\':
            case '/':
                r = buf_append_char(&buf, &len, &cap, esc);
                break;
            case 'b':
                r = buf_append_char(&buf, &len, &cap, '\b');
                break;
            case 'f':
                r = buf_append_char(&buf, &len, &cap, '\f');
                break;
            case 'n':
                r = buf_append_char(&buf, &len, &cap, '\n');
                break;
            case 'r':
                r = buf_append_char(&buf, &len, &cap, '\r');
                break;
            case 't':
                r = buf_append_char(&buf, &len, &cap, '\t');
                break;
            case 'u': {
                if (*p + 4 > end) {
                    free(buf);
                    return -EINVAL;
                }
                uint32_t cp = 0;
                for (int i = 0; i < 4; i++) {
                    int d = hex_digit((*p)[i]);
                    if (d < 0) {
                        free(buf);
                        return -EINVAL;
                    }
                    cp = (cp << 4) | (uint32_t)d;
                }
                *p += 4;
                r = append_utf8_cp(&buf, &len, &cap, cp);
                break;
            }
            default:
                free(buf);
                return -EINVAL;
            }
            if (r < 0) {
                free(buf);
                return r;
            }
        } else {
            int r = buf_append_char(&buf, &len, &cap, ch);
            if (r < 0) {
                free(buf);
                return r;
            }
        }
    }
    free(buf);
    return -EINVAL;
}

static void handle_socket_line(blood_desktop *ctx, const char *line, size_t len) {
    const char *p = line;
    const char *end = line + len;
    skip_ws(&p, end);
    if (p >= end || *p != '{') {
        return;
    }
    p++;
    char *url = nullptr;
    char *token = nullptr;
    while (p < end) {
        skip_ws(&p, end);
        if (p >= end || *p == '}') {
            break;
        }
        char *key = nullptr;
        if (parse_json_string(&p, end, &key) < 0) {
            break;
        }
        skip_ws(&p, end);
        if (p >= end || *p != ':') {
            free(key);
            break;
        }
        p++;
        skip_ws(&p, end);
        char *val = nullptr;
        if (p < end && *p == '"') {
            if (parse_json_string(&p, end, &val) < 0) {
                free(key);
                break;
            }
        } else if (p + 4 <= end && memcmp(p, "null", 4) == 0) {
            p += 4;
        } else {
            free(key);
            break;
        }
        if (strcmp(key, "url") == 0) {
            free(url);
            url = val;
            val = nullptr;
        } else if (strcmp(key, "activation_token") == 0) {
            free(token);
            token = val;
            val = nullptr;
        }
        free(val);
        free(key);
        skip_ws(&p, end);
        if (p < end && *p == ',') {
            p++;
        }
    }
    if (url) {
        push_event(
            ctx,
            BLOOD_DESKTOP_EVENT_DEEP_LINK_RECEIVED,
            0,
            0,
            0,
            url,
            token ? token : ""
        );
    }
    free(url);
    free(token);
}

static void process_socket_clients(blood_desktop *ctx) {
    if (ctx->listen_fd < 0) {
        return;
    }
    for (;;) {
        int cfd = accept4(ctx->listen_fd, nullptr, nullptr, SOCK_NONBLOCK | SOCK_CLOEXEC);
        if (cfd < 0) {
            break;
        }
        int placed = 0;
        for (int i = 0; i < BLOOD_MAX_SOCK_CLIENTS; i++) {
            if (ctx->clients[i].fd < 0) {
                ctx->clients[i].fd = cfd;
                ctx->clients[i].len = 0;
                placed = 1;
                break;
            }
        }
        if (!placed) {
            close(cfd);
        }
    }
    for (int i = 0; i < BLOOD_MAX_SOCK_CLIENTS; i++) {
        sock_client *cl = &ctx->clients[i];
        if (cl->fd < 0) {
            continue;
        }
        for (;;) {
            if (cl->len >= sizeof(cl->buf) - 1) {
                close(cl->fd);
                cl->fd = -1;
                cl->len = 0;
                break;
            }
            ssize_t n = read(cl->fd, cl->buf + cl->len, sizeof(cl->buf) - 1 - cl->len);
            if (n > 0) {
                cl->len += (size_t)n;
                cl->buf[cl->len] = '\0';
                char *nl = memchr(cl->buf, '\n', cl->len);
                if (nl) {
                    size_t line_len = (size_t)(nl - cl->buf);
                    handle_socket_line(ctx, cl->buf, line_len);
                    size_t remain = cl->len - line_len - 1;
                    if (remain > 0) {
                        memmove(cl->buf, nl + 1, remain);
                    }
                    cl->len = remain;
                }
            } else if (n == 0) {
                if (cl->len > 0) {
                    handle_socket_line(ctx, cl->buf, cl->len);
                }
                close(cl->fd);
                cl->fd = -1;
                cl->len = 0;
                break;
            } else {
                if (errno == EAGAIN || errno == EWOULDBLOCK) {
                    break;
                }
                close(cl->fd);
                cl->fd = -1;
                cl->len = 0;
                break;
            }
        }
    }
}

blood_desktop *blood_desktop_create(const char *app_id, const char *variant) {
    blood_desktop *ctx = calloc(1, sizeof(*ctx));
    if (!ctx) {
        return nullptr;
    }
    ctx->app_id = xstrdup(app_id && app_id[0] ? app_id : "com.bloodpie.app");
    ctx->variant = xstrdup(variant && variant[0] ? variant : "default");
    ctx->tray_id = xstrdup("bloodpie");
    ctx->tray_title = xstrdup("BloodPie");
    ctx->tray_icon_name = xstrdup("ribo");
    ctx->color_scheme = BLOOD_COLOR_SCHEME_NO_PREFERENCE;
    ctx->menu_revision = 1;
    ctx->listen_fd = -1;
    for (int i = 0; i < BLOOD_MAX_SOCK_CLIENTS; i++) {
        ctx->clients[i].fd = -1;
    }
    if (!ctx->app_id || !ctx->variant || !ctx->tray_id || !ctx->tray_title || !ctx->tray_icon_name) {
        blood_desktop_destroy(ctx);
        return nullptr;
    }
    return ctx;
}

void blood_desktop_destroy(blood_desktop *ctx) {
    if (!ctx) {
        return;
    }
    while (ctx->requests) {
        portal_request *next = ctx->requests->next;
        free_request(ctx->requests);
        ctx->requests = next;
    }
    while (ctx->notify_calls) {
        notify_call *next = ctx->notify_calls->next;
        if (ctx->notify_calls->call_slot) {
            sd_bus_slot_unref(ctx->notify_calls->call_slot);
        }
        free(ctx->notify_calls);
        ctx->notify_calls = next;
    }
    ctx->notify_count = 0;
    if (ctx->settings_slot) {
        sd_bus_slot_unref(ctx->settings_slot);
    }
    if (ctx->watcher_slot) {
        sd_bus_slot_unref(ctx->watcher_slot);
    }
    if (ctx->sni_slot) {
        sd_bus_slot_unref(ctx->sni_slot);
    }
    if (ctx->menu_slot) {
        sd_bus_slot_unref(ctx->menu_slot);
    }
    if (ctx->bus) {
        sd_bus_flush_close_unref(ctx->bus);
    }
    for (int i = 0; i < BLOOD_MAX_SOCK_CLIENTS; i++) {
        if (ctx->clients[i].fd >= 0) {
            close(ctx->clients[i].fd);
        }
    }
    if (ctx->listen_fd >= 0) {
        close(ctx->listen_fd);
    }
    if (ctx->socket_path) {
        (void)unlink(ctx->socket_path);
        free(ctx->socket_path);
    }
    free_menu_items(ctx->menu_items, ctx->menu_count);
    free_events(ctx);
    free(ctx->polled_a);
    free(ctx->polled_b);
    free(ctx->tray_id);
    free(ctx->tray_title);
    free(ctx->tray_icon_name);
    free(ctx->app_id);
    free(ctx->variant);
    free(ctx);
}

int blood_desktop_connect_bus(blood_desktop *ctx) {
    if (!ctx) {
        return -EINVAL;
    }
    if (ctx->bus) {
        return 0;
    }
    sd_bus *bus = nullptr;
    int r = sd_bus_open_user(&bus);
    if (r < 0) {
        return r;
    }
    ctx->bus = bus;
    return 0;
}

int blood_desktop_get_fd(const blood_desktop *ctx) {
    if (!ctx || !ctx->bus) {
        return -1;
    }
    return sd_bus_get_fd(ctx->bus);
}

int blood_desktop_get_events(const blood_desktop *ctx) {
    if (!ctx || !ctx->bus) {
        return 0;
    }
    return sd_bus_get_events(ctx->bus);
}

int64_t blood_desktop_get_timeout_ms(const blood_desktop *ctx) {
    if (!ctx || !ctx->bus) {
        return -1;
    }
    uint64_t usec = 0;
    int r = sd_bus_get_timeout(ctx->bus, &usec);
    if (r < 0 || usec == UINT64_MAX) {
        return -1;
    }
    struct timespec now = {0};
    if (clock_gettime(CLOCK_MONOTONIC, &now) < 0) {
        return 0;
    }
    uint64_t now_usec = (uint64_t)now.tv_sec * 1000000ULL + (uint64_t)(now.tv_nsec / 1000ULL);
    if (usec <= now_usec) {
        return 0;
    }
    uint64_t diff_ms = (usec - now_usec + 999ULL) / 1000ULL;
    return diff_ms > INT64_MAX ? INT64_MAX : (int64_t)diff_ms;
}

int blood_desktop_process(blood_desktop *ctx) {
    if (!ctx) {
        return -EINVAL;
    }
    int count = 0;
    if (ctx->bus) {
        for (;;) {
            int r = sd_bus_process(ctx->bus, nullptr);
            if (r < 0) {
                if (r != -EAGAIN && r != -EINTR) {
                    return r;
                }
                break;
            }
            if (r == 0) {
                break;
            }
            count++;
        }
    }
    process_socket_clients(ctx);
    return count;
}

const char *blood_desktop_get_bus_unique_name(const blood_desktop *ctx) {
    if (!ctx || !ctx->bus) {
        return "";
    }
    const char *unique = nullptr;
    if (sd_bus_get_unique_name(ctx->bus, &unique) < 0 || !unique) {
        return "";
    }
    return unique;
}

int blood_desktop_poll_event(blood_desktop *ctx, blood_desktop_event_head *out) {
    if (!ctx || !out) {
        return -EINVAL;
    }
    memset(out, 0, sizeof(*out));
    if (!ctx->ev_head) {
        return 0;
    }
    queued_event *ev = ctx->ev_head;
    ctx->ev_head = ev->next;
    if (!ctx->ev_head) {
        ctx->ev_tail = nullptr;
    }
    free(ctx->polled_a);
    free(ctx->polled_b);
    ctx->polled_a = ev->str_a;
    ctx->polled_a_len = ev->str_a ? strlen(ev->str_a) : 0;
    ctx->polled_b = ev->str_b;
    ctx->polled_b_len = ev->str_b ? strlen(ev->str_b) : 0;

    out->kind = ev->kind;
    out->code = ev->code;
    out->item_id = ev->item_id;
    out->request_id = ev->request_id;
    out->str_a_len = (uint64_t)ctx->polled_a_len;
    out->str_b_len = (uint64_t)ctx->polled_b_len;
    free(ev);
    return 1;
}

size_t blood_desktop_event_copy_str_a(const blood_desktop *ctx, uint8_t *dst, size_t cap) {
    if (!ctx || !dst || cap == 0 || !ctx->polled_a) {
        return 0;
    }
    size_t n = ctx->polled_a_len < cap ? ctx->polled_a_len : cap;
    memcpy(dst, ctx->polled_a, n);
    return n;
}

size_t blood_desktop_event_copy_str_b(const blood_desktop *ctx, uint8_t *dst, size_t cap) {
    if (!ctx || !dst || cap == 0 || !ctx->polled_b) {
        return 0;
    }
    size_t n = ctx->polled_b_len < cap ? ctx->polled_b_len : cap;
    memcpy(dst, ctx->polled_b, n);
    return n;
}

// Subscribe before sending: the portal can emit Response before the method reply.
static int send_portal_request(blood_desktop *ctx, sd_bus_message *m, uint64_t request_id,
                               portal_kind kind, const char *fallback_target) {
    const char *unique = nullptr;
    int r = sd_bus_get_unique_name(ctx->bus, &unique);
    if (r < 0 || !unique) {
        return r < 0 ? r : -ENOTCONN;
    }

    char sanitized[128];
    size_t si = 0;
    const char *u = (unique[0] == ':') ? unique + 1 : unique;
    for (; *u != '\0' && si + 1 < sizeof(sanitized); u++) {
        sanitized[si++] = (*u == '.') ? '_' : *u;
    }
    sanitized[si] = '\0';

    ctx->request_seq++;
    char token[96];
    snprintf(
        token,
        sizeof(token),
        "bloodpie_%lu_%llu",
        (unsigned long)getpid(),
        (unsigned long long)ctx->request_seq
    );

    char expected_path[256];
    snprintf(
        expected_path,
        sizeof(expected_path),
        "/org/freedesktop/portal/desktop/request/%s/%s",
        sanitized,
        token
    );

    portal_request *c = calloc(1, sizeof(*c));
    if (!c) {
        return -ENOMEM;
    }
    c->kind = kind;
    if (fallback_target && !(c->fallback_target = xstrdup(fallback_target))) {
        free(c);
        return -ENOMEM;
    }
    c->ctx = ctx;
    c->request_id = request_id;
    c->next = ctx->requests;
    ctx->requests = c;

    r = subscribe_portal_signal(c, expected_path);
    if (r < 0) {
        unlink_request(ctx, c);
        return r;
    }

    r = append_dict_str(m, "handle_token", token);
    if (r >= 0) r = sd_bus_message_close_container(m);
    if (r >= 0) r = sd_bus_call_async(ctx->bus, &c->call_slot, m, on_portal_call_reply, c, 0);
    if (r >= 0 && kind != PORTAL_CHOOSER) r = sd_bus_flush(ctx->bus);
    if (r < 0) unlink_request(ctx, c);
    return r < 0 ? r : 0;
}

static int open_external(blood_desktop *ctx, portal_kind kind, const char *target, const char *activation_token) {
    if (!target || !*target) return -EINVAL;
    if (!ctx || !ctx->bus) return spawn_xdg_open_detached(target, kind);

    // Native desktops can acknowledge a portal request without opening anything.
    // Only retain a fallback target when we haven't tried the host launchers yet.
    bool portal_first = bp_should_prefer_open_portal();
    if (!portal_first && spawn_xdg_open_detached(target, kind) == 0) return 0;

    int fd = -1;
    const char *method = "OpenURI";
    if (kind != PORTAL_URI) {
        method = kind == PORTAL_FILE ? "OpenFile" : "OpenDirectory";
        fd = open(target, O_RDONLY | O_CLOEXEC);
        if (fd < 0) return -errno;
    }
    sd_bus_message *m = nullptr;
    int r = sd_bus_message_new_method_call(ctx->bus, &m, BLOOD_PORTAL_DEST, BLOOD_PORTAL_PATH,
                                           BLOOD_PORTAL_OPEN_URI_IFACE, method);
    if (r >= 0) {
        r = fd < 0 ? sd_bus_message_append(m, "ss", "", target) : sd_bus_message_append(m, "sh", "", fd);
    }
    if (fd >= 0) close(fd);
    if (r >= 0) r = sd_bus_message_open_container(m, 'a', "{sv}");
    if (r >= 0 && activation_token && *activation_token) {
        r = append_dict_str(m, "activation_token", activation_token);
    }
    if (r >= 0) r = send_portal_request(ctx, m, 0, kind, portal_first ? target : nullptr);
    sd_bus_message_unref(m);
    if (portal_first && bus_transport_failed(r)) return spawn_xdg_open_detached(target, kind);
    return r;
}

int blood_desktop_open_uri(blood_desktop *ctx, const char *uri, const char *activation_token) {
    return open_external(ctx, PORTAL_URI, uri, activation_token);
}

int blood_desktop_open_file(blood_desktop *ctx, const char *path, const char *activation_token) {
    return open_external(ctx, PORTAL_FILE, path, activation_token);
}

int blood_desktop_open_directory(blood_desktop *ctx, const char *path, const char *activation_token) {
    return open_external(ctx, PORTAL_DIRECTORY, path, activation_token);
}

int blood_desktop_open_file_chooser(
    blood_desktop *ctx,
    const char *title,
    int32_t multiple,
    const char *accept_label,
    uint64_t request_id
) {
    if (!ctx || !ctx->bus) {
        return -ENOTCONN;
    }
    sd_bus_message *m = nullptr;
    int r = sd_bus_message_new_method_call(
        ctx->bus,
        &m,
        BLOOD_PORTAL_DEST,
        BLOOD_PORTAL_PATH,
        BLOOD_PORTAL_FILE_CHOOSER_IFACE,
        "OpenFile"
    );
    if (r >= 0) {
        r = sd_bus_message_append(m, "ss", "", title && title[0] ? title : "Open File");
    }
    if (r >= 0) {
        r = sd_bus_message_open_container(m, 'a', "{sv}");
    }
    if (r >= 0) {
        r = append_dict_bool(m, "multiple", multiple ? 1 : 0);
    }
    if (r >= 0 && accept_label && accept_label[0] != '\0') {
        r = append_dict_str(m, "accept_label", accept_label);
    }
    if (r >= 0) {
        r = send_portal_request(ctx, m, request_id, PORTAL_CHOOSER, nullptr);
    }
    sd_bus_message_unref(m);
    return r;
}

static void unlink_notify_call(blood_desktop *ctx, notify_call *target) {
    if (!ctx || !target) {
        return;
    }
    notify_call **pp = &ctx->notify_calls;
    while (*pp) {
        if (*pp == target) {
            *pp = target->next;
            if (ctx->notify_count > 0) {
                ctx->notify_count--;
            }
            if (target->call_slot) {
                sd_bus_slot_unref(target->call_slot);
            }
            free(target);
            return;
        }
        pp = &(*pp)->next;
    }
}

static int on_notify_reply(sd_bus_message *m, void *userdata, sd_bus_error *error) {
    (void)m;
    (void)error;
    notify_call *nc = userdata;
    unlink_notify_call(nc->ctx, nc);
    return 0;
}

static size_t utf8_seq_len(unsigned char lead) {
    if (lead < 0x80u) return 1;
    if ((lead & 0xE0u) == 0xC0u) return 2;
    if ((lead & 0xF0u) == 0xE0u) return 3;
    if ((lead & 0xF8u) == 0xF0u) return 4;
    return 0;
}

static bool valid_utf8_seq(const unsigned char *p, size_t n) {
    if (n == 1) return p[0] < 0x80u;
    if (n == 2) return (p[0] >= 0xC2u && p[0] <= 0xDFu) && (p[1] & 0xC0u) == 0x80u;
    if (n == 3) {
        if ((p[1] & 0xC0u) != 0x80u || (p[2] & 0xC0u) != 0x80u) return false;
        if (p[0] == 0xE0u) return p[1] >= 0xA0u;
        if (p[0] == 0xEDu) return p[1] <= 0x9Fu;
        return p[0] >= 0xE1u && p[0] <= 0xEFu;
    }
    if (n == 4) {
        if ((p[1] & 0xC0u) != 0x80u || (p[2] & 0xC0u) != 0x80u || (p[3] & 0xC0u) != 0x80u) return false;
        if (p[0] == 0xF0u) return p[1] >= 0x90u;
        if (p[0] == 0xF4u) return p[1] <= 0x8Fu;
        return p[0] >= 0xF1u && p[0] <= 0xF3u;
    }
    return false;
}

static char *sanitize_notif_text(const char *src, size_t max_bytes, bool allow_newlines, bool escape_markup) {
    if (!src || max_bytes == 0) {
        return xstrdup("");
    }
    char *out = malloc(max_bytes + 1);
    if (!out) {
        return nullptr;
    }
    size_t len = strlen(src);
    size_t i = 0;
    size_t j = 0;
    while (i < len) {
        unsigned char ch = (unsigned char)src[i];
        if (ch < 0x80u) {
            i++;
            if (ch < 0x20u || ch == 0x7Fu) {
                if (allow_newlines && (ch == '\n' || ch == '\t')) {
                    if (j + 1 > max_bytes) break;
                    out[j++] = (char)ch;
                }
                continue;
            }
            const char *rep = nullptr;
            size_t rep_len = 0;
            if (escape_markup && ch == '&') { rep = "&amp;"; rep_len = 5; }
            else if (escape_markup && ch == '<') { rep = "&lt;"; rep_len = 4; }
            else if (escape_markup && ch == '>') { rep = "&gt;"; rep_len = 4; }
            if (rep) {
                if (j + rep_len > max_bytes) break;
                memcpy(out + j, rep, rep_len);
                j += rep_len;
            } else {
                if (j + 1 > max_bytes) break;
                out[j++] = (char)ch;
            }
        } else {
            size_t n = utf8_seq_len(ch);
            if (n == 0 || i + n > len || !valid_utf8_seq((const unsigned char *)src + i, n)) {
                i++;
                continue;
            }
            if (j + n > max_bytes) break;
            memcpy(out + j, src + i, n);
            j += n;
            i += n;
        }
    }
    out[j] = '\0';
    return out;
}

static int append_dict_u8(sd_bus_message *m, const char *key, uint8_t val) {
    int r = sd_bus_message_open_container(m, 'e', "sv");
    if (r < 0) return r;
    r = sd_bus_message_append(m, "s", key);
    if (r < 0) return r;
    r = sd_bus_message_append(m, "v", "y", val);
    if (r < 0) return r;
    return sd_bus_message_close_container(m);
}

int blood_desktop_notify(
    blood_desktop *ctx,
    const char *app_name,
    const char *summary,
    const char *body,
    const char *icon_name,
    uint32_t replaces_id,
    int32_t urgency,
    int32_t expire_ms
) {
    if (!ctx || !ctx->bus || ctx->notify_count >= BLOOD_MAX_INFLIGHT_NOTIFS) {
        return 0;
    }
    char *clean_app = sanitize_notif_text(app_name && app_name[0] ? app_name : "Ribo", 128, false, false);
    char *clean_summary = sanitize_notif_text(summary ? summary : "", 256, false, false);
    char *clean_body = sanitize_notif_text(body ? body : "", 1024, true, true);
    char *clean_icon = sanitize_notif_text(
        icon_name && icon_name[0] ? icon_name : (ctx->tray_icon_name ? ctx->tray_icon_name : "ribo"),
        128, false, false
    );
    if (!clean_app || !clean_summary || !clean_body || !clean_icon) {
        free(clean_app);
        free(clean_summary);
        free(clean_body);
        free(clean_icon);
        return -ENOMEM;
    }
    if (clean_summary[0] == '\0') {
        free(clean_app);
        free(clean_summary);
        free(clean_body);
        free(clean_icon);
        return 0;
    }

    uint8_t clamped_urgency = urgency <= 0 ? 0u : (urgency >= 2 ? 2u : (uint8_t)urgency);
    int32_t clamped_expire = expire_ms < -1 ? -1 : expire_ms;

    sd_bus_message *m = nullptr;
    int r = sd_bus_message_new_method_call(
        ctx->bus,
        &m,
        BLOOD_NOTIF_DEST,
        BLOOD_NOTIF_PATH,
        BLOOD_NOTIF_IFACE,
        "Notify"
    );
    if (r >= 0) {
        r = sd_bus_message_append(m, "susss", clean_app, replaces_id, clean_icon, clean_summary, clean_body);
    }
    if (r >= 0) {
        r = sd_bus_message_open_container(m, 'a', "s");
    }
    if (r >= 0) {
        r = sd_bus_message_close_container(m);
    }
    if (r >= 0) {
        r = sd_bus_message_open_container(m, 'a', "{sv}");
    }
    if (r >= 0 && ctx->app_id && ctx->app_id[0] != '\0') {
        r = append_dict_str(m, "desktop-entry", ctx->app_id);
    }
    if (r >= 0) {
        r = append_dict_u8(m, "urgency", clamped_urgency);
    }
    if (r >= 0) {
        r = sd_bus_message_close_container(m);
    }
    if (r >= 0) {
        r = sd_bus_message_append(m, "i", clamped_expire);
    }

    free(clean_app);
    free(clean_summary);
    free(clean_body);
    free(clean_icon);

    if (r < 0) {
        if (m) sd_bus_message_unref(m);
        return bus_transport_failed(r) ? 0 : r;
    }

    notify_call *nc = calloc(1, sizeof(*nc));
    if (!nc) {
        sd_bus_message_unref(m);
        return -ENOMEM;
    }
    nc->ctx = ctx;
    r = sd_bus_call_async(ctx->bus, &nc->call_slot, m, on_notify_reply, nc, 0);
    sd_bus_message_unref(m);
    if (r < 0) {
        free(nc);
        return bus_transport_failed(r) ? 0 : r;
    }
    nc->next = ctx->notify_calls;
    ctx->notify_calls = nc;
    ctx->notify_count++;
    return 1;
}

int blood_desktop_query_color_scheme(blood_desktop *ctx) {
    if (!ctx || !ctx->bus) {
        return -ENOTCONN;
    }
    sd_bus_error error = SD_BUS_ERROR_NULL;
    sd_bus_message *call = nullptr;
    sd_bus_message *reply = nullptr;
    int r = sd_bus_message_new_method_call(
        ctx->bus,
        &call,
        BLOOD_PORTAL_DEST,
        BLOOD_PORTAL_PATH,
        BLOOD_PORTAL_SETTINGS_IFACE,
        "ReadOne"
    );
    if (r < 0) {
        return r;
    }
    r = sd_bus_message_append(call, "ss", BLOOD_APPEARANCE_NS, BLOOD_COLOR_SCHEME_KEY);
    if (r < 0) {
        sd_bus_message_unref(call);
        return r;
    }
    r = sd_bus_call(ctx->bus, call, 500000ULL, &error, &reply);
    sd_bus_message_unref(call);
    if (r < 0) {
        sd_bus_error_free(&error);
        return r;
    }
    uint32_t raw = 0;
    r = read_variant_u32_nested(reply, &raw);
    sd_bus_message_unref(reply);
    sd_bus_error_free(&error);
    if (r < 0) {
        return r;
    }
    ctx->color_scheme = normalize_color_scheme(raw);
    return ctx->color_scheme;
}

int blood_desktop_subscribe_color_scheme(blood_desktop *ctx) {
    if (!ctx || !ctx->bus) {
        return -ENOTCONN;
    }
    if (ctx->settings_slot) {
        return 0;
    }
    return sd_bus_match_signal(
        ctx->bus,
        &ctx->settings_slot,
        BLOOD_PORTAL_DEST,
        BLOOD_PORTAL_PATH,
        BLOOD_PORTAL_SETTINGS_IFACE,
        "SettingChanged",
        on_setting_changed,
        ctx
    );
}

int blood_desktop_get_color_scheme(const blood_desktop *ctx) {
    if (!ctx) {
        return BLOOD_COLOR_SCHEME_NO_PREFERENCE;
    }
    return ctx->color_scheme;
}

int blood_desktop_tray_register(
    blood_desktop *ctx,
    const char *tray_id,
    const char *title,
    const char *icon_name
) {
    if (!ctx || !ctx->bus) {
        return -ENOTCONN;
    }
    if (tray_id && tray_id[0] != '\0') {
        int r = replace_str(&ctx->tray_id, tray_id);
        if (r < 0) {
            return r;
        }
    }
    if (title && title[0] != '\0') {
        int r = replace_str(&ctx->tray_title, title);
        if (r < 0) {
            return r;
        }
    }
    if (icon_name && icon_name[0] != '\0') {
        int r = replace_str(&ctx->tray_icon_name, icon_name);
        if (r < 0) {
            return r;
        }
    }
    if (!ctx->sni_slot) {
        int r = sd_bus_add_object_vtable(
            ctx->bus,
            &ctx->sni_slot,
            BLOOD_SNI_PATH,
            BLOOD_SNI_IFACE,
            sni_vtable,
            ctx
        );
        if (r < 0) {
            return r;
        }
    }
    if (!ctx->menu_slot) {
        int r = sd_bus_add_object_vtable(
            ctx->bus,
            &ctx->menu_slot,
            BLOOD_DBUSMENU_PATH,
            BLOOD_DBUSMENU_IFACE,
            menu_vtable,
            ctx
        );
        if (r < 0) {
            return r;
        }
    }
    if (!ctx->watcher_slot) {
        (void)sd_bus_match_signal(
            ctx->bus,
            &ctx->watcher_slot,
            "org.freedesktop.DBus",
            "/org/freedesktop/DBus",
            "org.freedesktop.DBus",
            "NameOwnerChanged",
            on_watcher_owner_changed,
            ctx
        );
    }
    ctx->tray_exported = 1;
    register_with_watcher_async(ctx);
    return 0;
}

int blood_desktop_tray_set_title(blood_desktop *ctx, const char *title) {
    if (!ctx) {
        return -EINVAL;
    }
    int r = replace_str(&ctx->tray_title, title ? title : "");
    if (r < 0) {
        return r;
    }
    if (ctx->bus && ctx->tray_exported) {
        (void)sd_bus_emit_signal(ctx->bus, BLOOD_SNI_PATH, BLOOD_SNI_IFACE, "NewTitle", "");
    }
    return 0;
}

int blood_desktop_tray_set_icon(blood_desktop *ctx, const char *icon_name) {
    if (!ctx) {
        return -EINVAL;
    }
    int r = replace_str(&ctx->tray_icon_name, icon_name ? icon_name : "");
    if (r < 0) {
        return r;
    }
    if (ctx->bus && ctx->tray_exported) {
        (void)sd_bus_emit_signal(ctx->bus, BLOOD_SNI_PATH, BLOOD_SNI_IFACE, "NewIcon", "");
    }
    return 0;
}

int blood_desktop_tray_set_menu(
    blood_desktop *ctx,
    const blood_tray_item *items,
    size_t count
) {
    if (!ctx) {
        return -EINVAL;
    }
    owned_tray_item *copy = nullptr;
    if (count > 0) {
        if (!items) {
            return -EINVAL;
        }
        copy = calloc(count, sizeof(*copy));
        if (!copy) {
            return -ENOMEM;
        }
        int32_t next_auto_id = 100000;
        for (size_t i = 0; i < count; i++) {
            copy[i].id = items[i].id;
            copy[i].effective_id = (items[i].id > 0) ? items[i].id : next_auto_id++;
            copy[i].kind = items[i].kind;
            copy[i].checked = items[i].checked ? 1 : 0;
            copy[i].enabled = items[i].enabled ? 1 : 0;
            copy[i].label = xstrdup(items[i].label ? items[i].label : "");
            copy[i].sublabel = xstrdup(items[i].sublabel ? items[i].sublabel : "");
            if (!copy[i].label || !copy[i].sublabel) {
                free_menu_items(copy, count);
                return -ENOMEM;
            }
        }
    }
    free_menu_items(ctx->menu_items, ctx->menu_count);
    ctx->menu_items = copy;
    ctx->menu_count = count;
    ctx->menu_revision++;
    if (ctx->bus && ctx->tray_exported) {
        (void)sd_bus_emit_signal(
            ctx->bus,
            BLOOD_DBUSMENU_PATH,
            BLOOD_DBUSMENU_IFACE,
            "LayoutUpdated",
            "ui",
            ctx->menu_revision,
            (int32_t)0
        );
    }
    return 0;
}

static int fill_sockaddr(const char *socket_path, struct sockaddr_un *addr) {
    if (!socket_path || socket_path[0] == '\0') {
        return -EINVAL;
    }
    size_t len = strlen(socket_path);
    if (len >= sizeof(addr->sun_path)) {
        return -ENAMETOOLONG;
    }
    memset(addr, 0, sizeof(*addr));
    addr->sun_family = AF_UNIX;
    memcpy(addr->sun_path, socket_path, len);
    return 0;
}

int blood_desktop_socket_listen(blood_desktop *ctx, const char *socket_path) {
    if (!ctx || !socket_path) {
        return -EINVAL;
    }
    struct sockaddr_un addr;
    int r = fill_sockaddr(socket_path, &addr);
    if (r < 0) {
        return r;
    }

    int probe = socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (probe >= 0) {
        int cr = connect(probe, (const struct sockaddr *)&addr, sizeof(addr));
        int cerr = errno;
        close(probe);
        if (cr == 0 || (cr < 0 && cerr == EINPROGRESS)) {
            return -EADDRINUSE;
        }
        if (cr < 0 && (cerr == ECONNREFUSED || cerr == ENOENT)) {
            (void)unlink(socket_path);
        }
    }

    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (fd < 0) {
        return -errno;
    }
    if (bind(fd, (const struct sockaddr *)&addr, sizeof(addr)) < 0) {
        int err = -errno;
        close(fd);
        return err;
    }
    if (chmod(socket_path, 0600) < 0) {
        int err = -errno;
        close(fd);
        (void)unlink(socket_path);
        return err;
    }
    if (listen(fd, 8) < 0) {
        int err = -errno;
        close(fd);
        (void)unlink(socket_path);
        return err;
    }
    if (ctx->listen_fd >= 0) {
        close(ctx->listen_fd);
    }
    if (ctx->socket_path) {
        (void)unlink(ctx->socket_path);
    }
    ctx->listen_fd = fd;
    r = replace_str(&ctx->socket_path, socket_path);
    if (r < 0) {
        close(fd);
        ctx->listen_fd = -1;
        (void)unlink(socket_path);
        return r;
    }
    return fd;
}

int blood_desktop_socket_get_fd(const blood_desktop *ctx) {
    if (!ctx) {
        return -1;
    }
    return ctx->listen_fd;
}

int blood_desktop_socket_send(
    const char *socket_path,
    const char *url,
    const char *activation_token
) {
    struct sockaddr_un addr;
    int r = fill_sockaddr(socket_path, &addr);
    if (r < 0) {
        return r;
    }
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) {
        return -errno;
    }
    if (connect(fd, (const struct sockaddr *)&addr, sizeof(addr)) < 0) {
        int err = -errno;
        close(fd);
        return err;
    }
    char *line = nullptr;
    size_t len = 0;
    size_t cap = 0;
    r = buf_append_str(&line, &len, &cap, "{\"url\":");
    if (r >= 0) {
        r = buf_append_json_str(&line, &len, &cap, url ? url : "");
    }
    if (r >= 0) {
        r = buf_append_str(&line, &len, &cap, ",\"activation_token\":");
    }
    if (r >= 0) {
        r = buf_append_json_str(&line, &len, &cap, activation_token ? activation_token : "");
    }
    if (r >= 0) {
        r = buf_append_str(&line, &len, &cap, "}\n");
    }
    if (r >= 0) {
        size_t sent = 0;
        while (sent < len) {
            ssize_t n = write(fd, line + sent, len - sent);
            if (n < 0) {
                if (errno == EINTR) {
                    continue;
                }
                r = -errno;
                break;
            }
            sent += (size_t)n;
        }
    }
    free(line);
    close(fd);
    return r;
}

/* -------------------------------------------------------------------------
 * Cross-platform desktop POSIX helpers
 * ------------------------------------------------------------------------- */

static int64_t monotonic_ms(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) {
        return 0;
    }
    return (int64_t)ts.tv_sec * 1000LL + (int64_t)(ts.tv_nsec / 1000000L);
}

int64_t blood_desktop_realpath(const char *path, uint8_t *out, size_t cap) {
    if (!path || !out || cap == 0) {
        return -EINVAL;
    }
    char resolved[PATH_MAX];
    if (!realpath(path, resolved)) {
        return -errno;
    }
    size_t len = strlen(resolved);
    if (len > cap) {
        return -ERANGE;
    }
    memcpy(out, resolved, len);
    return (int64_t)len;
}

int blood_desktop_lstat_info(
    const char *path,
    int32_t *out_kind,
    uint64_t *out_size,
    uint32_t *out_mode
) {
    if (!path || !out_kind || !out_size || !out_mode) {
        return -EINVAL;
    }
    struct stat st;
    if (lstat(path, &st) != 0) {
        if (errno == ENOENT || errno == ENOTDIR) {
            *out_kind = 0;
            *out_size = 0;
            *out_mode = 0;
            return 0;
        }
        return -errno;
    }
    if (S_ISREG(st.st_mode)) {
        *out_kind = 1;
    } else if (S_ISDIR(st.st_mode)) {
        *out_kind = 2;
    } else if (S_ISLNK(st.st_mode)) {
        *out_kind = 3;
    } else {
        *out_kind = 4;
    }
    *out_size = (uint64_t)(st.st_size < 0 ? 0 : st.st_size);
    *out_mode = (uint32_t)(st.st_mode & 07777);
    return 0;
}

int blood_desktop_chmod(const char *path, uint32_t mode) {
    if (!path) {
        return -EINVAL;
    }
    if (chmod(path, (mode_t)(mode & 07777)) != 0) {
        return -errno;
    }
    return 0;
}

int blood_desktop_fchmod_dir_nofollow(const char *path, uint32_t mode) {
    if (!path) {
        return -EINVAL;
    }
    int fd = open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) {
        return -errno;
    }
    int rc = 0;
    if (fchmod(fd, (mode_t)(mode & 07777)) != 0) {
        rc = -errno;
    }
    close(fd);
    return rc;
}

int blood_desktop_symlink(const char *target, const char *link_path) {
    if (!target || !link_path) {
        return -EINVAL;
    }
    if (symlink(target, link_path) != 0) {
        return -errno;
    }
    return 0;
}

int blood_desktop_hardlink(const char *old_path, const char *new_path) {
    if (!old_path || !new_path) {
        return -EINVAL;
    }
    if (link(old_path, new_path) != 0) {
        return -errno;
    }
    return 0;
}

int blood_desktop_flock_acquire(const char *lock_path) {
    if (!lock_path) {
        return -EINVAL;
    }
    int fd = open(lock_path, O_RDWR | O_CREAT | O_CLOEXEC, 0600);
    if (fd < 0) {
        return -errno;
    }
    while (flock(fd, LOCK_EX) != 0) {
        if (errno != EINTR) {
            int err = -errno;
            close(fd);
            return err;
        }
    }
    return fd;
}

void blood_desktop_flock_release(int fd) {
    if (fd >= 0) {
        (void)flock(fd, LOCK_UN);
        close(fd);
    }
}

int64_t blood_desktop_pid_program(int32_t pid, uint8_t *out, size_t cap) {
    if (pid <= 0 || !out || cap == 0) {
        return 0;
    }
    char proc_path[64];
    int n = snprintf(proc_path, sizeof(proc_path), "/proc/%d/exe", (int)pid);
    if (n <= 0 || (size_t)n >= sizeof(proc_path)) {
        return 0;
    }
    char buf[PATH_MAX];
    ssize_t len = readlink(proc_path, buf, sizeof(buf) - 1);
    if (len <= 0) {
        return 0;
    }
    if ((size_t)len > cap) {
        return -ERANGE;
    }
    memcpy(out, buf, (size_t)len);
    return (int64_t)len;
}

static int64_t read_line_timeout(int fd, uint8_t *buf, size_t cap, int32_t timeout_ms) {
    size_t used = 0;
    int64_t end_ms = monotonic_ms() + (timeout_ms > 0 ? timeout_ms : 5000);
    while (used < cap) {
        int64_t rem = end_ms - monotonic_ms();
        if (rem <= 0) {
            return -ETIMEDOUT;
        }
        struct pollfd pfd = { .fd = fd, .events = POLLIN, .revents = 0 };
        int pr = poll(&pfd, 1, (int)rem);
        if (pr < 0) {
            if (errno == EINTR) {
                continue;
            }
            return -errno;
        }
        if (pr == 0) {
            return -ETIMEDOUT;
        }
        ssize_t n = read(fd, buf + used, cap - used);
        if (n < 0) {
            if (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK) {
                continue;
            }
            return -errno;
        }
        if (n == 0) {
            break;
        }
        for (ssize_t i = 0; i < n; i++) {
            if (buf[used + (size_t)i] == '\n') {
                return (int64_t)(used + (size_t)i);
            }
        }
        used += (size_t)n;
    }
    return (int64_t)used;
}

static int write_all_fd(int fd, const uint8_t *data, size_t len) {
    size_t sent = 0;
    while (sent < len) {
        ssize_t n = write(fd, data + sent, len - sent);
        if (n < 0) {
            if (errno == EINTR) {
                continue;
            }
            return -errno;
        }
        sent += (size_t)n;
    }
    return 0;
}

int64_t blood_desktop_unix_exchange(
    const char *sock_path,
    const uint8_t *req,
    size_t req_len,
    uint8_t *resp,
    size_t resp_cap,
    int32_t timeout_ms
) {
    struct sockaddr_un addr;
    int r = fill_sockaddr(sock_path, &addr);
    if (r < 0) {
        return r;
    }
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) {
        return -errno;
    }
    if (connect(fd, (const struct sockaddr *)&addr, sizeof(addr)) < 0) {
        int err = -errno;
        close(fd);
        return err;
    }
    if (req_len > 0 && req != nullptr) {
        r = write_all_fd(fd, req, req_len);
        if (r < 0) {
            close(fd);
            return r;
        }
    }
    const uint8_t nl = '\n';
    if (req_len == 0 || req == nullptr || req[req_len - 1] != '\n') {
        r = write_all_fd(fd, &nl, 1);
        if (r < 0) {
            close(fd);
            return r;
        }
    }
    int64_t got = read_line_timeout(fd, resp, resp_cap, timeout_ms);
    close(fd);
    return got;
}

int blood_desktop_unix_bind_listen(const char *sock_path) {
    struct sockaddr_un addr;
    int r = fill_sockaddr(sock_path, &addr);
    if (r < 0) {
        return r;
    }
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) {
        return -errno;
    }
    (void)unlink(sock_path);
    if (bind(fd, (const struct sockaddr *)&addr, sizeof(addr)) < 0) {
        int err = -errno;
        close(fd);
        return err;
    }
    (void)chmod(sock_path, 0600);
    if (listen(fd, 16) < 0) {
        int err = -errno;
        close(fd);
        (void)unlink(sock_path);
        return err;
    }
    return fd;
}

int64_t blood_desktop_unix_accept_read(
    int listen_fd,
    uint8_t *req,
    size_t req_cap,
    int32_t timeout_ms,
    int *out_client_fd
) {
    if (listen_fd < 0 || !out_client_fd || !req || req_cap == 0) {
        return -EINVAL;
    }
    *out_client_fd = -1;
    struct pollfd pfd = { .fd = listen_fd, .events = POLLIN, .revents = 0 };
    int pr = poll(&pfd, 1, timeout_ms > 0 ? timeout_ms : 5000);
    if (pr < 0) {
        return -errno;
    }
    if (pr == 0) {
        return -ETIMEDOUT;
    }
    int cfd = accept4(listen_fd, nullptr, nullptr, SOCK_CLOEXEC);
    if (cfd < 0) {
        return -errno;
    }
    int64_t n = read_line_timeout(cfd, req, req_cap, timeout_ms);
    if (n < 0) {
        close(cfd);
        return n;
    }
    *out_client_fd = cfd;
    return n;
}

int blood_desktop_unix_reply_close(int client_fd, const uint8_t *resp, size_t resp_len) {
    if (client_fd < 0) {
        return -EINVAL;
    }
    int r = 0;
    if (resp_len > 0 && resp != nullptr) {
        r = write_all_fd(client_fd, resp, resp_len);
    }
    if (r >= 0 && (resp_len == 0 || resp == nullptr || resp[resp_len - 1] != '\n')) {
        const uint8_t nl = '\n';
        r = write_all_fd(client_fd, &nl, 1);
    }
    close(client_fd);
    return r;
}

void blood_desktop_unix_close(int fd) {
    if (fd >= 0) {
        close(fd);
    }
}

static void drain_pipe_nonblock(int fd, uint8_t *buf, size_t cap, uint64_t *len, int *closed) {
    uint8_t discard[4096];
    for (;;) {
        uint8_t *dst = (*len < cap) ? (buf + *len) : discard;
        size_t want = (*len < cap) ? (cap - *len) : sizeof(discard);
        ssize_t n = read(fd, dst, want);
        if (n > 0) {
            if (*len < cap) {
                *len += (uint64_t)n;
            }
            continue;
        }
        if (n == 0) {
            *closed = 1;
            return;
        }
        if (errno == EINTR) {
            continue;
        }
        if (errno == EAGAIN || errno == EWOULDBLOCK) {
            return;
        }
        *closed = 1;
        return;
    }
}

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
) {
    if (!program || !res) {
        return -EINVAL;
    }
    res->end_kind = 0;
    res->code = 0;
    res->out_len = 0;
    res->err_len = 0;

    /* Split zero-separated args_blob into argv[] */
    size_t argc = 1; /* program */
    if (args_blob && args_len > 0) {
        size_t pos = 0;
        while (pos < args_len) {
            argc++;
            const uint8_t *nul = memchr(args_blob + pos, 0, args_len - pos);
            if (!nul) {
                break;
            }
            pos = (size_t)(nul - args_blob) + 1;
        }
    }
    char **argv = calloc(argc + 1, sizeof(char *));
    if (!argv) {
        res->end_kind = -ENOMEM;
        return -ENOMEM;
    }
    argv[0] = strdup(program);
    size_t ai = 1;
    if (args_blob && args_len > 0) {
        size_t pos = 0;
        while (pos < args_len && ai < argc) {
            const uint8_t *nul = memchr(args_blob + pos, 0, args_len - pos);
            size_t slen = nul ? (size_t)(nul - (args_blob + pos)) : (args_len - pos);
            argv[ai] = malloc(slen + 1);
            if (!argv[ai]) {
                for (size_t k = 0; k < ai; k++) {
                    free(argv[k]);
                }
                free(argv);
                res->end_kind = -ENOMEM;
                return -ENOMEM;
            }
            if (slen > 0) {
                memcpy(argv[ai], args_blob + pos, slen);
            }
            argv[ai][slen] = '\0';
            ai++;
            if (!nul) {
                break;
            }
            pos += slen + 1;
        }
    }
    argv[ai] = nullptr;

    int out_pipe[2] = { -1, -1 };
    int err_pipe[2] = { -1, -1 };
    int exec_pipe[2] = { -1, -1 };
    if (keep_stdout && pipe2(out_pipe, O_CLOEXEC | O_NONBLOCK) != 0) {
        int e = -errno;
        for (size_t k = 0; k < ai; k++) {
            free(argv[k]);
        }
        free(argv);
        res->end_kind = e;
        return e;
    }
    if (pipe2(err_pipe, O_CLOEXEC | O_NONBLOCK) != 0) {
        int e = -errno;
        if (out_pipe[0] >= 0) {
            close(out_pipe[0]);
            close(out_pipe[1]);
        }
        for (size_t k = 0; k < ai; k++) {
            free(argv[k]);
        }
        free(argv);
        res->end_kind = e;
        return e;
    }
    if (pipe2(exec_pipe, O_CLOEXEC) != 0) {
        int e = -errno;
        if (out_pipe[0] >= 0) {
            close(out_pipe[0]);
            close(out_pipe[1]);
        }
        close(err_pipe[0]);
        close(err_pipe[1]);
        for (size_t k = 0; k < ai; k++) {
            free(argv[k]);
        }
        free(argv);
        res->end_kind = e;
        return e;
    }

    pid_t pid = fork();
    if (pid < 0) {
        int e = -errno;
        if (out_pipe[0] >= 0) {
            close(out_pipe[0]);
            close(out_pipe[1]);
        }
        close(err_pipe[0]);
        close(err_pipe[1]);
        close(exec_pipe[0]);
        close(exec_pipe[1]);
        for (size_t k = 0; k < ai; k++) {
            free(argv[k]);
        }
        free(argv);
        res->end_kind = e;
        return e;
    }

    if (pid == 0) {
        /* Child: lead own process group, default signals, empty mask */
        (void)setpgid(0, 0);
        sigset_t empty;
        sigemptyset(&empty);
        (void)sigprocmask(SIG_SETMASK, &empty, nullptr);
        for (int s = 1; s < NSIG; s++) {
            if (s != SIGKILL && s != SIGSTOP) {
                (void)signal(s, SIG_DFL);
            }
        }
        int devnull_r = open("/dev/null", O_RDONLY | O_CLOEXEC);
        if (devnull_r >= 0) {
            (void)dup2(devnull_r, STDIN_FILENO);
            if (devnull_r > 2) {
                close(devnull_r);
            }
        }
        if (keep_stdout && out_pipe[1] >= 0) {
            (void)fcntl(out_pipe[1], F_SETFL, 0);
            (void)dup2(out_pipe[1], STDOUT_FILENO);
        } else {
            int devnull_w = open("/dev/null", O_WRONLY | O_CLOEXEC);
            if (devnull_w >= 0) {
                (void)dup2(devnull_w, STDOUT_FILENO);
                if (devnull_w > 2) {
                    close(devnull_w);
                }
            }
        }
        (void)fcntl(err_pipe[1], F_SETFL, 0);
        (void)dup2(err_pipe[1], STDERR_FILENO);
        if (cwd && cwd[0] != '\0') {
            if (chdir(cwd) != 0) {
                int ce = errno;
                (void)write(exec_pipe[1], &ce, sizeof(ce));
                _exit(127);
            }
        }
        execv(program, argv);
        int ee = errno;
        (void)write(exec_pipe[1], &ee, sizeof(ee));
        _exit(127);
    }

    /* Parent */
    (void)setpgid(pid, pid);
    for (size_t k = 0; k < ai; k++) {
        free(argv[k]);
    }
    free(argv);
    if (out_pipe[1] >= 0) {
        close(out_pipe[1]);
    }
    close(err_pipe[1]);
    close(exec_pipe[1]);

    int exec_err = 0;
    ssize_t en = read(exec_pipe[0], &exec_err, sizeof(exec_err));
    close(exec_pipe[0]);
    if (en == (ssize_t)sizeof(exec_err) && exec_err > 0) {
        int st = 0;
        while (waitpid(pid, &st, 0) < 0 && errno == EINTR) {
        }
        if (out_pipe[0] >= 0) {
            close(out_pipe[0]);
        }
        close(err_pipe[0]);
        res->end_kind = -exec_err;
        return -exec_err;
    }

    int out_closed = (out_pipe[0] < 0) ? 1 : 0;
    int err_closed = 0;
    int reaped = 0;
    int status = 0;
    int timed_out = 0;
    int64_t deadline = monotonic_ms() + (deadline_ms > 0 ? deadline_ms : 30000);
    int64_t exit_grace_end = 0;
    int64_t term_grace_end = 0;
    int sent_term = 0;

    while (!reaped || !out_closed || !err_closed) {
        struct pollfd pfds[2];
        nfds_t nfds = 0;
        if (!out_closed) {
            pfds[nfds++] = (struct pollfd){ .fd = out_pipe[0], .events = POLLIN, .revents = 0 };
        }
        if (!err_closed) {
            pfds[nfds++] = (struct pollfd){ .fd = err_pipe[0], .events = POLLIN, .revents = 0 };
        }
        int wait_ms = 20;
        int64_t now = monotonic_ms();
        if (!reaped && !sent_term) {
            int64_t rem = deadline - now;
            if (rem <= 0) {
                timed_out = 1;
                sent_term = 1;
                (void)kill(-pid, SIGTERM);
                int g = term_grace_ms >= 0 ? term_grace_ms : 2000;
                term_grace_end = now + g;
            } else if (rem < wait_ms) {
                wait_ms = (int)rem;
            }
        }
        if (nfds > 0) {
            (void)poll(pfds, nfds, wait_ms);
        } else {
            struct timespec ts = { .tv_sec = 0, .tv_nsec = 20 * 1000 * 1000L };
            (void)nanosleep(&ts, nullptr);
        }
        if (!out_closed) {
            drain_pipe_nonblock(out_pipe[0], out_buf, out_cap, &res->out_len, &out_closed);
        }
        if (!err_closed) {
            drain_pipe_nonblock(err_pipe[0], err_buf, err_cap, &res->err_len, &err_closed);
        }
        now = monotonic_ms();
        if (sent_term && !reaped) {
            /* Keep leader unreaped during grace so pgid cannot be recycled while members run handlers. */
            if (kill(-pid, 0) != 0 || now >= term_grace_end) {
                (void)kill(-pid, SIGKILL);
                int w = waitpid(pid, &status, 0);
                if (w > 0 || (w < 0 && errno == ECHILD)) {
                    reaped = 1;
                    exit_grace_end = now + 500;
                }
            }
        } else if (!reaped) {
            pid_t w = waitpid(pid, &status, WNOHANG);
            if (w == pid) {
                reaped = 1;
                exit_grace_end = now + 500;
            }
        }
        if (reaped && (out_closed && err_closed)) {
            break;
        }
        if (reaped && now >= exit_grace_end) {
            break;
        }
    }

    if (out_pipe[0] >= 0) {
        close(out_pipe[0]);
    }
    close(err_pipe[0]);

    if (timed_out) {
        res->end_kind = 2;
        res->code = 0;
    } else if (WIFEXITED(status)) {
        res->end_kind = 0;
        res->code = (int32_t)WEXITSTATUS(status);
    } else if (WIFSIGNALED(status)) {
        res->end_kind = 1;
        res->code = (int32_t)WTERMSIG(status);
    } else {
        res->end_kind = 0;
        res->code = -1;
    }
    return 0;
}
