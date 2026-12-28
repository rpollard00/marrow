#include "host_internal.h"

#include <errno.h>
#include <glib.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/eventfd.h>
#include <time.h>
#include <unistd.h>

#define BP_MAX_WATCH_FDS 32

typedef struct {
    int fd;
    short events;
    bool active;
} BpWatchFd;

static int g_wake_fd = -1;
static bool g_signals_installed = false;
static volatile sig_atomic_t g_signal_received = 0;
static volatile sig_atomic_t g_quit_requested = 0;
static BpWatchFd g_watches[BP_MAX_WATCH_FDS];
static GPollFD *g_glib_fds = NULL;
static gint g_glib_cap = 0;
static struct pollfd *g_pfds = NULL;
static size_t g_pfds_cap = 0;

static void bp_signal_handler(int sig) {
    int saved_errno = errno;
    g_signal_received = sig ? sig : 1;
    if (g_wake_fd >= 0) {
        uint64_t one = 1;
        ssize_t r = write(g_wake_fd, &one, sizeof(one));
        (void)r;
    }
    errno = saved_errno;
}

uint64_t bp_now_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000000uLL + (uint64_t)ts.tv_nsec;
}

void bp_loop_init(void) {
    if (g_wake_fd < 0) {
        g_wake_fd = eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC);
    }
    if (!g_signals_installed) {
        g_signals_installed = true;
        struct sigaction sa;
        memset(&sa, 0, sizeof(sa));
        sa.sa_handler = bp_signal_handler;
        sigemptyset(&sa.sa_mask);
        sa.sa_flags = SA_RESTART;
        sigaction(SIGTERM, &sa, NULL);
        sigaction(SIGINT, &sa, NULL);
    }
}

void bp_loop_wake(void) {
    if (g_wake_fd < 0) return;
    uint64_t one = 1;
    ssize_t r = write(g_wake_fd, &one, sizeof(one));
    (void)r;
}

void bp_loop_request_quit(void) {
    g_quit_requested = 1;
    bp_loop_wake();
}

int bp_loop_watch_fd(int fd, uint32_t events) {
    if (fd < 0) return -1;
    for (int i = 0; i < BP_MAX_WATCH_FDS; i++) {
        if (g_watches[i].active && g_watches[i].fd == fd) {
            g_watches[i].events = (short)(events ? events : POLLIN);
            return 0;
        }
    }
    for (int i = 0; i < BP_MAX_WATCH_FDS; i++) {
        if (!g_watches[i].active) {
            g_watches[i] = (BpWatchFd){ .fd = fd, .events = (short)(events ? events : POLLIN), .active = true };
            return 0;
        }
    }
    return -1;
}

void bp_loop_unwatch_fd(int fd) {
    for (int i = 0; i < BP_MAX_WATCH_FDS; i++) {
        if (g_watches[i].active && g_watches[i].fd == fd) {
            g_watches[i].active = false;
            g_watches[i].fd = -1;
        }
    }
}

static bool bp_ensure_glib_fds(gint need) {
    if (need <= g_glib_cap) return true;
    gint next = g_glib_cap ? g_glib_cap : 64;
    while (next < need) next *= 2;
    GPollFD *grown = realloc(g_glib_fds, (size_t)next * sizeof(*g_glib_fds));
    if (!grown) return false;
    g_glib_fds = grown;
    g_glib_cap = next;
    return true;
}

static bool bp_ensure_pfds(size_t need) {
    if (need <= g_pfds_cap) return true;
    size_t next = g_pfds_cap ? g_pfds_cap : 128;
    while (next < need) next *= 2;
    struct pollfd *grown = realloc(g_pfds, next * sizeof(*g_pfds));
    if (!grown) return false;
    g_pfds = grown;
    g_pfds_cap = next;
    return true;
}

