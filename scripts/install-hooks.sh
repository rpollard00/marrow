#!/usr/bin/env bash
# Installs the fast local CI gate as a git pre-push hook (zero GitHub Actions minutes).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOOK="$ROOT/.git/hooks/pre-push"

cat >"$HOOK" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
ROOT="$(git rev-parse --show-toplevel)"
exec "$ROOT/scripts/ci.sh"
EOF

chmod +x "$HOOK" "$ROOT/scripts/ci.sh"
echo "Installed fast local CI pre-push hook at $HOOK"
