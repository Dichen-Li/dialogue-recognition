"""Reopen a saved transcript with its recording, without transcribing again."""

import json
import math
from pathlib import Path
import re
import sys

from .export import FORMAT, separator

BAD = "This transcript could not be read. Choose an interactive transcript exported here, or an SRT or VTT file."
CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]")
LIMIT = 200_000


def text(value, size):
    if not isinstance(value, str) or len(value) > size or CONTROL.search(value):
        raise ValueError(BAD)
    return value.strip()


def seconds(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) \
            or not 0 <= value <= 7 * 86400:
        raise ValueError(BAD)
    return value


def listen_file(source):
    match = re.search(r'<script type="application/json" id="data">(.*?)</script>', source, re.S)
    return exact(match[1] if match else "")


def exact(source):
    """The payload is data from a file anyone could have edited: check every field."""
    try:
        raw = json.loads(source)
        if raw["format"] != FORMAT or raw["version"] != 1:
            raise ValueError(BAD)
        names = {}
        for speaker in raw["speakers"]:
            if not re.fullmatch(r"S[1-9][0-9]{0,4}", speaker["id"]) or speaker["id"] in names:
                raise ValueError(BAD)
            names[speaker["id"]] = text(speaker["name"], 120)
        rows = [dict(start=seconds(s["start"]), end=seconds(s["end"]), speaker=s["speaker"],
                     text=text(s["text"], 100_000), uncertain=s["uncertain"] is True)
                for s in raw["segments"][:LIMIT + 1]]
        if any(r["speaker"] not in names or r["end"] < r["start"] for r in rows):
            raise ValueError(BAD)
        warnings = [dict(start=seconds(w["start"]), end=seconds(w["end"]), message=text(w["message"], 500))
                    for w in raw["warnings"][:1000]]
        return rows, names, warnings, seconds(raw["duration"])
    except (KeyError, TypeError, IndexError, RecursionError, json.JSONDecodeError):
        raise ValueError(BAD) from None


TIME = r"(?:(\d{1,3}):)?(\d{1,2}):(\d{1,2})[,.](\d{1,3})"
CUE = re.compile(rf"^\s*{TIME}\s*-->\s*{TIME}[^\n]*$", re.M)
VOICE = re.compile(r"<v(?:\.[^\s>]*)?\s+([^>]{1,120})>", re.I)
PREFIX = re.compile(r"^([^：:\n]{1,40})[：:]\s*(.*)$", re.S)


def moment(parts):
    h, m, s, ms = parts
    return seconds(int(h or 0) * 3600 + int(m) * 60 + int(s) + int(ms.ljust(3, "0")) / 1000)


def subtitles(source):
    source = source.replace("\r\n", "\n").replace("\r", "\n")
    marks = list(CUE.finditer(source))
    cues = []
    for mark, following in zip(marks, [*marks[1:], None]):
        body = source[mark.end():following.start() if following else len(source)]
        body = re.split(r"\n[ \t]*\n", body.lstrip("\n"))[0]
        voice = VOICE.search(body)
        body = " ".join(re.sub(r"</?[a-zA-Z][^>]*>|<[\d:.]+>|\{\\[^}]*\}", "", body).split())
        start, end = moment(mark.groups()[:4]), moment(mark.groups()[4:])
        if body and end >= start:
            cues.append([start, end, voice[1].strip() if voice else None, text(body, 100_000)])
    if not cues or len(cues) > LIMIT:
        raise ValueError(BAD)
    # "Name：text" is a speaker only when it is the pattern of the whole file.
    if not any(c[2] for c in cues):
        found = [PREFIX.match(c[3]) for c in cues]
        distinct = {m[1].strip() for m in found if m}
        if sum(map(bool, found)) >= .9 * len(cues) and len(distinct) <= max(2, min(40, len(cues) / 3)):
            for cue, match in zip(cues, found):
                if match:
                    cue[2:] = match[1].strip(), match[2]
    ids, rows = {}, []
    for start, end, name, body in sorted(cues, key=lambda c: c[0]):
        speaker = ids.setdefault(name or "", f"S{len(ids) + 1}")
        last = rows[-1] if rows else None
        if last and last["speaker"] == speaker and abs(start - last["end"]) < .0015 \
                and not re.search(r"[。！？!?…]$|\.$", last["text"]):
            last["text"] += separator(last["text"], body) + body
            last["end"] = end
        else:
            rows.append(dict(start=start, end=end, speaker=speaker, text=body, uncertain=False))
    return rows, {sid: name for name, sid in ids.items()}, [], max(r["end"] for r in rows)


