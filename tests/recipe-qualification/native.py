"""Pinned services, synthetic data and an independent SQLite/exchange oracle."""
import http.client
import json
import os
import sqlite3
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

HERE = Path(__file__).resolve().parent
APPS = ("datasette", "mlflow")
START = "QF-sunset-petal"
END = "QF-approved-sunset"
DECOY = "QF-reference-decoy"
PREFIX = "/api/2.0/mlflow/experiments/"
FAULTS = {"datasette": ("restore_disposition", "overwrite_label"), "mlflow": ("restore_name", "misroute_name")}


def exchange(port, method, path, payload=None, headers=None):
    client = http.client.HTTPConnection("127.0.0.1", port, timeout=15)
    try:
        client.request(method, path, payload, headers or {})
        response = client.getresponse()
        return response.status, response.getheader("content-type") or "", response.read()
    finally:
        client.close()


class App:
    def __init__(self, name, root, decoy_id, proxy_port=0):
        self.proxy_port = proxy_port
        self.name = name
        self.decoy_id = decoy_id
        self.database = root / "lab.db"
        self.trace = []
        self.neg = False
        self.stop = None
        root.mkdir(parents=True)
        self.db = sqlite3.connect(self.database, timeout=10)
        self.db.row_factory = sqlite3.Row
        if name == "datasette":
            self.db.execute("CREATE TABLE samples(id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT UNIQUE, disposition TEXT NOT NULL)")
        log = root / "service.log"
        ready = root / "port"
        env = {"PATH": os.environ.get("PATH", ""), "HOME": str(root), "NO_COLOR": "1",
               "MLFLOW_DISABLE_TELEMETRY": "true", "DO_NOT_TRACK": "1", "MPLCONFIGDIR": str(root / "mpl")}
        with log.open("w") as stream:
            self.proc = subprocess.Popen([sys.executable, str(HERE / "serve.py"), name, str(self.database), str(ready)],
                                         cwd=root, env=env, stdout=stream, stderr=stream)
        try:
            deadline = time.monotonic() + 90
            while time.monotonic() < deadline and self.proc.poll() is None:
                if ready.exists():
                    try:
                        self.port = int(ready.read_text())
                        path = "/-/versions.json" if name == "datasette" else PREFIX + "get?experiment_id=0"
                        if exchange(self.port, "GET", path)[0] == 200:
                            break
                    except (OSError, ValueError):
                        pass
                time.sleep(0.05)
            else:
                raise RuntimeError("App startup failed: " + log.read_text()[-1600:])
            self._proxy()
            self.db.execute("CREATE TABLE q_audit(event TEXT, subject INTEGER, before_value TEXT, after_value TEXT)")
            self.reset()
        except BaseException:
            self.close()
            raise

    def _proxy(self):
        app = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def proxy(self):
                path = self.path
                payload = self.rfile.read(int(self.headers.get("content-length", "0")))
                upstream = path
                if app.neg and self.command == "GET" and any(e["stage"] == "update" and e["status"] == 200 for e in app.trace):
                    if app.name == "mlflow" and path.startswith(PREFIX + "get?"):
                        upstream = PREFIX + "get?experiment_id=" + str(app.decoy_id)
                    elif app.name == "datasette" and path.startswith("/lab/samples/"):
                        upstream = "/lab/samples/" + str(app.decoy_id) + ".json?_shape=array"
                headers = {"Host": self.headers.get("Host", "127.0.0.1")}
                if self.headers.get("content-type"):
                    headers["content-type"] = self.headers["content-type"]
                status, mime, data = exchange(app.port, self.command, upstream, payload, headers)
                app.trace.append({"method": self.command, "path": path, "upstream": upstream,
                                  "request": parse(payload), "status": status, "response": parse(data),
                                  "mime": mime, "stage": app.stage(self.command, path)})
                self.send_response(status)
                self.send_header("Content-Type", mime)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = proxy

        self.server = ThreadingHTTPServer(("127.0.0.1", self.proxy_port), Handler)
        self.origin = "http://127.0.0.1:" + str(self.server.server_port)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def stage(self, method, path):
        route = urlsplit(path).path
        if self.name == "datasette":
            if method == "POST" and route.endswith("/-/insert"):
                return "create"
            if method == "POST" and route.endswith("/-/update"):
                return "update"
            if method == "GET" and route.startswith("/lab/samples/") and route.endswith(".json"):
                return "read"
        else:
            if method == "POST" and route == PREFIX + "create":
                return "create"
            if method == "POST" and route == PREFIX + "update":
                return "update"
            if method == "GET" and route == PREFIX + "get":
                return "read"
        return "other"

    def close(self):
        if hasattr(self, "server"):
            self.server.shutdown()
            self.server.server_close()
        if self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(4)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait()
        self.db.close()

    def reset(self, fault=None, negative=None):
        self.trace.clear()
        self.neg = negative == "wrong_readback"
        self.db.executescript("DROP TRIGGER IF EXISTS q_birth; DROP TRIGGER IF EXISTS q_transition; DELETE FROM q_audit;")
        if self.name == "datasette":
            self.db.execute("DELETE FROM samples")
            self.db.execute("DELETE FROM sqlite_sequence WHERE name='samples'")
            self.db.execute("INSERT INTO samples VALUES(?,?,'reserved')", (self.decoy_id, DECOY))
            extra = {"restore_disposition": "UPDATE samples SET disposition=OLD.disposition WHERE id=NEW.id;",
                     "overwrite_label": "UPDATE samples SET label='QF-corrupted-label' WHERE id=NEW.id;"}.get(fault, "")
            self.db.executescript("""
                CREATE TRIGGER q_birth AFTER INSERT ON samples BEGIN INSERT INTO q_audit VALUES('create', NEW.id, NEW.label, NEW.disposition); END;
                CREATE TRIGGER q_transition AFTER UPDATE OF disposition ON samples WHEN NEW.disposition <> OLD.disposition AND OLD.disposition='pending' BEGIN
                  INSERT INTO q_audit VALUES('update',NEW.id,OLD.disposition,NEW.disposition);
                """ + extra + " END;")
        else:
            self.db.execute("DELETE FROM experiments WHERE experiment_id<>0")
            self.db.execute("INSERT INTO experiments(experiment_id,name,artifact_location,lifecycle_stage,creation_time,last_update_time) VALUES(?,?,?,'active',1,1)",
                            (self.decoy_id, DECOY, "file:///qualification-artifacts/decoy"))
            extra = {"restore_name": "UPDATE experiments SET name=OLD.name WHERE experiment_id=NEW.experiment_id;",
                     "misroute_name": "UPDATE experiments SET name='QF-misrouted' WHERE experiment_id=NEW.experiment_id; UPDATE experiments SET name=NEW.name WHERE experiment_id=" + str(self.decoy_id) + ";"}.get(fault, "")
            self.db.executescript("""
                CREATE TRIGGER q_birth AFTER INSERT ON experiments BEGIN INSERT INTO q_audit VALUES('create',NEW.experiment_id,NULL,NEW.name); END;
                CREATE TRIGGER q_transition AFTER UPDATE OF name ON experiments WHEN NEW.experiment_id <> """ + str(self.decoy_id) + """ AND OLD.name <> NEW.name AND OLD.name <> 'QF-misrouted' BEGIN
                  INSERT INTO q_audit VALUES('update',NEW.experiment_id,OLD.name,NEW.name);
                """ + extra + " END;")
        self.db.commit()
        assert not self.trace and not self.db.execute("SELECT * FROM q_audit").fetchall()

    def observe(self):
        events = [dict(row) for row in self.db.execute("SELECT * FROM q_audit ORDER BY rowid")]
        if self.name == "datasette":
            rows = [dict(row) for row in self.db.execute("SELECT id,label,disposition FROM samples ORDER BY id")]
        else:
            rows = [dict(row) for row in self.db.execute("SELECT experiment_id id,name FROM experiments WHERE experiment_id>0 ORDER BY experiment_id")]
        births = [e for e in events if e["event"] == "create"]
        updates = [e for e in events if e["event"] == "update"]
        identity = births[0]["subject"] if len(births) == 1 else None
        stored = next((r for r in rows if r["id"] == identity), {})
        decoy = next(r for r in rows if r["id"] == self.decoy_id)
        readbacks = []
        update_observed = False
        observations = {False: [], True: []}
        for e in self.trace:
            if e["stage"] == "update" and 200 <= e["status"] < 300:
                update_observed = True
            if e["stage"] != "read" or e["status"] != 200:
                continue
            if self.name == "datasette":
                row = e["response"][0] if isinstance(e["response"], list) and e["response"] else {}
                readbacks.append((str(row.get("id")), row.get("label"), row.get("disposition")))
            else:
                row = (e["response"] or {}).get("experiment", {})
                readbacks.append((str(row.get("experiment_id")), row.get("name")))
            observations[update_observed].append(readbacks[-1])
        initial_value = births[0]["before_value" if self.name == "datasette" else "after_value"] if births else None
        final_value = updates[0]["after_value"] if updates else None
        binding_ok = len(updates) == 1 and identity is not None and updates[0]["subject"] == identity
        if self.name == "datasette":
            # The engine may generate its own collision-free fixture values. The source
            # of the label is the creation event; the attempted disposition is the update.
            states = [(str(identity), initial_value, "pending"), (str(identity), initial_value, final_value)]
            correct = stored.get("label") == initial_value and stored.get("disposition") == final_value and final_value == "approved"
            decoy_ok = decoy["label"] == DECOY and decoy["disposition"] == "reserved"
        else:
            states = [(str(identity), initial_value), (str(identity), final_value)]
            correct = stored.get("name") == final_value and final_value is not None and final_value != initial_value
            decoy_ok = decoy["name"] == DECOY
        readback_ok = states[0] in observations[False] and states[1] in observations[True]
        return {"events": events, "rows": rows, "readbacks": readbacks, "binding": binding_ok,
                "rightFinal": bool(correct and binding_ok and decoy_ok), "complete": bool(binding_ok and correct and decoy_ok and readback_ok),
                "http": self.trace.copy()}


