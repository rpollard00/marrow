#define _GNU_SOURCE
#include <signal.h>
#include <sys/syscall.h>
#include <unistd.h>

// Linux 6.9 added process-group signaling through a pidfd. Holding the fd
// identifies the original group even after the shell is reaped and its ID is reused.
static int signal_group(int fd, int sig) {
    const unsigned int process_group = 1U << 2;
    return syscall(SYS_pidfd_send_signal, fd, sig, NULL, process_group);
}

int bp_mito_bash_open_group(int pgid) {
    int fd = syscall(SYS_pidfd_open, pgid, 0U);
    if (fd >= 0 && signal_group(fd, 0) == 0)
        return fd;
    if (fd >= 0)
        close(fd);
    return -1;
}

int bp_mito_bash_group_exists(int fd) {
    return signal_group(fd, 0) == 0;
}

void bp_mito_bash_close_group(int fd, int terminate) {
    if (terminate) {
        signal_group(fd, SIGTERM);
        signal_group(fd, SIGKILL);
    }
    close(fd);
}

int bp_mito_bash_suspend_self(void) {
    struct sigaction ign = {0};
    struct sigaction old_int = {0};
    struct sigaction dfl = {0};
    sigset_t tstp_set;

    ign.sa_handler = SIG_IGN;
    sigemptyset(&ign.sa_mask);
    sigaction(SIGINT, &ign, &old_int);

    dfl.sa_handler = SIG_DFL;
    sigemptyset(&dfl.sa_mask);
    sigaction(SIGTSTP, &dfl, NULL);

    sigemptyset(&tstp_set);
    sigaddset(&tstp_set, SIGTSTP);
    sigprocmask(SIG_UNBLOCK, &tstp_set, NULL);

    int rc = kill(0, SIGTSTP);
    sigaction(SIGINT, &old_int, NULL);
    return rc;
}
