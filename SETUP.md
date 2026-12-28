# Set up on another Mac

Needs an Apple silicon Mac and about 7 GB of free space. Tested on macOS 27.2 with
Python 3.12.13, FFmpeg 8.1, Swift 6.2 and uv 0.11. Everything runs offline after this setup.

Run these in the project folder, in order.

1. Tools: Apple's command line tools, plus [uv](https://docs.astral.sh/uv/) and FFmpeg from [Homebrew](https://brew.sh).

   ```bash
   xcode-select --install
   brew install uv ffmpeg
   ```

2. Python packages, at the exact versions in `requirements.txt`.

   ```bash
   uv venv --python 3.12 .venv
   uv pip install --python .venv/bin/python -r requirements.txt
   ```

3. Models (about 6 GB), at the exact revisions below. No account is needed.

   ```bash
   .venv/bin/hf download vanch007/mlx-MOSS-Transcribe-Diarize --revision 810767dc34a502af3b93360c27ee40c7d6242b69 --local-dir models/moss-td
   .venv/bin/hf download mlx-community/Qwen3-ASR-1.7B-8bit --revision a8379a2e2f9e313c9292cdf1af4055ab56d50d55 --local-dir models/qwen3-asr-1.7b-8bit
   .venv/bin/hf download avencera/speakrs-models --revision 38591841aca2fc658a56acc850b19cc95ef7af7e --local-dir models/speakrs
   ```

4. Check, then build the app into this folder.

   ```bash
   .venv/bin/python -m unittest discover -s tests
   macapp/build.sh . .
   ```

The app remembers where this folder is. After moving the folder, run the last command again.

## Models

| Folder in `models/` | Source | Used for | License |
|---|---|---|---|
| `moss-td` | [vanch007/mlx-MOSS-Transcribe-Diarize](https://huggingface.co/vanch007/mlx-MOSS-Transcribe-Diarize), from OpenMOSS-Team/MOSS-Transcribe-Diarize | Transcription | Apache 2.0 |
| `qwen3-asr-1.7b-8bit` | [mlx-community/Qwen3-ASR-1.7B-8bit](https://huggingface.co/mlx-community/Qwen3-ASR-1.7B-8bit), from Qwen/Qwen3-ASR-1.7B | Retrying missed or faulty passages | Apache 2.0 |
| `speakrs` | [avencera/speakrs-models](https://huggingface.co/avencera/speakrs-models), from pyannote models | Telling speakers apart | CC BY 4.0 |
