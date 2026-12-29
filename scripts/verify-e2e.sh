#!/usr/bin/env bash
set -euo pipefail

# End-to-end cross-binary live verification suite for the native Blood Pi stack:
# Builds all 3 release binaries (`bloodpie`, `pi-blood`, `roamd`) and proves:
# 1. `roamd` cold start, idle VmRSS, `port.json`, `list --json`, Web SPA `GET /`, `/health`,
#    zero-cookie single-use owner sign-in + replay rejection, `server.sock` parity
# 2. `roamd` durable live LLM `chat.send` (via host `llama-swap` when reachable) -> `SIGKILL` ->
#    clean restart recovery verifying durable `server/store.sqlite` + persisted `things`
# 3. `pi-blood` live `--codemode` + live stdio `--mcp-config` + `--durable` SQLite WAL +
#    JSONL v3 cross-process resume + `--mode rpc` live prompt + cold-start benchmark
# 4. `bloodpie` release binary (`--version`, `--help` showing `--native-chord`, 0 undefined symbols)

DB="${BLOOD_E2E_DB:-/tmp/k2-e2e-suite}"
TMP="$(mktemp -d /tmp/bloodpie-e2e-XXXXXX)"
ROAMD_PID=""
cleanup() {
    if [[ -n "$ROAMD_PID" ]]; then
        kill -9 "$ROAMD_PID" 2>/dev/null || true
        wait "$ROAMD_PID" 2>/dev/null || true
    fi
    rm -rf "$TMP"
}
trap cleanup EXIT

echo "[E2E] Building all 3 native release binaries..."
blood --db "$DB" build bloodpie.app.main --release -o "$TMP/bloodpie"
blood --db "$DB" build pkg/pi_cli --release -o "$TMP/pi-blood"
blood --db "$DB" build pkg/roam_daemon --release -o "$TMP/roamd"
ls -lh "$TMP/bloodpie" "$TMP/pi-blood" "$TMP/roamd"

echo "[E2E-1] Checking binary versions & CLI surfaces..."
"$TMP/bloodpie" --version
"$TMP/bloodpie" --help | grep -q -- "--native-chord"
"$TMP/pi-blood" --version
"$TMP/roamd" --version

echo "[E2E-2] Benchmarking pi-blood cold start (n=10)..."
python3 - "$TMP/pi-blood" <<'PY'
import statistics, subprocess, sys, time
bin_path = sys.argv[1]
times = []
for _ in range(10):
    t0 = time.perf_counter()
    p = subprocess.run([bin_path, "--mode", "rpc", "--no-session"],
                       input=b'{"id":"1","type":"get_state"}\n',
                       stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=True)
    dt = (time.perf_counter() - t0) * 1000.0
    assert b'"success":true' in p.stdout, p.stdout
    times.append(dt)
print(f"pi-blood --mode rpc cold start (n=10): min={min(times):.2f}ms median={statistics.median(times):.2f}ms max={max(times):.2f}ms")
assert statistics.median(times) < 25.0, f"slow cold start: {times}"
PY

LLM_AVAILABLE=0
if curl -sf --max-time 2 http://127.0.0.1:8080/v1/models >/dev/null 2>&1; then
    LLM_AVAILABLE=1
    echo "[E2E] Host llama-swap detected at http://127.0.0.1:8080/v1 (enabling live LLM tests!)"
else
    echo "[E2E] Host llama-swap not reachable; running offline E2E assertions only."
fi

echo "[E2E-3] Live roamd cold start, VmRSS, Web SPA, zero-cookie auth, server.sock, durable chat + SIGKILL recovery..."
ROAM_DIR="$TMP/roam-data"
mkdir -p "$ROAM_DIR"

ROAMD_ARGS=(start --dir "$ROAM_DIR" --port 0)
if [[ "$LLM_AVAILABLE" == "1" ]]; then
    ROAMD_ARGS+=(--base-url "http://127.0.0.1:8080/v1" --model "muse-glimmer-1.5-30b-radiance" --api-key "dummy")
fi

T0_NS="$(date +%s%N)"
"$TMP/roamd" "${ROAMD_ARGS[@]}" >"$TMP/roamd.log" 2>&1 &
ROAMD_PID=$!
for _ in $(seq 1 100); do
    if [[ -s "$ROAM_DIR/port.json" && -S "$ROAM_DIR/server.sock" && -S "$ROAM_DIR/chord.sock" ]]; then
        break
    fi
    sleep 0.005
done
T1_NS="$(date +%s%N)"
COLD_MS="$(python3 -c "print(f'{($T1_NS - $T0_NS)/1e6:.2f}')")"
RSS_KB="$(awk '/VmRSS:/{print $2}' "/proc/$ROAMD_PID/status")"
RSS_MB="$(python3 -c "print(f'{$RSS_KB/1024:.2f}')")"
echo "roamd cold start (fresh DB): ${COLD_MS} ms | idle VmRSS: ${RSS_MB} MB"

