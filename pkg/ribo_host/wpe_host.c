#include "host_internal.h"

#include <drm_fourcc.h>
#include <fcntl.h>
#include <gio/gio.h>
#include <glib-object.h>
#include <glib.h>
#include <jsc/jsc.h>
#include <libsoup/soup.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/random.h>
#include <sys/stat.h>
#include <unistd.h>
#include <wpe/webkit.h>
#include <wpe/wpe-platform.h>

#define BP_MAX_WEBVIEWS         16u
#define BP_MAX_MSG_QUEUE        128u
#define BP_MAX_WEB_EVENTS       128u
#define BP_MAX_SESSIONS         32u
#define BP_MAX_ACTIVE_DOWNLOADS 32u
#define BP_ORIGIN_CAP           512u
// Host bridge v1 bounds from ribo_core/bridge_wire.blood.
#define BP_BRIDGE_TITLE_MAX_CODE_POINTS 256
#define BP_BRIDGE_ROUTE_MAX_CODE_POINTS 2048

typedef struct {
    uint64_t wv_handle;
    uint64_t id;
    uint32_t last_pct;
    bool announced;
} BpDlCtx;

typedef struct {
    uint64_t id;
    WebKitDownload *dl;
    BpDlCtx *ctx;
} BpActiveDownload;

typedef struct {
    char *json;
    uint64_t doc_gen;
} BpBridgeMsg;

typedef struct {
    uint32_t kind;
    int32_t code;
    uint64_t doc_gen;
    char *text;
} BpWebEv;

typedef struct {
    char *canonical_path;
    WebKitNetworkSession *session;
} BpSessionCache;

enum { BP_NAV_NONE, BP_NAV_SIGN_IN, BP_NAV_PI };

struct BpWebView {
    uint64_t handle;
    WebKitWebView *web_view;
    WPEView *wpe_view;
    WPEToplevel *wpe_toplevel;
    WebKitUserContentManager *ucm;
    WebKitSettings *settings;
    WebKitNetworkSession *session;
    WebKitInputMethodContext *im_ctx;
    WebKitFindController *find_ctrl;
    GCancellable *cancellable;
    char host_nonce[33];
    char download_nonce[33];
    char expected_origin[BP_ORIGIN_CAP];
    int navigation_mode;
    char last_error[512];
    uint64_t doc_gen;
    uint32_t width_pt;
    uint32_t height_pt;
    double scale;
    double zoom_level;
    bool visible;
    bool has_frame;
    uint64_t dmabuf_frames;
    uint64_t shm_frames;
    uint64_t rejected_bridge_count;

    WPEBuffer *pending_buf;
    int pending_fence_fd;

    BpVkTarget *target;
    uint32_t ext_slot;

    WebKitScriptDialog *pending_dialog;
    WebKitFileChooserRequest *pending_chooser;
    WebKitWebView *pending_popup;
    guint popup_cleanup;
    bool popup_finished;
    BpActiveDownload active_dls[BP_MAX_ACTIVE_DOWNLOADS];
    uint64_t next_dl_id;

    // One serialized dispatch owns this slot until polled or retired, even if the event queue overflows.
    bool dispatch_busy;
    uint64_t dispatch_gen;
    uint64_t dispatch_ticket;
    uint64_t dispatch_doc_gen;
    int32_t dispatch_status;

    BpBridgeMsg msgs[BP_MAX_MSG_QUEUE];
    uint32_t msg_head, msg_tail, msg_count;
    BpWebEv events[BP_MAX_WEB_EVENTS];
    uint32_t ev_head, ev_tail, ev_count;
};

typedef struct {
    BpWebView *wv;
    uint32_t gen;
} BpWvSlot;

static BpWvSlot g_webviews[BP_MAX_WEBVIEWS];
static uint32_t g_wv_gen = 1;
static BpSessionCache g_sessions[BP_MAX_SESSIONS];
static uint32_t g_session_count = 0;

static bool g_wpe_init_done = false;
static bool g_wpe_force_shm = false;
static WPEDisplay *g_wpe_display = NULL;
static char g_wpe_render_node[128];
static char g_wpe_primary_node[128];

static bool bp_const_time_eq(const char *a, const char *b, size_t n) {
    unsigned char diff = 0;
    for (size_t i = 0; i < n; i++) diff |= (unsigned char)(a[i] ^ b[i]);
    return diff == 0;
}

static void bp_gen_nonce_hex(char out[33]) {
    uint8_t raw[16] = {0};
    if (getrandom(raw, sizeof(raw), 0) != (ssize_t)sizeof(raw)) {
        uint64_t t = bp_now_ns();
        memcpy(raw, &t, 8);
        uint64_t p = (uint64_t)(uintptr_t)out ^ (t * 0x9E3779B97F4A7C15uLL);
        memcpy(raw + 8, &p, 8);
    }
    static const char hex[] = "0123456789abcdef";
    for (size_t i = 0; i < 16; i++) {
        out[i * 2 + 0] = hex[raw[i] >> 4];
        out[i * 2 + 1] = hex[raw[i] & 0xFu];
    }
    out[32] = '\0';
}

static void bp_wv_push_msg(BpWebView *wv, const char *json) {
    if (!wv || !json) return;
    if (wv->msg_count == BP_MAX_MSG_QUEUE) {
        free(wv->msgs[wv->msg_head].json);
        wv->msg_head = (wv->msg_head + 1u) % BP_MAX_MSG_QUEUE;
        wv->msg_count--;
    }
    wv->msgs[wv->msg_tail] = (BpBridgeMsg){ .json = strdup(json), .doc_gen = wv->doc_gen };
    wv->msg_tail = (wv->msg_tail + 1u) % BP_MAX_MSG_QUEUE;
    wv->msg_count++;
    bp_loop_wake();
}

static void bp_wv_push_ev(BpWebView *wv, uint32_t kind, int32_t code, const char *text) {
    if (!wv) return;
    if (wv->ev_count == BP_MAX_WEB_EVENTS) {
        free(wv->events[wv->ev_head].text);
        wv->ev_head = (wv->ev_head + 1u) % BP_MAX_WEB_EVENTS;
        wv->ev_count--;
    }
    wv->events[wv->ev_tail] = (BpWebEv){
        .kind = kind,
        .code = code,
        .doc_gen = wv->doc_gen,
        .text = text ? strdup(text) : NULL,
    };
    wv->ev_tail = (wv->ev_tail + 1u) % BP_MAX_WEB_EVENTS;
    wv->ev_count++;
    bp_loop_wake();
}

static void bp_release_wpe_buffer_cb(void *ctx, void *wpe_buffer) {
    WPEView *view = (WPEView *)ctx;
    WPEBuffer *buf = (WPEBuffer *)wpe_buffer;
    if (!buf) return;
    if (view && WPE_IS_VIEW(view)) {
        wpe_view_buffer_released(view, buf);
    }
    g_object_unref(buf);
}

#define BP_TYPE_TOPLEVEL (bp_wpe_toplevel_get_type())
G_DECLARE_FINAL_TYPE(BpWpeToplevel, bp_wpe_toplevel, BP, WPE_TOPLEVEL, WPEToplevel)

struct _BpWpeToplevel {
    WPEToplevel parent_instance;
};

G_DEFINE_FINAL_TYPE(BpWpeToplevel, bp_wpe_toplevel, WPE_TYPE_TOPLEVEL)

static gboolean bp_toplevel_resize(WPEToplevel *tl, int width, int height) {
    wpe_toplevel_resized(tl, width, height);
    return TRUE;
}

static void bp_wpe_toplevel_class_init(BpWpeToplevelClass *klass) {
    WPE_TOPLEVEL_CLASS(klass)->resize = bp_toplevel_resize;
}

static void bp_wpe_toplevel_init(BpWpeToplevel *self) { (void)self; }

#define BP_TYPE_VIEW (bp_wpe_view_get_type())
G_DECLARE_FINAL_TYPE(BpWpeView, bp_wpe_view, BP, WPE_VIEW, WPEView)

struct _BpWpeView {
    WPEView parent_instance;
    BpWebView *owner;
};

G_DEFINE_FINAL_TYPE(BpWpeView, bp_wpe_view, WPE_TYPE_VIEW)

static gboolean bp_view_can_be_mapped(WPEView *view) {
    (void)view;
    return TRUE;
}

static void bp_view_set_cursor_from_name(WPEView *view, const char *name) {
    BpWpeView *self = BP_WPE_VIEW(view);
    if (self->owner && name) bp_wv_push_ev(self->owner, BP_WEB_EV_CURSOR, 0, name);
}

static gboolean bp_view_render_buffer(WPEView *view,
                                      WPEBuffer *buffer,
                                      const WPERectangle *damage_rects,
                                      guint n_damage_rects,
                                      GError **error) {
    (void)damage_rects;
    (void)n_damage_rects;
    (void)error;
    BpWpeView *self = BP_WPE_VIEW(view);
    BpWebView *wv = self->owner;
    if (!wv) {
        wpe_view_buffer_rendered(view, buffer);
        wpe_view_buffer_released(view, buffer);
        return TRUE;
    }

    int fence_fd = wpe_buffer_take_rendering_fence(buffer);
    if (WPE_IS_BUFFER_DMA_BUF(buffer)) {
        wv->dmabuf_frames++;
    } else if (WPE_IS_BUFFER_SHM(buffer)) {
        wv->shm_frames++;
    }
    wv->has_frame = true;

    if (wv->pending_buf) {
        if (wv->pending_fence_fd >= 0) { close(wv->pending_fence_fd); wv->pending_fence_fd = -1; }
        wpe_view_buffer_released(view, wv->pending_buf);
        g_clear_object(&wv->pending_buf);
    }
    wv->pending_buf = g_object_ref(buffer);
    wv->pending_fence_fd = fence_fd;

    wpe_view_buffer_rendered(view, buffer);
    bp_wv_push_ev(wv, BP_WEB_EV_FRAME, wpe_buffer_get_width(buffer), NULL);
    return TRUE;
}

static void bp_wpe_view_class_init(BpWpeViewClass *klass) {
    WPEViewClass *vc = WPE_VIEW_CLASS(klass);
    vc->can_be_mapped = bp_view_can_be_mapped;
    vc->render_buffer = bp_view_render_buffer;
    vc->set_cursor_from_name = bp_view_set_cursor_from_name;
}

static void bp_wpe_view_init(BpWpeView *self) {
    self->owner = NULL;
}

#define BP_TYPE_CLIPBOARD (bp_wpe_clipboard_get_type())
G_DECLARE_FINAL_TYPE(BpWpeClipboard, bp_wpe_clipboard, BP, WPE_CLIPBOARD, WPEClipboard)

struct _BpWpeClipboard {
    WPEClipboard parent_instance;
    bool importing;
};

G_DEFINE_FINAL_TYPE(BpWpeClipboard, bp_wpe_clipboard, WPE_TYPE_CLIPBOARD)

static GBytes *bp_clipboard_read(WPEClipboard *clipboard, const char *format) {
    (void)clipboard;
    return bp_wl_clipboard_read(format);
}

static void bp_clipboard_changed(WPEClipboard *clipboard, GPtrArray *formats,
                                 gboolean is_local, WPEClipboardContent *content) {
    if (WPE_CLIPBOARD_CLASS(bp_wpe_clipboard_parent_class)->changed) {
        WPE_CLIPBOARD_CLASS(bp_wpe_clipboard_parent_class)->changed(clipboard, formats, is_local, content);
    }
    if (!is_local || !content || BP_WPE_CLIPBOARD(clipboard)->importing) return;
    GBytes *plain = wpe_clipboard_content_get_bytes(content, "text/plain;charset=utf-8");
    if (!plain) plain = wpe_clipboard_content_get_bytes(content, "text/plain");
    if (!plain) plain = wpe_clipboard_content_get_bytes(content, "UTF8_STRING");
    const char *text = wpe_clipboard_content_get_text(content);
    g_autoptr(GBytes) fallback = !plain && text ? g_bytes_new(text, strlen(text)) : NULL;
    GBytes *html = wpe_clipboard_content_get_bytes(content, "text/html");
    if (!html) html = wpe_clipboard_content_get_bytes(content, "text/html;charset=utf-8");
    bp_wl_clipboard_set(plain ? plain : fallback, html, wpe_clipboard_content_get_bytes(content, "image/png"));
}

static void bp_wpe_clipboard_class_init(BpWpeClipboardClass *klass) {
    WPEClipboardClass *cc = WPE_CLIPBOARD_CLASS(klass);
    cc->read = bp_clipboard_read;
    cc->changed = bp_clipboard_changed;
}

static void bp_wpe_clipboard_init(BpWpeClipboard *self) { (void)self; }

#define BP_TYPE_IM_CONTEXT (bp_im_context_get_type())
G_DECLARE_FINAL_TYPE(BpImContext, bp_im_context, BP, IM_CONTEXT, WebKitInputMethodContext)

struct _BpImContext {
    WebKitInputMethodContext parent_instance;
    uint64_t handle;
    bool focused;
    char surrounding[4001];
    guint cursor, anchor;
};

G_DEFINE_FINAL_TYPE(BpImContext, bp_im_context, WEBKIT_TYPE_INPUT_METHOD_CONTEXT)

// text-input-v3 permits up to 4000 UTF-8 bytes, with both ends of the
// selection inside the advertised window. WebKit reports byte indexes too.
static void bp_im_surrounding(WebKitInputMethodContext *context, const char *text,
                              guint length, guint cursor, guint anchor) {
    BpImContext *im = BP_IM_CONTEXT(context);
    BpWebView *wv = bp_wpe_get_ptr(im->handle);
    if (!wv || !im->focused) return;
    guint lo = MIN(cursor, anchor), hi = MAX(cursor, anchor);
    if (!text || hi > length || hi - lo > 4000) {
        text = "";
        cursor = anchor = length = lo = hi = 0;
    }
    guint start = lo - MIN(lo, (4000 - (hi - lo)) / 2);
    guint end = start + MIN(length - start, 4000u);
    while (start < lo && (text[start] & 0xc0) == 0x80) start++;
    while (end < length && end > hi && (text[end] & 0xc0) == 0x80) end--;
    memcpy(im->surrounding, text + start, end - start);
    im->surrounding[end - start] = 0;
    im->cursor = cursor - start;
    im->anchor = anchor - start;
    bp_wl_set_surrounding(wv->target, im->surrounding, im->cursor, im->anchor);
}

void bp_wpe_delete_surrounding(BpVkTarget *target, uint32_t before, uint32_t after) {
    if (!target) return;
    for (size_t i = 0; i < BP_MAX_WEBVIEWS; i++) {
        BpWebView *wv = g_webviews[i].wv;
        if (!wv || wv->target != target) continue;
        BpImContext *im = BP_IM_CONTEXT(wv->im_ctx);
        guint lo = MIN(im->cursor, im->anchor), hi = MAX(im->cursor, im->anchor);
        if (!im->focused || before > lo || hi + (uint64_t)after > strlen(im->surrounding)) return;
        // WebKit's delete-surrounding signal counts UTF-16 units relative to
        // the selection start. Reject incomplete UTF-8 spans.
        glong offset, count;
        const char *start = im->surrounding + lo - before;
        g_autofree gunichar2 *prefix = g_utf8_to_utf16(start, before, NULL, &offset, NULL);
        g_autofree gunichar2 *span = g_utf8_to_utf16(start, before + hi - lo + after, NULL, &count, NULL);
        if (prefix && span) g_signal_emit_by_name(im, "delete-surrounding", -(gint)offset, (guint)count);
        return;
    }
}

