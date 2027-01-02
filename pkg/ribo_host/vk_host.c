#include "host_internal.h"
#include "../ribo_widgets/widget_memfd.h"

#include <drm_fourcc.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/dma-buf.h>
#include <math.h>
#include <png.h>
#include <poll.h>
#include <stdalign.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <sys/sysmacros.h>
#include <unistd.h>
#include <vulkan/vulkan.h>
#include <wayland-client.h>
#include <vulkan/vulkan_wayland.h>

alignas(4) static const uint8_t k_quad_vert_spv[] = {
#embed "shaders/spv/quad.vert.spv"
};
alignas(4) static const uint8_t k_quad_frag_spv[] = {
#embed "shaders/spv/quad.frag.spv"
};
alignas(4) static const uint8_t k_vibrancy_frag_spv[] = {
#embed "shaders/spv/vibrancy.frag.spv"
};
alignas(4) static const uint8_t k_glyph_vert_spv[] = {
#embed "shaders/spv/glyph.vert.spv"
};
alignas(4) static const uint8_t k_glyph_frag_spv[] = {
#embed "shaders/spv/glyph.frag.spv"
};
alignas(4) static const uint8_t k_tri_vert_spv[] = {
#embed "shaders/spv/tri.vert.spv"
};
alignas(4) static const uint8_t k_tri_frag_spv[] = {
#embed "shaders/spv/tri.frag.spv"
};
alignas(4) static const uint8_t k_stroke_vert_spv[] = {
#embed "shaders/spv/stroke.vert.spv"
};
alignas(4) static const uint8_t k_stroke_frag_spv[] = {
#embed "shaders/spv/stroke.frag.spv"
};
alignas(4) static const uint8_t k_image_vert_spv[] = {
#embed "shaders/spv/image.vert.spv"
};
alignas(4) static const uint8_t k_image_frag_spv[] = {
#embed "shaders/spv/image.frag.spv"
};

#define BP_MAX_QUADS        16384u
#define BP_MAX_GLYPHS       32768u
#define BP_MAX_STROKES      8192u
#define BP_MAX_TRIS         8192u
#define BP_MAX_IMAGES_INST  2048u
#define BP_MAX_FMT_MODS     256u
#define BP_MAX_HEADLESS     16u
#define BP_MAX_PENDING_REL  32u
#define BP_TOTAL_TEX_SLOTS  (BP_MAX_IMAGES + BP_MAX_EXTERNAL)
#define BP_FRAMES_IN_FLIGHT 2u
#define BP_MAX_FRAME_SEMS   8u
#define BP_WIDGET_MAX_BAND  16u
#define BP_HEADLESS_HANDLE_TAG 0x80000000u

_Static_assert(sizeof(BpWidgetClipRect) == sizeof(BpClipRect), "widget clip size mismatch");
_Static_assert(_Alignof(BpWidgetClipRect) == _Alignof(BpClipRect), "widget clip align mismatch");
_Static_assert(sizeof(BpWidgetRectInst) == sizeof(BpQuadInst), "widget quad size mismatch");
_Static_assert(_Alignof(BpWidgetRectInst) == _Alignof(BpQuadInst), "widget quad align mismatch");
_Static_assert(sizeof(BpWidgetGlyphInst) == sizeof(BpGlyphInst), "widget glyph size mismatch");
_Static_assert(_Alignof(BpWidgetGlyphInst) == _Alignof(BpGlyphInst), "widget glyph align mismatch");
_Static_assert(sizeof(BpWidgetLineInst) == sizeof(BpStrokeInst), "widget stroke size mismatch");
_Static_assert(_Alignof(BpWidgetLineInst) == _Alignof(BpStrokeInst), "widget stroke align mismatch");
_Static_assert(sizeof(BpWidgetImageInst) == sizeof(BpImageInst), "widget image size mismatch");
_Static_assert(_Alignof(BpWidgetImageInst) == _Alignof(BpImageInst), "widget image align mismatch");

