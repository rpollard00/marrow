#ifndef BLOODPIE_HOST_INTERNAL_H
#define BLOODPIE_HOST_INTERNAL_H

#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#if defined(__clang__)
typedef float bp_f32x4 __attribute__((ext_vector_type(4)));
typedef float bp_f32x2 __attribute__((ext_vector_type(2)));
typedef uint32_t bp_u32x4 __attribute__((ext_vector_type(4)));
typedef _Float16 bp_f16x4 __attribute__((ext_vector_type(4)));
typedef _Float16 bp_f16x2 __attribute__((ext_vector_type(2)));
#else
typedef float bp_f32x4 __attribute__((vector_size(16)));
typedef float bp_f32x2 __attribute__((vector_size(8)));
typedef uint32_t bp_u32x4 __attribute__((vector_size(16)));
typedef _Float16 bp_f16x4 __attribute__((vector_size(8)));
typedef _Float16 bp_f16x2 __attribute__((vector_size(4)));
#endif

typedef struct BpQuadInst {
    bp_f32x4 rect;
    bp_f32x4 clip;
    uint32_t kind;
    uint32_t flags;
    bp_f16x4 radii;
    bp_f16x4 border;
    bp_f16x4 fill;
    bp_f16x4 second_ink;
    bp_f16x4 shadow;
} BpQuadInst;
_Static_assert(sizeof(BpQuadInst) == 80, "BpQuadInst size");
_Static_assert(_Alignof(BpQuadInst) == 16, "BpQuadInst align");

typedef struct BpGlyphInst {
    bp_f32x2 pos;
    bp_f16x4 color;
    bp_f16x2 size;
    bp_f16x2 uv_pos;
    bp_f16x2 uv_size;
    uint32_t clip_ix;
} BpGlyphInst;
_Static_assert(sizeof(BpGlyphInst) == 32, "BpGlyphInst size");
_Static_assert(_Alignof(BpGlyphInst) == 8, "BpGlyphInst align");

typedef struct BpStrokeInst {
    bp_f32x4 ctrl;
    bp_f32x4 end_w;
    bp_f16x4 arc;
    bp_f16x4 ink;
    bp_u32x4 meta;
} BpStrokeInst;
_Static_assert(sizeof(BpStrokeInst) == 64, "BpStrokeInst size");
_Static_assert(_Alignof(BpStrokeInst) == 16, "BpStrokeInst align");

typedef struct BpTriInst {
    bp_f32x2 a;
    bp_f32x2 b;
    bp_f32x2 c;
    bp_f16x4 ink_a;
    bp_f16x4 ink_b;
    bp_f16x4 ink_c;
    bp_u32x4 meta;
} BpTriInst;
_Static_assert(sizeof(BpTriInst) == 64, "BpTriInst size");
_Static_assert(_Alignof(BpTriInst) == 16, "BpTriInst align");

typedef struct BpImageInst {
    bp_f32x4 rect;
    bp_f32x4 clip;
    bp_f32x4 uv;
    bp_f16x4 tint;
    uint32_t image;
    uint32_t flags;
} BpImageInst;
_Static_assert(sizeof(BpImageInst) == 64, "BpImageInst size");
_Static_assert(_Alignof(BpImageInst) == 16, "BpImageInst align");

typedef struct BpTextRun {
    bp_f32x4 rect;
    bp_f32x4 clip;
    uint32_t byte_off;
    uint32_t byte_len;
    uint16_t size_milli;
    uint8_t face;
    uint8_t align;
    uint8_t rgba[4];
    bp_f32x2 shift;
    float loose;
    float fade_y;
} BpTextRun;
_Static_assert(sizeof(BpTextRun) == 64, "BpTextRun size");
_Static_assert(_Alignof(BpTextRun) == 16, "BpTextRun align");

typedef struct BpClipRect {
    bp_f32x4 rect;
    bp_f32x4 radii;
} BpClipRect;
_Static_assert(sizeof(BpClipRect) == 32, "BpClipRect size");
_Static_assert(_Alignof(BpClipRect) == 16, "BpClipRect align");

