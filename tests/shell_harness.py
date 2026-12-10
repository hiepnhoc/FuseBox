"""Runs the install and deploy shell scripts in tests, away from the real machine.

A script under test sees only a folder of stand-in commands and the shell's own tools, so
it cannot reach flyctl, systemctl or a Fusebox that happens to be installed here. On
Windows the shell is Git's bash; `C:\\Windows\\System32\\bash.exe` starts WSL and is not it.
"""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import os
import shutil
import stat
import subprocess
import sys
import threading

ROOT = Path(__file__).resolve().parents[1]


def find_bash():
    """Git's bash on Windows, the system's elsewhere; None when there is none."""
    if sys.platform != "win32":
        return shutil.which("bash")
    candidates = [os.environ.get("GIT_BASH")]
    git = shutil.which("git")
    if git:
        # <Git>/cmd/git.exe or <Git>/mingw64/bin/git.exe; bash is <Git>/usr/bin/bash.exe.
        for up in (1, 2):
            candidates.append(str(Path(git).resolve().parents[up] / "usr" / "bin" / "bash.exe"))
    candidates.append(r"C:\Program Files\Git\usr\bin\bash.exe")
    found = shutil.which("bash")
    if found and "system32" not in found.lower():
        candidates.insert(0, found)
    for c in candidates:
        if c and Path(c).is_file():
            return c
    return None


BASH = find_bash()


def posix(path):
    """A path both bash and native Windows programs accept (C:/Users/...)."""
    return Path(path).as_posix()


def tool_dirs(with_curl=False):
    """The folders holding the shell's own tools (and curl, when a test really downloads)."""
    dirs = [str(Path(BASH).parent)]
    if sys.platform != "win32":
        dirs += ["/usr/bin", "/bin"]
    if with_curl:
        curl = None
        if sys.platform == "win32":
            bundled = Path(BASH).parents[2] / "mingw64" / "bin" / "curl.exe"
            curl = str(bundled) if bundled.is_file() else None
        curl = curl or shutil.which("curl")
        if curl:
            dirs.append(str(Path(curl).parent))
    seen = []
    for d in dirs:
        if d not in seen:
            seen.append(d)
    return seen


def write_stub(folder, name, body):
    """A stand-in command: a bash script named `name`, first on the script's PATH."""
    path = Path(folder) / name
    path.write_bytes(("#!/usr/bin/env bash\n" + body).encode("utf-8"))
    path.chmod(path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    return path


def run(script, args=(), env=None, stubs=None, with_curl=False, shell_name="bash", cwd=None):
    """Runs `script` under bash (or sh) with a closed PATH and only the given environment."""
    path = ([str(stubs)] if stubs else []) + tool_dirs(with_curl)
    full = {"PATH": os.pathsep.join(path), "LC_ALL": "C", "TERM": "dumb"}
    for keep in ("SYSTEMROOT", "TEMP", "TMP", "TMPDIR"):
        if keep in os.environ:
            full[keep] = os.environ[keep]
    full.update({k: str(v) for k, v in (env or {}).items()})
    shell = BASH if shell_name == "bash" else str(Path(BASH).parent / ("sh.exe" if sys.platform == "win32" else "sh"))
    if not Path(shell).exists():
        shell = BASH
    return subprocess.run(
        [shell, posix(script), *args],
        env=full,
        cwd=str(cwd) if cwd else None,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=120,
    )


class LocalServer:
    """Serves files from memory on a local port, as a release host an installer downloads from.

    `/healthz` stands for the installed Fusebox: it answers 200 while `up_flag` exists.
    """

    def __init__(self, up_flag=None):
        self.files = {}
        self.requests = []
        server = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                server.requests.append(self.path)
                if self.path == "/healthz":
                    body, status = (b"ok", 200) if up_flag is not None and up_flag.exists() else (b"down", 503)
                elif self.path in server.files:
                    body, status = server.files[self.path], 200
                else:
                    body, status = b"not found", 404
                self.send_response(status)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        self.http = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.http.server_address[1]
        self.url = f"http://127.0.0.1:{self.port}"
        threading.Thread(target=self.http.serve_forever, daemon=True).start()

    def close(self):
        self.http.shutdown()
        self.http.server_close()