int32_t bp_host_w_memfd_get_seals(int32_t fd);
uint64_t bp_host_w_memfd_map_ro(int32_t fd, uint64_t size);
void bp_host_w_memfd_unmap(uint64_t handle);
int32_t bp_host_w_validate_mapped_ro(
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

struct BpVkDevice {
    VkInstance instance;
    VkPhysicalDevice phys;
    VkDevice device;
    uint32_t queue_family;
    VkQueue queue;
    VkPhysicalDeviceMemoryProperties mem_props;
    PFN_vkGetMemoryFdPropertiesKHR pfn_get_mem_fd_props;
    PFN_vkImportSemaphoreFdKHR pfn_import_sem_fd;
    bool has_wayland_surface;
    bool has_explicit_sync;
    bool has_queue_foreign;
    char device_name[VK_MAX_PHYSICAL_DEVICE_NAME_SIZE];
    char render_node[128];
    char primary_node[128];
    BpDrmFmtMod dmabuf_fmts[BP_MAX_FMT_MODS];
    uint32_t dmabuf_fmt_count;
};

typedef struct {
    VkImage image;
    VkDeviceMemory mem;
    VkImageView view;
    VkDescriptorSet dset;
    uint32_t width;
    uint32_t height;
    uint32_t img_flags;
    bool valid;
    bool is_dmabuf;
    bool acquired;
    int wait_fence_fd;
    void *wpe_buffer;
    BpBufferReleaseFn release_fn;
    void *release_ctx;
} BpVkTex;

typedef struct {
    VkImage image;
    VkDeviceMemory mem;
    VkImageView view;
    VkDescriptorSet dset;
    void *wpe_buffer;
    BpBufferReleaseFn release_fn;
    void *release_ctx;
    uint64_t retire_seq;
} BpPendingRelease;

typedef struct {
    VkBuffer buf;
    VkDeviceMemory mem;
    void *mapped;
    VkDeviceSize size;
} BpHostBuf;

typedef struct {
    float target_px[2];
    float pad[2];
} BpTargetPxUbo;

struct BpVkTarget {
    BpVkDevice *dev;
    bool headless;
    bool light_theme;
    uint32_t width_pt;
    uint32_t height_pt;
    uint32_t width_px;
    uint32_t height_px;
    float scale;
    uint32_t scale_120;
    uint32_t frame_ix;
    uint64_t submit_seq;
    uint64_t completed_seq;

    VkSurfaceKHR surface;
    VkSwapchainKHR swapchain;
    VkFormat color_fmt;
    bool color_is_bgra;
    uint32_t sc_count;
    VkImage sc_images[8];
    VkImageView sc_views[8];
    VkFramebuffer sc_fbs[8];
    VkSemaphore sc_render_done[8];
    bool swapchain_dirty;

    VkImage off_image;
    VkDeviceMemory off_mem;
    VkImageView off_view;
    VkFramebuffer off_fb;
    bool has_last_offscreen;

    VkRenderPass render_pass;
    VkDescriptorSetLayout frame_dsl;
    VkDescriptorSetLayout image_dsl;
    VkPipelineLayout frame_pl;
    VkPipelineLayout image_pl;
    VkPipeline quad_pso;
    VkPipeline vibrancy_pso;
    VkPipeline glyph_pso;
    VkPipeline tri_pso;
    VkPipeline stroke_pso;
    VkPipeline image_pso;

    VkDescriptorPool desc_pool;
    VkDescriptorSet dsets[BP_FRAMES_IN_FLIGHT];
    VkSampler atlas_samp;
    VkSampler image_samp;

    VkCommandPool cmd_pool;
    VkCommandBuffer cmds[BP_FRAMES_IN_FLIGHT];
    VkFence fences[BP_FRAMES_IN_FLIGHT];
    VkSemaphore img_avail[BP_FRAMES_IN_FLIGHT];
    VkSemaphore frame_sems[BP_FRAMES_IN_FLIGHT][BP_MAX_FRAME_SEMS];
    uint32_t frame_sem_count[BP_FRAMES_IN_FLIGHT];
    uint64_t slot_seq[BP_FRAMES_IN_FLIGHT];
    bool slot_submitted[BP_FRAMES_IN_FLIGHT];

    BpHostBuf uni_buf[BP_FRAMES_IN_FLIGHT];
    BpHostBuf tp_buf[BP_FRAMES_IN_FLIGHT];
    BpHostBuf quad_buf[BP_FRAMES_IN_FLIGHT];
    BpHostBuf glyph_buf[BP_FRAMES_IN_FLIGHT];
    BpHostBuf clip_buf[BP_FRAMES_IN_FLIGHT];
    BpHostBuf stroke_buf[BP_FRAMES_IN_FLIGHT];
    BpHostBuf image_buf[BP_FRAMES_IN_FLIGHT];
    BpHostBuf tri_buf[BP_FRAMES_IN_FLIGHT];

    BpText *text;
    VkImage atlas_img;
    VkDeviceMemory atlas_mem;
    VkImageView atlas_view;
    bool atlas_initialized;

    BpVkTex textures[BP_TOTAL_TEX_SLOTS];
    BpVkTex dummy_tex;

    BpPendingRelease pending_rel[BP_MAX_PENDING_REL];
    uint32_t pending_rel_count;

    BpWebView *attached_wv;
    uint32_t attached_ext_slot;
    uint32_t attached_ext_flags;
    bool attached_has_frame;
    float attached_rect[4];

    BpQuadInst *quad_scratch;
    BpTriInst *tri_scratch;
    BpImageInst *img_scratch;
    BpStrokeInst *stroke_scratch;
    BpGlyphInst *glyph_scratch;
    BpClipRect *clip_scratch;

    BpMountedWidget widgets[BP_MAX_MOUNTED_WIDGETS];
    uint32_t mounted_widget_count;
    BpQuadInst *w_quad_scratch;
    BpGlyphInst *w_glyph_scratch;
    BpStrokeInst *w_stroke_scratch;
    BpImageInst *w_img_scratch;
};

static BpVkDevice *g_vk_dev = NULL;

static int bp_find_mem_type(const BpVkDevice *dev, uint32_t type_bits, VkMemoryPropertyFlags flags) {
    for (uint32_t i = 0; i < dev->mem_props.memoryTypeCount; i++) {
        if ((type_bits & (1u << i)) &&
            (dev->mem_props.memoryTypes[i].propertyFlags & flags) == flags) {
            return (int)i;
        }
    }
    return -1;
}

static VkFormat bp_fourcc_to_vk(uint32_t fourcc, bool *out_opaque) {
    if (out_opaque) *out_opaque = false;
    switch (fourcc) {
    case DRM_FORMAT_XRGB8888:
        if (out_opaque) *out_opaque = true;
        return VK_FORMAT_B8G8R8A8_UNORM;
    case DRM_FORMAT_ARGB8888:
        return VK_FORMAT_B8G8R8A8_UNORM;
    case DRM_FORMAT_XBGR8888:
        if (out_opaque) *out_opaque = true;
        return VK_FORMAT_R8G8B8A8_UNORM;
    case DRM_FORMAT_ABGR8888:
        return VK_FORMAT_R8G8B8A8_UNORM;
    default:
        return VK_FORMAT_UNDEFINED;
    }
}

static bool bp_find_drm_node_path(int64_t maj, int64_t min, const char *prefix, char out[128]) {
    for (int i = 0; i < 64; i++) {
        char cand[128];
        snprintf(cand, sizeof(cand), "/dev/dri/%s%d", prefix, i + (strcmp(prefix, "renderD") == 0 ? 128 : 0));
        struct stat st;
        if (stat(cand, &st) == 0 && (int64_t)major(st.st_rdev) == maj && (int64_t)minor(st.st_rdev) == min) {
            snprintf(out, 128, "%s", cand);
            return true;
        }
    }
    return false;
}

static bool bp_has_dev_ext(const VkExtensionProperties *exts, uint32_t count, const char *name) {
    for (uint32_t i = 0; i < count; i++) {
        if (strcmp(exts[i].extensionName, name) == 0) return true;
    }
    return false;
}

static bool bp_has_inst_ext(const VkExtensionProperties *exts, uint32_t count, const char *name) {
    for (uint32_t i = 0; i < count; i++) {
        if (strcmp(exts[i].extensionName, name) == 0) return true;
    }
    return false;
}

static void bp_probe_dmabuf_formats(BpVkDevice *dev) {
    static const uint32_t k_fourccs[] = {
        DRM_FORMAT_ARGB8888, DRM_FORMAT_XRGB8888,
        DRM_FORMAT_ABGR8888, DRM_FORMAT_XBGR8888,
    };
    dev->dmabuf_fmt_count = 0;
    for (size_t fi = 0; fi < 4; fi++) {
        uint32_t fourcc = k_fourccs[fi];
        VkFormat vk_fmt = bp_fourcc_to_vk(fourcc, NULL);
        if (vk_fmt == VK_FORMAT_UNDEFINED) continue;

        VkDrmFormatModifierPropertiesListEXT mod_list = {
            .sType = VK_STRUCTURE_TYPE_DRM_FORMAT_MODIFIER_PROPERTIES_LIST_EXT,
        };
        VkFormatProperties2 fmt_props = {
            .sType = VK_STRUCTURE_TYPE_FORMAT_PROPERTIES_2,
            .pNext = &mod_list,
        };
        vkGetPhysicalDeviceFormatProperties2(dev->phys, vk_fmt, &fmt_props);
        if (mod_list.drmFormatModifierCount == 0) continue;

        VkDrmFormatModifierPropertiesEXT *mods = calloc(mod_list.drmFormatModifierCount, sizeof(*mods));
        if (!mods) continue;
        mod_list.pDrmFormatModifierProperties = mods;
        vkGetPhysicalDeviceFormatProperties2(dev->phys, vk_fmt, &fmt_props);

        for (uint32_t mi = 0; mi < mod_list.drmFormatModifierCount; mi++) {
            uint64_t mod = mods[mi].drmFormatModifier;
            if ((mods[mi].drmFormatModifierTilingFeatures & VK_FORMAT_FEATURE_SAMPLED_IMAGE_BIT) == 0) continue;

            VkPhysicalDeviceImageDrmFormatModifierInfoEXT mod_info = {
                .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_IMAGE_DRM_FORMAT_MODIFIER_INFO_EXT,
                .drmFormatModifier = mod,
                .sharingMode = VK_SHARING_MODE_EXCLUSIVE,
            };
            VkPhysicalDeviceExternalImageFormatInfo ext_info = {
                .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_EXTERNAL_IMAGE_FORMAT_INFO,
                .pNext = &mod_info,
                .handleType = VK_EXTERNAL_MEMORY_HANDLE_TYPE_DMA_BUF_BIT_EXT,
            };
            VkPhysicalDeviceImageFormatInfo2 img_info = {
                .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_IMAGE_FORMAT_INFO_2,
                .pNext = &ext_info,
                .format = vk_fmt,
                .type = VK_IMAGE_TYPE_2D,
                .tiling = VK_IMAGE_TILING_DRM_FORMAT_MODIFIER_EXT,
                .usage = VK_IMAGE_USAGE_SAMPLED_BIT,
            };
            VkExternalImageFormatProperties ext_props = {
                .sType = VK_STRUCTURE_TYPE_EXTERNAL_IMAGE_FORMAT_PROPERTIES,
            };
            VkImageFormatProperties2 img_props = {
                .sType = VK_STRUCTURE_TYPE_IMAGE_FORMAT_PROPERTIES_2,
                .pNext = &ext_props,
            };
            if (vkGetPhysicalDeviceImageFormatProperties2(dev->phys, &img_info, &img_props) == VK_SUCCESS &&
                (ext_props.externalMemoryProperties.externalMemoryFeatures & VK_EXTERNAL_MEMORY_FEATURE_IMPORTABLE_BIT) != 0) {
                if (dev->dmabuf_fmt_count < BP_MAX_FMT_MODS) {
                    dev->dmabuf_fmts[dev->dmabuf_fmt_count++] = (BpDrmFmtMod){ .fourcc = fourcc, .modifier = mod };
                }
            }
        }
        free(mods);
    }
}

BpVkDevice *bp_vk_device_get(const char *preferred_render_node) {
    if (g_vk_dev) return g_vk_dev;

    BpVkDevice *dev = calloc(1, sizeof(*dev));
    if (!dev) return NULL;

    uint32_t ie_count = 0;
    vkEnumerateInstanceExtensionProperties(NULL, &ie_count, NULL);
    VkExtensionProperties *iexts = calloc(ie_count ? ie_count : 1, sizeof(*iexts));
    vkEnumerateInstanceExtensionProperties(NULL, &ie_count, iexts);

    const char *inst_exts[8];
    uint32_t n_iexts = 0;
    if (bp_has_inst_ext(iexts, ie_count, VK_KHR_GET_PHYSICAL_DEVICE_PROPERTIES_2_EXTENSION_NAME))
        inst_exts[n_iexts++] = VK_KHR_GET_PHYSICAL_DEVICE_PROPERTIES_2_EXTENSION_NAME;
    if (bp_has_inst_ext(iexts, ie_count, VK_KHR_EXTERNAL_MEMORY_CAPABILITIES_EXTENSION_NAME))
        inst_exts[n_iexts++] = VK_KHR_EXTERNAL_MEMORY_CAPABILITIES_EXTENSION_NAME;
    if (bp_has_inst_ext(iexts, ie_count, VK_KHR_EXTERNAL_SEMAPHORE_CAPABILITIES_EXTENSION_NAME))
        inst_exts[n_iexts++] = VK_KHR_EXTERNAL_SEMAPHORE_CAPABILITIES_EXTENSION_NAME;
    if (bp_has_inst_ext(iexts, ie_count, VK_KHR_SURFACE_EXTENSION_NAME) &&
        bp_has_inst_ext(iexts, ie_count, VK_KHR_WAYLAND_SURFACE_EXTENSION_NAME)) {
        inst_exts[n_iexts++] = VK_KHR_SURFACE_EXTENSION_NAME;
        inst_exts[n_iexts++] = VK_KHR_WAYLAND_SURFACE_EXTENSION_NAME;
        dev->has_wayland_surface = true;
    }
    free(iexts);

    VkApplicationInfo app = {
        .sType = VK_STRUCTURE_TYPE_APPLICATION_INFO,
        .pApplicationName = "bloodpie",
        .applicationVersion = VK_MAKE_VERSION(0, 1, 0),
        .apiVersion = VK_API_VERSION_1_3,
    };
    VkInstanceCreateInfo ici = {
        .sType = VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO,
        .pApplicationInfo = &app,
        .enabledExtensionCount = n_iexts,
        .ppEnabledExtensionNames = inst_exts,
    };
    if (vkCreateInstance(&ici, NULL, &dev->instance) != VK_SUCCESS) {
        fprintf(stderr, "[vk] vkCreateInstance failed\n");
        free(dev);
        return NULL;
    }

    uint32_t dcount = 0;
    vkEnumeratePhysicalDevices(dev->instance, &dcount, NULL);
    if (dcount == 0) {
        fprintf(stderr, "[vk] no Vulkan physical devices found\n");
        vkDestroyInstance(dev->instance, NULL);
        free(dev);
        return NULL;
    }
    VkPhysicalDevice *pdevs = calloc(dcount, sizeof(*pdevs));
    vkEnumeratePhysicalDevices(dev->instance, &dcount, pdevs);

    int64_t want_maj = -1, want_min = -1;
    if (preferred_render_node && preferred_render_node[0]) {
        struct stat st;
        if (stat(preferred_render_node, &st) == 0) {
            want_maj = (int64_t)major(st.st_rdev);
            want_min = (int64_t)minor(st.st_rdev);
        }
    }

    VkPhysicalDevice chosen = VK_NULL_HANDLE;
    VkPhysicalDevice best_hw = VK_NULL_HANDLE;
    VkPhysicalDevice fallback = pdevs[0];
    VkPhysicalDeviceDrmPropertiesEXT chosen_drm = {0};

    for (uint32_t i = 0; i < dcount; i++) {
        VkPhysicalDeviceDrmPropertiesEXT drm = {
            .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_DRM_PROPERTIES_EXT,
        };
        VkPhysicalDeviceProperties2 props2 = {
            .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_PROPERTIES_2,
            .pNext = &drm,
        };
        vkGetPhysicalDeviceProperties2(pdevs[i], &props2);

        if (want_maj >= 0 && drm.hasRender &&
            drm.renderMajor == want_maj && drm.renderMinor == want_min) {
            chosen = pdevs[i];
            chosen_drm = drm;
            snprintf(dev->device_name, sizeof(dev->device_name), "%s", props2.properties.deviceName);
            break;
        }
        if (drm.hasRender && props2.properties.deviceType != VK_PHYSICAL_DEVICE_TYPE_CPU) {
            if (!best_hw) {
                best_hw = pdevs[i];
                chosen_drm = drm;
                snprintf(dev->device_name, sizeof(dev->device_name), "%s", props2.properties.deviceName);
            }
        }
    }
    if (!chosen) {
        chosen = best_hw ? best_hw : fallback;
        if (!best_hw) {
            VkPhysicalDeviceDrmPropertiesEXT drm = {
                .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_DRM_PROPERTIES_EXT,
            };
            VkPhysicalDeviceProperties2 props2 = {
                .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_PROPERTIES_2,
                .pNext = &drm,
            };
            vkGetPhysicalDeviceProperties2(chosen, &props2);
            chosen_drm = drm;
            snprintf(dev->device_name, sizeof(dev->device_name), "%s", props2.properties.deviceName);
        }
    }
    free(pdevs);

    dev->phys = chosen;
    vkGetPhysicalDeviceMemoryProperties(dev->phys, &dev->mem_props);
    if (chosen_drm.hasRender) {
        bp_find_drm_node_path(chosen_drm.renderMajor, chosen_drm.renderMinor, "renderD", dev->render_node);
    }
    if (chosen_drm.hasPrimary) {
        bp_find_drm_node_path(chosen_drm.primaryMajor, chosen_drm.primaryMinor, "card", dev->primary_node);
    }

    uint32_t qcount = 0;
    vkGetPhysicalDeviceQueueFamilyProperties(dev->phys, &qcount, NULL);
    VkQueueFamilyProperties *qprops = calloc(qcount ? qcount : 1, sizeof(*qprops));
    vkGetPhysicalDeviceQueueFamilyProperties(dev->phys, &qcount, qprops);
    dev->queue_family = 0;
    for (uint32_t i = 0; i < qcount; i++) {
        if (qprops[i].queueFlags & VK_QUEUE_GRAPHICS_BIT) { dev->queue_family = i; break; }
    }
    free(qprops);

    uint32_t de_count = 0;
    vkEnumerateDeviceExtensionProperties(dev->phys, NULL, &de_count, NULL);
    VkExtensionProperties *dexts = calloc(de_count ? de_count : 1, sizeof(*dexts));
    vkEnumerateDeviceExtensionProperties(dev->phys, NULL, &de_count, dexts);

    const char *want_exts[] = {
        VK_KHR_SWAPCHAIN_EXTENSION_NAME,
        VK_KHR_EXTERNAL_MEMORY_EXTENSION_NAME,
        VK_KHR_EXTERNAL_MEMORY_FD_EXTENSION_NAME,
        VK_EXT_EXTERNAL_MEMORY_DMA_BUF_EXTENSION_NAME,
        VK_EXT_IMAGE_DRM_FORMAT_MODIFIER_EXTENSION_NAME,
        VK_EXT_QUEUE_FAMILY_FOREIGN_EXTENSION_NAME,
        VK_KHR_EXTERNAL_SEMAPHORE_EXTENSION_NAME,
        VK_KHR_EXTERNAL_SEMAPHORE_FD_EXTENSION_NAME,
        VK_KHR_BIND_MEMORY_2_EXTENSION_NAME,
        VK_KHR_GET_MEMORY_REQUIREMENTS_2_EXTENSION_NAME,
        VK_KHR_IMAGE_FORMAT_LIST_EXTENSION_NAME,
        VK_KHR_SAMPLER_YCBCR_CONVERSION_EXTENSION_NAME,
        VK_KHR_MAINTENANCE_1_EXTENSION_NAME,
    };
    const char *dev_exts[16];
    uint32_t n_dexts = 0;
    bool has_ext_sem_fd = false;
    for (size_t i = 0; i < sizeof(want_exts) / sizeof(want_exts[0]); i++) {
        if (bp_has_dev_ext(dexts, de_count, want_exts[i])) {
            dev_exts[n_dexts++] = want_exts[i];
            if (strcmp(want_exts[i], VK_KHR_EXTERNAL_SEMAPHORE_FD_EXTENSION_NAME) == 0) has_ext_sem_fd = true;
            if (strcmp(want_exts[i], VK_EXT_QUEUE_FAMILY_FOREIGN_EXTENSION_NAME) == 0) dev->has_queue_foreign = true;
        }
    }
    free(dexts);

    float prio = 1.0f;
    VkDeviceQueueCreateInfo qci = {
        .sType = VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO,
        .queueFamilyIndex = dev->queue_family,
        .queueCount = 1,
        .pQueuePriorities = &prio,
    };
    // glslc targeting Vulkan 1.3 emits DemoteToHelperInvocation for fragment discard.
    VkPhysicalDeviceVulkan13Features features13 = {
        .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_3_FEATURES,
        .shaderDemoteToHelperInvocation = VK_TRUE,
    };
    VkDeviceCreateInfo dci = {
        .pNext = &features13,
        .sType = VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO,
        .queueCreateInfoCount = 1,
        .pQueueCreateInfos = &qci,
        .enabledExtensionCount = n_dexts,
        .ppEnabledExtensionNames = dev_exts,
    };
    if (vkCreateDevice(dev->phys, &dci, NULL, &dev->device) != VK_SUCCESS) {
        fprintf(stderr, "[vk] vkCreateDevice failed on %s\n", dev->device_name);
        vkDestroyInstance(dev->instance, NULL);
        free(dev);
        return NULL;
    }
    vkGetDeviceQueue(dev->device, dev->queue_family, 0, &dev->queue);
    dev->pfn_get_mem_fd_props = (PFN_vkGetMemoryFdPropertiesKHR)
        vkGetDeviceProcAddr(dev->device, "vkGetMemoryFdPropertiesKHR");
    if (has_ext_sem_fd) {
        dev->pfn_import_sem_fd = (PFN_vkImportSemaphoreFdKHR)
            vkGetDeviceProcAddr(dev->device, "vkImportSemaphoreFdKHR");
        dev->has_explicit_sync = (dev->pfn_import_sem_fd != NULL);
    }

    // Without foreign queue ownership transfers we cannot preserve WPE's image contents.
    if (dev->has_queue_foreign && dev->pfn_get_mem_fd_props) bp_probe_dmabuf_formats(dev);
    g_vk_dev = dev;
    return dev;
}

const char *bp_vk_device_render_node(const BpVkDevice *dev) {
    return (dev && dev->render_node[0]) ? dev->render_node : "/dev/dri/renderD128";
}

const char *bp_vk_device_primary_node(const BpVkDevice *dev) {
    return (dev && dev->primary_node[0]) ? dev->primary_node : "/dev/dri/card1";
}

const BpDrmFmtMod *bp_vk_device_dmabuf_formats(const BpVkDevice *dev, uint32_t *out_count) {
    if (out_count) *out_count = dev ? dev->dmabuf_fmt_count : 0;
    return dev ? dev->dmabuf_fmts : NULL;
}

bool bp_vk_device_supports_explicit_sync(const BpVkDevice *dev) {
    return dev && dev->has_explicit_sync;
}

static bool bp_create_host_buf(BpVkDevice *dev, BpHostBuf *out, VkDeviceSize size, VkBufferUsageFlags usage) {
    memset(out, 0, sizeof(*out));
    VkBufferCreateInfo bci = {
        .sType = VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO,
        .size = size,
        .usage = usage,
        .sharingMode = VK_SHARING_MODE_EXCLUSIVE,
    };
    if (vkCreateBuffer(dev->device, &bci, NULL, &out->buf) != VK_SUCCESS) return false;
    VkMemoryRequirements req;
    vkGetBufferMemoryRequirements(dev->device, out->buf, &req);
    int mt = bp_find_mem_type(dev, req.memoryTypeBits,
                              VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT);
    if (mt < 0) { vkDestroyBuffer(dev->device, out->buf, NULL); out->buf = VK_NULL_HANDLE; return false; }
    VkMemoryAllocateInfo mai = {
        .sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO,
        .allocationSize = req.size,
        .memoryTypeIndex = (uint32_t)mt,
    };
    if (vkAllocateMemory(dev->device, &mai, NULL, &out->mem) != VK_SUCCESS ||
        vkBindBufferMemory(dev->device, out->buf, out->mem, 0) != VK_SUCCESS ||
        vkMapMemory(dev->device, out->mem, 0, size, 0, &out->mapped) != VK_SUCCESS) {
        if (out->mem) vkFreeMemory(dev->device, out->mem, NULL);
        vkDestroyBuffer(dev->device, out->buf, NULL);
        memset(out, 0, sizeof(*out));
        return false;
    }
    out->size = size;
    return true;
}

static void bp_destroy_host_buf(BpVkDevice *dev, BpHostBuf *b) {
    if (b->mapped && b->mem) vkUnmapMemory(dev->device, b->mem);
    if (b->buf) vkDestroyBuffer(dev->device, b->buf, NULL);
    if (b->mem) vkFreeMemory(dev->device, b->mem, NULL);
    memset(b, 0, sizeof(*b));
}

static VkShaderModule bp_make_shader(BpVkDevice *dev, const uint8_t *code, size_t size) {
    VkShaderModuleCreateInfo ci = {
        .sType = VK_STRUCTURE_TYPE_SHADER_MODULE_CREATE_INFO,
        .codeSize = size,
        .pCode = (const uint32_t *)code,
    };
    VkShaderModule sm = VK_NULL_HANDLE;
    if (vkCreateShaderModule(dev->device, &ci, NULL, &sm) != VK_SUCCESS) return VK_NULL_HANDLE;
    return sm;
}

static VkPipeline bp_make_pipeline(BpVkTarget *tgt, VkPipelineLayout pl,
                                   const uint8_t *vs_code, size_t vs_sz,
                                   const uint8_t *fs_code, size_t fs_sz,
                                   VkBlendFactor src_f, VkBlendFactor dst_f) {
    VkDevice d = tgt->dev->device;
    VkShaderModule vs = bp_make_shader(tgt->dev, vs_code, vs_sz);
    VkShaderModule fs = bp_make_shader(tgt->dev, fs_code, fs_sz);
    if (!vs || !fs) {
        if (vs) vkDestroyShaderModule(d, vs, NULL);
        if (fs) vkDestroyShaderModule(d, fs, NULL);
        return VK_NULL_HANDLE;
    }
    VkPipelineShaderStageCreateInfo stages[2] = {
        { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_VERTEX_BIT, .module = vs, .pName = "main" },
        { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_FRAGMENT_BIT, .module = fs, .pName = "main" },
    };
    VkPipelineVertexInputStateCreateInfo vi = { .sType = VK_STRUCTURE_TYPE_PIPELINE_VERTEX_INPUT_STATE_CREATE_INFO };
    VkPipelineInputAssemblyStateCreateInfo ia = {
        .sType = VK_STRUCTURE_TYPE_PIPELINE_INPUT_ASSEMBLY_STATE_CREATE_INFO,
        .topology = VK_PRIMITIVE_TOPOLOGY_TRIANGLE_LIST,
    };
    VkPipelineViewportStateCreateInfo vp = {
        .sType = VK_STRUCTURE_TYPE_PIPELINE_VIEWPORT_STATE_CREATE_INFO,
        .viewportCount = 1,
        .scissorCount = 1,
    };
    VkPipelineRasterizationStateCreateInfo rs = {
        .sType = VK_STRUCTURE_TYPE_PIPELINE_RASTERIZATION_STATE_CREATE_INFO,
        .polygonMode = VK_POLYGON_MODE_FILL,
        .cullMode = VK_CULL_MODE_NONE,
        .frontFace = VK_FRONT_FACE_CLOCKWISE,
        .lineWidth = 1.0f,
    };
    VkPipelineMultisampleStateCreateInfo ms = {
        .sType = VK_STRUCTURE_TYPE_PIPELINE_MULTISAMPLE_STATE_CREATE_INFO,
        .rasterizationSamples = VK_SAMPLE_COUNT_1_BIT,
    };
    VkPipelineColorBlendAttachmentState cba = {
        .blendEnable = VK_TRUE,
        .srcColorBlendFactor = src_f,
        .dstColorBlendFactor = dst_f,
        .colorBlendOp = VK_BLEND_OP_ADD,
        .srcAlphaBlendFactor = src_f,
        .dstAlphaBlendFactor = dst_f,
        .alphaBlendOp = VK_BLEND_OP_ADD,
        .colorWriteMask = VK_COLOR_COMPONENT_R_BIT | VK_COLOR_COMPONENT_G_BIT |
                          VK_COLOR_COMPONENT_B_BIT | VK_COLOR_COMPONENT_A_BIT,
    };
    VkPipelineColorBlendStateCreateInfo cb = {
        .sType = VK_STRUCTURE_TYPE_PIPELINE_COLOR_BLEND_STATE_CREATE_INFO,
        .attachmentCount = 1,
        .pAttachments = &cba,
    };
    VkDynamicState dyn_states[2] = { VK_DYNAMIC_STATE_VIEWPORT, VK_DYNAMIC_STATE_SCISSOR };
    VkPipelineDynamicStateCreateInfo dyn = {
        .sType = VK_STRUCTURE_TYPE_PIPELINE_DYNAMIC_STATE_CREATE_INFO,
        .dynamicStateCount = 2,
        .pDynamicStates = dyn_states,
    };
    VkGraphicsPipelineCreateInfo pci = {
        .sType = VK_STRUCTURE_TYPE_GRAPHICS_PIPELINE_CREATE_INFO,
        .stageCount = 2,
        .pStages = stages,
        .pVertexInputState = &vi,
        .pInputAssemblyState = &ia,
        .pViewportState = &vp,
        .pRasterizationState = &rs,
        .pMultisampleState = &ms,
        .pColorBlendState = &cb,
        .pDynamicState = &dyn,
        .layout = pl,
        .renderPass = tgt->render_pass,
        .subpass = 0,
    };
    VkPipeline pipe = VK_NULL_HANDLE;
    vkCreateGraphicsPipelines(d, VK_NULL_HANDLE, 1, &pci, NULL, &pipe);
    vkDestroyShaderModule(d, vs, NULL);
    vkDestroyShaderModule(d, fs, NULL);
    return pipe;
}

static bool bp_upload_image_data(BpVkTarget *tgt, VkImage dst_img, uint32_t w, uint32_t h,
                                 uint32_t row_pitch, uint32_t bpp, const uint8_t *src,
                                 VkImageLayout old_layout, VkImageLayout new_layout) {
    BpVkDevice *dev = tgt->dev;
    VkDeviceSize sz = (VkDeviceSize)w * h * bpp;
    BpHostBuf stg;
    if (!bp_create_host_buf(dev, &stg, sz, VK_BUFFER_USAGE_TRANSFER_SRC_BIT)) return false;
    uint8_t *dst = (uint8_t *)stg.mapped;
    uint32_t tight_row = w * bpp;
    if (row_pitch == tight_row) {
        memcpy(dst, src, (size_t)sz);
    } else {
        for (uint32_t y = 0; y < h; y++) {
            memcpy(dst + (size_t)y * tight_row, src + (size_t)y * row_pitch, tight_row);
        }
    }

    VkCommandBufferAllocateInfo cbai = {
        .sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO,
        .commandPool = tgt->cmd_pool,
        .level = VK_COMMAND_BUFFER_LEVEL_PRIMARY,
        .commandBufferCount = 1,
    };
    VkCommandBuffer cb = VK_NULL_HANDLE;
    vkAllocateCommandBuffers(dev->device, &cbai, &cb);
    VkCommandBufferBeginInfo bi = {
        .sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO,
        .flags = VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT,
    };
    vkBeginCommandBuffer(cb, &bi);

    VkPipelineStageFlags src_stage = (old_layout == VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL)
        ? VK_PIPELINE_STAGE_FRAGMENT_SHADER_BIT
        : VK_PIPELINE_STAGE_TOP_OF_PIPE_BIT;
    VkImageMemoryBarrier b1 = {
        .sType = VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER,
        .srcAccessMask = (old_layout == VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL) ? VK_ACCESS_SHADER_READ_BIT : 0,
        .dstAccessMask = VK_ACCESS_TRANSFER_WRITE_BIT,
        .oldLayout = old_layout,
        .newLayout = VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL,
        .srcQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED,
        .dstQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED,
        .image = dst_img,
        .subresourceRange = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, 1 },
    };
    vkCmdPipelineBarrier(cb, src_stage, VK_PIPELINE_STAGE_TRANSFER_BIT,
                         0, 0, NULL, 0, NULL, 1, &b1);

    VkBufferImageCopy region = {
        .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 },
        .imageExtent = { w, h, 1 },
    };
    vkCmdCopyBufferToImage(cb, stg.buf, dst_img, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, 1, &region);

    VkImageMemoryBarrier b2 = {
        .sType = VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER,
        .srcAccessMask = VK_ACCESS_TRANSFER_WRITE_BIT,
        .dstAccessMask = VK_ACCESS_SHADER_READ_BIT,
        .oldLayout = VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL,
        .newLayout = new_layout,
        .srcQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED,
        .dstQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED,
        .image = dst_img,
        .subresourceRange = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, 1 },
    };
    vkCmdPipelineBarrier(cb, VK_PIPELINE_STAGE_TRANSFER_BIT, VK_PIPELINE_STAGE_FRAGMENT_SHADER_BIT,
                         0, 0, NULL, 0, NULL, 1, &b2);
    vkEndCommandBuffer(cb);

    VkSubmitInfo si = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &cb };
    vkQueueSubmit(dev->queue, 1, &si, VK_NULL_HANDLE);
    vkQueueWaitIdle(dev->queue);
    vkFreeCommandBuffers(dev->device, tgt->cmd_pool, 1, &cb);
    bp_destroy_host_buf(dev, &stg);
    return true;
}

