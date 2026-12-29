#!/usr/bin/env bash
set -euo pipefail

# P0 live verification harness:
# 1. Builds fixtures/p0-cdylib-plugin into /tmp/libpi_plug_spike.so (--emit cdylib --rt-prefix)
# 2. Generates a temporary self-signed TLS 1.3 cert for localhost and starts a hermetic HTTPS SSE server
# 3. Runs `blood test pkg/marrow_sys pkg/cyto_sqlite` with P0_REQUIRE_LIVE_SPIKES=1 so all 4 spikes execute live

TMPDIR_P0="$(mktemp -d /tmp/marrow-p0-XXXXXX)"
cleanup() {
    if [[ -n "${SSE_PID:-}" ]]; then
        kill "$SSE_PID" 2>/dev/null || true
        wait "$SSE_PID" 2>/dev/null || true
    fi
    rm -rf "$TMPDIR_P0" /tmp/libpi_plug_spike.so
}
trap cleanup EXIT

echo "[P0] Building cdylib plugin fixture..."
(cd fixtures/p0-cdylib-plugin && blood build pi_plug_spike --dev --emit cdylib --rt-prefix pi_plug_spike -o /tmp/libpi_plug_spike.so)

echo "[P0] Generating localhost TLS cert and starting hermetic HTTPS TLS 1.3 SSE server..."
openssl req -x509 -newkey rsa:2048 -nodes \
    -keyout "$TMPDIR_P0/key.pem" \
    -out "$TMPDIR_P0/cert.pem" \
    -days 1 \
    -subj "/CN=localhost" \
    -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" \
    2>/dev/null

PORT_FILE="$TMPDIR_P0/port.txt"
python3 - "$TMPDIR_P0/cert.pem" "$TMPDIR_P0/key.pem" "$PORT_FILE" <<'PY' &
import http.server, ssl, sys, time

cert, key, port_file = sys.argv[1], sys.argv[2], sys.argv[3]

class SseHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, fmt, *args):
        pass
    def do_GET(self):
        if self.path != "/sse":
            self.send_response(404)
            self.end_headers()
            return
        chunks = [
            b'data: {"delta":"blood"}\n\n',
            b'data: {"delta":"pie"}\n\n',
            b'data: [DONE]\n\n',
        ]
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Transfer-Encoding", "chunked")
        self.send_header("Connection", "close")
        self.end_headers()
        for c in chunks:
            self.wfile.write(f"{len(c):x}\r\n".encode("ascii") + c + b"\r\n")
            self.wfile.flush()
            time.sleep(0.01)
        self.wfile.write(b"0\r\n\r\n")
        self.wfile.flush()

httpd = http.server.HTTPServer(("127.0.0.1", 0), SseHandler)
ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
ctx.minimum_version = ssl.TLSVersion.TLSv1_3
ctx.load_cert_chain(certfile=cert, keyfile=key)
httpd.socket = ctx.wrap_socket(httpd.socket, server_side=True)
port = httpd.server_address[1]
with open(port_file, "w") as f:
    f.write(str(port))
httpd.serve_forever()
PY
SSE_PID=$!

for _ in $(seq 1 50); do
    if [[ -s "$PORT_FILE" ]]; then break; fi
    sleep 0.05
done
PORT="$(cat "$PORT_FILE")"
echo "[P0] HTTPS TLS 1.3 SSE server listening on https://localhost:$PORT/sse"

export SSL_CERT_FILE="$TMPDIR_P0/cert.pem"
export P0_HTTPS_SSE_URL="https://localhost:$PORT/sse"
export P0_REQUIRE_LIVE_SPIKES=1

blood test pkg/marrow_sys pkg/cyto_sqlite
echo "[P0] All 4 P0 live spikes PASSED."
