#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif

#include "widget_memfd.h"

#include <errno.h>
#include <fcntl.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/landlock.h>
#include <linux/openat2.h>
#include <poll.h>
#include <signal.h>
#include <linux/seccomp.h>
#include <math.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/mount.h>
#include <sys/prctl.h>
#include <sys/ptrace.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

typedef struct BpWidgetMapping {
    void *base;
    uint64_t size;
    bool writable;
    // Per-slot capacity layout for writers
    uint32_t slot_clips_off[2];
    uint32_t slot_rects_off[2];
    uint32_t slot_glyphs_off[2];
    uint32_t slot_lines_off[2];
    uint32_t slot_images_off[2];
    uint32_t max_clips;
    uint32_t max_rects;
    uint32_t max_glyphs;
    uint32_t max_lines;
    uint32_t max_images;
} BpWidgetMapping;

static inline uint64_t align_up_u64(uint64_t v, uint64_t a) {
    return (v + (a - 1u)) & ~(a - 1u);
}

static inline bool is_finite_f32(float v) {
    return isfinite(v) != 0;
}

static inline bool check_rect_finite_nonneg(const float r[4]) {
    return is_finite_f32(r[0]) && is_finite_f32(r[1]) &&
           is_finite_f32(r[2]) && is_finite_f32(r[3]) &&
           r[2] >= 0.0f && r[3] >= 0.0f;
}

static inline void intersect_clip_rect(
    const float src[4],
    float wx, float wy,
    float hx, float hy, float hw, float hh,
    float dst[4]
) {
    float ax0 = src[0] + wx;
    float ay0 = src[1] + wy;
    float ax1 = ax0 + src[2];
    float ay1 = ay0 + src[3];
    float bx0 = hx;
    float by0 = hy;
    float bx1 = hx + hw;
    float by1 = hy + hh;

    float x0 = ax0 > bx0 ? ax0 : bx0;
    float y0 = ay0 > by0 ? ay0 : by0;
    float x1 = ax1 < bx1 ? ax1 : bx1;
    float y1 = ay1 < by1 ? ay1 : by1;
    float iw = x1 > x0 ? (x1 - x0) : 0.0f;
    float ih = y1 > y0 ? (y1 - y0) : 0.0f;

    dst[0] = x0;
    dst[1] = y0;
    dst[2] = iw;
    dst[3] = ih;
}

static bool compute_layout(
    uint32_t max_clips,
    uint32_t max_rects,
    uint32_t max_glyphs,
    uint32_t max_lines,
    uint32_t max_images,
    uint32_t slot_clips_off[2],
    uint32_t slot_rects_off[2],
    uint32_t slot_glyphs_off[2],
    uint32_t slot_lines_off[2],
    uint32_t slot_images_off[2],
    uint64_t *out_total
) {
    if (max_clips > BP_WIDGET_MAX_CLIPS ||
        max_rects > BP_WIDGET_MAX_RECTS ||
        max_glyphs > BP_WIDGET_MAX_GLYPHS ||
        max_lines > BP_WIDGET_MAX_LINES ||
        max_images > BP_WIDGET_MAX_IMAGES) {
        return false;
    }

    uint64_t off = align_up_u64(sizeof(WidgetMemfdHeader), 64u);
    for (int s = 0; s < 2; s++) {
        off = align_up_u64(off, 16u);
        slot_clips_off[s] = (uint32_t)off;
        off += (uint64_t)max_clips * sizeof(BpWidgetClipRect);

        off = align_up_u64(off, 16u);
        slot_rects_off[s] = (uint32_t)off;
        off += (uint64_t)max_rects * sizeof(BpWidgetRectInst);

        off = align_up_u64(off, 8u);
        slot_glyphs_off[s] = (uint32_t)off;
        off += (uint64_t)max_glyphs * sizeof(BpWidgetGlyphInst);

        off = align_up_u64(off, 16u);
        slot_lines_off[s] = (uint32_t)off;
        off += (uint64_t)max_lines * sizeof(BpWidgetLineInst);

        off = align_up_u64(off, 16u);
        slot_images_off[s] = (uint32_t)off;
        off += (uint64_t)max_images * sizeof(BpWidgetImageInst);

        off = align_up_u64(off, 64u);
        if (off > BP_WIDGET_MAX_MEMFD_BYTES) return false;
    }

    *out_total = off;
    return true;
}

