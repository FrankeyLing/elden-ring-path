"""Expose read-only status while maintenance owns activation.
版本切换由维护命令执行，回环端口只提供版本状态。
"""

from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
from threading import Thread

from routing.runtime import RuntimeManager
from routing.runtime_control import (
    local_runtime_control_ready, runtime_root_id, start_local_runtime_control, stop_local_runtime_control,
)


@contextmanager
def watch_generation(root: Path, *, port: int):
    manager = RuntimeManager(root=root)
    manager.load_active()
    identity = runtime_root_id(root)

    class Status(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path != "/api/runtime/state":
                self.send_error(404)
                return
            payload = {**manager.state(), "runtimeRootId": identity,
                       "capabilities": {"localMaintenanceControl": local_runtime_control_ready(root)}}
            raw = json.dumps(payload, allow_nan=False).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

    with ThreadingHTTPServer(("127.0.0.1", port), Status) as service:
        start_local_runtime_control(manager, root)
        try:
            worker = Thread(target=service.serve_forever, args=(0.05,), daemon=True)
            worker.start()
            try:
                yield manager, service.server_port
            finally:
                service.shutdown()
                worker.join()
        finally:
            stop_local_runtime_control(root)
