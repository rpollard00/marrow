"""Run against a compiled CLI with python3 pkg/mito/live_print_shutdown_test.py /path/to/mito."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time


EXTENSION = """
import { writeFileSync } from "node:fs";
export default pi => {
    function pause(phase) {
        writeFileSync(phase, "");
        Bun.sleepSync(300);
        writeFileSync(phase + ".done", "");
    }
    writeFileSync("loaded", "");
    pi.registerCommand("quit-test", { handler() {} });
    pi.on("session_shutdown", () => pause("hook"));
    // The shutdown RPC follows session_shutdown and MCP disposal.
    process.stdin.on("data", data => {
        if (data.toString().includes('"method":"shutdown"')) pause("host");
    });
};
"""

MCP = """
import json, pathlib, sys, time
for line in sys.stdin:
    request = json.loads(line)
    if "id" in request:
        result = {"protocolVersion": "2025-06-18", "capabilities": {}}
        print(json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}), flush=True)
pathlib.Path("mcp").touch()
time.sleep(0.3)
pathlib.Path("mcp.done").touch()
"""


def check(binary, first, repeat):
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        (root / "ext.ts").write_text(EXTENSION)
        server = {"command": sys.executable, "args": ["-u", "-c", MCP]}
        (root / "mcp.json").write_text(json.dumps({"mcpServers": {"probe": server}}))
        env = dict(PATH=os.environ["PATH"], HOME=directory, XDG_RUNTIME_DIR=directory,
                   PI_CODING_AGENT_DIR=str(root / "agent"), PI_OFFLINE="1")
        cmd = [binary, "-p", "--no-session", "-ne", "-e", str(root / "ext.ts"),
               "--mcp-config", str(root / "mcp.json"), "/quit-test"]
        # Keep a producer open to verify that a first signal also starts
        # shutdown before the CLI has received its prompt.
        stdin = subprocess.PIPE if first == "loaded" else subprocess.DEVNULL
        with subprocess.Popen(cmd, env=env, cwd=root, stdin=stdin) as child:
            try:
                def wait_for(phase):
                    deadline = time.monotonic() + 10
                    while not (root / phase).exists():
                        assert child.poll() is None, (phase, child.returncode)
                        assert time.monotonic() < deadline, phase
                        time.sleep(0.005)

                wait_for(first)
                child.terminate()
                if repeat:
                    wait_for(repeat)
                    time.sleep(0.05)
                    child.terminate()
                    assert child.wait(timeout=1) == 143
                    assert not (root / (repeat + ".done")).exists(), repeat
                else:
                    assert child.wait(timeout=5) == 143, (first, child.returncode, sorted(f.name for f in root.glob("*.done")))
                    phases = ("hook", "host") if first == "loaded" else ("hook", "mcp", "host")
                    for phase in phases:
                        assert (root / (phase + ".done")).exists(), phase
            finally:
                if child.poll() is None:
                    child.kill()


if __name__ == "__main__":
    binary = Path(sys.argv[1]).resolve()
    check(binary, "loaded", None)
    for phase in ("hook", "mcp", "host"):
        check(binary, phase, None)
        check(binary, "hook", phase)
