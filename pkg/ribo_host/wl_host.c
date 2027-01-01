#include "host_internal.h"

#include <errno.h>
#include <fcntl.h>
#include <glib-unix.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/timerfd.h>
#include <unistd.h>
#include <wayland-client.h>
#include <xkbcommon/xkbcommon-compose.h>
#include <xkbcommon/xkbcommon-keysyms.h>
#include <xkbcommon/xkbcommon.h>

#include "protocols/cursor-shape-v1-client-protocol.h"
#include "protocols/fractional-scale-v1-client-protocol.h"
#include "protocols/primary-selection-unstable-v1-client-protocol.h"
#include "protocols/text-input-unstable-v3-client-protocol.h"
#include "protocols/viewporter-client-protocol.h"
#include "protocols/xdg-activation-v1-client-protocol.h"
#include "protocols/xdg-decoration-unstable-v1-client-protocol.h"
#include "protocols/xdg-shell-client-protocol.h"
#include "protocols/xdg-toplevel-icon-v1-client-protocol.h"

#define BP_WL_EV_CAP 256u

typedef struct BpDataOffer {
    struct wl_data_offer *offer;
    bool has_utf8;
    bool has_utf8_string;
    bool has_png;
    bool has_html;
    bool has_html_utf8;
    bool has_text;
    bool has_uri_list;
    uint32_t source_actions;
    uint32_t selected_action;
    struct BpDataOffer *next;
} BpDataOffer;

struct BpWlWindow {
    uint64_t handle;
    uint32_t gen;
    struct wl_surface *surface;
    struct xdg_surface *xdg_surface;
    struct xdg_toplevel *toplevel;
    struct zxdg_toplevel_decoration_v1 *deco;
    struct wp_viewport *viewport;
    struct wp_fractional_scale_v1 *frac_scale;
    BpVkTarget *vk;
    uint64_t webview_handle;

    uint32_t width_pt;
    uint32_t height_pt;
    uint32_t pending_w_pt;
    uint32_t pending_h_pt;
    uint32_t scale_120;
    bool csd_mode;
    bool configured;
    bool maximized;
    bool fullscreen;
    bool pending_activated;
    bool activated;
    bool focused;
    uint32_t last_enter_serial;
    double pointer_x;
    double pointer_y;

    char *ime_preedit;
    char *dnd_payload;
    size_t dnd_payload_len;
    bool dnd_is_uris;

    BpHostEvent evs[BP_WL_EV_CAP];
    uint32_t ev_head, ev_tail, ev_count;
};

struct BpWlDisplay {
    struct wl_display *display;
    struct wl_registry *registry;
    struct wl_compositor *compositor;
    struct wl_shm *shm;
    struct wl_seat *seat;
    struct wl_pointer *pointer;
    struct wl_keyboard *keyboard;
    struct wl_data_device_manager *data_mgr;
    struct wl_data_device *data_dev;
    struct wl_data_source *clip_source;
    BpDataOffer *pending_offers;
    BpDataOffer *clip_offer;
    BpDataOffer *dnd_offer;
    BpWlWindow *dnd_focus;
    uint32_t dnd_serial;
    double dnd_x;
    double dnd_y;

    struct xdg_wm_base *wm_base;
    struct zxdg_decoration_manager_v1 *deco_mgr;
    struct wp_viewporter *viewporter;
    struct wp_fractional_scale_manager_v1 *frac_mgr;
    struct wp_cursor_shape_manager_v1 *cursor_mgr;
    struct wp_cursor_shape_device_v1 *cursor_dev;
    struct zwp_text_input_manager_v3 *ti_mgr;
    struct zwp_text_input_v3 *ti;
    struct xdg_activation_v1 *activation;
    struct xdg_toplevel_icon_manager_v1 *icon_mgr;
    struct zwp_primary_selection_device_manager_v1 *psel_mgr;
    struct zwp_primary_selection_device_v1 *psel_dev;
    struct zwp_primary_selection_offer_v1 *psel_pending_offer;

    struct xkb_context *xkb_ctx;
    struct xkb_keymap *xkb_keymap;
    struct xkb_state *xkb_state;
    struct xkb_compose_table *compose_table;
    struct xkb_compose_state *compose_state;

    uint32_t mods;
    uint32_t last_button_serial;
    uint32_t last_pointer_serial;
    uint32_t last_key_serial;
    BpWlWindow *pointer_focus;
    BpWlWindow *keyboard_focus;
    GBytes *clipboard_text;
    GBytes *clipboard_html;
    GBytes *clipboard_png;

    double scroll_axis[2];
    int32_t scroll_v120[2];
    bool scroll_has_axis[2];
    bool scroll_has_v120[2];
    bool scroll_has_source;
    bool scroll_precise;
    bool scroll_stop;

    BpWlWindow *ti_focus;
    char *ti_pending_preedit;
    int32_t ti_preedit_cursor;
    char *ti_pending_commit;
    bool ti_has_preedit;
    bool ti_has_commit;
    uint32_t ti_before, ti_after;

    int repeat_fd;
    int32_t repeat_rate;
    int32_t repeat_delay;
    uint32_t repeat_kc;
    int32_t repeat_wire;
    xkb_keysym_t repeat_sym;

    bool disconnected;

    BpWlWindow windows[BP_MAX_WINDOWS];
    uint32_t win_gen;
};

static BpWlDisplay *g_wl = NULL;
static bool g_wl_tried = false;

static void bp_win_push_ev(BpWlWindow *w, uint32_t kind, uint32_t mods, int32_t a, int32_t b) {
    if (!w) return;
    if (w->ev_count == BP_WL_EV_CAP) {
        w->ev_head = (w->ev_head + 1u) % BP_WL_EV_CAP;
        w->ev_count--;
    }
    w->evs[w->ev_tail] = (BpHostEvent){ .kind = kind, .mods = mods, .a = a, .b = b, .t_ns = bp_now_ns() };
    w->ev_tail = (w->ev_tail + 1u) % BP_WL_EV_CAP;
    w->ev_count++;
    bp_loop_wake();
}

static void bp_push_utf8_text(BpWlWindow *w, uint32_t mods, const char *s, bool composed) {
    if (!w || !s) return;
    const uint8_t *p = (const uint8_t *)s;
    while (*p) {
        uint32_t cp = 0;
        if (p[0] < 0x80u) {
            cp = p[0];
            p += 1;
        } else if ((p[0] & 0xE0u) == 0xC0u && (p[1] & 0xC0u) == 0x80u) {
            cp = ((uint32_t)(p[0] & 0x1Fu) << 6) | (uint32_t)(p[1] & 0x3Fu);
            p += 2;
        } else if ((p[0] & 0xF0u) == 0xE0u && (p[1] & 0xC0u) == 0x80u && (p[2] & 0xC0u) == 0x80u) {
            cp = ((uint32_t)(p[0] & 0x0Fu) << 12) | ((uint32_t)(p[1] & 0x3Fu) << 6) | (uint32_t)(p[2] & 0x3Fu);
            p += 3;
        } else if ((p[0] & 0xF8u) == 0xF0u && (p[1] & 0xC0u) == 0x80u && (p[2] & 0xC0u) == 0x80u && (p[3] & 0xC0u) == 0x80u) {
            cp = ((uint32_t)(p[0] & 0x07u) << 18) | ((uint32_t)(p[1] & 0x3Fu) << 12) |
                 ((uint32_t)(p[2] & 0x3Fu) << 6) | (uint32_t)(p[3] & 0x3Fu);
            p += 4;
        } else {
            p += 1;
            continue;
        }
        if (cp >= 0x20u && cp != 0x7Fu) {
            bp_win_push_ev(w, BP_EV_TEXT, mods, (int32_t)cp, composed ? 1 : 0);
        }
    }
}

static void bp_wl_disarm_repeat(BpWlDisplay *d) {
    if (!d) return;
    d->repeat_kc = 0;
    d->repeat_wire = 0;
    d->repeat_sym = 0;
    if (d->repeat_fd >= 0) {
        struct itimerspec off = {0};
        timerfd_settime(d->repeat_fd, 0, &off, NULL);
    }
}

static void bp_wl_arm_repeat(BpWlDisplay *d, xkb_keycode_t kc, int32_t wire, xkb_keysym_t sym) {
    if (!d || d->repeat_fd < 0 || d->repeat_rate <= 0 || !d->xkb_keymap) return;
    if (!xkb_keymap_key_repeats(d->xkb_keymap, kc)) {
        bp_wl_disarm_repeat(d);
        return;
    }
    d->repeat_kc = (uint32_t)kc;
    d->repeat_wire = wire;
    d->repeat_sym = sym;
    int32_t delay_ms = d->repeat_delay > 0 ? d->repeat_delay : 400;
    int64_t interval_ns = 1000000000LL / (int64_t)d->repeat_rate;
    if (interval_ns < 1000000LL) interval_ns = 1000000LL;
    struct itimerspec its = {
        .it_value = { .tv_sec = delay_ms / 1000, .tv_nsec = (long)(delay_ms % 1000) * 1000000L },
        .it_interval = { .tv_sec = (time_t)(interval_ns / 1000000000LL), .tv_nsec = (long)(interval_ns % 1000000000LL) },
    };
    timerfd_settime(d->repeat_fd, 0, &its, NULL);
}

static void bp_wl_mark_disconnected(BpWlDisplay *d) {
    if (!d || d->disconnected) return;
    d->disconnected = true;
    for (uint32_t i = 0; i < BP_MAX_WINDOWS; i++) {
        if (d->windows[i].handle != 0) {
            bp_win_push_ev(&d->windows[i], BP_EV_QUIT, 0, 0, 0);
        }
    }
    bp_loop_request_quit();
}

static BpWlWindow *bp_wl_find_surface(BpWlDisplay *d, struct wl_surface *s) {
    if (!d || !s) return NULL;
    for (uint32_t i = 0; i < BP_MAX_WINDOWS; i++) {
        if (d->windows[i].surface == s && d->windows[i].handle != 0) return &d->windows[i];
    }
    return NULL;
}

static BpWlWindow *bp_wl_get_win(uint64_t h) {
    if (!g_wl || h == 0) return NULL;
    uint32_t idx = (uint32_t)(h & 0xFFFFFFFFu) - 1u;
    uint32_t gen = (uint32_t)(h >> 32);
    if (idx >= BP_MAX_WINDOWS || g_wl->windows[idx].gen != gen) return NULL;
    return &g_wl->windows[idx];
}

static void on_wm_ping(void *data, struct xdg_wm_base *wm, uint32_t serial) {
    (void)data;
    xdg_wm_base_pong(wm, serial);
}
static const struct xdg_wm_base_listener k_wm_listener = { .ping = on_wm_ping };

static void on_icon_size(void *data, struct xdg_toplevel_icon_manager_v1 *mgr, int32_t size) {
    (void)data; (void)mgr; (void)size;
}
static void on_icon_done(void *data, struct xdg_toplevel_icon_manager_v1 *mgr) {
    (void)data; (void)mgr;
}
static const struct xdg_toplevel_icon_manager_v1_listener k_icon_mgr_listener = {
    .icon_size = on_icon_size,
    .done = on_icon_done,
};

