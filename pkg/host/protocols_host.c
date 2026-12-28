// Only compile Wayland protocols NOT already compiled by pkg/ui/linux/protocols_linux.c
// (pkg/ui already provides xdg-shell, xdg-decoration-unstable-v1, cursor-shape-v1).
#include "protocols/fractional-scale-v1-protocol.c"
#undef WL_PRIVATE
#include "protocols/viewporter-protocol.c"
#undef WL_PRIVATE
#include "protocols/text-input-unstable-v3-protocol.c"
#undef WL_PRIVATE
#include "protocols/xdg-activation-v1-protocol.c"
#undef WL_PRIVATE
#include "protocols/xdg-toplevel-icon-v1-protocol.c"
#undef WL_PRIVATE
#include "protocols/primary-selection-unstable-v1-protocol.c"
#undef WL_PRIVATE
#include "protocols/linux-dmabuf-v1-protocol.c"
