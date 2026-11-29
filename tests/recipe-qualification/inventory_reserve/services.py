"""Run two additional native inventory contracts with separate storage per trial."""
from copy import deepcopy
import json
import os
from pathlib import Path
import socket
import subprocess
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import threading
from urllib.parse import urlsplit
from reserve.services import request

APPS = ("alertmanager", "qdrant")
FAULTS = {"alertmanager": ("retain_silence_comment", "replace_matcher"), "qdrant": ("retain_state", "replace_batch")}
SILENCES = "/api/v2/silences"
POINTS = "/collections/qual/points"
SUBJECT = 107
PENDING, APPROVED, LABEL, DECOY = "QF-pending", "QF-approved", "QF-specimen", "QF-secondary"


def point(key, state=PENDING, batch=LABEL):
    return {"id":key, "payload":{"state":state,"batch":batch}, "vector":[0.5, 0.5]}


def silence(state=PENDING, label=LABEL):
    return {"startsAt":"2040-01-02T01:00:00Z", "endsAt":"2040-01-02T02:00:00Z", "createdBy":"fixture",
            "comment":state, "matchers":[{"name":"component","value":label,"isRegex":False,"isEqual":True}]}


def port():
    with socket.socket() as s:
        s.bind(("127.0.0.1",0))
        return s.getsockname()[1]


def checked(port, method, path, data=None):
    code,_,v,raw=request(port,method,path,data)
    assert 200 <= code < 300, (method,path,code,raw[:240])
    return v