static void bp_reset_scroll_frame(BpWlDisplay *d) {
    d->scroll_axis[0] = 0.0;
    d->scroll_axis[1] = 0.0;
    d->scroll_v120[0] = 0;
    d->scroll_v120[1] = 0;
    d->scroll_has_axis[0] = false;
    d->scroll_has_axis[1] = false;
    d->scroll_has_v120[0] = false;
    d->scroll_has_v120[1] = false;
    d->scroll_has_source = false;
    d->scroll_precise = false;
    d->scroll_stop = false;
}

static void on_ptr_enter(void *data, struct wl_pointer *p, uint32_t serial, struct wl_surface *surf,
                         wl_fixed_t sx, wl_fixed_t sy) {
    (void)p;
    BpWlDisplay *d = (BpWlDisplay *)data;
    d->last_pointer_serial = serial;
    d->pointer_focus = bp_wl_find_surface(d, surf);
    if (d->pointer_focus) {
        d->pointer_focus->last_enter_serial = serial;
        d->pointer_focus->pointer_x = wl_fixed_to_double(sx);
        d->pointer_focus->pointer_y = wl_fixed_to_double(sy);
        bp_win_push_ev(d->pointer_focus, BP_EV_MOVE, d->mods,
                       (int32_t)(d->pointer_focus->pointer_x * 16.0),
                       (int32_t)(d->pointer_focus->pointer_y * 16.0));
    }
}

static void on_ptr_leave(void *data, struct wl_pointer *p, uint32_t serial, struct wl_surface *surf) {
    (void)p; (void)serial;
    BpWlDisplay *d = (BpWlDisplay *)data;
    bp_reset_scroll_frame(d);
    if (d->pointer_focus && d->pointer_focus->surface == surf) {
        bp_win_push_ev(d->pointer_focus, BP_EV_LEAVE, d->mods, 0, 0);
        d->pointer_focus = NULL;
    }
}

static void on_ptr_motion(void *data, struct wl_pointer *p, uint32_t time, wl_fixed_t sx, wl_fixed_t sy) {
    (void)p; (void)time;
    BpWlDisplay *d = (BpWlDisplay *)data;
    if (!d->pointer_focus) return;
    d->pointer_focus->pointer_x = wl_fixed_to_double(sx);
    d->pointer_focus->pointer_y = wl_fixed_to_double(sy);
    bp_win_push_ev(d->pointer_focus, BP_EV_MOVE, d->mods,
                   (int32_t)(d->pointer_focus->pointer_x * 16.0),
                   (int32_t)(d->pointer_focus->pointer_y * 16.0));
}

static void on_ptr_button(void *data, struct wl_pointer *p, uint32_t serial, uint32_t time,
                          uint32_t button, uint32_t state) {
    (void)p; (void)time;
    BpWlDisplay *d = (BpWlDisplay *)data;
    if (state == WL_POINTER_BUTTON_STATE_PRESSED) d->last_button_serial = serial;
    if (!d->pointer_focus) return;
    uint32_t btn;
    if (button == 272) btn = BP_BUTTON_LEFT;
    else if (button == 273) btn = BP_BUTTON_RIGHT;
    else if (button == 274) btn = BP_BUTTON_MIDDLE;
    else if (button == 275) btn = BP_BUTTON_BACK;
    else if (button == 276) btn = BP_BUTTON_FORWARD;
    else return;
    uint32_t mods = d->mods | (btn << BP_BUTTON_SHIFT);
    bp_win_push_ev(d->pointer_focus,
                   state == WL_POINTER_BUTTON_STATE_PRESSED ? BP_EV_DOWN : BP_EV_UP,
                   mods,
                   (int32_t)(d->pointer_focus->pointer_x * 16.0),
                   (int32_t)(d->pointer_focus->pointer_y * 16.0));
}

static void on_ptr_axis(void *data, struct wl_pointer *p, uint32_t time, uint32_t axis, wl_fixed_t val) {
    (void)time;
    BpWlDisplay *d = (BpWlDisplay *)data;
    if (!d->pointer_focus || axis > 1u) return;
    double dv = wl_fixed_to_double(val);
    if (wl_proxy_get_version((struct wl_proxy *)p) < WL_POINTER_FRAME_SINCE_VERSION) {
        int32_t dx = (axis == WL_POINTER_AXIS_HORIZONTAL_SCROLL) ? (int32_t)(-dv * 16.0) : 0;
        int32_t dy = (axis == WL_POINTER_AXIS_VERTICAL_SCROLL) ? (int32_t)(-dv * 16.0) : 0;
        bp_win_push_ev(d->pointer_focus, BP_EV_SCROLL, d->mods | BP_WHEEL_PRECISE, dx, dy);
        return;
    }
    d->scroll_axis[axis] += dv;
    d->scroll_has_axis[axis] = true;
}

static void on_ptr_frame(void *data, struct wl_pointer *p) {
    (void)p;
    BpWlDisplay *d = (BpWlDisplay *)data;
    if (d->pointer_focus) {
        int32_t v120_dx = 0, v120_dy = 0;
        bool emit_v120 = false;
        int32_t cont_dx = 0, cont_dy = 0;
        bool emit_cont = false;

        if (d->scroll_has_v120[WL_POINTER_AXIS_HORIZONTAL_SCROLL]) {
            double pts = -((double)d->scroll_v120[WL_POINTER_AXIS_HORIZONTAL_SCROLL] / 120.0) * 40.0;
            v120_dx = (int32_t)(pts * 16.0);
            emit_v120 = true;
        } else if (d->scroll_has_axis[WL_POINTER_AXIS_HORIZONTAL_SCROLL]) {
            cont_dx = (int32_t)(-d->scroll_axis[WL_POINTER_AXIS_HORIZONTAL_SCROLL] * 16.0);
            emit_cont = true;
        }

        if (d->scroll_has_v120[WL_POINTER_AXIS_VERTICAL_SCROLL]) {
            double pts = -((double)d->scroll_v120[WL_POINTER_AXIS_VERTICAL_SCROLL] / 120.0) * 40.0;
            v120_dy = (int32_t)(pts * 16.0);
            emit_v120 = true;
        } else if (d->scroll_has_axis[WL_POINTER_AXIS_VERTICAL_SCROLL]) {
            cont_dy = (int32_t)(-d->scroll_axis[WL_POINTER_AXIS_VERTICAL_SCROLL] * 16.0);
            emit_cont = true;
        }

        if (emit_v120 && (v120_dx != 0 || v120_dy != 0)) {
            bp_win_push_ev(d->pointer_focus, BP_EV_SCROLL, d->mods, v120_dx, v120_dy);
        }
        if (emit_cont && (cont_dx != 0 || cont_dy != 0)) {
            uint32_t mods = d->mods | ((!d->scroll_has_source || d->scroll_precise) ? BP_WHEEL_PRECISE : 0u);
            bp_win_push_ev(d->pointer_focus, BP_EV_SCROLL, mods, cont_dx, cont_dy);
        }
        if (d->scroll_stop) {
            // Keep the final delta and follow it with one zero-delta stop per frame.
            bp_win_push_ev(d->pointer_focus, BP_EV_SCROLL, d->mods | BP_WHEEL_PRECISE | BP_WHEEL_STOP, 0, 0);
        }
    }
    bp_reset_scroll_frame(d);
}

static void on_ptr_axis_source(void *data, struct wl_pointer *p, uint32_t src) {
    (void)p;
    BpWlDisplay *d = (BpWlDisplay *)data;
    d->scroll_has_source = true;
    d->scroll_precise = (src == WL_POINTER_AXIS_SOURCE_FINGER || src == WL_POINTER_AXIS_SOURCE_CONTINUOUS);
}

static void on_ptr_axis_stop(void *data, struct wl_pointer *p, uint32_t time, uint32_t axis) {
    (void)p; (void)time; (void)axis;
    BpWlDisplay *d = data;
    d->scroll_stop = true;
}
static void on_ptr_axis_discrete(void *d, struct wl_pointer *p, uint32_t axis, int32_t disc) { (void)d; (void)p; (void)axis; (void)disc; }

static void on_ptr_axis_value120(void *data, struct wl_pointer *p, uint32_t axis, int32_t v120) {
    (void)p;
    BpWlDisplay *d = (BpWlDisplay *)data;
    if (!d->pointer_focus || axis > 1u) return;
    d->scroll_v120[axis] += v120;
    d->scroll_has_v120[axis] = true;
}

static void on_ptr_axis_rel_dir(void *d, struct wl_pointer *p, uint32_t axis, uint32_t dir) { (void)d; (void)p; (void)axis; (void)dir; }

static const struct wl_pointer_listener k_ptr_listener = {
    .enter = on_ptr_enter,
    .leave = on_ptr_leave,
    .motion = on_ptr_motion,
    .button = on_ptr_button,
    .axis = on_ptr_axis,
    .frame = on_ptr_frame,
    .axis_source = on_ptr_axis_source,
    .axis_stop = on_ptr_axis_stop,
    .axis_discrete = on_ptr_axis_discrete,
    .axis_value120 = on_ptr_axis_value120,
    .axis_relative_direction = on_ptr_axis_rel_dir,
};

#define BP_MAX_KEYMAP_BYTES (16u * 1024u * 1024u)

int32_t blood_host_wayland_read_keymap(int32_t fd, uint8_t *dst, uint64_t size) {
    if (!dst || size == 0 || size > BP_MAX_KEYMAP_BYTES) return 0;
    struct stat st;
    if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode) || st.st_size < (off_t)size) return 0;
    size_t total = 0;
    while (total < size) {
        ssize_t n = pread(fd, dst + total, (size_t)size - total, (off_t)total);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return 0;
        total += (size_t)n;
    }
    return memchr(dst, '\0', total) == dst + total - 1;
}

static void on_kbd_keymap(void *data, struct wl_keyboard *kb, uint32_t format, int32_t fd, uint32_t size) {
    (void)kb;
    BpWlDisplay *d = (BpWlDisplay *)data;
    if (!d->xkb_ctx || format != WL_KEYBOARD_KEYMAP_FORMAT_XKB_V1 || size == 0 || size > BP_MAX_KEYMAP_BYTES) {
        close(fd);
        return;
    }
    uint8_t *bytes = malloc(size);
    int32_t ok = blood_host_wayland_read_keymap(fd, bytes, size);
    close(fd);
    struct xkb_keymap *keymap = ok ? xkb_keymap_new_from_buffer(
        d->xkb_ctx, (const char *)bytes, size - 1u, XKB_KEYMAP_FORMAT_TEXT_V1, XKB_KEYMAP_COMPILE_NO_FLAGS) : NULL;
    free(bytes);
    if (!keymap) return;
    struct xkb_state *state = xkb_state_new(keymap);
    if (!state) { xkb_keymap_unref(keymap); return; }
    if (d->xkb_state) xkb_state_unref(d->xkb_state);
    if (d->xkb_keymap) xkb_keymap_unref(d->xkb_keymap);
    d->xkb_keymap = keymap;
    d->xkb_state = state;
}