static void bp_im_context_class_init(BpImContextClass *klass) {
    WEBKIT_INPUT_METHOD_CONTEXT_CLASS(klass)->notify_surrounding = bp_im_surrounding;
}
static void bp_im_context_init(BpImContext *self) { (void)self; }

#define BP_TYPE_DISPLAY (bp_wpe_display_get_type())
G_DECLARE_FINAL_TYPE(BpWpeDisplay, bp_wpe_display, BP, WPE_DISPLAY, WPEDisplay)

struct _BpWpeDisplay {
    WPEDisplay parent_instance;
    WPEDRMDevice *drm_device;
    WPEBufferFormats *formats;
    WPEKeymap *keymap;
    WPEClipboard *clipboard;
};

G_DEFINE_FINAL_TYPE(BpWpeDisplay, bp_wpe_display, WPE_TYPE_DISPLAY)

static gboolean bp_display_connect(WPEDisplay *display, GError **error) {
    (void)error;
    BpWpeDisplay *self = BP_WPE_DISPLAY(display);

    if (!g_wpe_force_shm) {
        self->drm_device = wpe_drm_device_new(g_wpe_primary_node, g_wpe_render_node);
        if (!self->drm_device) {
            g_wpe_force_shm = true;
            g_setenv("WEBKIT_DISABLE_DMABUF_RENDERER", "1", TRUE);
        } else {
            BpVkDevice *vk = bp_vk_device_get(g_wpe_render_node);
            uint32_t count = 0;
            const BpDrmFmtMod *fmts = bp_vk_device_dmabuf_formats(vk, &count);
            // WPE_BUFFER_FORMAT overrides the advertised Vulkan list. If its DRM
            // fourcc cannot be sampled, negotiate SHM before the web process starts.
            const char *override = g_getenv("WPE_BUFFER_FORMAT");
            if (override && strlen(override) >= 4) {
                uint32_t fourcc = fourcc_code(override[0], override[1], override[2], override[3]);
                uint32_t i = 0;
                while (i < count && fmts[i].fourcc != fourcc) i++;
                if (i == count) count = 0;
            }
            if (fmts && count > 0) {
                WPEBufferFormatsBuilder *builder = wpe_buffer_formats_builder_new(self->drm_device);
                wpe_buffer_formats_builder_append_group(builder, NULL, WPE_BUFFER_FORMAT_USAGE_RENDERING);
                for (uint32_t i = 0; i < count; i++) {
                    wpe_buffer_formats_builder_append_format(builder, fmts[i].fourcc, fmts[i].modifier);
                }
                self->formats = wpe_buffer_formats_builder_end(builder);
                wpe_buffer_formats_builder_unref(builder);
            } else {
                wpe_drm_device_unref(self->drm_device);
                self->drm_device = NULL;
                g_wpe_force_shm = true;
                g_setenv("WEBKIT_DISABLE_DMABUF_RENDERER", "1", TRUE);
            }
        }
    }

    self->keymap = wpe_keymap_xkb_new();
    self->clipboard = g_object_new(BP_TYPE_CLIPBOARD, "display", display, NULL);
    return TRUE;
}

static WPEView *bp_display_create_view(WPEDisplay *display) {
    WPEView *v = g_object_new(BP_TYPE_VIEW, "display", display, NULL);
    wpe_view_resized(v, 640, 480);
    return v;
}

static WPEToplevel *bp_display_create_toplevel(WPEDisplay *display, guint max_views) {
    return g_object_new(BP_TYPE_TOPLEVEL, "display", display, "max-views", max_views, NULL);
}

static gpointer bp_display_get_egl_display(WPEDisplay *display, GError **error) {
    (void)display; (void)error;
    return NULL;
}

static WPEDRMDevice *bp_display_get_drm_device(WPEDisplay *display) {
    return g_wpe_force_shm ? NULL : BP_WPE_DISPLAY(display)->drm_device;
}

static WPEBufferFormats *bp_display_get_preferred_buffer_formats(WPEDisplay *display) {
    // WPEDisplay caches and releases the vfunc result independently of our display.
    WPEBufferFormats *formats = BP_WPE_DISPLAY(display)->formats;
    return !g_wpe_force_shm && formats ? g_object_ref(formats) : NULL;
}

// Keep n_screens = 0 (proven requirement for libWPEWebKit 2.54.6 to avoid SIGABRT on load_uri).
static guint bp_display_get_n_screens(WPEDisplay *display) { (void)display; return 0; }
static WPEScreen *bp_display_get_screen(WPEDisplay *display, guint index) { (void)display; (void)index; return NULL; }

static gboolean bp_display_use_explicit_sync(WPEDisplay *display) {
    (void)display;
    if (g_wpe_force_shm) return FALSE;
    BpVkDevice *vk = bp_vk_device_get(g_wpe_render_node);
    return bp_vk_device_supports_explicit_sync(vk) ? TRUE : FALSE;
}

static WPEKeymap *bp_display_get_keymap(WPEDisplay *display) {
    return BP_WPE_DISPLAY(display)->keymap;
}

static WPEClipboard *bp_display_get_clipboard(WPEDisplay *display) {
    return BP_WPE_DISPLAY(display)->clipboard;
}

static void bp_display_dispose(GObject *obj) {
    BpWpeDisplay *self = BP_WPE_DISPLAY(obj);
    g_clear_object(&self->formats);
    g_clear_object(&self->keymap);
    g_clear_object(&self->clipboard);
    if (self->drm_device) {
        wpe_drm_device_unref(self->drm_device);
        self->drm_device = NULL;
    }
    G_OBJECT_CLASS(bp_wpe_display_parent_class)->dispose(obj);
}

static void bp_wpe_display_class_init(BpWpeDisplayClass *klass) {
    G_OBJECT_CLASS(klass)->dispose = bp_display_dispose;
    WPEDisplayClass *dc = WPE_DISPLAY_CLASS(klass);
    dc->connect = bp_display_connect;
    dc->create_view = bp_display_create_view;
    dc->create_toplevel = bp_display_create_toplevel;
    dc->get_egl_display = bp_display_get_egl_display;
    dc->get_drm_device = bp_display_get_drm_device;
    dc->get_preferred_buffer_formats = bp_display_get_preferred_buffer_formats;
    dc->get_n_screens = bp_display_get_n_screens;
    dc->get_screen = bp_display_get_screen;
    dc->use_explicit_sync = bp_display_use_explicit_sync;
    dc->get_keymap = bp_display_get_keymap;
    dc->get_clipboard = bp_display_get_clipboard;
}

void bp_wpe_clipboard_notify_external(void) {
    if (!g_wpe_display) return;
    BpWpeDisplay *self = BP_WPE_DISPLAY(g_wpe_display);
    if (!self->clipboard) return;
    GPtrArray *fmts = g_ptr_array_new_null_terminated(5, g_free, TRUE);
    const char *formats[] = {"text/plain;charset=utf-8", "text/plain", "UTF8_STRING", "text/html", "image/png"};
    for (size_t i = 0; i < G_N_ELEMENTS(formats); ++i) {
        if (bp_wl_clipboard_has(formats[i])) g_ptr_array_add(fmts, g_strdup(formats[i]));
    }
    WPEClipboardClass *cc = WPE_CLIPBOARD_GET_CLASS(self->clipboard);
    if (cc && cc->changed) {
        cc->changed(self->clipboard, fmts, FALSE, NULL);
    }
    g_ptr_array_unref(fmts);
}

// WPE 2.54 enumerates external MIME types but DOM paste reads the local
// content snapshot. Import on the paste gesture, without taking ownership of
// the Wayland selection or pre-reading arbitrary clipboard data on focus.
static void bp_prepare_paste(void) {
    if (!bp_wl_clipboard_has("image/png") && !bp_wl_clipboard_has("text/html") &&
        !bp_wl_clipboard_has("text/plain")) return;
    WPEClipboard *clipboard = BP_WPE_DISPLAY(g_wpe_display)->clipboard;
    WPEClipboardContent *content = wpe_clipboard_content_new();
    const char *types[] = {"image/png", "text/html", "text/plain;charset=utf-8"};
    for (size_t i = 0; i < G_N_ELEMENTS(types); i++) {
        g_autoptr(GBytes) data = bp_clipboard_read(clipboard, types[i]);
        if (!data) continue;
        if (!strcmp(types[i], "text/plain;charset=utf-8")) {
            gsize len;
            const char *bytes = g_bytes_get_data(data, &len);
            if (!len || !g_utf8_validate(bytes, len, NULL)) continue;
            g_autofree char *text = g_strndup(bytes, len);
            wpe_clipboard_content_set_text(content, text);
        } else {
            wpe_clipboard_content_set_bytes(content, types[i], data);
        }
    }
    BP_WPE_CLIPBOARD(clipboard)->importing = true;
    wpe_clipboard_set_content(clipboard, content);
    BP_WPE_CLIPBOARD(clipboard)->importing = false;
    wpe_clipboard_content_unref(content);
}

static void bp_wpe_display_init(BpWpeDisplay *self) { (void)self; }

bool bp_wpe_ensure_init(const char *render_node, bool force_shm) {
    if (g_wpe_init_done) return g_wpe_display != NULL;
    g_wpe_init_done = true;
    const char *disable_dmabuf = getenv("WEBKIT_DISABLE_DMABUF_RENDERER");
    bool env_shm = (disable_dmabuf != NULL && disable_dmabuf[0] != '\0' && strcmp(disable_dmabuf, "0") != 0);
    g_wpe_force_shm = force_shm || env_shm;
    if (g_wpe_force_shm) {
        g_setenv("WEBKIT_DISABLE_DMABUF_RENDERER", "1", TRUE);
    }

    BpVkDevice *vk = bp_vk_device_get(render_node);
    snprintf(g_wpe_render_node, sizeof(g_wpe_render_node), "%s",
             render_node && render_node[0] ? render_node : bp_vk_device_render_node(vk));
    snprintf(g_wpe_primary_node, sizeof(g_wpe_primary_node), "%s",
             bp_vk_device_primary_node(vk));

    g_wpe_display = g_object_new(BP_TYPE_DISPLAY, NULL);
    GError *err = NULL;
    if (!wpe_display_connect(g_wpe_display, &err)) {
        fprintf(stderr, "[wpe] wpe_display_connect failed: %s\n", err ? err->message : "(null)");
        if (err) g_error_free(err);
        g_clear_object(&g_wpe_display);
        return false;
    }
    wpe_display_set_primary(g_wpe_display);
    bp_wpe_clipboard_notify_external();
    return true;
}

void bp_wpe_shutdown(void) {
    for (uint32_t i = 0; i < g_session_count; i++) {
        free(g_sessions[i].canonical_path);
        g_clear_object(&g_sessions[i].session);
    }
    g_session_count = 0;
    if (g_wpe_display) {
        BpWpeDisplay *self = BP_WPE_DISPLAY(g_wpe_display);
        g_clear_object(&self->clipboard);
    }
    g_clear_object(&g_wpe_display);
    g_wpe_init_done = false;
}

static WebKitNetworkSession *bp_get_or_create_session(const char *storage_dir) {
    if (!storage_dir[0]) return webkit_network_session_new_ephemeral();
    if (g_mkdir_with_parents(storage_dir, 0700) != 0) return NULL;
    char *canon = realpath(storage_dir, NULL);
    if (!canon) return NULL;

    for (uint32_t i = 0; i < g_session_count; i++) {
        if (strcmp(g_sessions[i].canonical_path, canon) == 0) {
            free(canon);
            return g_object_ref(g_sessions[i].session);
        }
    }
    char *data_dir = g_build_filename(canon, "data", NULL);
    char *cache_dir = g_build_filename(canon, "cache", NULL);
    WebKitNetworkSession *sess = NULL;
    if (g_mkdir_with_parents(data_dir, 0700) == 0 && g_mkdir_with_parents(cache_dir, 0700) == 0) {
        sess = webkit_network_session_new(data_dir, cache_dir);
    }
    g_free(data_dir);
    g_free(cache_dir);
    if (sess && g_session_count < BP_MAX_SESSIONS) {
        g_sessions[g_session_count].canonical_path = canon;
        g_sessions[g_session_count].session = g_object_ref(sess);
        g_session_count++;
    } else {
        free(canon);
    }
    return sess;
}

static void on_bridge_message(WebKitUserContentManager *ucm, JSCValue *value, gpointer user_data) {
    (void)ucm;
    BpWebView *wv = (BpWebView *)user_data;
    if (!wv || !value || !jsc_value_is_object(value)) {
        if (wv) { wv->rejected_bridge_count++; bp_wv_push_ev(wv, BP_WEB_EV_BRIDGE_REJECTED, 1, "non-object"); }
        return;
    }

    JSCValue *nonce_v = jsc_value_object_get_property(value, "__bp_nonce");
    JSCValue *origin_v = jsc_value_object_get_property(value, "__bp_origin");
    JSCValue *payload_v = jsc_value_object_get_property(value, "__bp_payload");

    bool ok = true;
    const char *reason = NULL;
    char *nonce_s = NULL;
    char *origin_s = NULL;

    if (!nonce_v || !jsc_value_is_string(nonce_v)) {
        ok = false; reason = "missing-nonce";
    } else {
        nonce_s = jsc_value_to_string(nonce_v);
        if (!nonce_s || strlen(nonce_s) != 32 || !bp_const_time_eq(nonce_s, wv->host_nonce, 32)) {
            ok = false; reason = "bad-nonce";
        }
    }

    if (ok && wv->expected_origin[0]) {
        if (!origin_v || !jsc_value_is_string(origin_v)) {
            ok = false; reason = "missing-origin";
        } else {
            origin_s = jsc_value_to_string(origin_v);
            if (!origin_s || strcmp(origin_s, wv->expected_origin) != 0) {
                ok = false; reason = "bad-origin";
            }
        }
    }

    if (ok && payload_v) {
        char *payload_json = jsc_value_to_json(payload_v, 0);
        if (payload_json) {
            bp_wv_push_msg(wv, payload_json);
            g_free(payload_json);
        } else {
            ok = false; reason = "unserializable-payload";
        }
    } else if (ok) {
        ok = false; reason = "missing-payload";
    }

    if (!ok) {
        wv->rejected_bridge_count++;
        bp_wv_push_ev(wv, BP_WEB_EV_BRIDGE_REJECTED, 2, reason ? reason : "rejected");
    }

    g_free(nonce_s);
    g_free(origin_s);
    g_clear_object(&nonce_v);
    g_clear_object(&origin_v);
    g_clear_object(&payload_v);
}