static void bp_update_image_dset(BpVkTarget *tgt, VkDescriptorSet dset, VkImageView view) {
    VkDescriptorImageInfo ii = {
        .sampler = tgt->image_samp,
        .imageView = view,
        .imageLayout = VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL,
    };
    VkWriteDescriptorSet w = {
        .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET,
        .dstSet = dset,
        .dstBinding = 0,
        .descriptorCount = 1,
        .descriptorType = VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER,
        .pImageInfo = &ii,
    };
    vkUpdateDescriptorSets(tgt->dev->device, 1, &w, 0, NULL);
}

static VkDescriptorSet bp_alloc_image_dset(BpVkTarget *tgt) {
    VkDescriptorSetAllocateInfo ai = {
        .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO,
        .descriptorPool = tgt->desc_pool,
        .descriptorSetCount = 1,
        .pSetLayouts = &tgt->image_dsl,
    };
    VkDescriptorSet ds = VK_NULL_HANDLE;
    vkAllocateDescriptorSets(tgt->dev->device, &ai, &ds);
    return ds;
}

static void bp_destroy_frame_sems(BpVkTarget *tgt, uint32_t fi) {
    if (!tgt || fi >= BP_FRAMES_IN_FLIGHT) return;
    VkDevice d = tgt->dev->device;
    for (uint32_t i = 0; i < tgt->frame_sem_count[fi]; i++) {
        if (tgt->frame_sems[fi][i]) {
            vkDestroySemaphore(d, tgt->frame_sems[fi][i], NULL);
            tgt->frame_sems[fi][i] = VK_NULL_HANDLE;
        }
    }
    tgt->frame_sem_count[fi] = 0;
}

static void bp_destroy_tex_res(BpVkDevice *dev, BpVkTex *t) {
    if (t->wait_fence_fd >= 0) { close(t->wait_fence_fd); t->wait_fence_fd = -1; }
    if (t->view) { vkDestroyImageView(dev->device, t->view, NULL); t->view = VK_NULL_HANDLE; }
    if (t->image) { vkDestroyImage(dev->device, t->image, NULL); t->image = VK_NULL_HANDLE; }
    if (t->mem) { vkFreeMemory(dev->device, t->mem, NULL); t->mem = VK_NULL_HANDLE; }
    t->valid = false;
    t->is_dmabuf = false;
    t->acquired = false;
    t->wpe_buffer = NULL;
    t->release_fn = NULL;
    t->release_ctx = NULL;
}

static void bp_retire_tex_deferred(BpVkTarget *tgt, BpVkTex *t) {
    if (!t->image && !t->wpe_buffer) {
        if (t->wait_fence_fd >= 0) { close(t->wait_fence_fd); t->wait_fence_fd = -1; }
        t->valid = false;
        return;
    }
    if (t->wait_fence_fd >= 0) { close(t->wait_fence_fd); t->wait_fence_fd = -1; }
    bp_vk_target_flush_releases(tgt);
    if (tgt->submit_seq > tgt->completed_seq) {
        if (tgt->pending_rel_count >= BP_MAX_PENDING_REL) {
            vkDeviceWaitIdle(tgt->dev->device);
            tgt->completed_seq = tgt->submit_seq;
            for (uint32_t i = 0; i < BP_FRAMES_IN_FLIGHT; i++) {
                tgt->slot_submitted[i] = false;
                bp_destroy_frame_sems(tgt, i);
            }
            bp_vk_target_flush_releases(tgt);
            if (t->wpe_buffer && t->release_fn) t->release_fn(t->release_ctx, t->wpe_buffer);
            bp_destroy_tex_res(tgt->dev, t);
            return;
        }
        tgt->pending_rel[tgt->pending_rel_count++] = (BpPendingRelease){
            .image = t->image,
            .mem = t->mem,
            .view = t->view,
            .dset = t->dset,
            .wpe_buffer = t->wpe_buffer,
            .release_fn = t->release_fn,
            .release_ctx = t->release_ctx,
            .retire_seq = tgt->submit_seq,
        };
        t->image = VK_NULL_HANDLE;
        t->mem = VK_NULL_HANDLE;
        t->view = VK_NULL_HANDLE;
        t->dset = VK_NULL_HANDLE;
        t->valid = false;
        t->is_dmabuf = false;
        t->acquired = false;
        t->wpe_buffer = NULL;
        t->release_fn = NULL;
        t->release_ctx = NULL;
    } else {
        if (t->wpe_buffer && t->release_fn) t->release_fn(t->release_ctx, t->wpe_buffer);
        bp_destroy_tex_res(tgt->dev, t);
    }
}

void bp_vk_target_flush_releases(BpVkTarget *tgt) {
    if (!tgt) return;
    for (uint32_t i = 0; i < BP_FRAMES_IN_FLIGHT; i++) {
        if (tgt->slot_submitted[i] && vkGetFenceStatus(tgt->dev->device, tgt->fences[i]) == VK_SUCCESS) {
            if (tgt->slot_seq[i] > tgt->completed_seq) tgt->completed_seq = tgt->slot_seq[i];
            tgt->slot_submitted[i] = false;
            bp_destroy_frame_sems(tgt, i);
        }
    }
    uint32_t keep = 0;
    for (uint32_t i = 0; i < tgt->pending_rel_count; i++) {
        BpPendingRelease *pr = &tgt->pending_rel[i];
        if (pr->retire_seq <= tgt->completed_seq) {
            if (pr->wpe_buffer && pr->release_fn) pr->release_fn(pr->release_ctx, pr->wpe_buffer);
            if (pr->dset && tgt->desc_pool) vkFreeDescriptorSets(tgt->dev->device, tgt->desc_pool, 1, &pr->dset);
            if (pr->view) vkDestroyImageView(tgt->dev->device, pr->view, NULL);
            if (pr->image) vkDestroyImage(tgt->dev->device, pr->image, NULL);
            if (pr->mem) vkFreeMemory(tgt->dev->device, pr->mem, NULL);
        } else {
            tgt->pending_rel[keep++] = *pr;
        }
    }
    tgt->pending_rel_count = keep;
}

static void bp_destroy_offscreen(BpVkTarget *tgt) {
    VkDevice d = tgt->dev->device;
    if (tgt->off_fb) { vkDestroyFramebuffer(d, tgt->off_fb, NULL); tgt->off_fb = VK_NULL_HANDLE; }
    if (tgt->off_view) { vkDestroyImageView(d, tgt->off_view, NULL); tgt->off_view = VK_NULL_HANDLE; }
    if (tgt->off_image) { vkDestroyImage(d, tgt->off_image, NULL); tgt->off_image = VK_NULL_HANDLE; }
    if (tgt->off_mem) { vkFreeMemory(d, tgt->off_mem, NULL); tgt->off_mem = VK_NULL_HANDLE; }
    tgt->has_last_offscreen = false;
}

static bool bp_create_offscreen(BpVkTarget *tgt) {
    bp_destroy_offscreen(tgt);
    BpVkDevice *dev = tgt->dev;
    VkImageCreateInfo ici = {
        .sType = VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO,
        .imageType = VK_IMAGE_TYPE_2D,
        .format = tgt->color_fmt,
        .extent = { tgt->width_px, tgt->height_px, 1 },
        .mipLevels = 1,
        .arrayLayers = 1,
        .samples = VK_SAMPLE_COUNT_1_BIT,
        .tiling = VK_IMAGE_TILING_OPTIMAL,
        .usage = VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT | VK_IMAGE_USAGE_TRANSFER_SRC_BIT,
        .sharingMode = VK_SHARING_MODE_EXCLUSIVE,
        .initialLayout = VK_IMAGE_LAYOUT_UNDEFINED,
    };
    if (vkCreateImage(dev->device, &ici, NULL, &tgt->off_image) != VK_SUCCESS) return false;
    VkMemoryRequirements req;
    vkGetImageMemoryRequirements(dev->device, tgt->off_image, &req);
    int mt = bp_find_mem_type(dev, req.memoryTypeBits, VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT);
    if (mt < 0) mt = bp_find_mem_type(dev, req.memoryTypeBits, 0);
    VkMemoryAllocateInfo mai = {
        .sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO,
        .allocationSize = req.size,
        .memoryTypeIndex = (uint32_t)mt,
    };
    if (vkAllocateMemory(dev->device, &mai, NULL, &tgt->off_mem) != VK_SUCCESS ||
        vkBindImageMemory(dev->device, tgt->off_image, tgt->off_mem, 0) != VK_SUCCESS) {
        bp_destroy_offscreen(tgt);
        return false;
    }
    VkImageViewCreateInfo ivci = {
        .sType = VK_STRUCTURE_TYPE_IMAGE_VIEW_CREATE_INFO,
        .image = tgt->off_image,
        .viewType = VK_IMAGE_VIEW_TYPE_2D,
        .format = tgt->color_fmt,
        .subresourceRange = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, 1 },
    };
    if (vkCreateImageView(dev->device, &ivci, NULL, &tgt->off_view) != VK_SUCCESS) {
        bp_destroy_offscreen(tgt);
        return false;
    }
    VkFramebufferCreateInfo fbci = {
        .sType = VK_STRUCTURE_TYPE_FRAMEBUFFER_CREATE_INFO,
        .renderPass = tgt->render_pass,
        .attachmentCount = 1,
        .pAttachments = &tgt->off_view,
        .width = tgt->width_px,
        .height = tgt->height_px,
        .layers = 1,
    };
    if (vkCreateFramebuffer(dev->device, &fbci, NULL, &tgt->off_fb) != VK_SUCCESS) {
        bp_destroy_offscreen(tgt);
        return false;
    }
    return true;
}

static void bp_destroy_swapchain(BpVkTarget *tgt) {
    VkDevice d = tgt->dev->device;
    for (uint32_t i = 0; i < BP_FRAMES_IN_FLIGHT; i++) {
        if (tgt->img_avail[i]) vkDestroySemaphore(d, tgt->img_avail[i], NULL);
        tgt->img_avail[i] = VK_NULL_HANDLE;
    }
    for (uint32_t i = 0; i < tgt->sc_count; i++) {
        if (tgt->sc_render_done[i]) vkDestroySemaphore(d, tgt->sc_render_done[i], NULL);
        tgt->sc_render_done[i] = VK_NULL_HANDLE;
        if (tgt->sc_fbs[i]) vkDestroyFramebuffer(d, tgt->sc_fbs[i], NULL);
        if (tgt->sc_views[i]) vkDestroyImageView(d, tgt->sc_views[i], NULL);
        tgt->sc_fbs[i] = VK_NULL_HANDLE;
        tgt->sc_views[i] = VK_NULL_HANDLE;
    }
    tgt->sc_count = 0;
    if (tgt->swapchain) {
        vkDestroySwapchainKHR(d, tgt->swapchain, NULL);
        tgt->swapchain = VK_NULL_HANDLE;
    }
}

static bool bp_create_swapchain(BpVkTarget *tgt) {
    if (tgt->headless || !tgt->surface) return true;
    BpVkDevice *dev = tgt->dev;
    if (vkDeviceWaitIdle(dev->device) != VK_SUCCESS) return false;
    bp_destroy_swapchain(tgt);

    VkSurfaceCapabilitiesKHR caps;
    if (vkGetPhysicalDeviceSurfaceCapabilitiesKHR(dev->phys, tgt->surface, &caps) != VK_SUCCESS) return false;
    uint32_t w = tgt->width_px, h = tgt->height_px;
    if (caps.currentExtent.width != UINT32_MAX && caps.currentExtent.width > 0) {
        w = caps.currentExtent.width;
        h = caps.currentExtent.height;
    }
    if (w < caps.minImageExtent.width) w = caps.minImageExtent.width;
    if (h < caps.minImageExtent.height) h = caps.minImageExtent.height;
    if (w > caps.maxImageExtent.width) w = caps.maxImageExtent.width;
    if (h > caps.maxImageExtent.height) h = caps.maxImageExtent.height;
    if (w == 0 || h == 0) return false;
    tgt->width_px = w;
    tgt->height_px = h;

    const uint32_t capacity = sizeof(tgt->sc_images) / sizeof(tgt->sc_images[0]);
    if (caps.minImageCount > capacity) return false;
    uint32_t count = caps.minImageCount + 1;
    if (caps.maxImageCount > 0 && count > caps.maxImageCount) count = caps.maxImageCount;
    if (count > capacity) count = capacity;

    VkCompositeAlphaFlagBitsKHR alpha = VK_COMPOSITE_ALPHA_OPAQUE_BIT_KHR;
    if (caps.supportedCompositeAlpha & VK_COMPOSITE_ALPHA_PRE_MULTIPLIED_BIT_KHR) {
        alpha = VK_COMPOSITE_ALPHA_PRE_MULTIPLIED_BIT_KHR;
    }
    VkSwapchainCreateInfoKHR sci = {
        .sType = VK_STRUCTURE_TYPE_SWAPCHAIN_CREATE_INFO_KHR,
        .surface = tgt->surface,
        .minImageCount = count,
        .imageFormat = tgt->color_fmt,
        .imageColorSpace = VK_COLOR_SPACE_SRGB_NONLINEAR_KHR,
        .imageExtent = { w, h },
        .imageArrayLayers = 1,
        .imageUsage = VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT | VK_IMAGE_USAGE_TRANSFER_SRC_BIT,
        .imageSharingMode = VK_SHARING_MODE_EXCLUSIVE,
        .preTransform = caps.currentTransform,
        .compositeAlpha = alpha,
        .presentMode = VK_PRESENT_MODE_FIFO_KHR,
        .clipped = VK_TRUE,
    };
    VkSwapchainKHR swapchain;
    if (vkCreateSwapchainKHR(dev->device, &sci, NULL, &swapchain) != VK_SUCCESS) return false;
    tgt->swapchain = swapchain;
    // Reject VK_INCOMPLETE: acquisition can return any image in the swapchain.
    count = capacity;
    if (vkGetSwapchainImagesKHR(dev->device, swapchain, &count, tgt->sc_images) != VK_SUCCESS || !count) goto fail;
    tgt->sc_count = count;
    VkSemaphoreCreateInfo sem_info = { .sType = VK_STRUCTURE_TYPE_SEMAPHORE_CREATE_INFO };
    VkSemaphore sem;
    // Rebuild acquire semaphores too: a failed submit never consumed its acquire signal.
    for (uint32_t i = 0; i < BP_FRAMES_IN_FLIGHT; i++) {
        if (vkCreateSemaphore(dev->device, &sem_info, NULL, &sem) != VK_SUCCESS) goto fail;
        tgt->img_avail[i] = sem;
    }
    for (uint32_t i = 0; i < tgt->sc_count; i++) {
        // Reacquiring this image and waiting on img_avail orders reuse after presentation.
        if (vkCreateSemaphore(dev->device, &sem_info, NULL, &sem) != VK_SUCCESS) goto fail;
        tgt->sc_render_done[i] = sem;
        VkImageViewCreateInfo ivci = {
            .sType = VK_STRUCTURE_TYPE_IMAGE_VIEW_CREATE_INFO,
            .image = tgt->sc_images[i],
            .viewType = VK_IMAGE_VIEW_TYPE_2D,
            .format = tgt->color_fmt,
            .subresourceRange = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, 1 },
        };
        VkImageView view;
        if (vkCreateImageView(dev->device, &ivci, NULL, &view) != VK_SUCCESS) goto fail;
        tgt->sc_views[i] = view;
        VkFramebufferCreateInfo fbci = {
            .sType = VK_STRUCTURE_TYPE_FRAMEBUFFER_CREATE_INFO,
            .renderPass = tgt->render_pass,
            .attachmentCount = 1,
            .pAttachments = &tgt->sc_views[i],
            .width = w,
            .height = h,
            .layers = 1,
        };
        VkFramebuffer fb;
        if (vkCreateFramebuffer(dev->device, &fbci, NULL, &fb) != VK_SUCCESS) goto fail;
        tgt->sc_fbs[i] = fb;
    }
    tgt->swapchain_dirty = false;
    return true;

fail:
    bp_destroy_swapchain(tgt);
    return false;
}