static void on_kbd_enter(void *data, struct wl_keyboard *kb, uint32_t serial, struct wl_surface *surf, struct wl_array *keys) {
    (void)kb; (void)keys;
    BpWlDisplay *d = (BpWlDisplay *)data;
    d->last_key_serial = serial;
    d->keyboard_focus = bp_wl_find_surface(d, surf);
    if (d->keyboard_focus) {
        d->keyboard_focus->focused = true;
        bp_win_push_ev(d->keyboard_focus, BP_EV_FOCUS, d->mods, 0, 0);
    }
}

static void on_kbd_leave(void *data, struct wl_keyboard *kb, uint32_t serial, struct wl_surface *surf) {
    (void)kb; (void)serial;
    BpWlDisplay *d = (BpWlDisplay *)data;
    bp_wl_disarm_repeat(d);
    BpWlWindow *w = bp_wl_find_surface(d, surf);
    if (w) {
        w->focused = false;
        bp_win_push_ev(w, BP_EV_BLUR, d->mods, 0, 0);
    }
    if (d->keyboard_focus == w) d->keyboard_focus = NULL;
    if (d->compose_state) xkb_compose_state_reset(d->compose_state);
}

static int32_t bp_keysym_to_wire(xkb_keysym_t sym) {
    switch (sym) {
    case XKB_KEY_Tab: case XKB_KEY_ISO_Left_Tab: return BP_KEY_TAB;
    case XKB_KEY_Return: case XKB_KEY_KP_Enter: return BP_KEY_ENTER;
    case XKB_KEY_Escape: return BP_KEY_ESCAPE;
    case XKB_KEY_space: return BP_KEY_SPACE;
    case XKB_KEY_BackSpace: return BP_KEY_BACKSPACE;
    case XKB_KEY_Delete: return BP_KEY_DELETE;
    case XKB_KEY_Insert: return BP_KEY_INSERT;
    case XKB_KEY_Home: return BP_KEY_HOME;
    case XKB_KEY_End: return BP_KEY_END;
    case XKB_KEY_Page_Up: return BP_KEY_PAGE_UP;
    case XKB_KEY_Page_Down: return BP_KEY_PAGE_DOWN;
    case XKB_KEY_Up: return BP_KEY_UP;
    case XKB_KEY_Down: return BP_KEY_DOWN;
    case XKB_KEY_Left: return BP_KEY_LEFT;
    case XKB_KEY_Right: return BP_KEY_RIGHT;
    default:
        if (sym >= XKB_KEY_F1 && sym <= XKB_KEY_F12) return BP_KEY_F1 + (int32_t)(sym - XKB_KEY_F1);
        uint32_t cp = xkb_keysym_to_utf32(sym);
        return cp ? (int32_t)cp : 0;
    }
}

static void on_kbd_key(void *data, struct wl_keyboard *kb, uint32_t serial, uint32_t time, uint32_t key, uint32_t state) {
    (void)kb; (void)time;
    BpWlDisplay *d = (BpWlDisplay *)data;
    d->last_key_serial = serial;
    if (!d->keyboard_focus || !d->xkb_state) return;
    xkb_keycode_t kc = key + 8;
    xkb_keysym_t sym = xkb_state_key_get_one_sym(d->xkb_state, kc);
    int32_t wire = bp_keysym_to_wire(sym);
    if (state == WL_KEYBOARD_KEY_STATE_PRESSED) {
        if (!(d->mods & (BP_MOD_CTRL | BP_MOD_CMD)) && d->compose_state) {
            xkb_compose_state_feed(d->compose_state, sym);
            enum xkb_compose_status st = xkb_compose_state_get_status(d->compose_state);
            if (st == XKB_COMPOSE_COMPOSING) {
                bp_wl_disarm_repeat(d);
                return;
            }
            if (st == XKB_COMPOSE_CANCELLED) {
                xkb_compose_state_reset(d->compose_state);
                bp_wl_disarm_repeat(d);
                return;
            }
            if (st == XKB_COMPOSE_COMPOSED) {
                char buf[64];
                int n = xkb_compose_state_get_utf8(d->compose_state, buf, sizeof(buf));
                xkb_compose_state_reset(d->compose_state);
                bp_wl_disarm_repeat(d);
                if (n > 0) bp_push_utf8_text(d->keyboard_focus, d->mods, buf, true);
                return;
            }
        }
        if (wire) {
            bp_win_push_ev(d->keyboard_focus, BP_EV_KEY, d->mods, wire, (int32_t)kc);
            bp_wl_arm_repeat(d, kc, wire, sym);
        }
        if (d->mods & (BP_MOD_CTRL | BP_MOD_CMD)) return;
        uint32_t cp = xkb_keysym_to_utf32(sym);
        if (cp >= 0x20 && cp != 0x7F) {
            bp_win_push_ev(d->keyboard_focus, BP_EV_TEXT, d->mods, (int32_t)cp, 0);
        }
    } else {
        if ((uint32_t)kc == d->repeat_kc) bp_wl_disarm_repeat(d);
        if (wire) bp_win_push_ev(d->keyboard_focus, BP_EV_KEY_UP, d->mods, wire, (int32_t)kc);
    }
}

static void on_kbd_modifiers(void *data, struct wl_keyboard *kb, uint32_t serial,
                             uint32_t dep, uint32_t lat, uint32_t lock, uint32_t group) {
    (void)kb; (void)serial;
    BpWlDisplay *d = (BpWlDisplay *)data;
    if (!d->xkb_state) return;
    xkb_state_update_mask(d->xkb_state, dep, lat, lock, 0, 0, group);
    uint32_t m = 0;
    if (xkb_state_mod_name_is_active(d->xkb_state, XKB_MOD_NAME_SHIFT, XKB_STATE_MODS_EFFECTIVE) > 0) m |= BP_MOD_SHIFT;
    if (xkb_state_mod_name_is_active(d->xkb_state, XKB_MOD_NAME_CTRL, XKB_STATE_MODS_EFFECTIVE) > 0) m |= BP_MOD_CTRL;
    if (xkb_state_mod_name_is_active(d->xkb_state, XKB_MOD_NAME_ALT, XKB_STATE_MODS_EFFECTIVE) > 0) m |= BP_MOD_OPT;
    if (xkb_state_mod_name_is_active(d->xkb_state, XKB_MOD_NAME_LOGO, XKB_STATE_MODS_EFFECTIVE) > 0) m |= BP_MOD_CMD;
    d->mods = m;
    if (d->keyboard_focus) bp_win_push_ev(d->keyboard_focus, BP_EV_MODS, m, 0, 0);
}

static void on_kbd_repeat(void *data, struct wl_keyboard *kb, int32_t rate, int32_t delay) {
    (void)kb;
    BpWlDisplay *d = (BpWlDisplay *)data;
    if (!d) return;
    d->repeat_rate = rate;
    d->repeat_delay = delay;
    if (rate <= 0) bp_wl_disarm_repeat(d);
}

static const struct wl_keyboard_listener k_kbd_listener = {
    .keymap = on_kbd_keymap,
    .enter = on_kbd_enter,
    .leave = on_kbd_leave,
    .key = on_kbd_key,
    .modifiers = on_kbd_modifiers,
    .repeat_info = on_kbd_repeat,
};

static void bp_destroy_data_offer(BpDataOffer *o) {
    if (!o) return;
    if (o->offer) wl_data_offer_destroy(o->offer);
    free(o);
}

static BpDataOffer *bp_take_pending_offer(BpWlDisplay *d, struct wl_data_offer *id) {
    BpDataOffer **pp = &d->pending_offers;
    while (*pp) {
        if ((*pp)->offer == id) {
            BpDataOffer *found = *pp;
            *pp = found->next;
            found->next = NULL;
            return found;
        }
        pp = &(*pp)->next;
    }
    return NULL;
}

static void on_data_offer_mime(void *data, struct wl_data_offer *offer, const char *mime) {
    (void)offer;
    BpDataOffer *o = (BpDataOffer *)data;
    if (!o || !mime) return;
    if (!strcmp(mime, "image/png")) {
        o->has_png = true;
    } else if (!strcmp(mime, "text/html")) {
        o->has_html = true;
    } else if (!strcmp(mime, "text/html;charset=utf-8")) {
        o->has_html_utf8 = true;
    } else if (!strcmp(mime, "UTF8_STRING")) {
        o->has_utf8_string = true;
    } else if (!strcmp(mime, "text/plain;charset=utf-8")) {
        o->has_utf8 = true;
    } else if (strcmp(mime, "text/plain") == 0) {
        o->has_text = true;
    } else if (strcmp(mime, "text/uri-list") == 0) {
        o->has_uri_list = true;
    }
}

static void on_data_offer_source_actions(void *data, struct wl_data_offer *offer, uint32_t actions) {
    (void)offer;
    BpDataOffer *o = (BpDataOffer *)data;
    if (o) o->source_actions = actions;
}

static void on_data_offer_action(void *data, struct wl_data_offer *offer, uint32_t action) {
    (void)offer;
    BpDataOffer *o = (BpDataOffer *)data;
    if (o) o->selected_action = action;
}

static const struct wl_data_offer_listener k_data_offer_listener = {
    .offer = on_data_offer_mime,
    .source_actions = on_data_offer_source_actions,
    .action = on_data_offer_action,
};

static void on_data_dev_offer(void *data, struct wl_data_device *dev, struct wl_data_offer *id) {
    (void)dev;
    BpWlDisplay *d = (BpWlDisplay *)data;
    if (!id) return;
    BpDataOffer *o = calloc(1, sizeof(*o));
    if (!o) {
        wl_data_offer_destroy(id);
        return;
    }
    o->offer = id;
    o->next = d->pending_offers;
    d->pending_offers = o;
    wl_data_offer_add_listener(id, &k_data_offer_listener, o);
}

static void on_data_dev_enter(void *data, struct wl_data_device *dev, uint32_t serial,
                              struct wl_surface *surface, wl_fixed_t x, wl_fixed_t y,
                              struct wl_data_offer *id) {
    (void)dev;
    BpWlDisplay *d = (BpWlDisplay *)data;
    bp_destroy_data_offer(d->dnd_offer);
    d->dnd_offer = NULL;
    d->dnd_focus = bp_wl_find_surface(d, surface);
    d->dnd_serial = serial;
    d->dnd_x = wl_fixed_to_double(x);
    d->dnd_y = wl_fixed_to_double(y);

    if (id) {
        d->dnd_offer = bp_take_pending_offer(d, id);
        if (!d->dnd_offer) {
            wl_data_offer_destroy(id);
        } else {
            const char *mime = NULL;
            if (d->dnd_offer->has_uri_list) mime = "text/uri-list";
            else if (d->dnd_offer->has_utf8) mime = "text/plain;charset=utf-8";
            else if (d->dnd_offer->has_utf8_string) mime = "UTF8_STRING";
            else if (d->dnd_offer->has_text) mime = "text/plain";
            wl_data_offer_accept(d->dnd_offer->offer, serial, mime);
            if (wl_proxy_get_version((struct wl_proxy *)d->dnd_offer->offer) >= WL_DATA_OFFER_SET_ACTIONS_SINCE_VERSION) {
                wl_data_offer_set_actions(d->dnd_offer->offer,
                                          WL_DATA_DEVICE_MANAGER_DND_ACTION_COPY,
                                          WL_DATA_DEVICE_MANAGER_DND_ACTION_COPY);
            }
        }
    }
    if (d->dnd_focus) {
        bp_win_push_ev(d->dnd_focus, BP_EV_DND_ENTER, d->mods,
                       (int32_t)(d->dnd_x * 16.0), (int32_t)(d->dnd_y * 16.0));
    }
}