static void on_load_changed(WebKitWebView *web_view, WebKitLoadEvent event, gpointer user_data) {
    BpWebView *wv = (BpWebView *)user_data;
    const char *uri = webkit_web_view_get_uri(web_view);
    switch (event) {
    case WEBKIT_LOAD_STARTED:
        wv->doc_gen++;
        bp_wv_push_ev(wv, BP_WEB_EV_LOAD_STARTED, 0, uri);
        break;
    case WEBKIT_LOAD_COMMITTED:
        wv->doc_gen++;
        if (wv->zoom_level != 1.0) {
            webkit_web_view_set_zoom_level(web_view, wv->zoom_level);
        }
        bp_wv_push_ev(wv, BP_WEB_EV_LOAD_COMMITTED, 0, uri);
        break;
    case WEBKIT_LOAD_FINISHED:
        if (wv->zoom_level != 1.0) {
            webkit_web_view_set_zoom_level(web_view, wv->zoom_level);
        }
        bp_wv_push_ev(wv, BP_WEB_EV_LOAD_FINISHED, 0, uri);
        break;
    case WEBKIT_LOAD_REDIRECTED:
        break;
    }
}

static void on_find_counted_matches(WebKitFindController *fc, guint match_count, gpointer user_data) {
    (void)fc;
    BpWebView *wv = (BpWebView *)user_data;
    int32_t count = match_count > (guint)INT32_MAX ? INT32_MAX : (int32_t)match_count;
    bp_wv_push_ev(wv, BP_WEB_EV_FIND_MATCHES, count, NULL);
}

static void on_find_failed(WebKitFindController *fc, gpointer user_data) {
    (void)fc;
    BpWebView *wv = (BpWebView *)user_data;
    bp_wv_push_ev(wv, BP_WEB_EV_FIND_MATCHES, 0, NULL);
}

static gboolean on_load_failed(WebKitWebView *web_view, WebKitLoadEvent event,
                               const char *uri, GError *err, gpointer user_data) {
    (void)web_view; (void)event; (void)uri;
    BpWebView *wv = (BpWebView *)user_data;
    if (err && err->domain == WEBKIT_POLICY_ERROR &&
        err->code == WEBKIT_POLICY_ERROR_FRAME_LOAD_INTERRUPTED_BY_POLICY_CHANGE) {
        return TRUE;
    }
    if (err && err->domain == WEBKIT_NETWORK_ERROR &&
        err->code == WEBKIT_NETWORK_ERROR_CANCELLED) {
        return TRUE;
    }
    snprintf(wv->last_error, sizeof(wv->last_error), "%s", err ? err->message : "load failed");
    bp_wv_push_ev(wv, BP_WEB_EV_LOAD_FAILED, err ? err->code : -1, wv->last_error);
    return FALSE;
}

static void on_title_changed(GObject *obj, GParamSpec *pspec, gpointer user_data) {
    (void)pspec;
    BpWebView *wv = (BpWebView *)user_data;
    const char *title = webkit_web_view_get_title(WEBKIT_WEB_VIEW(obj));
    if (title) bp_wv_push_ev(wv, BP_WEB_EV_TITLE, 0, title);
}

static void on_web_process_terminated(WebKitWebView *web_view,
                                      WebKitWebProcessTerminationReason reason,
                                      gpointer user_data) {
    (void)web_view;
    BpWebView *wv = (BpWebView *)user_data;
    wv->doc_gen++;
    bp_wv_push_ev(wv, BP_WEB_EV_CRASHED, (int32_t)reason, "terminated");
}

static bool bp_uri_text_valid(const char *text) {
    if (!text || !g_utf8_validate(text, -1, NULL)) return false;
    for (const char *p = text; *p; p = g_utf8_next_char(p)) {
        gunichar c = g_utf8_get_char(p);
        if (g_unichar_iscntrl(c) || g_unichar_isspace(c)) return false;
    }
    return true;
}

static bool bp_parse_origin(const char *uri, bool strict, char *out, size_t out_cap) {
    if (!bp_uri_text_valid(uri)) return false;
    g_autoptr(GUri) parsed = g_uri_parse(uri, G_URI_FLAGS_HAS_PASSWORD, NULL);
    if (!parsed || g_uri_get_userinfo(parsed) || g_uri_get_user(parsed) ||
        g_uri_get_password(parsed)) return false;

    const char *scheme = g_uri_get_scheme(parsed);
    bool is_http = strcmp(scheme, "http") == 0;
    bool is_https = strcmp(scheme, "https") == 0;
    if (!is_http && !is_https) return false;

    const char *host = g_uri_get_host(parsed);
    if (!host || !host[0] || !bp_uri_text_valid(host) ||
        strpbrk(host, "#%/<>?@[\\]^|")) return false;

    // Check the original spelling because GUri accepts an empty port and normalizes dot segments.
    const char *scheme_sep = uri + strlen(scheme);
    if (!g_str_has_prefix(scheme_sep, "://")) return false;
    const char *authority = scheme_sep + 3;
    const char *suffix = authority + strcspn(authority, "/?#");
    if (suffix == authority || suffix[-1] == ':') return false;
    if (strict && *suffix && strcmp(suffix, "/") != 0) return false;

    bool is_ipv6 = authority[0] == '[';
    if (!is_ipv6 && strchr(host, ':')) return false;
    int port = g_uri_get_port(parsed);
    bool omit_port = port == -1 || (is_http && port == 80) || (is_https && port == 443);
    g_autofree char *lower_host = g_ascii_strdown(host, -1);
    int n;
    if (omit_port) {
        n = snprintf(out, out_cap, is_ipv6 ? "%s://[%s]" : "%s://%s", scheme, lower_host);
    } else {
        n = snprintf(out, out_cap, is_ipv6 ? "%s://[%s]:%d" : "%s://%s:%d", scheme, lower_host, port);
    }
    return n > 0 && (size_t)n < out_cap;
}

static bool bp_uri_is_radius_forward(const char *uri) {
    if (!uri) return false;
    GUri *u = g_uri_parse(uri, G_URI_FLAGS_NONE, NULL);
    if (!u) return false;
    const char *path = g_uri_get_path(u);
    bool match = (path && strcmp(path, "/pi/forward") == 0);
    g_uri_unref(u);
    return match;
}

static bool bp_is_external_open_uri(const char *uri) {
    if (!uri || !uri[0]) return false;
    return g_ascii_strncasecmp(uri, "https://", 8) == 0 ||
           g_ascii_strncasecmp(uri, "http://", 7) == 0 ||
           g_ascii_strncasecmp(uri, "mailto:", 7) == 0;
}

static void bp_wv_clear_popup(BpWebView *wv) {
    if (!wv) return;
    if (wv->popup_cleanup) {
        g_source_remove(wv->popup_cleanup);
        wv->popup_cleanup = 0;
    }
    if (wv->pending_popup) {
        WebKitWebView *popup = wv->pending_popup;
        wv->pending_popup = NULL;
        g_signal_handlers_disconnect_by_data(popup, wv);
        webkit_web_view_stop_loading(popup);
        webkit_web_view_try_close(popup);
        g_object_unref(popup);
    }
}

// Both timeout and idle sources use the generation-checked parent handle.
// Replacing a popup or closing its parent cancels whichever source is armed.
static gboolean bp_popup_cleanup(gpointer data) {
    BpWebView *wv = bp_wpe_get_ptr((uintptr_t)data);
    if (wv) {
        wv->popup_cleanup = 0;
        bp_wv_clear_popup(wv);
    }
    return G_SOURCE_REMOVE;
}

static void on_popup_close(WebKitWebView *popup, gpointer data) {
    BpWebView *wv = data;
    if (wv->pending_popup != popup || wv->popup_finished) return;
    wv->popup_finished = true;
    if (wv->popup_cleanup) g_source_remove(wv->popup_cleanup);
    wv->popup_cleanup = g_idle_add(bp_popup_cleanup, (gpointer)(uintptr_t)wv->handle);
}

static gboolean on_popup_decide_policy(WebKitWebView *popup, WebKitPolicyDecision *decision,
                                       WebKitPolicyDecisionType type, gpointer data) {
    BpWebView *wv = data;
    if (!wv->popup_finished && type == WEBKIT_POLICY_DECISION_TYPE_NAVIGATION_ACTION) {
        WebKitNavigationAction *action = webkit_navigation_policy_decision_get_navigation_action(
            WEBKIT_NAVIGATION_POLICY_DECISION(decision));
        WebKitURIRequest *req = action ? webkit_navigation_action_get_request(action) : NULL;
        const char *uri = req ? webkit_uri_request_get_uri(req) : NULL;
        if (!uri || !*uri || !strcmp(uri, "about:blank")) return FALSE;
        if (wv->navigation_mode == BP_NAV_PI && bp_is_external_open_uri(uri)) {
            bp_wv_push_ev(wv, BP_WEB_EV_NEW_WINDOW, 0, uri);
        }
        on_popup_close(popup, wv);
    }
    webkit_policy_decision_ignore(decision);
    return TRUE;
}

static WebKitWebView *on_create_web_view(WebKitWebView *web_view,
                                         WebKitNavigationAction *action,
                                         gpointer user_data) {
    BpWebView *wv = (BpWebView *)user_data;
    if (!wv || wv->navigation_mode != BP_NAV_PI || !action) return NULL;
    if (!webkit_navigation_action_is_user_gesture(action)) return NULL;
    WebKitURIRequest *req = webkit_navigation_action_get_request(action);
    const char *uri = req ? webkit_uri_request_get_uri(req) : NULL;
    if (bp_is_external_open_uri(uri)) {
        bp_wv_push_ev(wv, BP_WEB_EV_NEW_WINDOW, 0, uri);
        return NULL;
    }
    if (!uri || !uri[0] || strcmp(uri, "about:blank") == 0) {
        // Support two-step OAuth flows (window.open("about:blank") followed by opened.location.href = authUrl).
        bp_wv_clear_popup(wv);
        WebKitWebView *popup = g_object_new(WEBKIT_TYPE_WEB_VIEW,
                                            "related-view", web_view,
                                            "settings", wv->settings,
                                            NULL);
        if (!popup) return NULL;
        // WPE 2.54 retains the page. The host owns the constructor reference
        // to the view until bp_wv_clear_popup disconnects and releases it.
        wv->pending_popup = popup;
        wv->popup_finished = false;
        g_signal_connect(popup, "decide-policy", G_CALLBACK(on_popup_decide_policy), wv);
        g_signal_connect(popup, "close", G_CALLBACK(on_popup_close), wv);
        wv->popup_cleanup = g_timeout_add_seconds(30, bp_popup_cleanup, (gpointer)(uintptr_t)wv->handle);
        return popup;
    }
    return NULL;
}

void blood_host_webview_set_navigation_mode(uint64_t h, int32_t mode) {
    BpWebView *wv = bp_wpe_get_ptr(h);
    if (!wv) return;
    wv->navigation_mode = (mode == BP_NAV_PI || mode == BP_NAV_SIGN_IN) ? mode : BP_NAV_NONE;
    if (wv->navigation_mode != BP_NAV_PI) bp_wv_clear_popup(wv);
}

static bool bp_same_origin(BpWebView *wv, const char *uri) {
    char origin[BP_ORIGIN_CAP];
    return bp_parse_origin(uri, false, origin, sizeof(origin)) &&
           (!wv->expected_origin[0] || !strcmp(origin, wv->expected_origin));
}

static bool bp_sign_in_document(const char *uri) {
    // Compare the encoded path exactly, without decoding escaped separators.
    const char *authority = strstr(uri, "://");
    if (!authority) return false;
    const char *path = strpbrk(authority + 3, "/?#");
    const char signed_in[] = "/_pi-roam/signed-in";
    return path && strcspn(path, "?#") == sizeof(signed_in) - 1 && g_str_has_prefix(path, signed_in);
}

static bool bp_download_allowed(BpWebView *wv, WebKitURIRequest *req) {
    if (!req || wv->navigation_mode != BP_NAV_PI) return false;
    const char *uri = webkit_uri_request_get_uri(req);
    if (!uri) return false;
    SoupMessageHeaders *headers = webkit_uri_request_get_http_headers(req);
    if (headers) {
        const char *referrer = soup_message_headers_get_one(headers, "Referer");
        const char *origin = soup_message_headers_get_one(headers, "Origin");
        if ((referrer && !bp_same_origin(wv, referrer)) ||
            (origin && !bp_same_origin(wv, origin))) return false;
    }
    if (g_str_has_prefix(uri, "data:")) {
        // The view URI alone says nothing about which frame clicked the link.
        const char *fragment = strchr(uri, '#');
        return wv->expected_origin[0] && fragment && !strcmp(fragment + 1, wv->download_nonce) &&
               bp_same_origin(wv, webkit_web_view_get_uri(wv->web_view));
    }
    return bp_same_origin(wv, g_str_has_prefix(uri, "blob:") ? uri + 5 : uri);
}

// WPE 2.54 can omit both frame name and Sec-Fetch-Dest for a new iframe.
// Hold the decision until an isolated world confirms a pending child frame.
// A Referer alone is identical for iframe.src and top-level location.href.
typedef struct {
    uint64_t handle, doc_gen;
    WebKitPolicyDecision *decision;
} BpFrameCheck;

static void on_frame_checked(GObject *source, GAsyncResult *result, gpointer data) {
    BpFrameCheck *check = data;
    g_autoptr(JSCValue) value = webkit_web_view_call_async_javascript_function_finish(
        WEBKIT_WEB_VIEW(source), result, NULL);
    BpWebView *wv = bp_wpe_get_ptr(check->handle);
    if (wv && wv->doc_gen == check->doc_gen && wv->navigation_mode == BP_NAV_PI &&
        value && jsc_value_is_boolean(value) && jsc_value_to_boolean(value)) {
        webkit_policy_decision_use(check->decision);
    } else {
        webkit_policy_decision_ignore(check->decision);
    }
    g_object_unref(check->decision);
    g_free(check);
}

static void bp_check_child_frame(BpWebView *wv, WebKitPolicyDecision *decision, const char *uri) {
    static const char script[] =
        "const seen = globalThis.checkedFrames ||= new WeakSet();"
        "for (const frame of document.querySelectorAll('iframe[src],frame[src]')) {"
        "  if (frame.src !== uri || seen.has(frame) || frame.hasAttribute('srcdoc')) continue;"
        "  try { if (frame.contentWindow.location.href !== 'about:blank') continue; } catch { continue; }"
        "  seen.add(frame); return true;"
        "}"
        "return false;";
    BpFrameCheck *check = g_new(BpFrameCheck, 1);
    *check = (BpFrameCheck){ wv->handle, wv->doc_gen, g_object_ref(decision) };
    GVariantDict args;
    g_variant_dict_init(&args, NULL);
    g_variant_dict_insert(&args, "uri", "s", uri);
    g_autoptr(GVariant) arguments = g_variant_ref_sink(g_variant_dict_end(&args));
    webkit_web_view_call_async_javascript_function(wv->web_view, script, -1, arguments,
        "ribo-frame-policy", NULL, wv->cancellable, on_frame_checked, check);
}