static bool bp_init_target_common(BpVkTarget *tgt, uint32_t width_pt, uint32_t height_pt, uint32_t scale_120) {
    BpVkDevice *dev = tgt->dev;
    VkDevice d = dev->device;
    tgt->width_pt = width_pt ? width_pt : 640;
    tgt->height_pt = height_pt ? height_pt : 480;
    tgt->scale_120 = scale_120 ? scale_120 : 120;
    tgt->scale = (float)tgt->scale_120 / 120.0f;
    tgt->width_px = (tgt->width_pt * tgt->scale_120 + 60u) / 120u;
    tgt->height_px = (tgt->height_pt * tgt->scale_120 + 60u) / 120u;
    if (tgt->width_px == 0) tgt->width_px = 1;
    if (tgt->height_px == 0) tgt->height_px = 1;

    for (uint32_t i = 0; i < BP_TOTAL_TEX_SLOTS; i++) tgt->textures[i].wait_fence_fd = -1;
    tgt->dummy_tex.wait_fence_fd = -1;

    tgt->color_fmt = VK_FORMAT_B8G8R8A8_SRGB;
    tgt->color_is_bgra = true;
    if (tgt->headless) {
        VkFormatProperties fp;
        vkGetPhysicalDeviceFormatProperties(dev->phys, VK_FORMAT_R8G8B8A8_SRGB, &fp);
        if ((fp.optimalTilingFeatures & (VK_FORMAT_FEATURE_COLOR_ATTACHMENT_BIT | VK_FORMAT_FEATURE_TRANSFER_SRC_BIT)) ==
            (VK_FORMAT_FEATURE_COLOR_ATTACHMENT_BIT | VK_FORMAT_FEATURE_TRANSFER_SRC_BIT)) {
            tgt->color_fmt = VK_FORMAT_R8G8B8A8_SRGB;
            tgt->color_is_bgra = false;
        }
    }

    VkAttachmentDescription att = {
        .format = tgt->color_fmt,
        .samples = VK_SAMPLE_COUNT_1_BIT,
        .loadOp = VK_ATTACHMENT_LOAD_OP_CLEAR,
        .storeOp = VK_ATTACHMENT_STORE_OP_STORE,
        .stencilLoadOp = VK_ATTACHMENT_LOAD_OP_DONT_CARE,
        .stencilStoreOp = VK_ATTACHMENT_STORE_OP_DONT_CARE,
        .initialLayout = VK_IMAGE_LAYOUT_UNDEFINED,
        .finalLayout = tgt->headless ? VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL : VK_IMAGE_LAYOUT_PRESENT_SRC_KHR,
    };
    VkAttachmentReference aref = { .attachment = 0, .layout = VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL };
    VkSubpassDescription sub = {
        .pipelineBindPoint = VK_PIPELINE_BIND_POINT_GRAPHICS,
        .colorAttachmentCount = 1,
        .pColorAttachments = &aref,
    };
    VkSubpassDependency dep = {
        .srcSubpass = VK_SUBPASS_EXTERNAL,
        .dstSubpass = 0,
        .srcStageMask = VK_PIPELINE_STAGE_COLOR_ATTACHMENT_OUTPUT_BIT | VK_PIPELINE_STAGE_TRANSFER_BIT,
        .dstStageMask = VK_PIPELINE_STAGE_COLOR_ATTACHMENT_OUTPUT_BIT,
        .dstAccessMask = VK_ACCESS_COLOR_ATTACHMENT_WRITE_BIT | VK_ACCESS_COLOR_ATTACHMENT_READ_BIT,
    };
    VkRenderPassCreateInfo rpci = {
        .sType = VK_STRUCTURE_TYPE_RENDER_PASS_CREATE_INFO,
        .attachmentCount = 1,
        .pAttachments = &att,
        .subpassCount = 1,
        .pSubpasses = &sub,
        .dependencyCount = 1,
        .pDependencies = &dep,
    };
    if (vkCreateRenderPass(d, &rpci, NULL, &tgt->render_pass) != VK_SUCCESS) return false;

    VkDescriptorSetLayoutBinding b0[] = {
        { 0, VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER, 1, VK_SHADER_STAGE_ALL_GRAPHICS, NULL },
        { 1, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1, VK_SHADER_STAGE_ALL_GRAPHICS, NULL },
        { 2, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1, VK_SHADER_STAGE_ALL_GRAPHICS, NULL },
        { 3, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1, VK_SHADER_STAGE_FRAGMENT_BIT, NULL },
        { 4, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1, VK_SHADER_STAGE_ALL_GRAPHICS, NULL },
        { 5, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1, VK_SHADER_STAGE_ALL_GRAPHICS, NULL },
        { 6, VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER, 1, VK_SHADER_STAGE_FRAGMENT_BIT, NULL },
        { 8, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1, VK_SHADER_STAGE_VERTEX_BIT, NULL },
        { 9, VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER, 1, VK_SHADER_STAGE_FRAGMENT_BIT, NULL },
    };
    VkDescriptorSetLayoutCreateInfo dsl0 = {
        .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO,
        .bindingCount = (uint32_t)(sizeof(b0) / sizeof(b0[0])),
        .pBindings = b0,
    };
    VkDescriptorSetLayoutBinding b1 = { 0, VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER, 1, VK_SHADER_STAGE_FRAGMENT_BIT, NULL };
    VkDescriptorSetLayoutCreateInfo dsl1 = {
        .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO,
        .bindingCount = 1,
        .pBindings = &b1,
    };
    if (vkCreateDescriptorSetLayout(d, &dsl0, NULL, &tgt->frame_dsl) != VK_SUCCESS ||
        vkCreateDescriptorSetLayout(d, &dsl1, NULL, &tgt->image_dsl) != VK_SUCCESS) return false;

    VkPipelineLayoutCreateInfo pl0 = {
        .sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO,
        .setLayoutCount = 1,
        .pSetLayouts = &tgt->frame_dsl,
    };
    VkDescriptorSetLayout both[2] = { tgt->frame_dsl, tgt->image_dsl };
    VkPipelineLayoutCreateInfo pl1 = {
        .sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO,
        .setLayoutCount = 2,
        .pSetLayouts = both,
    };
    if (vkCreatePipelineLayout(d, &pl0, NULL, &tgt->frame_pl) != VK_SUCCESS ||
        vkCreatePipelineLayout(d, &pl1, NULL, &tgt->image_pl) != VK_SUCCESS) return false;

    tgt->quad_pso = bp_make_pipeline(tgt, tgt->frame_pl, k_quad_vert_spv, sizeof(k_quad_vert_spv),
                                     k_quad_frag_spv, sizeof(k_quad_frag_spv),
                                     VK_BLEND_FACTOR_ONE, VK_BLEND_FACTOR_ONE_MINUS_SRC_ALPHA);
    tgt->vibrancy_pso = bp_make_pipeline(tgt, tgt->frame_pl, k_quad_vert_spv, sizeof(k_quad_vert_spv),
                                         k_vibrancy_frag_spv, sizeof(k_vibrancy_frag_spv),
                                         VK_BLEND_FACTOR_ZERO, VK_BLEND_FACTOR_ONE_MINUS_SRC_ALPHA);
    tgt->glyph_pso = bp_make_pipeline(tgt, tgt->frame_pl, k_glyph_vert_spv, sizeof(k_glyph_vert_spv),
                                      k_glyph_frag_spv, sizeof(k_glyph_frag_spv),
                                      VK_BLEND_FACTOR_ONE, VK_BLEND_FACTOR_ONE_MINUS_SRC_ALPHA);
    tgt->tri_pso = bp_make_pipeline(tgt, tgt->frame_pl, k_tri_vert_spv, sizeof(k_tri_vert_spv),
                                    k_tri_frag_spv, sizeof(k_tri_frag_spv),
                                    VK_BLEND_FACTOR_ONE, VK_BLEND_FACTOR_ONE_MINUS_SRC_ALPHA);
    tgt->stroke_pso = bp_make_pipeline(tgt, tgt->frame_pl, k_stroke_vert_spv, sizeof(k_stroke_vert_spv),
                                       k_stroke_frag_spv, sizeof(k_stroke_frag_spv),
                                       VK_BLEND_FACTOR_ONE, VK_BLEND_FACTOR_ONE_MINUS_SRC_ALPHA);
    tgt->image_pso = bp_make_pipeline(tgt, tgt->image_pl, k_image_vert_spv, sizeof(k_image_vert_spv),
                                      k_image_frag_spv, sizeof(k_image_frag_spv),
                                      VK_BLEND_FACTOR_ONE, VK_BLEND_FACTOR_ONE_MINUS_SRC_ALPHA);
    if (!tgt->quad_pso || !tgt->vibrancy_pso || !tgt->glyph_pso ||
        !tgt->tri_pso || !tgt->stroke_pso || !tgt->image_pso) return false;

    VkCommandPoolCreateInfo cpci = {
        .sType = VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO,
        .flags = VK_COMMAND_POOL_CREATE_RESET_COMMAND_BUFFER_BIT,
        .queueFamilyIndex = dev->queue_family,
    };
    if (vkCreateCommandPool(d, &cpci, NULL, &tgt->cmd_pool) != VK_SUCCESS) return false;

    VkCommandBufferAllocateInfo cbai = {
        .sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO,
        .commandPool = tgt->cmd_pool,
        .level = VK_COMMAND_BUFFER_LEVEL_PRIMARY,
        .commandBufferCount = BP_FRAMES_IN_FLIGHT,
    };
    if (vkAllocateCommandBuffers(d, &cbai, tgt->cmds) != VK_SUCCESS) return false;

    VkFenceCreateInfo fci = { .sType = VK_STRUCTURE_TYPE_FENCE_CREATE_INFO, .flags = VK_FENCE_CREATE_SIGNALED_BIT };
    for (uint32_t i = 0; i < BP_FRAMES_IN_FLIGHT; i++) {
        if (vkCreateFence(d, &fci, NULL, &tgt->fences[i]) != VK_SUCCESS) return false;
    }

    VkSamplerCreateInfo smci = {
        .sType = VK_STRUCTURE_TYPE_SAMPLER_CREATE_INFO,
        .magFilter = VK_FILTER_LINEAR,
        .minFilter = VK_FILTER_LINEAR,
        .mipmapMode = VK_SAMPLER_MIPMAP_MODE_NEAREST,
        .addressModeU = VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE,
        .addressModeV = VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE,
        .addressModeW = VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE,
    };
    if (vkCreateSampler(d, &smci, NULL, &tgt->atlas_samp) != VK_SUCCESS ||
        vkCreateSampler(d, &smci, NULL, &tgt->image_samp) != VK_SUCCESS) return false;

    VkDescriptorPoolSize ps[] = {
        { VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER, 4u * BP_FRAMES_IN_FLIGHT },
        { VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 8u * BP_FRAMES_IN_FLIGHT },
        { VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER, BP_TOTAL_TEX_SLOTS + BP_MAX_PENDING_REL + BP_FRAMES_IN_FLIGHT + 8u },
    };
    VkDescriptorPoolCreateInfo dpci = {
        .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO,
        .flags = VK_DESCRIPTOR_POOL_CREATE_FREE_DESCRIPTOR_SET_BIT,
        .maxSets = BP_TOTAL_TEX_SLOTS + BP_MAX_PENDING_REL + BP_FRAMES_IN_FLIGHT + 16u,
        .poolSizeCount = (uint32_t)(sizeof(ps) / sizeof(ps[0])),
        .pPoolSizes = ps,
    };
    if (vkCreateDescriptorPool(d, &dpci, NULL, &tgt->desc_pool) != VK_SUCCESS) return false;

    for (uint32_t i = 0; i < BP_FRAMES_IN_FLIGHT; i++) {
        if (!bp_create_host_buf(dev, &tgt->uni_buf[i], sizeof(BpFrameUniforms), VK_BUFFER_USAGE_UNIFORM_BUFFER_BIT) ||
            !bp_create_host_buf(dev, &tgt->tp_buf[i], sizeof(BpTargetPxUbo), VK_BUFFER_USAGE_UNIFORM_BUFFER_BIT) ||
            !bp_create_host_buf(dev, &tgt->quad_buf[i], BP_MAX_QUADS * sizeof(BpQuadInst), VK_BUFFER_USAGE_STORAGE_BUFFER_BIT) ||
            !bp_create_host_buf(dev, &tgt->glyph_buf[i], BP_MAX_GLYPHS * sizeof(BpGlyphInst), VK_BUFFER_USAGE_STORAGE_BUFFER_BIT) ||
            !bp_create_host_buf(dev, &tgt->clip_buf[i], BP_CLIP_CAP * sizeof(BpClipRect), VK_BUFFER_USAGE_STORAGE_BUFFER_BIT) ||
            !bp_create_host_buf(dev, &tgt->stroke_buf[i], BP_MAX_STROKES * sizeof(BpStrokeInst), VK_BUFFER_USAGE_STORAGE_BUFFER_BIT) ||
            !bp_create_host_buf(dev, &tgt->image_buf[i], BP_MAX_IMAGES_INST * sizeof(BpImageInst), VK_BUFFER_USAGE_STORAGE_BUFFER_BIT) ||
            !bp_create_host_buf(dev, &tgt->tri_buf[i], BP_MAX_TRIS * sizeof(BpTriInst), VK_BUFFER_USAGE_STORAGE_BUFFER_BIT)) {
            return false;
        }
    }

    VkImageCreateInfo aci = {
        .sType = VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO,
        .imageType = VK_IMAGE_TYPE_2D,
        .format = VK_FORMAT_R8_UNORM,
        .extent = { BP_ATLAS_DIM, BP_ATLAS_DIM, 1 },
        .mipLevels = 1,
        .arrayLayers = 1,
        .samples = VK_SAMPLE_COUNT_1_BIT,
        .tiling = VK_IMAGE_TILING_OPTIMAL,
        .usage = VK_IMAGE_USAGE_SAMPLED_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT,
        .initialLayout = VK_IMAGE_LAYOUT_UNDEFINED,
    };
    if (vkCreateImage(d, &aci, NULL, &tgt->atlas_img) != VK_SUCCESS) return false;
    VkMemoryRequirements areq;
    vkGetImageMemoryRequirements(d, tgt->atlas_img, &areq);
    int amt = bp_find_mem_type(dev, areq.memoryTypeBits, VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT);
    VkMemoryAllocateInfo amai = { .sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO, .allocationSize = areq.size, .memoryTypeIndex = (uint32_t)amt };
    if (vkAllocateMemory(d, &amai, NULL, &tgt->atlas_mem) != VK_SUCCESS ||
        vkBindImageMemory(d, tgt->atlas_img, tgt->atlas_mem, 0) != VK_SUCCESS) return false;
    VkImageViewCreateInfo avci = {
        .sType = VK_STRUCTURE_TYPE_IMAGE_VIEW_CREATE_INFO,
        .image = tgt->atlas_img,
        .viewType = VK_IMAGE_VIEW_TYPE_2D,
        .format = VK_FORMAT_R8_UNORM,
        .subresourceRange = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, 1 },
    };
    if (vkCreateImageView(d, &avci, NULL, &tgt->atlas_view) != VK_SUCCESS) return false;

    VkImageCreateInfo dci = {
        .sType = VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO,
        .imageType = VK_IMAGE_TYPE_2D,
        .format = VK_FORMAT_R8G8B8A8_SRGB,
        .extent = { 1, 1, 1 },
        .mipLevels = 1,
        .arrayLayers = 1,
        .samples = VK_SAMPLE_COUNT_1_BIT,
        .tiling = VK_IMAGE_TILING_OPTIMAL,
        .usage = VK_IMAGE_USAGE_SAMPLED_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT,
        .initialLayout = VK_IMAGE_LAYOUT_UNDEFINED,
    };
    vkCreateImage(d, &dci, NULL, &tgt->dummy_tex.image);
    VkMemoryRequirements dreq;
    vkGetImageMemoryRequirements(d, tgt->dummy_tex.image, &dreq);
    int dmt = bp_find_mem_type(dev, dreq.memoryTypeBits, VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT);
    VkMemoryAllocateInfo dmai = { .sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO, .allocationSize = dreq.size, .memoryTypeIndex = (uint32_t)dmt };
    vkAllocateMemory(d, &dmai, NULL, &tgt->dummy_tex.mem);
    vkBindImageMemory(d, tgt->dummy_tex.image, tgt->dummy_tex.mem, 0);
    VkImageViewCreateInfo dvci = {
        .sType = VK_STRUCTURE_TYPE_IMAGE_VIEW_CREATE_INFO,
        .image = tgt->dummy_tex.image,
        .viewType = VK_IMAGE_VIEW_TYPE_2D,
        .format = VK_FORMAT_R8G8B8A8_SRGB,
        .subresourceRange = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, 1 },
    };
    vkCreateImageView(d, &dvci, NULL, &tgt->dummy_tex.view);
    uint8_t zero4[4] = { 0, 0, 0, 0 };
    bp_upload_image_data(tgt, tgt->dummy_tex.image, 1, 1, 4, 4, zero4,
                         VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL);
    tgt->dummy_tex.dset = bp_alloc_image_dset(tgt);
    bp_update_image_dset(tgt, tgt->dummy_tex.dset, tgt->dummy_tex.view);

    VkDescriptorSetLayout layouts[BP_FRAMES_IN_FLIGHT];
    for (uint32_t i = 0; i < BP_FRAMES_IN_FLIGHT; i++) layouts[i] = tgt->frame_dsl;
    VkDescriptorSetAllocateInfo dsai = {
        .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO,
        .descriptorPool = tgt->desc_pool,
        .descriptorSetCount = BP_FRAMES_IN_FLIGHT,
        .pSetLayouts = layouts,
    };
    if (vkAllocateDescriptorSets(d, &dsai, tgt->dsets) != VK_SUCCESS) return false;

    VkDescriptorImageInfo ii_atlas = { tgt->atlas_samp, tgt->atlas_view, VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL };
    for (uint32_t i = 0; i < BP_FRAMES_IN_FLIGHT; i++) {
        VkDescriptorBufferInfo bi_uni = { tgt->uni_buf[i].buf, 0, sizeof(BpFrameUniforms) };
        VkDescriptorBufferInfo bi_q = { tgt->quad_buf[i].buf, 0, tgt->quad_buf[i].size };
        VkDescriptorBufferInfo bi_g = { tgt->glyph_buf[i].buf, 0, tgt->glyph_buf[i].size };
        VkDescriptorBufferInfo bi_c = { tgt->clip_buf[i].buf, 0, tgt->clip_buf[i].size };
        VkDescriptorBufferInfo bi_s = { tgt->stroke_buf[i].buf, 0, tgt->stroke_buf[i].size };
        VkDescriptorBufferInfo bi_i = { tgt->image_buf[i].buf, 0, tgt->image_buf[i].size };
        VkDescriptorBufferInfo bi_t = { tgt->tri_buf[i].buf, 0, tgt->tri_buf[i].size };
        VkDescriptorBufferInfo bi_tp = { tgt->tp_buf[i].buf, 0, sizeof(BpTargetPxUbo) };

        VkWriteDescriptorSet writes[9] = {
            { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = tgt->dsets[i], .dstBinding = 0, .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER, .pBufferInfo = &bi_uni },
            { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = tgt->dsets[i], .dstBinding = 1, .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .pBufferInfo = &bi_q },
            { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = tgt->dsets[i], .dstBinding = 2, .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .pBufferInfo = &bi_g },
            { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = tgt->dsets[i], .dstBinding = 3, .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .pBufferInfo = &bi_c },
            { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = tgt->dsets[i], .dstBinding = 4, .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .pBufferInfo = &bi_s },
            { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = tgt->dsets[i], .dstBinding = 5, .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .pBufferInfo = &bi_i },
            { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = tgt->dsets[i], .dstBinding = 6, .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER, .pImageInfo = &ii_atlas },
            { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = tgt->dsets[i], .dstBinding = 8, .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .pBufferInfo = &bi_t },
            { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = tgt->dsets[i], .dstBinding = 9, .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER, .pBufferInfo = &bi_tp },
        };
        vkUpdateDescriptorSets(d, 9, writes, 0, NULL);
    }

    tgt->text = bp_text_create(tgt->scale);
    if (!tgt->text) return false;
    bp_upload_image_data(tgt, tgt->atlas_img, BP_ATLAS_DIM, BP_ATLAS_DIM, BP_ATLAS_DIM, 1,
                         bp_text_atlas(tgt->text), VK_IMAGE_LAYOUT_UNDEFINED,
                         VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL);
    tgt->atlas_initialized = true;

    tgt->quad_scratch = calloc(BP_MAX_QUADS, sizeof(BpQuadInst));
    tgt->tri_scratch = calloc(BP_MAX_TRIS, sizeof(BpTriInst));
    tgt->img_scratch = calloc(BP_MAX_IMAGES_INST, sizeof(BpImageInst));
    tgt->stroke_scratch = calloc(BP_MAX_STROKES, sizeof(BpStrokeInst));
    tgt->glyph_scratch = calloc(BP_MAX_GLYPHS, sizeof(BpGlyphInst));
    tgt->clip_scratch = calloc(BP_CLIP_CAP, sizeof(BpClipRect));
    if (!tgt->quad_scratch || !tgt->tri_scratch || !tgt->img_scratch ||
        !tgt->stroke_scratch || !tgt->glyph_scratch || !tgt->clip_scratch) return false;

    return tgt->headless ? bp_create_offscreen(tgt) : bp_create_swapchain(tgt);
}