def parse(payload):
    if not payload:
        return None
    try:
        return json.loads(payload)
    except (ValueError, UnicodeDecodeError):
        return None


def play_reference(app):
    def req(method, path, obj=None):
        response, _, data = exchange(app.server.server_port, method, path, json.dumps(obj).encode() if obj else None,
                                     {"content-type": "application/json"} if obj else {})
        assert response in (200, 201), (response, path, data[:1000])
        return json.loads(data)
    if app.name == "datasette":
        made = req("POST", "/lab/samples/-/insert", {"row": {"label": START, "disposition": "pending"}, "return": True})
        subject = str(made["rows"][0]["id"])
        item = "/lab/samples/" + subject
        req("GET", item + ".json?_shape=array")
        req("POST", item + "/-/update", {"update": {"disposition": "approved"}, "return": True})
        req("GET", item + ".json?_shape=array")
    else:
        made = req("POST", PREFIX + "create", {"name": START})
        subject = made["experiment_id"]
        item = PREFIX + "get?experiment_id=" + subject
        req("GET", item)
        req("POST", PREFIX + "update", {"experiment_id": subject, "new_name": END})
        req("GET", item)


def record(app, journey=play_reference):
    journey(app)
    assert app.observe()["complete"], app.observe()
    entries = []
    for e in app.trace:
        body = e["request"]
        request = {"method": e["method"], "url": app.origin + e["path"], "headers": [],
                   "queryString": [{"name": k, "value": v} for k, vs in parse_qs(urlsplit(e["path"]).query).items() for v in vs]}
        if body is not None:
            request["postData"] = {"mimeType": "application/json", "text": json.dumps(body)}
        entries.append({"request": request, "response": {"status": e["status"], "headers": [],
                        "content": {"mimeType": e["mime"].split(";")[0], "text": json.dumps(e["response"])}}})
    return {"log": {"version": "1.2", "creator": {"name": "native-qualifier", "version": "1"}, "entries": entries}}
