#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

if [ ! -f "data/gmic_studio.json" ]; then
  echo "ERROR: data/gmic_studio.json is missing!"
  echo "Copy gmic_studio.json and thumbnails/ into $(pwd)/data/ then run ./run.sh"
  exit 1
fi

if [ ! -x "data/gmic" ]; then
  echo "ERROR: 'data/gmic' executable not found or not executable!"
  echo "Place your hardened gmic binary at $(pwd)/data/gmic (chmod +x)."
  exit 1
fi

echo "Starting G'MIC Studio Backend on http://127.0.0.1:8000 ..."
backend/.venv/bin/python -m uvicorn main:app --app-dir backend --host 127.0.0.1 --port 8000 &
BACKEND_PID=$!

cleanup() {
  echo ""
  echo "Stopping server..."
  kill "${BACKEND_PID}" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

echo "Starting G'MIC Studio Frontend on http://localhost:5173 ..."
(cd frontend && npm run dev)