typedef struct BpFrameUniforms {
    bp_f32x2 viewport_pt;
    float scale;
    uint32_t frame_ix;
} BpFrameUniforms;
_Static_assert(sizeof(BpFrameUniforms) == 16, "BpFrameUniforms size");

typedef struct BpHostEvent {
    uint32_t kind;
    uint32_t mods;
    int32_t a;
    int32_t b;
    uint64_t t_ns;
} BpHostEvent;
_Static_assert(sizeof(BpHostEvent) == 24, "BpHostEvent size");

#define BP_ATLAS_DIM           2048u
#define BP_CLIP_CAP            16384u
#define BP_NO_CLIP             0xFFFFFFFFu
#define BP_MAX_DRAW_BAND       255u
#define BP_MAX_WINDOWS         16u
#define BP_MAX_MOUNTED_WIDGETS 16u
#define BP_MAX_IMAGES          256u
#define BP_MAX_EXTERNAL        64u
#define BP_IMAGE_EXTERNAL      0x80000000u

#define BP_FLAG_OVERLAY        4u
#define BP_FLAG_CLIP_INDEX     32u
#define BP_FLAG_BAND_SHIFT     8u
#define BP_FLAG_BAND_MASK      0xFF00u

#define BP_IMAGE_FLAG_PREMUL_SRGB 0x40u
#define BP_IMAGE_FLAG_OPAQUE_XRGB 0x80u

#define BP_RUN_TRIM_CAP        0x04u
#define BP_RUN_BANDED          0x08u
#define BP_RUN_ON_LIGHT        0x10u
#define BP_RUN_ON_DARK         0x20u
#define BP_RUN_CLIP_INDEX      0x40u
#define BP_RUN_OVERLAY         0x80u

#define BP_FACE_MONO           4u
#define BP_FACE_LIGHT          5u
#define BP_FACE_TABULAR_MONO   6u
#define BP_FACE_USER           16u
#define BP_FACE_SLOTS          256u

#define BP_EV_MOVE       1u
#define BP_EV_RESIZE     2u
#define BP_EV_DOWN       3u
#define BP_EV_UP         4u
#define BP_EV_SCROLL     6u
#define BP_EV_KEY        7u
#define BP_EV_TEXT       8u
#define BP_EV_QUIT       10u
#define BP_EV_BLUR       12u
#define BP_EV_FOCUS      13u
#define BP_EV_MODS       14u
#define BP_EV_PREEDIT    15u
#define BP_EV_COMMIT     16u
#define BP_EV_KEY_UP     18u
#define BP_EV_HIDDEN     20u

#define BP_EV_SCALE      100u
#define BP_EV_CONFIG     101u
#define BP_EV_DND_ENTER  102u
#define BP_EV_DND_MOTION 103u
#define BP_EV_DND_LEAVE  104u
#define BP_EV_DND_DROP   105u
#define BP_EV_LEAVE      106u

#define BP_MOD_CMD       1u
#define BP_MOD_SHIFT     2u
#define BP_MOD_OPT       4u
#define BP_MOD_CTRL      8u
#define BP_MOD_REPEAT    16u
#define BP_BUTTON_SHIFT  16u
#define BP_BUTTON_LEFT    0u
#define BP_BUTTON_RIGHT   1u
#define BP_BUTTON_MIDDLE  2u
#define BP_BUTTON_BACK    3u
#define BP_BUTTON_FORWARD 4u
#define BP_WHEEL_PRECISE (1u << 22)
#define BP_WHEEL_STOP    (1u << 21)