class App:
    def __init__(self,name,root,seed):
        self.name,self.root,self.seed=name,root,seed
        self.port,self.grpc=port(),port()
        self.cycle=0
        self.trace=[]
        self.proc=None
        root.mkdir(parents=True)
        try:
            self.reset()
            self.proxy()
        except BaseException:
            self.close()
            raise

    def start(self):
        tools=Path(os.environ["PARITY_RESERVE_TOOLS"]).resolve()
        env={"PATH":os.environ["PATH"], "HOME":str(self.storage), "NO_COLOR":"1", "DO_NOT_TRACK":"1"}
        if self.name=="alertmanager":
            release=tools/"alertmanager-0.28.1.darwin-arm64"
            conf=self.storage/"alertmanager.yml"
            conf.write_text("route:\n  receiver: empty\nreceivers:\n  - name: empty\n")
            cmd=[str(release/"alertmanager"),"--config.file="+str(conf),"--storage.path="+str(self.storage/"data"),
                 "--web.listen-address=127.0.0.1:"+str(self.port),"--cluster.listen-address=","--log.level=error"]
            check="/-/ready"
        else:
            cmd=[str(tools/"qdrant-ref/qdrant")]
            env.update({"QDRANT__SERVICE__HOST":"127.0.0.1","QDRANT__SERVICE__HTTP_PORT":str(self.port),
                        "QDRANT__SERVICE__GRPC_PORT":str(self.grpc),"QDRANT__TELEMETRY_DISABLED":"true",
                        "QDRANT__SERVICE__MAX_WORKERS":"2","QDRANT__STORAGE__PERFORMANCE__MAX_SEARCH_THREADS":"2",
                        "QDRANT__STORAGE__PERFORMANCE__MAX_OPTIMIZATION_THREADS":"1"})
            check="/readyz"
        logfile=self.storage/"app.log"
        with logfile.open("a") as stream:
            self.proc=subprocess.Popen(cmd,env=env,cwd=self.storage,stdout=stream,stderr=stream)
        for _ in range(200):
            if self.proc.poll() is not None:
                raise RuntimeError(logfile.read_text()[-600:])
            try:
                if request(self.port,"GET",check)[0]==200:
                    return
            except OSError:
                pass
            time.sleep(.05)
        raise RuntimeError(logfile.read_text()[-600:])

    def stop(self):
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(6)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait()

    def close(self):
        if hasattr(self,"httpd"):
            self.httpd.shutdown()
            self.httpd.server_close()
        self.stop()

    def reset(self,fault=None,negative=None):
        self.stop()
        self.cycle+=1
        self.storage=self.root/str(self.cycle)
        self.storage.mkdir()
        self.fault,self.negative=fault,negative
        self.trace.clear()
        self.start()
        if self.name=="alertmanager":
            self.decoy=checked(self.port,"POST",SILENCES,silence(DECOY,DECOY))["silenceID"]
        else:
            checked(self.port,"PUT","/collections/qual",{"vectors":{"size":2,"distance":"Dot"}})
            self.decoy=str(600+self.seed)
            checked(self.port,"PUT",POINTS+"?wait=true",{"points":[point(int(self.decoy),DECOY,DECOY)]})
        self.initial=self.snapshot()
        assert list(self.initial)==[self.decoy],self.initial

    def snapshot(self):
        if self.name=="alertmanager":
            rows=checked(self.port,"GET",SILENCES)
            return {r["id"]:[r["comment"],r["matchers"][0]["value"]] for r in rows}
        page=checked(self.port,"POST",POINTS+"/scroll",{"limit":40,"with_payload":True,"with_vector":True})["result"]
        assert page["next_page_offset"] is None
        return {str(r["id"]):[r["payload"]["state"],r["payload"]["batch"]] for r in page["points"]}

    def proxy(self):
        app=self
        class Handler(BaseHTTPRequestHandler):
            def log_message(self,*args):
                pass
            def relay(self):
                method,route=self.command,urlsplit(self.path).path
                raw=self.rfile.read(int(self.headers.get("content-length","0")))
                body=json.loads(raw) if raw else None
                if app.name=="alertmanager":
                    read=route.startswith("/api/v2/silence/") and method=="GET"
                    create=route==SILENCES and method=="POST" and not (body or {}).get("id")
                    update=route==SILENCES and method=="POST" and not create
                else:
                    read=route.startswith(POINTS+"/") and method=="GET"
                    create=route==POINTS and method=="PUT"
                    update=route==POINTS+"/payload" and method=="POST"
                stage="create" if create else "update" if update else "read" if read else "other"
                forwarded=deepcopy(body)
                upstream=self.path
                if update:
                    if app.fault=="retain_silence_comment": forwarded["comment"]=PENDING
                    if app.fault=="replace_matcher": forwarded["matchers"][0]["value"]="QF-unrelated"
                    if app.fault=="retain_state": forwarded["payload"]["state"]=PENDING
                    if app.fault=="replace_batch": forwarded["payload"]["batch"]="QF-unrelated"
                if read and app.negative=="wrong_readback" and any(e["stage"]=="update" and e["status"]==200 for e in app.trace):
                    upstream=route.rsplit("/",1)[0]+"/"+app.decoy
                before=app.snapshot() if create or update else {}
                code,mime,resp,content=request(app.port,method,upstream,forwarded)
                after=app.snapshot() if create or update else {}
                app.trace.append({"stage":stage,"method":method,"path":self.path,"upstream":upstream,"request":body,
                                  "status":code,"response":resp,"mime":mime,"before":before,"after":after})
                self.send_response(code)
                if mime: self.send_header("Content-Type",mime)
                self.send_header("Content-Length",str(len(content)))
                self.end_headers()
                self.wfile.write(content)
            do_GET=do_POST=do_PUT=do_PATCH=do_DELETE=relay
        self.httpd=ThreadingHTTPServer(("127.0.0.1",0),Handler)
        self.origin="http://127.0.0.1:"+str(self.httpd.server_port)
        threading.Thread(target=self.httpd.serve_forever,daemon=True).start()

    def observe(self):
        births=[e for e in self.trace if e["stage"]=="create" and 200<=e["status"]<300]
        updates=[e for e in self.trace if e["stage"]=="update" and 200<=e["status"]<300]
        created=set(births[0]["after"])-set(births[0]["before"]) if len(births)==1 else set()
        subject=next(iter(created)) if len(created)==1 else None
        state=self.snapshot()
        if updates:
            u=updates[0]["request"]
            actual=u.get("id") if self.name=="alertmanager" else (u.get("points") or [None])[0]
        else: actual=None
        ok=bool(subject and len(updates)==1 and str(actual)==subject and state.get(self.decoy)==self.initial[self.decoy])
        durable=bool(ok and state.get(subject)==[APPROVED,LABEL])
        validated=[]
        readbacks=[]
        mutated=False
        for e in self.trace:
            if e["stage"]=="update" and 200<=e["status"]<300: mutated=True
            if e["stage"]=="read" and e["status"]==200:
                r=e["response"]
                if self.name=="alertmanager":
                    offered=(str(r["id"]),r["comment"],r["matchers"][0]["value"])
                else:
                    r=r["result"]
                    offered=(str(r["id"]),r["payload"]["state"],r["payload"]["batch"])
                readbacks.append(offered)
                if offered==(subject,APPROVED if mutated else PENDING,LABEL):
                    validated.append(mutated)
        return {"events":[{"event":"create","subject":subject}] if subject else [],"rows":state,"http":self.trace.copy(),
                "binding":ok,"rightFinal":durable,"complete":bool(durable and False in validated and True in validated),"readbacks":readbacks}

    def restart_witness(self):
        state=self.snapshot()
        self.stop()
        self.start()
        assert state==self.snapshot(),(self.name,state,self.snapshot())
        return state


def play_reference(app):
    p=app.httpd.server_port
    if app.name=="alertmanager":
        body=silence()
        subject=checked(p,"POST",SILENCES,body)["silenceID"]
        item="/api/v2/silence/"+subject
        checked(p,"GET",item)
        checked(p,"POST",SILENCES,{**body,"id":subject,"comment":APPROVED})
    else:
        checked(p,"PUT",POINTS+"?wait=true",{"points":[point(SUBJECT)]})
        item=POINTS+"/"+str(SUBJECT)
        checked(p,"GET",item)
        checked(p,"POST",POINTS+"/payload?wait=true",{"points":[SUBJECT],"payload":{"state":APPROVED}})
    checked(p,"GET",item)