// ---------------------------------------------------------------------------
// memfd lifecycle & double-buffer publish/read
// ---------------------------------------------------------------------------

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
) {
    if (width == 0u || height == 0u || width > BP_WIDGET_MAX_DIM || height > BP_WIDGET_MAX_DIM) {
        return -EINVAL;
    }
    if (scale120 < BP_WIDGET_MIN_SCALE120 || scale120 > BP_WIDGET_MAX_SCALE120) {
        return -EINVAL;
    }

    uint32_t sc[2], sr[2], sg[2], sl[2], si[2];
    uint64_t total_size = 0;
    if (!compute_layout(max_clips, max_rects, max_glyphs, max_lines, max_images,
                        sc, sr, sg, sl, si, &total_size)) {
        return -EINVAL;
    }

    int fd = memfd_create("bloodpie-widget", MFD_CLOEXEC | MFD_ALLOW_SEALING);
    if (fd < 0) return -errno;

    if (ftruncate(fd, (off_t)total_size) != 0) {
        int e = errno;
        close(fd);
        return -e;
    }

    void *map = mmap(NULL, (size_t)total_size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (map == MAP_FAILED) {
        int e = errno;
        close(fd);
        return -e;
    }

    memset(map, 0, (size_t)total_size);
    WidgetMemfdHeader *hdr = (WidgetMemfdHeader *)map;
    hdr->magic = BP_WIDGET_MAGIC;
    hdr->version = BP_WIDGET_VERSION;
    atomic_init(&hdr->seq, 0u);
    hdr->width = width;
    hdr->height = height;
    hdr->scale120 = scale120;
    hdr->active_buf = 0u;
    hdr->total_size = total_size;
    for (int s = 0; s < 2; s++) {
        hdr->bufs[s].clips_off = sc[s];
        hdr->bufs[s].rects_off = sr[s];
        hdr->bufs[s].glyphs_off = sg[s];
        hdr->bufs[s].lines_off = sl[s];
        hdr->bufs[s].images_off = si[s];
    }

    munmap(map, (size_t)total_size);

    int seals = F_SEAL_SHRINK | F_SEAL_GROW | F_SEAL_SEAL;
    if (fcntl(fd, F_ADD_SEALS, seals) != 0) {
        int e = errno;
        close(fd);
        return -e;
    }

    if (out_total_size) *out_total_size = total_size;
    return (int32_t)fd;
}

int32_t bp_widget_memfd_create_unsealed(uint64_t size) {
    if (size < sizeof(WidgetMemfdHeader) || size > BP_WIDGET_MAX_MEMFD_BYTES) return -EINVAL;
    int fd = memfd_create("bloodpie-widget-unsealed", MFD_CLOEXEC | MFD_ALLOW_SEALING);
    if (fd < 0) return -errno;
    if (ftruncate(fd, (off_t)size) != 0) {
        int e = errno;
        close(fd);
        return -e;
    }
    return (int32_t)fd;
}

int32_t bp_widget_memfd_get_seals(int32_t fd) {
    if (fd < 0) return -EBADF;
    int seals = fcntl(fd, F_GET_SEALS);
    if (seals < 0) return -errno;
    return (int32_t)seals;
}

void bp_widget_memfd_close_fd(int32_t fd) {
    if (fd >= 0) close(fd);
}

static bool infer_slot_capacities(const WidgetMemfdHeader *hdr, BpWidgetMapping *m) {
    // Reconstruct per-slot offsets and capacities from the sealed header layout
    uint64_t total = hdr->total_size;
    for (int s = 0; s < 2; s++) {
        m->slot_clips_off[s] = hdr->bufs[s].clips_off;
        m->slot_rects_off[s] = hdr->bufs[s].rects_off;
        m->slot_glyphs_off[s] = hdr->bufs[s].glyphs_off;
        m->slot_lines_off[s] = hdr->bufs[s].lines_off;
        m->slot_images_off[s] = hdr->bufs[s].images_off;
    }
    uint64_t slot0_end = m->slot_clips_off[1];
    if (slot0_end < m->slot_images_off[0] || total < m->slot_images_off[1]) return false;

    if (m->slot_rects_off[0] < m->slot_clips_off[0] ||
        m->slot_glyphs_off[0] < m->slot_rects_off[0] ||
        m->slot_lines_off[0] < m->slot_glyphs_off[0] ||
        m->slot_images_off[0] < m->slot_lines_off[0]) {
        return false;
    }

    m->max_clips = (uint32_t)((m->slot_rects_off[0] - m->slot_clips_off[0]) / sizeof(BpWidgetClipRect));
    m->max_rects = (uint32_t)((m->slot_glyphs_off[0] - m->slot_rects_off[0]) / sizeof(BpWidgetRectInst));
    m->max_glyphs = (uint32_t)((m->slot_lines_off[0] - m->slot_glyphs_off[0]) / sizeof(BpWidgetGlyphInst));
    m->max_lines = (uint32_t)((m->slot_images_off[0] - m->slot_lines_off[0]) / sizeof(BpWidgetLineInst));
    m->max_images = (uint32_t)((slot0_end - m->slot_images_off[0]) / sizeof(BpWidgetImageInst));
    return true;
}

uint64_t bp_widget_memfd_map_rw(int32_t fd, uint64_t size) {
    if (fd < 0 || size < sizeof(WidgetMemfdHeader) || size > BP_WIDGET_MAX_MEMFD_BYTES) return 0u;
    struct stat st;
    if (fstat(fd, &st) != 0 || (uint64_t)st.st_size < size) return 0u;

    void *base = mmap(NULL, (size_t)size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (base == MAP_FAILED) return 0u;

    BpWidgetMapping *m = calloc(1u, sizeof(*m));
    if (!m) {
        munmap(base, (size_t)size);
        return 0u;
    }
    m->base = base;
    m->size = size;
    m->writable = true;

    WidgetMemfdHeader hdr;
    memcpy(&hdr, base, sizeof(hdr));
    if (hdr.magic != BP_WIDGET_MAGIC || hdr.version != BP_WIDGET_VERSION ||
        hdr.total_size != size || !infer_slot_capacities(&hdr, m)) {
        munmap(base, (size_t)size);
        free(m);
        return 0u;
    }
    return (uint64_t)(uintptr_t)m;
}

uint64_t bp_widget_memfd_map_ro(int32_t fd, uint64_t size) {
    if (fd < 0 || size < sizeof(WidgetMemfdHeader) || size > BP_WIDGET_MAX_MEMFD_BYTES) return 0u;

    // Host safety rule: refuse to mmap any widget memfd lacking F_SEAL_SHRINK (prevents SIGBUS)
    int seals = fcntl(fd, F_GET_SEALS);
    if (seals < 0 || (seals & F_SEAL_SHRINK) == 0) return 0u;

    struct stat st;
    if (fstat(fd, &st) != 0 || (uint64_t)st.st_size < size) return 0u;

    void *base = mmap(NULL, (size_t)size, PROT_READ, MAP_SHARED, fd, 0);
    if (base == MAP_FAILED) return 0u;

    BpWidgetMapping *m = calloc(1u, sizeof(*m));
    if (!m) {
        munmap(base, (size_t)size);
        return 0u;
    }
    m->base = base;
    m->size = size;
    m->writable = false;
    return (uint64_t)(uintptr_t)m;
}

void bp_widget_memfd_unmap(uint64_t handle) {
    if (handle == 0u) return;
    BpWidgetMapping *m = (BpWidgetMapping *)(uintptr_t)handle;
    if (m->base && m->size > 0u) {
        munmap(m->base, (size_t)m->size);
    }
    free(m);
}

uint64_t bp_widget_memfd_read_seq(uint64_t handle) {
    if (handle == 0u) return 0u;
    const BpWidgetMapping *m = (const BpWidgetMapping *)(uintptr_t)handle;
    if (!m->base || m->size < sizeof(WidgetMemfdHeader)) return 0u;
    const WidgetMemfdHeader *hdr = (const WidgetMemfdHeader *)m->base;
    return atomic_load_explicit(&hdr->seq, memory_order_acquire);
}

uint64_t bp_widget_memfd_size(uint64_t handle) {
    if (handle == 0u) return 0u;
    const BpWidgetMapping *m = (const BpWidgetMapping *)(uintptr_t)handle;
    return m->size;
}

uint64_t bp_widget_memfd_copy_bytes(uint64_t handle, uint8_t *dst, uint64_t dst_cap) {
    if (handle == 0u || !dst) return 0u;
    const BpWidgetMapping *m = (const BpWidgetMapping *)(uintptr_t)handle;
    if (!m->base || dst_cap < m->size) return 0u;
    memcpy(dst, m->base, (size_t)m->size);
    return m->size;
}

uint64_t bp_widget_memfd_publish(
    uint64_t rw_handle,
    const uint8_t *clips, uint64_t clips_bytes,
    const uint8_t *rects, uint64_t rects_bytes,
    const uint8_t *glyphs, uint64_t glyphs_bytes,
    const uint8_t *lines, uint64_t lines_bytes,
    const uint8_t *images, uint64_t images_bytes
) {
    if (rw_handle == 0u) return 0u;
    BpWidgetMapping *m = (BpWidgetMapping *)(uintptr_t)rw_handle;
    if (!m->writable || !m->base || m->size < sizeof(WidgetMemfdHeader)) return 0u;

    if ((clips_bytes % sizeof(BpWidgetClipRect)) != 0u ||
        (rects_bytes % sizeof(BpWidgetRectInst)) != 0u ||
        (glyphs_bytes % sizeof(BpWidgetGlyphInst)) != 0u ||
        (lines_bytes % sizeof(BpWidgetLineInst)) != 0u ||
        (images_bytes % sizeof(BpWidgetImageInst)) != 0u) {
        return 0u;
    }

    uint64_t n_clips = clips_bytes / sizeof(BpWidgetClipRect);
    uint64_t n_rects = rects_bytes / sizeof(BpWidgetRectInst);
    uint64_t n_glyphs = glyphs_bytes / sizeof(BpWidgetGlyphInst);
    uint64_t n_lines = lines_bytes / sizeof(BpWidgetLineInst);
    uint64_t n_images = images_bytes / sizeof(BpWidgetImageInst);

    if (n_clips > m->max_clips || n_rects > m->max_rects ||
        n_glyphs > m->max_glyphs || n_lines > m->max_lines || n_images > m->max_images) {
        return 0u;
    }
    if ((n_clips > 0u && !clips) || (n_rects > 0u && !rects) ||
        (n_glyphs > 0u && !glyphs) || (n_lines > 0u && !lines) || (n_images > 0u && !images)) {
        return 0u;
    }

    WidgetMemfdHeader *hdr = (WidgetMemfdHeader *)m->base;
    uint64_t cur_seq = atomic_load_explicit(&hdr->seq, memory_order_relaxed);
    uint32_t back = (uint32_t)(cur_seq & 1u);
    uint8_t *raw = (uint8_t *)m->base;

    if (clips_bytes > 0u) memcpy(raw + m->slot_clips_off[back], clips, (size_t)clips_bytes);
    if (rects_bytes > 0u) memcpy(raw + m->slot_rects_off[back], rects, (size_t)rects_bytes);
    if (glyphs_bytes > 0u) memcpy(raw + m->slot_glyphs_off[back], glyphs, (size_t)glyphs_bytes);
    if (lines_bytes > 0u) memcpy(raw + m->slot_lines_off[back], lines, (size_t)lines_bytes);
    if (images_bytes > 0u) memcpy(raw + m->slot_images_off[back], images, (size_t)images_bytes);

    WidgetBufferDesc *desc = &hdr->bufs[back];
    desc->clips_off = m->slot_clips_off[back];
    desc->clips_count = (uint32_t)n_clips;
    desc->rects_off = m->slot_rects_off[back];
    desc->rects_count = (uint32_t)n_rects;
    desc->glyphs_off = m->slot_glyphs_off[back];
    desc->glyphs_count = (uint32_t)n_glyphs;
    desc->lines_off = m->slot_lines_off[back];
    desc->lines_count = (uint32_t)n_lines;
    desc->images_off = m->slot_images_off[back];
    desc->images_count = (uint32_t)n_images;
    desc->flags = 0u;
    memset(desc->reserved, 0, sizeof(desc->reserved));

    atomic_thread_fence(memory_order_release);
    hdr->active_buf = back;
    uint64_t next_seq = cur_seq + 1u;
    atomic_store_explicit(&hdr->seq, next_seq, memory_order_release);
    return next_seq;
}

// ---------------------------------------------------------------------------
// Strict Zero-Trust Host Validator
// ---------------------------------------------------------------------------

typedef struct SectionSpan {
    uint64_t start;
    uint64_t end;
    bool non_empty;
} SectionSpan;

static int32_t validate_section_bounds(
    uint32_t off,
    uint32_t count,
    uint32_t max_count,
    uint64_t elem_size,
    uint64_t req_align,
    uint64_t total_size,
    SectionSpan *out_span
) {
    out_span->start = 0u;
    out_span->end = 0u;
    out_span->non_empty = false;

    if (count > max_count) return BP_WVAL_ERR_COUNT_LIMIT;
    if (count == 0u) {
        if (off != 0u) {
            if ((off % req_align) != 0u) return BP_WVAL_ERR_MISALIGNED;
            if ((uint64_t)off > total_size) return BP_WVAL_ERR_OOB;
        }
        return BP_WVAL_OK;
    }

    if ((uint64_t)off < sizeof(WidgetMemfdHeader)) return BP_WVAL_ERR_OOB;
    if (((uint64_t)off % req_align) != 0u) return BP_WVAL_ERR_MISALIGNED;

    if (elem_size != 0u && (uint64_t)count > (UINT64_MAX / elem_size)) return BP_WVAL_ERR_OVERFLOW;
    uint64_t bytes = (uint64_t)count * elem_size;
    if ((uint64_t)off > UINT64_MAX - bytes) return BP_WVAL_ERR_OVERFLOW;
    uint64_t end = (uint64_t)off + bytes;
    if (end > total_size) return BP_WVAL_ERR_OOB;

    out_span->start = (uint64_t)off;
    out_span->end = end;
    out_span->non_empty = true;
    return BP_WVAL_OK;
}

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
) {
    if (out_stats_12) memset(out_stats_12, 0, 12u * sizeof(uint64_t));
    if (!buf || len < sizeof(WidgetMemfdHeader)) return BP_WVAL_ERR_NULL_OR_SHORT;
    if (len > BP_WIDGET_MAX_MEMFD_BYTES) return BP_WVAL_ERR_BAD_TOTAL_SIZE;

    if (!is_finite_f32(wx) || !is_finite_f32(wy) ||
        !is_finite_f32(host_clip_x) || !is_finite_f32(host_clip_y) ||
        !is_finite_f32(host_clip_w) || !is_finite_f32(host_clip_h) ||
        host_clip_w < 0.0f || host_clip_h < 0.0f) {
        return BP_WVAL_ERR_NONFINITE;
    }

    WidgetMemfdHeader hdr;
    memcpy(&hdr, buf, sizeof(hdr));

    if (hdr.magic != BP_WIDGET_MAGIC) return BP_WVAL_ERR_BAD_MAGIC;
    if (hdr.version != BP_WIDGET_VERSION) return BP_WVAL_ERR_BAD_VERSION;

    uint32_t eff_max_w = (max_w == 0u || max_w > BP_WIDGET_MAX_DIM) ? BP_WIDGET_MAX_DIM : max_w;
    uint32_t eff_max_h = (max_h == 0u || max_h > BP_WIDGET_MAX_DIM) ? BP_WIDGET_MAX_DIM : max_h;
    if (hdr.width == 0u || hdr.height == 0u || hdr.width > eff_max_w || hdr.height > eff_max_h) {
        return BP_WVAL_ERR_BAD_DIMS;
    }
    if (hdr.scale120 < BP_WIDGET_MIN_SCALE120 || hdr.scale120 > BP_WIDGET_MAX_SCALE120) {
        return BP_WVAL_ERR_BAD_SCALE;
    }
    if (hdr.total_size < sizeof(WidgetMemfdHeader) || hdr.total_size > (uint64_t)len ||
        hdr.total_size > BP_WIDGET_MAX_MEMFD_BYTES) {
        return BP_WVAL_ERR_BAD_TOTAL_SIZE;
    }
    for (int i = 0; i < 6; i++) {
        if (hdr.reserved[i] != 0u) return BP_WVAL_ERR_RESERVED_NONZERO;
    }

    uint64_t seq = atomic_load_explicit(&hdr.seq, memory_order_relaxed);
    if (seq == 0u) return BP_WVAL_ERR_NO_FRAME;
    if (hdr.active_buf > 1u || hdr.active_buf != (uint32_t)((seq - 1u) & 1u)) {
        return BP_WVAL_ERR_BAD_ACTIVE_BUF;
    }

    const WidgetBufferDesc *d = &hdr.bufs[hdr.active_buf];
    for (int i = 0; i < 5; i++) {
        if (d->reserved[i] != 0u) return BP_WVAL_ERR_RESERVED_NONZERO;
    }

    SectionSpan spans[5];
    int32_t rc = validate_section_bounds(d->clips_off, d->clips_count, BP_WIDGET_MAX_CLIPS,
                                         sizeof(BpWidgetClipRect), alignof(BpWidgetClipRect),
                                         hdr.total_size, &spans[0]);
    if (rc != BP_WVAL_OK) return rc;
    rc = validate_section_bounds(d->rects_off, d->rects_count, BP_WIDGET_MAX_RECTS,
                                 sizeof(BpWidgetRectInst), alignof(BpWidgetRectInst),
                                 hdr.total_size, &spans[1]);
    if (rc != BP_WVAL_OK) return rc;
    rc = validate_section_bounds(d->glyphs_off, d->glyphs_count, BP_WIDGET_MAX_GLYPHS,
                                 sizeof(BpWidgetGlyphInst), alignof(BpWidgetGlyphInst),
                                 hdr.total_size, &spans[2]);
    if (rc != BP_WVAL_OK) return rc;
    rc = validate_section_bounds(d->lines_off, d->lines_count, BP_WIDGET_MAX_LINES,
                                 sizeof(BpWidgetLineInst), alignof(BpWidgetLineInst),
                                 hdr.total_size, &spans[3]);
    if (rc != BP_WVAL_OK) return rc;
    rc = validate_section_bounds(d->images_off, d->images_count, BP_WIDGET_MAX_IMAGES,
                                 sizeof(BpWidgetImageInst), alignof(BpWidgetImageInst),
                                 hdr.total_size, &spans[4]);
    if (rc != BP_WVAL_OK) return rc;

    // Pairwise non-overlap check across all 5 sections
    for (int i = 0; i < 5; i++) {
        if (!spans[i].non_empty) continue;
        for (int j = i + 1; j < 5; j++) {
            if (!spans[j].non_empty) continue;
            if (spans[i].start < spans[j].end && spans[j].start < spans[i].end) {
                return BP_WVAL_ERR_OVERLAP_SECTION;
            }
        }
    }

    // Reserve slot `d->clips_count` for C_host so NO_CLIP primitives bind cleanly to C_host
    uint32_t host_clip_slot = d->clips_count;
    uint32_t out_clips_total = d->clips_count + 1u;

    // Treat cap == 0 as check-only mode (do not write output slice when caller passes empty slice)
    bool write_clips = (out_clips != NULL && out_clips_bytes_cap > 0u);
    bool write_rects = (out_rects != NULL && out_rects_bytes_cap > 0u);
    bool write_glyphs = (out_glyphs != NULL && out_glyphs_bytes_cap > 0u);
    bool write_lines = (out_lines != NULL && out_lines_bytes_cap > 0u);
    bool write_images = (out_images != NULL && out_images_bytes_cap > 0u);

    if (write_clips && out_clips_bytes_cap < (uint64_t)out_clips_total * sizeof(BpWidgetClipRect)) {
        return BP_WVAL_ERR_OUT_CAP;
    }
    if (write_rects && out_rects_bytes_cap < (uint64_t)d->rects_count * sizeof(BpWidgetRectInst)) {
        return BP_WVAL_ERR_OUT_CAP;
    }
    if (write_glyphs && out_glyphs_bytes_cap < (uint64_t)d->glyphs_count * sizeof(BpWidgetGlyphInst)) {
        return BP_WVAL_ERR_OUT_CAP;
    }
    if (write_lines && out_lines_bytes_cap < (uint64_t)d->lines_count * sizeof(BpWidgetLineInst)) {
        return BP_WVAL_ERR_OUT_CAP;
    }
    if (write_images && out_images_bytes_cap < (uint64_t)d->images_count * sizeof(BpWidgetImageInst)) {
        return BP_WVAL_ERR_OUT_CAP;
    }

    uint32_t band_cap = max_draw_band > BP_WIDGET_MAX_DRAW_BAND ? BP_WIDGET_MAX_DRAW_BAND : max_draw_band;
    uint32_t flags_stripped = 0u;
    uint32_t clips_intersected = 0u;

    // 1. Validate, translate +(wx, wy), and intersect all widget clips with C_host
    for (uint32_t i = 0u; i < d->clips_count; i++) {
        BpWidgetClipRect c;
        memcpy(&c, buf + d->clips_off + (size_t)i * sizeof(BpWidgetClipRect), sizeof(c));
        if (!check_rect_finite_nonneg(c.rect)) return BP_WVAL_ERR_NONFINITE;
        for (int k = 0; k < 4; k++) {
            if (!is_finite_f32(c.radii[k]) || c.radii[k] < 0.0f) return BP_WVAL_ERR_NONFINITE;
        }
        float out_r[4];
        intersect_clip_rect(c.rect, wx, wy, host_clip_x, host_clip_y, host_clip_w, host_clip_h, out_r);
        memcpy(c.rect, out_r, sizeof(out_r));
        clips_intersected++;
        if (write_clips) {
            memcpy(out_clips + (size_t)i * sizeof(BpWidgetClipRect), &c, sizeof(c));
        }
    }
    // Append C_host at host_clip_slot
    if (write_clips) {
        BpWidgetClipRect hc = {
            .rect = { host_clip_x, host_clip_y, host_clip_w, host_clip_h },
            .radii = { 0.0f, 0.0f, 0.0f, 0.0f },
        };
        memcpy(out_clips + (size_t)host_clip_slot * sizeof(BpWidgetClipRect), &hc, sizeof(hc));
    }

    // 2. Validate, translate, clip-check, and sanitize rects (quads)
    for (uint32_t i = 0u; i < d->rects_count; i++) {
        BpWidgetRectInst q;
        memcpy(&q, buf + d->rects_off + (size_t)i * sizeof(BpWidgetRectInst), sizeof(q));
        if (!check_rect_finite_nonneg(q.rect)) return BP_WVAL_ERR_NONFINITE;
        q.rect[0] += wx;
        q.rect[1] += wy;

        if ((q.flags & BP_WIDGET_FLAG_CLIP_INDEX) != 0u) {
            uint32_t cslot = q.flags >> 16u;
            if (cslot >= d->clips_count) return BP_WVAL_ERR_BAD_CLIP_INDEX;
        } else {
            if (!check_rect_finite_nonneg(q.clip)) return BP_WVAL_ERR_NONFINITE;
            float out_r[4];
            intersect_clip_rect(q.clip, wx, wy, host_clip_x, host_clip_y, host_clip_w, host_clip_h, out_r);
            memcpy(q.clip, out_r, sizeof(out_r));
            clips_intersected++;
        }

        if (!allow_overlay && (q.flags & BP_WIDGET_FLAG_OVERLAY) != 0u) {
            q.flags &= ~BP_WIDGET_FLAG_OVERLAY;
            flags_stripped++;
        }
        uint32_t band = (q.flags >> BP_WIDGET_FLAG_BAND_SHIFT) & BP_WIDGET_MAX_DRAW_BAND;
        if (band > band_cap) {
            q.flags = (q.flags & ~BP_WIDGET_FLAG_BAND_MASK) | (band_cap << BP_WIDGET_FLAG_BAND_SHIFT);
            flags_stripped++;
        }
        if (write_rects) {
            memcpy(out_rects + (size_t)i * sizeof(BpWidgetRectInst), &q, sizeof(q));
        }
    }

    // 3. Validate, translate, and clip-check glyphs
    for (uint32_t i = 0u; i < d->glyphs_count; i++) {
        BpWidgetGlyphInst g;
        memcpy(&g, buf + d->glyphs_off + (size_t)i * sizeof(BpWidgetGlyphInst), sizeof(g));
        if (!is_finite_f32(g.pos[0]) || !is_finite_f32(g.pos[1])) return BP_WVAL_ERR_NONFINITE;
        g.pos[0] += wx;
        g.pos[1] += wy;

        if (g.clip_ix == BP_WIDGET_NO_CLIP) {
            g.clip_ix = host_clip_slot;
            clips_intersected++;
        } else {
            uint32_t slot = g.clip_ix & 0xFFFFu;
            if (slot >= d->clips_count) return BP_WVAL_ERR_BAD_CLIP_INDEX;
        }
        if (write_glyphs) {
            memcpy(out_glyphs + (size_t)i * sizeof(BpWidgetGlyphInst), &g, sizeof(g));
        }
    }

    // 4. Validate, translate, clip-check, and sanitize lines (strokes)
    for (uint32_t i = 0u; i < d->lines_count; i++) {
        BpWidgetLineInst s;
        memcpy(&s, buf + d->lines_off + (size_t)i * sizeof(BpWidgetLineInst), sizeof(s));
        for (int k = 0; k < 4; k++) {
            if (!is_finite_f32(s.ctrl[k]) || !is_finite_f32(s.end_w[k])) return BP_WVAL_ERR_NONFINITE;
        }
        if (s.meta[3] == 2u) {
            // Arc: ctrl.xy is center; ctrl.zw are angles; end_w.x is radius
            s.ctrl[0] += wx;
            s.ctrl[1] += wy;
        } else {
            // Quadratic bezier / line segment: p0=ctrl.xy, p1=ctrl.zw, p2=end_w.xy
            s.ctrl[0] += wx;
            s.ctrl[1] += wy;
            s.ctrl[2] += wx;
            s.ctrl[3] += wy;
            s.end_w[0] += wx;
            s.end_w[1] += wy;
        }

        if (s.meta[0] == BP_WIDGET_NO_CLIP) {
            s.meta[0] = host_clip_slot;
            clips_intersected++;
        } else if (s.meta[0] >= d->clips_count) {
            return BP_WVAL_ERR_BAD_CLIP_INDEX;
        }

        if (!allow_overlay && (s.meta[2] & BP_WIDGET_FLAG_OVERLAY) != 0u) {
            s.meta[2] &= ~BP_WIDGET_FLAG_OVERLAY;
            flags_stripped++;
        }
        uint32_t band = (s.meta[2] >> BP_WIDGET_FLAG_BAND_SHIFT) & BP_WIDGET_MAX_DRAW_BAND;
        if (band > band_cap) {
            s.meta[2] = (s.meta[2] & ~BP_WIDGET_FLAG_BAND_MASK) | (band_cap << BP_WIDGET_FLAG_BAND_SHIFT);
            flags_stripped++;
        }
        if (write_lines) {
            memcpy(out_lines + (size_t)i * sizeof(BpWidgetLineInst), &s, sizeof(s));
        }
    }

    // 5. Validate, translate, clip-check, and strip unauthorized overlay / external image flags
    for (uint32_t i = 0u; i < d->images_count; i++) {
        BpWidgetImageInst img;
        memcpy(&img, buf + d->images_off + (size_t)i * sizeof(BpWidgetImageInst), sizeof(img));
        if (!check_rect_finite_nonneg(img.rect)) return BP_WVAL_ERR_NONFINITE;
        for (int k = 0; k < 4; k++) {
            if (!is_finite_f32(img.uv[k])) return BP_WVAL_ERR_NONFINITE;
        }
        img.rect[0] += wx;
        img.rect[1] += wy;

        if ((img.flags & BP_WIDGET_FLAG_CLIP_INDEX) != 0u) {
            uint32_t cslot = img.flags >> 16u;
            if (cslot >= d->clips_count) return BP_WVAL_ERR_BAD_CLIP_INDEX;
        } else {
            if (!check_rect_finite_nonneg(img.clip)) return BP_WVAL_ERR_NONFINITE;
            float out_r[4];
            intersect_clip_rect(img.clip, wx, wy, host_clip_x, host_clip_y, host_clip_w, host_clip_h, out_r);
            memcpy(img.clip, out_r, sizeof(out_r));
            clips_intersected++;
        }

        if (!allow_overlay && (img.flags & BP_WIDGET_FLAG_OVERLAY) != 0u) {
            img.flags &= ~BP_WIDGET_FLAG_OVERLAY;
            flags_stripped++;
        }
        uint32_t band = (img.flags >> BP_WIDGET_FLAG_BAND_SHIFT) & BP_WIDGET_MAX_DRAW_BAND;
        if (band > band_cap) {
            img.flags = (img.flags & ~BP_WIDGET_FLAG_BAND_MASK) | (band_cap << BP_WIDGET_FLAG_BAND_SHIFT);
            flags_stripped++;
        }
        if (!allow_external_images) {
            if ((img.image & BP_WIDGET_IMAGE_EXTERNAL) != 0u) {
                img.image &= ~BP_WIDGET_IMAGE_EXTERNAL;
                if (img.image >= BP_WIDGET_MAX_HOST_IMAGES) img.image = 0u;
                flags_stripped++;
            } else if (img.image >= BP_WIDGET_MAX_HOST_IMAGES) {
                img.image = 0u;
                flags_stripped++;
            }
            uint32_t ext_fmt_mask = BP_WIDGET_IMAGE_FLAG_PREMUL_SRGB | BP_WIDGET_IMAGE_FLAG_OPAQUE_XRGB;
            if ((img.flags & ext_fmt_mask) != 0u) {
                img.flags &= ~ext_fmt_mask;
                flags_stripped++;
            }
        }
        if (write_images) {
            memcpy(out_images + (size_t)i * sizeof(BpWidgetImageInst), &img, sizeof(img));
        }
    }

    if (out_stats_12) {
        out_stats_12[0] = seq;
        out_stats_12[1] = hdr.width;
        out_stats_12[2] = hdr.height;
        out_stats_12[3] = hdr.scale120;
        out_stats_12[4] = out_clips_total;
        out_stats_12[5] = d->rects_count;
        out_stats_12[6] = d->glyphs_count;
        out_stats_12[7] = d->lines_count;
        out_stats_12[8] = d->images_count;
        out_stats_12[9] = flags_stripped;
        out_stats_12[10] = clips_intersected;
        out_stats_12[11] = host_clip_slot;
    }
    return BP_WVAL_OK;
}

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
) {
    if (ro_handle == 0u) return BP_WVAL_ERR_NULL_OR_SHORT;
    const BpWidgetMapping *m = (const BpWidgetMapping *)(uintptr_t)ro_handle;
    if (!m->base || m->size < sizeof(WidgetMemfdHeader) || m->size > BP_WIDGET_MAX_MEMFD_BYTES) {
        return BP_WVAL_ERR_NULL_OR_SHORT;
    }

    // Copy out of shared memory into a host-private buffer to eliminate TOCTOU races
    uint8_t *snapshot = malloc((size_t)m->size);
    if (!snapshot) return BP_WVAL_ERR_OUT_CAP;

    const WidgetMemfdHeader *shared_hdr = (const WidgetMemfdHeader *)m->base;
    bool stable = false;
    for (int attempt = 0; attempt < 4; attempt++) {
        uint64_t seq_before = atomic_load_explicit(&shared_hdr->seq, memory_order_acquire);
        if (seq_before == 0u) {
            free(snapshot);
            return BP_WVAL_ERR_NO_FRAME;
        }
        memcpy(snapshot, m->base, (size_t)m->size);
        atomic_thread_fence(memory_order_acquire);
        uint64_t seq_after = atomic_load_explicit(&shared_hdr->seq, memory_order_acquire);
        if (seq_before == seq_after) {
            stable = true;
            break;
        }
    }
    if (!stable) {
        free(snapshot);
        return BP_WVAL_ERR_BAD_ACTIVE_BUF;
    }

    int32_t rc = bp_widget_validate_memfd(
        snapshot, (size_t)m->size,
        max_w, max_h,
        wx, wy,
        host_clip_x, host_clip_y, host_clip_w, host_clip_h,
        allow_overlay, allow_external_images, max_draw_band,
        out_clips, out_clips_bytes_cap,
        out_rects, out_rects_bytes_cap,
        out_glyphs, out_glyphs_bytes_cap,
        out_lines, out_lines_bytes_cap,
        out_images, out_images_bytes_cap,
        out_stats_12
    );
    free(snapshot);
    return rc;
}