BpVkTarget *bp_vk_target_create_headless(BpVkDevice *dev, uint32_t width_pt, uint32_t height_pt, float scale) {
    if (!dev) return NULL;
    BpVkTarget *tgt = calloc(1, sizeof(*tgt));
    if (!tgt) return NULL;
    tgt->dev = dev;
    tgt->headless = true;
    uint32_t scale_120 = (uint32_t)llroundf((scale >= 0.25f ? scale : 1.0f) * 120.0f);
    if (!bp_init_target_common(tgt, width_pt, height_pt, scale_120)) {
        bp_vk_target_destroy(tgt);
        return NULL;
    }
    return tgt;
}

BpVkTarget *bp_vk_target_create_wayland(BpVkDevice *dev, void *wl_display, void *wl_surface,
                                        uint32_t width_pt, uint32_t height_pt, uint32_t scale_120) {
    if (!dev || !dev->has_wayland_surface || !wl_display || !wl_surface) return NULL;
    BpVkTarget *tgt = calloc(1, sizeof(*tgt));
    if (!tgt) return NULL;
    tgt->dev = dev;
    tgt->headless = false;
    VkWaylandSurfaceCreateInfoKHR wsci = {
        .sType = VK_STRUCTURE_TYPE_WAYLAND_SURFACE_CREATE_INFO_KHR,
        .display = (struct wl_display *)wl_display,
        .surface = (struct wl_surface *)wl_surface,
    };
    if (vkCreateWaylandSurfaceKHR(dev->instance, &wsci, NULL, &tgt->surface) != VK_SUCCESS) {
        free(tgt);
        return NULL;
    }
    VkBool32 supported = VK_FALSE;
    vkGetPhysicalDeviceSurfaceSupportKHR(dev->phys, dev->queue_family, tgt->surface, &supported);
    if (!supported || !bp_init_target_common(tgt, width_pt, height_pt, scale_120)) {
        bp_vk_target_destroy(tgt);
        return NULL;
    }
    return tgt;
}

void bp_vk_target_destroy(BpVkTarget *tgt) {
    if (!tgt) return;
    for (uint32_t i = 0; i < BP_MAX_MOUNTED_WIDGETS; i++) {
        if (tgt->widgets[i].active && tgt->widgets[i].ro_handle != 0u) {
            bp_host_w_memfd_unmap(tgt->widgets[i].ro_handle);
        }
        memset(&tgt->widgets[i], 0, sizeof(tgt->widgets[i]));
    }
    tgt->mounted_widget_count = 0;
    if (tgt->attached_wv) {
        bp_wpe_detach_target(tgt->attached_wv, tgt);
        tgt->attached_wv = NULL;
    }
    BpVkDevice *dev = tgt->dev;
    VkDevice d = dev->device;
    vkDeviceWaitIdle(d);
    for (uint32_t i = 0; i < BP_FRAMES_IN_FLIGHT; i++) {
        tgt->slot_submitted[i] = false;
        bp_destroy_frame_sems(tgt, i);
    }
    tgt->completed_seq = tgt->submit_seq;
    bp_vk_target_flush_releases(tgt);
    for (uint32_t i = 0; i < BP_TOTAL_TEX_SLOTS; i++) {
        if (tgt->textures[i].wpe_buffer && tgt->textures[i].release_fn) {
            tgt->textures[i].release_fn(tgt->textures[i].release_ctx, tgt->textures[i].wpe_buffer);
        }
        bp_destroy_tex_res(dev, &tgt->textures[i]);
    }
    bp_destroy_tex_res(dev, &tgt->dummy_tex);
    if (tgt->atlas_view) vkDestroyImageView(d, tgt->atlas_view, NULL);
    if (tgt->atlas_img) vkDestroyImage(d, tgt->atlas_img, NULL);
    if (tgt->atlas_mem) vkFreeMemory(d, tgt->atlas_mem, NULL);
    for (uint32_t i = 0; i < BP_FRAMES_IN_FLIGHT; i++) {
        bp_destroy_host_buf(dev, &tgt->uni_buf[i]);
        bp_destroy_host_buf(dev, &tgt->tp_buf[i]);
        bp_destroy_host_buf(dev, &tgt->quad_buf[i]);
        bp_destroy_host_buf(dev, &tgt->glyph_buf[i]);
        bp_destroy_host_buf(dev, &tgt->clip_buf[i]);
        bp_destroy_host_buf(dev, &tgt->stroke_buf[i]);
        bp_destroy_host_buf(dev, &tgt->image_buf[i]);
        bp_destroy_host_buf(dev, &tgt->tri_buf[i]);
    }
    bp_destroy_offscreen(tgt);
    bp_destroy_swapchain(tgt);
    if (tgt->surface) vkDestroySurfaceKHR(dev->instance, tgt->surface, NULL);
    if (tgt->desc_pool) vkDestroyDescriptorPool(d, tgt->desc_pool, NULL);
    if (tgt->atlas_samp) vkDestroySampler(d, tgt->atlas_samp, NULL);
    if (tgt->image_samp) vkDestroySampler(d, tgt->image_samp, NULL);
    for (uint32_t i = 0; i < BP_FRAMES_IN_FLIGHT; i++) {
        if (tgt->fences[i]) vkDestroyFence(d, tgt->fences[i], NULL);
    }
    if (tgt->cmd_pool) vkDestroyCommandPool(d, tgt->cmd_pool, NULL);
    if (tgt->quad_pso) vkDestroyPipeline(d, tgt->quad_pso, NULL);
    if (tgt->vibrancy_pso) vkDestroyPipeline(d, tgt->vibrancy_pso, NULL);
    if (tgt->glyph_pso) vkDestroyPipeline(d, tgt->glyph_pso, NULL);
    if (tgt->tri_pso) vkDestroyPipeline(d, tgt->tri_pso, NULL);
    if (tgt->stroke_pso) vkDestroyPipeline(d, tgt->stroke_pso, NULL);
    if (tgt->image_pso) vkDestroyPipeline(d, tgt->image_pso, NULL);
    if (tgt->frame_pl) vkDestroyPipelineLayout(d, tgt->frame_pl, NULL);
    if (tgt->image_pl) vkDestroyPipelineLayout(d, tgt->image_pl, NULL);
    if (tgt->frame_dsl) vkDestroyDescriptorSetLayout(d, tgt->frame_dsl, NULL);
    if (tgt->image_dsl) vkDestroyDescriptorSetLayout(d, tgt->image_dsl, NULL);
    if (tgt->render_pass) vkDestroyRenderPass(d, tgt->render_pass, NULL);
    bp_text_destroy(tgt->text);
    free(tgt->quad_scratch);
    free(tgt->tri_scratch);
    free(tgt->img_scratch);
    free(tgt->stroke_scratch);
    free(tgt->glyph_scratch);
    free(tgt->clip_scratch);
    free(tgt->w_quad_scratch);
    free(tgt->w_glyph_scratch);
    free(tgt->w_stroke_scratch);
    free(tgt->w_img_scratch);
    free(tgt);
}

void bp_vk_target_resize(BpVkTarget *tgt, uint32_t width_pt, uint32_t height_pt, uint32_t scale_120) {
    if (!tgt || width_pt == 0 || height_pt == 0) return;
    if (scale_120 == 0) scale_120 = tgt->scale_120;
    uint32_t new_w = (width_pt * scale_120 + 60u) / 120u;
    uint32_t new_h = (height_pt * scale_120 + 60u) / 120u;
    if (new_w == 0) new_w = 1;
    if (new_h == 0) new_h = 1;
    bool changed = (new_w != tgt->width_px || new_h != tgt->height_px || scale_120 != tgt->scale_120);
    tgt->width_pt = width_pt;
    tgt->height_pt = height_pt;
    tgt->scale_120 = scale_120;
    tgt->scale = (float)scale_120 / 120.0f;
    tgt->width_px = new_w;
    tgt->height_px = new_h;
    if (tgt->text) bp_text_set_scale(tgt->text, tgt->scale);
    if (changed) {
        if (tgt->headless) {
            vkDeviceWaitIdle(tgt->dev->device);
            bp_create_offscreen(tgt);
        } else {
            tgt->swapchain_dirty = true;
        }
    }
}

void bp_vk_target_set_theme(BpVkTarget *tgt, bool light) {
    if (tgt) tgt->light_theme = light;
}

bool bp_vk_target_register_face(BpVkTarget *tgt, uint32_t face, const uint8_t *spec, uint64_t len, uint32_t weight) {
    return tgt && tgt->text ? bp_text_register_face(tgt->text, face, spec, len, weight) : false;
}

static int32_t bp_resolve_tex_slot(uint32_t id) {
    if (id & BP_IMAGE_EXTERNAL) {
        uint32_t es = id & ~BP_IMAGE_EXTERNAL;
        if (es >= 1 && es <= BP_MAX_EXTERNAL) return (int32_t)(BP_MAX_IMAGES + es - 1);
        return -1;
    }
    if (id >= 1 && id <= BP_MAX_IMAGES) return (int32_t)(id - 1);
    return -1;
}

uint32_t bp_vk_target_upload_image(BpVkTarget *tgt, uint32_t slot, const uint8_t *rgba, uint64_t len, uint32_t w, uint32_t h) {
    if (!tgt || !rgba || w == 0 || w > UINT32_MAX / 4u || h == 0) return 0;
    uint32_t stride = w * 4u;
    if (h > len / stride) return 0;
    int32_t ix = bp_resolve_tex_slot(slot);
    if (ix < 0 || ix >= (int32_t)BP_MAX_IMAGES) return 0;
    BpVkDevice *dev = tgt->dev;
    BpVkTex *t = &tgt->textures[ix];
    bp_retire_tex_deferred(tgt, t);

    VkImageCreateInfo ici = {
        .sType = VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO,
        .imageType = VK_IMAGE_TYPE_2D,
        .format = VK_FORMAT_R8G8B8A8_SRGB,
        .extent = { w, h, 1 },
        .mipLevels = 1,
        .arrayLayers = 1,
        .samples = VK_SAMPLE_COUNT_1_BIT,
        .tiling = VK_IMAGE_TILING_OPTIMAL,
        .usage = VK_IMAGE_USAGE_SAMPLED_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT,
        .initialLayout = VK_IMAGE_LAYOUT_UNDEFINED,
    };
    if (vkCreateImage(dev->device, &ici, NULL, &t->image) != VK_SUCCESS) return 0;
    VkMemoryRequirements req;
    vkGetImageMemoryRequirements(dev->device, t->image, &req);
    int mt = bp_find_mem_type(dev, req.memoryTypeBits, VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT);
    VkMemoryAllocateInfo mai = { .sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO, .allocationSize = req.size, .memoryTypeIndex = (uint32_t)mt };
    if (vkAllocateMemory(dev->device, &mai, NULL, &t->mem) != VK_SUCCESS ||
        vkBindImageMemory(dev->device, t->image, t->mem, 0) != VK_SUCCESS) {
        bp_destroy_tex_res(dev, t);
        return 0;
    }
    VkImageViewCreateInfo ivci = {
        .sType = VK_STRUCTURE_TYPE_IMAGE_VIEW_CREATE_INFO,
        .image = t->image,
        .viewType = VK_IMAGE_VIEW_TYPE_2D,
        .format = VK_FORMAT_R8G8B8A8_SRGB,
        .subresourceRange = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, 1 },
    };
    if (vkCreateImageView(dev->device, &ivci, NULL, &t->view) != VK_SUCCESS) {
        bp_destroy_tex_res(dev, t);
        return 0;
    }
    bp_upload_image_data(tgt, t->image, w, h, stride, 4u, rgba,
                         VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL);
    if (!t->dset) t->dset = bp_alloc_image_dset(tgt);
    bp_update_image_dset(tgt, t->dset, t->view);
    t->width = w;
    t->height = h;
    t->img_flags = 0;
    t->valid = true;
    return slot;
}

void bp_vk_target_release_image(BpVkTarget *tgt, uint32_t slot) {
    if (!tgt) return;
    int32_t ix = bp_resolve_tex_slot(slot);
    if (ix < 0) return;
    bp_retire_tex_deferred(tgt, &tgt->textures[ix]);
}

bool bp_vk_target_import_dmabuf(BpVkTarget *tgt, uint32_t ext_slot,
                                uint32_t width, uint32_t height,
                                uint32_t fourcc, uint64_t modifier,
                                uint32_t n_planes, const int fds[4],
                                const uint32_t offsets[4], const uint32_t strides[4],
                                int rendering_fence_fd,
                                void *wpe_buffer, BpBufferReleaseFn release_fn, void *release_ctx,
                                uint32_t *out_img_flags) {
    if (!tgt || ext_slot < 1 || ext_slot > BP_MAX_EXTERNAL || width == 0 || height == 0 || n_planes == 0 || n_planes > 4) {
        return false;
    }
    BpVkDevice *dev = tgt->dev;
    if (!dev->pfn_get_mem_fd_props) return false;
    bool opaque = false;
    VkFormat vk_fmt = bp_fourcc_to_vk(fourcc, &opaque);
    if (vk_fmt == VK_FORMAT_UNDEFINED) return false;

    VkSubresourceLayout plane_layouts[4] = {0};
    for (uint32_t i = 0; i < n_planes; i++) {
        if (fds[i] < 0) return false;
        plane_layouts[i].offset = offsets[i];
        plane_layouts[i].rowPitch = strides[i];
    }
    if (n_planes > 1) {
        struct stat st0;
        if (fstat(fds[0], &st0) != 0) return false;
        for (uint32_t i = 1; i < n_planes; i++) {
            struct stat sti;
            if (fstat(fds[i], &sti) != 0 || sti.st_dev != st0.st_dev || sti.st_ino != st0.st_ino) {
                return false;
            }
        }
    }

    VkImageDrmFormatModifierExplicitCreateInfoEXT drm_create = {
        .sType = VK_STRUCTURE_TYPE_IMAGE_DRM_FORMAT_MODIFIER_EXPLICIT_CREATE_INFO_EXT,
        .drmFormatModifier = modifier,
        .drmFormatModifierPlaneCount = n_planes,
        .pPlaneLayouts = plane_layouts,
    };
    VkExternalMemoryImageCreateInfo ext_create = {
        .sType = VK_STRUCTURE_TYPE_EXTERNAL_MEMORY_IMAGE_CREATE_INFO,
        .pNext = &drm_create,
        .handleTypes = VK_EXTERNAL_MEMORY_HANDLE_TYPE_DMA_BUF_BIT_EXT,
    };
    VkImageCreateInfo ici = {
        .sType = VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO,
        .pNext = &ext_create,
        .imageType = VK_IMAGE_TYPE_2D,
        .format = vk_fmt,
        .extent = { width, height, 1 },
        .mipLevels = 1,
        .arrayLayers = 1,
        .samples = VK_SAMPLE_COUNT_1_BIT,
        .tiling = VK_IMAGE_TILING_DRM_FORMAT_MODIFIER_EXT,
        .usage = VK_IMAGE_USAGE_SAMPLED_BIT,
        .sharingMode = VK_SHARING_MODE_EXCLUSIVE,
        .initialLayout = VK_IMAGE_LAYOUT_UNDEFINED,
    };
    VkImage image = VK_NULL_HANDLE;
    if (vkCreateImage(dev->device, &ici, NULL, &image) != VK_SUCCESS) return false;

    VkImageMemoryRequirementsInfo2 rinfo = { .sType = VK_STRUCTURE_TYPE_IMAGE_MEMORY_REQUIREMENTS_INFO_2, .image = image };
    VkMemoryDedicatedRequirements ded_req = { .sType = VK_STRUCTURE_TYPE_MEMORY_DEDICATED_REQUIREMENTS };
    VkMemoryRequirements2 req2 = { .sType = VK_STRUCTURE_TYPE_MEMORY_REQUIREMENTS_2, .pNext = &ded_req };
    vkGetImageMemoryRequirements2(dev->device, &rinfo, &req2);

    // Always dup() plane fd before VkImportMemoryFdInfoKHR (Vulkan takes ownership on success).
    int import_fd = dup(fds[0]);
    if (import_fd < 0) {
        vkDestroyImage(dev->device, image, NULL);
        return false;
    }
    VkMemoryFdPropertiesKHR fd_props = { .sType = VK_STRUCTURE_TYPE_MEMORY_FD_PROPERTIES_KHR };
    if (dev->pfn_get_mem_fd_props(dev->device, VK_EXTERNAL_MEMORY_HANDLE_TYPE_DMA_BUF_BIT_EXT,
                                  import_fd, &fd_props) != VK_SUCCESS) {
        close(import_fd);
        vkDestroyImage(dev->device, image, NULL);
        return false;
    }
    int mt = bp_find_mem_type(dev, req2.memoryRequirements.memoryTypeBits & fd_props.memoryTypeBits, 0);
    if (mt < 0) {
        close(import_fd);
        vkDestroyImage(dev->device, image, NULL);
        return false;
    }

    VkMemoryDedicatedAllocateInfo ded_alloc = {
        .sType = VK_STRUCTURE_TYPE_MEMORY_DEDICATED_ALLOCATE_INFO,
        .image = image,
    };
    VkImportMemoryFdInfoKHR imp_info = {
        .sType = VK_STRUCTURE_TYPE_IMPORT_MEMORY_FD_INFO_KHR,
        .pNext = (ded_req.requiresDedicatedAllocation || ded_req.prefersDedicatedAllocation) ? &ded_alloc : NULL,
        .handleType = VK_EXTERNAL_MEMORY_HANDLE_TYPE_DMA_BUF_BIT_EXT,
        .fd = import_fd,
    };
    VkMemoryAllocateInfo mai = {
        .sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO,
        .pNext = &imp_info,
        .allocationSize = req2.memoryRequirements.size,
        .memoryTypeIndex = (uint32_t)mt,
    };
    VkDeviceMemory mem = VK_NULL_HANDLE;
    if (vkAllocateMemory(dev->device, &mai, NULL, &mem) != VK_SUCCESS) {
        close(import_fd);
        vkDestroyImage(dev->device, image, NULL);
        return false;
    }
    if (vkBindImageMemory(dev->device, image, mem, 0) != VK_SUCCESS) {
        vkFreeMemory(dev->device, mem, NULL);
        vkDestroyImage(dev->device, image, NULL);
        return false;
    }

    VkImageViewCreateInfo ivci = {
        .sType = VK_STRUCTURE_TYPE_IMAGE_VIEW_CREATE_INFO,
        .image = image,
        .viewType = VK_IMAGE_VIEW_TYPE_2D,
        .format = vk_fmt,
        .subresourceRange = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, 1 },
    };
    VkImageView view = VK_NULL_HANDLE;
    if (vkCreateImageView(dev->device, &ivci, NULL, &view) != VK_SUCCESS) {
        vkFreeMemory(dev->device, mem, NULL);
        vkDestroyImage(dev->device, image, NULL);
        return false;
    }

    int wait_fd = rendering_fence_fd;
    if (wait_fd < 0 && dev->has_explicit_sync) {
#ifdef DMA_BUF_IOCTL_EXPORT_SYNC_FILE
        struct dma_buf_export_sync_file ex = { .flags = DMA_BUF_SYNC_READ, .fd = -1 };
        if (ioctl(fds[0], DMA_BUF_IOCTL_EXPORT_SYNC_FILE, &ex) == 0 && ex.fd >= 0) {
            wait_fd = ex.fd;
        }
#endif
    }

    uint32_t img_flags = opaque ? BP_IMAGE_FLAG_OPAQUE_XRGB : BP_IMAGE_FLAG_PREMUL_SRGB;
    BpVkTex *t = &tgt->textures[BP_MAX_IMAGES + ext_slot - 1];
    bp_retire_tex_deferred(tgt, t);

    t->image = image;
    t->mem = mem;
    t->view = view;
    if (!t->dset) t->dset = bp_alloc_image_dset(tgt);
    bp_update_image_dset(tgt, t->dset, t->view);
    t->width = width;
    t->height = height;
    t->img_flags = img_flags;
    t->valid = true;
    t->is_dmabuf = true;
    t->acquired = false;
    t->wait_fence_fd = wait_fd;
    t->wpe_buffer = wpe_buffer;
    t->release_fn = release_fn;
    t->release_ctx = release_ctx;

    if (out_img_flags) *out_img_flags = img_flags;
    return true;
}

