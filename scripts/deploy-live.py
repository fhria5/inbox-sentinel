#!/usr/bin/env python3
"""Deploy inbox-sentinel to Cloudflare Workers via the v4 API.

Builds the bundle with esbuild, then uploads it as a multipart request
with metadata that attaches the D1 binding. Uses the stored
custom.cloudflare credential via dynamic_credentials (same as cf-api).
Usage: PYTHONPATH=/opt/muse/skills/custom-connector-setup/bin python3 scripts/deploy-live.py
"""
import json, os, subprocess, sys, urllib.request, urllib.error, uuid

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
import dynamic_credentials as dc

BASE = "https://api.cloudflare.com/client/v4"
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ACCOUNT_ID = subprocess.run(
    [os.path.expanduser("~/workspace/custom-connectors/custom.legacy-cloudflare/bin/cf-api"),
     "GET", "/accounts"],
    capture_output=True, text=True, env={**os.environ, "PYTHONPATH": "/opt/muse/skills/custom-connector-setup/bin"},
).stdout
ACCOUNT_ID = json.loads(ACCOUNT_ID)["result"][0]["id"]
DB_ID = "ddcb020b-bdce-4bf5-b80c-97e7142f4cfd"

subprocess.run(["npx", "esbuild", "src/index.ts", "--bundle", "--format=esm",
                "--outfile=dist/worker.mjs"], cwd=ROOT, check=True)
with open(os.path.join(ROOT, "dist/worker.mjs"), "rb") as f:
    bundle = f.read()
print(f"bundle: {len(bundle)} bytes")

metadata = {
    "main_module": "worker.mjs",
    "compatibility_date": "2026-11-27",
    "compatibility_flags": ["nodejs_compat"],
    "bindings": [{"type": "d1", "name": "DB", "database_id": DB_ID}],
    "vars": {"TIMEZONE": "Asia/Makassar"},
}
boundary = uuid.uuid4().hex
parts = []
def add_part(name, filename, ctype, data):
    head = f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"'
    if filename:
        head += f'; filename="{filename}"'
    head += f'\r\nContent-Type: {ctype}\r\n\r\n'
    parts.append(head.encode() + data + b'\r\n')
add_part("metadata", None, "application/json", json.dumps(metadata).encode())
add_part("worker.mjs", "worker.mjs", "application/javascript+module", bundle)
body = b"".join(parts) + f"--{boundary}--\r\n".encode()

url = f"{BASE}/accounts/{ACCOUNT_ID}/workers/scripts/inbox-sentinel"
req = urllib.request.Request(url, data=body, method="PUT")
req.add_header("Content-Type", f"multipart/form-data; boundary={boundary}")
dc.add_surrogate_to_request(req, "custom.cloudflare", allowed_hosts=("api.cloudflare.com",))
try:
    resp = urllib.request.urlopen(req, timeout=60)
    print(dc.read_response_body(resp).decode())
except urllib.error.HTTPError as e:
    print("HTTP", e.code, dc.read_response_body(e).decode())
    sys.exit(1)
