# Dialogue Recognition

A Mac app that turns long recordings with several speakers into searchable text. It handles
Chinese, English and a mix of both, keeps speaker labels consistent through the whole recording,
and runs on the Mac's own GPU. Once installed it works offline: recordings are never uploaded.

- Record in the app and watch the text appear as people speak.
- See each recording as a waveform in the colours of its speakers. Select several to save or delete them together.
- Import audio or video of any length, or a recording that already has subtitles.
- All recordings are in a sidebar. Sort them by date, name or length, or drag them into your own order.
- Works with the mouse, the trackpad and, on a Mac with a touchscreen, with a finger.
- Say how many people speak, if you know, when you import or record. Recognize a recording again at any time and
  switch between the results.
- Click any sentence to hear it, search across all recordings, rename or merge speakers, correct text.
- Export one MP4 with the recording and its subtitles. It plays in video players such as VLC and
  opens in the app again without transcribing. SRT, Word, text, Markdown and HTML are available too.

中文使用说明：[使用说明.md](使用说明.md)

## Install

Needs a Mac with Apple silicon, macOS 14 or later, and about 8 GB of free space.
Developed and tested on macOS 27.2.

```bash
xcode-select --install
brew install git uv ffmpeg
git clone https://github.com/Dichen-Li/dialogue-recognition.git
cd dialogue-recognition
./install.sh
```

Skip the first line if Apple's command line tools are already installed.
[Homebrew](https://brew.sh) provides `brew`.

`install.sh` prepares Python and the packages, runs the tests, downloads the models (about 6 GB, first
time only), builds the app on your Mac and puts it in Applications. Open **Dialogue Recognition**
from there, or from Spotlight or Launchpad.

The installed app does not use the cloned folder, but it does need FFmpeg to stay installed.

| What | Where |
|---|---|
| App, with Python and all packages | `/Applications/Dialogue Recognition.app` |
| Recordings, transcripts and models | `~/Library/Application Support/Dialogue Recognition` |

To update, run `git pull && ./install.sh`. Recordings and models are kept. To uninstall, delete both items in the table and
`/opt/homebrew/bin/dialogue`; the second item contains your recordings.

## Record

Press the red button, or ⌘N. The window shows the sound level, the time and a live draft of the text, about a second behind
the speaker. Pause as often as you like, then press **Done**, give the recording a name and choose a format.

Telling speakers apart needs the whole recording, so the app transcribes it once more after you press Done and
replaces the draft. That takes a few minutes for an hour of sound; you can choose the format right away and it saves when ready.

The sound is written to disk as you speak. If the app quits, the recording is transcribed the next time it opens.
macOS asks for access to the microphone the first time, and may ask again after an update. Only the microphone is
recorded, not the sound of other apps, so use the loudspeaker rather than headphones for a call.

## Command line

`install.sh` also adds the `dialogue` command. It transcribes recordings and saves each one as an MP4 with
subtitles next to the original, which is never changed.

```bash
dialogue meeting.m4a
dialogue ~/Recordings
dialogue meeting.m4a --format mp4,srt,docx --output ~/Desktop --words "MLX, Qwen"
```

A folder means every recording directly inside it. Results that already exist are kept unless you add `--overwrite`.
The recordings also appear in the app. After naming the speakers there, run the same command with `--overwrite`
to save the files again with the names; nothing is transcribed twice. It works whether or not the app is open.
`dialogue --help` lists the options.

| Option | Meaning |
|---|---|
| `--format mp4,srt,docx,txt,md,html` | One or more output formats; `mp4` if left out |
| `--output FOLDER` | Where to save; next to the recording if left out |
| `--words "A, B"` | Names and terms that help recognition |
| `--overwrite` | Replace results that already exist |
| `--no-progress` | Print results only, without the progress bar |
| `--open` | Also open the app to show the recording |

Several commands can run at once in different windows. They share one queue, so recordings are transcribed one at a time.

## Change the code

1. Edit the files in the cloned folder.
2. Run `./install.sh` to test, rebuild and reinstall. Changes do not reach the app until you do.
3. Save them to GitHub:

   ```bash
   git add -A
   git commit -m "Describe the change"
   git push
   ```

To try a change in the browser before installing it, with a separate, empty library:

```bash
TRANSCRIBER_JOBS="$PWD/build/jobs" build/python/bin/python3 -B -m app.server
```

| Path | Contents |
|---|---|
| `app/engine.py` | Transcription and speaker recognition |
| `app/server.py`, `importer.py`, `export.py`, `media.py` | Local server, import and export |
| `app/record.py` | Recording and its live text |
| `app/cli.py` | The `dialogue` command |
| `app/static/` | The interface |
| `macapp/` | Mac window, microphone and waveform, icon and app details |
| `tests/` | Tests, run by every install |
| `requirements.txt`, `models.txt` | Exact package and model versions |

## Models

| Model | Used for | License |
|---|---|---|
| [MOSS-Transcribe-Diarize 0.9B, MLX](https://huggingface.co/vanch007/mlx-MOSS-Transcribe-Diarize), from [OpenMOSS-Team](https://huggingface.co/OpenMOSS-Team/MOSS-Transcribe-Diarize) | Transcription | Apache 2.0 |
| [Qwen3-ASR 1.7B 8-bit, MLX](https://huggingface.co/mlx-community/Qwen3-ASR-1.7B-8bit), from [Qwen](https://huggingface.co/Qwen/Qwen3-ASR-1.7B) | Retrying missed or faulty passages | Apache 2.0 |
| [speakrs models](https://huggingface.co/avencera/speakrs-models), from pyannote | Telling speakers apart | CC BY 4.0 |

Overlapping speech, distant microphones and noise cause more errors. Check important passages against the recording.

## License

The code is under the [MIT License](LICENSE). The models and packages keep their own licenses.