// ---------------------------------------------------------------------------
// Linux Sandbox: PR_SET_NO_NEW_PRIVS + RLIMIT_AS + Landlock v1..v5 + seccomp-bpf
// ---------------------------------------------------------------------------

static int bp_landlock_probe_abi(void) {
    long abi = syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
    if (abi < 0) return -errno;
    return (int)abi;
}

static int bp_allow_fd(int rules, int fd, uint64_t rights) {
    struct landlock_path_beneath_attr rule = { .allowed_access = rights, .parent_fd = fd };
    return syscall(SYS_landlock_add_rule, rules, LANDLOCK_RULE_PATH_BENEATH, &rule, 0) ? -errno : 0;
}

static int bp_allow_path(int rules, const char *path, uint64_t rights) {
    int fd = open(path, O_PATH | O_CLOEXEC);
    if (fd < 0) return -errno;
    int rc = bp_allow_fd(rules, fd, rights);
    close(fd);
    return rc;
}

static int bp_apply_landlock_ro(const char *ro_dir, int *out_abi, int exec_fd) {
    int abi = bp_landlock_probe_abi();
    if (out_abi) *out_abi = abi > 0 ? abi : 0;
    if (abi <= 0) {
        return -EOPNOTSUPP;
    }

    uint64_t handled_fs =
        LANDLOCK_ACCESS_FS_EXECUTE |
        LANDLOCK_ACCESS_FS_WRITE_FILE |
        LANDLOCK_ACCESS_FS_READ_FILE |
        LANDLOCK_ACCESS_FS_READ_DIR |
        LANDLOCK_ACCESS_FS_REMOVE_DIR |
        LANDLOCK_ACCESS_FS_REMOVE_FILE |
        LANDLOCK_ACCESS_FS_MAKE_CHAR |
        LANDLOCK_ACCESS_FS_MAKE_DIR |
        LANDLOCK_ACCESS_FS_MAKE_REG |
        LANDLOCK_ACCESS_FS_MAKE_SOCK |
        LANDLOCK_ACCESS_FS_MAKE_FIFO |
        LANDLOCK_ACCESS_FS_MAKE_BLOCK |
        LANDLOCK_ACCESS_FS_MAKE_SYM;

#ifdef LANDLOCK_ACCESS_FS_REFER
    if (abi >= 2) handled_fs |= LANDLOCK_ACCESS_FS_REFER;
#endif
#ifdef LANDLOCK_ACCESS_FS_TRUNCATE
    if (abi >= 3) handled_fs |= LANDLOCK_ACCESS_FS_TRUNCATE;
#endif
#ifdef LANDLOCK_ACCESS_FS_IOCTL_DEV
    if (abi >= 5) handled_fs |= LANDLOCK_ACCESS_FS_IOCTL_DEV;
#endif

    // Only specify handled_access_fs so the attr size is compatible across ABI v1..v10
    struct {
        uint64_t handled_access_fs;
    } attr = { .handled_access_fs = handled_fs };

    int ruleset_fd = (int)syscall(SYS_landlock_create_ruleset, &attr, sizeof(attr), 0);
    if (ruleset_fd < 0) {
        return -errno;
    }

    int rc = 0;
    if (ro_dir && *ro_dir)
        rc = bp_allow_path(ruleset_fd, ro_dir, LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR);
    if (!rc && exec_fd >= 0) {
        // ABI 3 is the first to mediate O_TRUNC. Grant execution on the
        // pinned program and ELF interpreter only, never the build tree.
        if (abi < 3) rc = -EOPNOTSUPP;
        uint64_t rx = LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_EXECUTE;
        if (!rc) rc = bp_allow_fd(ruleset_fd, exec_fd, rx);
#if defined(__x86_64__)
        const char *loader = "/lib64/ld-linux-x86-64.so.2";
#else
        const char *loader = "/lib/ld-linux-aarch64.so.1";
#endif
        if (!rc) rc = bp_allow_path(ruleset_fd, loader, rx);
        if (!rc) rc = bp_allow_path(ruleset_fd, "/usr/lib", LANDLOCK_ACCESS_FS_READ_FILE);
        if (!rc) rc = bp_allow_path(ruleset_fd, "/lib", LANDLOCK_ACCESS_FS_READ_FILE);
    }
    if (rc) { close(ruleset_fd); return rc; }

    if (syscall(SYS_landlock_restrict_self, ruleset_fd, 0) != 0) {
        int e = errno;
        close(ruleset_fd);
        return -e;
    }

    close(ruleset_fd);
    return 0;
}

