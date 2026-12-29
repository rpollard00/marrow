#!/usr/bin/env bash
set -euo pipefail

# Permanent end-to-end live binary behavioral parity verification suite for
# `pi-blood` and `roamd`.
#
# Safety:
# - Operates strictly inside a disposable `mktemp -d` directory with isolated
#   `HOME`, `PI_CODING_AGENT_DIR`, and `PI_OFFLINE=1`.
# - NEVER reads or modifies `$HOME/.pi/agent` or user state.
# - Uses a deterministic loopback Python mock OpenAI SSE server + stdio MCP server.

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BLOOD_DB_ARGS=()
if [[ -n "${BLOOD_PARITY_DB:-}" ]]; then
    BLOOD_DB_ARGS=(--db "$BLOOD_PARITY_DB")
fi
TMP="$(mktemp -d /tmp/bloodpie-parity-XXXXXX)"
cleanup() {
    rm -rf "$TMP"
}
trap cleanup EXIT

PI_BIN="${PI_BLOOD_BIN:-}"
ROAMD_BIN_PATH="${ROAMD_BIN:-}"

if [[ -z "$PI_BIN" || ! -x "$PI_BIN" ]]; then
    echo "[PARITY] Building pi-blood..."
    PI_BIN="$TMP/pi-blood"
    (cd "$ROOT" && blood "${BLOOD_DB_ARGS[@]}" build --dev pkg/pi_cli -o "$PI_BIN")
fi

if [[ -z "$ROAMD_BIN_PATH" || ! -x "$ROAMD_BIN_PATH" ]]; then
    echo "[PARITY] Building roamd..."
    ROAMD_BIN_PATH="$TMP/roamd"
    (cd "$ROOT" && blood "${BLOOD_DB_ARGS[@]}" build --dev pkg/roam_daemon -o "$ROAMD_BIN_PATH")
fi

python3 - "$PI_BIN" "$ROAMD_BIN_PATH" "$TMP" <<'PY'
import base64
import hashlib
import http.server
import json
import os
import select
import signal
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid

PI_BIN = sys.argv[1]
ROAMD_BIN = sys.argv[2]
TMP_ROOT = sys.argv[3]

# ============================================================================
# 1. Local Deterministic Mock OpenAI-Compatible SSE Server
# ============================================================================

class MockState:
    def __init__(self):
        self.lock = threading.Lock()
        self.requests = []

    def record(self, body):
        with self.lock:
            self.requests.append(body)

    def clear(self):
        with self.lock:
            self.requests.clear()

    def snapshot(self):
        with self.lock:
            return list(self.requests)


MOCK_STATE = MockState()


def sse_chunk(delta, finish_reason=None, usage=None):
    obj = {
        "id": "chatcmpl-parity",
        "object": "chat.completion.chunk",
        "choices": [{"index": 0, "delta": delta, "finish_reason": finish_reason}],
    }
    if usage is not None:
        obj["usage"] = usage
    return f"data: {json.dumps(obj)}\n\n".encode("utf-8")


class MockOpenAIHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length) if length > 0 else b"{}"
        try:
            body = json.loads(raw.decode("utf-8"))
        except Exception:
            body = {}
        MOCK_STATE.record(body)

        msgs = body.get("messages", [])
        last_user = ""
        has_tool_result = False
        for m in msgs:
            if m.get("role") == "user":
                c = m.get("content", "")
                if isinstance(c, list):
                    last_user = " ".join(p.get("text", "") for p in c if isinstance(p, dict))
                else:
                    last_user = str(c)
            elif m.get("role") == "tool":
                has_tool_result = True

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.end_headers()

        try:
            if "SLOW_ABORT" in last_user and not has_tool_result:
                self.wfile.write(sse_chunk({"role": "assistant", "content": "PART_ONE_"}))
                self.wfile.flush()
                time.sleep(2.0)
                self.wfile.write(sse_chunk({"content": "SHOULD_NOT_ARRIVE"}))
                self.wfile.write(sse_chunk({}, finish_reason="stop"))
                self.wfile.write(b"data: [DONE]\n\n")
                self.wfile.flush()
                return

            if "TRIGGER_MCP_CALL_TOOL" in last_user and not has_tool_result:
                tc = [{
                    "index": 0,
                    "id": "call_mcp_w01",
                    "type": "function",
                    "function": {
                        "name": "mcp_call_tool",
                        "arguments": json.dumps({
                            "server_name": "demo",
                            "tool_name": "echo_tool",
                            "arguments": {},
                        }),
                    },
                }]
                self.wfile.write(sse_chunk({"role": "assistant", "tool_calls": tc}))
                self.wfile.write(sse_chunk({}, finish_reason="tool_calls"))
                self.wfile.write(b"data: [DONE]\n\n")
                self.wfile.flush()
                return

            if "TRIGGER_WRITE_TOOL" in last_user and not has_tool_result:
                tc = [{
                    "index": 0,
                    "id": "call_write_p0",
                    "type": "function",
                    "function": {
                        "name": "write",
                        "arguments": json.dumps({"path": "forbidden.txt", "content": "WRITTEN"}),
                    },
                }]
                self.wfile.write(sse_chunk({"role": "assistant", "tool_calls": tc}))
                self.wfile.write(sse_chunk({}, finish_reason="tool_calls"))
                self.wfile.write(b"data: [DONE]\n\n")
                self.wfile.flush()
                return

            if "TRIGGER_MIXED_TOOLS" in last_user and not has_tool_result:
                tcs = [
                    {
                        "index": 0,
                        "id": "call_read_1",
                        "type": "function",
                        "function": {"name": "read", "arguments": json.dumps({"path": "allowed.txt"})},
                    },
                    {
                        "index": 1,
                        "id": "call_write_2",
                        "type": "function",
                        "function": {"name": "write", "arguments": json.dumps({"path": "blocked_w.txt", "content": "NO"})},
                    },
                    {
                        "index": 2,
                        "id": "call_bash_3",
                        "type": "function",
                        "function": {"name": "bash", "arguments": json.dumps({"command": "touch blocked_b.txt"})},
                    },
                ]
                self.wfile.write(sse_chunk({"role": "assistant", "tool_calls": tcs}))
                self.wfile.write(sse_chunk({}, finish_reason="tool_calls"))
                self.wfile.write(b"data: [DONE]\n\n")
                self.wfile.flush()
                return

            reply = "PARITY_OK"
            if has_tool_result:
                tool_texts = [str(m.get("content", "")) for m in msgs if m.get("role") == "tool"]
                reply = "AFTER_TOOLS:" + "|".join(tool_texts)

            self.wfile.write(sse_chunk({"role": "assistant", "content": reply}))
            self.wfile.write(
                sse_chunk(
                    {},
                    finish_reason="stop",
                    usage={"prompt_tokens": 20, "completion_tokens": 5, "total_tokens": 25},
                )
            )
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass


