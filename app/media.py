"""One portable file: the recording, its subtitles and the exact transcript in an MP4."""

import json
from pathlib import Path
import shutil
import struct
import subprocess
import tempfile

import numpy as np

from . import engine, export

# Players skip a box type they do not know, so the MP4 stays an ordinary one.
BOX = b"uuid" + bytes.fromhex("5d1a6c0e8f4b4b0e9c7e2f31a4d0b7c2")
LIMIT = 64 * 1024 * 1024
TEXT = {"subrip", "srt", "ass", "ssa", "mov_text", "webvtt", "text"}
SAFE = ("-v", "error", "-protocol_whitelist", "file,pipe")


def probe(path):
    done = subprocess.run([engine.binary("ffprobe"), *SAFE, "-show_streams", "-show_format", "-of", "json", path],
                          capture_output=True)
    return json.loads(done.stdout or b"{}")


def length(info):
    try:
        return float(info["format"]["duration"])
    except (KeyError, ValueError):
        return 0


def ffmpeg(*args):
    done = subprocess.run([engine.binary("ffmpeg"), "-nostdin", "-y", *args],
                          stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    if b"No space left" in done.stderr:
        raise engine.JobError("Not enough disk space. Free some up and try again.")
    return done.returncode == 0


def loudness(path, bars=1200):
    """How loud a recording is from start to end, 0 to 100 against its own quietest and loudest parts."""
    size, powers = 200, []   # 50 ms at 4 kHz: enough for loudness, and quick for many hours of sound.
    with subprocess.Popen([engine.binary("ffmpeg"), "-nostdin", "-v", "error", "-i", path, "-vn", "-ac", "1", "-ar", "4000", "-f", "s16le", "-"],
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL) as run:
        while block := run.stdout.read(size * 2 * 2000):
            sound = np.frombuffer(block[:len(block) // (size * 2) * size * 2], np.int16).astype(np.float32).reshape(-1, size)
            powers.append((sound ** 2).mean(axis=1))
    if run.returncode or not powers or not sum(map(len, powers)):
        return []
    power = np.concatenate(powers)
    # Every bar covers the same time; array_split would give the first ones more and shift the rest.
    edges = np.linspace(0, len(power), min(bars, len(power)) + 1).round().astype(int)
    level = 10 * np.log10(np.add.reduceat(power, edges[:-1]) / np.diff(edges) + 1)
    low, high = np.percentile(level, [5, 99])
    return [int(v) for v in np.clip((level - low) / max(high - low, 12) * 100, 0, 100).round()]


def build(source, meta, result, work):
    """Write work/out.mp4 without re-encoding the recording when MP4 players can use it as is."""
    subs, out = work / "subs.srt", work / "out.mp4"
    subs.write_bytes(export.render(meta, result, "srt"))
    streams, duration = probe(source).get("streams", []), result["duration"]
    sound = next((s for s in streams if s["codec_type"] == "audio"), {})
    picture = next((s for s in streams if s["codec_type"] == "video"
                    and s.get("codec_name") in ("h264", "hevc")
                    and not s.get("disposition", {}).get("attached_pic")), None)
    keep = ["-c:a", "copy"] if sound.get("codec_name") in ("aac", "mp3", "alac") else None
    encode = ["-c:a", "aac_at", "-b:a", "128k"], ["-c:a", "aac", "-b:a", "128k"]
    blank = work / "blank.mp4"

    def attempt(picture, audio):
        if picture:
            tag = ["-tag:v", "hvc1"] if picture["codec_name"] == "hevc" else []
            inputs, video = [], ["-map", f'0:{picture["index"]}', "-c:v", "copy", *tag]
        else:
            # Players show subtitles on a picture only, so loop one encoded black minute.
            if not blank.exists() and not ffmpeg(
                    "-v", "error", "-f", "lavfi", "-i", "color=c=black:s=1280x720:r=10:d=60", "-c:v", "libx264",
                    "-preset", "veryfast", "-tune", "stillimage", "-g", "50", "-bf", "0", "-pix_fmt", "yuv420p", blank):
                raise engine.JobError("The subtitled file could not be made. Check the FFmpeg installation.")
            inputs, video = ["-stream_loop", "-1", "-i", blank], ["-map", "2:v:0", "-c:v", "copy"]
        cues = ["-map", "1:s:0", "-c:s", "mov_text", "-disposition:s:0", "default"] if result["segments"] else []
        # An empty subtitle file is not readable as an input.
        text = ["-f", "srt", "-i", subs] if result["segments"] else ["-f", "lavfi", "-i", "anullsrc"]
        return ffmpeg(*SAFE, "-i", source, *text, *inputs, *video, "-map", "0:a:0", *audio, *cues,
                      "-map_metadata", "-1", "-map_chapters", "-1", "-metadata", "title=" + meta["title"],
                      "-t", f"{duration:.3f}", "-movflags", "+faststart", out) \
            and abs(length(probe(out)) - duration) < 3

    choices = [(p, a) for p in ([picture, None] if picture else [None]) for a in ([keep] if keep else []) + [*encode]]
    if not any(attempt(*choice) for choice in choices):
        raise engine.JobError("The subtitled file could not be made. Check the disk space and the recording.")
    payload = export.snapshot(meta, result).encode()
    with out.open("ab") as f:
        f.write(struct.pack(">I", len(payload) + 24) + BOX + payload)
    return out


def package(source, meta, result, root):
    """An open handle to the finished file; its disk space is released when it is closed."""
    need = source.stat().st_size * 1.2 + result["duration"] * 20_000 + 64 * 1024 ** 2
    if shutil.disk_usage(root).free < need:
        raise engine.JobError("Not enough disk space. Free some up and try again.")
    with tempfile.TemporaryDirectory(dir=root, prefix=".export-") as work:
        return build(source, meta, result, Path(work)).open("rb")


def snapshot(path):
    """The exact transcript saved by build(), or None for any other file."""
    size = path.stat().st_size
    with path.open("rb") as f:
        at = 0
        while at + 8 <= size:
            f.seek(at)
            head = f.read(24)
            length = int.from_bytes(head[:4])
            if at == 0 and head[4:8] != b"ftyp":
                return None
            if head[4:] == BOX:
                return f.read(length - 24) if 24 < length <= min(LIMIT, size - at) else None
            if length == 1:
                length = int.from_bytes(head[8:16])
            if length < 8:
                return None
            at += length


def subtitles(path):
    """Text of the main subtitle track in any audio or video file, as SRT."""
    tracks = [s for s in probe(path).get("streams", [])
              if s["codec_type"] == "subtitle" and s.get("codec_name") in TEXT]
    if not tracks:
        return None
    flags = lambda s: s.get("disposition", {})
    track = min(tracks, key=lambda s: (flags(s).get("forced", 0), -flags(s).get("default", 0), s["index"]))
    with tempfile.TemporaryFile(dir=path.parent) as f:
        done = subprocess.run([engine.binary("ffmpeg"), "-nostdin", *SAFE, "-i", path, "-map", f'0:{track["index"]}',
                               "-f", "srt", "-fs", str(LIMIT), "-"], stdout=f, stderr=subprocess.DEVNULL)
        f.seek(0)
        return f.read() if done.returncode == 0 else None
