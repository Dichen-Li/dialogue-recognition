"""Recording in the app: sound goes straight to disk, and a second process writes a live draft from it.

The draft has no speakers. Telling voices apart needs the whole recording, so the normal
transcription runs once the recording ends and replaces the draft.
"""

import json
import os
from pathlib import Path
import subprocess
import sys
import threading
import time

import numpy as np

from . import engine
from .paths import MODELS, ROOT

FRAME = .1       # Seconds per loudness reading.
LONGEST = 20     # Seconds of speech read again on every update.
LOST = 120       # Seconds without a sign of the page before a recording is ended for it.


class Take:
    """The recording in progress. Only the sound file matters; everything else may fail."""

    def __init__(self, job, rate, words, command, lost):
        self.job, self.rate, self.words, self.command = job, rate, words, command
        self.path = job / "take.pcm"
        self.file = self.path.open("ab")
        self.lock = threading.Lock()
        self.size = 0
        self.lines, self.draft, self.live = [], "", True
        self.closed, self.child, self.seen = False, None, time.monotonic()
        try:
            self.awake = subprocess.Popen(["/usr/bin/caffeinate", "-i", "-w", str(os.getpid())])
        except OSError:
            self.awake = None
        threading.Thread(target=self.follow, daemon=True).start()
        threading.Thread(target=self.watch, args=(lost,), daemon=True).start()

    def write(self, offset, data):
        """Add sound at a byte offset. Sending the same part twice is harmless."""
        with self.lock:
            self.seen = time.monotonic()
            if self.closed or offset > self.size or offset % 2 or len(data) % 2:
                raise ValueError("Unexpected position")
            fresh = data[self.size - offset:]
            try:
                self.file.write(fresh)
                self.file.flush()
            except OSError:
                # Leave no half-written part, so the page can send it again.
                self.file = self.reopen()
                raise
            self.size += len(fresh)
            return self.size

    def reopen(self):
        try:
            self.file.close()
        except OSError:
            pass
        os.truncate(self.path, self.size)
        return self.path.open("ab")

    def follow(self):
        """Run the live process, and start it again where it stopped if it fails."""
        for _ in range(4):
            with self.lock:
                if self.closed:
                    return
                begin = self.lines[-1]["end"] if self.lines else 0
                with (self.job / "engine.log").open("ab") as log:
                    self.child = subprocess.Popen([*self.command, str(self.path), str(self.rate), str(begin), *self.words],
                                                  cwd=ROOT, stdout=subprocess.PIPE, stderr=log, stdin=subprocess.DEVNULL)
            with self.child.stdout as output:
                for text in output:
                    try:
                        update = json.loads(text)
                    except ValueError:
                        continue
                    if "line" in update:
                        self.lines.append(update["line"])
                    self.draft = update.get("draft", "")
            self.child.wait()
            time.sleep(1)
        self.live, self.draft = False, ""

    def watch(self, lost):
        while not self.closed:
            if time.monotonic() - self.seen > LOST:
                return lost(self.job)
            time.sleep(1)

    def news(self, count):
        self.seen = time.monotonic()
        return dict(lines=self.lines[count:], draft=self.draft, live=self.live, size=self.size)

    def close(self):
        with self.lock:
            self.closed = True
            self.file.close()
            for child in (self.child, self.awake):
                if child and child.poll() is None:
                    child.kill()
                    child.wait()


def loudness(samples, rate):
    """Decibels for each frame of 0.1 s."""
    width = int(rate * FRAME)
    frames = samples[:len(samples) // width * width].reshape(-1, width)
    return 10 * np.log10(np.mean(frames * frames, axis=1) + 1e-10)


def divide(levels, quiet):
    """Where speech begins and where it can be cut, in frames. The cut is None while someone is still speaking."""
    loud = np.flatnonzero(levels > quiet)
    if not len(loud):
        return None, None
    first = max(0, int(loud[0]) - 3)
    # A short pause ends a sentence; right at the beginning wait for a longer one.
    for a, b in zip(loud, [*loud[1:], len(levels)]):
        if b - a - 1 >= (7 if a - first >= 40 else 15):
            return first, int(a) + 4
    if len(levels) - first >= LONGEST / FRAME:
        lo = first + int(LONGEST / FRAME * .6)
        smooth = np.convolve(levels[lo:], np.ones(3) / 3, "valid")
        return first, lo + int(np.argmin(smooth)) + 1
    return first, None


def main():
    path, rate, start = Path(sys.argv[1]), int(sys.argv[2]), 0
    start = int(float(sys.argv[3]) * rate)
    context = ", ".join(sys.argv[4:])
    parent = os.getppid()
    os.nice(5)
    # Short steps on the GPU, so that drawing the screen never waits long for this process.
    os.environ.update(MLX_MAX_OPS_PER_BUFFER="4", MLX_MAX_MB_PER_BUFFER="8")
    from mlx_qwen3_asr import Session
    import mlx.core as mx

    model = Session(model=str(MODELS / "qwen3-asr-1.7b-8bit"))
    width, heard, history = int(rate * FRAME), 0, []

    def send(**update):
        print(json.dumps(update, ensure_ascii=False), flush=True)

    def read(a, b):
        with path.open("rb") as f:
            f.seek(a * 2)
            return np.frombuffer(f.read((b - a) * 2), np.int16).astype(np.float32) / 32768

    def words(samples):
        text = model.transcribe((samples, rate), context=context).text.strip()
        return "" if engine.has_loop([dict(text=text)]) else text

    while os.getppid() == parent:
        size = path.stat().st_size // 2
        if size - max(heard, start) < rate * .7:
            time.sleep(.1)
            continue
        # After a long wait, such as loading the model, catch up in pieces.
        size = heard = min(size, start + rate * (LONGEST + 5))
        samples = read(start, size)
        levels = loudness(samples, rate)
        history = [*history, *levels][-600:]
        quiet = max(-60, min(np.percentile(history, 10) + 8, -38))
        first, cut = divide(levels, quiet)
        if first is None:
            start = max(start, size - 3 * width)
            send(draft="")
            continue
        samples = samples[first * width:]
        start += first * width
        if cut is None:
            send(draft=words(samples))
            continue
        cut = (cut - first) * width
        text = words(samples[:cut])
        if text:
            send(line=dict(start=round(start / rate, 2), end=round((start + cut) / rate, 2), text=text), draft="")
        start += cut
        heard = start
        mx.clear_cache()


if __name__ == "__main__":
    main()
