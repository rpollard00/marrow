#ifndef BLOODPIE_WIDGET_MEMFD_H
#define BLOODPIE_WIDGET_MEMFD_H

#include <stdalign.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// Wire protocol magic ("BPWF") and version
#define BP_WIDGET_MAGIC           0x42505746u
#define BP_WIDGET_VERSION         1u
#define BP_WIDGET_BUFFERS         2u

// Hard host-side safety caps per widget frame
#define BP_WIDGET_MAX_CLIPS       1024u
#define BP_WIDGET_MAX_RECTS       4096u
#define BP_WIDGET_MAX_GLYPHS      8192u
#define BP_WIDGET_MAX_LINES       2048u
#define BP_WIDGET_MAX_IMAGES      256u
#define BP_WIDGET_MAX_DIM         16384u
#define BP_WIDGET_MIN_SCALE120    60u
#define BP_WIDGET_MAX_SCALE120    1200u
#define BP_WIDGET_MAX_MEMFD_BYTES (16u * 1024u * 1024u)

// Vulkan host ABI flags (aligned with pkg/ribo_host/host_internal.h)
#define BP_WIDGET_NO_CLIP         0xFFFFFFFFu
#define BP_WIDGET_MAX_DRAW_BAND   255u
#define BP_WIDGET_MAX_HOST_IMAGES 256u
#define BP_WIDGET_IMAGE_EXTERNAL  0x80000000u

#define BP_WIDGET_FLAG_OVERLAY    4u
#define BP_WIDGET_FLAG_CLIP_INDEX 32u
#define BP_WIDGET_FLAG_BAND_SHIFT 8u
#define BP_WIDGET_FLAG_BAND_MASK  0xFF00u

#define BP_WIDGET_IMAGE_FLAG_PREMUL_SRGB 0x40u
#define BP_WIDGET_IMAGE_FLAG_OPAQUE_XRGB 0x80u

// Validation error codes
#define BP_WVAL_OK                   0
#define BP_WVAL_ERR_NULL_OR_SHORT    1
#define BP_WVAL_ERR_BAD_MAGIC        2
#define BP_WVAL_ERR_BAD_VERSION      3
#define BP_WVAL_ERR_BAD_DIMS         4
#define BP_WVAL_ERR_BAD_SCALE        5
#define BP_WVAL_ERR_BAD_TOTAL_SIZE   6
#define BP_WVAL_ERR_NO_FRAME         7
#define BP_WVAL_ERR_BAD_ACTIVE_BUF   8
#define BP_WVAL_ERR_MISALIGNED       9
#define BP_WVAL_ERR_OVERFLOW         10
#define BP_WVAL_ERR_OOB              11
#define BP_WVAL_ERR_COUNT_LIMIT      12
#define BP_WVAL_ERR_BAD_CLIP_INDEX   13
#define BP_WVAL_ERR_NONFINITE        14
#define BP_WVAL_ERR_OVERLAP_SECTION  15
#define BP_WVAL_ERR_RESERVED_NONZERO 16
#define BP_WVAL_ERR_OUT_CAP          17

// Sandbox status bitmask flags
#define BP_SANDBOX_NO_NEW_PRIVS        (1u << 0)
#define BP_SANDBOX_RLIMIT_AS           (1u << 1)
#define BP_SANDBOX_LANDLOCK            (1u << 2)
#define BP_SANDBOX_SECCOMP             (1u << 3)
#define BP_SANDBOX_LANDLOCK_UNAVAIL    (1u << 4)

// POD Vulkan instance records matching pkg/ribo_host/host_internal.h byte-for-byte
typedef struct BpWidgetClipRect {
    alignas(16) float rect[4];   // x, y, w, h
    float radii[4];              // tl, tr, br, bl
} BpWidgetClipRect;
static_assert(sizeof(BpWidgetClipRect) == 32, "BpWidgetClipRect size must match BpClipRect");
static_assert(alignof(BpWidgetClipRect) == 16, "BpWidgetClipRect align must match BpClipRect");