static void on_data_dev_leave(void *data, struct wl_data_device *dev) {
    (void)dev;
    BpWlDisplay *d = (BpWlDisplay *)data;
    if (d->dnd_focus) {
        bp_win_push_ev(d->dnd_focus, BP_EV_DND_LEAVE, d->mods, 0, 0);
    }
    bp_destroy_data_offer(d->dnd_offer);
    d->dnd_offer = NULL;
    d->dnd_focus = NULL;
}

static void on_data_dev_motion(void *data, struct wl_data_device *dev, uint32_t time,
                               wl_fixed_t x, wl_fixed_t y) {
    (void)dev; (void)time;
    BpWlDisplay *d = (BpWlDisplay *)data;
    d->dnd_x = wl_fixed_to_double(x);
    d->dnd_y = wl_fixed_to_double(y);
    if (d->dnd_focus) {
        bp_win_push_ev(d->dnd_focus, BP_EV_DND_MOTION, d->mods,
                       (int32_t)(d->dnd_x * 16.0), (int32_t)(d->dnd_y * 16.0));
    }
}

static void on_data_dev_drop(void *data, struct wl_data_device *dev) {
    (void)dev;
    BpWlDisplay *d = (BpWlDisplay *)data;
    if (d->dnd_focus && d->dnd_offer) {
        const char *mime = NULL;
        bool is_uris = false;
        if (d->dnd_offer->has_uri_list) { mime = "text/uri-list"; is_uris = true; }
        else if (d->dnd_offer->has_utf8) { mime = "text/plain;charset=utf-8"; }
        else if (d->dnd_offer->has_utf8_string) { mime = "UTF8_STRING"; }
        else if (d->dnd_offer->has_text) { mime = "text/plain"; }

        if (mime) {
            int fds[2];
            if (pipe2(fds, O_NONBLOCK | O_CLOEXEC) == 0) {
                wl_data_offer_receive(d->dnd_offer->offer, mime, fds[1]);
                close(fds[1]);
                bp_wl_flush(d);

                size_t cap = 4096;
                size_t total = 0;
                char *buf = malloc(cap);
                if (buf) {
                    uint64_t deadline = bp_now_ns() + 250000000uLL;
                    for (;;) {
                        uint64_t now = bp_now_ns();
                        if (now >= deadline) break;
                        int rem_ms = (int)((deadline - now) / 1000000uLL);
                        if (rem_ms <= 0) rem_ms = 1;
                        struct pollfd pfd = { .fd = fds[0], .events = POLLIN };
                        int pr = poll(&pfd, 1, rem_ms);
                        if (pr <= 0) break;
                        if (total + 1024u > cap) {
                            if (cap >= 65536u) break;
                            size_t next = cap * 2u;
                            char *grown = realloc(buf, next);
                            if (!grown) break;
                            buf = grown;
                            cap = next;
                        }
                        ssize_t r = read(fds[0], buf + total, cap - 1u - total);
                        if (r > 0) {
                            total += (size_t)r;
                        } else if (r == 0) {
                            break;
                        } else if (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) {
                            break;
                        }
                    }
                    buf[total] = '\0';
                    free(d->dnd_focus->dnd_payload);
                    d->dnd_focus->dnd_payload = buf;
                    d->dnd_focus->dnd_payload_len = total;
                    d->dnd_focus->dnd_is_uris = is_uris;
                }
                close(fds[0]);
            }
        }
    }
    if (d->dnd_focus) {
        bp_win_push_ev(d->dnd_focus, BP_EV_DND_DROP, d->mods,
                       (int32_t)(d->dnd_x * 16.0), (int32_t)(d->dnd_y * 16.0));
    }
    if (d->dnd_offer) {
        if (wl_proxy_get_version((struct wl_proxy *)d->dnd_offer->offer) >= WL_DATA_OFFER_FINISH_SINCE_VERSION) {
            wl_data_offer_finish(d->dnd_offer->offer);
        }
        bp_destroy_data_offer(d->dnd_offer);
        d->dnd_offer = NULL;
    }
    d->dnd_focus = NULL;
}

static void on_data_dev_selection(void *data, struct wl_data_device *dev, struct wl_data_offer *id) {
    (void)dev;
    BpWlDisplay *d = (BpWlDisplay *)data;
    bp_destroy_data_offer(d->clip_offer);
    d->clip_offer = NULL;
    if (id) {
        d->clip_offer = bp_take_pending_offer(d, id);
        if (!d->clip_offer) wl_data_offer_destroy(id);
    }
    bp_wpe_clipboard_notify_external();
}

static const struct wl_data_device_listener k_data_dev_listener = {
    .data_offer = on_data_dev_offer,
    .enter = on_data_dev_enter,
    .leave = on_data_dev_leave,
    .motion = on_data_dev_motion,
    .drop = on_data_dev_drop,
    .selection = on_data_dev_selection,
};

static void on_data_src_target(void *data, struct wl_data_source *src, const char *mime) {
    (void)data; (void)src; (void)mime;
}

static void bp_clipboard_clear(BpWlDisplay *d) {
    g_clear_pointer(&d->clipboard_text, g_bytes_unref);
    g_clear_pointer(&d->clipboard_html, g_bytes_unref);
    g_clear_pointer(&d->clipboard_png, g_bytes_unref);
}

// Translate WPE's canonical names to the exact MIME spelling offered by the peer.
static GBytes *bp_clipboard_lookup(BpWlDisplay *d, const char *format, const char **remote) {
    BpDataOffer *o = d->clip_source ? NULL : d->clip_offer;
    *remote = NULL;
    if (!format) return NULL;
    if (!strcmp(format, "image/png")) {
        if (o && o->has_png) *remote = "image/png";
        return d->clipboard_png;
    }
    if (!strcmp(format, "text/html") || !strcmp(format, "text/html;charset=utf-8")) {
        if (o && o->has_html) *remote = "text/html";
        else if (o && o->has_html_utf8) *remote = "text/html;charset=utf-8";
        return d->clipboard_html;
    }
    if (!strcmp(format, "text/plain") || !strcmp(format, "text/plain;charset=utf-8") ||
        !strcmp(format, "UTF8_STRING")) {
        if (o && o->has_utf8) *remote = "text/plain;charset=utf-8";
        else if (o && o->has_text) *remote = "text/plain";
        else if (o && o->has_utf8_string) *remote = "UTF8_STRING";
        return d->clipboard_text;
    }
    return NULL;
}

// A screenshot can exceed pipe capacity. Retain that selection independently
// while GLib drains it, even if the user copies something else in the meantime.
typedef struct {
    int fd;
    GBytes *bytes;
    gsize offset;
    guint source;
    guint timeout;
} BpClipboardWrite;

static void bp_clipboard_write_free(gpointer data) {
    BpClipboardWrite *w = data;
    if (w->timeout) g_source_remove(w->timeout);
    close(w->fd);
    g_bytes_unref(w->bytes);
    g_free(w);
}

static gboolean bp_clipboard_write_timeout(gpointer data) {
    BpClipboardWrite *w = data;
    w->timeout = 0;
    g_source_remove(w->source);
    return G_SOURCE_REMOVE;
}

static gboolean bp_clipboard_write(int fd, GIOCondition events, gpointer data) {
    BpClipboardWrite *w = data;
    if (events & (G_IO_ERR | G_IO_HUP | G_IO_NVAL)) return G_SOURCE_REMOVE;
    gsize length;
    const uint8_t *bytes = g_bytes_get_data(w->bytes, &length);
    if (w->offset >= length) return G_SOURCE_REMOVE;
    ssize_t n = write(fd, bytes + w->offset, length - w->offset);
    if (n < 0) return errno == EAGAIN || errno == EINTR;
    w->offset += n;
    return n > 0 && w->offset < length;
}

static void on_data_src_send(void *data, struct wl_data_source *src, const char *mime, int32_t fd) {
    BpWlDisplay *d = data;
    const char *remote;
    GBytes *bytes = src == d->clip_source ? bp_clipboard_lookup(d, mime, &remote) : NULL;
    if (!bytes || !g_unix_set_fd_nonblocking(fd, TRUE, NULL)) {
        close(fd);
        return;
    }
    BpClipboardWrite *w = g_new0(BpClipboardWrite, 1);
    w->fd = fd;
    w->bytes = g_bytes_ref(bytes);
    w->source = g_unix_fd_add_full(G_PRIORITY_DEFAULT, fd, G_IO_OUT | G_IO_ERR | G_IO_HUP,
                                    bp_clipboard_write, w, bp_clipboard_write_free);
    w->timeout = g_timeout_add_seconds(30, bp_clipboard_write_timeout, w);
}

static void on_data_src_cancelled(void *data, struct wl_data_source *src) {
    BpWlDisplay *d = (BpWlDisplay *)data;
    if (d && d->clip_source == src) {
        d->clip_source = NULL;
        bp_clipboard_clear(d);
        bp_wpe_clipboard_notify_external();
    }
    wl_data_source_destroy(src);
}

static void on_data_src_dnd_drop(void *data, struct wl_data_source *src) { (void)data; (void)src; }
static void on_data_src_dnd_finished(void *data, struct wl_data_source *src) { (void)data; (void)src; }
static void on_data_src_action(void *data, struct wl_data_source *src, uint32_t action) { (void)data; (void)src; (void)action; }

static const struct wl_data_source_listener k_data_src_listener = {
    .target = on_data_src_target,
    .send = on_data_src_send,
    .cancelled = on_data_src_cancelled,
    .dnd_drop_performed = on_data_src_dnd_drop,
    .dnd_finished = on_data_src_dnd_finished,
    .action = on_data_src_action,
};

static void on_psel_offer_mime(void *data, struct zwp_primary_selection_offer_v1 *offer, const char *mime) {
    (void)data; (void)offer; (void)mime;
}
static const struct zwp_primary_selection_offer_v1_listener k_psel_offer_listener = {
    .offer = on_psel_offer_mime,
};

