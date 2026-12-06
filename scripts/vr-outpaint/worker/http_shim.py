"""Dedicated-box entry: POST /run with a contract v1 JSON body answers its report, one job at a time (the server is
single-threaded, so a second POST waits). Needs VROP_HTTP_TOKEN, sent as "Authorization: Bearer <token>".
VROP_HTTP_HOST (default 0.0.0.0) and VROP_HTTP_PORT (default 8000)."""
import hmac, http.server, json, os

from handler import run_job

TOKEN = os.environ["VROP_HTTP_TOKEN"]


class Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        if self.path != "/run":
            return self._send(404, {"error": "not found"})
        if not hmac.compare_digest(self.headers.get("Authorization", ""), f"Bearer {TOKEN}"):
            return self._send(401, {"error": "unauthorized"})
        job = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
        self._send(200, run_job(job))

    def _send(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, fmt, *args):  # the request line only: no presigned URL is in it
        print(f"[http] {self.address_string()} {fmt % args}", flush=True)


if __name__ == "__main__":
    addr = (os.environ.get("VROP_HTTP_HOST", "0.0.0.0"), int(os.environ.get("VROP_HTTP_PORT", 8000)))
    http.server.HTTPServer(addr, Handler).serve_forever()