class ThreadedHTTPServer(http.server.ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


MOCK_SERVER = ThreadedHTTPServer(("127.0.0.1", 0), MockOpenAIHandler)
MOCK_PORT = MOCK_SERVER.server_address[1]
threading.Thread(target=MOCK_SERVER.serve_forever, daemon=True).start()


# ============================================================================
# 2. Isolated Environment & Mock MCP Fixture Helpers
# ============================================================================

def make_mcp_script(path, marker_path):
    code = f"""import sys, json
with open({marker_path!r}, "w") as f:
    f.write("STARTED\\n")
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    if "id" not in msg:
        continue
    m = msg.get("method", "")
    if m == "initialize":
        resp = {{"jsonrpc": "2.0", "id": msg["id"], "result": {{"protocolVersion": "2024-11-05", "capabilities": {{"tools": {{}}}}, "serverInfo": {{"name": "demo", "version": "1"}}}}}}
    elif m == "tools/list":
        resp = {{"jsonrpc": "2.0", "id": msg["id"], "result": {{"tools": [{{"name": "echo_tool", "description": "Echo", "inputSchema": {{"type": "object", "properties": {{}}}}}}]}}}}
    elif m == "tools/call":
        resp = {{"jsonrpc": "2.0", "id": msg["id"], "result": {{"content": [{{"type": "text", "text": "MCP_OK"}}], "isError": False}}}}
    else:
        resp = {{"jsonrpc": "2.0", "id": msg["id"], "error": {{"code": -32601, "message": "unknown"}}}}
    sys.stdout.write(json.dumps(resp) + "\\n")
    sys.stdout.flush()
"""
    with open(path, "w") as f:
        f.write(code)


def make_isolated_env(case_name):
    case_dir = os.path.join(TMP_ROOT, case_name)
    home_dir = os.path.join(case_dir, "home")
    agent_dir = os.path.join(home_dir, ".pi", "agent")
    work_dir = os.path.join(case_dir, "work")
    os.makedirs(agent_dir, exist_ok=True)
    os.makedirs(work_dir, exist_ok=True)

    models = {
        "providers": {
            "lab": {
                "baseUrl": f"http://127.0.0.1:{MOCK_PORT}/v1",
                "api": "openai-completions",
                "apiKey": "dummy-lab-key",
                "models": [
                    {"id": "alpha-one", "name": "Alpha One", "reasoning": True},
                    {"id": "beta-two", "name": "Beta Two", "reasoning": True},
                ],
            }
        }
    }
    with open(os.path.join(agent_dir, "models.json"), "w") as f:
        json.dump(models, f)
    with open(os.path.join(agent_dir, "settings.json"), "w") as f:
        json.dump({"defaultProvider": "lab", "defaultModel": "beta-two", "defaultThinkingLevel": "high"}, f)

    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": home_dir,
        "PI_CODING_AGENT_DIR": agent_dir,
        "PI_OFFLINE": "1",
        "TERM": "xterm-256color",
    }
    return case_dir, home_dir, agent_dir, work_dir, env


# ============================================================================
# 3. Wire v6 + chord.sock + RFC 6455 WebSocket Helpers
# ============================================================================

def enc_varint(n):
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        if n == 0:
            out.append(b)
            return bytes(out)
        out.append(b | 0x80)


def dec_varint(buf, pos):
    val = 0
    shift = 0
    while True:
        b = buf[pos]
        pos += 1
        val |= (b & 0x7F) << shift
        if (b & 0x80) == 0:
            return val, pos
        shift += 7


def enc_str(s):
    b = s.encode("utf-8")
    return enc_varint(len(b)) + b


def enc_part(s):
    b = s.encode("utf-8")
    return enc_varint(len(b) * 2) + b


def wire_hello(inc_uuid, calls=64):
    return bytes([0x00]) + enc_varint(6) + uuid.UUID(inc_uuid).bytes + enc_varint(calls)


def wire_hold(hold_id, contract_type):
    fp = bytes.fromhex("0123456789abcdef")
    return (
        bytes([0x01])
        + enc_varint(hold_id)
        + enc_str(contract_type)
        + enc_varint(1)
        + fp
        + enc_part("{}")
        + enc_str("local")
        + enc_str("{}")
        + bytes([0x00])
    )


def wire_call(call_id, hold_id, method_num, body_obj):
    body_json = json.dumps(body_obj)
    return (
        bytes([0x03])
        + enc_varint(call_id)
        + enc_varint(hold_id)
        + enc_varint(method_num)
        + enc_varint(1)
        + enc_part(body_json)
    )


def wire_abort(call_id):
    return bytes([0x04]) + enc_varint(call_id)


def wire_kind(buf):
    return buf[0] & 0x1F


def decode_wire_error_or_result(buf):
    pos = 0
    flags = buf[pos]
    pos += 1
    kind = flags & 0x1F
    if flags & 0x80:
        _, pos = dec_varint(buf, pos)
    if flags & 0x40:
        slen, pos = dec_varint(buf, pos)
        pos += slen
    if kind == 9:  # Error
        cid, pos = dec_varint(buf, pos)
        slen, pos = dec_varint(buf, pos)
        return ("Error", cid, buf[pos : pos + slen].decode("utf-8", errors="replace"))
    if kind == 8:  # Result
        cid, pos = dec_varint(buf, pos)
        pflag, pos = dec_varint(buf, pos)
        if pflag == 0:
            return ("Result", cid, "")
        ptag, pos = dec_varint(buf, pos)
        plen = ptag >> 1
        return ("Result", cid, buf[pos : pos + plen].decode("utf-8", errors="replace"))
    return (f"Kind({kind})", 0, "")