static gboolean on_decide_policy(WebKitWebView *web_view, WebKitPolicyDecision *decision,
                                 WebKitPolicyDecisionType type, gpointer user_data) {
    (void)web_view;
    BpWebView *wv = user_data;
    if (type == WEBKIT_POLICY_DECISION_TYPE_RESPONSE) {
        WebKitResponsePolicyDecision *rd = WEBKIT_RESPONSE_POLICY_DECISION(decision);
        WebKitURIResponse *response = webkit_response_policy_decision_get_response(rd);
        const char *response_uri = webkit_uri_response_get_uri(response);
        bool main_resource = webkit_response_policy_decision_is_main_frame_main_resource(rd);
        if (main_resource && bp_is_external_open_uri(response_uri) && !bp_same_origin(wv, response_uri)) {
            webkit_policy_decision_ignore(decision);
            return TRUE;
        }
        SoupMessageHeaders *headers = webkit_uri_response_get_http_headers(response);
        g_autofree char *disposition = NULL;
        if (headers) soup_message_headers_get_content_disposition(headers, &disposition, NULL);
        if (webkit_response_policy_decision_is_mime_type_supported(rd) &&
            (!disposition || g_ascii_strcasecmp(disposition, "attachment"))) return FALSE;
        WebKitURIRequest *request = webkit_response_policy_decision_get_request(rd);
        SoupMessageHeaders *request_headers = webkit_uri_request_get_http_headers(request);
        bool trusted_frame = main_resource ||
            (request_headers && bp_same_origin(wv, soup_message_headers_get_one(request_headers, "Referer")));
        if (trusted_frame && bp_download_allowed(wv, request)) {
            webkit_policy_decision_download(decision);
        } else {
            webkit_policy_decision_ignore(decision);
        }
        return TRUE;
    }
    if (type != WEBKIT_POLICY_DECISION_TYPE_NAVIGATION_ACTION &&
        type != WEBKIT_POLICY_DECISION_TYPE_NEW_WINDOW_ACTION) return FALSE;
    WebKitNavigationAction *action = webkit_navigation_policy_decision_get_navigation_action(
        WEBKIT_NAVIGATION_POLICY_DECISION(decision));
    WebKitURIRequest *req = action ? webkit_navigation_action_get_request(action) : NULL;
    const char *uri = req ? webkit_uri_request_get_uri(req) : NULL;
    bool gesture = action && webkit_navigation_action_is_user_gesture(action);
    if (type == WEBKIT_POLICY_DECISION_TYPE_NEW_WINDOW_ACTION) {
        if (wv->navigation_mode == BP_NAV_PI && gesture && bp_is_external_open_uri(uri)) {
            bp_wv_push_ev(wv, BP_WEB_EV_NEW_WINDOW, 0, uri);
        }
    } else if (uri && *uri) {
        const char *frame = webkit_navigation_action_get_frame_name(action);
        SoupMessageHeaders *headers = webkit_uri_request_get_http_headers(req);
        const char *dest = headers ? soup_message_headers_get_one(headers, "Sec-Fetch-Dest") : NULL;
        if ((dest && (!strcmp(dest, "iframe") || !strcmp(dest, "frame"))) ||
            (!dest && frame && *frame && frame[0] != '_')) return FALSE;

        if (bp_same_origin(wv, uri)) {
            bool sign_in = wv->expected_origin[0] && bp_sign_in_document(uri);
            if (wv->navigation_mode == (sign_in ? BP_NAV_SIGN_IN : BP_NAV_PI)) return FALSE;
        } else if (webkit_navigation_action_is_redirect(action) && bp_is_external_open_uri(uri) &&
                   bp_uri_is_radius_forward(uri)) {
            bp_wv_push_ev(wv, BP_WEB_EV_EXTERNAL_URI, 0, uri);
        } else if (wv->navigation_mode == BP_NAV_PI) {
            if (g_str_has_prefix(uri, "data:") && bp_download_allowed(wv, req)) {
                webkit_policy_decision_download(decision);
                return TRUE;
            }
            if (!strcmp(uri, "about:blank") ||
                (!wv->expected_origin[0] && g_str_has_prefix(uri, "data:")) ||
                (g_str_has_prefix(uri, "blob:") && bp_same_origin(wv, uri + 5))) return FALSE;
            WebKitNavigationType nav = webkit_navigation_action_get_navigation_type(action);
            if (!dest && nav == WEBKIT_NAVIGATION_TYPE_OTHER && !webkit_navigation_action_is_redirect(action) &&
                (g_str_has_prefix(uri, "http://") || g_str_has_prefix(uri, "https://"))) {
                bp_check_child_frame(wv, decision, uri);
                return TRUE;
            }
            const char *referrer = headers ? soup_message_headers_get_one(headers, "Referer") : NULL;
            if (gesture && nav == WEBKIT_NAVIGATION_TYPE_LINK_CLICKED &&
                (!referrer || bp_same_origin(wv, referrer)) && bp_is_external_open_uri(uri)) {
                bp_wv_push_ev(wv, BP_WEB_EV_EXTERNAL_URI, 0, uri);
            }
        }
    }
    webkit_policy_decision_ignore(decision);
    return TRUE;
}

static gboolean on_script_dialog(WebKitWebView *web_view, WebKitScriptDialog *dialog, gpointer user_data) {
    (void)web_view;
    BpWebView *wv = (BpWebView *)user_data;
    if (wv->pending_dialog) {
        webkit_script_dialog_close(wv->pending_dialog);
        webkit_script_dialog_unref(wv->pending_dialog);
        wv->pending_dialog = NULL;
    }
    wv->pending_dialog = webkit_script_dialog_ref(dialog);
    WebKitScriptDialogType dtype = webkit_script_dialog_get_dialog_type(dialog);
    const char *msg = webkit_script_dialog_get_message(dialog);
    if (dtype == WEBKIT_SCRIPT_DIALOG_PROMPT) {
        const char *def = webkit_script_dialog_prompt_get_default_text(dialog);
        char *packed = g_strdup_printf("%s\x1f%s", msg ? msg : "", def ? def : "");
        bp_wv_push_ev(wv, BP_WEB_EV_SCRIPT_DIALOG, (int32_t)dtype, packed);
        g_free(packed);
    } else {
        bp_wv_push_ev(wv, BP_WEB_EV_SCRIPT_DIALOG, (int32_t)dtype, msg);
    }
    return TRUE;
}

static gboolean on_run_file_chooser(WebKitWebView *web_view, WebKitFileChooserRequest *req, gpointer user_data) {
    (void)web_view;
    BpWebView *wv = (BpWebView *)user_data;
    if (wv->pending_chooser) {
        webkit_file_chooser_request_cancel(wv->pending_chooser);
        g_clear_object(&wv->pending_chooser);
    }
    wv->pending_chooser = g_object_ref(req);
    bp_wv_push_ev(wv, BP_WEB_EV_FILE_CHOOSER, webkit_file_chooser_request_get_select_multiple(req) ? 1 : 0, NULL);
    return TRUE;
}

static char *bp_unique_download_path(const char *suggested) {
    const char *xdg_dl = g_get_user_special_dir(G_USER_DIRECTORY_DOWNLOAD);
    char *owned_dir = NULL;
    const char *dir = xdg_dl;
    if (!dir || !dir[0]) {
        const char *home = g_get_home_dir();
        if (home && home[0]) {
            owned_dir = g_build_filename(home, "Downloads", NULL);
            dir = owned_dir;
        } else {
            dir = "/tmp";
        }
    }
    g_mkdir_with_parents(dir, 0755);

    const char *base = suggested ? suggested : "download";
    const char *slash = strrchr(base, '/');
    if (slash) base = slash + 1;
    const char *bslash = strrchr(base, '\\');
    if (bslash) base = bslash + 1;
    while (*base == '.') base++;
    if (!base[0]) base = "download";

    char *cand = g_build_filename(dir, base, NULL);
    if (!g_file_test(cand, G_FILE_TEST_EXISTS)) {
        g_free(owned_dir);
        return cand;
    }
    g_free(cand);

    const char *ext = "";
    size_t stem_len = strlen(base);
    static const char *const k_multi_ext[] = { ".tar.gz", ".tar.bz2", ".tar.xz", ".tar.zst", ".tar.lz4" };
    bool matched_multi = false;
    for (size_t i = 0; i < sizeof(k_multi_ext) / sizeof(k_multi_ext[0]); i++) {
        size_t elen = strlen(k_multi_ext[i]);
        if (stem_len > elen && g_ascii_strcasecmp(base + stem_len - elen, k_multi_ext[i]) == 0) {
            stem_len -= elen;
            ext = base + stem_len;
            matched_multi = true;
            break;
        }
    }
    if (!matched_multi) {
        const char *dot = strrchr(base, '.');
        if (dot && dot > base) {
            stem_len = (size_t)(dot - base);
            ext = dot;
        }
    }
    for (uint32_t n = 2; n < 10000u; n++) {
        char *fname = g_strdup_printf("%.*s %u%s", (int)stem_len, base, n, ext);
        cand = g_build_filename(dir, fname, NULL);
        g_free(fname);
        if (!g_file_test(cand, G_FILE_TEST_EXISTS)) {
            g_free(owned_dir);
            return cand;
        }
        g_free(cand);
    }
    cand = g_build_filename(dir, base, NULL);
    g_free(owned_dir);
    return cand;
}

static void bp_remove_active_dl(BpWebView *wv, uint64_t id) {
    if (!wv) return;
    for (uint32_t i = 0; i < BP_MAX_ACTIVE_DOWNLOADS; i++) {
        if (wv->active_dls[i].id == id) {
            if (wv->active_dls[i].dl && wv->active_dls[i].ctx) {
                g_signal_handlers_disconnect_by_data(wv->active_dls[i].dl, wv->active_dls[i].ctx);
            }
            g_clear_object(&wv->active_dls[i].dl);
            free(wv->active_dls[i].ctx);
            wv->active_dls[i].ctx = NULL;
            wv->active_dls[i].id = 0;
            return;
        }
    }
}

static gboolean on_dl_decide_destination(WebKitDownload *dl, const gchar *suggested_filename, gpointer user_data) {
    BpDlCtx *ctx = (BpDlCtx *)user_data;
    if (!ctx) return FALSE;
    const char *name = (suggested_filename && suggested_filename[0]) ? suggested_filename : "download";
    char *dest = bp_unique_download_path(name);
    webkit_download_set_destination(dl, dest);
    BpWebView *wv = bp_wpe_get_ptr(ctx->wv_handle);
    if (wv) {
        char *info = g_strdup_printf("%s\t%s", name, dest);
        bp_wv_push_ev(wv, BP_WEB_EV_DOWNLOAD_START, (int32_t)(ctx->id & 0x7FFFFFFFu), info);
        ctx->announced = true;
        g_free(info);
    }
    g_free(dest);
    return TRUE;
}

static void on_dl_received_data(WebKitDownload *dl, guint64 data_length, gpointer user_data) {
    (void)data_length;
    BpDlCtx *ctx = (BpDlCtx *)user_data;
    if (!ctx) return;
    BpWebView *wv = bp_wpe_get_ptr(ctx->wv_handle);
    if (!wv) return;
    double prog = webkit_download_get_estimated_progress(dl);
    uint32_t pct = (prog <= 0.0) ? 0u : (prog >= 1.0 ? 100u : (uint32_t)(prog * 100.0 + 0.5));
    if (pct != ctx->last_pct) {
        ctx->last_pct = pct;
        guint64 recvd = webkit_download_get_received_data_length(dl);
        WebKitURIResponse *resp = webkit_download_get_response(dl);
        guint64 total = resp ? webkit_uri_response_get_content_length(resp) : 0;
        char pbuf[96];
        snprintf(pbuf, sizeof(pbuf), "%u\t%llu\t%llu",
                 pct, (unsigned long long)recvd, (unsigned long long)total);
        bp_wv_push_ev(wv, BP_WEB_EV_DOWNLOAD_PROGRESS, (int32_t)(ctx->id & 0x7FFFFFFFu), pbuf);
    }
}

static void on_dl_finished(WebKitDownload *dl, gpointer user_data) {
    BpDlCtx *ctx = (BpDlCtx *)user_data;
    if (!ctx) return;
    BpWebView *wv = bp_wpe_get_ptr(ctx->wv_handle);
    uint64_t id = ctx->id;
    if (!wv) return;
    const char *dest = webkit_download_get_destination(dl);
    bp_wv_push_ev(wv, BP_WEB_EV_DOWNLOAD_DONE, (int32_t)(id & 0x7FFFFFFFu), dest);
    bp_remove_active_dl(wv, id);
}

static void on_dl_failed(WebKitDownload *dl, GError *err, gpointer user_data) {
    (void)dl;
    BpDlCtx *ctx = (BpDlCtx *)user_data;
    if (!ctx) return;
    BpWebView *wv = bp_wpe_get_ptr(ctx->wv_handle);
    uint64_t id = ctx->id;
    if (!wv) return;
    if (!ctx->announced) {
        bp_wv_push_ev(wv, BP_WEB_EV_DOWNLOAD_START, (int32_t)(id & 0x7FFFFFFFu), "download\t");
    }
    bp_wv_push_ev(wv, BP_WEB_EV_DOWNLOAD_FAIL, (int32_t)(id & 0x7FFFFFFFu), err ? err->message : "download failed");
    bp_remove_active_dl(wv, id);
}

static void on_download_started(WebKitNetworkSession *session, WebKitDownload *dl, gpointer user_data) {
    (void)session;
    BpWebView *wv = (BpWebView *)user_data;
    // A persistent network session can be shared by several windows.
    if (!wv || webkit_download_get_web_view(dl) != wv->web_view) return;
    // An explicit download attribute can bypass response policy.
    if (!bp_download_allowed(wv, webkit_download_get_request(dl))) {
        webkit_download_cancel(dl);
        return;
    }

    for (uint32_t i = 0; i < BP_MAX_ACTIVE_DOWNLOADS; i++) {
        if (wv->active_dls[i].id != 0) continue;
        BpDlCtx *ctx = calloc(1, sizeof(*ctx));
        if (!ctx) break;
        ctx->wv_handle = wv->handle;
        ctx->id = ++wv->next_dl_id;
        ctx->last_pct = UINT32_MAX;
        wv->active_dls[i] = (BpActiveDownload){ctx->id, g_object_ref(dl), ctx};
        // WebKit supplies the authoritative filename after it has the response.
        g_signal_connect(dl, "decide-destination", G_CALLBACK(on_dl_decide_destination), ctx);
        g_signal_connect(dl, "received-data", G_CALLBACK(on_dl_received_data), ctx);
        g_signal_connect(dl, "finished", G_CALLBACK(on_dl_finished), ctx);
        g_signal_connect(dl, "failed", G_CALLBACK(on_dl_failed), ctx);
        return;
    }
    webkit_download_cancel(dl);
}

static void on_eval_js_done(GObject *source, GAsyncResult *res, gpointer user_data) {
    (void)user_data;
    GError *err = NULL;
    JSCValue *val = webkit_web_view_evaluate_javascript_finish(WEBKIT_WEB_VIEW(source), res, &err);
    if (err) g_error_free(err);
    g_clear_object(&val);
}

typedef struct {
    uint64_t wv_handle;
    uint64_t doc_gen;
    uint64_t req_id;
} BpAsyncJsCtx;