#define BP_KEY_TAB       9
#define BP_KEY_ENTER     13
#define BP_KEY_ESCAPE    27
#define BP_KEY_SPACE     32
#define BP_KEY_BACKSPACE 127
#define BP_KEY_UP        0xF700
#define BP_KEY_DOWN      0xF701
#define BP_KEY_LEFT      0xF702
#define BP_KEY_RIGHT     0xF703
#define BP_KEY_F1        0xF704
#define BP_KEY_F12       0xF70F
#define BP_KEY_INSERT    0xF727
#define BP_KEY_DELETE    0xF728
#define BP_KEY_HOME      0xF729
#define BP_KEY_END       0xF72B
#define BP_KEY_PAGE_UP   0xF72C
#define BP_KEY_PAGE_DOWN 0xF72D

#define BP_CURSOR_DEFAULT   0u
#define BP_CURSOR_POINTER   1u
#define BP_CURSOR_TEXT      2u
#define BP_CURSOR_RESIZE_EW 3u
#define BP_CURSOR_RESIZE_NS 4u
#define BP_CURSOR_RESIZE_NW 5u
#define BP_CURSOR_RESIZE_NE 6u
#define BP_CURSOR_RESIZE_SW 7u
#define BP_CURSOR_RESIZE_SE 8u

#define BP_WEB_EV_LOAD_STARTED    1u
#define BP_WEB_EV_LOAD_COMMITTED  2u
#define BP_WEB_EV_LOAD_FINISHED   3u
#define BP_WEB_EV_LOAD_FAILED     4u
#define BP_WEB_EV_FRAME           5u
#define BP_WEB_EV_CRASHED         6u
#define BP_WEB_EV_EXTERNAL_URI    7u
#define BP_WEB_EV_NEW_WINDOW      8u
#define BP_WEB_EV_DOWNLOAD_START  9u
#define BP_WEB_EV_DOWNLOAD_DONE   10u
#define BP_WEB_EV_DOWNLOAD_FAIL   11u
#define BP_WEB_EV_CURSOR          12u
#define BP_WEB_EV_SCRIPT_DIALOG   13u
#define BP_WEB_EV_FILE_CHOOSER    14u
#define BP_WEB_EV_TITLE           15u
#define BP_WEB_EV_BRIDGE_REJECTED 16u
#define BP_WEB_EV_ASYNC_JS_DONE   17u
#define BP_WEB_EV_DOWNLOAD_PROGRESS 18u
#define BP_WEB_EV_FIND_MATCHES    19u

typedef struct BpVkDevice BpVkDevice;
typedef struct BpVkTarget BpVkTarget;
typedef struct BpText BpText;
typedef struct BpWlDisplay BpWlDisplay;
typedef struct BpWlWindow BpWlWindow;
typedef struct BpWebView BpWebView;

typedef struct BpDrmFmtMod {
    uint32_t fourcc;
    uint64_t modifier;
} BpDrmFmtMod;

typedef uint64_t BpWidgetMemfdRo;

typedef struct BpMountedWidget {
    uint64_t widget_id;
    BpWidgetMemfdRo ro_handle;
    float wx;
    float wy;
    float w;
    float h;
    float clip_x;
    float clip_y;
    float clip_w;
    float clip_h;
    bool allow_overlay;
    bool allow_external_images;
    bool active;
} BpMountedWidget;

BpText *bp_text_create(float scale);
void bp_text_destroy(BpText *t);
void bp_text_set_scale(BpText *t, float scale);
bool bp_text_begin_frame(BpText *t);
bool bp_text_register_face(BpText *t, uint32_t face, const uint8_t *spec, uint64_t spec_len, uint32_t weight);
uint32_t bp_text_shape_band(
    BpText *t,
    const BpTextRun *runs, uint32_t run_count,
    const uint8_t *text_bytes, uint64_t text_len,
    bool overlay,
    BpGlyphInst *out, uint32_t start, uint32_t cap,
    BpClipRect *clips, uint32_t *clip_count, uint32_t clip_cap, uint32_t frame_clips,
    int32_t want_band
);
bool bp_text_take_dirty(BpText *t, uint32_t *y0, uint32_t *y1);
const uint8_t *bp_text_atlas(const BpText *t);
float bp_text_measure(BpText *t, float scale, const uint8_t *text, uint64_t text_len,
                      float size_pt, uint32_t weight, const uint8_t *family, uint64_t family_len,
                      float max_width_pt, float *out_height_pt, float *out_baseline_pt);
