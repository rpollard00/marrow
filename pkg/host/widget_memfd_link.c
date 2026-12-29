// Compiles pkg/roam_widgets/widget_memfd.c under host-internal bp_host_w_* symbol names so
// bloodpie.host has zero duplicate C symbols when linked alongside bloodpie.roam_widgets and
// zero undefined C symbols when linked standalone (e.g. bloodpie.app).

#define bp_widget_memfd_create          bp_host_w_memfd_create
#define bp_widget_memfd_create_unsealed bp_host_w_memfd_create_unsealed
#define bp_widget_memfd_get_seals       bp_host_w_memfd_get_seals
#define bp_widget_memfd_close_fd        bp_host_w_memfd_close_fd
#define bp_widget_memfd_map_rw          bp_host_w_memfd_map_rw
#define bp_widget_memfd_map_ro          bp_host_w_memfd_map_ro
#define bp_widget_memfd_unmap           bp_host_w_memfd_unmap
#define bp_widget_memfd_read_seq        bp_host_w_memfd_read_seq
#define bp_widget_memfd_size            bp_host_w_memfd_size
#define bp_widget_memfd_publish         bp_host_w_memfd_publish
#define bp_widget_validate_memfd        bp_host_w_validate_memfd
#define bp_widget_validate_mapped_ro    bp_host_w_validate_mapped_ro
#define bp_widget_memfd_copy_bytes      bp_host_w_memfd_copy_bytes
#define bp_widget_apply_sandbox         bp_host_w_apply_sandbox
#define bp_widget_sandbox_selftest      bp_host_w_sandbox_selftest

#include "../roam_widgets/widget_memfd.c"
