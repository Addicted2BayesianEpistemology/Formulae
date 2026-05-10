#!/bin/bash
# Double-click this file in Finder to start Formulae.
# It will install dependencies on first run, then start the local server
# and open the app in your default browser.

set -e

# cd to the directory containing this script
DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"
cd "$DIR"

# Make sure /Library/TeX/texbin is on PATH (default MacTeX location)
if [ -d "/Library/TeX/texbin" ]; then
  export PATH="/Library/TeX/texbin:$PATH"
fi

# Check Node
if ! command -v node >/dev/null 2>&1; then
  echo
  echo "  ✗ Node.js is not installed."
  echo "    Install it from https://nodejs.org (LTS), then double-click this file again."
  echo
  read -n 1 -s -r -p "  Press any key to close this window…"
  exit 1
fi

# Install deps on first run
if [ ! -d "node_modules" ]; then
  echo "  Installing dependencies (one-time)…"
  npm install --silent
fi

PORT=${PORT:-4711}
URL="http://localhost:$PORT"

# Open the browser shortly after the server starts
( sleep 1 && open "$URL" ) &

echo
echo "  ── Formulae ──────────────────────────────────"
echo "  Running at $URL"
echo "  Press Ctrl+C to stop."
echo "  ──────────────────────────────────────────────"
echo

PORT=$PORT exec node server.js