bool bp_text_font_metrics(BpText *t, float size_pt, uint32_t face, float out[4]);

BpVkDevice *bp_vk_device_get(const char *preferred_render_node);
const char *bp_vk_device_render_node(const BpVkDevice *dev);
const char *bp_vk_device_primary_node(const BpVkDevice *dev);
const BpDrmFmtMod *bp_vk_device_dmabuf_formats(const BpVkDevice *dev, uint32_t *out_count);
bool bp_vk_device_supports_explicit_sync(const BpVkDevice *dev);

BpVkTarget *bp_vk_target_create_headless(BpVkDevice *dev, uint32_t width_pt, uint32_t height_pt, float scale);
BpVkTarget *bp_vk_target_create_wayland(BpVkDevice *dev, void *wl_display, void *wl_surface,
                                        uint32_t width_pt, uint32_t height_pt, uint32_t scale_120);
void bp_vk_target_destroy(BpVkTarget *tgt);
void bp_vk_target_resize(BpVkTarget *tgt, uint32_t width_pt, uint32_t height_pt, uint32_t scale_120);
void bp_vk_target_set_theme(BpVkTarget *tgt, bool light);
bool bp_vk_target_register_face(BpVkTarget *tgt, uint32_t face, const uint8_t *spec, uint64_t len, uint32_t weight);
uint32_t bp_vk_target_upload_image(BpVkTarget *tgt, uint32_t slot, const uint8_t *rgba, uint64_t len, uint32_t w, uint32_t h);
void bp_vk_target_release_image(BpVkTarget *tgt, uint32_t slot);

typedef void (*BpBufferReleaseFn)(void *ctx, void *wpe_buffer);
bool bp_vk_target_import_dmabuf(BpVkTarget *tgt, uint32_t ext_slot,
                                uint32_t width, uint32_t height,
                                uint32_t fourcc, uint64_t modifier,
                                uint32_t n_planes, const int fds[4],
                                const uint32_t offsets[4], const uint32_t strides[4],
                                int rendering_fence_fd,
                                void *wpe_buffer, BpBufferReleaseFn release_fn, void *release_ctx,
                                uint32_t *out_img_flags);
bool bp_vk_target_upload_external_shm(BpVkTarget *tgt, uint32_t ext_slot,
                                      uint32_t width, uint32_t height,
                                      uint32_t stride, bool is_bgra, bool opaque_xrgb,
                                      const uint8_t *pixels,
                                      void *wpe_buffer, BpBufferReleaseFn release_fn, void *release_ctx,
                                      uint32_t *out_img_flags);
void bp_vk_target_clear_external(BpVkTarget *tgt, uint32_t ext_slot);
void bp_vk_target_release_external_sync(BpVkTarget *tgt, uint32_t ext_slot);
void bp_vk_target_flush_releases(BpVkTarget *tgt);
int32_t bp_vk_target_attach_webview(BpVkTarget *tgt, BpWebView *wv, uint32_t ext_slot,
                                    float x, float y, float w, float ht);
int32_t bp_vk_target_widget_mount(BpVkTarget *tgt, uint64_t widget_id, int32_t memfd_fd,
                                  float wx, float wy, float w, float h,
                                  float clip_x, float clip_y, float clip_w, float clip_h);
int32_t bp_vk_target_widget_set_rect(BpVkTarget *tgt, uint64_t widget_id,
                                     float wx, float wy, float w, float h,
                                     float clip_x, float clip_y, float clip_w, float clip_h);
int32_t bp_vk_target_widget_unmount(BpVkTarget *tgt, uint64_t widget_id);

int32_t blood_host_widget_mount(uint64_t win_h, uint64_t widget_id, int32_t memfd_fd,
                                float wx, float wy, float w, float h,
                                float clip_x, float clip_y, float clip_w, float clip_h);