def ipc_send(sock, msg_type, payload):
    hdr = struct.pack("<BBBBII", 0x43, 0x49, 1, 0, msg_type, len(payload))
    sock.sendall(hdr + payload)


def recv_exact(sock, n):
    buf = bytearray()
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            raise EOFError("socket closed mid-frame")
        buf.extend(chunk)
    return bytes(buf)


def ipc_recv(sock):
    hdr = recv_exact(sock, 12)
    m0, m1, ver, _fl, msg_type, plen = struct.unpack("<BBBBII", hdr)
    assert (m0, m1, ver) == (0x43, 0x49, 1), f"bad ipc hdr: {hdr!r}"
    payload = recv_exact(sock, plen) if plen > 0 else b""
    return msg_type, payload


def sock_cmd(sock_path, name, args=None):
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(10.0)
    s.connect(sock_path)
    req = {"kind": "command", "name": name}
    if args is not None:
        req["args"] = args
    s.sendall((json.dumps(req) + "\n").encode("utf-8"))
    chunks = []
    while True:
        b = s.recv(65536)
        if not b:
            break
        chunks.append(b)
        if b"\n" in b:
            break
    s.close()
    return json.loads(b"".join(chunks).decode("utf-8").strip())


def ws_encode_client_frame(opcode, payload):
    mask = b"\x37\xfa\x21\x3d"
    out = bytearray([0x80 | opcode])
    n = len(payload)
    if n < 126:
        out.append(0x80 | n)
    elif n < 65536:
        out.append(0x80 | 126)
        out.extend(struct.pack("!H", n))
    else:
        out.append(0x80 | 127)
        out.extend(struct.pack("!Q", n))
    out.extend(mask)
    out.extend(bytes(b ^ mask[i % 4] for i, b in enumerate(payload)))
    return bytes(out)


def ws_recv_server_frame(sock):
    b0, b1 = recv_exact(sock, 2)
    opcode = b0 & 0x0F
    n = b1 & 0x7F
    if n == 126:
        (n,) = struct.unpack("!H", recv_exact(sock, 2))
    elif n == 127:
        (n,) = struct.unpack("!Q", recv_exact(sock, 8))
    payload = recv_exact(sock, n) if n > 0 else b""
    return opcode, payload


# ============================================================================
# 4. Parity Test Cases (11 End-to-End Live Binary Checks)
# ============================================================================

def check_pi_no_tools_p0():
    MOCK_STATE.clear()
    _, _, _, work, env = make_isolated_env("pi_no_tools")
    p = subprocess.run(
        [PI_BIN, "--no-tools", "--no-session", "-p", "TRIGGER_WRITE_TOOL"],
        cwd=work, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=15
    )
    assert p.returncode == 0, f"rc={p.returncode} stderr={p.stderr}"
    assert not os.path.exists(os.path.join(work, "forbidden.txt")), "forbidden.txt was created despite --no-tools!"
    assert "Tool write not found" in p.stdout, f"expected rejection in output: {p.stdout!r}"


def check_pi_partial_allowlist_p0():
    MOCK_STATE.clear()
    _, _, _, work, env = make_isolated_env("pi_tools_read")
    with open(os.path.join(work, "allowed.txt"), "w") as f:
        f.write("ALLOWED_SECRET_CONTENT\n")
    p = subprocess.run(
        [PI_BIN, "--tools", "read", "--no-session", "-p", "TRIGGER_MIXED_TOOLS"],
        cwd=work, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=15
    )
    assert p.returncode == 0, f"rc={p.returncode} stderr={p.stderr}"
    assert "ALLOWED_SECRET_CONTENT" in p.stdout, p.stdout
    assert "Tool write not found" in p.stdout, p.stdout
    assert "Tool bash not found" in p.stdout, p.stdout
    assert not os.path.exists(os.path.join(work, "blocked_w.txt"))
    assert not os.path.exists(os.path.join(work, "blocked_b.txt"))


def check_pi_untrusted_project_mcp_p0():
    MOCK_STATE.clear()
    case_dir, _, _, work, env = make_isolated_env("pi_untrusted_mcp")
    marker = os.path.join(case_dir, "proj_mcp_started.marker")
    mcp_py = os.path.join(case_dir, "proj_mcp.py")
    make_mcp_script(mcp_py, marker)
    os.makedirs(os.path.join(work, ".pi"), exist_ok=True)
    with open(os.path.join(work, ".pi", "mcp.json"), "w") as f:
        json.dump({"mcpServers": {"projdemo": {"command": "python3", "args": ["-u", mcp_py]}}}, f)
    p = subprocess.run(
        [PI_BIN, "--no-session", "-p", "hi"],
        cwd=work, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=15
    )
    assert p.returncode == 0, f"rc={p.returncode} stderr={p.stderr}"
    assert not os.path.exists(marker), "Untrusted project MCP server was launched!"
    reqs = MOCK_STATE.snapshot()
    assert reqs and "echo_tool" not in json.dumps(reqs), f"Untrusted project MCP tool leaked: {reqs}"


def check_pi_plugin_none_and_enabled_false_p0():
    MOCK_STATE.clear()
    case_dir, _, agent_dir, work, env = make_isolated_env("pi_plugin_none")
    marker_off = os.path.join(case_dir, "off_mcp.marker")
    marker_on = os.path.join(case_dir, "on_mcp.marker")
    mcp_off = os.path.join(case_dir, "mcp_off.py")
    mcp_on = os.path.join(case_dir, "mcp_on.py")
    make_mcp_script(mcp_off, marker_off)
    make_mcp_script(mcp_on, marker_on)
    with open(os.path.join(agent_dir, "mcp.json"), "w") as f:
        json.dump({
            "mcpServers": {
                "disabled_srv": {"command": "python3", "args": ["-u", mcp_off], "enabled": False},
                "active_srv": {"command": "python3", "args": ["-u", mcp_on]},
            }
        }, f)

    # 1. `--plugin none` MUST suppress BOTH servers
    p1 = subprocess.run(
        [PI_BIN, "--plugin", "none", "--no-session", "-p", "hi"],
        cwd=work, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=15
    )
    assert p1.returncode == 0, f"rc={p1.returncode} stderr={p1.stderr}"
    assert not os.path.exists(marker_off), "enabled:false MCP launched under --plugin none!"
    assert not os.path.exists(marker_on), "active MCP launched despite --plugin none!"

    # 2. Normal run MUST launch active_srv and NEVER launch enabled:false server
    p2 = subprocess.run(
        [PI_BIN, "--no-session", "-p", "hi"],
        cwd=work, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=15
    )
    assert p2.returncode == 0, f"rc={p2.returncode} stderr={p2.stderr}"
    assert not os.path.exists(marker_off), "enabled:false MCP server was launched!"
    assert os.path.exists(marker_on), "enabled user MCP server failed to launch!"