#if defined(__x86_64__)
#define BP_SECCOMP_ARCH AUDIT_ARCH_X86_64
#elif defined(__aarch64__)
#define BP_SECCOMP_ARCH AUDIT_ARCH_AARCH64
#else
#error "Unsupported architecture for widget seccomp-bpf filter"
#endif

static int bp_apply_seccomp_filter(int exec_fd) {
    struct sock_filter filter[96];
    uint16_t n = 0;

    // Load architecture and verify
    filter[n++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, (uint32_t)offsetof(struct seccomp_data, arch));
    filter[n++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, BP_SECCOMP_ARCH, 1, 0);
    filter[n++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA));

    // Load syscall number
    filter[n++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, (uint32_t)offsetof(struct seccomp_data, nr));

    // Only the launch filter admits execveat on the pinned descriptor.
    // Landlock also checks the executable and interpreter at exec time.
    if (exec_fd >= 0) {
        filter[n++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_execveat, 0, 6);
        filter[n++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0]));
        filter[n++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, (uint32_t)exec_fd, 0, 3);
        filter[n++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[4]));
        filter[n++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AT_EMPTY_PATH, 0, 1);
        filter[n++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW);
        filter[n++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM);
    }

    const uint32_t allowed[] = {
        // Dynamic loader and single-threaded libc startup.
        SYS_pread64, SYS_set_tid_address, SYS_set_robust_list, SYS_rt_sigaction,
#ifdef SYS_arch_prctl
        SYS_arch_prctl,
#endif
        SYS_read,
        SYS_write,
        SYS_writev,
        SYS_close,
        SYS_fstat,
        SYS_lseek,
        SYS_mmap,
        SYS_mprotect,
        SYS_munmap,
        SYS_brk,
        SYS_mremap,
        SYS_madvise,
        SYS_futex,
        SYS_clock_gettime,
        SYS_clock_nanosleep,
        SYS_nanosleep,
        SYS_gettimeofday,
        SYS_exit,
        SYS_exit_group,
        SYS_rt_sigreturn,
        SYS_rt_sigprocmask,
        SYS_sigaltstack,
        SYS_getpid,
        SYS_gettid,
        SYS_getrandom,
        SYS_sched_yield,
        SYS_fcntl,
        SYS_openat,
        SYS_newfstatat,
        SYS_statx,
        SYS_getdents64,
        SYS_readlinkat,
        SYS_ppoll,
        SYS_epoll_pwait,
        SYS_restart_syscall,
#ifdef SYS_poll
        SYS_poll,
#endif
#ifdef SYS_epoll_wait
        SYS_epoll_wait,
#endif
#ifdef SYS_rseq
        SYS_rseq,
#endif
#ifdef SYS_prctl
        // Needed for PR_GET_NO_NEW_PRIVS verification; write ops are still constrained by no_new_privs
        SYS_prctl,
#endif
#ifdef SYS_prlimit64
        SYS_prlimit64,
#endif
#ifdef SYS_getrlimit
        SYS_getrlimit,
#endif
    };

    const size_t allow_count = sizeof(allowed) / sizeof(allowed[0]);
    for (size_t i = 0; i < allow_count; i++) {
        // Jump to the ALLOW instruction placed right after the loop + default DENY
        uint8_t jt = (uint8_t)((allow_count - 1u - i) + 1u);
        filter[n++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, allowed[i], jt, 0);
    }

    // Default deny with EPERM (blocks execve, socket, connect, ptrace, mount, etc.)
    filter[n++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA));
    // Allow target
    filter[n++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW);

    struct sock_fprog prog = {
        .len = n,
        .filter = filter,
    };

    if (prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &prog) != 0) {
        return -errno;
    }
    return 0;
}

