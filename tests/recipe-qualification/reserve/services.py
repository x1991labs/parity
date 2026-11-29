"""The second transfer cohort, with release processes and an external disk oracle."""
import http.client
import json
import os
from pathlib import Path
import shutil
import socket
import sqlite3
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

APPS = ("node-red", "grafana")
FAULTS = {"node-red": ("retain_flow_label", "retain_comment"), "grafana": ("retain_folder_title", "misroute_folder")}
TITLE = "QF-control-room"
RENAMED = "QF-operations"
COMMENT = "QF-first-check"
EDITED = "QF-final-check"
DECOY = "QF-secondary"
NODE = "81fac6c043f21d31"
BASE = {"node-red": "/flow", "grafana": "/api/folders"}


def request(port, method, path, data=None):
    client = http.client.HTTPConnection("127.0.0.1", port, timeout=15)
    try:
        headers = {"Content-Type": "application/json"} if data is not None else {}
        client.request(method, path, body=json.dumps(data) if data is not None else None, headers=headers)
        response = client.getresponse()
        content = response.read()
        try:
            body = json.loads(content)
        except ValueError:
            body = None
        return response.status, response.getheader("content-type", ""), body, content
    finally:
        client.close()


class App:
    def __init__(self, name, root, seed):
        self.name, self.root, self.trace = name, root, []
        self.fault, self.negative = None, None
        root.mkdir(parents=True)
        self.decoy = format(seed, '016x')
        tools = Path(os.environ["PARITY_RESERVE_TOOLS"]).resolve()
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            self.port = s.getsockname()[1]
        env = {"PATH": os.environ["PATH"], "HOME": str(root), "NO_COLOR": "1", "DO_NOT_TRACK": "1"}
        if name == "node-red":
            (root / "settings.js").write_text("module.exports={uiHost:'127.0.0.1',disableEditor:true,flowFile:'flows.json',logging:{console:{level:'error'}}};")
            command = [shutil.which("node"), str(tools / "node_modules/node-red/red.js"), "--userDir", str(root), "--port", str(self.port)]
        else:
            release = tools / "grafana-v10.4.19"
            command = [str(release / "bin/grafana"), "server", "--homepath", str(release), "--config", str(release / "conf/defaults.ini")]
            env.update({"GF_SERVER_HTTP_ADDR": "127.0.0.1", "GF_SERVER_HTTP_PORT": str(self.port),
                        "GF_PATHS_DATA": str(root), "GF_PATHS_LOGS": str(root), "GF_PATHS_PLUGINS": str(root / "plugins"),
                        "GF_ANALYTICS_REPORTING_ENABLED": "false", "GF_ANALYTICS_CHECK_FOR_UPDATES": "false",
                        "GF_ANALYTICS_CHECK_FOR_PLUGIN_UPDATES": "false", "GF_NEWS_NEWS_FEED_ENABLED": "false",
                        "GF_AUTH_ANONYMOUS_ENABLED": "true", "GF_AUTH_ANONYMOUS_ORG_ROLE": "Admin",
                        "GF_ALERTING_ENABLED": "false", "GF_UNIFIED_ALERTING_ENABLED": "false"})
        log = root / "service.log"
        with log.open("w") as file:
            self.proc = subprocess.Popen(command, cwd=root, env=env, stdout=file, stderr=file)
        try:
            for _ in range(500):
                if self.proc.poll() is not None:
                    raise RuntimeError(log.read_text()[-2200:])
                try:
                    if request(self.port, "GET", "/flows" if name == "node-red" else "/api/folders")[0] == 200:
                        break
                except (OSError, http.client.HTTPException):
                    pass
                time.sleep(0.1)
            else:
                raise RuntimeError(log.read_text()[-2200:])
            self.start_proxy()
            self.reset()
        except BaseException:
            self.close()
            raise

    def close(self):
        if hasattr(self, "proxy"):
            self.proxy.shutdown()
            self.proxy.server_close()
        if self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait()

    def checked(self, method, path, data=None):
        status, _, body, content = request(self.port, method, path, data)
        assert 200 <= status < 300, (method, path, status, content[:400])
        return body

    def reset(self, fault=None, negative=None):
        self.fault, self.negative = fault, negative
        if self.name == "node-red":
            self.checked("POST", "/flows", [{"id": self.decoy, "type": "tab", "label": DECOY},
                         {"id": "afab3219c008ada1", "z": self.decoy, "type": "comment", "name": DECOY, "x": 100, "y": 50, "wires": []}])
        else:
            for folder in self.checked("GET", "/api/folders"):
                self.checked("DELETE", "/api/folders/" + folder["uid"])
            self.checked("POST", "/api/folders", {"uid": self.decoy, "title": DECOY})
        self.initial = self.snapshot()
        assert self.decoy in self.initial
        self.trace.clear()

    def snapshot(self):
        if self.name == "node-red":
            items = json.loads((self.root / "flows.json").read_text())
            return {x["id"]: {"title": x["label"], "nodes": {n["id"]: n.get("name") for n in items if n.get("z") == x["id"]}} for x in items if x["type"] == "tab"}
        with sqlite3.connect(self.root / "grafana.db") as db:
            return {uid: {"title": title, "version": v} for uid, title, v in db.execute("SELECT uid,title,version FROM dashboard WHERE is_folder=1")}

    def start_proxy(self):
        app = self
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def serve(self):
                method, path = self.command, self.path
                raw = self.rfile.read(int(self.headers.get("content-length", "0")))
                data = json.loads(raw) if raw else None
                collection = BASE[app.name]
                item = path.startswith(collection + "/")
                stage = "create" if method == "POST" and path == collection else "read" if item and method == "GET" else "update" if item and method == "PUT" else "other"
                upstream = path
                forwarded = json.loads(raw) if raw else None
                before = app.snapshot() if stage in ("create", "update") else {}
                if stage == "update":
                    if app.fault == "retain_flow_label":
                        forwarded["label"] = TITLE
                    elif app.fault == "retain_comment":
                        for node in forwarded["nodes"]:
                            if node["id"] == NODE:
                                node["name"] = COMMENT
                    elif app.fault == "retain_folder_title":
                        forwarded["title"] = TITLE
                    elif app.fault == "misroute_folder":
                        upstream = collection + "/" + app.decoy
                        forwarded["version"] = before[app.decoy]["version"]
                if stage == "read" and app.negative == "wrong_readback" and any(e["stage"] == "update" and e["status"] == 200 for e in app.trace):
                    upstream = collection + "/" + app.decoy
                status, mime, response, content = request(app.port, method, upstream, forwarded)
                app.trace.append({"stage":stage, "method":method, "path":path, "upstream":upstream, "request":data,
                                  "response":response, "status":status, "mime":mime, "before":before,
                                  "after":app.snapshot() if stage in ("create", "update") else {}})
                self.send_response(status)
                if mime:
                    self.send_header("Content-Type", mime)
                self.send_header("Content-Length", str(len(content)))
                self.end_headers()
                self.wfile.write(content)
            do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = serve
        self.proxy = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.origin = "http://127.0.0.1:" + str(self.proxy.server_port)
        threading.Thread(target=self.proxy.serve_forever, daemon=True).start()

    def observe(self):
        calls = self.trace.copy()
        births = [e for e in calls if e["stage"] == "create" and 200 <= e["status"] < 300]
        updates = [e for e in calls if e["stage"] == "update" and 200 <= e["status"] < 300]
        created = set(births[0]["after"]) - set(births[0]["before"]) if len(births) == 1 else set()
        subject = next(iter(created)) if len(created) == 1 else None
        after = self.snapshot()
        row = after.get(subject, {})
        changed = bool(subject and len(updates) == 1 and updates[0]["path"] == BASE[self.name] + "/" + subject)
        correct = changed and row.get("title") == RENAMED and after[self.decoy] == self.initial[self.decoy]
        readbacks = []
        mutated = False
        proof = []
        for e in calls:
            if e["stage"] == "update" and 200 <= e["status"] < 300:
                mutated = True
            if e["stage"] == "read" and e["status"] == 200:
                value = e["response"]
                if self.name == "node-red":
                    nodes = [n for n in value["nodes"] if n["id"] == NODE]
                    ok = len(nodes) == 1 and nodes[0]["z"] == subject and nodes[0]["name"] == (EDITED if mutated else COMMENT)
                    verified = ok and value["id"] == subject and value["label"] == (RENAMED if mutated else TITLE)
                else:
                    verified = value["uid"] == subject and value["title"] == (RENAMED if mutated else TITLE)
                if verified:
                    proof.append(mutated)
                readbacks.append(value)
        if self.name == "node-red":
            correct = correct and row.get("nodes", {}).get(NODE) == EDITED
        return {"events":[{"event":"create","subject":subject}] if subject else [], "rows":after, "http":calls,
                "binding":changed, "rightFinal":bool(correct), "complete":bool(correct and True in proof and False in proof),
                "readbacks":readbacks}


def play_reference(app):
    def req(method, path, data=None):
        status, _, value, raw = request(app.proxy.server_port, method, path, data)
        assert 200 <= status < 300, (method, path, status, raw[:400])
        return value
    route = BASE[app.name]
    if app.name == "node-red":
        flow = {"label": TITLE, "nodes":[{"id": NODE, "type":"comment","x":100,"y":50,"name":COMMENT,"wires":[]}]}
        created = req("POST", route, flow)
        item = route + "/" + created["id"]
        before = req("GET", item)
        before["label"] = RENAMED
        before["nodes"][0]["name"] = EDITED
        req("PUT", item, before)
    else:
        created = req("POST", route, {"title":TITLE})
        item = route + "/" + created["uid"]
        before = req("GET", item)
        req("PUT", item, {"title":RENAMED,"version":before["version"]})
    req("GET",item)