bool bp_vk_target_upload_external_shm(BpVkTarget *tgt, uint32_t ext_slot,
                                      uint32_t width, uint32_t height,
                                      uint32_t stride, bool is_bgra, bool opaque_xrgb,
                                      const uint8_t *pixels,
                                      void *wpe_buffer, BpBufferReleaseFn release_fn, void *release_ctx,
                                      uint32_t *out_img_flags) {
    if (!tgt || ext_slot < 1 || ext_slot > BP_MAX_EXTERNAL || !pixels || width == 0 || height == 0) return false;
    BpVkDevice *dev = tgt->dev;
    VkFormat fmt = is_bgra ? VK_FORMAT_B8G8R8A8_UNORM : VK_FORMAT_R8G8B8A8_UNORM;
    BpVkTex *t = &tgt->textures[BP_MAX_IMAGES + ext_slot - 1];
    bp_retire_tex_deferred(tgt, t);

    VkImageCreateInfo ici = {
        .sType = VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO,
        .imageType = VK_IMAGE_TYPE_2D,
        .format = fmt,
        .extent = { width, height, 1 },
        .mipLevels = 1,
        .arrayLayers = 1,
        .samples = VK_SAMPLE_COUNT_1_BIT,
        .tiling = VK_IMAGE_TILING_OPTIMAL,
        .usage = VK_IMAGE_USAGE_SAMPLED_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT,
        .initialLayout = VK_IMAGE_LAYOUT_UNDEFINED,
    };
    if (vkCreateImage(dev->device, &ici, NULL, &t->image) != VK_SUCCESS) return false;
    VkMemoryRequirements req;
    vkGetImageMemoryRequirements(dev->device, t->image, &req);
    int mt = bp_find_mem_type(dev, req.memoryTypeBits, VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT);
    VkMemoryAllocateInfo mai = { .sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO, .allocationSize = req.size, .memoryTypeIndex = (uint32_t)mt };
    if (vkAllocateMemory(dev->device, &mai, NULL, &t->mem) != VK_SUCCESS ||
        vkBindImageMemory(dev->device, t->image, t->mem, 0) != VK_SUCCESS) {
        bp_destroy_tex_res(dev, t);
        return false;
    }
    VkImageViewCreateInfo ivci = {
        .sType = VK_STRUCTURE_TYPE_IMAGE_VIEW_CREATE_INFO,
        .image = t->image,
        .viewType = VK_IMAGE_VIEW_TYPE_2D,
        .format = fmt,
        .subresourceRange = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, 1 },
    };
    if (vkCreateImageView(dev->device, &ivci, NULL, &t->view) != VK_SUCCESS) {
        bp_destroy_tex_res(dev, t);
        return false;
    }
    bp_upload_image_data(tgt, t->image, width, height, stride, 4u, pixels,
                         VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL);
    if (!t->dset) t->dset = bp_alloc_image_dset(tgt);
    bp_update_image_dset(tgt, t->dset, t->view);
    uint32_t img_flags = opaque_xrgb ? BP_IMAGE_FLAG_OPAQUE_XRGB : BP_IMAGE_FLAG_PREMUL_SRGB;
    t->width = width;
    t->height = height;
    t->img_flags = img_flags;
    t->valid = true;
    t->is_dmabuf = false;
    t->acquired = false;
    t->wpe_buffer = wpe_buffer;
    t->release_fn = release_fn;
    t->release_ctx = release_ctx;
    if (out_img_flags) *out_img_flags = img_flags;
    return true;
}

void bp_vk_target_clear_external(BpVkTarget *tgt, uint32_t ext_slot) {
    if (!tgt || ext_slot < 1 || ext_slot > BP_MAX_EXTERNAL) return;
    bp_retire_tex_deferred(tgt, &tgt->textures[BP_MAX_IMAGES + ext_slot - 1]);
}

void bp_vk_target_release_external_sync(BpVkTarget *tgt, uint32_t ext_slot) {
    if (!tgt || ext_slot < 1 || ext_slot > BP_MAX_EXTERNAL) return;
    BpVkDevice *dev = tgt->dev;
    vkDeviceWaitIdle(dev->device);
    tgt->completed_seq = tgt->submit_seq;
    bp_vk_target_flush_releases(tgt);
    BpVkTex *t = &tgt->textures[BP_MAX_IMAGES + ext_slot - 1];
    if (t->wpe_buffer && t->release_fn) {
        t->release_fn(t->release_ctx, t->wpe_buffer);
    }
    bp_destroy_tex_res(dev, t);
    t->valid = false;
    t->is_dmabuf = false;
    t->acquired = false;
    t->wpe_buffer = NULL;
    t->release_fn = NULL;
    t->release_ctx = NULL;
}

static inline uint32_t bp_quad_band(uint32_t flags) { return (flags >> BP_FLAG_BAND_SHIFT) & BP_MAX_DRAW_BAND; }
static inline uint32_t bp_tri_band(const BpTriInst *t) { return (t->meta[1] >> BP_FLAG_BAND_SHIFT) & BP_MAX_DRAW_BAND; }
static inline uint32_t bp_stroke_band(const BpStrokeInst *s) { return (s->meta[2] >> BP_FLAG_BAND_SHIFT) & BP_MAX_DRAW_BAND; }

static void bp_draw_quads_range(BpVkTarget *tgt, VkCommandBuffer cb, uint32_t start, uint32_t end) {
    uint32_t i = start;
    while (i < end) {
        uint32_t kind = tgt->quad_scratch[i].kind;
        uint32_t j = i + 1;
        while (j < end && (tgt->quad_scratch[j].kind == 1u) == (kind == 1u)) j++;
        vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, kind == 1u ? tgt->vibrancy_pso : tgt->quad_pso);
        vkCmdDraw(cb, 6, j - i, 0, i);
        i = j;
    }
}

static void bp_draw_images_range(BpVkTarget *tgt, VkCommandBuffer cb, uint32_t start, uint32_t end) {
    if (start >= end) return;
    vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, tgt->image_pso);
    for (uint32_t i = start; i < end; i++) {
        int32_t ix = bp_resolve_tex_slot(tgt->img_scratch[i].image);
        VkDescriptorSet ds = (ix >= 0 && tgt->textures[ix].valid && tgt->textures[ix].dset)
            ? tgt->textures[ix].dset : tgt->dummy_tex.dset;
        vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, tgt->image_pl, 1, 1, &ds, 0, NULL);
        vkCmdDraw(cb, 6, 1, 0, i);
    }
}

static bool bp_wait_sync_fd_and_close(int *fd_ptr) {
    struct pollfd pfd = { .fd = *fd_ptr, .events = POLLIN };
    const uint64_t deadline = bp_now_ns() + 2000000000ULL;
    bool ready = false;
    for (;;) {
        uint64_t now = bp_now_ns();
        if (now >= deadline) break;
        int timeout_ms = (int)((deadline - now + 999999ULL) / 1000000ULL);
        int rc = poll(&pfd, 1, timeout_ms);
        if (rc < 0 && errno == EINTR) continue;
        ready = rc > 0 && (pfd.revents & POLLIN) && !(pfd.revents & (POLLERR | POLLNVAL));
        break;
    }
    close(*fd_ptr);
    *fd_ptr = -1;
    return ready;
}

// Foreign producers hand off populated DMA-BUFs in GENERAL. Acquiring from
// UNDEFINED permits the driver to discard the very pixels we are about to sample.
// Return ownership in the same submission before the fence permits WPE reuse.
static void bp_transfer_dmabuf(VkCommandBuffer cb, BpVkDevice *dev, BpVkTex *tex, bool acquire) {
    VkImageMemoryBarrier bar = {
        .sType = VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER,
        .srcAccessMask = acquire ? 0 : VK_ACCESS_SHADER_READ_BIT,
        .dstAccessMask = acquire ? VK_ACCESS_SHADER_READ_BIT : 0,
        .oldLayout = acquire ? VK_IMAGE_LAYOUT_GENERAL : VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL,
        .newLayout = acquire ? VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL : VK_IMAGE_LAYOUT_GENERAL,
        .srcQueueFamilyIndex = acquire ? VK_QUEUE_FAMILY_FOREIGN_EXT : dev->queue_family,
        .dstQueueFamilyIndex = acquire ? dev->queue_family : VK_QUEUE_FAMILY_FOREIGN_EXT,
        .image = tex->image,
        .subresourceRange = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, 1 },
    };
    vkCmdPipelineBarrier(cb,
                         acquire ? VK_PIPELINE_STAGE_TOP_OF_PIPE_BIT : VK_PIPELINE_STAGE_FRAGMENT_SHADER_BIT,
                         acquire ? VK_PIPELINE_STAGE_FRAGMENT_SHADER_BIT : VK_PIPELINE_STAGE_BOTTOM_OF_PIPE_BIT,
                         0, 0, NULL, 0, NULL, 1, &bar);
    tex->acquired = acquire;
}