int32_t bp_widget_apply_sandbox(uint64_t rlimit_as_bytes, const char *ro_dir, uint32_t *out_status_mask, int exec_fd) {
    uint32_t mask = 0u;
    if (out_status_mask) *out_status_mask = 0u;

    // 1. PR_SET_NO_NEW_PRIVS (mandatory prerequisite for unprivileged Landlock & seccomp)
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) {
        return -errno;
    }
    mask |= BP_SANDBOX_NO_NEW_PRIVS;

    // 2. RLIMIT_AS memory cap
    if (rlimit_as_bytes > 0u) {
        struct rlimit rl = {
            .rlim_cur = (rlim_t)rlimit_as_bytes,
            .rlim_max = (rlim_t)rlimit_as_bytes,
        };
        if (setrlimit(RLIMIT_AS, &rl) != 0) {
            if (out_status_mask) *out_status_mask = mask;
            return -errno;
        }
        mask |= BP_SANDBOX_RLIMIT_AS;
    }

    // 3. Landlock ABI v1..v5 read-only ruleset (graceful if kernel/container lacks Landlock)
    int ll_abi = 0;
    int ll_rc = bp_apply_landlock_ro(ro_dir, &ll_abi, exec_fd);
    if (ll_rc == 0) {
        mask |= BP_SANDBOX_LANDLOCK;
    } else if (ll_rc == -ENOSYS || ll_rc == -EOPNOTSUPP || ll_rc == -EPERM || ll_rc == -EACCES) {
        mask |= BP_SANDBOX_LANDLOCK_UNAVAIL;
    } else {
        if (out_status_mask) *out_status_mask = mask;
        return ll_rc;
    }

    // 4. seccomp-bpf strict syscall filter
    int sc_rc = bp_apply_seccomp_filter(exec_fd);
    if (sc_rc != 0) {
        if (out_status_mask) *out_status_mask = mask;
        return sc_rc;
    }
    mask |= BP_SANDBOX_SECCOMP;

    if (out_status_mask) *out_status_mask = mask;
    return 0;
}