static void on_call_async_js_done(GObject *source, GAsyncResult *res, gpointer user_data) {
    BpAsyncJsCtx *ctx = (BpAsyncJsCtx *)user_data;
    GError *err = NULL;
    JSCValue *val = webkit_web_view_call_async_javascript_function_finish(WEBKIT_WEB_VIEW(source), res, &err);
    BpWebView *wv = ctx ? bp_wpe_get_ptr(ctx->wv_handle) : NULL;
    if (wv && wv->doc_gen == ctx->doc_gen) {
        if (err) {
            if (!g_error_matches(err, G_IO_ERROR, G_IO_ERROR_CANCELLED)) {
                bp_wv_push_ev(wv, BP_WEB_EV_ASYNC_JS_DONE, -(int32_t)(ctx->req_id & 0x7FFFFFFF), err->message);
            }
        } else if (val) {
            char *json = jsc_value_to_json(val, 0);
            bp_wv_push_ev(wv, BP_WEB_EV_ASYNC_JS_DONE, (int32_t)(ctx->req_id & 0x7FFFFFFF), json ? json : "null");
            g_free(json);
        } else {
            bp_wv_push_ev(wv, BP_WEB_EV_ASYNC_JS_DONE, (int32_t)(ctx->req_id & 0x7FFFFFFF), "null");
        }
    }
    if (err) g_error_free(err);
    g_clear_object(&val);
    free(ctx);
}

bool bp_wpe_attach_target(BpWebView *wv, BpVkTarget *tgt, uint32_t ext_slot) {
    if (!wv) return false;
    wv->target = tgt;
    wv->ext_slot = ext_slot;
    return true;
}

// Window activation is independent of keyboard focus, which overlays can withhold.
void blood_host_webview_set_toplevel_active(uint64_t h, uint32_t active) {
    BpWebView *wv = bp_wpe_get_ptr(h);
    if (!wv || !wv->wpe_toplevel) return;
    WPEToplevelState state = wpe_toplevel_get_state(wv->wpe_toplevel);
    if (active) state |= WPE_TOPLEVEL_STATE_ACTIVE;
    else state &= ~WPE_TOPLEVEL_STATE_ACTIVE;
    wpe_toplevel_state_changed(wv->wpe_toplevel, state);
}

void bp_wpe_detach_target(BpWebView *wv, BpVkTarget *tgt) {
    if (!wv) return;
    if (!tgt || wv->target == tgt) {
        blood_host_webview_set_toplevel_active(wv->handle, false);
        wv->target = NULL;
        wv->ext_slot = 0;
    }
}

bool bp_wpe_composite_latest(BpWebView *wv, BpVkTarget *tgt, uint32_t ext_slot, uint32_t *out_flags) {
    if (!wv || !tgt || ext_slot < 1 || ext_slot > BP_MAX_EXTERNAL) return false;
    if (!wv->pending_buf) return false;

    WPEBuffer *buf = wv->pending_buf;
    int fence_fd = wv->pending_fence_fd;
    wv->pending_buf = NULL;
    wv->pending_fence_fd = -1;

    uint32_t w = (uint32_t)wpe_buffer_get_width(buf);
    uint32_t h = (uint32_t)wpe_buffer_get_height(buf);
    bool ok = false;

    if (WPE_IS_BUFFER_DMA_BUF(buf)) {
        WPEBufferDMABuf *dmabuf = WPE_BUFFER_DMA_BUF(buf);
        uint32_t fourcc = wpe_buffer_dma_buf_get_format(dmabuf);
        uint64_t mod = wpe_buffer_dma_buf_get_modifier(dmabuf);
        uint32_t n_planes = wpe_buffer_dma_buf_get_n_planes(dmabuf);
        int fds[4] = { -1, -1, -1, -1 };
        uint32_t offsets[4] = {0}, strides[4] = {0};
        for (uint32_t i = 0; i < n_planes && i < 4; i++) {
            fds[i] = wpe_buffer_dma_buf_get_fd(dmabuf, i);
            offsets[i] = wpe_buffer_dma_buf_get_offset(dmabuf, i);
            strides[i] = wpe_buffer_dma_buf_get_stride(dmabuf, i);
        }
        ok = bp_vk_target_import_dmabuf(tgt, ext_slot, w, h, fourcc, mod, n_planes, fds, offsets, strides,
                                        fence_fd, buf, bp_release_wpe_buffer_cb, wv->wpe_view, out_flags);
        if (!ok) {
            if (fence_fd >= 0) close(fence_fd);
            wpe_view_buffer_released(wv->wpe_view, buf);
            g_object_unref(buf);
        }
    } else if (WPE_IS_BUFFER_SHM(buf)) {
        if (fence_fd >= 0) close(fence_fd);
        WPEBufferSHM *shm = WPE_BUFFER_SHM(buf);
        GBytes *bytes = wpe_buffer_shm_get_data(shm);
        gsize len = 0;
        const uint8_t *px = bytes ? (const uint8_t *)g_bytes_get_data(bytes, &len) : NULL;
        uint32_t stride = wpe_buffer_shm_get_stride(shm);
        WPEPixelFormat pfmt = wpe_buffer_shm_get_format(shm);
        bool is_bgra = (pfmt == WPE_PIXEL_FORMAT_ARGB8888);
        if (px && len >= (gsize)stride * h) {
            ok = bp_vk_target_upload_external_shm(tgt, ext_slot, w, h, stride, is_bgra, false,
                                                  px, buf, bp_release_wpe_buffer_cb, wv->wpe_view, out_flags);
        }
        if (!ok) {
            wpe_view_buffer_released(wv->wpe_view, buf);
            g_object_unref(buf);
        }
    } else {
        if (fence_fd >= 0) close(fence_fd);
        wpe_view_buffer_released(wv->wpe_view, buf);
        g_object_unref(buf);
    }
    return ok;
}

static uint64_t bp_wv_pack(uint32_t idx, uint32_t gen) { return ((uint64_t)gen << 32) | (uint64_t)(idx + 1u); }

BpWebView *bp_wpe_get_ptr(uint64_t h) {
    uint32_t idx = (uint32_t)(h & 0xFFFFFFFFu) - 1u;
    uint32_t gen = (uint32_t)(h >> 32);
    if (h == 0 || idx >= BP_MAX_WEBVIEWS || g_webviews[idx].gen != gen) return NULL;
    return g_webviews[idx].wv;
}

static bool bp_prepare_origin(const uint8_t *origin, uint64_t len, char out[BP_ORIGIN_CAP]) {
    if (len == 0) {
        out[0] = '\0';
        return true;
    }
    if (!origin || len >= BP_ORIGIN_CAP || memchr(origin, '\0', len)) return false;
    char input[BP_ORIGIN_CAP];
    memcpy(input, origin, len);
    input[len] = '\0';
    return bp_parse_origin(input, true, out, BP_ORIGIN_CAP);
}

uint64_t blood_host_webview_open(const uint8_t *storage_dir, uint64_t storage_len,
                                 uint32_t w_pt, uint32_t h_pt, double scale,
                                 const uint8_t *expected_origin, uint64_t origin_len,
                                 uint32_t force_shm) {
    char stor_c[512] = {0};
    char pin[BP_ORIGIN_CAP];
    if (!bp_prepare_origin(expected_origin, origin_len, pin) || storage_len >= sizeof(stor_c) ||
        (storage_len && (!storage_dir || memchr(storage_dir, '\0', storage_len)))) return 0;
    if (storage_len) memcpy(stor_c, storage_dir, storage_len);
    if (!bp_wpe_ensure_init(NULL, force_shm != 0)) return 0;

    BpWebView *wv = calloc(1, sizeof(*wv));
    if (!wv) return 0;
    wv->session = bp_get_or_create_session(stor_c);
    if (!wv->session) { free(wv); return 0; }
    wv->pending_fence_fd = -1;
    wv->width_pt = w_pt ? w_pt : 640;
    wv->height_pt = h_pt ? h_pt : 480;
    wv->scale = scale >= 0.25 ? scale : 1.0;
    wv->zoom_level = 1.0;
    wv->doc_gen = 1;
    wv->navigation_mode = BP_NAV_PI;
    wv->cancellable = g_cancellable_new();
    bp_gen_nonce_hex(wv->host_nonce);
    bp_gen_nonce_hex(wv->download_nonce);

    g_strlcpy(wv->expected_origin, pin, sizeof(wv->expected_origin));

    g_signal_connect(wv->session, "download-started", G_CALLBACK(on_download_started), wv);

    wv->ucm = webkit_user_content_manager_new();
    g_signal_connect(wv->ucm, "script-message-received::__bloodpie_bridge", G_CALLBACK(on_bridge_message), wv);
    webkit_user_content_manager_register_script_message_handler(wv->ucm, "__bloodpie_bridge", NULL);

    g_autofree char *script_src = g_strdup_printf(
             "(() => {"
             "  if (window !== window.top) return;"
             "  const _wk = window.webkit;"
             "  const _mh = _wk && _wk.messageHandlers;"
             "  const _h = _mh && _mh.__bloodpie_bridge;"
             "  if (!_h) return;"
             "  const _bpSend = _h.postMessage.bind(_h);"
             "  const _bpNonce = '%s';"
             "  const piHost = Object.freeze({"
             "    postMessage(msg) {"
             "      if (window !== window.top) return;"
             "      if (msg?.kind === 'route' && msg.version === 1 && typeof msg.title === 'string') {"
             "        let end = 0, count = 0;"
             "        for (const point of msg.title) {"
             "          if (count++ === " G_STRINGIFY(BP_BRIDGE_TITLE_MAX_CODE_POINTS) ") break;"
             "          end += point.length;"
             "        }"
             "        if (end < msg.title.length) msg = { ...msg, title: msg.title.slice(0, end) };"
             "      }"
             "      _bpSend({ __bp_nonce: _bpNonce, __bp_origin: location.origin, __bp_payload: msg });"
             "    }"
             "  });"
             "  try {"
             "    Object.defineProperty(_mh, 'piHost', {"
             "      value: piHost, writable: false, configurable: false, enumerable: true"
             "    });"
             "  } catch (_) {"
             "    _mh.piHost = piHost;"
             "  }"
             "  const _pin = Symbol('bp_pin');"
             "  Object.defineProperty(window, _pin, { value: [_wk, _mh, piHost], enumerable: false, configurable: false, writable: false });"
             "})();",
             wv->host_nonce);
    WebKitUserScript *us = webkit_user_script_new(
        script_src,
        WEBKIT_USER_CONTENT_INJECT_TOP_FRAME,
        WEBKIT_USER_SCRIPT_INJECT_AT_DOCUMENT_START,
        NULL, NULL);
    webkit_user_content_manager_add_script(wv->ucm, us);
    webkit_user_script_unref(us);

    // WPE omits the source frame for data: downloads. Mark clicks from the
    // Pi with a private fragment, leaving decoding to WebKit. Fetching the
    // data: URL to create a blob instead violates the Pi's connect-src.
    g_autofree char *data_download = g_strdup_printf(
        "(() => {"
        "  try { if (top.location.origin !== location.origin) return; } catch { return; }"
        "  const click = HTMLAnchorElement.prototype.click;"
        "  const isData = a => a instanceof HTMLAnchorElement && a.hasAttribute('download') && a.protocol === 'data:';"
        "  function save(src, name) {"
        "    const url = new URL(src); url.hash = '%s';"
        "    const a = document.createElement('a'); a.href = url; a.download = name;"
        "    click.call(a);"
        "  }"
        "  HTMLAnchorElement.prototype.click = function() {"
        "    if (this.isConnected || !isData(this)) return click.call(this);"
        "    save(this.href, this.download);"
        "  };"
        "  addEventListener('click', e => {"
        "    const a = e.composedPath().find(isData);"
        "    if (a && !e.defaultPrevented) { e.preventDefault(); save(a.href, a.download); }"
        "  });"
        "})();", wv->download_nonce);
    us = webkit_user_script_new(data_download, WEBKIT_USER_CONTENT_INJECT_ALL_FRAMES,
                                WEBKIT_USER_SCRIPT_INJECT_AT_DOCUMENT_START, NULL, NULL);
    webkit_user_content_manager_add_script(wv->ucm, us);
    webkit_user_script_unref(us);

    wv->settings = webkit_settings_new();
    webkit_settings_set_user_agent_with_application_details(wv->settings, "RiboWPE", "1");
    webkit_settings_set_enable_developer_extras(wv->settings, TRUE);
    webkit_settings_set_enable_write_console_messages_to_stdout(wv->settings, TRUE);

    wv->web_view = g_object_new(WEBKIT_TYPE_WEB_VIEW,
                                "display", g_wpe_display,
                                "network-session", wv->session,
                                "user-content-manager", wv->ucm,
                                "settings", wv->settings,
                                NULL);
    wv->im_ctx = g_object_new(BP_TYPE_IM_CONTEXT, NULL);
    webkit_web_view_set_input_method_context(wv->web_view, wv->im_ctx);
    wv->wpe_view = webkit_web_view_get_wpe_view(wv->web_view);
    if (wv->wpe_view) {
        BP_WPE_VIEW(wv->wpe_view)->owner = wv;
        wv->wpe_toplevel = wpe_view_get_toplevel(wv->wpe_view);
        if (wv->wpe_toplevel) {
            wpe_toplevel_resize(wv->wpe_toplevel, (int)wv->width_pt, (int)wv->height_pt);
            wpe_toplevel_scale_changed(wv->wpe_toplevel, wv->scale);
        }
        wpe_view_resized(wv->wpe_view, (int)wv->width_pt, (int)wv->height_pt);
        wpe_view_map(wv->wpe_view);
        wpe_view_set_visible(wv->wpe_view, TRUE);
        wv->visible = true;
    }

    g_signal_connect(wv->web_view, "load-changed", G_CALLBACK(on_load_changed), wv);
    g_signal_connect(wv->web_view, "load-failed", G_CALLBACK(on_load_failed), wv);
    g_signal_connect(wv->web_view, "notify::title", G_CALLBACK(on_title_changed), wv);
    g_signal_connect(wv->web_view, "web-process-terminated", G_CALLBACK(on_web_process_terminated), wv);
    g_signal_connect(wv->web_view, "decide-policy", G_CALLBACK(on_decide_policy), wv);
    g_signal_connect(wv->web_view, "create", G_CALLBACK(on_create_web_view), wv);
    g_signal_connect(wv->web_view, "script-dialog", G_CALLBACK(on_script_dialog), wv);
    g_signal_connect(wv->web_view, "run-file-chooser", G_CALLBACK(on_run_file_chooser), wv);

    wv->find_ctrl = webkit_web_view_get_find_controller(wv->web_view);
    if (wv->find_ctrl) {
        g_signal_connect(wv->find_ctrl, "counted-matches", G_CALLBACK(on_find_counted_matches), wv);
        g_signal_connect(wv->find_ctrl, "failed-to-find-text", G_CALLBACK(on_find_failed), wv);
    }

    for (uint32_t i = 0; i < BP_MAX_WEBVIEWS; i++) {
        if (!g_webviews[i].wv) {
            g_webviews[i].wv = wv;
            g_webviews[i].gen = g_wv_gen++;
            if (g_wv_gen == 0) g_wv_gen = 1;
            wv->handle = bp_wv_pack(i, g_webviews[i].gen);
            BP_IM_CONTEXT(wv->im_ctx)->handle = wv->handle;
            return wv->handle;
        }
    }
    if (wv->wpe_view) BP_WPE_VIEW(wv->wpe_view)->owner = NULL;
    if (wv->find_ctrl) {
        g_signal_handlers_disconnect_by_data(wv->find_ctrl, wv);
        wv->find_ctrl = NULL;
    }
    if (wv->web_view) {
        g_signal_handlers_disconnect_by_data(wv->web_view, wv);
        webkit_web_view_set_input_method_context(wv->web_view, NULL);
    }
    if (wv->ucm) g_signal_handlers_disconnect_by_data(wv->ucm, wv);
    if (wv->session) g_signal_handlers_disconnect_by_data(wv->session, wv);
    g_clear_object(&wv->cancellable);
    g_clear_object(&wv->im_ctx);
    g_clear_object(&wv->web_view);
    g_clear_object(&wv->settings);
    g_clear_object(&wv->ucm);
    g_clear_object(&wv->session);
    free(wv);
    return 0;
}