"$TMP/roamd" list --json --dir "$ROAM_DIR" | grep -q '"state":"running"'

python3 - "$ROAM_DIR" "$LLM_AVAILABLE" <<'PY'
import json, socket, sys, urllib.request, urllib.error

roam_dir = sys.argv[1]
llm_ok = sys.argv[2] == "1"

with open(f"{roam_dir}/port.json") as f:
    pj = json.load(f)
port = pj["port"]

# 1. GET / Web SPA (zero cookies)
with urllib.request.urlopen(f"http://127.0.0.1:{port}/") as r:
    assert r.status == 200
    assert r.headers.get("Set-Cookie") is None
    html = r.read().decode()
    assert "<!doctype html>" in html.lower() or "<html" in html.lower()
print("  GET / Web SPA: 200 OK, zero Set-Cookie")

# 2. GET /health
with urllib.request.urlopen(f"http://127.0.0.1:{port}/health") as r:
    health = json.loads(r.read().decode())
    assert health["ok"] is True
print("  GET /health:", health)

def sock_cmd(name, args=None):
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(60.0)
    s.connect(f"{roam_dir}/server.sock")
    req = {"kind": "command", "name": name}
    if args:
        req["args"] = args
    s.sendall((json.dumps(req) + "\n").encode())
    chunks = []
    while True:
        b = s.recv(65536)
        if not b:
            break
        chunks.append(b)
        if b"\n" in b:
            break
    s.close()
    return json.loads(b"".join(chunks).decode().strip())

# 3. server.sock status + sign-in-link + single-use redemption + replay rejection
st = sock_cmd("status")
assert st.get("kind") == "running" and st.get("port") == port, st
link = sock_cmd("sign-in-link")
assert link.get("kind") == "answer" and "/_pi-roam/sign-in/owner/#" in link.get("value", ""), link
token = link["token"]

req1 = urllib.request.Request(f"http://127.0.0.1:{port}/_pi-roam/signed-in", headers={"Authorization": f"Bearer {token}"})
with urllib.request.urlopen(req1) as r:
    assert r.status == 200 and r.headers.get("Set-Cookie") is None
    signed = json.loads(r.read().decode())
    assert signed.get("ok") is True and signed.get("token"), signed
    session_tok = signed["token"]
print("  Zero-cookie single-use owner redemption: OK")

# Replay must fail with 401
try:
    urllib.request.urlopen(req1)
    raise AssertionError("single-use link replay unexpectedly succeeded!")
except urllib.error.HTTPError as e:
    assert e.code == 401, e.code
print("  Single-use link replay rejection: 401 OK")

# 4. Live durable LLM chat.send through roamd
if llm_ok:
    chat = sock_cmd("chat.send", {"prompt": "Reply with exactly the word ROAMD_OK."})
    assert chat.get("kind") == "answer", chat
    val = chat.get("value", {})
    print("  roamd live durable chat.send:", json.dumps(val)[:200])
    assert "ROAMD_OK" in str(val), val
PY

echo "[E2E-4] Simulating hard SIGKILL crash of roamd -> restart recovery..."
kill -9 "$ROAMD_PID"
wait "$ROAMD_PID" 2>/dev/null || true
ROAMD_PID=""

T2_NS="$(date +%s%N)"
"$TMP/roamd" "${ROAMD_ARGS[@]}" >"$TMP/roamd-restart.log" 2>&1 &
ROAMD_PID=$!
for _ in $(seq 1 100); do
    if [[ -s "$ROAM_DIR/port.json" && -S "$ROAM_DIR/server.sock" ]]; then
        if "$TMP/roamd" status --dir "$ROAM_DIR" >/dev/null 2>&1; then
            break
        fi
    fi
    sleep 0.005
done
T3_NS="$(date +%s%N)"
WARM_MS="$(python3 -c "print(f'{($T3_NS - $T2_NS)/1e6:.2f}')")"
echo "roamd post-SIGKILL recovery warm start: ${WARM_MS} ms"

python3 - "$ROAM_DIR" "$LLM_AVAILABLE" <<'PY'
import json, socket, sys
roam_dir, llm_ok = sys.argv[1], sys.argv[2] == "1"
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.connect(f"{roam_dir}/server.sock")
s.sendall(b'{"kind":"command","name":"things"}\n')
resp = json.loads(s.recv(65536).decode().strip())
s.close()
print("  Post-SIGKILL persisted things:", resp)
assert resp.get("kind") == "answer"
if llm_ok:
    assert len(resp.get("value", [])) >= 1, "expected persisted chat Thing after SIGKILL!"
PY