// The host also embeds this file with renamed mapping symbols. Only the
// widget package exports the worker process API.
#ifndef bp_widget_apply_sandbox
int32_t bp_widget_launch(const char *binary, const char *folder, const char *socket_env,
                         const char *widget_env, const char *worker_env, int32_t *output) {
    // Reject symlinks in every component, including replacements since
    // the daemon resolved these paths under the workspace root.
    struct open_how how = { .flags = O_PATH | O_CLOEXEC, .resolve = RESOLVE_NO_SYMLINKS };
    int exe = syscall(SYS_openat2, AT_FDCWD, binary, &how, sizeof(how));
    if (exe < 0) return -errno;
    // A detached daemon may start with closed standard descriptors.
    // Keep the executable clear of the child's stdio redirection.
    if (exe <= STDERR_FILENO) {
        int pinned = fcntl(exe, F_DUPFD_CLOEXEC, STDERR_FILENO + 1);
        int err = errno;
        close(exe);
        if (pinned < 0) return -err;
        exe = pinned;
    }
    how.flags |= O_DIRECTORY;
    int dir = syscall(SYS_openat2, AT_FDCWD, folder, &how, sizeof(how));
    int pipefd[2];
    if (dir < 0 || pipe2(pipefd, O_CLOEXEC) < 0) {
        int err = errno;
        close(exe);
        if (dir >= 0) close(dir);
        return -err;
    }
    pid_t parent = getpid();
    pid_t pid = fork();
    if (pid == 0) {
        // No libc allocation, environment mutation or path lookup via PATH
        // after fork. The only inherited descriptors are diagnostic output.
        if (prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0) || getppid() != parent ||
            fchdir(dir) || syscall(SYS_close_range, 3u, ~0u, CLOSE_RANGE_CLOEXEC) ||
            dup2(pipefd[1], STDOUT_FILENO) < 0 || dup2(pipefd[1], STDERR_FILENO) < 0 ||
            fcntl(STDOUT_FILENO, F_SETFD, 0) || fcntl(STDERR_FILENO, F_SETFD, 0))
            _exit(126);
        close(STDIN_FILENO);
        uint32_t mask = 0;
        if (bp_widget_apply_sandbox(512ULL << 20, ".", &mask, exe) ||
            !(mask & BP_SANDBOX_LANDLOCK)) _exit(126);
        char *argv[] = { (char *)binary, NULL };
        char *env[] = { (char *)socket_env, (char *)widget_env, (char *)worker_env, NULL };
        syscall(SYS_execveat, exe, "", argv, env, AT_EMPTY_PATH);
        _exit(127);
    }
    int err = errno;
    close(exe);
    close(dir);
    close(pipefd[1]);
    if (pid < 0) { close(pipefd[0]); return -err; }
    *output = pipefd[0];
    return pid;
}