void blood_host_webview_close(uint64_t h) {
    uint32_t idx = (uint32_t)(h & 0xFFFFFFFFu) - 1u;
    uint32_t gen = (uint32_t)(h >> 32);
    if (h == 0 || idx >= BP_MAX_WEBVIEWS || g_webviews[idx].gen != gen) return;
    BpWebView *wv = g_webviews[idx].wv;
    g_webviews[idx].wv = NULL;
    g_webviews[idx].gen = 0;

    wv->doc_gen++;
    if (wv->cancellable) {
        g_cancellable_cancel(wv->cancellable);
        g_clear_object(&wv->cancellable);
    }
    if (wv->target) {
        uint32_t slot = wv->ext_slot;
        BpVkTarget *tgt = wv->target;
        wv->target = NULL;
        bp_vk_target_attach_webview(tgt, NULL, 0, 0.0f, 0.0f, 0.0f, 0.0f);
        if (slot >= 1 && slot <= BP_MAX_EXTERNAL) {
            bp_vk_target_release_external_sync(tgt, slot);
        }
    }
    if (wv->pending_fence_fd >= 0) { close(wv->pending_fence_fd); wv->pending_fence_fd = -1; }
    if (wv->pending_buf) {
        if (wv->wpe_view) wpe_view_buffer_released(wv->wpe_view, wv->pending_buf);
        g_clear_object(&wv->pending_buf);
    }
    if (wv->pending_dialog) {
        webkit_script_dialog_close(wv->pending_dialog);
        webkit_script_dialog_unref(wv->pending_dialog);
        wv->pending_dialog = NULL;
    }
    if (wv->pending_chooser) {
        webkit_file_chooser_request_cancel(wv->pending_chooser);
        g_clear_object(&wv->pending_chooser);
    }
    bp_wv_clear_popup(wv);
    for (uint32_t i = 0; i < BP_MAX_ACTIVE_DOWNLOADS; i++) {
        if (wv->active_dls[i].dl && wv->active_dls[i].ctx) {
            g_signal_handlers_disconnect_by_data(wv->active_dls[i].dl, wv->active_dls[i].ctx);
        }
        g_clear_object(&wv->active_dls[i].dl);
        free(wv->active_dls[i].ctx);
        wv->active_dls[i].ctx = NULL;
        wv->active_dls[i].id = 0;
    }
    if (wv->wpe_view) BP_WPE_VIEW(wv->wpe_view)->owner = NULL;
    if (wv->find_ctrl) {
        g_signal_handlers_disconnect_by_data(wv->find_ctrl, wv);
        wv->find_ctrl = NULL;
    }
    if (wv->web_view) {
        g_signal_handlers_disconnect_by_data(wv->web_view, wv);
        webkit_web_view_set_input_method_context(wv->web_view, NULL);
    }
    if (wv->ucm) g_signal_handlers_disconnect_by_data(wv->ucm, wv);
    if (wv->session) g_signal_handlers_disconnect_by_data(wv->session, wv);
    g_clear_object(&wv->im_ctx);
    g_clear_object(&wv->web_view);
    g_clear_object(&wv->settings);
    g_clear_object(&wv->ucm);
    g_clear_object(&wv->session);
    for (uint32_t i = 0; i < BP_MAX_MSG_QUEUE; i++) free(wv->msgs[i].json);
    for (uint32_t i = 0; i < BP_MAX_WEB_EVENTS; i++) free(wv->events[i].text);
    free(wv);
}

void blood_host_webview_load_uri(uint64_t h, const uint8_t *uri, uint64_t len) {
    BpWebView *wv = bp_wpe_get_ptr(h);
    if (!wv || !uri || len == 0 || len >= 4096) return;
    char buf[4096];
    memcpy(buf, uri, len);
    buf[len] = '\0';
    wv->doc_gen++;
    webkit_web_view_load_uri(wv->web_view, buf);
}

void blood_host_webview_reload(uint64_t h) { BpWebView *wv = bp_wpe_get_ptr(h); if (wv) webkit_web_view_reload(wv->web_view); }
void blood_host_webview_stop(uint64_t h) { BpWebView *wv = bp_wpe_get_ptr(h); if (wv) webkit_web_view_stop_loading(wv->web_view); }
void blood_host_webview_go_back(uint64_t h) { BpWebView *wv = bp_wpe_get_ptr(h); if (wv) webkit_web_view_go_back(wv->web_view); }
void blood_host_webview_go_forward(uint64_t h) { BpWebView *wv = bp_wpe_get_ptr(h); if (wv) webkit_web_view_go_forward(wv->web_view); }

void blood_host_webview_resize(uint64_t h, uint32_t w_pt, uint32_t h_pt) {
    BpWebView *wv = bp_wpe_get_ptr(h);
    if (!wv || !w_pt || !h_pt) return;
    wv->width_pt = w_pt;
    wv->height_pt = h_pt;
    if (wv->wpe_toplevel) wpe_toplevel_resize(wv->wpe_toplevel, (int)w_pt, (int)h_pt);
    if (wv->wpe_view) wpe_view_resized(wv->wpe_view, (int)w_pt, (int)h_pt);
}

void blood_host_webview_set_scale(uint64_t h, double scale) {
    BpWebView *wv = bp_wpe_get_ptr(h);
    if (!wv || scale < 0.25) return;
    wv->scale = scale;
    if (wv->wpe_toplevel) wpe_toplevel_scale_changed(wv->wpe_toplevel, scale);
}

void blood_host_webview_set_visible(uint64_t h, uint32_t visible) {
    BpWebView *wv = bp_wpe_get_ptr(h);
    if (!wv || !wv->wpe_view) return;
    wv->visible = visible != 0;
    wpe_view_set_visible(wv->wpe_view, wv->visible ? TRUE : FALSE);
}

int32_t blood_host_webview_try_set_expected_origin(uint64_t h, const uint8_t *origin, uint64_t len) {
    BpWebView *wv = bp_wpe_get_ptr(h);
    char pin[BP_ORIGIN_CAP];
    if (!wv || !bp_prepare_origin(origin, len, pin)) return 0;
    if (strcmp(wv->expected_origin, pin)) bp_wv_clear_popup(wv);
    g_strlcpy(wv->expected_origin, pin, sizeof(wv->expected_origin));
    return 1;
}

void blood_host_webview_set_expected_origin(uint64_t h, const uint8_t *origin, uint64_t len) {
    (void)blood_host_webview_try_set_expected_origin(h, origin, len);
}

void blood_host_webview_set_dark_mode(uint64_t wv_h, uint32_t dark) {
    (void)wv_h;
    if (!g_wpe_display && !bp_wpe_ensure_init(NULL, g_wpe_force_shm)) return;
    WPESettings *s = wpe_display_get_settings(g_wpe_display);
    if (s) {
        wpe_settings_set_boolean(s, WPE_SETTING_DARK_MODE, dark != 0 ? TRUE : FALSE,
                                 WPE_SETTINGS_SOURCE_APPLICATION, NULL);
    }
}

void blood_host_webview_eval_js(uint64_t h, const uint8_t *js, uint64_t len) {
    BpWebView *wv = bp_wpe_get_ptr(h);
    if (!wv || !js || len == 0) return;
    char *src = strndup((const char *)js, len);
    if (!src) return;
    webkit_web_view_evaluate_javascript(wv->web_view, src, (gssize)len, NULL, NULL, wv->cancellable, on_eval_js_done, NULL);
    free(src);
}

void blood_host_webview_call_async_js(uint64_t h, uint64_t req_id,
                                      const uint8_t *body, uint64_t body_len,
                                      const uint8_t *arg_name, uint64_t arg_name_len,
                                      const uint8_t *arg_val, uint64_t arg_val_len) {
    BpWebView *wv = bp_wpe_get_ptr(h);
    if (!wv || !body || body_len == 0) return;
    char *src = strndup((const char *)body, body_len);
    if (!src) return;

    GVariant *args = NULL;
    if (arg_name && arg_name_len > 0 && arg_val) {
        char *k = strndup((const char *)arg_name, arg_name_len);
        char *v = strndup((const char *)arg_val, arg_val_len);
        GVariantBuilder b;
        g_variant_builder_init(&b, G_VARIANT_TYPE("a{sv}"));
        g_variant_builder_add(&b, "{sv}", k, g_variant_new_string(v));
        args = g_variant_builder_end(&b);
        free(k);
        free(v);
    }

    BpAsyncJsCtx *ctx = calloc(1, sizeof(*ctx));
    ctx->wv_handle = wv->handle;
    ctx->doc_gen = wv->doc_gen;
    ctx->req_id = req_id;
    webkit_web_view_call_async_javascript_function(
        wv->web_view, src, (gssize)body_len, args, NULL, NULL, wv->cancellable, on_call_async_js_done, ctx);
    free(src);
}

static bool bp_is_js_ident(const char *s) {
    if (!s || !s[0]) return false;
    unsigned char c0 = (unsigned char)s[0];
    if (!((c0 >= 'a' && c0 <= 'z') || (c0 >= 'A' && c0 <= 'Z') || c0 == '_' || c0 == '$')) return false;
    for (const unsigned char *p = (const unsigned char *)s + 1; *p; p++) {
        if (!((*p >= 'a' && *p <= 'z') || (*p >= 'A' && *p <= 'Z') ||
              (*p >= '0' && *p <= '9') || *p == '_' || *p == '$')) {
            return false;
        }
    }
    return true;
}

static bool bp_add_js_arg(GVariantBuilder *args, GString *body, const char *key, JSCValue *value) {
    if (!bp_is_js_ident(key)) return false;
    if (jsc_value_is_boolean(value)) {
        g_variant_builder_add(args, "{sv}", key, g_variant_new_boolean(jsc_value_to_boolean(value)));
    } else if (jsc_value_is_number(value)) {
        g_variant_builder_add(args, "{sv}", key, g_variant_new_double(jsc_value_to_double(value)));
    } else if (jsc_value_is_string(value) || jsc_value_is_null(value)) {
        if (jsc_value_is_string(value)) {
            g_autoptr(GBytes) bytes = jsc_value_to_string_as_bytes(value);
            gsize len = g_bytes_get_size(bytes);
            const char *text = g_bytes_get_data(bytes, NULL);
            if (len == 0 || g_utf8_validate(text, len, NULL)) {
                g_variant_builder_add(args, "{sv}", key,
                    g_variant_new_take_string(len ? g_strndup(text, len) : g_strdup("")));
                return true;
            }
        }
        // WebKit cannot pass null or a string containing NUL as a GVariant argument.
        // Use JavaScriptCore's own JSON serialization for the literal.
        g_autofree char *literal = jsc_value_to_json(value, 0);
        if (!literal) return false;
        g_string_append_printf(body, "let %s = %s;\n", key, literal);
    } else {
        return false;
    }
    return true;
}

void blood_host_webview_call_async_js_json(uint64_t h, uint64_t req_id,
                                           const uint8_t *body, uint64_t body_len,
                                           const uint8_t *args_json, uint64_t args_len) {
    BpWebView *wv = bp_wpe_get_ptr(h);
    if (!wv || !body || body_len == 0 || body_len > G_MAXSSIZE ||
        !g_utf8_validate((const char *)body, (gssize)body_len, NULL)) return;

    GVariantBuilder args;
    g_variant_builder_init(&args, G_VARIANT_TYPE("a{sv}"));
    GString *full_body = g_string_sized_new((gsize)body_len);
    bool ok = true;
    if (args_len > 0) {
        ok = false;
        if (args_json && args_len <= G_MAXSSIZE &&
            g_utf8_validate((const char *)args_json, (gssize)args_len, NULL)) {
            g_autoptr(JSCContext) context = jsc_context_new();
            g_autofree char *json = g_strndup((const char *)args_json, args_len);
            g_autoptr(JSCValue) object = jsc_value_new_from_json(context, json);
            if (object && jsc_value_is_object(object) && !jsc_value_is_array(object)) {
                g_auto(GStrv) keys = jsc_value_object_enumerate_properties(object);
                ok = true;
                for (size_t i = 0; keys && keys[i]; i++) {
                    g_autoptr(JSCValue) value = jsc_value_object_get_property(object, keys[i]);
                    if (!value || !bp_add_js_arg(&args, full_body, keys[i], value)) {
                        ok = false;
                        break;
                    }
                }
            }
        }
    }
    if (!ok || body_len > G_MAXSSIZE - full_body->len) {
        g_variant_builder_clear(&args);
        g_string_free(full_body, TRUE);
        bp_wv_push_ev(wv, BP_WEB_EV_ASYNC_JS_DONE, -(int32_t)(req_id & 0x7FFFFFFF), "invalid JavaScript arguments");
        return;
    }

    g_string_append_len(full_body, (const char *)body, (gssize)body_len);
    BpAsyncJsCtx *ctx = g_new0(BpAsyncJsCtx, 1);
    ctx->wv_handle = wv->handle;
    ctx->doc_gen = wv->doc_gen;
    ctx->req_id = req_id;
    webkit_web_view_call_async_javascript_function(
        wv->web_view, full_body->str, (gssize)full_body->len, g_variant_builder_end(&args),
        NULL, NULL, wv->cancellable, on_call_async_js_done, ctx);
    g_string_free(full_body, TRUE);
}

static void on_cookie_added(GObject *source, GAsyncResult *res, gpointer user_data) {
    (void)user_data;
    GError *err = NULL;
    webkit_cookie_manager_add_cookie_finish(WEBKIT_COOKIE_MANAGER(source), res, &err);
    if (err) g_error_free(err);
}

int32_t blood_host_webview_set_cookie(uint64_t h,
                                      const uint8_t *name, uint64_t name_len,
                                      const uint8_t *value, uint64_t value_len,
                                      const uint8_t *domain, uint64_t domain_len,
                                      const uint8_t *path, uint64_t path_len,
                                      uint32_t secure, uint32_t http_only,
                                      int32_t max_age_sec) {
    BpWebView *wv = bp_wpe_get_ptr(h);
    if (!wv || !wv->session || !name || name_len == 0 || !domain || domain_len == 0) return 0;
    WebKitCookieManager *cm = webkit_network_session_get_cookie_manager(wv->session);
    if (!cm) return 0;
    char *cn = strndup((const char *)name, name_len);
    char *cv = value ? strndup((const char *)value, value_len) : strdup("");
    char *cd = strndup((const char *)domain, domain_len);
    char *cp = (path && path_len > 0) ? strndup((const char *)path, path_len) : strdup("/");
    SoupCookie *cookie = soup_cookie_new(cn, cv, cd, cp, max_age_sec);
    free(cn); free(cv); free(cd); free(cp);
    if (!cookie) return 0;
    soup_cookie_set_secure(cookie, secure != 0);
    soup_cookie_set_http_only(cookie, http_only != 0);
    webkit_cookie_manager_add_cookie(cm, cookie, wv->cancellable, on_cookie_added, NULL);
    soup_cookie_free(cookie);
    return 1;
}

