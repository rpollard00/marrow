# Ribo Desktop Workspace, Ribod Daemon & Live Widgets

**Ribo** (`ribo`, `pkg/ribo*`) is the native Linux desktop workspace of the Marrow stack built on Wayland + Vulkan 1.4 + lazy WPE WebKit 2.54. It connects to **Ribod** (`ribod`, `pkg/ribod`), a single-process local daemon owning durable Cyto SQLite WAL persistence, Wire v6 IPC, federation, and live widgets.

## Architecture & Sockets

Each `ribod` instance owns a data directory (`--dir <dir>`, default `$XDG_DATA_HOME/pi/pis/default` or `~/.local/share/pi/pis/default`):

| Artifact / Endpoint | Protocol & Security |
|---|---|
| `chord.sock` | `AF_UNIX` `0600` + `SO_PEERCRED` UID verification, Wire v6 binary CBOR framing + `SCM_RIGHTS` file-descriptor passing (used by native `ribo` and live Blood widgets) |
| `server.sock` | `AF_UNIX` `0600` + `SO_PEERCRED` newline-delimited JSON control channel (`status`, `stop`, RPC dispatch) |
| `http://127.0.0.1:<port>/chord` | Loopback HTTP/1.1 + RFC 6455 WebSocket Wire v6 (`Sec-WebSocket-Protocol: pi-roam, pi.token.<token>`, strictly zero HTTP cookies) |
| `port.json` | Atomically written (`0600`) discovery file recording `{port, pid, serverSock, chordSock}` |
| `server/store.sqlite` | Unified SQLite WAL database (`chord_*`, `durable_*`, `roam_things_fts`, `roam_sign_ins`) |
| `/etc/pi` (`--policy <path>`) | Fail-closed admin policy validated before binding sockets or publishing `port.json` |

## Daemon Discovery & CLI

`ribo` locates `ribod` automatically in order:
1. `$MARROW_RIBOD_BIN`
2. Sibling `ribod` next to the `ribo` binary (e.g. `~/.marrow/current/bin/ribod` or inside `Ribo.AppImage`)
3. `ribod` on `PATH`
4. Legacy fallback: `roamd`, then `pi-roam`

```sh
ribod start --dir ~/.local/share/marrow/default --port 0 \
  [--home <DIR>] [--policy <PATH>] [--ready-fd <FD>] [--detach] \
  [--web-dir <DIR>] [--model <ID>] [--base-url <URL>] [--api-key <KEY>] \
  [--radius-url <URL> --radius-server-id <UUID> --radius-secret <SECRET>]

ribod status --dir ~/.local/share/marrow/default
ribod stop   --dir ~/.local/share/marrow/default
ribod list --json [--dir <DIR>]
```

## Built-In Ribod Plugins

Authorized via `RoamAdmission` roles and `/etc/pi` `plugins.deny` policy, and scoped strictly to each Place's root directory (rejecting `..`, null bytes, and escaping symlinks):

- **Files & Git:** `files.list`, `files.read` (1 MiB cap), `files.write`, `git.status`, `git.diff`
- **Execution:** `terminal.exec` (bounded timeout + `killpg`), `codemode.eval` (QuickJS-NG sandbox)
- **Scheduling:** `schedule.add`, `schedule.list` (durable `.WaitingTimer` tasks in Cyto `WakeDaemon`)
- **Widgets:** `widget.build` (Blood `widget` build & self-repair loop)
- **MCP:** `mcp.list_servers`, `mcp.list_tools`, `mcp.call_tool`, `mcp.add_server`, `mcp.remove_server`

## T3-Style Threads & Federation

Ribod supports hierarchical threads across local places, external CLI drivers (`native`, `codex`, `agy`), and linked peer `ribod` environments:

- **Thread methods:** `thread.launch`, `thread.delegate`, `thread.send`, `thread.read`, `thread.list`, `thread.cancel`, `thread.handoff`, `thread.worktree_handoff`
- **Environment federation:** `environment.link`, `environment.links`, `environment.unlink`
- **Chat execution:** `chat.send` / `conversation.prompt` streams incremental `pi.live` deltas to subscribed Chord clients while committing durable turns and tool intents through Cyto's `CommitCoordinator`.

---

## Creating Custom Live Widgets

Ribo mounts active widgets in a dynamic split pane (collapsed to `0 px` when no widget is active). You can build either **Blood native Vulkan `memfd` widgets** (zero WebKit overhead) or **HTML/Web widgets** served via Ribod.

### Option A: Blood Native `memfd` Widgets (`pkg/ribo_widgets`)

Native widgets render Vulkan 1.4 POD primitives (`ClipRect`, `RectInst`, `GlyphInst`, `LineInst`, `ImageInst`) into a double-buffered, `F_SEAL_SHRINK`-sealed Linux `memfd` (`BPWF` v1 protocol) and pass the file descriptor to `ribod` over `chord.sock` via `SCM_RIGHTS` (`WidgetAttach` -> `WidgetReady`).

#### Security & Host Validation