static void on_psel_data_offer(void *data, struct zwp_primary_selection_device_v1 *dev,
                               struct zwp_primary_selection_offer_v1 *offer) {
    (void)dev;
    BpWlDisplay *d = (BpWlDisplay *)data;
    if (!offer) return;
    if (d->psel_pending_offer) {
        zwp_primary_selection_offer_v1_destroy(d->psel_pending_offer);
    }
    d->psel_pending_offer = offer;
    zwp_primary_selection_offer_v1_add_listener(offer, &k_psel_offer_listener, d);
}

static void on_psel_selection(void *data, struct zwp_primary_selection_device_v1 *dev,
                              struct zwp_primary_selection_offer_v1 *offer) {
    (void)dev;
    BpWlDisplay *d = (BpWlDisplay *)data;
    if (d->psel_pending_offer == offer) d->psel_pending_offer = NULL;
    if (offer) zwp_primary_selection_offer_v1_destroy(offer);
}

static const struct zwp_primary_selection_device_v1_listener k_psel_dev_listener = {
    .data_offer = on_psel_data_offer,
    .selection = on_psel_selection,
};

static void on_ti_enter(void *data, struct zwp_text_input_v3 *ti, struct wl_surface *surface) {
    BpWlDisplay *d = (BpWlDisplay *)data;
    d->ti_focus = bp_wl_find_surface(d, surface);
    zwp_text_input_v3_enable(ti);
    zwp_text_input_v3_commit(ti);
}

static void on_ti_leave(void *data, struct zwp_text_input_v3 *ti, struct wl_surface *surface) {
    (void)surface;
    BpWlDisplay *d = (BpWlDisplay *)data;
    d->ti_focus = NULL;
    d->ti_before = d->ti_after = 0;
    free(d->ti_pending_preedit); d->ti_pending_preedit = NULL; d->ti_has_preedit = false;
    free(d->ti_pending_commit); d->ti_pending_commit = NULL; d->ti_has_commit = false;
    zwp_text_input_v3_disable(ti);
    zwp_text_input_v3_commit(ti);
}

static void on_ti_preedit_string(void *data, struct zwp_text_input_v3 *ti,
                                 const char *text, int32_t cursor_begin, int32_t cursor_end) {
    (void)ti; (void)cursor_end;
    BpWlDisplay *d = (BpWlDisplay *)data;
    free(d->ti_pending_preedit);
    d->ti_pending_preedit = text ? strdup(text) : NULL;
    d->ti_preedit_cursor = cursor_begin;
    d->ti_has_preedit = true;
}

static void on_ti_commit_string(void *data, struct zwp_text_input_v3 *ti, const char *text) {
    (void)ti;
    BpWlDisplay *d = (BpWlDisplay *)data;
    free(d->ti_pending_commit);
    d->ti_pending_commit = text ? strdup(text) : NULL;
    d->ti_has_commit = true;
}

static void on_ti_delete_surrounding(void *data, struct zwp_text_input_v3 *ti,
                                     uint32_t before_len, uint32_t after_len) {
    (void)ti;
    BpWlDisplay *d = data;
    d->ti_before = before_len;
    d->ti_after = after_len;
}

static void on_ti_done(void *data, struct zwp_text_input_v3 *ti, uint32_t serial) {
    (void)ti; (void)serial;
    BpWlDisplay *d = (BpWlDisplay *)data;
    BpWlWindow *w = d->ti_focus ? d->ti_focus : d->keyboard_focus;
    if (w) {
        if (d->ti_before || d->ti_after) {
            bp_wpe_delete_surrounding(w->vk, d->ti_before, d->ti_after);
        }
        if (d->ti_has_commit && d->ti_pending_commit && d->ti_pending_commit[0]) {
            bp_push_utf8_text(w, d->mods, d->ti_pending_commit, true);
            bp_win_push_ev(w, BP_EV_COMMIT, d->mods, (int32_t)strlen(d->ti_pending_commit), 0);
        }
        if (d->ti_has_preedit) {
            free(w->ime_preedit);
            w->ime_preedit = d->ti_pending_preedit;
            d->ti_pending_preedit = NULL;
            bp_win_push_ev(w, BP_EV_PREEDIT, d->mods, d->ti_preedit_cursor, 0);
        }
    }
    d->ti_before = d->ti_after = 0;
    free(d->ti_pending_preedit); d->ti_pending_preedit = NULL; d->ti_has_preedit = false;
    free(d->ti_pending_commit); d->ti_pending_commit = NULL; d->ti_has_commit = false;
}

static void on_ti_action(void *data, struct zwp_text_input_v3 *ti, uint32_t action, uint32_t serial) {
    (void)data; (void)ti; (void)action; (void)serial;
}
static void on_ti_language(void *data, struct zwp_text_input_v3 *ti, const char *lang) {
    (void)data; (void)ti; (void)lang;
}
static void on_ti_preedit_hint(void *data, struct zwp_text_input_v3 *ti, uint32_t start, uint32_t end, uint32_t hint) {
    (void)data; (void)ti; (void)start; (void)end; (void)hint;
}

static const struct zwp_text_input_v3_listener k_ti_listener = {
    .enter = on_ti_enter,
    .leave = on_ti_leave,
    .preedit_string = on_ti_preedit_string,
    .commit_string = on_ti_commit_string,
    .delete_surrounding_text = on_ti_delete_surrounding,
    .done = on_ti_done,
    .action = on_ti_action,
    .language = on_ti_language,
    .preedit_hint = on_ti_preedit_hint,
};

static void bp_wl_bind_seat_devices(BpWlDisplay *d) {
    if (!d || !d->seat) return;
    if (d->pointer && d->cursor_mgr && !d->cursor_dev) {
        d->cursor_dev = wp_cursor_shape_manager_v1_get_pointer(d->cursor_mgr, d->pointer);
    }
    if (d->ti_mgr && !d->ti) {
        d->ti = zwp_text_input_manager_v3_get_text_input(d->ti_mgr, d->seat);
        if (d->ti) zwp_text_input_v3_add_listener(d->ti, &k_ti_listener, d);
    }
    if (d->data_mgr && !d->data_dev) {
        d->data_dev = wl_data_device_manager_get_data_device(d->data_mgr, d->seat);
        if (d->data_dev) wl_data_device_add_listener(d->data_dev, &k_data_dev_listener, d);
    }
    if (d->psel_mgr && !d->psel_dev) {
        d->psel_dev = zwp_primary_selection_device_manager_v1_get_device(d->psel_mgr, d->seat);
        if (d->psel_dev) zwp_primary_selection_device_v1_add_listener(d->psel_dev, &k_psel_dev_listener, d);
    }
}

static void on_seat_caps(void *data, struct wl_seat *seat, uint32_t caps) {
    BpWlDisplay *d = (BpWlDisplay *)data;
    if ((caps & WL_SEAT_CAPABILITY_POINTER) && !d->pointer) {
        d->pointer = wl_seat_get_pointer(seat);
        wl_pointer_add_listener(d->pointer, &k_ptr_listener, d);
    }
    if ((caps & WL_SEAT_CAPABILITY_KEYBOARD) && !d->keyboard) {
        d->keyboard = wl_seat_get_keyboard(seat);
        wl_keyboard_add_listener(d->keyboard, &k_kbd_listener, d);
    }
    bp_wl_bind_seat_devices(d);
}

static void on_seat_name(void *d, struct wl_seat *s, const char *name) { (void)d; (void)s; (void)name; }
static const struct wl_seat_listener k_seat_listener = { .capabilities = on_seat_caps, .name = on_seat_name };

static void on_reg_global(void *data, struct wl_registry *reg, uint32_t name, const char *iface, uint32_t ver) {
    BpWlDisplay *d = (BpWlDisplay *)data;
    if (strcmp(iface, wl_compositor_interface.name) == 0) {
        d->compositor = wl_registry_bind(reg, name, &wl_compositor_interface, ver < 6 ? ver : 6);
    } else if (strcmp(iface, wl_shm_interface.name) == 0) {
        d->shm = wl_registry_bind(reg, name, &wl_shm_interface, 1);
    } else if (strcmp(iface, wl_seat_interface.name) == 0) {
        d->seat = wl_registry_bind(reg, name, &wl_seat_interface, ver < 9 ? ver : 9);
        wl_seat_add_listener(d->seat, &k_seat_listener, d);
    } else if (strcmp(iface, wl_data_device_manager_interface.name) == 0) {
        d->data_mgr = wl_registry_bind(reg, name, &wl_data_device_manager_interface, ver < 3 ? ver : 3);
    } else if (strcmp(iface, xdg_wm_base_interface.name) == 0) {
        d->wm_base = wl_registry_bind(reg, name, &xdg_wm_base_interface, ver < 6 ? ver : 6);
        xdg_wm_base_add_listener(d->wm_base, &k_wm_listener, d);
    } else if (strcmp(iface, zxdg_decoration_manager_v1_interface.name) == 0) {
        d->deco_mgr = wl_registry_bind(reg, name, &zxdg_decoration_manager_v1_interface, 1);
    } else if (strcmp(iface, wp_viewporter_interface.name) == 0) {
        d->viewporter = wl_registry_bind(reg, name, &wp_viewporter_interface, 1);
    } else if (strcmp(iface, wp_fractional_scale_manager_v1_interface.name) == 0) {
        d->frac_mgr = wl_registry_bind(reg, name, &wp_fractional_scale_manager_v1_interface, 1);
    } else if (strcmp(iface, wp_cursor_shape_manager_v1_interface.name) == 0) {
        d->cursor_mgr = wl_registry_bind(reg, name, &wp_cursor_shape_manager_v1_interface, 1);
    } else if (strcmp(iface, zwp_text_input_manager_v3_interface.name) == 0) {
        d->ti_mgr = wl_registry_bind(reg, name, &zwp_text_input_manager_v3_interface, 1);
    } else if (strcmp(iface, xdg_activation_v1_interface.name) == 0) {
        d->activation = wl_registry_bind(reg, name, &xdg_activation_v1_interface, 1);
    } else if (strcmp(iface, xdg_toplevel_icon_manager_v1_interface.name) == 0) {
        d->icon_mgr = wl_registry_bind(reg, name, &xdg_toplevel_icon_manager_v1_interface, 1);
        if (d->icon_mgr) xdg_toplevel_icon_manager_v1_add_listener(d->icon_mgr, &k_icon_mgr_listener, d);
    } else if (strcmp(iface, zwp_primary_selection_device_manager_v1_interface.name) == 0) {
        d->psel_mgr = wl_registry_bind(reg, name, &zwp_primary_selection_device_manager_v1_interface, 1);
    }
    bp_wl_bind_seat_devices(d);
}
static void on_reg_remove(void *d, struct wl_registry *reg, uint32_t name) { (void)d; (void)reg; (void)name; }
static const struct wl_registry_listener k_reg_listener = { .global = on_reg_global, .global_remove = on_reg_remove };