int32_t blood_host_webview_answer_dialog(uint64_t h, uint32_t accepted, const uint8_t *text, uint64_t text_len) {
    BpWebView *wv = bp_wpe_get_ptr(h);
    if (!wv || !wv->pending_dialog) return 0;
    WebKitScriptDialog *dlg = wv->pending_dialog;
    wv->pending_dialog = NULL;
    WebKitScriptDialogType dt = webkit_script_dialog_get_dialog_type(dlg);
    if (dt == WEBKIT_SCRIPT_DIALOG_CONFIRM || dt == WEBKIT_SCRIPT_DIALOG_BEFORE_UNLOAD_CONFIRM) {
        webkit_script_dialog_confirm_set_confirmed(dlg, accepted != 0);
    } else if (dt == WEBKIT_SCRIPT_DIALOG_PROMPT) {
        if (accepted && text) {
            char *ct = strndup((const char *)text, text_len);
            webkit_script_dialog_prompt_set_text(dlg, ct);
            free(ct);
        } else {
            webkit_script_dialog_prompt_set_text(dlg, NULL);
        }
    }
    webkit_script_dialog_close(dlg);
    webkit_script_dialog_unref(dlg);
    return 1;
}

int32_t blood_host_webview_answer_file_chooser(uint64_t h, uint32_t cancelled,
                                               const uint8_t *paths_nul_sep, uint64_t len) {
    BpWebView *wv = bp_wpe_get_ptr(h);
    if (!wv || !wv->pending_chooser) return 0;
    WebKitFileChooserRequest *req = wv->pending_chooser;
    wv->pending_chooser = NULL;
    if (cancelled || !paths_nul_sep || len == 0) {
        webkit_file_chooser_request_cancel(req);
        g_object_unref(req);
        return 1;
    }
    GPtrArray *arr = g_ptr_array_new_with_free_func(free);
    uint64_t start = 0;
    for (uint64_t i = 0; i <= len; i++) {
        if (i == len || paths_nul_sep[i] == 0) {
            if (i > start) {
                g_ptr_array_add(arr, strndup((const char *)(paths_nul_sep + start), i - start));
            }
            start = i + 1;
        }
    }
    g_ptr_array_add(arr, NULL);
    if (arr->len > 1) {
        webkit_file_chooser_request_select_files(req, (const char *const *)arr->pdata);
    } else {
        webkit_file_chooser_request_cancel(req);
    }
    g_ptr_array_free(arr, TRUE);
    g_object_unref(req);
    return 1;
}

int32_t blood_host_webview_cancel_download(uint64_t h, uint64_t dl_id) {
    BpWebView *wv = bp_wpe_get_ptr(h);
    if (!wv || dl_id == 0) return 0;
    for (uint32_t i = 0; i < BP_MAX_ACTIVE_DOWNLOADS; i++) {
        if (wv->active_dls[i].id == dl_id && wv->active_dls[i].dl) {
            webkit_download_cancel(wv->active_dls[i].dl);
            bp_remove_active_dl(wv, dl_id);
            return 1;
        }
    }
    return 0;
}

typedef struct {
    uint64_t wv_handle;
    uint64_t dispatch_gen;
} BpDispatchCtx;

void blood_host_webview_retire_dispatch(uint64_t h) {
    BpWebView *wv = bp_wpe_get_ptr(h);
    if (!wv) return;
    wv->dispatch_gen++;
    wv->dispatch_busy = false;
    wv->dispatch_status = 0;
}

static void on_dispatch_done(GObject *source, GAsyncResult *res, gpointer user_data) {
    BpDispatchCtx *ctx = user_data;
    GError *err = NULL;
    // GVariant arguments require call_async_javascript_function and its matching finish.
    JSCValue *val = webkit_web_view_call_async_javascript_function_finish(WEBKIT_WEB_VIEW(source), res, &err);
    BpWebView *wv = bp_wpe_get_ptr(ctx->wv_handle);
    if (wv && wv->dispatch_busy && wv->dispatch_gen == ctx->dispatch_gen &&
        wv->dispatch_doc_gen == wv->doc_gen) {
        bool ok = !err && val && jsc_value_to_boolean(val);
        wv->dispatch_status = ok ? 1 : -1;
        bp_loop_wake();
    }
    g_clear_object(&val);
    g_clear_error(&err);
    free(ctx);
}

static int32_t bp_dispatch(uint64_t h, const uint8_t *detail_json, uint64_t len,
                           bool ticketed, uint64_t ticket) {
    BpWebView *wv = bp_wpe_get_ptr(h);
    if (!wv || !detail_json || len == 0 || len > G_MAXSSIZE ||
        !g_utf8_validate((const char *)detail_json, (gssize)len, NULL)) return 0;
    BpDispatchCtx *ctx = NULL;
    if (ticketed) {
        if (wv->dispatch_busy && wv->dispatch_doc_gen == wv->doc_gen) return 0;
        ctx = malloc(sizeof(*ctx));
        if (!ctx) return 0;
        *ctx = (BpDispatchCtx){ h, ++wv->dispatch_gen };
        wv->dispatch_status = 0;
        wv->dispatch_busy = true;
        wv->dispatch_ticket = ticket;
        wv->dispatch_doc_gen = wv->doc_gen;
    }
    const char *body =
        "if (origin && location.origin !== origin) return false;"
        "let detail;"
        "try { detail = JSON.parse(detailJson); } catch { return false; }"
        "if (detail?.kind === 'navigate' && detail.version === 1) {"
        "  let url;"
        "  try { url = new URL(detail.key, location.href); } catch { return false; }"
        "  const key = url.pathname + url.search;"
        // The serialized HTTP(S) path and query are ASCII, so length counts their code points.
        "  if (url.origin !== location.origin || key.length > " G_STRINGIFY(BP_BRIDGE_ROUTE_MAX_CODE_POINTS) ") {"
        "    console.warn(\"host-bridge: the host named no route of the page's\");"
        "    return false;"
        "  }"
        // The fallback page writes the supplied address directly. Apply Roam's addressParts /
        // withModalRoute rule here too, without URLSearchParams re-encoding the page fields.
        "  const normalize = ({pathname, search}) => {"
        "    if (!search) return pathname;"
        "    let modal;"
        "    const fields = search.slice(1).split('&').filter(field => {"
        "      if (field !== 'modal' && !field.startsWith('modal=')) return true;"
        "      if (modal === undefined) modal = field.slice(6);"
        "      return false;"
        "    });"
        "    if (modal === undefined) return pathname + search;"
        "    fields.push('modal=' + modal);"
        "    return pathname + '?' + fields.join('&');"
        "  };"
        "  detail.key = normalize(url);"
        "  if (detail.key.length > " G_STRINGIFY(BP_BRIDGE_ROUTE_MAX_CODE_POINTS) ") return false;"
        "  if (detail.key === normalize(location)) detail.entry = 'replace';"
        "}"
        "window.dispatchEvent(new CustomEvent('pi-host', { detail }));"
        // The embedded fallback page applies a fixed width. Upgrade that value where it opted in
        // by applying the host's titlebar width. A page already using the inset keeps its own CSS.
        "if ((detail?.kind === 'hello' || detail?.kind === 'values') && detail.version === 1) {"
        "  const values = detail.values;"
        "  const right = values?.titlebarAreaInsetRight;"
        "  const area = values?.titlebarArea;"
        "  if (!Number.isFinite(right) || !Number.isFinite(area?.x) || !Number.isFinite(area?.width)) return true;"
        "  const style = document.documentElement?.style;"
        "  const property = '--titlebar-area-width';"
        "  if (style?.getPropertyValue(property) === area.width + 'px') {"
        "    style.setProperty(property, 'calc(100vw - ' + area.x + 'px - ' + right + 'px)');"
        "  }"
        "}"
        "return true;";
    GVariantBuilder args;
    g_variant_builder_init(&args, G_VARIANT_TYPE("a{sv}"));
    g_variant_builder_add(&args, "{sv}", "origin", g_variant_new_string(wv->expected_origin));
    g_variant_builder_add(&args, "{sv}", "detailJson",
                          g_variant_new_take_string(g_strndup((const char *)detail_json, len)));
    GVariant *arguments = g_variant_ref_sink(g_variant_builder_end(&args));
    webkit_web_view_call_async_javascript_function(
        wv->web_view, body, -1, arguments, NULL, NULL, wv->cancellable,
        ticketed ? on_dispatch_done : on_call_async_js_done, ctx);
    g_variant_unref(arguments);
    return 1;
}

void blood_host_webview_dispatch_event(uint64_t h, const uint8_t *detail_json, uint64_t len) {
    bp_dispatch(h, detail_json, len, false, 0);
}

int32_t blood_host_webview_dispatch_ticketed(uint64_t h, uint64_t ticket, const uint8_t *detail_json, uint64_t len) {
    return bp_dispatch(h, detail_json, len, true, ticket);
}

int32_t blood_host_webview_poll_dispatch(uint64_t h, uint64_t *out_ticket) {
    BpWebView *wv = bp_wpe_get_ptr(h);
    if (!wv || !out_ticket || !wv->dispatch_busy) return 0;
    int32_t status = wv->doc_gen == wv->dispatch_doc_gen ? wv->dispatch_status : -1;
    if (!status) return 0;
    *out_ticket = wv->dispatch_ticket;
    blood_host_webview_retire_dispatch(h);
    return status;
}

int32_t blood_host_webview_has_address(uint64_t h) {
    BpWebView *wv = bp_wpe_get_ptr(h);
    return wv && webkit_web_view_get_uri(wv->web_view) != NULL;
}

uint64_t blood_host_webview_poll_message(uint64_t h, uint8_t *dst, uint64_t dst_cap) {
    BpWebView *wv = bp_wpe_get_ptr(h);
    if (!wv) return 0;
    while (wv->msg_count > 0) {
        BpBridgeMsg m = wv->msgs[wv->msg_head];
        wv->msgs[wv->msg_head].json = NULL;
        wv->msg_head = (wv->msg_head + 1u) % BP_MAX_MSG_QUEUE;
        wv->msg_count--;
        if (m.doc_gen != wv->doc_gen) {
            free(m.json);
            continue;
        }
        uint64_t n = m.json ? strlen(m.json) : 0;
        if (dst && dst_cap > 0 && n > 0) {
            uint64_t copy = n < dst_cap ? n : dst_cap;
            memcpy(dst, m.json, copy);
            n = copy;
        }
        free(m.json);
        return n;
    }
    return 0;
}

uint32_t blood_host_webview_poll_event(uint64_t h, int32_t *out_code, uint64_t *out_doc_gen,
                                       uint8_t *dst, uint64_t dst_cap, uint64_t *out_len) {
    BpWebView *wv = bp_wpe_get_ptr(h);
    if (!wv || wv->ev_count == 0) return 0;
    BpWebEv e = wv->events[wv->ev_head];
    wv->events[wv->ev_head].text = NULL;
    wv->ev_head = (wv->ev_head + 1u) % BP_MAX_WEB_EVENTS;
    wv->ev_count--;
    if (out_code) *out_code = e.code;
    if (out_doc_gen) *out_doc_gen = e.doc_gen;
    uint64_t n = e.text ? strlen(e.text) : 0;
    if (dst && dst_cap > 0 && n > 0) {
        uint64_t copy = n < dst_cap ? n : dst_cap;
        memcpy(dst, e.text, copy);
        n = copy;
    }
    if (out_len) *out_len = n;
    free(e.text);
    return e.kind;
}

void blood_host_webview_open_inspector(uint64_t h) {
    BpWebView *wv = bp_wpe_get_ptr(h);
    if (!wv) return;
    webkit_web_view_toggle_inspector(wv->web_view);
}

uint64_t blood_host_webview_doc_gen(uint64_t h) { BpWebView *wv = bp_wpe_get_ptr(h); return wv ? wv->doc_gen : 0; }
uint32_t blood_host_webview_has_frame(uint64_t h) { BpWebView *wv = bp_wpe_get_ptr(h); return (wv && wv->has_frame) ? 1u : 0u; }
uint64_t blood_host_webview_dmabuf_frame_count(uint64_t h) { BpWebView *wv = bp_wpe_get_ptr(h); return wv ? wv->dmabuf_frames : 0; }
uint64_t blood_host_webview_shm_frame_count(uint64_t h) { BpWebView *wv = bp_wpe_get_ptr(h); return wv ? wv->shm_frames : 0; }
uint64_t blood_host_webview_rejected_bridge_count(uint64_t h) { BpWebView *wv = bp_wpe_get_ptr(h); return wv ? wv->rejected_bridge_count : 0; }
uint32_t blood_host_webview_is_dmabuf_mode(void) { return g_wpe_force_shm ? 0u : 1u; }

void blood_host_webview_set_zoom(uint64_t h, double zoom) {
    BpWebView *wv = bp_wpe_get_ptr(h);
    if (wv && zoom >= 0.25 && zoom <= 4.0) {
        wv->zoom_level = zoom;
        webkit_web_view_set_zoom_level(wv->web_view, zoom);
    }
}

double blood_host_webview_get_zoom(uint64_t h) {
    BpWebView *wv = bp_wpe_get_ptr(h);
    return wv ? webkit_web_view_get_zoom_level(wv->web_view) : 1.0;
}

void blood_host_webview_find(uint64_t h, const uint8_t *text, uint64_t len, uint32_t case_sensitive, uint32_t backwards) {
    BpWebView *wv = bp_wpe_get_ptr(h);
    if (!wv || !wv->web_view || !wv->find_ctrl) return;
    if (!text || len == 0 || len > 4096 || memchr(text, '\0', (size_t)len)) {
        webkit_find_controller_search_finish(wv->find_ctrl);
        return;
    }
    char *s = strndup((const char *)text, (size_t)len);
    if (!s) return;
    guint32 opts = WEBKIT_FIND_OPTIONS_WRAP_AROUND;
    if (!case_sensitive) opts |= WEBKIT_FIND_OPTIONS_CASE_INSENSITIVE;
    if (backwards) opts |= WEBKIT_FIND_OPTIONS_BACKWARDS;
    webkit_find_controller_search(wv->find_ctrl, s, opts, 1000u);
    webkit_find_controller_count_matches(wv->find_ctrl, s, opts, 1000u);
    free(s);
}

void blood_host_webview_find_next(uint64_t h) {
    BpWebView *wv = bp_wpe_get_ptr(h);
    if (wv && wv->find_ctrl) webkit_find_controller_search_next(wv->find_ctrl);
}

void blood_host_webview_find_prev(uint64_t h) {
    BpWebView *wv = bp_wpe_get_ptr(h);
    if (wv && wv->find_ctrl) webkit_find_controller_search_previous(wv->find_ctrl);
}