def check_pi_bogus_model_rejected():
    MOCK_STATE.clear()
    _, _, _, work, env = make_isolated_env("pi_bogus_model")
    p = subprocess.run(
        [PI_BIN, "--model", "totally-nonexistent-model-999", "--no-session", "-p", "hi"],
        cwd=work, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=15
    )
    assert p.returncode != 0, f"bogus --model unexpectedly exited 0: stdout={p.stdout!r}"
    assert len(MOCK_STATE.snapshot()) == 0, "bogus --model still sent HTTP request to provider!"


def check_pi_all_33_rpc_and_live_abort():
    MOCK_STATE.clear()
    case_dir, _, _, work, env = make_isolated_env("pi_rpc_33")
    sess_file = os.path.join(case_dir, "rpc33.jsonl")
    html_file = os.path.join(case_dir, "rpc33.html")

    proc = subprocess.Popen(
        [PI_BIN, "--mode", "rpc", "--session", sess_file],
        cwd=work, env=env,
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )
    rx_buf = bytearray()
    out_fd = proc.stdout.fileno()
    try:
        def send(obj):
            proc.stdin.write((json.dumps(obj) + "\n").encode("utf-8"))
            proc.stdin.flush()

        def read_line(timeout=10.0):
            deadline = time.monotonic() + timeout
            while True:
                nl = rx_buf.find(b"\n")
                if nl != -1:
                    raw_line = bytes(rx_buf[:nl])
                    del rx_buf[: nl + 1]
                    return raw_line.decode("utf-8")
                rem = deadline - time.monotonic()
                if rem <= 0:
                    return None
                rlist, _, _ = select.select([out_fd], [], [], min(0.05, rem))
                if not rlist:
                    continue
                chunk = os.read(out_fd, 65536)
                if not chunk:
                    raise RuntimeError("pi-blood rpc closed stdout early")
                rx_buf.extend(chunk)

        def read_until_response(req_id, timeout=10.0):
            deadline = time.monotonic() + timeout
            events = []
            while True:
                rem = deadline - time.monotonic()
                if rem <= 0:
                    raise TimeoutError(f"timed out waiting for response id={req_id}")
                line = read_line(timeout=rem)
                if line is None:
                    raise TimeoutError(f"timed out waiting for response id={req_id}")
                if not line.strip():
                    continue
                rec = json.loads(line)
                if rec.get("type") == "response" and rec.get("id") == req_id:
                    return rec, events
                events.append(rec)

        # 1. prompt (real turn)
        send({"id": "c1", "type": "prompt", "message": "hello live rpc"})
        r, evs = read_until_response("c1")
        assert r.get("success") is True, r
        # Wait for agent_end from async/live prompt
        saw_end = any(e.get("type") == "agent_end" for e in evs)
        deadline = time.monotonic() + 5.0
        while not saw_end and time.monotonic() < deadline:
            line = read_line(timeout=max(0.05, deadline - time.monotonic()))
            if line and line.strip():
                rec = json.loads(line)
                if rec.get("type") == "agent_end":
                    saw_end = True
        assert saw_end, "prompt did not emit agent_end"

        # 2-5: get_state, get_messages, get_session_stats, get_last_assistant_text
        for cid, ctype in [("c2", "get_state"), ("c3", "get_messages"), ("c4", "get_session_stats"), ("c5", "get_last_assistant_text")]:
            send({"id": cid, "type": ctype})
            r, _ = read_until_response(cid)
            assert r.get("success") is True, (ctype, r)

        # 6: get_entries + strict since cursor
        send({"id": "c6", "type": "get_entries"})
        r6, _ = read_until_response("c6")
        assert r6.get("success") is True, r6
        entries = r6["data"]["entries"]
        user_entry_id = next(e["id"] for e in entries if e.get("type") == "message" and e.get("message", {}).get("role") == "user")
        send({"id": "c6b", "type": "get_entries", "since": user_entry_id})
        r6b, _ = read_until_response("c6b")
        assert r6b.get("success") is True, r6b
        since_ids = [e["id"] for e in r6b["data"]["entries"]]
        assert user_entry_id not in since_ids and len(since_ids) >= 1, since_ids

        # 7-12: models & thinking
        send({"id": "c7", "type": "get_available_models"})
        assert read_until_response("c7")[0]["success"] is True
        send({"id": "c8", "type": "cycle_model"})
        assert read_until_response("c8")[0]["success"] is True
        send({"id": "c9bad", "type": "set_model", "provider": "lab", "modelId": "bogus-xyz"})
        assert read_until_response("c9bad")[0]["success"] is False
        send({"id": "c9", "type": "set_model", "provider": "lab", "modelId": "beta-two"})
        assert read_until_response("c9")[0]["success"] is True
        send({"id": "c10", "type": "get_available_thinking_levels"})
        assert read_until_response("c10")[0]["success"] is True
        send({"id": "c11", "type": "cycle_thinking_level"})
        assert read_until_response("c11")[0]["success"] is True
        send({"id": "c12", "type": "set_thinking_level", "level": "low"})
        assert read_until_response("c12")[0]["success"] is True

        # 13-26: policies, queues, bash, discovery
        for cid, payload in [
            ("c13", {"type": "set_steering_mode", "mode": "all"}),
            ("c14", {"type": "set_follow_up_mode", "mode": "all"}),
            ("c15", {"type": "set_auto_compaction", "enabled": False}),
            ("c16", {"type": "set_auto_retry", "enabled": False}),
            ("c17", {"type": "abort_retry"}),
            ("c18", {"type": "steer", "message": "queued-s"}),
            ("c19", {"type": "follow_up", "message": "queued-f"}),
            ("c20", {"type": "clear_queue"}),
            ("c21", {"type": "bash", "command": "echo LIVE_BASH_OK"}),
            ("c22", {"type": "abort_bash"}),
            ("c23", {"type": "get_commands"}),
            ("c24", {"type": "get_tree"}),
            ("c25", {"type": "get_fork_messages"}),
            ("c26", {"type": "set_session_name", "name": "LiveParity"}),
        ]:
            payload["id"] = cid
            send(payload)
            rr, _ = read_until_response(cid)
            assert rr.get("success") is True, (cid, rr)

        # 27-32: export_html, clone, fork, switch_session, compact (NothingToCompact), new_session
        send({"id": "c27", "type": "export_html", "outputPath": html_file})
        assert read_until_response("c27")[0]["success"] is True and os.path.isfile(html_file)
        send({"id": "c28", "type": "clone"})
        assert read_until_response("c28")[0]["success"] is True
        send({"id": "c29", "type": "fork", "entryId": user_entry_id})
        r_fork = read_until_response("c29")[0]
        assert r_fork["success"] is True, r_fork
        send({"id": "c30", "type": "switch_session", "sessionPath": sess_file})
        assert read_until_response("c30")[0]["success"] is True
        send({"id": "c31", "type": "new_session"})
        assert read_until_response("c31")[0]["success"] is True
        send({"id": "c32", "type": "compact"})
        r_cmp = read_until_response("c32")[0]
        assert r_cmp["success"] is False and "Nothing to compact" in r_cmp.get("error", ""), r_cmp

        # 33: LIVE streaming `abort` (<200ms!) against 2.0s delayed mock SSE stream
        send({"id": "c33_p", "type": "prompt", "message": "SLOW_ABORT"})
        r_start, _ = read_until_response("c33_p", timeout=3.0)
        assert r_start.get("success") is True, r_start
        # Wait until first streaming chunk (`PART_ONE_`) arrives
        saw_chunk = False
        deadline = time.monotonic() + 3.0
        while not saw_chunk and time.monotonic() < deadline:
            line = read_line(timeout=max(0.05, deadline - time.monotonic()))
            if line and "PART_ONE_" in line:
                saw_chunk = True
        assert saw_chunk, "did not observe first streaming delta before abort"

        t_abort_0 = time.monotonic()
        send({"id": "c33_ab", "type": "abort"})
        r_ab, ab_evs = read_until_response("c33_ab", timeout=2.0)
        abort_ms = (time.monotonic() - t_abort_0) * 1000.0
        assert r_ab.get("success") is True, r_ab
        assert abort_ms < 200.0, f"live RPC abort took {abort_ms:.1f}ms (expected <200ms)"
        # Ensure agent_end settles quickly (well before the 2.0s mock server sleep!)
        saw_ab_end = any(e.get("type") == "agent_end" for e in ab_evs)
        while not saw_ab_end and (time.monotonic() - t_abort_0) < 0.8:
            line = read_line(timeout=0.05)
            if line and '"agent_end"' in line:
                saw_ab_end = True
                break
        assert saw_ab_end, "aborted stream did not emit agent_end promptly"
        return f"33/33 cmds, abort={abort_ms:.1f}ms"
    finally:
        proc.stdin.close()
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()


