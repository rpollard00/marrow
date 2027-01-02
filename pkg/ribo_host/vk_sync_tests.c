// Standalone native test, after scripts/compile-shaders.sh in the demo container.
// From pkg/ribo_host run
// wayland-scanner private-code /usr/share/wayland-protocols/stable/tablet/tablet-v2.xml /tmp/tablet.c
// clang -std=c23 -Iprotocols vk_sync_tests.c protocols/*.c /tmp/tablet.c {event_loop,text_host,widget_memfd_link,wl_host,wpe_host}.c \
//   $(pkg-config --cflags --libs wpe-webkit-2.0 wpe-platform-2.0 gio-unix-2.0 libdrm xkbcommon fontconfig freetype2 harfbuzz libpng wayland-client vulkan) -o /tmp/vk-sync
// WLR_BACKENDS=headless WLR_RENDERER=pixman timeout 25s dbus-run-session -- cage -- env \
//   VK_DRIVER_FILES=/usr/share/vulkan/icd.d/lvp_icd.json VK_INSTANCE_LAYERS=VK_LAYER_KHRONOS_validation /tmp/vk-sync
#include "host_internal.h"
#include <assert.h>
#include <signal.h>
#include <sys/time.h>
#include <sys/timerfd.h>
#include <vulkan/vulkan.h>

// Observe real submissions without exposing renderer internals through the host ABI.
static VkSemaphore signaled;
static uint32_t presented;
static uint32_t frames;

static VkResult submit(VkQueue queue, uint32_t count, const VkSubmitInfo *info, VkFence fence) {
    if (count == 1 && info->signalSemaphoreCount == 1) signaled = info->pSignalSemaphores[0];
    return vkQueueSubmit(queue, count, info, fence);
}

static VkResult present(VkQueue queue, const VkPresentInfoKHR *info) {
    assert(info->waitSemaphoreCount == 1 && info->pWaitSemaphores[0] == signaled);
    presented = info->pImageIndices[0];
    VkResult result = vkQueuePresentKHR(queue, info);
    assert(result == VK_SUCCESS || result == VK_SUBOPTIMAL_KHR);
    frames++;
    return result;
}

#define vkQueueSubmit submit
#define vkQueuePresentKHR present
#include "vk_host.c"

static volatile sig_atomic_t interrupted;
static void interrupt_poll(int) { interrupted = 1; }

static void test_wait(bool signal_fence) {
    int fd = timerfd_create(CLOCK_MONOTONIC, TFD_CLOEXEC | TFD_NONBLOCK);
    assert(fd >= 0);
    int original = fd;
    int observer = dup(fd);
    assert(observer >= 0);
    if (signal_fence) {
        struct itimerspec timer = { .it_value.tv_nsec = 80000000 };
        assert(timerfd_settime(fd, 0, &timer, NULL) == 0);
    }
    // Interrupt poll repeatedly, including during the dead producer timeout.
    interrupted = 0;
    struct itimerval alarm = { .it_value.tv_usec = 10000, .it_interval.tv_usec = 10000 };
    assert(setitimer(ITIMER_REAL, &alarm, NULL) == 0);
    uint64_t start = bp_now_ns();
    bool ready = bp_wait_sync_fd_and_close(&fd);
    uint64_t elapsed = bp_now_ns() - start;
    assert(setitimer(ITIMER_REAL, &(struct itimerval){0}, NULL) == 0);
    assert(interrupted && ready == signal_fence);
    assert(fd == -1 && fcntl(original, F_GETFD) == -1 && errno == EBADF);
    uint64_t expirations;
    if (signal_fence) assert(read(observer, &expirations, sizeof(expirations)) == sizeof(expirations));
    else assert(elapsed >= 2000000000ULL && elapsed < 4000000000ULL);
    close(observer);
}

uint64_t blood_host_window_open(uint32_t, uint32_t, const uint8_t *, uint64_t, const uint8_t *, uint64_t);

int main(void) {
    struct sigaction action = { .sa_handler = interrupt_poll };
    assert(sigaction(SIGALRM, &action, NULL) == 0);
    test_wait(true);
    test_wait(false);
    puts("sync fd readiness, EINTR, timeout and close passed");

    uint64_t window = blood_host_window_open(320, 240, NULL, 0, NULL, 0);
    BpVkTarget *target = bp_wl_window_vk_target(window);
    assert(target);
    BpVkDevice *device = target->dev;
    for (unsigned pass = 0; pass < 2; pass++) {
        for (unsigned attempt = 0; frames < (pass + 1) * 12; attempt++) {
            assert(attempt < 120);
            signaled = VK_NULL_HANDLE;
            bp_vk_target_render(target, NULL, 0, NULL, 0, NULL, 0, NULL, 0, NULL, 0, NULL, 0, NULL, 0);
            if (signaled) {
                assert(presented < target->sc_count);
                assert(signaled == target->sc_render_done[presented]);
            }
        }
        for (uint32_t i = 0; i < target->sc_count; i++) {
            assert(target->sc_render_done[i]);
            for (uint32_t j = 0; j < i; j++) assert(target->sc_render_done[i] != target->sc_render_done[j]);
        }
        printf("%u frames presented, %u swapchain images\n", frames, target->sc_count);
        if (!pass) {
            bp_vk_target_resize(target, target->width_pt + 1, target->height_pt, 120);
            assert(target->swapchain_dirty);
        }
    }
    bp_wl_display_shutdown();
    // Let validation report any live swapchain resources left at device teardown.
    vkDestroyDevice(device->device, NULL);
    vkDestroyInstance(device->instance, NULL);
    free(device);
    return 0;
}
