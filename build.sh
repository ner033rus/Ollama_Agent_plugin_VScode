#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

if command -v python3 >/dev/null 2>&1; then
  exec python3 "$ROOT/build.py"
fi

if command -v python >/dev/null 2>&1; then
  exec python "$ROOT/build.py"
fi

echo "Error: Python is not available in PATH." >&2
echo "Install Python 3 and rerun sh build.sh" >&2
exit 1