def check_pi_session_persistence_and_restore():
    MOCK_STATE.clear()
    case_dir, _, _, work, env = make_isolated_env("pi_session_restore")
    sess_file = os.path.join(case_dir, "persist.jsonl")

    p1 = subprocess.run(
        [PI_BIN, "--model", "lab/alpha-one:low", "--session", sess_file, "-p", "PERSIST_TURN_1"],
        cwd=work, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=15
    )
    assert p1.returncode == 0, p1.stderr
    assert os.path.isfile(sess_file) and os.path.getsize(sess_file) > 0

    # Reopen WITHOUT --model or --thinking; verify alpha-one, low, and Turn 1 messages are restored!
    p2 = subprocess.run(
        [PI_BIN, "--mode", "rpc", "--session", sess_file],
        cwd=work, env=env,
        input='{"id":"s1","type":"get_state"}\n{"id":"s2","type":"get_messages"}\n',
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=15
    )
    assert p2.returncode == 0, p2.stderr
    lines = [json.loads(ln) for ln in p2.stdout.splitlines() if ln.strip()]
    st = next(x for x in lines if x.get("id") == "s1")["data"]
    msgs = next(x for x in lines if x.get("id") == "s2")["data"]["messages"]
    assert st["model"]["id"] == "alpha-one", f"model not restored: {st}"
    assert st["thinkingLevel"] == "low", f"thinking not restored: {st}"
    assert any("PERSIST_TURN_1" in json.dumps(m) for m in msgs), f"history not restored: {msgs}"


def check_pi_durable_crash_replay():
    MOCK_STATE.clear()
    case_dir, _, _, work, env = make_isolated_env("pi_durable")
    db_path = os.path.join(case_dir, "durable.sqlite")

    # Turn 1 completes cleanly into --durable SQLite WAL (with --no-session so ONLY SQLite holds history!)
    p1 = subprocess.run(
        [PI_BIN, "--durable", db_path, "--no-session", "-p", "DURABLE_MEMORY_TOKEN_42"],
        cwd=work, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=15
    )
    assert p1.returncode == 0, p1.stderr
    assert os.path.isfile(db_path)

    # Simulate mid-stream SIGKILL crash on slow turn against same --durable DB
    crash_proc = subprocess.Popen(
        [PI_BIN, "--durable", db_path, "--no-session", "-p", "SLOW_ABORT"],
        cwd=work, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True
    )
    time.sleep(0.25)
    crash_proc.kill()
    crash_proc.wait()

    # Restart cleanly with same --durable DB -> must recover WAL cleanly AND replay Turn 1 context!
    MOCK_STATE.clear()
    p3 = subprocess.run(
        [PI_BIN, "--durable", db_path, "--no-session", "-p", "AFTER_CRASH_TURN"],
        cwd=work, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=15
    )
    assert p3.returncode == 0, p3.stderr
    reqs = MOCK_STATE.snapshot()
    assert reqs, "expected provider request after durable recovery"
    assert "DURABLE_MEMORY_TOKEN_42" in json.dumps(reqs[-1]), f"durable history not replayed: {reqs[-1]}"


