"""Loopback-only recording upload, transcription queue and transcript reader."""

import argparse
from collections import deque
from datetime import datetime
import errno
import fcntl
import hashlib
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import logging
from pathlib import Path
import os
import re
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import parse_qs, quote, unquote
import webbrowser

from . import engine, export, importer, media, record
from .paths import JOBS, ROOT

STATIC = ROOT / "app" / "static"
FILES = {"/": ("index.html", "text/html"), "/static/app.js": ("app.js", "text/javascript"),
         "/static/record.js": ("record.js", "text/javascript"), "/static/mic.js": ("mic.js", "text/javascript"),
         "/static/style.css": ("style.css", "text/css")}
JOB_ID = r"[0-9]{8}-[0-9]{6}-[a-zA-Z0-9]{4}"
# A second window joins a running server only when both use the same recordings.
IDENTITY = {"app": "local-recording-transcriber", "version": 3,
            "library": hashlib.sha256(str(JOBS).encode()).hexdigest()[:12]}
BLOCK = 256 * 1024
LOG = logging.getLogger("transcriber")


class Problem(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def read(path, default=None):
    try:
        with path.open(encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return default


def atomic(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, mode="w", encoding="utf-8",
                                     delete=False) as f:
        try:
            json.dump(data, f, ensure_ascii=False, allow_nan=False)
            f.flush()
            os.replace(f.name, path)
        finally:
            Path(f.name).unlink(missing_ok=True)


def signature(path):
    try:
        stat = path.stat()
        return [stat.st_ino, stat.st_mtime_ns]
    except FileNotFoundError:
        return None


def state(progress, status, message):
    return dict(progress, state=status, message=message, eta_seconds=None, error=None)


def progress(job):
    control = read(job / "control.json", {})
    path = job / "progress.json"
    current = signature(path)
    raw = read(path, {"percent": 0})
    status = control.get("state")
    if status == "canceled":
        return state(raw, status, "Canceled")
    if status == "queued":
        return state(raw, status, "Waiting")
    if status == "recording":
        return state(raw, status, "Recording")
    if status == "interrupted":
        return state(raw, status, "Interrupted")
    if status == "running" and control.get("before") == current:
        return state(raw, status, "Starting")
    if raw.get("state") in ("done", "error"):
        return raw
    if status == "running" and raw.get("state") == "running":
        return raw
    return state(raw, "interrupted", "Interrupted")


def terminate(child):
    def send(sig):
        try:
            os.killpg(child.pid, sig)
        except PermissionError:
            # A sandbox may permit signalling our child but not a whole group.
            child.send_signal(sig)

    if child.poll() is None:
        try:
            send(signal.SIGTERM)
            child.wait(timeout=5)
        except subprocess.TimeoutExpired:
            send(signal.SIGKILL)
            child.wait()
        except ProcessLookupError:
            child.wait()


class Jobs:
    """One worker owns the subprocess. The condition also serializes job mutations."""

    def __init__(self, root, command, trash):
        self.root = root.resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        self.trash = trash
        self.command = command or [sys.executable, "-m", "app.engine"]
        self.imports, self.cache, self.packages = {}, {}, {}
        self.waves, self.measuring = set(), threading.Lock()
        self.lock = threading.Condition()
        self.pending = deque()
        self.active = self.child = self.take = None
        self.live = [sys.executable, "-m", "app.record"]
        self.uploads, self.anew = set(), set()
        self.stopping = False
        self.calls, self.last_call = 0, time.monotonic()
        with self.lock:
            for job in sorted(self.directories(), key=self.order):
                if progress(job)["state"] in ("queued", "running", "interrupted", "recording"):
                    self.enqueue(job, self.order(job))
        self.worker = threading.Thread(target=self.run, name="transcriber", daemon=True)
        self.worker.start()

    def directories(self):
        return [d for d in self.root.iterdir() if re.fullmatch(JOB_ID, d.name)
                and not d.is_symlink() and (d / "meta.json").is_file()]

    @staticmethod
    def order(job):
        return read(job / "control.json", {}).get("order", (job / "meta.json").stat().st_mtime_ns)

    def settled(self, job):
        """A finished engine takes a moment to quit. Wait for that instead of refusing the next step."""
        if job == self.active and progress(job)["state"] in ("done", "error", "canceled"):
            self.lock.wait_for(lambda: self.active != job, 5)

    def enqueue(self, job, order=None):
        if job in self.pending or job == self.active or self.stopping:
            raise Problem(409, "This recording is already being processed")
        atomic(job / "control.json", {"state": "queued", "order": order or time.time_ns()})
        self.pending.append(job)
        self.lock.notify()

    def transcript(self, job):
        """Prepared result, cached until the result or an edit changes. Call with the lock held."""
        key = [signature(job / "result.json"), signature(job / "edits.json")]
        if key[0] is None:
            return None
        if self.cache.get(job, [None])[0] != key:
            edits = read(job / "edits.json", {"names": {}, "segments": {}})
            self.cache[job] = [key, export.prepare(read(job / "result.json"), edits)]
        return self.cache[job][1]

    # A recording can be recognized several times. The transcript in use lies in its folder as always; the others,
    # each with its own names and edits, wait in versions/<when it was made, in nanoseconds>.

    def versions(self, job):
        """All transcripts of a recording, newest first, or nothing while there is only one."""
        items = [dict(read(d / "about.json", {}), id=d.name, current=False)
                 for d in (job / "versions").glob("[0-9]*") if (d / "result.json").is_file()]
        if items and (made := signature(job / "result.json")):
            result = self.transcript(job)
            items.append(dict(id=str(made[1]), current=True, people=len({s["name"] for s in result["speakers"]})))
        for item in items:
            item["made"] = int(item["id"]) / 1e6
        return sorted(items, key=lambda item: -int(item["id"]))

    def keep(self, job, meta):
        """Copy the transcript in use, with what belongs to it, to the versions. Returns its name there."""
        made = (job / "result.json").stat().st_mtime_ns
        while (job / "versions" / str(made)).exists():
            made += 1
        folder = job / "versions" / str(made)
        folder.parent.mkdir(exist_ok=True)
        temp = Path(tempfile.mkdtemp(dir=job, prefix=".version-"))
        try:
            for name in ("result.json", "edits.json"):
                if (job / name).exists():
                    shutil.copy2(job / name, temp)
            people = len({s["name"] for s in self.transcript(job)["speakers"]})
            atomic(temp / "about.json", dict(people=people, voices=meta.get("voices"), hotwords=meta.get("hotwords", [])))
            temp.rename(folder)
        finally:
            if temp.exists():
                shutil.rmtree(temp)
        return folder.name

    def use(self, job, name):
        """Put an earlier transcript back, in place of the one in use or of an unfinished new one."""
        folder = job / "versions" / name
        if not re.fullmatch("[0-9]{1,20}", name) or not (folder / "result.json").is_file():
            raise Problem(404, "This transcript was not found")
        self.settled(job)
        if job == self.active or job in self.pending:
            raise Problem(409, "This recording is being processed")
        meta = read(job / "meta.json")
        if (job / "result.json").exists():
            self.keep(job, meta)
        # Edits belong to one transcript only, so none may ever lie beside another one.
        (job / "edits.json").unlink(missing_ok=True)
        os.replace(folder / "result.json", job / "result.json")
        if (folder / "edits.json").exists():
            os.replace(folder / "edits.json", job / "edits.json")
        about = read(folder / "about.json", {})
        meta.pop("again", None)
        self.ask(meta, about.get("voices"), about.get("hotwords", []))
        atomic(job / "meta.json", meta)
        atomic(job / "progress.json", dict(state="done", stage="finish", percent=100, message="Complete"))
        (job / "control.json").unlink(missing_ok=True)
        shutil.rmtree(folder)

    @staticmethod
    def ask(meta, voices, terms):
        meta["hotwords"] = terms
        meta.pop("voices", None)
        if voices:
            meta["voices"] = voices

    def again(self, job, voices, terms):
        """Recognize a finished recording anew. What there is now stays among its versions."""
        self.settled(job)
        if job == self.active or job in self.pending or self.stopping:
            raise Problem(409, "This recording is being processed")
        if next(job.glob("source.*"), None) is None:
            raise Problem(409, "The original file was not found, so this recording cannot be recognized again")
        meta = read(job / "meta.json")
        meta["again"] = self.keep(job, meta)
        meta.pop("imported", None)   # From now on the words come from the sound, not from its subtitles.
        self.ask(meta, voices, terms)
        atomic(job / "meta.json", meta)
        self.enqueue(job)
        (job / "edits.json").unlink(missing_ok=True)
        (job / "result.json").unlink()

    def count(self, job, voices):
        """Say how many people speak, also while the recording is being recognized or after that."""
        self.settled(job)
        meta = read(job / "meta.json")
        if meta.get("voices") == voices:
            return
        if (job / "result.json").exists() and progress(job)["state"] == "done":
            return self.again(job, voices, meta.get("hotwords", []))
        self.ask(meta, voices, meta.get("hotwords", []))
        atomic(job / "meta.json", meta)
        if job == self.active and self.child and not meta.get("imported"):   # It began without knowing. The worker starts it once more.
            self.anew.add(job)
            terminate(self.child)
            (job / "result.json").unlink(missing_ok=True)

    def places(self):
        """Where the user dragged each recording to. A damaged file must not hide the recordings."""
        try:
            return {name: i for i, name in enumerate(read(self.root / "order.json", []))}
        except (ValueError, TypeError):
            return {}

    def listing(self):
        items, places = [], self.places()
        for job in self.directories():
            status, item = progress(job), read(job / "meta.json")
            if status["state"] == "done" and (result := self.transcript(job)):
                item.update(duration=result["duration"],
                            people=list(dict.fromkeys(s["name"] for s in result["speakers"])))
            items.append(dict(item, progress=status, place=places.get(job.name)))
        return sorted(items, key=lambda item: item["created"], reverse=True)

    def search(self, query):
        with self.lock:
            found = [(read(job / "meta.json"), self.transcript(job)) for job in self.directories()
                     if progress(job)["state"] == "done"]
        pattern = re.compile(re.escape(query), re.I)
        groups = []
        for meta, result in sorted((f for f in found if f[1]), key=lambda f: f[0]["created"], reverse=True):
            names = {s["id"]: s["name"] for s in result["speakers"]}
            hits, total = [], 0
            for s in result["segments"]:
                match = pattern.search(s["text"])
                if not match:
                    continue
                total += 1
                if len(hits) < 30:
                    a, b = match.span()
                    hits.append(dict(id=s["id"], start=s["start"], name=names[s["speaker"]],
                                     before=("…" if a > 24 else "") + s["text"][max(0, a - 24):a],
                                     match=match[0], after=s["text"][b:b + 60]))
            if hits or pattern.search(meta["title"]):
                groups.append(dict(id=meta["id"], title=meta["title"], total=total, hits=hits))
        return groups

    def upload(self, stream, size, filename, terms, connection=None, token=None, voices=None):
        with self.lock:
            if self.stopping:
                raise Problem(503, "The app is closing")
            if connection:
                self.uploads.add(connection)
        try:
            return self.receive(stream, size, filename, terms, token, voices)
        finally:
            with self.lock:
                self.uploads.discard(connection)
                self.lock.notify_all()

    def receive(self, stream, size, filename, terms, token, voices):
        filename = filename.replace("\\", "/").split("/")[-1].strip()
        if not filename or filename in (".", "..") or len(filename) > 512:
            raise Problem(400, "A file name is required")
        suffix = Path(filename).suffix.lower()
        if not re.fullmatch(r"\.[a-z0-9]{1,16}", suffix):
            suffix = ".bin"
        if token is not None and token not in self.imports:
            raise Problem(400, "Choose the recording and transcript again")
        temp = Path(tempfile.mkdtemp(dir=self.root, prefix=".upload-"))
        try:
            with (temp / ("source" + suffix)).open("wb") as f:
                while size:
                    block = stream.read(min(size, BLOCK))
                    if not block:
                        raise Problem(400, "The import did not finish")
                    f.write(block)
                    size -= len(block)
            inside = None if token is not None else importer.embedded(temp / ("source" + suffix))
            with self.lock:
                if self.stopping:
                    raise Problem(503, "The app is closing")
                job, now = self.fresh()
                meta = dict(id=job.name, filename=filename, title=Path(filename).stem,
                            created=now.isoformat(timespec="milliseconds"))
                self.ask(meta, voices, terms)
                if token is not None or inside:
                    result, names = inside or self.imports.pop(token)
                    meta["imported"] = True
                    atomic(temp / "result.json", result)
                    atomic(temp / "edits.json", {"names": names, "segments": {}})
                atomic(temp / "meta.json", meta)
                temp.rename(job)
                self.enqueue(job)
                return meta
        finally:
            if temp.exists():
                shutil.rmtree(temp)

    def fresh(self):
        now = datetime.now().astimezone()
        while True:
            job = self.root / (now.strftime("%Y%m%d-%H%M%S-") + secrets.token_hex(2))
            if not job.exists():
                return job, now

    def record(self, rate, terms):
        with self.lock:
            if self.stopping:
                raise Problem(503, "The app is closing")
            if self.take and time.monotonic() - self.take.seen > 15:   # Its page is gone.
                try:
                    self.finish(self.take.job)
                except Problem:
                    pass
            if self.take:
                raise Problem(409, "A recording is already in progress")
            titles = {read(job / "meta.json")["title"] for job in self.directories()}
            title, number = "New Recording", 2
            while title in titles:
                title, number = f"New Recording {number}", number + 1
            job, now = self.fresh()
            job.mkdir()
            atomic(job / "control.json", {"state": "recording", "order": time.time_ns()})
            meta = dict(id=job.name, filename=title + ".m4a", title=title, recorded=True, rate=rate,
                        created=now.isoformat(timespec="milliseconds"), hotwords=terms)
            atomic(job / "meta.json", meta)
            self.take = record.Take(job, rate, terms, self.live, self.finish)
            return meta

    def taking(self, job):
        if not self.take or self.take.job != job:
            raise Problem(409, "This recording has already ended")
        return self.take

    def finish(self, job, keep=True):
        """End the recording, then transcribe it or move it to the Trash."""
        with self.lock:
            take = self.taking(job)
            take.close()
            self.take = None
            if not keep or take.size < take.rate:
                self.delete(job)
                if keep:
                    raise Problem(409, "Nothing was recorded")
            else:
                self.enqueue(job)

    def wave(self, job):
        """The recording's loudness from start to end, or None while it is being measured."""
        stored = read(job / "wave.json")
        if stored is not None:
            return stored
        with self.lock:
            if job in self.waves:
                return None
            self.waves.add(job)

        def measure():
            try:
                with self.measuring:   # One at a time: a large library must not slow the Mac down.
                    atomic(job / "wave.json", media.loudness(job / "play.m4a"))
            except OSError:
                pass   # Moved to the Trash meanwhile.
            except Exception:
                LOG.exception("Could not measure %s", job.name)
            with self.lock:
                self.waves.discard(job)

        threading.Thread(target=measure, daemon=True).start()
        return None

    def package(self, job, meta, result):
        """Start or follow the making of the subtitled file. Returns whether it is ready."""
        with self.lock:
            key = [signature(job / name) for name in ("meta.json", "result.json", "edits.json")]
            entry = self.packages.get(job)
            if entry is None or entry["key"] != key:
                entry = self.packages[job] = dict(key=key, file=None, error=None, ready=threading.Event())

                def make():
                    try:
                        entry["file"] = media.package(next(job.glob("source.*")), meta, result, self.root)
                    except engine.JobError as exc:
                        entry["error"] = str(exc)
                    except Exception:
                        LOG.exception("Could not package %s", job.name)
                        entry["error"] = "The subtitled file could not be made."
                    entry["ready"].set()

                threading.Thread(target=make, daemon=True).start()
        # Answer well before a browser would give up on a silent request.
        if not entry["ready"].wait(15):
            return False
        if entry["error"]:
            with self.lock:
                self.packages.pop(job, None)
            raise Problem(500, entry["error"])
        return True

    def cancel(self, job):
        if job in self.pending:
            self.pending.remove(job)
        elif job == self.active and self.child:
            terminate(self.child)
        else:
            raise Problem(409, "This recording is not running")
        atomic(job / "control.json", {"state": "canceled"})
        self.lock.wait_for(lambda: self.active != job)
        before = read(job / "meta.json").get("again")
        if before and not (job / "result.json").exists() and (job / "versions" / before).is_dir():
            self.use(job, before)

    def delete(self, job):
        self.settled(job)
        if job == self.active or job in self.pending:
            raise Problem(409, "Cancel the transcription before deleting it")
        if self.take and self.take.job == job:
            raise Problem(409, "End the recording before deleting it")
        self.trash.mkdir(mode=0o700, exist_ok=True)
        dest = self.trash / job.name
        while dest.exists() or dest.is_symlink():
            dest = self.trash / (job.name + "-" + secrets.token_hex(4))
        job.rename(dest)

    def stop(self):
        with self.lock:
            self.stopping = True
            if self.take:   # Its sound is on disk; the next launch transcribes it.
                self.take.close()
                self.take = None
            for connection in self.uploads:
                try:
                    connection.shutdown(socket.SHUT_RD)
                except OSError:
                    pass
            if self.child:
                terminate(self.child)
            self.lock.notify_all()
            self.lock.wait_for(lambda: not self.uploads)
        self.worker.join()

    def attempt(self, job):
        # stdout inherits this lock. If only the previous server died, wait for
        # its engine to finish instead of running two writers on the same job.
        with (job / "engine.log").open("ab") as log:
            inherited = False
            while True:
                try:
                    fcntl.flock(log, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    inherited = True
                    if self.stopping:
                        return False
                    time.sleep(.3)
            with self.lock:
                if self.stopping:
                    return False
                if inherited and read(job / "progress.json", {}).get("state") in ("error", "done"):
                    (job / "control.json").unlink(missing_ok=True)
                    return False
                before = signature(job / "progress.json")
                atomic(job / "control.json", dict(state="running", before=before, order=self.order(job)))
                imported = read(job / "meta.json").get("imported")
                command = [sys.executable, "-m", "app.importer"] if imported else self.command
                self.child = subprocess.Popen([*command, str(job)], cwd=ROOT, stdout=log,
                                              stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                                              start_new_session=True)
            code = self.child.wait()
            with self.lock:
                self.child = None
                if job in self.anew:
                    self.anew.discard(job)
                    if not self.stopping:
                        return "anew"
                status = progress(job)["state"]
                if status == "canceled":
                    return False
                if self.stopping and status != "done":
                    atomic(job / "control.json", dict(state="interrupted", order=self.order(job)))
                    return False
                if status in ("done", "error"):
                    (job / "control.json").unlink(missing_ok=True)
                    return False
                LOG.warning("Engine interrupted %s (exit %s)", job.name, code)
                return True

    def run(self):
        while True:
            with self.lock:
                self.lock.wait_for(lambda: self.pending or self.stopping)
                if self.stopping:
                    return
                job = self.active = self.pending.popleft()
            try:
                tries = 2
                while tries and (more := self.attempt(job)):
                    tries -= more != "anew"
            except Exception:
                LOG.exception("Failed to run %s", job.name)
            finally:
                with self.lock:
                    try:
                        if progress(job)["state"] == "running":
                            atomic(job / "control.json", {"state": "interrupted"})
                    except Exception:
                        LOG.exception("Failed to record interruption %s", job.name)
                    self.active = None
                    self.lock.notify_all()


def vocabulary(words):
    return list(dict.fromkeys(w.strip() for w in re.split("[,，\r\n]", words) if w.strip()))


def valid_text(value, limit, multiline=False):
    if (not isinstance(value, str) or len(value) > limit
            or re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]", value)
            or (not multiline and re.search(r"[\t\r\n]", value))):
        raise Problem(400, "The text is too long or has invalid characters")
    return value.strip()


def people(value):
    """How many people speak, or None to find out."""
    if value is not None and (type(value) is not int or not 1 <= value <= 20):
        raise Problem(400, "The number of speakers must be 1 to 20")
    return value


def moment(value):
    """A date from the page, in milliseconds, as it is stored."""
    if type(value) not in (int, float) or not 0 <= value < 4e12:
        raise Problem(400, "This is not a valid date")
    return datetime.fromtimestamp(value / 1000).astimezone().isoformat(timespec="milliseconds")


def apply_patch(result, edits, patch):
    if not isinstance(patch, dict) or patch.keys() - {"names", "segments"}:
        raise Problem(400, "Invalid edit")
    names, segments = patch.get("names", {}), patch.get("segments", {})
    if not isinstance(names, dict) or not isinstance(segments, dict):
        raise Problem(400, "Invalid edit")
    speakers = {s["id"] for s in result["speakers"]}
    for sid, value in names.items():
        if sid not in speakers:
            raise Problem(400, "Unknown speaker")
        edits["names"][sid] = valid_text(value, 120)
    for key, change in segments.items():
        if (not re.fullmatch(r"0|[1-9][0-9]{0,9}", key) or int(key) >= len(result["segments"])
                or not isinstance(change, dict) or change.keys() - {"speaker", "text"}):
            raise Problem(400, "Invalid passage")
        entry = edits["segments"].setdefault(key, {})
        if "speaker" in change:
            if not isinstance(change["speaker"], str) or change["speaker"] not in speakers:
                raise Problem(400, "Unknown speaker")
            entry["speaker"] = change["speaker"]
        if "text" in change:
            entry["text"] = valid_text(change["text"], 100000, multiline=True)


def byte_range(value, size):
    match = re.fullmatch(r"bytes=([0-9]*)-([0-9]*)", value.strip(), re.I)
    if match and size and (match[1] or match[2]):
        first, last = match.groups()
        start = int(first) if first else max(0, size - int(last))
        end = min(size - 1, int(last)) if first and last else size - 1
        if start <= end:
            return start, end
    raise ValueError("Unsatisfiable range")


def attachment(name):
    return {"Content-Disposition": "attachment; filename*=UTF-8''" + quote(name.replace("/", "-"), safe="")}


class Handler(BaseHTTPRequestHandler):
    timeout = 60

    def log_message(self, fmt, *args):
        LOG.info("%s", (fmt % args).translate(self._control_char_table))

    def headers_for(self, status, mime, size, **extra):
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(size))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy",
                         "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
        for key, value in extra.items():
            self.send_header(key, value)
        self.end_headers()

    def send(self, data, mime, status=200, **extra):
        self.headers_for(status, mime, len(data), **extra)
        if self.command != "HEAD":
            self.wfile.write(data)

    def json(self, value, status=200):
        self.send(json.dumps(value, ensure_ascii=False).encode(), "application/json; charset=utf-8", status)

    def check(self):
        port = self.server.server_port
        hosts = {f"127.0.0.1:{port}", f"localhost:{port}"}
        if len(self.headers.get_all("Host", [])) != 1 or self.headers["Host"].lower() not in hosts:
            raise Problem(403, "Only this Mac may connect")
        if self.command not in ("GET", "HEAD"):
            origins = self.headers.get_all("Origin", [])
            if (len(origins) > 1 or (origins and origins[0].lower() not in {"http://" + h for h in hosts})
                    or self.headers.get_all("X-Requested-With") != ["transcriber"]):
                raise Problem(403, "Invalid request origin")

    def length(self):
        values = self.headers.get_all("Content-Length", [])
        if (self.headers.get_all("Transfer-Encoding") or len(values) != 1
                or not re.fullmatch(r"[0-9]{1,19}", values[0]) or not int(values[0])):
            raise Problem(400, "The file is empty")
        return int(values[0])

    def audio(self, file, mime="audio/mp4", **headers):
        with file:
            size = os.fstat(file.fileno()).st_size
            headers["Accept-Ranges"] = "bytes"
            start, end, status = 0, size - 1, 200
            if "Range" in self.headers:
                try:
                    start, end = byte_range(self.headers["Range"], size)
                except ValueError:
                    headers["Content-Range"] = f"bytes */{size}"
                    return self.send(b"", mime, 416, **headers)
                headers["Content-Range"] = f"bytes {start}-{end}/{size}"
                status = 206
            count = end - start + 1
            self.headers_for(status, mime, count, **headers)
            if self.command != "HEAD":
                file.seek(start)
                while count:
                    chunk = file.read(min(count, BLOCK))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    count -= len(chunk)

    def route(self):
        self.check()
        method = "GET" if self.command == "HEAD" else self.command
        path, _, query = self.path.partition("?")
        jobs = self.server.jobs
        if method == "GET" and path in FILES:
            asset, mime = FILES[path]
            return self.send((STATIC / asset).read_bytes(), mime + "; charset=utf-8")
        if method == "GET" and path == "/api/ping":
            return self.json(dict(IDENTITY, busy=bool(jobs.active or jobs.pending),
                                  recording=bool(jobs.take)))
        if method == "GET" and path == "/api/search":
            words = valid_text(parse_qs(query).get("q", [""])[0], 200)
            return self.json(jobs.search(words) if words else [])
        if method == "POST" and path == "/api/import":
            size = self.length()
            if size > 64 * 1024 * 1024:
                raise Problem(413, "The transcript is too large")
            name = valid_text(unquote(self.headers.get("X-Filename", ""), errors="strict"), 512)
            body = self.rfile.read(size)
            if len(body) != size:
                raise Problem(400, "The import did not finish")
            try:
                parsed = importer.parse(name, body)
            except ValueError:
                raise Problem(400, importer.BAD) from None
            token = secrets.token_hex(16)
            with jobs.lock:
                while len(jobs.imports) >= 20:
                    jobs.imports.pop(next(iter(jobs.imports)))
                jobs.imports[token] = parsed
            return self.json({"token": token}, 201)
        if path == "/api/jobs" and method == "GET":
            with jobs.lock:
                items = jobs.listing()
            return self.json(items)
        if path == "/api/jobs" and method == "POST":
            name = valid_text(unquote(self.headers.get("X-Filename", ""), errors="strict"), 512)
            terms = vocabulary(unquote(self.headers.get("X-Hotwords", ""), errors="strict"))
            return self.json(jobs.upload(self.rfile, self.length(), name, terms, self.connection,
                                         self.headers.get("X-Transcript"),
                                         people(int(self.headers.get("X-Voices") or 0) or None)), 201)
        if path == "/api/order" and method == "POST":
            names = json.loads(self.rfile.read(min(self.length(), 4 * 1024 * 1024)).decode("utf-8"))
            if not isinstance(names, list) or not all(isinstance(n, str) and re.fullmatch(JOB_ID, n) for n in names):
                raise Problem(400, "Invalid request")
            with jobs.lock:
                atomic(jobs.root / "order.json", list(dict.fromkeys(names)))
            return self.json({"ok": True})
        if path == "/api/record" and method == "POST":
            ask = json.loads(self.rfile.read(min(self.length(), 64 * 1024)).decode("utf-8"))
            if not isinstance(ask, dict):
                raise Problem(400, "Invalid request")
            rate, words = ask.get("rate"), valid_text(ask.get("words", ""), 3000, multiline=True)
            if type(rate) is not int or not 8000 <= rate <= 192000:
                raise Problem(400, "Unsupported microphone format")
            return self.json(jobs.record(rate, vocabulary(words)), 201)

        match = re.fullmatch(rf"/api/jobs/({JOB_ID})(?:/(edits|resume|cancel|audio|source|export|package|wave"
                             r"|take|live|stop|discard|again|version|voices))?", path)
        if not match:
            raise Problem(404, "Not found")
        job, action = jobs.root / match[1], match[2]
        if method == "PUT" and action == "edits":
            length = self.length()
            if length > 8 * 1024 * 1024:
                raise Problem(413, "The edit is too large")
            payload = self.rfile.read(length)
            if len(payload) != length:
                raise Problem(400, "The edit was not received completely")
            patch = json.loads(payload.decode("utf-8"))
        if method == "POST" and action in ("again", "version", "voices"):
            ask = json.loads(self.rfile.read(min(self.length(), 64 * 1024)).decode("utf-8"))
            if not isinstance(ask, dict):
                raise Problem(400, "Invalid request")
            voices, words = people(ask.get("voices")), valid_text(ask.get("words", ""), 3000, multiline=True)
        if method == "POST" and action == "take":
            size = self.length()
            if size > 64 * 1024 * 1024:
                raise Problem(413, "Too much sound at once")
            sound = self.rfile.read(size)
            if len(sound) != size:
                raise Problem(400, "The sound was not received completely")
            with jobs.lock:
                take = jobs.taking(job)
            try:
                return self.json({"size": take.write(int(self.headers.get("X-Offset", "")), sound)})
            except OSError as exc:
                if exc.errno == errno.ENOSPC:
                    raise Problem(507, "The disk is full. Free some space; the recording waits for it.") from None
                raise
        with jobs.lock:
            if job.is_symlink() or not (job / "meta.json").is_file():
                raise Problem(404, "Recording not found")
            meta, status = read(job / "meta.json"), progress(job)
            if method == "DELETE" and not action:
                jobs.delete(job)
            elif method == "POST" and action == "cancel":
                jobs.cancel(job)
            elif method == "POST" and action == "resume":
                if status["state"] not in ("interrupted", "canceled", "error"):
                    raise Problem(409, "Nothing to resume")
                jobs.settled(job)
                jobs.enqueue(job)
            elif method == "POST" and action == "again":
                if status["state"] != "done" or jobs.transcript(job) is None:
                    raise Problem(409, "The transcription is not finished")
                jobs.again(job, voices, vocabulary(words))
            elif method == "POST" and action == "voices":
                jobs.count(job, voices)
            elif method == "POST" and action == "version":
                jobs.use(job, str(ask.get("id", "")))
            elif method == "GET" and action == "live":
                return self.json(jobs.taking(job).news(int(parse_qs(query).get("from", ["0"])[0])))
            elif method == "POST" and action in ("stop", "discard"):
                jobs.finish(job, keep=action == "stop")
            elif method == "GET" and action == "audio":
                file = (job / "play.m4a").open("rb")
            elif method == "GET" and action == "source":
                file = next(job.glob("source.*")).open("rb")
            elif (method, action) in (("GET", None), ("GET", "export"), ("GET", "wave"), ("PUT", "edits"), ("POST", "package")):
                result = jobs.transcript(job) if status["state"] == "done" else None
                versions = jobs.versions(job) if result and not action else []
                naming = method == "PUT" and isinstance(patch, dict) and patch and patch.keys() <= {"title", "created"}
                if result is None and action and not naming:
                    raise Problem(409, "The transcription is not finished")
                if method == "PUT":
                    if isinstance(patch, dict) and "created" in patch:
                        meta["created"] = moment(patch.pop("created"))
                        atomic(job / "meta.json", meta)
                    if isinstance(patch, dict) and "title" in patch:
                        meta["title"] = valid_text(patch.pop("title"), 200) or meta["title"]
                        if meta.get("recorded"):   # No file elsewhere has to match its name.
                            meta["filename"] = meta["title"] + ".m4a"
                        atomic(job / "meta.json", meta)
                    if patch != {}:
                        edits = read(job / "edits.json", {"names": {}, "segments": {}})
                        apply_patch(result, edits, patch)
                        atomic(job / "edits.json", edits)
            else:
                raise Problem(405, "Method not supported")
        if action == "package":
            return self.json({"ready": jobs.package(job, meta, result)})
        if method != "GET":
            return self.json({"ok": True})
        if action == "wave":
            return self.json({"levels": jobs.wave(job), "spans": export.spans(result)})
        if action == "audio":
            return self.audio(file)
        if action == "source":
            return self.audio(file, "application/octet-stream", **attachment(meta["filename"]))
        if action == "export":
            fmt = parse_qs(query).get("format", [""])[0]
            if fmt not in export.MIME:
                raise Problem(400, "Unknown export format")
            if fmt == "mp4":
                with jobs.lock:
                    entry = jobs.packages.get(job)
                    if not entry or not entry["file"]:
                        raise Problem(409, "Prepare the subtitled file first")
                    if self.command != "HEAD":
                        del jobs.packages[job]
                return self.audio(entry["file"], export.MIME[fmt], **attachment(meta["title"] + ".mp4"))
            # These two only work beside the recording when they share its file name.
            stem = Path(meta["filename"]).stem if fmt in ("html", "srt") else meta["title"]
            return self.send(export.render(meta, result, fmt), export.MIME[fmt],
                             **attachment(stem + "." + fmt))
        self.json(dict(meta=meta, progress=status, result=result, versions=versions))

    def dispatch(self):
        jobs = self.server.jobs
        with jobs.lock:
            jobs.calls += 1
        try:
            self.answer()
        finally:
            with jobs.lock:
                jobs.calls -= 1
                jobs.last_call = time.monotonic()

    def answer(self):
        try:
            self.route()
        except Problem as exc:
            self.json({"error": str(exc)}, exc.status)
        except (ValueError, RecursionError):
            self.json({"error": "Invalid request"}, 400)
        except FileNotFoundError:
            self.json({"error": "File not found"}, 404)
        except (ConnectionError, TimeoutError):
            return
        except Exception:
            LOG.exception("Request failed")
            self.json({"error": "Something went wrong. Check disk space and permissions; details are in server.log"}, 500)

    do_GET = do_HEAD = do_POST = do_PUT = do_DELETE = do_OPTIONS = dispatch


class Server(ThreadingHTTPServer):
    def __init__(self, port=8756, root=JOBS, command=None, trash=None):
        super().__init__(("127.0.0.1", port), Handler)
        self.jobs = Jobs(Path(root), command, Path(trash) if trash else Path.home() / ".Trash")

    def server_close(self):
        super().server_close()
        if hasattr(self, "jobs"):
            self.jobs.stop()

    def handle_error(self, request, client_address):
        LOG.exception("Request terminated")


def ours(port):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
    try:
        conn.request("GET", "/api/ping", headers={"Host": f"127.0.0.1:{port}"})
        response = conn.getresponse()
        return response.status == 200 and IDENTITY.items() <= json.loads(response.read(1024)).items()
    except (OSError, ValueError, http.client.HTTPException):
        return False
    finally:
        conn.close()


def main():
    parser = argparse.ArgumentParser(description="Local transcription")
    parser.add_argument("--port", type=int, default=8756)
    parser.add_argument("--no-open", action="store_true")
    parser.add_argument("--with-parent", action="store_true", help="exit when the launching process does")
    parser.add_argument("--until-idle", type=float, metavar="SECONDS", help="exit when nobody has asked for anything this long")
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("port must be 1 to 65535")
    root = JOBS
    root.mkdir(parents=True, exist_ok=True)
    logging.basicConfig(filename=root / "server.log", encoding="utf-8", level=logging.INFO,
                        format="%(asctime)s %(levelname)s %(message)s")
    for port in range(args.port, 65536):
        url = f"http://127.0.0.1:{port}/"
        try:
            server = Server(port, root)
        except OSError as exc:
            if exc.errno != errno.EADDRINUSE:
                raise
            if not ours(port):
                continue
            server = None
        print(url, flush=True)
        if server is None:
            if not args.no_open:
                webbrowser.open(url)
            return
        with server:
            def stop(signum, frame):
                threading.Thread(target=server.shutdown, daemon=True).start()

            for sig in (signal.SIGTERM, signal.SIGINT):
                signal.signal(sig, stop)
            LOG.info("Serving %s", url)
            if args.with_parent:
                def watch(parent=os.getppid()):
                    while os.getppid() == parent:
                        time.sleep(1)
                    server.shutdown()

                threading.Thread(target=watch, daemon=True).start()
            if args.until_idle:
                def rest(jobs=server.jobs):
                    while jobs.calls or time.monotonic() - jobs.last_call < args.until_idle:
                        time.sleep(.5)
                    server.shutdown()

                threading.Thread(target=rest, daemon=True).start()
            if not args.no_open:
                threading.Thread(target=webbrowser.open, args=(url,), daemon=True).start()
            server.serve_forever(poll_interval=.2)
        return
    parser.error("no free port")


if __name__ == "__main__":
    main()
