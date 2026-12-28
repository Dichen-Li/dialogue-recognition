"""Where things live. The app itself is replaced by every install; the library never is."""

import os
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LIBRARY = Path.home() / "Library" / "Application Support" / "Dialogue Recognition"
MODELS = LIBRARY / "models"
JOBS = Path(os.environ.get("TRANSCRIBER_JOBS") or LIBRARY / "jobs").resolve()