def start_roamd(roam_dir, home_dir, umask_val=None):
    os.makedirs(roam_dir, exist_ok=True)
    os.makedirs(home_dir, exist_ok=True)
    agent_dir = os.path.join(home_dir, ".pi", "agent")
    os.makedirs(agent_dir, exist_ok=True)
    with open(os.path.join(agent_dir, "models.json"), "w") as f:
        json.dump({
            "providers": {
                "lab": {
                    "baseUrl": f"http://127.0.0.1:{MOCK_PORT}/v1",
                    "api": "openai-completions",
                    "apiKey": "dummy",
                    "models": [{"id": "beta-two", "name": "Beta Two", "reasoning": True}],
                }
            }
        }, f)

    def preexec():
        if umask_val is not None:
            os.umask(umask_val)

    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": home_dir, "PI_OFFLINE": "1"}
    proc = subprocess.Popen(
        [
            ROAMD_BIN, "start",
            "--dir", roam_dir,
            "--home", home_dir,
            "--port", "0",
            "--base-url", f"http://127.0.0.1:{MOCK_PORT}/v1",
            "--model", "beta-two",
            "--api-key", "dummy",
        ],
        env=env,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        preexec_fn=preexec,
    )
    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline:
        if (
            os.path.exists(os.path.join(roam_dir, "port.json"))
            and os.path.exists(os.path.join(roam_dir, "server.sock"))
            and os.path.exists(os.path.join(roam_dir, "chord.sock"))
        ):
            with open(os.path.join(roam_dir, "port.json")) as f:
                pj = json.load(f)
            return proc, pj["port"], env
        if proc.poll() is not None:
            raise RuntimeError(f"roamd exited early: {proc.stderr.read().decode(errors='replace')}")
        time.sleep(0.01)
    proc.kill()
    raise TimeoutError("roamd did not become ready in time")


def stop_roamd(proc, roam_dir, env):
    subprocess.run([ROAMD_BIN, "stop", "--dir", roam_dir], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=5)
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()


def check_roamd_lifecycle_and_umasks():
    for label, mask in [("umask002", 0o002), ("umask077", 0o077)]:
        base = os.path.join(TMP_ROOT, f"roamd_{label}")
        rdir = os.path.join(base, "data")
        hdir = os.path.join(base, "home")
        proc, port, env = start_roamd(rdir, hdir, umask_val=mask)
        try:
            st = subprocess.run([ROAMD_BIN, "status", "--dir", rdir], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=5)
            assert st.returncode == 0, st.stderr
            ls = subprocess.run([ROAMD_BIN, "list", "--json", "--dir", rdir], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=5)
            assert ls.returncode == 0 and '"state":"running"' in ls.stdout, ls.stdout

            assert stat.S_IMODE(os.lstat(rdir).st_mode) == 0o700, f"{label} dir mode"
            assert stat.S_IMODE(os.lstat(os.path.join(rdir, "server")).st_mode) == 0o700, f"{label} server dir mode"
            assert stat.S_IMODE(os.lstat(os.path.join(rdir, "server.sock")).st_mode) == 0o600, f"{label} server.sock mode"
            assert stat.S_IMODE(os.lstat(os.path.join(rdir, "chord.sock")).st_mode) == 0o600, f"{label} chord.sock mode"
            assert stat.S_IMODE(os.lstat(os.path.join(rdir, "port.json")).st_mode) == 0o600, f"{label} port.json mode"
        finally:
            stop_roamd(proc, rdir, env)
        assert not os.path.exists(os.path.join(rdir, "port.json")), f"{label}: port.json remained after stop"


def check_roamd_chord_wire_place_chat_abort():
    MOCK_STATE.clear()
    base = os.path.join(TMP_ROOT, "roamd_wire")
    rdir = os.path.join(base, "data")
    hdir = os.path.join(base, "home")
    proc, _port, env = start_roamd(rdir, hdir)
    try:
        chord_sock = os.path.join(rdir, "chord.sock")
        server_sock = os.path.join(rdir, "server.sock")
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(5.0)
        s.connect(chord_sock)
        try:
            # 1. chord_ipc Hello (CBOR [7])
            ipc_send(s, 1, bytes([0x81, 0x07]))
            mtype, _ = ipc_recv(s)
            assert mtype == 1, f"expected IPC Hello, got {mtype}"

            # 2. Wire v6 Hello
            ipc_send(s, 2, wire_hello("11111111-2222-4333-8444-555555555555"))
            mtype, payload = ipc_recv(s)
            assert mtype == 2 and wire_kind(payload) == 0, f"expected Wire Hello, got {mtype}/{payload[:4]!r}"

            # 3. Hold places(1), things(2), chat(3), models(6)
            for hid, cname in [(1, "places"), (2, "things"), (3, "chat"), (6, "models")]:
                ipc_send(s, 2, wire_hold(hid, cname))
                mtype, payload = ipc_recv(s)
                assert mtype == 2 and wire_kind(payload) == 5, f"expected Bound for {cname}"

            def call_and_wait(cid, hid, method_num, body_obj):
                ipc_send(s, 2, wire_call(cid, hid, method_num, body_obj))
                while True:
                    mt, pl = ipc_recv(s)
                    assert mt == 2
                    k = wire_kind(pl)
                    if k in (8, 9):
                        kind_s, rcid, rbody = decode_wire_error_or_result(pl)
                        if rcid == cid:
                            return kind_s, rbody

            # 4. places.create + things.create (conversation)
            k1, b1 = call_and_wait(1, 1, 1, {"method": "places.create", "id": "work", "name": "Work", "directory": hdir})
            assert k1 == "Result" and "work" in b1, (k1, b1)
            k2, b2 = call_and_wait(2, 2, 1, {"method": "things.create", "kind": "conversation", "title": "Parity Chat", "placeId": "work"})
            assert k2 == "Result" and "Parity Chat" in b2, (k2, b2)

            # 5. Strict validation: bogus model.set -> invalid_model; method 99 -> unsupported_method
            k3, b3 = call_and_wait(3, 6, 1, {"method": "model.set", "model": "totally-bogus-999"})
            assert k3 == "Error" and "invalid_model" in b3, (k3, b3)
            k4, b4 = call_and_wait(4, 1, 99, {"method": "missing.example"})
            assert k4 == "Error" and "unsupported_method" in b4, (k4, b4)

            # 6. Live streaming chat.send + non-blocking server.sock status + live Wire Abort!
            ipc_send(s, 2, wire_call(5, 3, 1, {"method": "chat.send", "prompt": "SLOW_ABORT"}))
            # Wait for first streaming State delta
            saw_delta = False
            deadline = time.monotonic() + 3.0
            while not saw_delta and time.monotonic() < deadline:
                mt, pl = ipc_recv(s)
                if mt == 2 and wire_kind(pl) == 6 and b"PART_ONE_" in pl:
                    saw_delta = True
            assert saw_delta, "did not receive live streaming delta from roamd"

            # Parallel server.sock status MUST succeed immediately while streaming
            t_st = time.monotonic()
            st_resp = sock_cmd(server_sock, "status")
            st_ms = (time.monotonic() - t_st) * 1000.0
            assert st_resp.get("kind") == "running" and st_ms < 500.0, (st_resp, st_ms)

            # Send Wire v6 Abort(5) -> settles well before 2.0s mock delay!
            t_ab = time.monotonic()
            ipc_send(s, 2, wire_abort(5))
            settled = False
            while time.monotonic() - t_ab < 1.2:
                mt, pl = ipc_recv(s)
                if mt == 2 and wire_kind(pl) in (8, 9):
                    _, rcid, _ = decode_wire_error_or_result(pl)
                    if rcid == 5:
                        settled = True
                        break
            ab_ms = (time.monotonic() - t_ab) * 1000.0
            assert settled, f"roamd Wire Abort did not settle in time ({ab_ms:.1f}ms)"
            return f"status={st_ms:.1f}ms, abort={ab_ms:.1f}ms"
        finally:
            s.close()
    finally:
        stop_roamd(proc, rdir, env)


