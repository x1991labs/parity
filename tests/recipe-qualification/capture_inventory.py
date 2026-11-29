"""Recreate each exposed demonstration, then save its actual designated inventory exchange."""
import argparse
import json
from pathlib import Path
import tempfile
from urllib.parse import urlencode, urlsplit
from native import APPS, App, exchange, play_reference

parser=argparse.ArgumentParser()
parser.add_argument("output",type=Path)
args=parser.parse_args()
args.output.mkdir(parents=True,exist_ok=True)
here=Path(__file__).resolve().parent
for name in APPS:
    recorded=json.loads((here/"evidence/recordings"/(name+".har")).read_text())["log"]["entries"]
    original=urlsplit(recorded[0]["request"]["url"])
    with tempfile.TemporaryDirectory() as td:
        app=App(name,Path(td)/name,103,proxy_port=original.port)
        try:
            play_reference(app)
            assert app.observe()["complete"]
            for old, now in zip(recorded,app.trace):
                assert old["request"]["url"]==app.origin+now["path"]
                assert old["request"]["method"]==now["method"] and old["response"]["status"]==now["status"]
            ctx=json.loads((here/"contexts"/(name+".json")).read_text())["complete_item_views"][0]["request"]
            route=ctx["path"]+(("?"+urlencode([tuple(pair) for pair in ctx["query"]])) if ctx["query"] else "")
            body=ctx.get("body")
            text=json.dumps(body) if body is not None else None
            status,mime,raw=exchange(app.server.server_port,ctx["method"],route,text,{"content-type":"application/json"} if text else {})
            result=json.loads(raw)
            assert status==200
            if name=="datasette":
                assert result["next"] is None and result["truncated"] is False and any(r["id"]==104 and r["disposition"]=="approved" for r in result["rows"])
            else:
                assert "next_page_token" not in result and any(r["experiment_id"]=="104" and r["name"]=="QF-approved-sunset" for r in result["experiments"])
            req={"method":ctx["method"],"url":app.origin+route,"headers":[],"queryString":[{"name":k,"value":v} for k,v in ctx["query"]]}
            if text: req["postData"]={"mimeType":"application/json","text":text}
            entry={"request":req,"response":{"status":status,"headers":[],"content":{"mimeType":mime.split(";")[0],"text":raw.decode()}}}
            (args.output/(name+".har")).write_text(json.dumps({"log":{"version":"1.2","creator":{"name":"native-inventory","version":"1"},"entries":[entry]}},indent=2)+"\n")
        finally:
            app.close()
