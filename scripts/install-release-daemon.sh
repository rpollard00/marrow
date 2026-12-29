#!/usr/bin/env bash
# Installs and enables user-level systemd timers on this host (e.g. pal9000)
# for zero-GitHub-Actions automated Marrow releases:
#   - marrow-release-tags.timer     (polls every 3 min for newly pushed vX.Y.Z tags)
#   - marrow-release-nightly.timer  (runs daily at 03:00 if origin/main moved)
#
# Usage:
#   ./scripts/install-release-daemon.sh            # install + enable both timers
#   ./scripts/install-release-daemon.sh --tags-only
#   ./scripts/install-release-daemon.sh --uninstall
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
TAGS_ONLY=0
UNINSTALL=0

while [ "$#" -gt 0 ]; do
    case "$1" in
        --tags-only) TAGS_ONLY=1; shift ;;
        --uninstall) UNINSTALL=1; shift ;;
        -h|--help)
            sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'
            exit 0
            ;;
        *)
            echo "install-release-daemon.sh: unknown option: $1" >&2
            exit 2
            ;;
    esac
done

if [ "$UNINSTALL" -eq 1 ]; then
    systemctl --user disable --now marrow-release-tags.timer marrow-release-nightly.timer 2>/dev/null || true
    rm -f \
        "${UNIT_DIR}/marrow-release-tags.service" \
        "${UNIT_DIR}/marrow-release-tags.timer" \
        "${UNIT_DIR}/marrow-release-nightly.service" \
        "${UNIT_DIR}/marrow-release-nightly.timer"
    systemctl --user daemon-reload
    echo "Uninstalled Marrow release daemon timers."
    exit 0
fi

mkdir -p "$UNIT_DIR"

DAEMON_PATH="PATH=${HOME}/.local/bin:${HOME}/.blood/bin:/home/linuxbrew/.linuxbrew/bin:${HOME}/.bun/bin:/usr/local/bin:/usr/bin:/bin"

cat > "${UNIT_DIR}/marrow-release-tags.service" <<EOF
[Unit]
Description=Marrow automated stable release builder (pushed vX.Y.Z tags)
After=network-online.target

[Service]
Type=oneshot
WorkingDirectory=${ROOT}
Environment=${DAEMON_PATH}
ExecStart=${ROOT}/scripts/release-daemon.sh --tags
Nice=10
EOF

cat > "${UNIT_DIR}/marrow-release-tags.timer" <<EOF
[Unit]
Description=Poll rpollard00/marrow for new SemVer release tags every 3 minutes

[Timer]
OnBootSec=1min
OnUnitActiveSec=3min
RandomizedDelaySec=20s
Unit=marrow-release-tags.service

[Install]
WantedBy=timers.target
EOF

if [ "$TAGS_ONLY" -eq 0 ]; then
    cat > "${UNIT_DIR}/marrow-release-nightly.service" <<EOF
[Unit]
Description=Marrow automated nightly release builder (rolling nightly channel)
After=network-online.target

[Service]
Type=oneshot
WorkingDirectory=${ROOT}
Environment=${DAEMON_PATH}
ExecStart=${ROOT}/scripts/release-daemon.sh --nightly
Nice=10
EOF

    cat > "${UNIT_DIR}/marrow-release-nightly.timer" <<EOF
[Unit]
Description=Build and publish Marrow nightly release at 03:00 daily when main advances

[Timer]
OnCalendar=*-*-* 03:00:00
RandomizedDelaySec=5min
Persistent=true
Unit=marrow-release-nightly.service

[Install]
WantedBy=timers.target
EOF
fi

systemctl --user daemon-reload
systemctl --user enable --now marrow-release-tags.timer
if [ "$TAGS_ONLY" -eq 0 ]; then
    systemctl --user enable --now marrow-release-nightly.timer
fi

echo "Enabled Marrow release timers:"
systemctl --user list-timers 'marrow-release-*' --no-pager