void blood_host_webview_find_finish(uint64_t h) {
    BpWebView *wv = bp_wpe_get_ptr(h);
    if (wv && wv->find_ctrl) webkit_find_controller_search_finish(wv->find_ctrl);
}

int32_t blood_host_webview_print(uint64_t h) {
    BpWebView *wv = bp_wpe_get_ptr(h);
    if (!wv || !wv->web_view) return 0;
    /* WPE WebKit 2.54 does not export WebKitPrintOperation (GTK/CUPS-only);
     * dispatch window.print() so pages can run @media print / print listeners safely. */
    static const char js[] = "if (typeof window.print === 'function') { window.print(); }";
    webkit_web_view_evaluate_javascript(wv->web_view, js, (gssize)(sizeof(js) - 1u), NULL, NULL,
                                        wv->cancellable, NULL, NULL);
    return 1;
}

static WPEModifiers bp_mods_to_wpe(uint32_t bp_mods) {
    WPEModifiers out = 0;
    if (bp_mods & BP_MOD_CTRL) out |= WPE_MODIFIER_KEYBOARD_CONTROL;
    if (bp_mods & BP_MOD_SHIFT) out |= WPE_MODIFIER_KEYBOARD_SHIFT;
    if (bp_mods & BP_MOD_OPT) out |= WPE_MODIFIER_KEYBOARD_ALT;
    if (bp_mods & BP_MOD_CMD) out |= WPE_MODIFIER_KEYBOARD_META;
    return out;
}

static uint32_t bp_wire_key_to_wpe_keyval(uint32_t wire) {
    switch (wire) {
    case BP_KEY_TAB: return WPE_KEY_Tab;
    case BP_KEY_ENTER: return WPE_KEY_Return;
    case BP_KEY_ESCAPE: return WPE_KEY_Escape;
    case BP_KEY_SPACE: return WPE_KEY_space;
    case BP_KEY_BACKSPACE: return WPE_KEY_BackSpace;
    case BP_KEY_UP: return WPE_KEY_Up;
    case BP_KEY_DOWN: return WPE_KEY_Down;
    case BP_KEY_LEFT: return WPE_KEY_Left;
    case BP_KEY_RIGHT: return WPE_KEY_Right;
    case BP_KEY_INSERT: return WPE_KEY_Insert;
    case BP_KEY_DELETE: return WPE_KEY_Delete;
    case BP_KEY_HOME: return WPE_KEY_Home;
    case BP_KEY_END: return WPE_KEY_End;
    case BP_KEY_PAGE_UP: return WPE_KEY_Page_Up;
    case BP_KEY_PAGE_DOWN: return WPE_KEY_Page_Down;
    default:
        if (wire >= (uint32_t)BP_KEY_F1 && wire <= (uint32_t)BP_KEY_F12) {
            return (uint32_t)WPE_KEY_F1 + (wire - (uint32_t)BP_KEY_F1);
        }
        if ((wire >= 0xfe00u && wire <= 0xffffu) || wire >= 0x01000000u) {
            return wire;
        }
        if (wire >= 0x20u && wire <= 0xffu) {
            return wire;
        }
        if (wire > 0xffu && wire <= 0x10ffffu) {
            return 0x01000000u | wire;
        }
        return wire;
    }
}

void blood_host_webview_send_pointer(uint64_t h, uint32_t kind, uint32_t button, uint32_t mods, double x, double y) {
    BpWebView *wv = bp_wpe_get_ptr(h);
    if (!wv || !wv->wpe_view) return;
    guint32 ms = (guint32)(bp_now_ns() / 1000000uLL);
    WPEModifiers wmods = bp_mods_to_wpe(mods);
    WPEEvent *ev = NULL;
    if (kind == BP_EV_MOVE) {
        ev = wpe_event_pointer_move_new(WPE_EVENT_POINTER_MOVE, wv->wpe_view, WPE_INPUT_SOURCE_MOUSE,
                                        ms, wmods, x, y, 0.0, 0.0);
    } else if (kind == BP_EV_DOWN) {
        ev = wpe_event_pointer_button_new(WPE_EVENT_POINTER_DOWN, wv->wpe_view, WPE_INPUT_SOURCE_MOUSE,
                                          ms, wmods, button ? button : WPE_BUTTON_PRIMARY, x, y, 1u);
    } else if (kind == BP_EV_UP) {
        ev = wpe_event_pointer_button_new(WPE_EVENT_POINTER_UP, wv->wpe_view, WPE_INPUT_SOURCE_MOUSE,
                                          ms, wmods, button ? button : WPE_BUTTON_PRIMARY, x, y, 0u);
    }
    if (ev) { wpe_view_event(wv->wpe_view, ev); wpe_event_unref(ev); }
}

void blood_host_webview_send_scroll(uint64_t h, uint32_t mods, double dx, double dy, uint32_t precise, uint32_t is_stop, double x, double y) {
    BpWebView *wv = bp_wpe_get_ptr(h);
    if (!wv || !wv->wpe_view) return;
    guint32 ms = (guint32)(bp_now_ns() / 1000000uLL);
    WPEEvent *ev = wpe_event_scroll_new(wv->wpe_view, WPE_INPUT_SOURCE_MOUSE, ms, bp_mods_to_wpe(mods),
                                        dx, dy, precise != 0, is_stop != 0, x, y);
    if (ev) { wpe_view_event(wv->wpe_view, ev); wpe_event_unref(ev); }
}

void blood_host_webview_send_key(uint64_t h, uint32_t down, uint32_t mods, uint32_t keycode, uint32_t keyval) {
    BpWebView *wv = bp_wpe_get_ptr(h);
    if (!wv || !wv->wpe_view) return;
    guint32 ms = (guint32)(bp_now_ns() / 1000000uLL);
    if (down && (mods & (BP_MOD_CTRL | BP_MOD_OPT | BP_MOD_CMD)) == BP_MOD_CTRL &&
        (keyval == 'v' || keyval == 'V')) bp_prepare_paste();
    uint32_t wpe_kv = bp_wire_key_to_wpe_keyval(keyval);
    WPEEvent *ev = wpe_event_keyboard_new(down ? WPE_EVENT_KEYBOARD_KEY_DOWN : WPE_EVENT_KEYBOARD_KEY_UP,
                                          wv->wpe_view, WPE_INPUT_SOURCE_KEYBOARD, ms,
                                          bp_mods_to_wpe(mods), keycode, wpe_kv);
    if (ev) { wpe_view_event(wv->wpe_view, ev); wpe_event_unref(ev); }
}

void blood_host_webview_send_focus(uint64_t h, uint32_t focused) {
    BpWebView *wv = bp_wpe_get_ptr(h);
    if (!wv || !wv->wpe_view) return;
    BpImContext *im = BP_IM_CONTEXT(wv->im_ctx);
    im->focused = focused != 0;
    if (focused) {
        wpe_view_focus_in(wv->wpe_view);
        if (wv->im_ctx) webkit_input_method_context_notify_focus_in(wv->im_ctx);
    } else {
        im->surrounding[0] = 0;
        im->anchor = im->cursor = 0;
        wpe_view_focus_out(wv->wpe_view);
        if (wv->im_ctx) webkit_input_method_context_notify_focus_out(wv->im_ctx);
    }
}

void blood_host_webview_commit_text(uint64_t h, const uint8_t *utf8, uint64_t len) {
    BpWebView *wv = bp_wpe_get_ptr(h);
    if (!wv || !wv->im_ctx || !utf8 || len == 0 || len > G_MAXSSIZE ||
        !g_utf8_validate((const char *)utf8, (gssize)len, NULL)) return;
    char *s = strndup((const char *)utf8, (size_t)len);
    if (!s) return;
    g_signal_emit_by_name(wv->im_ctx, "committed", s);
    free(s);
}

void blood_host_webview_exec_command(uint64_t h, const uint8_t *cmd, uint64_t len) {
    BpWebView *wv = bp_wpe_get_ptr(h);
    if (!wv || !wv->web_view || !cmd || len == 0) return;
    char *s = strndup((const char *)cmd, (size_t)len);
    if (!s) return;
    if (!strcmp(s, WEBKIT_EDITING_COMMAND_PASTE) ||
        !strcmp(s, WEBKIT_EDITING_COMMAND_PASTE_AS_PLAIN_TEXT)) bp_prepare_paste();
    webkit_web_view_execute_editing_command(wv->web_view, s);
    free(s);
}

static char *bp_decode_file_uri(const char *line) {
    char *host = NULL;
    char *path = g_filename_from_uri(line, &host, NULL);
    if (host && g_ascii_strcasecmp(host, "localhost") != 0) g_clear_pointer(&path, g_free);
    g_free(host);
    return path;
}

static const char *bp_guess_mime_from_name(const char *name) {
    if (!name) return "application/octet-stream";
    const char *dot = strrchr(name, '.');
    if (!dot) return "application/octet-stream";
    if (g_ascii_strcasecmp(dot, ".png") == 0) return "image/png";
    if (g_ascii_strcasecmp(dot, ".jpg") == 0 || g_ascii_strcasecmp(dot, ".jpeg") == 0) return "image/jpeg";
    if (g_ascii_strcasecmp(dot, ".webp") == 0) return "image/webp";
    if (g_ascii_strcasecmp(dot, ".gif") == 0) return "image/gif";
    if (g_ascii_strcasecmp(dot, ".svg") == 0) return "image/svg+xml";
    if (g_ascii_strcasecmp(dot, ".pdf") == 0) return "application/pdf";
    if (g_ascii_strcasecmp(dot, ".txt") == 0 || g_ascii_strcasecmp(dot, ".md") == 0) return "text/plain";
    if (g_ascii_strcasecmp(dot, ".json") == 0) return "application/json";
    return "application/octet-stream";
}

void blood_host_webview_drop_files(uint64_t h, double x, double y,
                                   const uint8_t *payload, uint64_t len, uint32_t is_uris) {
    BpWebView *wv = bp_wpe_get_ptr(h);
    if (!wv || !wv->web_view || !payload || len == 0 || len > G_MAXSSIZE ||
        !g_utf8_validate((const char *)payload, (gssize)len, NULL)) return;
    char *copy = strndup((const char *)payload, (size_t)len);
    if (!copy) return;

    if (!is_uris) {
        GString *js = g_string_new(
            "const target = document.elementFromPoint(x, y) || document.activeElement || document.body;"
            "const dt = new DataTransfer();"
            "dt.setData('text/plain', text);"
            "const ev = new DragEvent('drop', { bubbles: true, cancelable: true, clientX: x, clientY: y, dataTransfer: dt });"
            "return target ? !target.dispatchEvent(ev) : false;");
        GVariantBuilder b;
        g_variant_builder_init(&b, G_VARIANT_TYPE("a{sv}"));
        g_variant_builder_add(&b, "{sv}", "x", g_variant_new_double(x));
        g_variant_builder_add(&b, "{sv}", "y", g_variant_new_double(y));
        g_variant_builder_add(&b, "{sv}", "text", g_variant_new_string(copy));
        webkit_web_view_call_async_javascript_function(
            wv->web_view, js->str, (gssize)js->len, g_variant_builder_end(&b),
            NULL, NULL, wv->cancellable, on_call_async_js_done, NULL);
        g_string_free(js, TRUE);
        free(copy);
        return;
    }

    g_autoptr(JSCContext) context = jsc_context_new();
    g_autoptr(JSCValue) items = jsc_value_new_array(context, G_TYPE_NONE);
    size_t total_bytes = 0;
    uint32_t file_count = 0;
    char *saveptr = NULL;
    for (char *line = strtok_r(copy, "\r\n", &saveptr); line && file_count < 16u; line = strtok_r(NULL, "\r\n", &saveptr)) {
        if (line[0] == '\0' || line[0] == '#') continue;
        char *path = bp_decode_file_uri(line);
        if (!path) continue;
        int fd = open(path, O_RDONLY | O_CLOEXEC | O_NONBLOCK | O_NOCTTY | O_NOFOLLOW);
        // Skip unreadable paths, including ELOOP from a final-component symlink.
        if (fd >= 0) {
            struct stat st;
            if (fstat(fd, &st) == 0 && S_ISREG(st.st_mode) && st.st_size >= 0 &&
                (uint64_t)st.st_size <= (16uLL * 1024uLL * 1024uLL) &&
                total_bytes + (size_t)st.st_size <= (24uLL * 1024uLL * 1024uLL)) {
                size_t fsz = (size_t)st.st_size;
                uint8_t *fbuf = malloc(fsz ? fsz : 1u);
                size_t got = 0;
                bool ok = fbuf != NULL;
                while (ok && got < fsz) {
                    ssize_t r = read(fd, fbuf + got, fsz - got);
                    if (r > 0) got += (size_t)r;
                    else if (r < 0 && errno == EINTR) continue;
                    else { ok = false; break; }
                }
                if (ok && got == fsz) {
                    total_bytes += fsz;
                    g_autofree char *b64 = g_base64_encode(fbuf, fsz);
                    const char *base = strrchr(path, '/');
                    base = base ? base + 1 : path;
                    g_autofree char *utf8_name = g_utf8_make_valid(base, -1);
                    g_autoptr(JSCValue) item = jsc_value_new_object(context, NULL, NULL);
                    g_autoptr(JSCValue) name = jsc_value_new_string(context, utf8_name);
                    g_autoptr(JSCValue) mime = jsc_value_new_string(context, bp_guess_mime_from_name(base));
                    g_autoptr(JSCValue) data = jsc_value_new_string(context, b64);
                    jsc_value_object_set_property(item, "name", name);
                    jsc_value_object_set_property(item, "mime", mime);
                    jsc_value_object_set_property(item, "b64", data);
                    jsc_value_object_set_property_at_index(items, file_count, item);
                    file_count++;
                }
                free(fbuf);
            }
            close(fd);
        }
        g_free(path);
    }
    free(copy);

    if (file_count == 0) return;
    char *files_json = jsc_value_to_json(items, 0);
    if (!files_json) return;

    const char *body =
        "const items = JSON.parse(filesJson);"
        "const dt = new DataTransfer();"
        "for (const it of items) {"
        "  const raw = atob(it.b64);"
        "  const bytes = new Uint8Array(raw.length);"
        "  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);"
        "  dt.items.add(new File([bytes], it.name, { type: it.mime }));"
        "}"
        "const target = document.elementFromPoint(x, y) || document.body;"
        "if (!target) return 0;"
        "for (const t of ['dragenter', 'dragover', 'drop']) {"
        "  target.dispatchEvent(new DragEvent(t, { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, dataTransfer: dt }));"
        "}"
        "return items.length;";
    GVariantBuilder b;
    g_variant_builder_init(&b, G_VARIANT_TYPE("a{sv}"));
    g_variant_builder_add(&b, "{sv}", "x", g_variant_new_double(x));
    g_variant_builder_add(&b, "{sv}", "y", g_variant_new_double(y));
    g_variant_builder_add(&b, "{sv}", "filesJson", g_variant_new_take_string(files_json));
    webkit_web_view_call_async_javascript_function(
        wv->web_view, body, (gssize)strlen(body), g_variant_builder_end(&b),
        NULL, NULL, wv->cancellable, on_call_async_js_done, NULL);
}