int32_t bp_widget_read(int32_t fd, uint8_t *dst, uint64_t cap, int32_t timeout_ms) {
    struct pollfd p = { .fd = fd, .events = POLLIN };
    if (poll(&p, 1, timeout_ms) <= 0) return 0;
    ssize_t n = read(fd, dst, cap);
    return n > 0 ? (int32_t)n : 0;
}

int32_t bp_widget_reap(int32_t pid, int32_t stop) {
    if (pid <= 0) return 1;
    int status;
    pid_t result;
    do { result = waitpid(pid, &status, WNOHANG); } while (result < 0 && errno == EINTR);
    if (result == 0 && stop) {
        kill(pid, SIGKILL);
        do { result = waitpid(pid, &status, 0); } while (result < 0 && errno == EINTR);
    }
    return result != 0;
}
#endif

int32_t bp_widget_sandbox_selftest(
    uint64_t rlimit_as_bytes,
    const uint8_t *ro_dir, uint64_t ro_dir_len,
    int32_t *out_report_12
) {
    if (!out_report_12) return -EINVAL;
    memset(out_report_12, 0, 12u * sizeof(int32_t));

    char dir_buf[512];
    const char *dir_ptr = NULL;
    if (ro_dir && ro_dir_len > 0u) {
        if (ro_dir_len >= sizeof(dir_buf)) return -ENAMETOOLONG;
        memcpy(dir_buf, ro_dir, (size_t)ro_dir_len);
        dir_buf[ro_dir_len] = '\0';
        dir_ptr = dir_buf;
    }

    char write_probe[576];
    if (dir_ptr) {
        snprintf(write_probe, sizeof(write_probe), "%s/should_be_denied.tmp", dir_ptr);
    } else {
        write_probe[0] = '\0';
    }

    int fds[2];
    if (pipe2(fds, O_CLOEXEC) != 0) return -errno;

    int ll_abi = bp_landlock_probe_abi();

    pid_t pid = fork();
    if (pid < 0) {
        int e = errno;
        close(fds[0]);
        close(fds[1]);
        return -e;
    }

    if (pid == 0) {
        close(fds[0]);
        BpWidgetSandboxReport rep;
        memset(&rep, 0, sizeof(rep));
        rep.landlock_abi = ll_abi > 0 ? ll_abi : 0;

        uint32_t status_mask = 0u;
        rep.apply_rc = bp_widget_apply_sandbox(rlimit_as_bytes, dir_ptr, &status_mask, -1);
        rep.status_mask = status_mask;
        rep.no_new_privs = prctl(PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0);

        // Verify RLIMIT_AS rejects an allocation exceeding the cap with ENOMEM
        size_t oom_req = (size_t)(rlimit_as_bytes > 0u ? rlimit_as_bytes + (64u * 1024u * 1024u) : (256u * 1024u * 1024u));
        errno = 0;
        void *oom_p = mmap(NULL, oom_req, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
        if (oom_p == MAP_FAILED) {
            rep.rlimit_oom_errno = errno;
        } else {
            munmap(oom_p, oom_req);
            rep.rlimit_oom_errno = 0;
        }

        // Verify seccomp-bpf blocks forbidden syscalls with EPERM
        errno = 0;
        int sfd = socket(AF_INET, SOCK_STREAM, 0);
        if (sfd < 0) {
            rep.socket_errno = errno;
        } else {
            close(sfd);
            rep.socket_errno = 0;
        }

        errno = 0;
        long conn_rc = syscall(SYS_connect, -1, NULL, 0);
        rep.connect_errno = (conn_rc < 0) ? errno : 0;

        errno = 0;
        char *const argv_dummy[] = { "/bin/true", NULL };
        char *const envp_dummy[] = { NULL };
        long exec_rc = syscall(SYS_execve, "/bin/true", argv_dummy, envp_dummy);
        rep.execve_errno = (exec_rc < 0) ? errno : 0;

        errno = 0;
        long pt_rc = ptrace(PTRACE_TRACEME, 0, 0, 0);
        rep.ptrace_errno = (pt_rc < 0) ? errno : 0;

        errno = 0;
        int mnt_rc = mount("none", "/tmp", "tmpfs", 0, NULL);
        rep.mount_errno = (mnt_rc < 0) ? errno : 0;

        // If Landlock is active and ro_dir was provided, verify write creation is denied (EACCES)
        if ((status_mask & BP_SANDBOX_LANDLOCK) != 0u && write_probe[0] != '\0') {
            errno = 0;
            int wfd = openat(AT_FDCWD, write_probe, O_CREAT | O_WRONLY | O_CLOEXEC, 0600);
            if (wfd < 0) {
                rep.landlock_write_errno = errno;
            } else {
                close(wfd);
                rep.landlock_write_errno = 0;
            }
        }

        // Verify safe syscalls (clock_gettime + write) remain allowed
        struct timespec ts;
        int clk_ok = (clock_gettime(CLOCK_MONOTONIC, &ts) == 0) ? 1 : 0;
        rep.safe_syscalls_ok = clk_ok;

        int32_t wire[12] = {
            (int32_t)rep.status_mask,
            rep.apply_rc,
            rep.no_new_privs,
            rep.rlimit_oom_errno,
            rep.socket_errno,
            rep.connect_errno,
            rep.execve_errno,
            rep.ptrace_errno,
            rep.mount_errno,
            rep.landlock_write_errno,
            rep.landlock_abi,
            rep.safe_syscalls_ok,
        };
        ssize_t wr = write(fds[1], wire, sizeof(wire));
        (void)wr;
        close(fds[1]);
        _exit(0);
    }

    // Parent reads child report and reaps child cleanly
    close(fds[1]);
    size_t got = 0u;
    uint8_t *dst = (uint8_t *)out_report_12;
    size_t want = 12u * sizeof(int32_t);
    while (got < want) {
        ssize_t n = read(fds[0], dst + got, want - got);
        if (n < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (n == 0) break;
        got += (size_t)n;
    }
    close(fds[0]);

    int wstatus = 0;
    while (waitpid(pid, &wstatus, 0) < 0) {
        if (errno != EINTR) break;
    }

    if (got != want) return -EIO;
    if (!WIFEXITED(wstatus) || WEXITSTATUS(wstatus) != 0) return -ECHILD;
    return 0;
}
