"""Offline transcription worker. All times are seconds on the original timeline."""
import os

os.environ["HF_HUB_OFFLINE"] = os.environ["TRANSFORMERS_OFFLINE"] = "1"

from collections import Counter, defaultdict
import errno
import fcntl
import gc
import hashlib
import json
import math
from pathlib import Path
import re
import resource
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import traceback

import numpy as np
import soundfile as sf

from .paths import MODELS, ROOT

RATE = 16000
MAX_TOKENS = 8192
MISSING = "[inaudible]"


class JobError(Exception):
    """Actionable message safe to display in progress.json."""


def atomic_json(path, data):
    tmp = path.with_suffix(".json.tmp")
    with tmp.open("w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
        f.flush()
        os.fsync(f.fileno())
    tmp.replace(path)


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, allow_nan=False).encode()).hexdigest()


def checkpoint(path, key, compute):
    # Check both inputs and payload for accidental changes, including
    # syntactically valid but incomplete JSON. Only one worker holds the job lock.
    try:
        data = json.loads(path.read_bytes())
        if data["checksum"] == digest([key, data["value"]]):
            return data["value"], True
    except (OSError, ValueError, KeyError, TypeError, RecursionError):
        pass
    value = compute()
    atomic_json(path, {"checksum": digest([key, value]), "value": value})
    return value, False


def binary(name):
    path = shutil.which(name, path=os.environ.get("PATH") or os.defpath)
    path = path or shutil.which(name, path="/opt/homebrew/bin:/usr/local/bin:/usr/bin")
    if not path:
        raise JobError(f"{name} was not found. Check the FFmpeg installation.")
    return path


BAD_AUDIO = "This file has no usable audio track or is damaged. Check it and import it again."


def convert(source, dest, *options, strict=True, report=None):
    """report(seconds) follows a long conversion."""
    tmp = dest.with_suffix(".tmp" + dest.suffix)
    try:
        args = [binary("ffmpeg"), "-nostdin", "-v", "error", *(["-xerror"] if strict else []), "-y",
                "-protocol_whitelist", "file,pipe", "-i", source, "-map", "0:a:0",
                *([] if "copy" in options else ["-ac", "1"]), *options, "-nostats", "-progress", "pipe:1", tmp]
        with tempfile.TemporaryFile() as log:
            with subprocess.Popen(args, stdout=subprocess.PIPE, stderr=log, text=True) as child:
                for line in child.stdout:
                    if report and (at := re.fullmatch(r"out_time_us=(\d+)", line.strip())):
                        report(int(at[1]) / 1e6)
            log.seek(max(0, log.seek(0, os.SEEK_END) - 2000))
            errors = log.read()
        if child.returncode or not tmp.exists() or tmp.stat().st_size == 0:
            print(errors.decode(errors="replace"), file=sys.stderr)
            if b"No space left" in errors:
                raise JobError("Not enough disk space. Free some up and try again.")
            raise JobError(BAD_AUDIO if dest.suffix == ".wav" else "Could not prepare the playback audio. Check disk space and try again.")
        if dest.suffix == ".wav" and not sf.info(tmp).frames:
            raise JobError(BAD_AUDIO)
        tmp.replace(dest)
    finally:
        tmp.unlink(missing_ok=True)


def settle(job, rate):
    """Turn the raw sound of a finished recording into an ordinary M4A, then drop the raw file."""
    take, tmp, out = job / "take.pcm", job / "settled.m4a", job / "source.m4a"
    seconds = take.stat().st_size / 2 / rate
    if seconds < .5:
        raise JobError("Nothing was recorded.")
    for codec in ("aac_at", "aac"):
        done = subprocess.run([binary("ffmpeg"), "-nostdin", "-v", "error", "-y", "-f", "s16le", "-ar", str(rate),
                               "-ac", "1", "-i", take, "-c:a", codec, "-b:a", "96k", "-movflags", "+faststart", tmp])
        check = subprocess.run([binary("ffprobe"), "-v", "error", "-show_entries", "format=duration",
                                "-of", "csv=p=0", tmp], capture_output=True, text=True)
        if done.returncode == 0 and check.stdout.strip() and abs(float(check.stdout) - seconds) < .5:
            tmp.replace(out)
            take.unlink()
            return out
    tmp.unlink(missing_ok=True)
    raise JobError("The recording could not be prepared, but its sound is safe. Free some disk space, then resume.")


