#!/bin/zsh
# Start AlgoSim: open http://127.0.0.1:8000 (login via /login once a day)
cd "$(dirname "$0")"
[ -d frontend/dist ] || (cd frontend && npm install && npx vite build)
exec .venv/bin/uvicorn backend.main:app --host 127.0.0.1 --port 8000