static void on_xdg_surface_configure(void *data, struct xdg_surface *xs, uint32_t serial) {
    BpWlWindow *w = (BpWlWindow *)data;
    xdg_surface_ack_configure(xs, serial);
    w->configured = true;
    if (w->activated != w->pending_activated) {
        w->activated = w->pending_activated;
        blood_host_webview_set_toplevel_active(w->webview_handle, w->activated);
    }
    if (w->pending_w_pt > 0 && w->pending_h_pt > 0) {
        w->width_pt = w->pending_w_pt;
        w->height_pt = w->pending_h_pt;
        w->pending_w_pt = 0;
        w->pending_h_pt = 0;
        if (w->viewport) wp_viewport_set_destination(w->viewport, (int32_t)w->width_pt, (int32_t)w->height_pt);
        if (w->vk) bp_vk_target_resize(w->vk, w->width_pt, w->height_pt, w->scale_120);
        bp_win_push_ev(w, BP_EV_RESIZE, 0, (int32_t)(w->width_pt * 16u), (int32_t)(w->height_pt * 16u));
    }
    bp_win_push_ev(w, BP_EV_CONFIG, w->csd_mode ? 1u : 0u, (int32_t)w->width_pt, (int32_t)w->height_pt);
}
static const struct xdg_surface_listener k_xs_listener = { .configure = on_xdg_surface_configure };

static void on_tl_configure(void *data, struct xdg_toplevel *tl, int32_t width, int32_t height, struct wl_array *states) {
    (void)tl;
    BpWlWindow *w = (BpWlWindow *)data;
    if (width > 0 && height > 0) { w->pending_w_pt = (uint32_t)width; w->pending_h_pt = (uint32_t)height; }
    w->maximized = false;
    w->fullscreen = false;
    w->pending_activated = false;
    uint32_t *st;
    wl_array_for_each(st, states) {
        if (*st == XDG_TOPLEVEL_STATE_MAXIMIZED) w->maximized = true;
        if (*st == XDG_TOPLEVEL_STATE_FULLSCREEN) w->fullscreen = true;
        if (*st == XDG_TOPLEVEL_STATE_ACTIVATED) w->pending_activated = true;
    }
}
static void on_tl_close(void *data, struct xdg_toplevel *tl) {
    (void)tl;
    bp_win_push_ev((BpWlWindow *)data, BP_EV_QUIT, 0, 0, 0);
}
static void on_tl_configure_bounds(void *d, struct xdg_toplevel *tl, int32_t w, int32_t h) { (void)d; (void)tl; (void)w; (void)h; }
static void on_tl_wm_caps(void *d, struct xdg_toplevel *tl, struct wl_array *c) { (void)d; (void)tl; (void)c; }
static const struct xdg_toplevel_listener k_tl_listener = {
    .configure = on_tl_configure,
    .close = on_tl_close,
    .configure_bounds = on_tl_configure_bounds,
    .wm_capabilities = on_tl_wm_caps,
};

static void on_deco_configure(void *data, struct zxdg_toplevel_decoration_v1 *deco, uint32_t mode) {
    (void)deco;
    BpWlWindow *w = (BpWlWindow *)data;
    w->csd_mode = (mode == ZXDG_TOPLEVEL_DECORATION_V1_MODE_CLIENT_SIDE);
}
static const struct zxdg_toplevel_decoration_v1_listener k_deco_listener = { .configure = on_deco_configure };

static void on_frac_scale(void *data, struct wp_fractional_scale_v1 *fs, uint32_t scale_120) {
    (void)fs;
    BpWlWindow *w = (BpWlWindow *)data;
    if (scale_120 == 0) scale_120 = 120;
    w->scale_120 = scale_120;
    if (w->vk) bp_vk_target_resize(w->vk, w->width_pt, w->height_pt, w->scale_120);
    bp_win_push_ev(w, BP_EV_SCALE, 0, (int32_t)scale_120, 0);
}
static const struct wp_fractional_scale_v1_listener k_frac_listener = { .preferred_scale = on_frac_scale };

BpWlDisplay *bp_wl_display_get(void) {
    if (g_wl_tried) return g_wl;
    g_wl_tried = true;
    struct wl_display *raw = wl_display_connect(NULL);
    if (!raw) return NULL;
    BpWlDisplay *d = calloc(1, sizeof(*d));
    if (!d) { wl_display_disconnect(raw); return NULL; }
    d->display = raw;
    d->win_gen = 1;
    d->repeat_fd = timerfd_create(CLOCK_MONOTONIC, TFD_NONBLOCK | TFD_CLOEXEC);
    d->repeat_rate = 25;
    d->repeat_delay = 400;
    d->xkb_ctx = xkb_context_new(XKB_CONTEXT_NO_FLAGS);
    const char *locale = getenv("LC_ALL");
    if (!locale || !locale[0]) locale = getenv("LC_CTYPE");
    if (!locale || !locale[0]) locale = getenv("LANG");
    if (!locale || !locale[0]) locale = "C";
    d->compose_table = xkb_compose_table_new_from_locale(d->xkb_ctx, locale, XKB_COMPOSE_COMPILE_NO_FLAGS);
    if (d->compose_table) d->compose_state = xkb_compose_state_new(d->compose_table, XKB_COMPOSE_STATE_NO_FLAGS);

    d->registry = wl_display_get_registry(raw);
    wl_registry_add_listener(d->registry, &k_reg_listener, d);
    wl_display_roundtrip(raw);
    wl_display_roundtrip(raw);
    bp_wl_bind_seat_devices(d);
    g_wl = d;
    return d;
}

bool bp_wl_is_disconnected(BpWlDisplay *d) { return !d || d->disconnected; }
int bp_wl_display_fd(BpWlDisplay *d) { return (d && d->display && !d->disconnected) ? wl_display_get_fd(d->display) : -1; }
int bp_wl_repeat_fd(BpWlDisplay *d) { return (d && !d->disconnected) ? d->repeat_fd : -1; }
void bp_wl_handle_repeat(BpWlDisplay *d) {
    if (!d || d->repeat_fd < 0) return;
    uint64_t exp = 0;
    while (read(d->repeat_fd, &exp, sizeof(exp)) > 0) {}
    if (!d->keyboard_focus || d->repeat_kc == 0 || d->repeat_wire == 0) {
        bp_wl_disarm_repeat(d);
        return;
    }
    uint32_t mods = d->mods | BP_MOD_REPEAT;
    bp_win_push_ev(d->keyboard_focus, BP_EV_KEY, mods, d->repeat_wire, (int32_t)d->repeat_kc);
    if (!(d->mods & (BP_MOD_CTRL | BP_MOD_CMD))) {
        uint32_t cp = xkb_keysym_to_utf32(d->repeat_sym);
        if (cp >= 0x20u && cp != 0x7Fu) {
            bp_win_push_ev(d->keyboard_focus, BP_EV_TEXT, mods, (int32_t)cp, 0);
        }
    }
}
void *bp_wl_display_raw(BpWlDisplay *d) { return d ? d->display : NULL; }
void *bp_wl_display_xkb_context(BpWlDisplay *d) { return d ? d->xkb_ctx : NULL; }
void *bp_wl_display_xkb_keymap(BpWlDisplay *d) { return d ? d->xkb_keymap : NULL; }
void *bp_wl_display_xkb_state(BpWlDisplay *d) { return d ? d->xkb_state : NULL; }

int bp_wl_prepare_read(BpWlDisplay *d) {
    if (!d || !d->display || d->disconnected) return -1;
    if (wl_display_get_error(d->display) != 0) {
        bp_wl_mark_disconnected(d);
        return -1;
    }
    return wl_display_prepare_read(d->display);
}

int bp_wl_flush(BpWlDisplay *d) {
    if (!d || !d->display || d->disconnected) return -1;
    int r = wl_display_flush(d->display);
    if (r < 0) {
        if (errno == EAGAIN) return 1;
        bp_wl_mark_disconnected(d);
        return -1;
    }
    if (wl_display_get_error(d->display) != 0) {
        bp_wl_mark_disconnected(d);
        return -1;
    }
    return 0;
}

int bp_wl_read_events(BpWlDisplay *d) {
    if (!d || !d->display || d->disconnected) return -1;
    if (wl_display_read_events(d->display) < 0 || wl_display_get_error(d->display) != 0) {
        bp_wl_mark_disconnected(d);
        return -1;
    }
    return 0;
}

void bp_wl_cancel_read(BpWlDisplay *d) {
    if (d && d->display) wl_display_cancel_read(d->display);
}

int bp_wl_dispatch_pending(BpWlDisplay *d) {
    if (!d || !d->display || d->disconnected) return -1;
    if (wl_display_dispatch_pending(d->display) < 0 || wl_display_get_error(d->display) != 0) {
        bp_wl_mark_disconnected(d);
        return -1;
    }
    return 0;
}

uint32_t bp_wl_display_window_count(BpWlDisplay *d) {
    if (!d) return 0;
    uint32_t n = 0;
    for (uint32_t i = 0; i < BP_MAX_WINDOWS; i++) if (d->windows[i].handle) n++;
    return n;
}

void blood_host_window_close(uint64_t h);

void bp_wl_display_shutdown(void) {
    if (!g_wl) return;
    for (uint32_t i = 0; i < BP_MAX_WINDOWS; i++) {
        if (g_wl->windows[i].handle) {
            blood_host_window_close(g_wl->windows[i].handle);
        }
    }
    bp_destroy_data_offer(g_wl->clip_offer);
    bp_destroy_data_offer(g_wl->dnd_offer);
    while (g_wl->pending_offers) {
        BpDataOffer *next = g_wl->pending_offers->next;
        bp_destroy_data_offer(g_wl->pending_offers);
        g_wl->pending_offers = next;
    }
    if (g_wl->clip_source) wl_data_source_destroy(g_wl->clip_source);
    if (g_wl->psel_pending_offer) zwp_primary_selection_offer_v1_destroy(g_wl->psel_pending_offer);
    if (g_wl->psel_dev) zwp_primary_selection_device_v1_destroy(g_wl->psel_dev);
    if (g_wl->ti) zwp_text_input_v3_destroy(g_wl->ti);
    if (g_wl->data_dev) wl_data_device_destroy(g_wl->data_dev);
    if (g_wl->cursor_dev) wp_cursor_shape_device_v1_destroy(g_wl->cursor_dev);
    free(g_wl->ti_pending_preedit);
    free(g_wl->ti_pending_commit);
    if (g_wl->compose_state) xkb_compose_state_unref(g_wl->compose_state);
    if (g_wl->compose_table) xkb_compose_table_unref(g_wl->compose_table);
    if (g_wl->xkb_state) xkb_state_unref(g_wl->xkb_state);
    if (g_wl->xkb_keymap) xkb_keymap_unref(g_wl->xkb_keymap);
    if (g_wl->xkb_ctx) xkb_context_unref(g_wl->xkb_ctx);
    bp_clipboard_clear(g_wl);
    if (g_wl->repeat_fd >= 0) close(g_wl->repeat_fd);
    if (g_wl->display) wl_display_disconnect(g_wl->display);
    free(g_wl);
    g_wl = NULL;
    g_wl_tried = false;
}