def decode(source, progress):
    job = source.parent
    wav, play = job / "audio.wav", job / "play.m4a"
    probe = subprocess.run(
        [binary("ffprobe"), "-v", "error", "-protocol_whitelist", "file,pipe",
         "-select_streams", "a:0", "-show_entries", "stream=index,duration:format=duration",
         "-of", "json", source], capture_output=True)
    info = json.loads(probe.stdout or b"{}")
    if probe.returncode or not info.get("streams"):
        raise JobError(BAD_AUDIO)
    seconds = float(info["streams"][0].get("duration")
                    or info.get("format", {}).get("duration") or 4 * 3600)

    # Only atomically published outputs from this immutable upload are reusable.
    def current(path):
        return (path.exists() and path.stat().st_mtime_ns >= source.stat().st_mtime_ns
                and path.stat().st_size > 0)

    need_wav = not current(wav)
    if not need_wav:
        try:
            saved = sf.info(wav)
            need_wav = not (saved.frames and saved.samplerate == RATE and saved.channels == 1
                            and saved.subtype == "PCM_16")
        except sf.SoundFileError:
            need_wav = True
    need_play = need_wav or not current(play)
    required = seconds * (32000 * need_wav + 6400 * need_play) + 64 * 1024**2
    if shutil.disk_usage(job).free < required:
        raise JobError(f"Not enough disk space. Free at least {math.ceil(required / 1024**2)} MB and try again.")
    if need_wav:
        options = ("-ar", str(RATE), "-c:a", "pcm_s16le")
        recovered = job / "decode-recovered"
        recovered.unlink(missing_ok=True)
        try:
            convert(source, wav, *options)
        except JobError as exc:
            if str(exc) != BAD_AUDIO:
                raise
            # One bad packet must not sink a 4 h recording: keep what decodes.
            convert(source, wav, *options, strict=False)
            recovered.touch()
    if need_play:
        progress("decode", 3, "Preparing playback audio")
        convert(wav, play, "-c:a", "aac", "-b:a", "48k", "-movflags", "+faststart")
    return sf.info(wav).frames / RATE


def diarize(wav, progress):
    import speakrs

    for mode in ("coreml", "cpu"):
        try:
            prepared = speakrs.prepare(mode, model_dir=MODELS / "speakrs")
            result = speakrs.Pipeline.from_prepared(prepared).diarize_file(str(wav))
            return {name: sorted((s.start, s.end, s.speaker) for s in getattr(result, name))
                    for name in ("segments", "exclusive_segments")} | {"mode": mode}
        except Exception:
            traceback.print_exc()
            if mode == "cpu":
                raise JobError("Could not identify speakers. Check the local models and free memory, then try again.")
            progress("diarize", 5, "Identifying speakers on the CPU")


def read_audio(audio, start, end):
    first, last = round(start * RATE), round(end * RATE)
    audio.seek(first)
    samples = audio.read(last - first, dtype="float32")
    if len(samples) != last - first:
        raise OSError("Audio could not be read completely")
    return samples


def uncovered(start, end, covered):
    """Subtract a sorted union of possibly overlapping intervals."""
    cursor = start
    for a, b, *_ in covered:
        if a >= end:
            break
        if a > cursor:
            yield cursor, a
        cursor = max(cursor, b)
    if cursor < end:
        yield cursor, end


def coverage_gaps(start, end, turns, segments, minimum=3):
    covered = sorted((s["start"], s["end"]) for s in segments)
    silence = list(uncovered(start, end, turns))
    # Speech minus transcript = complement of (silence union transcript).
    return [(a, b) for a, b in uncovered(start, end, sorted(silence + covered))
            if b - a >= minimum - 1e-8]


