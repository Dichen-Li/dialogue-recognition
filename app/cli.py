"""Command line: transcribe recordings with the app's library and save files beside them."""

import argparse
import filecmp
import http.client
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import time
from urllib.parse import quote

from . import engine, export, media
from .paths import JOBS, ROOT

AUDIO = {".m4a", ".mp3", ".wav", ".flac", ".aac", ".aif", ".aiff", ".caf", ".ogg", ".opus", ".wma", ".amr"}
VIDEO = {".mp4", ".mov", ".mkv", ".webm", ".m4v"}
ABOUT = "Transcribe recordings on this Mac and save each one as an MP4 with subtitles, next to the original."
NOTES = """examples:
  dialogue meeting.m4a
  dialogue ~/Recordings                          every recording in a folder
  dialogue meeting.m4a --format srt,docx         other formats
  dialogue interview.m4a --speakers 2            when you know how many people speak
  dialogue *.m4a --output ~/Desktop --words "MLX, Qwen"

Recordings also appear in the app. After naming the speakers there, run the same command
with --overwrite to save the files again; nothing is transcribed twice."""


class Failure(Exception):
    pass


class Client:
    def __init__(self, port):
        self.port = port

    def call(self, method, path, body=None, headers=None, save=None):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=600)
        try:
            connection.request(method, "/api/jobs" + path, body, {"X-Requested-With": "transcriber", **(headers or {})})
            response = connection.getresponse()
            if save and response.status == 200:
                while block := response.read(1 << 20):
                    save.write(block)
                return None
            reply = json.loads(response.read())
            if response.status >= 400:
                raise Failure(reply.get("error", "Something went wrong"))
            return reply
        except (OSError, ValueError, http.client.HTTPException):
            raise Failure("The app stopped answering. Run the command again; finished work is kept.") from None
        finally:
            connection.close()


def collect(paths):
    """Files as given; from a folder, every recording that is not already one of our exports."""
    files = []
    for path in map(Path, paths):
        if path.is_dir():
            files += [p for p in sorted(path.iterdir()) if p.is_file() and not p.name.startswith(".")
                      and p.suffix.lower() in AUDIO | VIDEO and media.snapshot(p) is None]
        elif path.is_file():
            files.append(path)
        else:
            raise Failure(f"Not found: {path}")
    if not files:
        raise Failure("No recordings found")
    return list(dict.fromkeys(p.resolve() for p in files))


def target(source, folder, fmt):
    out = (folder or source.parent) / f"{source.stem}.{fmt}"
    return out.with_name(f"{source.stem} subtitled.{fmt}") if out == source else out


def known(client, source, jobs):
    """The same recording already in the library, with any names and corrections made in the app."""
    for item in client.call("GET", ""):
        if item["progress"]["state"] in ("done", "running", "queued"):
            saved = next((jobs / item["id"]).glob("source.*"), None)
            if saved and saved.stat().st_size == source.stat().st_size and filecmp.cmp(saved, source, shallow=False):
                return item["id"]
    return None


def clock(seconds):
    if seconds is None:
        return "-:--"
    minutes, seconds = divmod(max(0, round(seconds)), 60)
    return f"{minutes // 60}:{minutes % 60:02}:{seconds:02}" if minutes >= 60 else f"{minutes}:{seconds:02}"


