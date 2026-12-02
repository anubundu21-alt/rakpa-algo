# Vercel entry point: serves the FastAPI backend (/api/*, /login, /callback)
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from backend.main import app  # noqa: E402,F401