def quiet_cut(audio, lo, hi):
    samples = read_audio(audio, lo, hi)
    width = RATE // 5
    # Rolling 200 ms energy. Prefer the centre on ties.
    energy = np.cumsum(np.r_[0., samples * samples], dtype=np.float64)
    power = energy[width:] - energy[:-width]
    indices = np.flatnonzero(power == power.min())
    best = indices[np.argmin(abs(indices - len(power) // 2))]
    return lo + int(best) / RATE + 0.1


def plan_windows(duration, turns, audio):
    plan = []
    start = 0.
    while duration - start > 320:
        target = start + 300
        lo, hi = target - 20, target + 20
        gap = max(uncovered(lo, hi, turns), key=lambda g: g[1] - g[0], default=None)
        cut = sum(gap) / 2 if gap else quiet_cut(audio, lo, hi)
        cut = round(cut * RATE) / RATE
        plan.append((start, cut))
        start = cut
    if duration > start:
        plan.append((start, duration))
    return plan


# Parse tags independently so a missing closing time cannot consume the next
# speaker's start or discard the last words at the generation limit.
TAG = re.compile(r"\[\s*(S\d+|-?\d+(?:\.\d*)?)\s*\]", re.I)


def parse_moss(text, duration):
    text = re.sub(r"\[\s*(?:S\d*|-?\d*\.?\d*)\s*$", "", text.strip(), flags=re.I)
    tags = list(TAG.finditer(text))
    rows = []
    start, speaker, pos = None, None, 0
    for i, tag in enumerate([*tags, None]):
        word = text[pos:tag.start() if tag else None].strip()
        label = tag[1].upper() if tag else ""
        stamp = min(duration, max(0., float(label))) if label and label[0] != "S" else None
        if word:
            a = start if start is not None else (rows[-1]["end"] if rows else 0.)
            b = stamp if stamp is not None else duration
            shared = i + 1 < len(tags) and tags[i + 1][1].upper().startswith("S")
            uncertain = start is None or stamp is None or shared or b <= a
            if b <= a:
                # Malformed timestamps still carry words. Keep them in bounds.
                a = min(a, max(0., duration - 0.1))
                b = min(duration, a + 0.1)
            rows.append(dict(start=a, end=b, text=word, local=speaker, uncertain=uncertain))
            speaker = None
        if tag:
            pos = tag.end()
            if stamp is not None:
                start = stamp
            else:
                speaker = label
    return rows


LOOP = re.compile(r"(.)\1{11,}|(.{2,3})\2{5,}|(.{4,100})\3{3,}")


def has_loop(segments):
    last, count = "", 0
    words = []
    for seg in segments:
        word = re.sub(r"[\W_]+", "", seg["text"].casefold())
        if word:
            count = count + 1 if word == last else 1
            if count >= 6:
                return True
            last = word
            words.append(word)
    return bool(LOOP.search("".join(words)))


def distance(a, b, turn):
    return max(0., turn[0] - b, a - turn[1])


def split_turn(row, exclusive):
    a, b, text = row["start"], row["end"], row["text"]
    if b - a < 4 or text == MISSING:
        return [row]
    runs = [(max(a, x), min(b, y), sp) for x, y, sp in exclusive
            if min(b, y) - max(a, x) >= 2]
    if len({r[2] for r in runs}) < 2:
        return [row]
    if len(runs) == 2:
        left, right = runs
        cut = (left[1] + right[0]) / 2
        target = (cut - a) * len(text) / (b - a)
        stops = [m.end() for m in re.finditer(r'(?:[。！？!?…]+|\.(?!\d))[”’"）)]*', text)
                 if text[m.end():].strip()]
        idx = min(stops, key=lambda i: abs(i - target), default=None)
        if idx and abs(idx - target) <= max(1, .2 * len(text)):
            return [dict(row, end=cut, text=text[:idx].strip(), speaker=left[2]),
                    dict(row, start=cut, text=text[idx:].strip(), speaker=right[2])]
    return [dict(row, uncertain=True)]


def assign_speakers(rows, turns, exclusive):
    """Learn local labels per generate() call, never across windows or retries."""
    evidence = defaultdict(Counter)
    scores = []
    for row in rows:
        a, b = row["start"], row["end"]
        overlap = Counter()
        for x, y, speaker in turns:
            if x < b and y > a:
                overlap[speaker] += min(b, y) - max(a, x)
        if row.get("local"):
            evidence[row["local"]].update(overlap)
        scores.append(overlap)

    mapped = {}
    for local, counts in evidence.items():
        if counts:
            top, seconds = counts.most_common(1)[0]
            if seconds >= 2 and seconds >= .7 * counts.total():
                mapped[local] = top

    result = []
    for row, counts in zip(rows, scores):
        row = row.copy()
        local = row.pop("local", None)
        if counts:
            speaker, seconds = counts.most_common(1)[0]
            if seconds < .6 * counts.total():
                speaker = mapped.get(local, speaker)
                row["uncertain"] = True
        else:
            a, b = row["start"], row["end"]
            nearest = min(turns, key=lambda t: distance(a, b, t), default=None)
            if nearest and distance(a, b, nearest) <= 1:
                speaker = nearest[2]
            else:
                speaker = mapped.get(local)
                row["uncertain"] = True
        row["speaker"] = speaker
        result.extend(split_turn(row, exclusive))
    return result


def finalize(rows, turns):
    rows.sort(key=lambda s: s["start"])
    totals, assigned = Counter(), Counter()
    for a, b, speaker in turns:
        totals[speaker] += b - a
    for row in rows:
        assigned[row["speaker"]] += row["end"] - row["start"]
    # Drop brief detections and labels that survived only on a stray fragment.
    keep = {sp for sp in totals if totals[sp] >= 3 and assigned[sp] >= 3}
    if not keep:
        keep = {sp for sp in totals if totals[sp] >= 3}
    substantial = [t for t in turns if t[2] in keep]
    names, seconds = {}, Counter()
    for i, row in enumerate(rows):
        a, b, sp = row["start"], row["end"], row["speaker"]
        if sp not in keep:
            if substantial:
                sp = min(substantial, key=lambda t: distance(a, b, t))[2]
            row["uncertain"] = True
        name = names.setdefault(sp, f"S{len(names) + 1}")
        row.update(id=i, speaker=name)
        seconds[name] += b - a
    return [{"id": name, "seconds": round(sec, 3)} for name, sec in seconds.items()]


class Transcriber:
    """Model imports and weight allocation happen only on a cache miss."""

    def __init__(self, audio):
        self.audio = audio
        self.moss_model = self.qwen_model = None

    def moss(self, start, end, hotwords):
        from mlx_audio.stt.models.moss_transcribe_diarize.moss_transcribe_diarize import DEFAULT_PROMPT
        from mlx_audio.stt.utils import load_model

        if self.moss_model is None:
            self.moss_model = load_model(MODELS / "moss-td")
        return self.moss_model.generate(read_audio(self.audio, start, end),
                                        max_tokens=MAX_TOKENS, prompt=DEFAULT_PROMPT,
                                        hotwords=hotwords)

    def qwen(self, start, end):
        if self.qwen_model is None:
            from mlx_qwen3_asr import Session
            model = MODELS / "qwen3-asr-1.7b-8bit"
            if not (model / "config.json").is_file():
                raise JobError("The local fallback model was not found.")
            self.qwen_model = Session(model=str(model))
        return self.qwen_model.transcribe((read_audio(self.audio, start, end), RATE),
                                          return_chunks=True)

    def clear(self):
        import mlx.core as mx
        mx.clear_cache()


def transcribe_window(start, end, diar, hotwords, model, pending=None):
    check_from = start if pending is None else pending
    turns = [t for t in diar["segments"] if distance(check_from, end, t) <= 1]
    exclusive = [t for t in diar["exclusive_segments"] if t[0] < end and t[1] > check_from]
    stats = dict(retries=0, fallbacks=0)
    warnings = []

    def recover(a, b):
        stats["fallbacks"] += 1
        try:
            result = model.qwen(a, b)
            chunks = result.chunks or [dict(start=0, end=b - a, text=result.text,
                                            truncated=result.truncated)]
        except Exception:
            traceback.print_exc()
            chunks = [dict(start=0, end=b - a, text="", truncated=True)]
        recovered, salvaged = [], []
        for chunk in chunks:
            x, y = a + chunk["start"], min(b, a + chunk["end"])
            text = chunk["text"].strip()
            if chunk["truncated"] or has_loop([chunk]):
                message = "Could not recover this passage. Listen to check it."
            elif not text:
                if y - x < 5:
                    continue
                message = "No words recognized here, possibly laughter or noise. Listen to check it."
            else:
                message = None
            if message and text and y - x > 12:
                # A loop often poisons only part of a stretch: salvage the rest.
                mid = (x + y) / 2
                salvaged.extend(recover(x, mid) + recover(mid, y))
                continue
            if message:
                warnings.append(dict(start=x, end=y, message=message))
                text = MISSING
            recovered.append(dict(start=x, end=y, text=text, uncertain=True))
        return assign_speakers(recovered, turns, exclusive) + salvaged

    # Track attempted ranges as well as text. A short empty Qwen response must
    # not cause another attempt when checking coverage after joining halves.
    attempted = []

    def recognize(a, b):
        try:
            result = model.moss(a, b, hotwords)
            rows = parse_moss(result.text, b - a)
            if result.generation_tokens < MAX_TOKENS and not has_loop(rows):
                for row in rows:
                    row["start"] = min(b, a + row["start"])
                    row["end"] = min(b, a + row["end"])
                return assign_speakers(rows, turns, exclusive)
        except Exception:
            traceback.print_exc()
        if b - a > 80:
            stats["retries"] += 1
            mid = round((a + b) * RATE / 2) / RATE
            return recognize(a, mid) + recognize(mid, b)
        attempted.append(dict(start=a, end=b))
        return recover(a, b)

    rows = recognize(start, end)
    # Two short omissions on either side of a cut can form one long gap.
    # Include any unfinished tail in the next window's check and cache key.
    tail = None
    gaps = coverage_gaps(check_from, end, turns, rows + attempted, minimum=0)
    empty = not rows and not attempted
    for a, b in gaps:
        if b - a >= 3 - 1e-8 or empty:
            rows.extend(recover(a, b))
        elif b == end:
            tail = a
    if empty and not gaps:
        rows.extend(recover(start, end))
    return dict(segments=rows, warnings=warnings, tail=tail, **stats)


def transcribe_windows(job, plan, diar, hotwords, model, progress, source_key=None):
    folder = job / "windows"
    folder.mkdir(exist_ok=True)
    key = digest([1, source_key, hotwords, plan, diar])
    stats = dict(retries=0, fallbacks=0, resumed=0, windows=len(plan))
    rows, warnings = [], []
    duration = plan[-1][1]
    measured = elapsed = 0.
    pending = None
    for i, (a, b) in enumerate(plan):
        eta = (duration - a) * elapsed / measured if measured else None
        progress("transcribe", 20 + 79 * a / duration, f"Transcribing part {i+1} of {len(plan)}", eta)
        then = time.monotonic()
        part, reused = checkpoint(folder / f"{i:04}.json", [key, i, pending],
                                  lambda: transcribe_window(a, b, diar, hotwords, model, pending))
        pending = part["tail"]
        if reused:
            stats["resumed"] += 1
        else:
            try:
                model.clear()
            except Exception:
                traceback.print_exc()
            elapsed += time.monotonic() - then
            measured += b - a
        rows.extend(part["segments"])
        warnings.extend(part["warnings"])
        for name in ("retries", "fallbacks"):
            stats[name] += part[name]
    return rows, warnings, stats


def run(job):
    stage, percent = "decode", 0

    def progress(name, value, message, eta=None, *, state="running", error=None):
        nonlocal stage, percent
        stage, percent = name, value
        atomic_json(job / "progress.json", dict(
            state=state, stage=name, percent=round(value, 2), message=message,
            eta_seconds=eta, pid=os.getpid(), updated=time.time(), error=error))

    wav = job / "audio.wav"
    result = job / "result.json"
    try:
        if result.exists():  # Committed transcripts may already have user edits.
            wav.unlink(missing_ok=True)
            progress("finish", 100, "Complete", 0, state="done")
            return 0
        started = time.monotonic()
        progress("decode", 0, "Extracting audio")
        source = next(job.glob("source.*"), None)
        meta = json.loads((job / "meta.json").read_bytes())
        if source is None and (job / "take.pcm").exists():
            source = settle(job, meta["rate"])
        if source is None:
            raise JobError("The original file was not found. Import it again.")
        hotwords = meta.get("hotwords", [])
        # Raising inside subprocess.run kills the converter on cancellation.
        # Restore default SIGTERM before native inference so it exits immediately.
        previous = signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
        try:
            duration = decode(source, progress)
        finally:
            signal.signal(signal.SIGTERM, previous)
        stamp = source.stat()
        source_key = [source.name, stamp.st_size, stamp.st_mtime_ns, duration]
        decoded = time.monotonic()

        estimate = max(1, round(duration * 11 / 600))
        progress("diarize", 5, f"Identifying speakers, about {estimate} s")
        diar, _ = checkpoint(job / "diar.json", [1, source_key],
                             lambda: diarize(wav, progress))
        gc.collect()
        diarized = time.monotonic()

        progress("transcribe", 20, "Planning the transcription")
        with sf.SoundFile(wav) as audio:
            plan = plan_windows(duration, diar["segments"], audio)
            rows, warnings, stats = transcribe_windows(
                job, plan, diar, hotwords, Transcriber(audio), progress, source_key)
        if (job / "decode-recovered").exists():
            warnings.append(dict(start=0, end=duration, message="Part of the original file is damaged and was skipped. Check the total length."))
        transcribed = time.monotonic()
        progress("finish", 99, "Finishing up")
        speakers = finalize(rows, diar["segments"])
        stats["diarization_mode"] = diar["mode"]
        stats["peak_memory_bytes"] = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        if "mlx.core" in sys.modules:
            stats["peak_mlx_bytes"] = sys.modules["mlx.core"].get_peak_memory()
        stats["elapsed_seconds"] = dict(decode=decoded - started, diarize=diarized - decoded,
                                        transcribe=transcribed - diarized,
                                        finish=time.monotonic() - transcribed)
        atomic_json(result, dict(version=1, duration=duration, speakers=speakers,
                                 segments=rows, warnings=sorted(warnings, key=lambda w: w["start"]),
                                 stats=stats))
        wav.unlink(missing_ok=True)
        progress("finish", 100, "Complete", 0, state="done")
        return 0
    except Exception as exc:
        traceback.print_exc()
        if isinstance(exc, JobError):
            message = str(exc)
        elif isinstance(exc, OSError) and exc.errno == errno.ENOSPC:
            message = "Not enough disk space. Free some up and try again."
        else:
            message = "Processing failed. Check the original file, local models and disk space, then try again."
        progress(stage, percent, "Failed", state="error", error=message)
        return 1


def main():
    if len(sys.argv) != 2:
        sys.exit("A job folder is required.")
    job = (ROOT / sys.argv[1]).resolve()
    if not job.is_dir():
        sys.exit("Job folder not found.")
    fd = os.open(job, os.O_RDONLY)
    guard = None
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            sys.exit("This job is already running.")
        try:
            guard = subprocess.Popen(["/usr/bin/caffeinate", "-i", "-w", str(os.getpid())])
        except OSError:
            print("Could not keep the Mac awake. Please keep it from sleeping.", file=sys.stderr)
        return run(job)
    finally:
        os.close(fd)
        if guard is not None:
            guard.terminate()
            guard.wait()


if __name__ == "__main__":
    sys.exit(main())
