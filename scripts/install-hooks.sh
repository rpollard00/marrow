#!/usr/bin/env bash
# Installs fast local git hooks (pre-commit diff guardrails + pre-push incremental CI).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PRE_PUSH="$ROOT/.git/hooks/pre-push"
PRE_COMMIT="$ROOT/.git/hooks/pre-commit"

cat >"$PRE_COMMIT" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
ROOT="$(git rev-parse --show-toplevel)"
if [ -f "$ROOT/scripts/check-guardrails.py" ]; then
    python3 "$ROOT/scripts/check-guardrails.py" --strict
fi
if [ -f "$ROOT/scripts/audit-wave-diff.py" ]; then
    python3 "$ROOT/scripts/audit-wave-diff.py" --staged --strict
fi
EOF

cat >"$PRE_PUSH" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
ROOT="$(git rev-parse --show-toplevel)"
exec "$ROOT/scripts/ci.sh"
EOF

chmod +x "$PRE_COMMIT" "$PRE_PUSH" "$ROOT/scripts/ci.sh"
echo "Installed git hooks: $PRE_COMMIT and $PRE_PUSH"