typedef struct BpWidgetRectInst {
    alignas(16) float rect[4];
    float clip[4];
    uint32_t kind;
    uint32_t flags;
    uint16_t radii[4];
    uint16_t border[4];
    uint16_t fill[4];
    uint16_t second_ink[4];
    uint16_t shadow[4];
} BpWidgetRectInst;
static_assert(sizeof(BpWidgetRectInst) == 80, "BpWidgetRectInst size must match BpQuadInst");
static_assert(alignof(BpWidgetRectInst) == 16, "BpWidgetRectInst align must match BpQuadInst");

typedef struct BpWidgetGlyphInst {
    alignas(8) float pos[2];
    uint16_t color[4];
    uint16_t size[2];
    uint16_t uv_pos[2];
    uint16_t uv_size[2];
    uint32_t clip_ix;
} BpWidgetGlyphInst;
static_assert(sizeof(BpWidgetGlyphInst) == 32, "BpWidgetGlyphInst size must match BpGlyphInst");
static_assert(alignof(BpWidgetGlyphInst) == 8, "BpWidgetGlyphInst align must match BpGlyphInst");

typedef struct BpWidgetLineInst {
    alignas(16) float ctrl[4];
    float end_w[4];
    uint16_t arc[4];
    uint16_t ink[4];
    uint32_t meta[4]; // [0]=clip_ix, [1]=duty, [2]=flags, [3]=kind (2=arc)
} BpWidgetLineInst;
static_assert(sizeof(BpWidgetLineInst) == 64, "BpWidgetLineInst size must match BpStrokeInst");
static_assert(alignof(BpWidgetLineInst) == 16, "BpWidgetLineInst align must match BpStrokeInst");

typedef struct BpWidgetImageInst {
    alignas(16) float rect[4];
    float clip[4];
    float uv[4];
    uint16_t tint[4];
    uint32_t image;
    uint32_t flags;
} BpWidgetImageInst;
static_assert(sizeof(BpWidgetImageInst) == 64, "BpWidgetImageInst size must match BpImageInst");
static_assert(alignof(BpWidgetImageInst) == 16, "BpWidgetImageInst align must match BpImageInst");

typedef struct WidgetBufferDesc {
    uint32_t clips_off;
    uint32_t clips_count;
    uint32_t rects_off;
    uint32_t rects_count;
    uint32_t glyphs_off;
    uint32_t glyphs_count;
    uint32_t lines_off;
    uint32_t lines_count;
    uint32_t images_off;
    uint32_t images_count;
    uint32_t flags;
    uint32_t reserved[5];
} WidgetBufferDesc;
static_assert(sizeof(WidgetBufferDesc) == 64, "WidgetBufferDesc size");

typedef struct WidgetMemfdHeader {
    alignas(64) uint32_t magic;
    uint32_t version;
    _Atomic uint64_t seq;
    uint32_t width;
    uint32_t height;
    uint32_t scale120;
    uint32_t active_buf;
    uint64_t total_size;
    uint32_t reserved[6];
    WidgetBufferDesc bufs[BP_WIDGET_BUFFERS];
} WidgetMemfdHeader;
static_assert(sizeof(WidgetMemfdHeader) == 192, "WidgetMemfdHeader size");
static_assert(alignof(WidgetMemfdHeader) == 64, "WidgetMemfdHeader align");

typedef struct BpWidgetValidatedStats {
    uint64_t seq;
    uint32_t width;
    uint32_t height;
    uint32_t scale120;
    uint32_t clips_count;
    uint32_t rects_count;
    uint32_t glyphs_count;
    uint32_t lines_count;
    uint32_t images_count;
    uint32_t flags_stripped;
    uint32_t clips_intersected;
    uint32_t host_clip_slot;
} BpWidgetValidatedStats;

typedef struct BpWidgetSandboxReport {
    uint32_t status_mask;
    int32_t apply_rc;
    int32_t no_new_privs;
    int32_t rlimit_oom_errno;
    int32_t socket_errno;
    int32_t connect_errno;
    int32_t execve_errno;
    int32_t ptrace_errno;
    int32_t mount_errno;
    int32_t landlock_write_errno;
    int32_t landlock_abi;
    int32_t safe_syscalls_ok;
} BpWidgetSandboxReport;