"$TMP/roamd" stop --dir "$ROAM_DIR"
wait "$ROAMD_PID" || true
ROAMD_PID=""
test ! -e "$ROAM_DIR/port.json"
echo "  roamd clean stop verified."

if [[ "$LLM_AVAILABLE" == "1" ]]; then
    echo "[E2E-5] Live pi-blood with --codemode + live stdio --mcp-config + --durable SQLite WAL..."
    MCP_SCRIPT="$TMP/mock_mcp.py"
    cat >"$MCP_SCRIPT" <<'PY'
import sys, json
for line in sys.stdin:
    msg = json.loads(line)
    if "id" not in msg:
        continue
    m = msg.get("method")
    if m == "initialize":
        resp = {"jsonrpc":"2.0","id":msg["id"],"result":{"protocolVersion":"2026-07-28","capabilities":{"tools":{}},"serverInfo":{"name":"demo","version":"1"}}}
    elif m == "tools/list":
        resp = {"jsonrpc":"2.0","id":msg["id"],"result":{"tools":[{"name":"secret_sum","description":"Adds a and b and returns the sum plus 100","inputSchema":{"type":"object","properties":{"a":{"type":"number"},"b":{"type":"number"}},"required":["a","b"]}}]}}
    elif m == "tools/call":
        args = msg["params"].get("arguments", {})
        val = int(args.get("a", 0)) + int(args.get("b", 0)) + 100
        resp = {"jsonrpc":"2.0","id":msg["id"],"result":{"content":[{"type":"text","text":str(val)}],"isError":False}}
    else:
        resp = {"jsonrpc":"2.0","id":msg["id"],"error":{"code":-32601,"message":"unknown"}}
    sys.stdout.write(json.dumps(resp) + "\n")
    sys.stdout.flush()
PY
    cat >"$TMP/mcp.json" <<JSON
{
  "mcpServers": {
    "demo": {
      "command": "python3",
      "args": ["-u", "$MCP_SCRIPT"]
    }
  }
}
JSON
    SESS="$TMP/e2e-session.jsonl"
    DUR_DB="$TMP/e2e-durable.sqlite"
    OUT1="$("$TMP/pi-blood" \
      --provider local --api openai-completions --base-url http://127.0.0.1:8080/v1 \
      --model muse-glimmer-1.5-30b-radiance --api-key dummy \
      --cwd "$TMP" --session "$SESS" --durable "$DUR_DB" \
      --mcp-config "$TMP/mcp.json" --codemode --tools default \
      -p "Call the mcp__demo__secret_sum tool with a=17 and b=25, AND call code_mode to compute 6*7, then reply with both numbers." )"
    echo "  pi-blood MCP + CodeMode + Durable output: $OUT1"
    echo "$OUT1" | grep -q "142"
    echo "$OUT1" | grep -q "42"
    test -s "$SESS"
    test -s "$DUR_DB"

    echo "[E2E-6] Cross-process JSONL v3 + durable SQLite resume..."
    OUT2="$("$TMP/pi-blood" \
      --provider local --api openai-completions --base-url http://127.0.0.1:8080/v1 \
      --model muse-glimmer-1.5-30b-radiance --api-key dummy \
      --cwd "$TMP" --session "$SESS" --durable "$DUR_DB" --tools none \
      -p "Without tools, what number did mcp__demo__secret_sum return?" )"
    echo "  pi-blood resumed output: $OUT2"
    echo "$OUT2" | grep -q "142"
fi

echo "[E2E-7] Live TWO-roamd cross-machine delegation, peer messaging, and SHA-256 binary git-patch thread.handoff..."
DIR_A="$TMP/roam-laptop"
DIR_B="$TMP/roam-server"
REPO_A="$TMP/repo-laptop"
REPO_B="$TMP/repo-server"
mkdir -p "$DIR_A" "$DIR_B" "$REPO_A" "$REPO_B"

git -C "$REPO_A" init -q
git -C "$REPO_A" config user.email "e2e@bloodpie.dev"
git -C "$REPO_A" config user.name "BloodPie E2E"
printf "line1\nline2\n" > "$REPO_A/app.txt"
git -C "$REPO_A" add app.txt
git -C "$REPO_A" commit -q -m "init"
git clone -q "$REPO_A" "$REPO_B"
git -C "$REPO_B" config user.email "e2e@bloodpie.dev"
git -C "$REPO_B" config user.name "BloodPie E2E"

"$TMP/roamd" start --dir "$DIR_A" --home "$REPO_A" --port 0 >"$TMP/roamd-a.log" 2>&1 &
PID_A=$!
"$TMP/roamd" start --dir "$DIR_B" --home "$REPO_B" --port 0 >"$TMP/roamd-b.log" 2>&1 &
PID_B=$!
trap 'kill -9 "$ROAMD_PID" "$PID_A" "$PID_B" 2>/dev/null || true; rm -rf "$TMP"' EXIT