// Strict Wayland + GLib contract:
// 1. g_main_context_prepare / query
// 2. wl_display_prepare_read + flush
// 3. poll()
// 4. immediately wl_display_read_events or wl_display_cancel_read
// 5. wl_display_dispatch_pending
// 6. g_main_context_check / dispatch
int bp_loop_poll(int timeout_ms) {
    bp_loop_init();
    GMainContext *gctx = g_main_context_default();
    gint max_priority = 0;
    gint glib_timeout = -1;
    gint n_glib = 0;
    gboolean acquired = g_main_context_acquire(gctx);

    if (acquired) {
        gboolean ready = g_main_context_prepare(gctx, &max_priority);
        if (ready) {
            glib_timeout = 0;
        } else {
            if (bp_ensure_glib_fds(64)) {
                for (;;) {
                    n_glib = g_main_context_query(gctx, max_priority, &glib_timeout, g_glib_fds, g_glib_cap);
                    if (n_glib <= g_glib_cap) break;
                    if (!bp_ensure_glib_fds(n_glib)) {
                        n_glib = g_glib_cap;
                        break;
                    }
                }
            }
        }
    }

    int effective_timeout = timeout_ms;
    if (glib_timeout >= 0 && (effective_timeout < 0 || glib_timeout < effective_timeout)) {
        effective_timeout = glib_timeout;
    }

    BpWlDisplay *wl = bp_wl_display_get();
    int wl_fd = (wl && !bp_wl_is_disconnected(wl)) ? bp_wl_display_fd(wl) : -1;
    bool prepared_read = false;
    bool wl_need_pollout = false;
    if (wl && wl_fd >= 0) {
        while (bp_wl_prepare_read(wl) != 0) {
            if (bp_wl_dispatch_pending(wl) < 0) break;
        }
        if (!bp_wl_is_disconnected(wl)) {
            prepared_read = true;
            int fr = bp_wl_flush(wl);
            if (fr == 1) {
                wl_need_pollout = true;
            } else if (fr < 0) {
                bp_wl_cancel_read(wl);
                prepared_read = false;
                wl_fd = -1;
            }
        } else {
            wl_fd = -1;
        }
    }

    size_t max_needed = (size_t)n_glib + BP_MAX_WATCH_FDS + 3u;
    if (!bp_ensure_pfds(max_needed)) {
        if (prepared_read) bp_wl_cancel_read(wl);
        if (acquired) g_main_context_release(gctx);
        return 0;
    }

    nfds_t nfds = 0;

    int wake_idx = -1;
    if (g_wake_fd >= 0) {
        wake_idx = (int)nfds;
        g_pfds[nfds++] = (struct pollfd){ .fd = g_wake_fd, .events = POLLIN };
    }

    int wl_idx = -1;
    if (wl_fd >= 0) {
        wl_idx = (int)nfds;
        short evs = POLLIN;
        if (wl_need_pollout) evs |= POLLOUT;
        g_pfds[nfds++] = (struct pollfd){ .fd = wl_fd, .events = evs };
    }

    int repeat_idx = -1;
    int repeat_fd = (wl && !bp_wl_is_disconnected(wl)) ? bp_wl_repeat_fd(wl) : -1;
    if (repeat_fd >= 0) {
        repeat_idx = (int)nfds;
        g_pfds[nfds++] = (struct pollfd){ .fd = repeat_fd, .events = POLLIN };
    }

    int glib_start = (int)nfds;
    for (gint i = 0; i < n_glib; i++) {
        g_pfds[nfds++] = (struct pollfd){ .fd = g_glib_fds[i].fd, .events = (short)g_glib_fds[i].events };
    }

    int watch_start = (int)nfds;
    int watch_slots[BP_MAX_WATCH_FDS];
    int n_watch = 0;
    for (int i = 0; i < BP_MAX_WATCH_FDS; i++) {
        if (g_watches[i].active) {
            watch_slots[n_watch++] = i;
            g_pfds[nfds++] = (struct pollfd){ .fd = g_watches[i].fd, .events = g_watches[i].events };
        }
    }

    int pr = poll(g_pfds, nfds, effective_timeout);

    if (prepared_read) {
        if (pr > 0 && wl_idx >= 0 && (g_pfds[wl_idx].revents & (POLLIN | POLLERR | POLLHUP))) {
            bp_wl_read_events(wl);
        } else {
            bp_wl_cancel_read(wl);
        }
        if (pr > 0 && wl_idx >= 0 && (g_pfds[wl_idx].revents & POLLOUT) && !bp_wl_is_disconnected(wl)) {
            bp_wl_flush(wl);
        }
        if (!bp_wl_is_disconnected(wl)) {
            bp_wl_dispatch_pending(wl);
        }
    }

    if (pr > 0 && repeat_idx >= 0 && (g_pfds[repeat_idx].revents & POLLIN) && wl && !bp_wl_is_disconnected(wl)) {
        bp_wl_handle_repeat(wl);
    }

    if (pr > 0 && wake_idx >= 0 && (g_pfds[wake_idx].revents & POLLIN)) {
        uint64_t val;
        while (read(g_wake_fd, &val, sizeof(val)) > 0) {}
    }

    int ready_mask = 0;
    if (pr > 0) {
        for (int i = 0; i < n_watch; i++) {
            if (g_pfds[watch_start + i].revents != 0) {
                ready_mask |= 1 << (watch_slots[i] & 30);
            }
        }
    }

    if (acquired) {
        for (gint i = 0; i < n_glib; i++) {
            g_glib_fds[i].revents = (gushort)g_pfds[glib_start + i].revents;
        }
        if (g_main_context_check(gctx, max_priority, g_glib_fds, n_glib)) {
            g_main_context_dispatch(gctx);
        }
        while (g_main_context_iteration(gctx, FALSE)) {}
        g_main_context_release(gctx);
    }

    return ready_mask;
}

void blood_host_wake(void) { bp_loop_wake(); }
int32_t blood_host_poll(int32_t timeout_ms) { return (int32_t)bp_loop_poll((int)timeout_ms); }
int32_t blood_host_watch_fd(int32_t fd, uint32_t events) { return (int32_t)bp_loop_watch_fd((int)fd, events); }
void blood_host_unwatch_fd(int32_t fd) { bp_loop_unwatch_fd((int)fd); }
uint32_t blood_host_signal_received(void) {
    if (g_signal_received != 0) return (uint32_t)g_signal_received;
    return g_quit_requested ? 1u : 0u;
}
