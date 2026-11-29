"""Loopback native application launcher. Uses the released apps and their real persistence."""
import os
import socket
import sys
from pathlib import Path

app_name, database, ready = sys.argv[1:]
if app_name == "datasette":
    import uvicorn
    from datasette.app import Datasette

    ds = Datasette([database], config={"permissions": {"insert-row": True, "update-row": True}})
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    sock.listen(128)
    Path(ready).write_text(str(sock.getsockname()[1]))
    uvicorn.Server(uvicorn.Config(ds.app(), log_level="error", access_log=False)).run(sockets=[sock])
elif app_name == "mlflow":
    os.environ["_MLFLOW_SERVER_FILE_STORE"] = "sqlite:///" + database
    os.environ["_MLFLOW_SERVER_ARTIFACT_ROOT"] = "./artifacts"
    os.environ["MLFLOW_ENABLE_ARTIFACTS_PROGRESS_BAR"] = "false"
    from mlflow.server import app
    from werkzeug.serving import make_server

    server = make_server("127.0.0.1", 0, app, threaded=True)
    Path(ready).write_text(str(server.server_port))
    server.serve_forever()
else:
    raise ValueError(app_name)