Before compositing any widget frame into Ribo's Vulkan scene, the host validator (`validate_mapped_ro`) strictly enforces:
- Magic (`0x42505746` = `"BPWF"`), version (`1`), buffer alignment, finite coordinates, section non-overlap, and count caps (`MAX_CLIPS=1024`, `MAX_RECTS=4096`, `MAX_GLYPHS=8192`, `MAX_LINES=2048`, `MAX_IMAGES=256`).
- Translation by `+(wx, wy)` and mandatory intersection with the host dock clip `C_host` (a widget cannot paint outside its dock rect).
- Unauthorized flag stripping (`FLAG_OVERLAY`, `IMAGE_EXTERNAL`).
- Worker process sandbox: `PR_SET_NO_NEW_PRIVS` + `RLIMIT_AS` + Landlock v1..v5 + `seccomp-bpf`.

#### Minimal Blood Native Widget Example

```blood
namespace my_widget

pub fn render_status_widget(chord_sock_path: str) -> ()
    needs { marrow.ribo_widgets.WidgetFfi, marrow.ribo_ipc.ChordSockFfi }
{
    let cfg = marrow.ribo_widgets.MemfdConfig {
        width: 320u32,
        height: 240u32,
        scale120: 120u32,
        max_clips: 16u32,
        max_rects: 64u32,
        max_glyphs: 256u32,
        max_lines: 32u32,
        max_images: 8u32,
    }
    let writer = (try marrow.ribo_widgets.WidgetMemfdWriter.create(cfg)).ok() ?? return
    defer marrow.ribo_widgets.WidgetMemfdWriter.close(move writer)

    let panel = marrow.ribo_widgets.RectInst {
        rect: marrow.ribo_widgets.RectF { x: 12.0f32, y: 12.0f32, w: 296.0f32, h: 120.0f32 },
        clip: marrow.ribo_widgets.RectF { x: 0.0f32, y: 0.0f32, w: 320.0f32, h: 240.0f32 },
        kind: 0u32,
        flags: 0u32,
        fill_r: 0x2600u16,
        fill_g: 0x4800u16,
        fill_b: 0x3800u16,
        fill_a: 0xFFFFu16,
    }

    let seq = (try writer.publish(marrow.ribo_widgets.WidgetFrameInput {
        clips: [],
        rects: [panel],
        glyphs: [],
        lines: [],
        images: [],
    })).ok() ?? return

    // Connect to ribod's chord.sock and send WidgetAttach carrying writer.fd() via SCM_RIGHTS;
    // ribod validates the sealed memfd, replies WidgetReady(seq), and forwards it to Ribo!
    let _ = (chord_sock_path, seq)
}
```

#### Agent Self-Repair Build & Zero-Flicker Hot-Swap (`widget.build`)

Agents running in Ribo/Ribod can iterate on Blood widgets automatically through Ribod's built-in `widget.build` Chord plugin (`pkg/ribod/plugins_builtin.blood`, `pkg/ribo_widgets/builder.blood`):

```json
{
  "placeId": "home",
  "widgetDir": "widgets/metrics",
  "outDir": ".widget-out",
  "widgetId": "metrics-panel",
  "maxRepairAttempts": 3
}
```

`widget.build` runs `blood check --json`, parses structured compiler diagnostics into a `repairPrompt` if compilation fails (`status: "needs_repair"`), and compiles with `blood build --dev` once clean (`status: "built"`). The hot-swap controller keeps the currently mounted widget frame visible until the new worker publishes `seq >= 1`, rolling back cleanly if the new worker fails beforehand.

### Option B: HTML / Web Widgets (`--web-dir` + WPE WebKit 2.54 / `/chord`)

For HTML/CSS/JS widgets or custom web UIs:

1. Place your static assets (`index.html`, `widget.js`, `style.css`) in a directory (no symlinks escaping the root; 4 MiB max per static file) and start `ribod`:

```sh
ribod start --dir ~/.local/share/marrow/default --port 0 --web-dir /abs/path/to/my-web-widget
```

2. Ribod serves files with `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and strictly zero HTTP cookies. Connect back to `ribod`'s `/chord` WebSocket using the bearer token in the WebSocket subprotocol:

```html
<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Live Status Widget</title></head>
  <body style="background:#111318;color:#e3e5e8;font-family:system-ui">
    <div id="status">Connecting to ribod...</div>
    <script>
      const token = sessionStorage.getItem("pi.token") || "";
      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      const protocols = token ? ["pi-roam", `pi.token.${token}`] : ["pi-roam"];
      const ws = new WebSocket(`${proto}//${location.host}/chord`, protocols);
      ws.binaryType = "arraybuffer";
      ws.onopen = () => {
        document.getElementById("status").textContent = "Connected to Ribod /chord";
      };
      ws.onmessage = (ev) => {
        // Handle Wire v6 binary frames pushed by ribod
        console.log("frame bytes:", ev.data.byteLength);
      };
    </script>
  </body>
</html>
```

3. Open the loopback URL printed in `port.json` in any browser or load it inside Ribo's lazy WPE WebKit 2.54 view (`HostWebView`).