static void bp_wl_destroy_window_proxies(BpWlDisplay *d, BpWlWindow *w) {
    free(w->ime_preedit);
    w->ime_preedit = NULL;
    free(w->dnd_payload);
    w->dnd_payload = NULL;
    w->dnd_payload_len = 0;
    w->dnd_is_uris = false;
    if (w->deco) { zxdg_toplevel_decoration_v1_destroy(w->deco); w->deco = NULL; }
    if (w->frac_scale) { wp_fractional_scale_v1_destroy(w->frac_scale); w->frac_scale = NULL; }
    if (w->viewport) { wp_viewport_destroy(w->viewport); w->viewport = NULL; }
    if (w->toplevel) { xdg_toplevel_destroy(w->toplevel); w->toplevel = NULL; }
    if (w->xdg_surface) { xdg_surface_destroy(w->xdg_surface); w->xdg_surface = NULL; }
    if (w->surface) { wl_surface_destroy(w->surface); w->surface = NULL; }
    if (d) {
        if (d->pointer_focus == w) d->pointer_focus = NULL;
        if (d->keyboard_focus == w) d->keyboard_focus = NULL;
        if (d->dnd_focus == w) d->dnd_focus = NULL;
        if (d->ti_focus == w) {
            d->ti_focus = NULL;
            d->ti_before = d->ti_after = 0;
        }
    }
}

uint32_t blood_host_window_count(void) { return bp_wl_display_window_count(g_wl); }

uint64_t blood_host_window_open(uint32_t w_pt, uint32_t h_pt,
                                const uint8_t *title, uint64_t title_len,
                                const uint8_t *app_id, uint64_t app_id_len) {
    BpWlDisplay *d = bp_wl_display_get();
    if (!d || d->disconnected || !d->compositor || !d->wm_base) return 0;
    BpVkDevice *vkdev = bp_vk_device_get(NULL);
    if (!vkdev) return 0;

    BpWlWindow *w = NULL;
    uint32_t slot = 0;
    for (uint32_t i = 0; i < BP_MAX_WINDOWS; i++) {
        if (d->windows[i].handle == 0) { w = &d->windows[i]; slot = i; break; }
    }
    if (!w) return 0;
    memset(w, 0, sizeof(*w));
    w->width_pt = w_pt ? w_pt : 1100;
    w->height_pt = h_pt ? h_pt : 720;
    w->scale_120 = 120;
    w->csd_mode = true;

    w->surface = wl_compositor_create_surface(d->compositor);
    if (!w->surface) { memset(w, 0, sizeof(*w)); return 0; }
    wl_surface_set_buffer_scale(w->surface, 1);
    if (d->viewporter) {
        w->viewport = wp_viewporter_get_viewport(d->viewporter, w->surface);
        if (w->viewport) wp_viewport_set_destination(w->viewport, (int32_t)w->width_pt, (int32_t)w->height_pt);
    }
    if (d->frac_mgr) {
        w->frac_scale = wp_fractional_scale_manager_v1_get_fractional_scale(d->frac_mgr, w->surface);
        if (w->frac_scale) wp_fractional_scale_v1_add_listener(w->frac_scale, &k_frac_listener, w);
    }

    w->xdg_surface = xdg_wm_base_get_xdg_surface(d->wm_base, w->surface);
    if (!w->xdg_surface) {
        bp_wl_destroy_window_proxies(d, w);
        memset(w, 0, sizeof(*w));
        return 0;
    }
    xdg_surface_add_listener(w->xdg_surface, &k_xs_listener, w);
    w->toplevel = xdg_surface_get_toplevel(w->xdg_surface);
    if (!w->toplevel) {
        bp_wl_destroy_window_proxies(d, w);
        memset(w, 0, sizeof(*w));
        return 0;
    }
    xdg_toplevel_add_listener(w->toplevel, &k_tl_listener, w);
    xdg_toplevel_set_min_size(w->toplevel, 480, 360);

    if (d->deco_mgr) {
        w->deco = zxdg_decoration_manager_v1_get_toplevel_decoration(d->deco_mgr, w->toplevel);
        if (w->deco) {
            zxdg_toplevel_decoration_v1_add_listener(w->deco, &k_deco_listener, w);
            zxdg_toplevel_decoration_v1_set_mode(w->deco, ZXDG_TOPLEVEL_DECORATION_V1_MODE_CLIENT_SIDE);
        }
    }

    if (title && title_len > 0) {
        char *t = strndup((const char *)title, title_len);
        if (t) { xdg_toplevel_set_title(w->toplevel, t); free(t); }
    }
    if (app_id && app_id_len > 0) {
        char *a = strndup((const char *)app_id, app_id_len);
        if (a) { xdg_toplevel_set_app_id(w->toplevel, a); free(a); }
    }

    wl_surface_commit(w->surface);
    wl_display_roundtrip(d->display);
    for (int i = 0; i < 20 && !w->configured && !d->disconnected; i++) {
        if (wl_display_dispatch_pending(d->display) < 0) break;
        if (w->configured) break;
        struct pollfd pfd = { .fd = wl_display_get_fd(d->display), .events = POLLIN };
        wl_display_flush(d->display);
        if (poll(&pfd, 1, 10) > 0) {
            if (wl_display_dispatch(d->display) < 0) break;
        } else {
            break;
        }
    }

    w->vk = bp_vk_target_create_wayland(vkdev, d->display, w->surface, w->width_pt, w->height_pt, w->scale_120);
    if (!w->vk) {
        bp_wl_destroy_window_proxies(d, w);
        memset(w, 0, sizeof(*w));
        return 0;
    }

    w->gen = d->win_gen++;
    if (d->win_gen == 0) d->win_gen = 1;
    w->handle = ((uint64_t)w->gen << 32) | (uint64_t)(slot + 1u);
    return w->handle;
}

void blood_host_window_close(uint64_t h) {
    BpWlWindow *w = bp_wl_get_win(h);
    if (!w) return;
    if (w->vk) { bp_vk_target_destroy(w->vk); w->vk = NULL; }
    bp_wl_destroy_window_proxies(g_wl, w);
    w->handle = 0;
    w->gen = 0;
}

void blood_host_window_set_title(uint64_t h, const uint8_t *title, uint64_t len) {
    BpWlWindow *w = bp_wl_get_win(h);
    if (!w || !w->toplevel || !title) return;
    char *t = strndup((const char *)title, len);
    if (t) { xdg_toplevel_set_title(w->toplevel, t); free(t); }
}

void blood_host_window_set_app_id(uint64_t h, const uint8_t *app_id, uint64_t len) {
    BpWlWindow *w = bp_wl_get_win(h);
    if (!w || !w->toplevel || !app_id) return;
    char *a = strndup((const char *)app_id, len);
    if (a) { xdg_toplevel_set_app_id(w->toplevel, a); free(a); }
}