def parse(filename, body):
    try:
        source = body.decode("utf-16" if body[:2] in (b"\xff\xfe", b"\xfe\xff") else "utf-8-sig")
    except UnicodeDecodeError:
        try:
            source = body.decode("gb18030")
        except UnicodeDecodeError:
            raise ValueError(BAD) from None
    reader = {".html": listen_file, ".htm": listen_file, ".json": exact}.get(Path(filename).suffix.lower(), subtitles)
    rows, names, warnings, duration = reader(source)
    if not rows or len(rows) > LIMIT:
        raise ValueError(BAD)
    rows.sort(key=lambda r: r["start"])
    spoken = dict.fromkeys(names, 0)
    for i, row in enumerate(rows):
        row["id"] = i
        spoken[row["speaker"]] += row["end"] - row["start"]
    result = dict(version=1, duration=duration, segments=rows, warnings=warnings, stats={},
                  speakers=[dict(id=sid, seconds=round(n, 3)) for sid, n in spoken.items()])
    if reader is not subtitles:
        result["exact_duration"] = True
    automatic = {sid: (f"Speaker {sid[1:]}", f"说话人 {sid[1:]}") for sid in names}
    return result, {sid: n for sid, n in names.items() if n and n not in automatic[sid]}


def embedded(path):
    """The transcript carried inside a recording, or None when it has to be transcribed."""
    from . import media

    for name, load in ((".json", media.snapshot), (".srt", media.subtitles)):
        try:
            if body := load(path):
                return parse("x" + name, body)
        except (ValueError, OSError, media.engine.JobError):
            continue
    return None


def prepare_audio(job):
    """Queue worker for an imported job: only the playback copy has to be made."""
    from . import engine, media
    import os
    import time

    def progress(state, percent, message, error=None):
        engine.atomic_json(job / "progress.json", dict(
            state=state, stage="decode", percent=percent, message=message, eta_seconds=None,
            pid=os.getpid(), updated=time.time(), error=error))

    try:
        progress("running", 0, "Preparing playback audio")
        source, play = next(job.glob("source.*")), job / "play.m4a"
        info, shown = media.probe(source), 0
        total = media.length(info)

        def report(seconds):
            nonlocal shown
            percent = min(99, int(seconds * 100 / total)) if total else 0
            if percent > shown:
                shown = percent
                progress("running", percent, "Preparing playback audio")

        encode = ("-c:a", "aac", "-b:a", "48k", "-movflags", "+faststart")
        attempts = [(encode, True), (encode, False)]
        # AAC already plays in the app: copying hours of it takes a second, encoding takes minutes.
        if next((s.get("codec_name") for s in info.get("streams", []) if s["codec_type"] == "audio"), "") == "aac":
            attempts.insert(0, (("-c:a", "copy", "-movflags", "+faststart"), True))
        for i, (options, strict) in enumerate(attempts):
            try:
                engine.convert(source, play, *options, strict=strict, report=report)
                break
            except engine.JobError:
                if i == len(attempts) - 1:
                    raise
        actual = media.length(media.probe(play))
        if not actual:
            raise engine.JobError(engine.BAD_AUDIO)
        result = json.loads((job / "result.json").read_bytes())
        note = "The recording and transcript differ in length. Check that they belong together."
        # A subtitle ends with its last words, so only a shorter recording is suspicious there.
        known = result.pop("exact_duration", False)
        if (abs(actual - result["duration"]) > 3 if known else actual < result["duration"] - 3):
            result["warnings"].insert(0, dict(start=0, end=0, message=note))
        result["duration"] = actual
        engine.atomic_json(job / "result.json", result)
        progress("done", 100, "Imported")
        return 0
    except Exception as exc:
        import traceback
        traceback.print_exc()
        progress("error", 0, "Failed", engine.BAD_AUDIO if isinstance(exc, engine.JobError)
                 else "Import failed. Check the recording and disk space, then try again.")
        return 1


if __name__ == "__main__":
    sys.exit(prepare_audio(Path(sys.argv[1]).resolve()))