int32_t blood_host_widget_set_rect(uint64_t win_h, uint64_t widget_id,
                                   float wx, float wy, float w, float h,
                                   float clip_x, float clip_y, float clip_w, float clip_h);
int32_t blood_host_widget_unmount(uint64_t win_h, uint64_t widget_id);

uint64_t bp_vk_target_render(
    BpVkTarget *tgt,
    const BpTriInst *tris, uint32_t tri_count,
    const BpQuadInst *quads, uint32_t quad_count,
    const BpTextRun *runs, uint32_t run_count,
    const uint8_t *text_bytes, uint64_t text_len,
    const BpStrokeInst *strokes, uint32_t stroke_count,
    const BpImageInst *images, uint32_t image_count,
    const BpClipRect *clips, uint32_t clip_count
);
bool bp_vk_target_save_png(BpVkTarget *tgt, const char *path);
uint64_t bp_vk_target_read_pixels(BpVkTarget *tgt, uint8_t *dst, uint64_t dst_cap);

BpWlDisplay *bp_wl_display_get(void);
int bp_wl_display_fd(BpWlDisplay *d);
void *bp_wl_display_raw(BpWlDisplay *d);
void *bp_wl_display_xkb_context(BpWlDisplay *d);
void *bp_wl_display_xkb_keymap(BpWlDisplay *d);
void *bp_wl_display_xkb_state(BpWlDisplay *d);
uint32_t bp_wl_display_window_count(BpWlDisplay *d);
void bp_wl_display_shutdown(void);
int bp_wl_prepare_read(BpWlDisplay *d);
int bp_wl_flush(BpWlDisplay *d);
int bp_wl_read_events(BpWlDisplay *d);
void bp_wl_cancel_read(BpWlDisplay *d);
int bp_wl_dispatch_pending(BpWlDisplay *d);
bool bp_wl_is_disconnected(BpWlDisplay *d);
int bp_wl_repeat_fd(BpWlDisplay *d);
void bp_wl_handle_repeat(BpWlDisplay *d);
int32_t blood_host_clipboard_set(const uint8_t *text, uint64_t len);
uint64_t blood_host_clipboard_get(uint8_t *dst, uint64_t dst_cap);
uint64_t blood_host_window_take_dnd_uris(uint64_t h, uint8_t *dst, uint64_t dst_cap, uint32_t *out_is_uris);
BpVkTarget *bp_wl_window_vk_target(uint64_t h);

bool bp_wpe_ensure_init(const char *render_node, bool force_shm);
void bp_wpe_shutdown(void);
typedef struct _GBytes GBytes;
bool bp_wl_clipboard_set(GBytes *text, GBytes *html, GBytes *png);
GBytes *bp_wl_clipboard_read(const char *format);
bool bp_wl_clipboard_has(const char *format);
void bp_wpe_clipboard_notify_external(void);
void bp_wl_set_surrounding(BpVkTarget *target, const char *text, int32_t cursor, int32_t anchor);
void bp_wpe_delete_surrounding(BpVkTarget *target, uint32_t before, uint32_t after);
void blood_host_webview_set_toplevel_active(uint64_t h, uint32_t active);
bool bp_wpe_attach_target(BpWebView *wv, BpVkTarget *tgt, uint32_t ext_slot);
void bp_wpe_detach_target(BpWebView *wv, BpVkTarget *tgt);
bool bp_wpe_composite_latest(BpWebView *wv, BpVkTarget *tgt, uint32_t ext_slot, uint32_t *out_flags);
uint64_t bp_wpe_webview_from_handle(uint64_t h);
BpWebView *bp_wpe_get_ptr(uint64_t h);

void bp_loop_init(void);
void bp_loop_wake(void);
void bp_loop_request_quit(void);
int bp_loop_poll(int timeout_ms);
int bp_loop_watch_fd(int fd, uint32_t events);
void bp_loop_unwatch_fd(int fd);

uint64_t bp_now_ns(void);

#endif