void blood_host_window_set_icon_rgba(uint64_t h, const uint8_t *rgba, uint64_t rgba_len, uint32_t w_px, uint32_t h_px) {
    BpWlWindow *w = bp_wl_get_win(h);
    if (!w || !w->toplevel || !g_wl || !g_wl->icon_mgr || !g_wl->shm || !rgba) return;
    if (w_px == 0 || h_px == 0 || w_px != h_px) return;
    uint64_t size = (uint64_t)w_px * (uint64_t)h_px * 4u;
    if (rgba_len < size || size > (64u * 1024u * 1024u)) return;

    int fd = memfd_create("bloodpie-icon", MFD_CLOEXEC);
    if (fd < 0) return;
    if (ftruncate(fd, (off_t)size) != 0) { close(fd); return; }
    uint8_t *dst = mmap(NULL, (size_t)size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (dst == MAP_FAILED) { close(fd); return; }

    for (uint64_t i = 0; i < size; i += 4u) {
        uint32_t r = rgba[i + 0u];
        uint32_t g = rgba[i + 1u];
        uint32_t b = rgba[i + 2u];
        uint32_t a = rgba[i + 3u];
        dst[i + 0u] = (uint8_t)((b * a + 127u) / 255u);
        dst[i + 1u] = (uint8_t)((g * a + 127u) / 255u);
        dst[i + 2u] = (uint8_t)((r * a + 127u) / 255u);
        dst[i + 3u] = (uint8_t)a;
    }
    munmap(dst, (size_t)size);

    struct wl_shm_pool *pool = wl_shm_create_pool(g_wl->shm, fd, (int32_t)size);
    close(fd);
    if (!pool) return;
    struct wl_buffer *buf = wl_shm_pool_create_buffer(pool, 0, (int32_t)w_px, (int32_t)h_px,
                                                      (int32_t)(w_px * 4u), WL_SHM_FORMAT_ARGB8888);
    wl_shm_pool_destroy(pool);
    if (!buf) return;

    struct xdg_toplevel_icon_v1 *icon = xdg_toplevel_icon_manager_v1_create_icon(g_wl->icon_mgr);
    if (icon) {
        xdg_toplevel_icon_v1_add_buffer(icon, buf, 1);
        xdg_toplevel_icon_manager_v1_set_icon(g_wl->icon_mgr, w->toplevel, icon);
        xdg_toplevel_icon_v1_destroy(icon);
    }
    wl_buffer_destroy(buf);
}

void blood_host_window_begin_move(uint64_t h) {
    BpWlWindow *w = bp_wl_get_win(h);
    if (w && w->toplevel && g_wl->seat && g_wl->last_button_serial) {
        xdg_toplevel_move(w->toplevel, g_wl->seat, g_wl->last_button_serial);
    }
}

void blood_host_window_begin_resize(uint64_t h, uint32_t edge) {
    BpWlWindow *w = bp_wl_get_win(h);
    if (w && w->toplevel && g_wl->seat && g_wl->last_button_serial) {
        xdg_toplevel_resize(w->toplevel, g_wl->seat, g_wl->last_button_serial, edge);
    }
}

void blood_host_window_minimize(uint64_t h) {
    BpWlWindow *w = bp_wl_get_win(h);
    if (w && w->toplevel) xdg_toplevel_set_minimized(w->toplevel);
}

void blood_host_window_toggle_maximize(uint64_t h) {
    BpWlWindow *w = bp_wl_get_win(h);
    if (!w || !w->toplevel) return;
    if (w->maximized) xdg_toplevel_unset_maximized(w->toplevel);
    else xdg_toplevel_set_maximized(w->toplevel);
}

void blood_host_window_toggle_fullscreen(uint64_t h) {
    BpWlWindow *w = bp_wl_get_win(h);
    if (!w || !w->toplevel) return;
    if (w->fullscreen) xdg_toplevel_unset_fullscreen(w->toplevel);
    else xdg_toplevel_set_fullscreen(w->toplevel, NULL);
}

void blood_host_window_activate(uint64_t h, const uint8_t *token, uint64_t len) {
    BpWlWindow *w = bp_wl_get_win(h);
    if (!w || !w->surface || !g_wl->activation || !token || len == 0) return;
    char *t = strndup((const char *)token, len);
    if (t) { xdg_activation_v1_activate(g_wl->activation, t, w->surface); free(t); }
}

void blood_host_window_set_cursor(uint64_t h, uint32_t cursor) {
    BpWlWindow *w = bp_wl_get_win(h);
    if (!w || !g_wl->cursor_dev || !g_wl->last_pointer_serial) return;
    uint32_t shape = WP_CURSOR_SHAPE_DEVICE_V1_SHAPE_DEFAULT;
    switch (cursor) {
    case BP_CURSOR_POINTER: shape = WP_CURSOR_SHAPE_DEVICE_V1_SHAPE_POINTER; break;
    case BP_CURSOR_TEXT: shape = WP_CURSOR_SHAPE_DEVICE_V1_SHAPE_TEXT; break;
    case BP_CURSOR_RESIZE_EW: shape = WP_CURSOR_SHAPE_DEVICE_V1_SHAPE_EW_RESIZE; break;
    case BP_CURSOR_RESIZE_NS: shape = WP_CURSOR_SHAPE_DEVICE_V1_SHAPE_NS_RESIZE; break;
    case BP_CURSOR_RESIZE_NW: shape = WP_CURSOR_SHAPE_DEVICE_V1_SHAPE_NW_RESIZE; break;
    case BP_CURSOR_RESIZE_NE: shape = WP_CURSOR_SHAPE_DEVICE_V1_SHAPE_NE_RESIZE; break;
    case BP_CURSOR_RESIZE_SW: shape = WP_CURSOR_SHAPE_DEVICE_V1_SHAPE_SW_RESIZE; break;
    case BP_CURSOR_RESIZE_SE: shape = WP_CURSOR_SHAPE_DEVICE_V1_SHAPE_SE_RESIZE; break;
    default: break;
    }
    wp_cursor_shape_device_v1_set_shape(g_wl->cursor_dev, g_wl->last_pointer_serial, shape);
}

uint64_t blood_host_window_ime_preedit(uint64_t h, uint8_t *out, uint64_t cap) {
    BpWlWindow *w = bp_wl_get_win(h);
    if (!w || !w->ime_preedit || !out) return 0u;
    size_t len = strlen(w->ime_preedit);
    if (len > cap) return 0u;
    memcpy(out, w->ime_preedit, len);
    return len;
}

void bp_wl_set_surrounding(BpVkTarget *target, const char *text, int32_t cursor, int32_t anchor) {
    BpWlDisplay *d = g_wl;
    if (!target || !d || !d->ti || !d->ti_focus || d->ti_focus->vk != target) return;
    zwp_text_input_v3_set_surrounding_text(d->ti, text, cursor, anchor);
    zwp_text_input_v3_commit(d->ti);
}

void blood_host_window_set_ime_rect(uint64_t h, int32_t x, int32_t y, int32_t w_pt, int32_t h_pt) {
    BpWlWindow *w = bp_wl_get_win(h);
    if (!w || !g_wl->ti) return;
    zwp_text_input_v3_set_cursor_rectangle(g_wl->ti, x, y, w_pt, h_pt);
    zwp_text_input_v3_commit(g_wl->ti);
}

void blood_host_window_set_theme(uint64_t h, uint32_t light) {
    BpWlWindow *w = bp_wl_get_win(h);
    if (w && w->vk) bp_vk_target_set_theme(w->vk, light != 0);
}

uint32_t blood_host_window_is_csd(uint64_t h) {
    BpWlWindow *w = bp_wl_get_win(h);
    return (w && w->csd_mode) ? 1u : 0u;
}

void blood_host_window_size(uint64_t h, uint32_t *out_w, uint32_t *out_h, uint32_t *out_scale_120) {
    BpWlWindow *w = bp_wl_get_win(h);
    if (!w) return;
    if (out_w) *out_w = w->width_pt;
    if (out_h) *out_h = w->height_pt;
    if (out_scale_120) *out_scale_120 = w->scale_120;
}

uint64_t blood_host_window_poll_events(uint64_t h, uint8_t *dst, uint64_t dst_len) {
    BpWlWindow *w = bp_wl_get_win(h);
    uint64_t cap_events = dst_len / sizeof(BpHostEvent);
    if (!w || !dst || cap_events == 0) return 0;
    BpHostEvent *out = (BpHostEvent *)dst;
    uint64_t n = 0;
    while (w->ev_count > 0 && n < cap_events) {
        out[n++] = w->evs[w->ev_head];
        w->ev_head = (w->ev_head + 1u) % BP_WL_EV_CAP;
        w->ev_count--;
    }
    return n;
}

uint64_t blood_host_window_take_dnd_uris(uint64_t h, uint8_t *dst, uint64_t dst_cap, uint32_t *out_is_uris) {
    BpWlWindow *w = bp_wl_get_win(h);
    if (out_is_uris) *out_is_uris = 0u;
    if (!w || !w->dnd_payload || w->dnd_payload_len == 0) return 0;
    if (out_is_uris) *out_is_uris = w->dnd_is_uris ? 1u : 0u;
    uint64_t n = (uint64_t)w->dnd_payload_len;
    if (dst && dst_cap > 0) {
        uint64_t copy = n < dst_cap ? n : dst_cap;
        memcpy(dst, w->dnd_payload, (size_t)copy);
        n = copy;
    }
    free(w->dnd_payload);
    w->dnd_payload = NULL;
    w->dnd_payload_len = 0;
    w->dnd_is_uris = false;
    return n;
}

bool bp_wl_clipboard_set(GBytes *text, GBytes *html, GBytes *png) {
    BpWlDisplay *d = g_wl;
    if (!d || d->disconnected || !d->data_mgr || !d->data_dev || (!text && !html && !png)) return false;
    uint32_t serial = d->last_key_serial ? d->last_key_serial : d->last_button_serial;
    if (!serial) return false;
    struct wl_data_source *source = wl_data_device_manager_create_data_source(d->data_mgr);
    if (!source) return false;
    if (d->clip_source) wl_data_source_destroy(d->clip_source);
    bp_clipboard_clear(d);
    d->clip_source = source;
    wl_data_source_add_listener(source, &k_data_src_listener, d);
    if (text) {
        d->clipboard_text = g_bytes_ref(text);
        wl_data_source_offer(source, "text/plain;charset=utf-8");
        wl_data_source_offer(source, "text/plain");
        wl_data_source_offer(source, "UTF8_STRING");
    }
    if (html) {
        d->clipboard_html = g_bytes_ref(html);
        wl_data_source_offer(source, "text/html");
    }
    if (png) {
        d->clipboard_png = g_bytes_ref(png);
        wl_data_source_offer(source, "image/png");
    }
    wl_data_device_set_selection(d->data_dev, source, serial);
    bp_wl_flush(d);
    return true;
}

bool bp_wl_clipboard_has(const char *format) {
    const char *remote;
    return g_wl && (bp_clipboard_lookup(g_wl, format, &remote) || remote);
}

GBytes *bp_wl_clipboard_read(const char *format) {
    BpWlDisplay *d = g_wl;
    if (!d || d->disconnected) return NULL;
    const char *remote;
    GBytes *local = bp_clipboard_lookup(d, format, &remote);
    if (local) return g_bytes_ref(local);
    if (!remote) return NULL;
    int fds[2];
    if (pipe2(fds, O_CLOEXEC) != 0) return NULL;
    wl_data_offer_receive(d->clip_offer->offer, remote, fds[1]);
    close(fds[1]);
    bp_wl_flush(d);

    // WPE's read vfunc is synchronous. Bound memory and total wait, and
    // distinguish EOF from a partial PNG or an unresponsive clipboard owner.
    g_autoptr(GByteArray) bytes = g_byte_array_new();
    struct pollfd pfd = { .fd = fds[0], .events = POLLIN };
    gint64 deadline = g_get_monotonic_time() + G_TIME_SPAN_SECOND;
    bool complete = false;
    for (;;) {
        gint64 left = deadline - g_get_monotonic_time();
        if (left <= 0) break;
        int pr = poll(&pfd, 1, (int)((left + 999) / 1000));
        if (pr < 0 && errno == EINTR) continue;
        if (pr <= 0) break;
        uint8_t buf[32768];
        ssize_t n = read(fds[0], buf, sizeof(buf));
        if (n < 0 && errno == EINTR) continue;
        if (n == 0) { complete = true; break; }
        if (n < 0 || bytes->len + n > 32u * 1024u * 1024u) break;
        g_byte_array_append(bytes, buf, (guint)n);
    }
    close(fds[0]);
    return complete ? g_byte_array_free_to_bytes(g_steal_pointer(&bytes)) : NULL;
}

int32_t blood_host_clipboard_set(const uint8_t *text, uint64_t len) {
    if (!text) return 0;
    g_autoptr(GBytes) bytes = g_bytes_new(text, len);
    return bp_wl_clipboard_set(bytes, NULL, NULL);
}

uint64_t blood_host_clipboard_get(uint8_t *dst, uint64_t dst_cap) {
    if (!dst || !dst_cap) return 0;
    g_autoptr(GBytes) bytes = bp_wl_clipboard_read("text/plain");
    if (!bytes) return 0;
    gsize size;
    const void *data = g_bytes_get_data(bytes, &size);
    size = MIN(size, dst_cap);
    if (size) memcpy(dst, data, size);
    return size;
}

uint64_t blood_host_window_present(
    uint64_t h,
    const uint8_t *tris, uint64_t tri_count,
    const uint8_t *quads, uint64_t quad_count,
    const uint8_t *runs, uint64_t run_count,
    const uint8_t *text_bytes, uint64_t text_len,
    const uint8_t *strokes, uint64_t stroke_count,
    const uint8_t *images, uint64_t image_count,
    const uint8_t *clips, uint64_t clip_count
) {
    BpWlWindow *w = bp_wl_get_win(h);
    if (!w || !w->vk || !w->configured) return 0;
    return bp_vk_target_render(
        w->vk,
        (const BpTriInst *)tris, (uint32_t)tri_count,
        (const BpQuadInst *)quads, (uint32_t)quad_count,
        (const BpTextRun *)runs, (uint32_t)run_count,
        text_bytes, text_len,
        (const BpStrokeInst *)strokes, (uint32_t)stroke_count,
        (const BpImageInst *)images, (uint32_t)image_count,
        (const BpClipRect *)clips, (uint32_t)clip_count
    );
}

int32_t blood_host_window_attach_webview(uint64_t win_h, uint64_t wv_h, uint32_t ext_slot,
                                         float x, float y, float w, float ht) {
    BpWlWindow *win = bp_wl_get_win(win_h);
    if (!win || !win->vk) return 0;
    BpWebView *wv = wv_h ? bp_wpe_get_ptr(wv_h) : NULL;
    if (!bp_vk_target_attach_webview(win->vk, wv, ext_slot, x, y, w, ht)) return 0;
    win->webview_handle = wv ? wv_h : 0;
    if (wv) blood_host_webview_set_toplevel_active(wv_h, win->activated);
    return 1;
}

BpVkTarget *bp_wl_window_vk_target(uint64_t h) {
    BpWlWindow *win = bp_wl_get_win(h);
    return win ? win->vk : NULL;
}

void blood_host_shutdown(void) {
    bp_wpe_shutdown();
    bp_wl_display_shutdown();
}