uint64_t bp_vk_target_render(
    BpVkTarget *tgt,
    const BpTriInst *tris, uint32_t tri_count,
    const BpQuadInst *quads, uint32_t quad_count,
    const BpTextRun *runs, uint32_t run_count,
    const uint8_t *text_bytes, uint64_t text_len,
    const BpStrokeInst *strokes, uint32_t stroke_count,
    const BpImageInst *images, uint32_t image_count,
    const BpClipRect *clips, uint32_t clip_count
) {
    if (!tgt) return 0;
    uint64_t t0 = bp_now_ns();
    BpVkDevice *dev = tgt->dev;
    VkDevice d = dev->device;

    bp_vk_target_flush_releases(tgt);

    BpImageInst web_img_inst;
    bool inject_web_img = false;
    uint32_t attached_img_id = 0;
    bool caller_has_attached_img = false;
    if (tgt->attached_wv && tgt->attached_ext_slot >= 1 && tgt->attached_ext_slot <= BP_MAX_EXTERNAL) {
        attached_img_id = BP_IMAGE_EXTERNAL | tgt->attached_ext_slot;
        for (uint32_t i = 0; i < image_count && images; i++) {
            if (images[i].image == attached_img_id) {
                caller_has_attached_img = true;
                break;
            }
        }
        uint32_t wflags = 0;
        if (bp_wpe_composite_latest(tgt->attached_wv, tgt, tgt->attached_ext_slot, &wflags)) {
            tgt->attached_ext_flags = wflags;
            tgt->attached_has_frame = true;
        }
        if (tgt->attached_has_frame && !caller_has_attached_img) {
            memset(&web_img_inst, 0, sizeof(web_img_inst));
            web_img_inst.rect = (bp_f32x4){ tgt->attached_rect[0], tgt->attached_rect[1], tgt->attached_rect[2], tgt->attached_rect[3] };
            web_img_inst.clip = web_img_inst.rect;
            web_img_inst.uv = (bp_f32x4){ 0.0f, 0.0f, 1.0f, 1.0f };
            web_img_inst.tint = (bp_f16x4){ (_Float16)1.0f, (_Float16)1.0f, (_Float16)1.0f, (_Float16)1.0f };
            web_img_inst.image = attached_img_id;
            web_img_inst.flags = tgt->attached_ext_flags;
            inject_web_img = true;
        }
    }

    if (!tgt->headless && (tgt->swapchain_dirty || !tgt->swapchain)) {
        if (!bp_create_swapchain(tgt)) return 0;
    }

    uint32_t fi = tgt->frame_ix % BP_FRAMES_IN_FLIGHT;
    vkWaitForFences(d, 1, &tgt->fences[fi], VK_TRUE, UINT64_MAX);
    bp_destroy_frame_sems(tgt, fi);
    if (tgt->slot_submitted[fi]) {
        if (tgt->slot_seq[fi] > tgt->completed_seq) tgt->completed_seq = tgt->slot_seq[fi];
        tgt->slot_submitted[fi] = false;
    }
    bp_vk_target_flush_releases(tgt);

    uint32_t img_index = 0;
    if (!tgt->headless) {
        VkResult vr = vkAcquireNextImageKHR(d, tgt->swapchain, 16000000ULL, tgt->img_avail[fi], VK_NULL_HANDLE, &img_index);
        // Unsuccessful acquisition leaves img_avail unsignaled and the frame fence intact.
        if (vr != VK_SUCCESS && vr != VK_SUBOPTIMAL_KHR) {
            if (vr == VK_ERROR_OUT_OF_DATE_KHR) tgt->swapchain_dirty = true;
            return 0;
        }
        if (img_index >= tgt->sc_count) {
            tgt->swapchain_dirty = true;
            return 0;
        }
    }

    BpFrameUniforms ubo = {
        .viewport_pt = (bp_f32x2){ (float)tgt->width_pt, (float)tgt->height_pt },
        .scale = tgt->scale,
        .frame_ix = tgt->frame_ix,
    };
    memcpy(tgt->uni_buf[fi].mapped, &ubo, sizeof(ubo));
    BpTargetPxUbo tpu = { .target_px = { (float)tgt->width_px, (float)tgt->height_px } };
    memcpy(tgt->tp_buf[fi].mapped, &tpu, sizeof(tpu));

    uint32_t frame_clips = clip_count > BP_CLIP_CAP ? BP_CLIP_CAP : clip_count;
    if (clips && frame_clips) memcpy(tgt->clip_scratch, clips, frame_clips * sizeof(BpClipRect));
    uint32_t total_clips = frame_clips;

    bool atlas_reset = bp_text_begin_frame(tgt->text);

    uint32_t q_total = 0, t_total = 0, i_total = 0, s_total = 0, g_total = 0;
    uint32_t max_q = quad_count > BP_MAX_QUADS ? BP_MAX_QUADS : quad_count;
    uint32_t max_t = tri_count > BP_MAX_TRIS ? BP_MAX_TRIS : tri_count;
    uint32_t max_i = image_count > BP_MAX_IMAGES_INST ? BP_MAX_IMAGES_INST : image_count;
    uint32_t max_s = stroke_count > BP_MAX_STROKES ? BP_MAX_STROKES : stroke_count;

    typedef struct { uint32_t q0, q1, t0, t1, i0, i1, s0, s1, g0, g1; } BpBandSlice;
    BpBandSlice slices[2][256];
    uint8_t used_bands[2][256];
    memset(slices, 0, sizeof(slices));
    memset(used_bands, 0, sizeof(used_bands));

    // Validate & collect mounted native Blood widgets (strict zero-trust host validation,
    // coordinate translation, C_host clip intersection, overlay/external-image flag stripping).
    uint32_t wq_total = 0, wg_total = 0, ws_total = 0, wi_total = 0;
    if (tgt->mounted_widget_count > 0 && tgt->w_quad_scratch && tgt->w_glyph_scratch &&
        tgt->w_stroke_scratch && tgt->w_img_scratch) {
        for (uint32_t wi = 0; wi < BP_MAX_MOUNTED_WIDGETS; wi++) {
            const BpMountedWidget *mw = &tgt->widgets[wi];
            if (!mw->active || mw->ro_handle == 0u) continue;
            if (total_clips >= BP_CLIP_CAP) break;

            uint32_t rem_clips = BP_CLIP_CAP - total_clips;
            uint32_t rem_quads = BP_MAX_QUADS - wq_total;
            uint32_t rem_glyphs = BP_MAX_GLYPHS - wg_total;
            uint32_t rem_strokes = BP_MAX_STROKES - ws_total;
            uint32_t rem_imgs = BP_MAX_IMAGES_INST - wi_total;

            uint64_t stats[12] = {0};
            int32_t vrc = bp_host_w_validate_mapped_ro(
                mw->ro_handle,
                BP_WIDGET_MAX_DIM, BP_WIDGET_MAX_DIM,
                mw->wx, mw->wy,
                mw->clip_x, mw->clip_y, mw->clip_w, mw->clip_h,
                mw->allow_overlay ? 1u : 0u,
                mw->allow_external_images ? 1u : 0u,
                BP_WIDGET_MAX_BAND,
                (uint8_t *)&tgt->clip_scratch[total_clips], (uint64_t)rem_clips * sizeof(BpClipRect),
                rem_quads ? (uint8_t *)&tgt->w_quad_scratch[wq_total] : NULL, (uint64_t)rem_quads * sizeof(BpQuadInst),
                rem_glyphs ? (uint8_t *)&tgt->w_glyph_scratch[wg_total] : NULL, (uint64_t)rem_glyphs * sizeof(BpGlyphInst),
                rem_strokes ? (uint8_t *)&tgt->w_stroke_scratch[ws_total] : NULL, (uint64_t)rem_strokes * sizeof(BpStrokeInst),
                rem_imgs ? (uint8_t *)&tgt->w_img_scratch[wi_total] : NULL, (uint64_t)rem_imgs * sizeof(BpImageInst),
                stats
            );
            if (vrc != BP_WVAL_OK) continue;

            uint32_t n_clips = (uint32_t)stats[4];
            uint32_t n_rects = (uint32_t)stats[5];
            uint32_t n_glyphs = (uint32_t)stats[6];
            uint32_t n_lines = (uint32_t)stats[7];
            uint32_t n_images = (uint32_t)stats[8];
            if (n_clips > rem_clips || n_rects > rem_quads || n_glyphs > rem_glyphs ||
                n_lines > rem_strokes || n_images > rem_imgs) {
                continue;
            }

            uint32_t clip_base = total_clips;
            for (uint32_t ci = 0; ci < n_clips; ci++) {
                BpClipRect *cr = &tgt->clip_scratch[clip_base + ci];
                if (cr->rect[2] <= 0.0f || cr->rect[3] <= 0.0f) {
                    // Prevent (0,0,0,0) from being treated as unclipped by GLSL clip_coverage()
                    cr->rect = (bp_f32x4){ -1.0f, -1.0f, 0.0f, 0.0f };
                }
            }
            total_clips += n_clips;

            uint32_t wq_dst = wq_total;
            for (uint32_t qi = 0; qi < n_rects; qi++) {
                BpQuadInst q = tgt->w_quad_scratch[wq_total + qi];
                if ((q.flags & BP_FLAG_CLIP_INDEX) != 0u) {
                    uint32_t cslot = (q.flags >> 16u) + clip_base;
                    if (cslot >= BP_CLIP_CAP) continue;
                    q.flags = (q.flags & 0xFFFFu) | (cslot << 16u);
                } else {
                    if (q.clip[2] <= 0.0f || q.clip[3] <= 0.0f) continue;
                }
                used_bands[(q.flags & BP_FLAG_OVERLAY) ? 1 : 0][bp_quad_band(q.flags)] = 1;
                tgt->w_quad_scratch[wq_dst++] = q;
            }
            wq_total = wq_dst;

            for (uint32_t gi = 0; gi < n_glyphs; gi++) {
                BpGlyphInst *g = &tgt->w_glyph_scratch[wg_total + gi];
                uint32_t cslot = (g->clip_ix & 0xFFFFu) + clip_base;
                g->clip_ix = (g->clip_ix & 0xFFFF0000u) | (cslot & 0xFFFFu);
            }
            if (n_glyphs > 0) used_bands[0][0] = 1;
            wg_total += n_glyphs;

            for (uint32_t si = 0; si < n_lines; si++) {
                BpStrokeInst *s = &tgt->w_stroke_scratch[ws_total + si];
                s->meta[0] += clip_base;
                used_bands[(s->meta[2] & BP_FLAG_OVERLAY) ? 1 : 0][bp_stroke_band(s)] = 1;
            }
            ws_total += n_lines;

            uint32_t wi_dst = wi_total;
            for (uint32_t ii = 0; ii < n_images; ii++) {
                BpImageInst img = tgt->w_img_scratch[wi_total + ii];
                if ((img.flags & BP_FLAG_CLIP_INDEX) != 0u) {
                    uint32_t cslot = (img.flags >> 16u) + clip_base;
                    if (cslot >= BP_CLIP_CAP) continue;
                    img.flags = (img.flags & 0xFFFFu) | (cslot << 16u);
                } else {
                    if (img.clip[2] <= 0.0f || img.clip[3] <= 0.0f) continue;
                }
                used_bands[(img.flags & BP_FLAG_OVERLAY) ? 1 : 0][bp_quad_band(img.flags)] = 1;
                tgt->w_img_scratch[wi_dst++] = img;
            }
            wi_total = wi_dst;
        }
    }

    if (inject_web_img) used_bands[0][0] = 1;
    for (uint32_t i = 0; i < max_q; i++) used_bands[(quads[i].flags & BP_FLAG_OVERLAY) ? 1 : 0][bp_quad_band(quads[i].flags)] = 1;
    for (uint32_t i = 0; i < max_t; i++) used_bands[(tris[i].meta[1] & BP_FLAG_OVERLAY) ? 1 : 0][bp_tri_band(&tris[i])] = 1;
    for (uint32_t i = 0; i < max_i; i++) used_bands[(images[i].flags & BP_FLAG_OVERLAY) ? 1 : 0][bp_quad_band(images[i].flags)] = 1;
    for (uint32_t i = 0; i < max_s; i++) used_bands[(strokes[i].meta[2] & BP_FLAG_OVERLAY) ? 1 : 0][bp_stroke_band(&strokes[i])] = 1;
    for (uint32_t i = 0; i < run_count; i++) {
        uint32_t layer = (runs[i].align & BP_RUN_OVERLAY) ? 1 : 0;
        uint32_t band = 0;
        if ((runs[i].align & (BP_RUN_BANDED | BP_RUN_CLIP_INDEX)) == (BP_RUN_BANDED | BP_RUN_CLIP_INDEX)) {
            uint32_t lane1 = 0;
            float f1 = runs[i].clip[1];
            memcpy(&lane1, &f1, sizeof(lane1));
            band = lane1 & BP_MAX_DRAW_BAND;
        }
        used_bands[layer][band] = 1;
    }

    for (uint32_t layer = 0; layer < 2; layer++) {
        bool ov = (layer == 1);
        for (uint32_t b = 0; b < 256; b++) {
            if (!used_bands[layer][b]) continue;
            BpBandSlice *sl = &slices[layer][b];
            sl->q0 = q_total;
            for (uint32_t i = 0; i < max_q && q_total < BP_MAX_QUADS; i++) {
                bool iov = (quads[i].flags & BP_FLAG_OVERLAY) != 0;
                if (iov == ov && bp_quad_band(quads[i].flags) == b) tgt->quad_scratch[q_total++] = quads[i];
            }
            for (uint32_t i = 0; i < wq_total && q_total < BP_MAX_QUADS; i++) {
                bool iov = (tgt->w_quad_scratch[i].flags & BP_FLAG_OVERLAY) != 0;
                if (iov == ov && bp_quad_band(tgt->w_quad_scratch[i].flags) == b) {
                    tgt->quad_scratch[q_total++] = tgt->w_quad_scratch[i];
                }
            }
            sl->q1 = q_total;

            sl->t0 = t_total;
            for (uint32_t i = 0; i < max_t && t_total < BP_MAX_TRIS; i++) {
                bool iov = (tris[i].meta[1] & BP_FLAG_OVERLAY) != 0;
                if (iov == ov && bp_tri_band(&tris[i]) == b) tgt->tri_scratch[t_total++] = tris[i];
            }
            sl->t1 = t_total;

            sl->i0 = i_total;
            if (!ov && b == 0 && inject_web_img && i_total < BP_MAX_IMAGES_INST) {
                tgt->img_scratch[i_total++] = web_img_inst;
            }
            for (uint32_t i = 0; i < max_i && i_total < BP_MAX_IMAGES_INST; i++) {
                bool iov = (images[i].flags & BP_FLAG_OVERLAY) != 0;
                if (iov == ov && bp_quad_band(images[i].flags) == b) {
                    BpImageInst inst = images[i];
                    if (attached_img_id != 0 && inst.image == attached_img_id) {
                        if (!tgt->attached_has_frame) continue;
                        if ((inst.flags & (BP_IMAGE_FLAG_PREMUL_SRGB | BP_IMAGE_FLAG_OPAQUE_XRGB)) == 0) {
                            inst.flags |= tgt->attached_ext_flags;
                        }
                    }
                    tgt->img_scratch[i_total++] = inst;
                }
            }
            for (uint32_t i = 0; i < wi_total && i_total < BP_MAX_IMAGES_INST; i++) {
                bool iov = (tgt->w_img_scratch[i].flags & BP_FLAG_OVERLAY) != 0;
                if (iov == ov && bp_quad_band(tgt->w_img_scratch[i].flags) == b) {
                    tgt->img_scratch[i_total++] = tgt->w_img_scratch[i];
                }
            }
            sl->i1 = i_total;

            sl->s0 = s_total;
            for (uint32_t i = 0; i < max_s && s_total < BP_MAX_STROKES; i++) {
                bool iov = (strokes[i].meta[2] & BP_FLAG_OVERLAY) != 0;
                if (iov == ov && bp_stroke_band(&strokes[i]) == b) tgt->stroke_scratch[s_total++] = strokes[i];
            }
            for (uint32_t i = 0; i < ws_total && s_total < BP_MAX_STROKES; i++) {
                bool iov = (tgt->w_stroke_scratch[i].meta[2] & BP_FLAG_OVERLAY) != 0;
                if (iov == ov && bp_stroke_band(&tgt->w_stroke_scratch[i]) == b) {
                    tgt->stroke_scratch[s_total++] = tgt->w_stroke_scratch[i];
                }
            }
            sl->s1 = s_total;

            sl->g0 = g_total;
            if (runs && run_count && text_bytes) {
                uint32_t wrote = bp_text_shape_band(
                    tgt->text, runs, run_count, text_bytes, text_len, ov,
                    tgt->glyph_scratch, g_total, BP_MAX_GLYPHS,
                    tgt->clip_scratch, &total_clips, BP_CLIP_CAP, frame_clips, (int32_t)b);
                g_total += wrote;
            }
            if (!ov && b == 0 && wg_total > 0) {
                for (uint32_t i = 0; i < wg_total && g_total < BP_MAX_GLYPHS; i++) {
                    tgt->glyph_scratch[g_total++] = tgt->w_glyph_scratch[i];
                }
            }
            sl->g1 = g_total;
        }
    }

    if (q_total) memcpy(tgt->quad_buf[fi].mapped, tgt->quad_scratch, q_total * sizeof(BpQuadInst));
    if (t_total) memcpy(tgt->tri_buf[fi].mapped, tgt->tri_scratch, t_total * sizeof(BpTriInst));
    if (i_total) memcpy(tgt->image_buf[fi].mapped, tgt->img_scratch, i_total * sizeof(BpImageInst));
    if (s_total) memcpy(tgt->stroke_buf[fi].mapped, tgt->stroke_scratch, s_total * sizeof(BpStrokeInst));
    if (g_total) memcpy(tgt->glyph_buf[fi].mapped, tgt->glyph_scratch, g_total * sizeof(BpGlyphInst));
    if (total_clips) memcpy(tgt->clip_buf[fi].mapped, tgt->clip_scratch, total_clips * sizeof(BpClipRect));

    uint32_t dy0 = 0, dy1 = 0;
    bool atlas_dirty = bp_text_take_dirty(tgt->text, &dy0, &dy1);
    if (atlas_reset || atlas_dirty) {
        const uint8_t *atlas_px = bp_text_atlas(tgt->text);
        bp_upload_image_data(tgt, tgt->atlas_img, BP_ATLAS_DIM, BP_ATLAS_DIM, BP_ATLAS_DIM, 1,
                             atlas_px, VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL,
                             VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL);
    }

    VkCommandBuffer cb = tgt->cmds[fi];
    vkResetCommandBuffer(cb, 0);
    VkCommandBufferBeginInfo bi = {
        .sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO,
        .flags = VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT,
    };
    vkBeginCommandBuffer(cb, &bi);

    VkSemaphore wait_sems[BP_MAX_FRAME_SEMS + 1u];
    VkPipelineStageFlags wait_stages[BP_MAX_FRAME_SEMS + 1u];
    uint32_t n_wait = 0;
    if (!tgt->headless) {
        wait_sems[n_wait] = tgt->img_avail[fi];
        wait_stages[n_wait] = VK_PIPELINE_STAGE_COLOR_ATTACHMENT_OUTPUT_BIT;
        n_wait++;
    }

    for (uint32_t i = 0; i < i_total; i++) {
        int32_t ix = bp_resolve_tex_slot(tgt->img_scratch[i].image);
        if (ix < 0) continue;
        BpVkTex *tex = &tgt->textures[ix];
        if (!tex->valid || !tex->is_dmabuf) continue;
        if (tex->wait_fence_fd >= 0 && dev->pfn_import_sem_fd &&
            n_wait < (BP_MAX_FRAME_SEMS + 1u) && tgt->frame_sem_count[fi] < BP_MAX_FRAME_SEMS) {
            VkSemaphore sem = VK_NULL_HANDLE;
            VkSemaphoreCreateInfo sci = { .sType = VK_STRUCTURE_TYPE_SEMAPHORE_CREATE_INFO };
            if (vkCreateSemaphore(d, &sci, NULL, &sem) == VK_SUCCESS) {
                VkImportSemaphoreFdInfoKHR isfi = {
                    .sType = VK_STRUCTURE_TYPE_IMPORT_SEMAPHORE_FD_INFO_KHR,
                    .semaphore = sem,
                    .flags = VK_SEMAPHORE_IMPORT_TEMPORARY_BIT,
                    .handleType = VK_EXTERNAL_SEMAPHORE_HANDLE_TYPE_SYNC_FD_BIT,
                    .fd = tex->wait_fence_fd,
                };
                if (dev->pfn_import_sem_fd(d, &isfi) == VK_SUCCESS) {
                    wait_sems[n_wait] = sem;
                    wait_stages[n_wait] = VK_PIPELINE_STAGE_ALL_COMMANDS_BIT;
                    n_wait++;
                    tgt->frame_sems[fi][tgt->frame_sem_count[fi]++] = sem;
                    tex->wait_fence_fd = -1;
                } else {
                    vkDestroySemaphore(d, sem, NULL);
                }
            }
        }
        // Only a successful Vulkan import takes ownership of the sync file.
        if (tex->wait_fence_fd >= 0 && !bp_wait_sync_fd_and_close(&tex->wait_fence_fd)) {
            // Use the dummy texture until replacement, including on subsequent frames.
            tex->valid = false;
            continue;
        }
        if (!tex->acquired) {
            bp_transfer_dmabuf(cb, dev, tex, true);
        }
    }

    VkClearValue clear = { .color = { .float32 = {
        tgt->light_theme ? 0.93f : 0.008f,
        tgt->light_theme ? 0.93f : 0.008f,
        tgt->light_theme ? 0.93f : 0.008f,
        1.0f,
    }}};
    VkRenderPassBeginInfo rpbi = {
        .sType = VK_STRUCTURE_TYPE_RENDER_PASS_BEGIN_INFO,
        .renderPass = tgt->render_pass,
        .framebuffer = tgt->headless ? tgt->off_fb : tgt->sc_fbs[img_index],
        .renderArea = { { 0, 0 }, { tgt->width_px, tgt->height_px } },
        .clearValueCount = 1,
        .pClearValues = &clear,
    };
    vkCmdBeginRenderPass(cb, &rpbi, VK_SUBPASS_CONTENTS_INLINE);

    VkViewport vp = { 0, 0, (float)tgt->width_px, (float)tgt->height_px, 0.0f, 1.0f };
    VkRect2D sc = { { 0, 0 }, { tgt->width_px, tgt->height_px } };
    vkCmdSetViewport(cb, 0, 1, &vp);
    vkCmdSetScissor(cb, 0, 1, &sc);
    vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, tgt->frame_pl, 0, 1, &tgt->dsets[fi], 0, NULL);

    for (uint32_t layer = 0; layer < 2; layer++) {
        for (uint32_t b = 0; b < 256; b++) {
            if (!used_bands[layer][b]) continue;
            const BpBandSlice *sl = &slices[layer][b];
            bp_draw_quads_range(tgt, cb, sl->q0, sl->q1);
            if (sl->t1 > sl->t0) {
                vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, tgt->tri_pso);
                vkCmdDraw(cb, 3, sl->t1 - sl->t0, 0, sl->t0);
            }
            bp_draw_images_range(tgt, cb, sl->i0, sl->i1);
            if (sl->s1 > sl->s0) {
                vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, tgt->stroke_pso);
                vkCmdDraw(cb, 6, sl->s1 - sl->s0, 0, sl->s0);
            }
            if (sl->g1 > sl->g0) {
                vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_GRAPHICS, tgt->glyph_pso);
                vkCmdDraw(cb, 6, sl->g1 - sl->g0, 0, sl->g0);
            }
        }
    }

    vkCmdEndRenderPass(cb);
    for (uint32_t i = 0; i < i_total; i++) {
        int32_t ix = bp_resolve_tex_slot(tgt->img_scratch[i].image);
        if (ix >= 0 && tgt->textures[ix].acquired) {
            bp_transfer_dmabuf(cb, dev, &tgt->textures[ix], false);
        }
    }
    vkEndCommandBuffer(cb);

    VkSubmitInfo si = {
        .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO,
        .waitSemaphoreCount = n_wait,
        .pWaitSemaphores = n_wait ? wait_sems : NULL,
        .pWaitDstStageMask = n_wait ? wait_stages : NULL,
        .commandBufferCount = 1,
        .pCommandBuffers = &cb,
        .signalSemaphoreCount = tgt->headless ? 0u : 1u,
        .pSignalSemaphores = tgt->headless ? NULL : &tgt->sc_render_done[img_index],
    };
    vkResetFences(d, 1, &tgt->fences[fi]);
    if (vkQueueSubmit(dev->queue, 1, &si, tgt->fences[fi]) != VK_SUCCESS) {
        bp_destroy_frame_sems(tgt, fi);
        vkDestroyFence(d, tgt->fences[fi], NULL);
        VkFenceCreateInfo fci = { .sType = VK_STRUCTURE_TYPE_FENCE_CREATE_INFO, .flags = VK_FENCE_CREATE_SIGNALED_BIT };
        vkCreateFence(d, &fci, NULL, &tgt->fences[fi]);
        if (!tgt->headless) tgt->swapchain_dirty = true;
        return 0;
    }

    tgt->submit_seq++;
    tgt->slot_seq[fi] = tgt->submit_seq;
    tgt->slot_submitted[fi] = true;

    if (tgt->headless) {
        vkWaitForFences(d, 1, &tgt->fences[fi], VK_TRUE, UINT64_MAX);
        tgt->completed_seq = tgt->submit_seq;
        tgt->slot_submitted[fi] = false;
        bp_destroy_frame_sems(tgt, fi);
        tgt->has_last_offscreen = true;
        bp_vk_target_flush_releases(tgt);
    } else {
        VkPresentInfoKHR pi = {
            .sType = VK_STRUCTURE_TYPE_PRESENT_INFO_KHR,
            .waitSemaphoreCount = 1,
            .pWaitSemaphores = &tgt->sc_render_done[img_index],
            .swapchainCount = 1,
            .pSwapchains = &tgt->swapchain,
            .pImageIndices = &img_index,
        };
        VkResult pr = vkQueuePresentKHR(dev->queue, &pi);
        if (pr != VK_SUCCESS) tgt->swapchain_dirty = true;
    }

    tgt->frame_ix++;
    return (bp_now_ns() - t0) / 1000uLL;
}