def bar(percent, message, seconds=None, columns=80, color=False):
    """One terminal line in the style of pip and uv, short enough never to wrap."""
    percent = max(0, min(100, percent or 0))
    size = max(10, min(40, columns - 48))
    halves = int(size * 2 * percent / 100)
    done = "━" * (halves // 2) + "╸" * (halves % 2)
    rest = ("━" if color else " ") * (size - len(done))
    # The engine's own estimate is dropped: the clock already shows the time left.
    text = f" {int(percent):3}% {clock(seconds):>5}  {message.split(', about ')[0]}"[:max(0, columns - size - 3)]
    return f"  \033[32m{done}\033[90m{rest}\033[0m{text}" if color else f"  {done}{rest}{text}"


def finish(client, job, show):
    while True:
        progress = client.call("GET", "/" + job)["progress"]
        if progress["state"] == "done":
            return
        if progress["state"] in ("error", "canceled"):
            raise Failure(progress.get("error") or "Canceled in the app")
        show(progress.get("message") or "Waiting", progress.get("percent"), progress.get("eta_seconds"))
        time.sleep(.5)


def write(client, job, fmt, out):
    if fmt == "mp4":
        while not client.call("POST", f"/{job}/package")["ready"]:
            pass
    part = out.with_name(f".{out.name}.part")
    try:
        with part.open("wb") as f:
            client.call("GET", f"/{job}/export?format={fmt}", save=f)
        part.replace(out)
    finally:
        part.unlink(missing_ok=True)


def run(client, files, formats, folder=None, words="", overwrite=False, progress=True, jobs=JOBS, say=print,
        started=None, speakers=None):
    """Returns how many recordings failed. One bad file never stops the others.

    started() is called once, when the first recording is in the library."""
    failed, live, taken = 0, progress and sys.stdout.isatty(), set()
    color = "NO_COLOR" not in os.environ and os.environ.get("TERM") != "dumb"

    def show(message, percent=0, seconds=None):
        if live:
            print("\r\033[K" + bar(percent, message, seconds, shutil.get_terminal_size().columns, color), end="", flush=True)

    def result(text):
        say(("\r\033[K" if live else "") + "  " + text)

    for number, source in enumerate(files, 1):
        say(f"[{number}/{len(files)}] {source.name}" if len(files) > 1 else source.name)
        try:
            wanted = []
            for fmt in formats:
                out = target(source, folder, fmt)
                if out in taken:
                    raise Failure(f"Another recording in this run also saves to {out.name}")
                if out.exists() and not overwrite:
                    result(f"Already there: {out}")
                else:
                    wanted.append((fmt, out))
            taken.update(out for _, out in wanted)
            if not wanted:
                continue
            job, began = known(client, source, jobs), None
            if job is None:
                began = time.monotonic()
                show("Importing")
                with source.open("rb") as f:
                    job = client.call("POST", "", f, {"X-Filename": quote(source.name), "X-Hotwords": quote(words),
                                                      "X-Voices": str(speakers or 0), "Content-Length": str(source.stat().st_size)})["id"]
            elif speakers:   # Recognized before without this number: once more, and the app keeps both transcripts.
                client.call("POST", f"/{job}/voices", json.dumps({"voices": speakers}))
            if started:
                started()
                started = None
            finish(client, job, show)
            if live and began:
                show("Transcribed", 100, time.monotonic() - began)
                say("")
            for fmt, out in wanted:
                show(f"Saving {fmt.upper()}", 100)
                write(client, job, fmt, out)
                result(f"Saved: {out}")
        except (Failure, OSError) as exc:
            failed += 1
            result(f"Failed: {exc}")
    return failed


def connect():
    """Join the open app or another running command, else start the server; it exits when unused."""
    from . import server

    for port in range(8756, 8766):
        if server.ours(port):
            return Client(port)
    child = subprocess.Popen([sys.executable, "-B", "-u", "-m", "app.server", "--no-open", "--until-idle", "20"], cwd=ROOT,
                             stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL, text=True,
                             start_new_session=True)
    address = child.stdout.readline().strip().rstrip("/")
    if not address:
        raise Failure("The app's server did not start. See server.log in the library folder.")
    return Client(int(address.rsplit(":", 1)[1]))


def open_app():
    """Show the app this command belongs to. A test library has no window of its own."""
    app = ROOT.parent.parent
    if app.suffix == ".app" and "TRANSCRIBER_JOBS" not in os.environ:
        subprocess.run(["/usr/bin/open", app], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def version():
    for info in (ROOT.parent / "Info.plist", ROOT / "macapp" / "Info.plist"):
        if info.is_file():
            return plistlib.loads(info.read_bytes())["CFBundleShortVersionString"]
    return "unknown"


def main(arguments=None):
    parser = argparse.ArgumentParser(prog="dialogue", description=ABOUT, epilog=NOTES,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("paths", nargs="+", metavar="recording", help="audio or video files, or folders")
    parser.add_argument("-f", "--format", default="mp4", help="one or more of mp4, srt, docx, txt, md, html (default: mp4)")
    parser.add_argument("-o", "--output", type=Path, help="folder for the results (default: next to each recording)")
    parser.add_argument("-w", "--words", default="", help="names and terms to help recognition, separated by commas")
    parser.add_argument("-s", "--speakers", type=int, choices=range(1, 21), metavar="N", help="how many people speak, if you know (default: find out)")
    parser.add_argument("--overwrite", action="store_true", help="replace results that already exist")
    parser.add_argument("--no-progress", action="store_true", help="print results only, without the progress bar")
    parser.add_argument("--open", action="store_true", help="also open the app to show the recording")
    parser.add_argument("--version", action="version", version=f"Dialogue Recognition {version()}")
    args = parser.parse_args(arguments)
    formats = list(dict.fromkeys(f.strip().lower() for f in args.format.split(",") if f.strip()))
    if not formats or set(formats) - set(export.MIME):
        parser.error("formats are " + ", ".join(export.MIME))
    try:
        files = collect(args.paths)
        if args.output:
            args.output = args.output.resolve()
            args.output.mkdir(parents=True, exist_ok=True)
        failed = run(connect(), files, formats, args.output, args.words, args.overwrite, not args.no_progress,
                     started=open_app if args.open else None, speakers=args.speakers)
        print(f"Done: {len(files) - failed} of {len(files)}")
        return 1 if failed else 0
    except (Failure, OSError, engine.JobError) as exc:
        print(f"dialogue: {exc}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("\nStopped. Unfinished recordings continue the next time the app is open.", file=sys.stderr)
        return 130


if __name__ == "__main__":
    sys.exit(main())