// Memfd creation, sealing, mapping, and double-buffer publish/read
int32_t bp_widget_memfd_create(
    uint32_t width,
    uint32_t height,
    uint32_t scale120,
    uint32_t max_clips,
    uint32_t max_rects,
    uint32_t max_glyphs,
    uint32_t max_lines,
    uint32_t max_images,
    uint64_t *out_total_size
);

int32_t bp_widget_memfd_create_unsealed(uint64_t size);
int32_t bp_widget_memfd_get_seals(int32_t fd);
void bp_widget_memfd_close_fd(int32_t fd);

uint64_t bp_widget_memfd_map_rw(int32_t fd, uint64_t size);
uint64_t bp_widget_memfd_map_ro(int32_t fd, uint64_t size);
void bp_widget_memfd_unmap(uint64_t handle);

uint64_t bp_widget_memfd_read_seq(uint64_t handle);
uint64_t bp_widget_memfd_size(uint64_t handle);

uint64_t bp_widget_memfd_publish(
    uint64_t rw_handle,
    const uint8_t *clips, uint64_t clips_bytes,
    const uint8_t *rects, uint64_t rects_bytes,
    const uint8_t *glyphs, uint64_t glyphs_bytes,
    const uint8_t *lines, uint64_t lines_bytes,
    const uint8_t *images, uint64_t images_bytes
);

// Host-side strict validator on raw byte buffer (used by host reader & fuzzer)
int32_t bp_widget_validate_memfd(
    const uint8_t *buf, size_t len,
    uint32_t max_w, uint32_t max_h,
    float wx, float wy,
    float host_clip_x, float host_clip_y, float host_clip_w, float host_clip_h,
    uint32_t allow_overlay,
    uint32_t allow_external_images,
    uint32_t max_draw_band,
    uint8_t *out_clips, uint64_t out_clips_bytes_cap,
    uint8_t *out_rects, uint64_t out_rects_bytes_cap,
    uint8_t *out_glyphs, uint64_t out_glyphs_bytes_cap,
    uint8_t *out_lines, uint64_t out_lines_bytes_cap,
    uint8_t *out_images, uint64_t out_images_bytes_cap,
    uint64_t *out_stats_12
);

// Host-side tear-free copy + validate from read-only mapped memfd handle
int32_t bp_widget_validate_mapped_ro(
    uint64_t ro_handle,
    uint32_t max_w, uint32_t max_h,
    float wx, float wy,
    float host_clip_x, float host_clip_y, float host_clip_w, float host_clip_h,
    uint32_t allow_overlay,
    uint32_t allow_external_images,
    uint32_t max_draw_band,
    uint8_t *out_clips, uint64_t out_clips_bytes_cap,
    uint8_t *out_rects, uint64_t out_rects_bytes_cap,
    uint8_t *out_glyphs, uint64_t out_glyphs_bytes_cap,
    uint8_t *out_lines, uint64_t out_lines_bytes_cap,
    uint8_t *out_images, uint64_t out_images_bytes_cap,
    uint64_t *out_stats_12
);

// Copy raw bytes of a mapped memfd (for testing/fuzz seed extraction)
uint64_t bp_widget_memfd_copy_bytes(uint64_t handle, uint8_t *dst, uint64_t dst_cap);

// Linux widget sandbox (PR_SET_NO_NEW_PRIVS + RLIMIT_AS + Landlock v1..v5 + seccomp-bpf)
int32_t bp_widget_apply_sandbox(uint64_t rlimit_as_bytes, const char *ro_dir, uint32_t *out_status_mask, int exec_fd);

int32_t bp_widget_launch(const char *binary, const char *folder, const char *socket_env,
                         const char *widget_env, const char *worker_env, int32_t *output);
int32_t bp_widget_read(int32_t fd, uint8_t *dst, uint64_t cap, int32_t timeout_ms);
int32_t bp_widget_reap(int32_t pid, int32_t stop);

// Forked child verification harness for sandbox isolation
int32_t bp_widget_sandbox_selftest(
    uint64_t rlimit_as_bytes,
    const uint8_t *ro_dir, uint64_t ro_dir_len,
    int32_t *out_report_12
);

#ifdef __cplusplus
}
#endif

#endif
