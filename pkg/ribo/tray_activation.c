// DBusMenu clicks carry no activation token. Keep the mapping on the host
// display so its regular event loop drives both protocols without a roundtrip.
#include "../ribo_host/host_internal.h"
#include "../ribo_host/protocols/xdg-activation-v1-client-protocol.h"
#include "protocols/wlr-foreign-toplevel-management-unstable-v1-client-protocol.h"
#include <stdlib.h>
#include <string.h>

extern void blood_host_window_activate(uint64_t, const uint8_t *, uint64_t);

typedef struct zwlr_foreign_toplevel_handle_v1 Handle;
typedef struct zwlr_foreign_toplevel_manager_v1 Manager;

struct view {
    struct wl_list link;
    Handle *handle;
    char *initial_title;
    bool ours, mapped;
};

static struct {
    struct wl_registry *registry;
    struct wl_seat *seat;
    Manager *manager;
    struct wl_list views;
    char *app_id;
    struct xdg_activation_v1 *activation;
    struct xdg_activation_token_v1 *token;
    uint64_t target;
} tray;

static void closed(void *data, Handle *handle) {
    struct view *view = data;
    wl_list_remove(&view->link);
    zwlr_foreign_toplevel_handle_v1_destroy(handle);
    free(view->initial_title);
    free(view);
}

static void title(void *data, Handle *handle, const char *value) {
    struct view *view = data;
    if (!view->initial_title) view->initial_title = strdup(value);
}

static void app_id(void *data, Handle *handle, const char *value) {
    struct view *view = data;
    view->ours = strcmp(value, tray.app_id) == 0;
}

static void done(void *data, Handle *handle) {
    struct view *view = data;
    if (!view->ours || !view->initial_title) {
        closed(view, handle);
        return;
    }
    view->mapped = true;
}

static void output(void *data, Handle *handle, struct wl_output *out) {}
static void state(void *data, Handle *handle, struct wl_array *states) {}

static const struct zwlr_foreign_toplevel_handle_v1_listener view_events = {
    .title = title, .app_id = app_id, .output_enter = output, .output_leave = output,
    .state = state, .done = done, .closed = closed,
};

static void toplevel(void *data, Manager *manager, Handle *handle) {
    struct view *view = calloc(1, sizeof(*view));
    if (!view) {
        zwlr_foreign_toplevel_handle_v1_destroy(handle);
        return;
    }
    view->handle = handle;
    wl_list_insert(&tray.views, &view->link);
    zwlr_foreign_toplevel_handle_v1_add_listener(handle, &view_events, view);
}

static void finished(void *data, Manager *manager) {
    zwlr_foreign_toplevel_manager_v1_destroy(manager);
    tray.manager = NULL;
}

static const struct zwlr_foreign_toplevel_manager_v1_listener manager_events = { toplevel, finished };

static void global(void *data, struct wl_registry *registry, uint32_t name, const char *iface, uint32_t version) {
    if (!tray.manager && strcmp(iface, zwlr_foreign_toplevel_manager_v1_interface.name) == 0) {
        tray.manager = wl_registry_bind(registry, name, &zwlr_foreign_toplevel_manager_v1_interface, 1);
        if (tray.manager) zwlr_foreign_toplevel_manager_v1_add_listener(tray.manager, &manager_events, NULL);
    } else if (!tray.seat && strcmp(iface, wl_seat_interface.name) == 0) {
        tray.seat = wl_registry_bind(registry, name, &wl_seat_interface, 1);
    } else if (!tray.activation && strcmp(iface, xdg_activation_v1_interface.name) == 0) {
        tray.activation = wl_registry_bind(registry, name, &xdg_activation_v1_interface, 1);
    }
}

static void removed(void *data, struct wl_registry *registry, uint32_t name) {}
static const struct wl_registry_listener globals = { global, removed };

void ribo_tray_open(const uint8_t *id, uint64_t len) {
    struct wl_display *display = bp_wl_display_raw(bp_wl_display_get());
    if (!display) return;
    tray.app_id = strndup((const char *)id, len);
    if (!tray.app_id) return;
    wl_list_init(&tray.views);
    tray.registry = wl_display_get_registry(display);
    if (tray.registry) wl_registry_add_listener(tray.registry, &globals, NULL);
}

static void token_ready(void *data, struct xdg_activation_token_v1 *token, const char *value) {
    blood_host_window_activate(tray.target, (const uint8_t *)value, strlen(value));
    xdg_activation_token_v1_destroy(token);
    tray.token = NULL;
}

static const struct xdg_activation_token_v1_listener token_events = { token_ready };

void ribo_tray_activate(uint64_t target, const uint8_t *id, uint64_t len) {
    if (!tray.app_id) return;
    if (tray.token) {
        xdg_activation_token_v1_destroy(tray.token);
        tray.token = NULL;
    }
    if (tray.seat && tray.manager) {
        struct view *view;
        wl_list_for_each(view, &tray.views, link) {
            if (view->mapped && strlen(view->initial_title) == len && !memcmp(view->initial_title, id, len)) {
                zwlr_foreign_toplevel_handle_v1_activate(view->handle, tray.seat);
                return;
            }
        }
    }
    // Compositors without foreign-toplevel management arbitrate focus via XDG.
    if (!tray.activation) return;
    tray.target = target;
    tray.token = xdg_activation_v1_get_activation_token(tray.activation);
    if (!tray.token) return;
    xdg_activation_token_v1_add_listener(tray.token, &token_events, NULL);
    xdg_activation_token_v1_set_app_id(tray.token, tray.app_id);
    xdg_activation_token_v1_commit(tray.token);
}

void ribo_tray_close(void) {
    if (!tray.app_id) return;
    struct view *view, *next;
    wl_list_for_each_safe(view, next, &tray.views, link) closed(view, view->handle);
    if (tray.manager) zwlr_foreign_toplevel_manager_v1_destroy(tray.manager);
    if (tray.token) xdg_activation_token_v1_destroy(tray.token);
    if (tray.activation) xdg_activation_v1_destroy(tray.activation);
    if (tray.seat) wl_seat_destroy(tray.seat);
    if (tray.registry) wl_registry_destroy(tray.registry);
    free(tray.app_id);
    memset(&tray, 0, sizeof(tray));
}