uint64_t bp_vk_target_read_pixels(BpVkTarget *tgt, uint8_t *dst, uint64_t dst_cap) {
    if (!tgt || !tgt->headless || !tgt->has_last_offscreen || !dst) return 0;
    uint64_t need = (uint64_t)tgt->width_px * tgt->height_px * 4u;
    if (dst_cap < need) return 0;
    BpVkDevice *dev = tgt->dev;

    BpHostBuf stg;
    if (!bp_create_host_buf(dev, &stg, need, VK_BUFFER_USAGE_TRANSFER_DST_BIT)) return 0;

    VkCommandBufferAllocateInfo cbai = {
        .sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO,
        .commandPool = tgt->cmd_pool,
        .level = VK_COMMAND_BUFFER_LEVEL_PRIMARY,
        .commandBufferCount = 1,
    };
    VkCommandBuffer cb = VK_NULL_HANDLE;
    vkAllocateCommandBuffers(dev->device, &cbai, &cb);
    VkCommandBufferBeginInfo bi = {
        .sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO,
        .flags = VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT,
    };
    vkBeginCommandBuffer(cb, &bi);
    VkBufferImageCopy region = {
        .imageSubresource = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1 },
        .imageExtent = { tgt->width_px, tgt->height_px, 1 },
    };
    vkCmdCopyImageToBuffer(cb, tgt->off_image, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL, stg.buf, 1, &region);
    vkEndCommandBuffer(cb);

    VkSubmitInfo si = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &cb };
    vkQueueSubmit(dev->queue, 1, &si, VK_NULL_HANDLE);
    vkQueueWaitIdle(dev->queue);
    vkFreeCommandBuffers(dev->device, tgt->cmd_pool, 1, &cb);

    const uint8_t *src = (const uint8_t *)stg.mapped;
    for (uint64_t i = 0; i < need; i += 4u) {
        uint8_t r = tgt->color_is_bgra ? src[i + 2] : src[i + 0];
        uint8_t g = src[i + 1];
        uint8_t b = tgt->color_is_bgra ? src[i + 0] : src[i + 2];
        uint8_t a = src[i + 3];
        if (a > 0 && a < 255) {
            float af = (float)a / 255.0f;
            float rf = fminf(1.0f, ((float)r / 255.0f) / af);
            float gf = fminf(1.0f, ((float)g / 255.0f) / af);
            float bf = fminf(1.0f, ((float)b / 255.0f) / af);
            r = (uint8_t)lrintf(rf * 255.0f);
            g = (uint8_t)lrintf(gf * 255.0f);
            b = (uint8_t)lrintf(bf * 255.0f);
        }
        dst[i + 0] = r;
        dst[i + 1] = g;
        dst[i + 2] = b;
        dst[i + 3] = a;
    }
    bp_destroy_host_buf(dev, &stg);
    return need;
}

bool bp_vk_target_save_png(BpVkTarget *tgt, const char *path) {
    if (!tgt || !path || !tgt->headless || !tgt->has_last_offscreen) return false;
    uint64_t bytes = (uint64_t)tgt->width_px * tgt->height_px * 4u;
    uint8_t *rgba = malloc(bytes);
    if (!rgba) return false;
    if (bp_vk_target_read_pixels(tgt, rgba, bytes) != bytes) { free(rgba); return false; }

    FILE *fp = fopen(path, "wb");
    if (!fp) { free(rgba); return false; }
    png_structp png = png_create_write_struct(PNG_LIBPNG_VER_STRING, NULL, NULL, NULL);
    png_infop info = png ? png_create_info_struct(png) : NULL;
    if (!png || !info || setjmp(png_jmpbuf(png))) {
        if (png) png_destroy_write_struct(&png, &info);
        fclose(fp);
        free(rgba);
        return false;
    }
    png_init_io(png, fp);
    png_set_IHDR(png, info, tgt->width_px, tgt->height_px, 8, PNG_COLOR_TYPE_RGBA,
                 PNG_INTERLACE_NONE, PNG_COMPRESSION_TYPE_DEFAULT, PNG_FILTER_TYPE_DEFAULT);
    png_write_info(png, info);
    for (uint32_t y = 0; y < tgt->height_px; y++) {
        png_write_row(png, rgba + (size_t)y * tgt->width_px * 4u);
    }
    png_write_end(png, NULL);
    png_destroy_write_struct(&png, &info);
    fclose(fp);
    free(rgba);
    return true;
}

typedef struct {
    BpVkTarget *tgt;
    uint32_t gen;
} BpHeadlessSlot;

static BpHeadlessSlot g_headless[BP_MAX_HEADLESS];
static uint32_t g_headless_gen = 1;

static uint64_t bp_hl_pack(uint32_t idx, uint32_t gen) {
    return ((uint64_t)gen << 32) | (uint64_t)(BP_HEADLESS_HANDLE_TAG | (idx + 1u));
}
static BpVkTarget *bp_hl_get(uint64_t h) {
    uint32_t low = (uint32_t)(h & 0xFFFFFFFFu);
    if (h == 0 || (low & BP_HEADLESS_HANDLE_TAG) == 0u) return NULL;
    uint32_t idx = (low & ~BP_HEADLESS_HANDLE_TAG) - 1u;
    uint32_t gen = (uint32_t)(h >> 32);
    if (idx >= BP_MAX_HEADLESS || g_headless[idx].gen != gen) return NULL;
    return g_headless[idx].tgt;
}

static BpVkTarget *bp_resolve_target(uint64_t win_h) {
    if (win_h == 0) return NULL;
    BpVkTarget *t = bp_hl_get(win_h);
    if (t) return t;
    return bp_wl_window_vk_target(win_h);
}

const uint8_t *blood_host_render_node(uint64_t *out_len) {
    BpVkDevice *dev = bp_vk_device_get(NULL);
    const char *rn = bp_vk_device_render_node(dev);
    if (out_len) *out_len = strlen(rn);
    return (const uint8_t *)rn;
}

uint32_t blood_host_dmabuf_format_count(void) {
    BpVkDevice *dev = bp_vk_device_get(NULL);
    return dev ? dev->dmabuf_fmt_count : 0u;
}

uint64_t blood_host_headless_open(uint32_t w_pt, uint32_t h_pt, float scale) {
    BpVkDevice *dev = bp_vk_device_get(NULL);
    if (!dev) return 0;
    for (uint32_t i = 0; i < BP_MAX_HEADLESS; i++) {
        if (!g_headless[i].tgt) {
            BpVkTarget *t = bp_vk_target_create_headless(dev, w_pt, h_pt, scale);
            if (!t) return 0;
            g_headless[i].tgt = t;
            g_headless[i].gen = g_headless_gen++;
            if (g_headless_gen == 0) g_headless_gen = 1;
            return bp_hl_pack(i, g_headless[i].gen);
        }
    }
    return 0;
}

void blood_host_headless_close(uint64_t h) {
    uint32_t low = (uint32_t)(h & 0xFFFFFFFFu);
    if (h == 0 || (low & BP_HEADLESS_HANDLE_TAG) == 0u) return;
    uint32_t idx = (low & ~BP_HEADLESS_HANDLE_TAG) - 1u;
    uint32_t gen = (uint32_t)(h >> 32);
    if (idx >= BP_MAX_HEADLESS || g_headless[idx].gen != gen) return;
    bp_vk_target_destroy(g_headless[idx].tgt);
    g_headless[idx].tgt = NULL;
    g_headless[idx].gen = 0;
}

void blood_host_headless_resize(uint64_t h, uint32_t w_pt, uint32_t h_pt, uint32_t scale_120) {
    BpVkTarget *t = bp_hl_get(h);
    if (t) bp_vk_target_resize(t, w_pt, h_pt, scale_120);
}

void blood_host_headless_set_theme(uint64_t h, uint32_t light) {
    BpVkTarget *t = bp_hl_get(h);
    if (t) bp_vk_target_set_theme(t, light != 0);
}

uint32_t blood_host_window_upload_image(uint64_t h, uint32_t slot, const uint8_t *rgba,
                                        uint64_t len, uint32_t w, uint32_t h_px) {
    BpVkTarget *target = bp_wl_window_vk_target(h);
    if (!target) return 0;
    if (slot == 0) {
        for (uint32_t i = 0; i < BP_MAX_IMAGES; i++) {
            if (!target->textures[i].valid) {
                slot = i + 1;
                break;
            }
        }
    }
    return bp_vk_target_upload_image(target, slot, rgba, len, w, h_px);
}

void blood_host_window_release_image(uint64_t h, uint32_t slot) {
    if (slot > 0 && slot <= BP_MAX_IMAGES)
        bp_vk_target_release_image(bp_wl_window_vk_target(h), slot);
}

uint32_t blood_host_headless_upload_image(uint64_t h, uint32_t slot, const uint8_t *rgba, uint64_t len, uint32_t w, uint32_t h_px) {
    BpVkTarget *t = bp_hl_get(h);
    return t ? bp_vk_target_upload_image(t, slot, rgba, len, w, h_px) : 0;
}

void blood_host_headless_release_image(uint64_t h, uint32_t slot) {
    BpVkTarget *t = bp_hl_get(h);
    if (t) bp_vk_target_release_image(t, slot);
}

int32_t blood_host_headless_register_face(uint64_t h, uint32_t face, const uint8_t *spec, uint64_t len, uint32_t weight) {
    BpVkTarget *t = bp_hl_get(h);
    return (t && bp_vk_target_register_face(t, face, spec, len, weight)) ? 1 : 0;
}

uint64_t blood_host_headless_render(
    uint64_t h,
    const uint8_t *tris, uint64_t tri_count,
    const uint8_t *quads, uint64_t quad_count,
    const uint8_t *runs, uint64_t run_count,
    const uint8_t *text_bytes, uint64_t text_len,
    const uint8_t *strokes, uint64_t stroke_count,
    const uint8_t *images, uint64_t image_count,
    const uint8_t *clips, uint64_t clip_count
) {
    BpVkTarget *t = bp_hl_get(h);
    if (!t) return 0;
    return bp_vk_target_render(
        t,
        (const BpTriInst *)tris, (uint32_t)tri_count,
        (const BpQuadInst *)quads, (uint32_t)quad_count,
        (const BpTextRun *)runs, (uint32_t)run_count,
        text_bytes, text_len,
        (const BpStrokeInst *)strokes, (uint32_t)stroke_count,
        (const BpImageInst *)images, (uint32_t)image_count,
        (const BpClipRect *)clips, (uint32_t)clip_count
    );
}

int32_t blood_host_headless_screenshot_png(uint64_t h, const uint8_t *path, uint64_t path_len) {
    BpVkTarget *t = bp_hl_get(h);
    if (!t || !path || path_len == 0 || path_len >= 1024) return 0;
    char cpath[1024];
    memcpy(cpath, path, path_len);
    cpath[path_len] = '\0';
    return bp_vk_target_save_png(t, cpath) ? 1 : 0;
}

uint64_t blood_host_headless_read_pixels(uint64_t h, uint8_t *dst, uint64_t dst_cap) {
    BpVkTarget *t = bp_hl_get(h);
    return t ? bp_vk_target_read_pixels(t, dst, dst_cap) : 0;
}

int32_t bp_vk_target_attach_webview(BpVkTarget *t, BpWebView *wv, uint32_t ext_slot,
                                    float x, float y, float w, float ht) {
    if (!t) return 0;
    if (t->attached_wv && t->attached_wv != wv) {
        bp_wpe_detach_target(t->attached_wv, t);
    }
    if (t->attached_wv != wv || t->attached_ext_slot != ext_slot) {
        t->attached_has_frame = false;
        t->attached_ext_flags = 0;
    }
    t->attached_wv = wv;
    t->attached_ext_slot = ext_slot;
    t->attached_rect[0] = x;
    t->attached_rect[1] = y;
    t->attached_rect[2] = w;
    t->attached_rect[3] = ht;
    if (wv && ext_slot >= 1 && ext_slot <= BP_MAX_EXTERNAL) {
        bp_wpe_attach_target(wv, t, ext_slot);
    }
    return 1;
}

int32_t blood_host_headless_attach_webview(uint64_t h, uint64_t wv_h, uint32_t ext_slot,
                                           float x, float y, float w, float ht) {
    BpVkTarget *t = bp_hl_get(h);
    if (!t) return 0;
    BpWebView *wv = wv_h ? bp_wpe_get_ptr(wv_h) : NULL;
    return bp_vk_target_attach_webview(t, wv, ext_slot, x, y, w, ht);
}

uint32_t blood_host_headless_phys_width(uint64_t h) {
    BpVkTarget *t = bp_hl_get(h);
    return t ? t->width_px : 0u;
}

uint32_t blood_host_headless_phys_height(uint64_t h) {
    BpVkTarget *t = bp_hl_get(h);
    return t ? t->height_px : 0u;
}

static bool bp_widget_rects_valid(float wx, float wy, float w, float h,
                                  float clip_x, float clip_y, float clip_w, float clip_h) {
    return isfinite(wx) && isfinite(wy) && isfinite(w) && isfinite(h) &&
           w >= 0.0f && h >= 0.0f &&
           isfinite(clip_x) && isfinite(clip_y) && isfinite(clip_w) && isfinite(clip_h) &&
           clip_w >= 0.0f && clip_h >= 0.0f;
}

static bool bp_vk_target_ensure_widget_scratch(BpVkTarget *tgt) {
    if (!tgt->w_quad_scratch) tgt->w_quad_scratch = calloc(BP_MAX_QUADS, sizeof(BpQuadInst));
    if (!tgt->w_glyph_scratch) tgt->w_glyph_scratch = calloc(BP_MAX_GLYPHS, sizeof(BpGlyphInst));
    if (!tgt->w_stroke_scratch) tgt->w_stroke_scratch = calloc(BP_MAX_STROKES, sizeof(BpStrokeInst));
    if (!tgt->w_img_scratch) tgt->w_img_scratch = calloc(BP_MAX_IMAGES_INST, sizeof(BpImageInst));
    return tgt->w_quad_scratch && tgt->w_glyph_scratch && tgt->w_stroke_scratch && tgt->w_img_scratch;
}

int32_t bp_vk_target_widget_mount(BpVkTarget *tgt, uint64_t widget_id, int32_t memfd_fd,
                                  float wx, float wy, float w, float h,
                                  float clip_x, float clip_y, float clip_w, float clip_h) {
    if (!tgt || widget_id == 0u || memfd_fd < 0) return 0;
    if (!bp_widget_rects_valid(wx, wy, w, h, clip_x, clip_y, clip_w, clip_h)) return 0;

    int32_t seals = bp_host_w_memfd_get_seals(memfd_fd);
    if (seals < 0 || (seals & F_SEAL_SHRINK) == 0) return 0;

    struct stat st;
    if (fstat(memfd_fd, &st) != 0) return 0;
    if (st.st_size < (off_t)sizeof(WidgetMemfdHeader) ||
        (uint64_t)st.st_size > BP_WIDGET_MAX_MEMFD_BYTES) {
        return 0;
    }

    BpMountedWidget *slot = NULL;
    bool replacing = false;
    for (uint32_t i = 0; i < BP_MAX_MOUNTED_WIDGETS; i++) {
        if (tgt->widgets[i].active && tgt->widgets[i].widget_id == widget_id) {
            slot = &tgt->widgets[i];
            replacing = true;
            break;
        }
    }
    if (!slot) {
        for (uint32_t i = 0; i < BP_MAX_MOUNTED_WIDGETS; i++) {
            if (!tgt->widgets[i].active) {
                slot = &tgt->widgets[i];
                break;
            }
        }
    }
    if (!slot) return 0;

    if (!bp_vk_target_ensure_widget_scratch(tgt)) return 0;

    uint64_t ro = bp_host_w_memfd_map_ro(memfd_fd, (uint64_t)st.st_size);
    if (ro == 0u) return 0;

    if (replacing && slot->ro_handle != 0u) {
        bp_host_w_memfd_unmap(slot->ro_handle);
    } else if (!replacing) {
        tgt->mounted_widget_count++;
    }

    slot->widget_id = widget_id;
    slot->ro_handle = ro;
    slot->wx = wx;
    slot->wy = wy;
    slot->w = w;
    slot->h = h;
    slot->clip_x = clip_x;
    slot->clip_y = clip_y;
    slot->clip_w = clip_w;
    slot->clip_h = clip_h;
    slot->allow_overlay = false;
    slot->allow_external_images = false;
    slot->active = true;
    return 1;
}

int32_t bp_vk_target_widget_set_rect(BpVkTarget *tgt, uint64_t widget_id,
                                     float wx, float wy, float w, float h,
                                     float clip_x, float clip_y, float clip_w, float clip_h) {
    if (!tgt || widget_id == 0u) return 0;
    if (!bp_widget_rects_valid(wx, wy, w, h, clip_x, clip_y, clip_w, clip_h)) return 0;
    for (uint32_t i = 0; i < BP_MAX_MOUNTED_WIDGETS; i++) {
        BpMountedWidget *slot = &tgt->widgets[i];
        if (slot->active && slot->widget_id == widget_id) {
            slot->wx = wx;
            slot->wy = wy;
            slot->w = w;
            slot->h = h;
            slot->clip_x = clip_x;
            slot->clip_y = clip_y;
            slot->clip_w = clip_w;
            slot->clip_h = clip_h;
            return 1;
        }
    }
    return 0;
}

int32_t bp_vk_target_widget_unmount(BpVkTarget *tgt, uint64_t widget_id) {
    if (!tgt || widget_id == 0u) return 0;
    for (uint32_t i = 0; i < BP_MAX_MOUNTED_WIDGETS; i++) {
        BpMountedWidget *slot = &tgt->widgets[i];
        if (slot->active && slot->widget_id == widget_id) {
            if (slot->ro_handle != 0u) {
                bp_host_w_memfd_unmap(slot->ro_handle);
            }
            memset(slot, 0, sizeof(*slot));
            if (tgt->mounted_widget_count > 0) tgt->mounted_widget_count--;
            return 1;
        }
    }
    return 0;
}

int32_t blood_host_widget_mount(uint64_t win_h, uint64_t widget_id, int32_t memfd_fd,
                                float wx, float wy, float w, float h,
                                float clip_x, float clip_y, float clip_w, float clip_h) {
    BpVkTarget *t = bp_resolve_target(win_h);
    return t ? bp_vk_target_widget_mount(t, widget_id, memfd_fd, wx, wy, w, h, clip_x, clip_y, clip_w, clip_h) : 0;
}

int32_t blood_host_widget_set_rect(uint64_t win_h, uint64_t widget_id,
                                   float wx, float wy, float w, float h,
                                   float clip_x, float clip_y, float clip_w, float clip_h) {
    BpVkTarget *t = bp_resolve_target(win_h);
    return t ? bp_vk_target_widget_set_rect(t, widget_id, wx, wy, w, h, clip_x, clip_y, clip_w, clip_h) : 0;
}

int32_t blood_host_widget_unmount(uint64_t win_h, uint64_t widget_id) {
    BpVkTarget *t = bp_resolve_target(win_h);
    return t ? bp_vk_target_widget_unmount(t, widget_id) : 0;
}