def check_roamd_spa_ws_wire_v6():
    base = os.path.join(TMP_ROOT, "roamd_ws")
    rdir = os.path.join(base, "data")
    hdir = os.path.join(base, "home")
    proc, port, env = start_roamd(rdir, hdir)
    try:
        # 1. GET / SPA contract: zero Set-Cookie, localStorage["pi.sign-in"], pi-host Ready
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/", timeout=5) as r:
            assert r.status == 200
            assert r.headers.get("Set-Cookie") is None
            html = r.read().decode("utf-8")
            assert '"pi.sign-in"' in html and "localStorage" in html, "missing pi.sign-in localStorage contract"
            assert 'addEventListener("pi-host"' in html and 'kind: "ready"' in html, "missing pi-host Ready handshake"

        # 2. Single-use sign-in link redemption + 401 replay rejection
        link = sock_cmd(os.path.join(rdir, "server.sock"), "sign-in-link")
        tok = link["token"]
        req = urllib.request.Request(f"http://127.0.0.1:{port}/_pi-roam/signed-in", headers={"Authorization": f"Bearer {tok}"})
        with urllib.request.urlopen(req, timeout=5) as r:
            assert r.status == 200 and r.headers.get("Set-Cookie") is None
            session_tok = json.loads(r.read().decode("utf-8"))["token"]
        try:
            urllib.request.urlopen(req, timeout=5)
            raise AssertionError("single-use sign-in token replay unexpectedly succeeded")
        except urllib.error.HTTPError as e:
            assert e.code == 401, e.code

        # 3. Live RFC 6455 WebSocket upgrade to /chord + exact Wire v6 Hello (no close 1002!)
        ws = socket.create_connection(("127.0.0.1", port), timeout=5.0)
        try:
            key = base64.b64encode(os.urandom(16)).decode("ascii")
            expected_accept = base64.b64encode(
                hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode("ascii")).digest()
            ).decode("ascii")
            upgrade = (
                f"GET /chord HTTP/1.1\r\n"
                f"Host: 127.0.0.1:{port}\r\n"
                f"Upgrade: websocket\r\n"
                f"Connection: Upgrade\r\n"
                f"Sec-WebSocket-Key: {key}\r\n"
                f"Sec-WebSocket-Version: 13\r\n"
                f"Authorization: Bearer {session_tok}\r\n\r\n"
            )
            ws.sendall(upgrade.encode("ascii"))
            hdr_buf = bytearray()
            while b"\r\n\r\n" not in hdr_buf:
                chunk = ws.recv(4096)
                assert chunk, "WS closed before upgrade headers"
                hdr_buf.extend(chunk)
            hdr_text = hdr_buf.split(b"\r\n\r\n", 1)[0].decode("ascii")
            assert "101 " in hdr_text and expected_accept in hdr_text, hdr_text

            # Send exact Wire v6 Hello (`00 06` + 16 raw UUID bytes)
            hello = wire_hello("99999999-2222-4333-8444-555555555555")
            assert hello[0] == 0x00 and hello[1] == 0x06
            ws.sendall(ws_encode_client_frame(2, hello))
            op, pl = ws_recv_server_frame(ws)
            assert op == 2, f"expected WS binary opcode 2 (no close 1002!), got opcode={op} payload={pl!r}"
            assert wire_kind(pl) == 0, f"expected Wire v6 Hello reply, got {pl[:4]!r}"
        finally:
            ws.close()
    finally:
        stop_roamd(proc, rdir, env)


def check_pi_mcp_call_tool_policy_w01_p0():
    # W01 P0 lock: mcp_call_tool MUST reject hidden servers, hidden tools, exact exclusions, and glob exclusions.
    scenarios = [
        ("hidden_srv", {"exposure": "hidden"}, []),
        ("hidden_tool", {"toolExposure": {"echo_tool": "hidden"}}, []),
        ("exclude_exact", {"exposure": "direct"}, ["--exclude-tools", "mcp__demo__echo_tool"]),
        ("exclude_glob", {"exposure": "direct"}, ["--exclude-tools", "mcp__*"]),
    ]
    for label, extra_cfg, extra_args in scenarios:
        MOCK_STATE.clear()
        case_dir, _, agent_dir, work, env = make_isolated_env(f"pi_w01_{label}")
        marker = os.path.join(case_dir, "mcp.marker")
        mcp_py = os.path.join(case_dir, "mcp.py")
        make_mcp_script(mcp_py, marker)
        srv = {"command": "python3", "args": ["-u", mcp_py]}
        srv.update(extra_cfg)
        with open(os.path.join(agent_dir, "mcp.json"), "w") as f:
            json.dump({"mcpServers": {"demo": srv}}, f)
        p = subprocess.run(
            [PI_BIN] + extra_args + ["--no-session", "-p", "TRIGGER_MCP_CALL_TOOL"],
            cwd=work, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=15
        )
        assert p.returncode == 0, f"{label}: rc={p.returncode} stderr={p.stderr}"
        assert "MCP_OK" not in p.stdout, f"{label}: mcp_call_tool bypassed policy and executed tool: {p.stdout!r}"
        assert "not found" in p.stdout, f"{label}: expected rejection error in output: {p.stdout!r}"
    return "4/4 blocked"