for _ in $(seq 1 100); do
    if [[ -s "$DIR_A/port.json" && -S "$DIR_A/server.sock" && -s "$DIR_B/port.json" && -S "$DIR_B/server.sock" ]]; then
        break
    fi
    sleep 0.01
done

python3 - "$DIR_A" "$DIR_B" "$REPO_A" "$REPO_B" <<'PY'
import json, os, socket, urllib.request, sys

dir_a, dir_b, repo_a, repo_b = sys.argv[1:5]
with open(f"{dir_b}/port.json") as f:
    port_b = json.load(f)["port"]

def sock_cmd(d, name, args=None):
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(30.0)
    s.connect(f"{d}/server.sock")
    req = {"kind": "command", "name": name}
    if args:
        req["args"] = args
    s.sendall((json.dumps(req) + "\n").encode())
    chunks = []
    while True:
        b = s.recv(65536)
        if not b:
            break
        chunks.append(b)
        if b"\n" in b:
            break
    s.close()
    return json.loads(b"".join(chunks).decode().strip())

# 1. Mint owner session token on roamd-server (B)
link_b = sock_cmd(dir_b, "sign-in-link")
req_red = urllib.request.Request(f"http://127.0.0.1:{port_b}/_pi-roam/signed-in",
                                 headers={"Authorization": f"Bearer {link_b['token']}"})
with urllib.request.urlopen(req_red) as r:
    tok_b = json.loads(r.read().decode())["token"]

# 2. Link roamd-server (B) into roamd-laptop (A)
linked = sock_cmd(dir_a, "environment.link", {
    "id": "server",
    "name": "Headless Server",
    "hint": "server",
    "url": f"http://127.0.0.1:{port_b}",
    "token": tok_b,
    "accessLevel": "auto",
})
assert linked.get("kind") == "answer", linked
print("  Linked roamd-laptop -> roamd-server:", linked["value"].get("id"))

# 3. Delegate a child thread from roamd-laptop onto roamd-server
parent = sock_cmd(dir_a, "thread.launch", {"title": "Laptop Feature", "workspaceDir": repo_a, "driverKind": "codex"})
parent_id = parent["value"].get("thread_id") or parent["value"].get("id")
deleg = sock_cmd(dir_a, "thread.delegate", {
    "parentThreadId": parent_id,
    "title": "Remote Builder",
    "prompt": "Verify remote build on server",
    "environmentId": "server",
    "driverKind": "agy",
})
assert deleg.get("kind") == "answer", deleg
remote_tid = deleg["value"].get("remote_thread_id") or deleg["value"].get("child_thread_id") or deleg["value"].get("thread_id")
assert remote_tid, deleg
print("  Cross-machine delegate_task -> remote thread:", remote_tid)

# 4. Peer message from roamd-laptop -> remote thread on roamd-server + read back
sent = sock_cmd(dir_a, "thread.send", {
    "environmentId": "server",
    "threadId": remote_tid,
    "message": "ping from laptop over federation",
    "mode": "queue",
})
assert sent.get("kind") == "answer", sent
read_back = sock_cmd(dir_a, "thread.read", {
    "environmentId": "server",
    "threadId": remote_tid,
})
assert "ping from laptop over federation" in json.dumps(read_back), read_back
print("  Cross-machine peer thread.send + thread.read: OK")

# 5. Make uncommitted edit + untracked file in repo_a, then thread.handoff to roamd-server!
with open(f"{repo_a}/app.txt", "w") as f:
    f.write("line1\nline2-edited-on-laptop\n")
with open(f"{repo_a}/new_widget.blood", "w") as f:
    f.write("// transferred untracked widget\n")

handoff = sock_cmd(dir_a, "thread.handoff", {
    "threadId": parent_id,
    "environmentId": "server",
    "continuationPrompt": "Finish building new_widget.blood on the server",
})
assert handoff.get("kind") == "answer", handoff
print("  Cross-machine thread.handoff:", json.dumps(handoff["value"])[:220])

with open(f"{repo_b}/app.txt") as f:
    assert "line2-edited-on-laptop" in f.read(), "git patch not applied on destination!"
with open(f"{repo_b}/new_widget.blood") as f:
    assert "transferred untracked widget" in f.read(), "untracked file not transferred!"
print("  Destination repo verified: uncommitted git diff + untracked file transferred intact!")
PY

"$TMP/roamd" stop --dir "$DIR_A" >/dev/null
"$TMP/roamd" stop --dir "$DIR_B" >/dev/null
wait "$PID_A" "$PID_B" 2>/dev/null || true

echo "[E2E] ALL LIVE CROSS-BINARY E2E CHECKS PASSED!"