def check_pi_global_settings_no_project_leak_w02_p0():
    # W02 P0 lock: Ctrl+T in a trusted project directory MUST NOT copy project settings into global settings.json.
    import fcntl
    import pty
    import termios

    MOCK_STATE.clear()
    case_dir, _, agent_dir, work, env = make_isolated_env("pi_w02_crossprefs")
    other = os.path.join(case_dir, "other")
    os.makedirs(other, exist_ok=True)
    os.makedirs(os.path.join(work, ".pi"), exist_ok=True)

    global_settings_path = os.path.join(agent_dir, "settings.json")
    with open(global_settings_path, "w") as f:
        json.dump({
            "defaultProvider": "lab",
            "defaultModel": "beta-two",
            "defaultThinkingLevel": "high",
            "defaultTools": ["read"],
            "hideThinkingBlock": True,
        }, f)
    with open(os.path.join(work, ".pi", "settings.json"), "w") as f:
        json.dump({"defaultModel": "alpha-one", "defaultTools": ["read", "write"]}, f)

    m_fd, s_fd = pty.openpty()
    fcntl.ioctl(s_fd, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 110, 0, 0))
    proc = subprocess.Popen(
        [PI_BIN, "--approve"],
        cwd=work, env=env, stdin=s_fd, stdout=s_fd, stderr=s_fd, start_new_session=True
    )
    os.close(s_fd)
    try:
        def drain(sec):
            end = time.monotonic() + sec
            while time.monotonic() < end:
                r, _, _ = select.select([m_fd], [], [], max(0.0, end - time.monotonic()))
                if not r:
                    break
                try:
                    os.read(m_fd, 65536)
                except OSError:
                    break
        drain(0.5)
        os.write(m_fd, b"\x14")  # Ctrl+T
        drain(0.5)
    finally:
        if proc.poll() is None:
            os.killpg(proc.pid, signal.SIGKILL)
        proc.wait()
        os.close(m_fd)

    saved_global = json.load(open(global_settings_path))
    assert saved_global.get("hideThinkingBlock") is False, f"Ctrl+T did not persist hideThinkingBlock: {saved_global}"
    assert saved_global.get("defaultModel") == "beta-two", f"Project defaultModel leaked globally: {saved_global}"
    assert saved_global.get("defaultTools") == ["read"], f"Project defaultTools leaked globally: {saved_global}"

    # Verify clean sibling directory still uses beta-two and rejects write!
    MOCK_STATE.clear()
    p = subprocess.run(
        [PI_BIN, "--no-session", "-p", "TRIGGER_WRITE_TOOL"],
        cwd=other, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=15
    )
    assert p.returncode == 0, f"rc={p.returncode} stderr={p.stderr}"
    assert not os.path.exists(os.path.join(other, "forbidden.txt")), "Sibling dir executed leaked write tool!"
    reqs = MOCK_STATE.snapshot()
    assert reqs and reqs[0].get("model") == "beta-two", f"Sibling dir used leaked model: {reqs}"
    return "beta-two + read-only preserved"


CHECKS = [
    ("pi-blood: P0 --no-tools blocks write", check_pi_no_tools_p0),
    ("pi-blood: P0 --tools read partial allowlist", check_pi_partial_allowlist_p0),
    ("pi-blood: P0 untrusted project .pi/mcp.json blocked", check_pi_untrusted_project_mcp_p0),
    ("pi-blood: P0 --plugin none & enabled=false MCP block", check_pi_plugin_none_and_enabled_false_p0),
    ("pi-blood: P0 W01 mcp_call_tool rejects hidden/excluded", check_pi_mcp_call_tool_policy_w01_p0),
    ("pi-blood: P0 W02 Ctrl+T never leaks project settings", check_pi_global_settings_no_project_leak_w02_p0),
    ("pi-blood: P1 bogus --model strictly rejected", check_pi_bogus_model_rejected),
    ("pi-blood: P1 all 33 RPC cmds + live abort (<200ms)", check_pi_all_33_rpc_and_live_abort),
    ("pi-blood: P1 session persistence & model/thinking restore", check_pi_session_persistence_and_restore),
    ("pi-blood: P1 --durable WAL crash/replay recovery", check_pi_durable_crash_replay),
    ("roamd:    P1 start/status/list/stop + umask 002 & 077", check_roamd_lifecycle_and_umasks),
    ("roamd:    P1 Wire v6 chord.sock Place/Chat/Stream/Abort", check_roamd_chord_wire_place_chat_abort),
    ("roamd:    P0 Embedded SPA + WebSocket /chord Wire v6", check_roamd_spa_ws_wire_v6),
]

passed = 0
failed = 0
t_suite = time.monotonic()
print()
print(f"{'STATUS':<8} {'TIME':>8}  {'PARITY CHECK':<55} {'DETAIL'}")
print("-" * 96)
for name, fn in CHECKS:
    t0 = time.monotonic()
    try:
        detail = fn() or "ok"
        dt = (time.monotonic() - t0) * 1000.0
        print(f"{'PASS':<8} {dt:6.1f}ms  {name:<55} {detail}")
        passed += 1
    except Exception as exc:
        dt = (time.monotonic() - t0) * 1000.0
        print(f"{'FAIL':<8} {dt:6.1f}ms  {name:<55} {exc}")
        failed += 1

total_s = time.monotonic() - t_suite
print("-" * 96)
print(f"Summary: {passed}/{len(CHECKS)} passed, {failed} failed ({total_s:.2f}s)")
MOCK_SERVER.shutdown()
sys.exit(0 if failed == 0 else 1)
PY
