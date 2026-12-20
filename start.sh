#!/usr/bin/env sh
# ---------------------------------------------------------------
#  One-command launcher (Linux / macOS)
#    ./start.sh          -> local mode, opens the WebUI in browser
#    ./start.sh server   -> server mode (LAN / remote machines)
# ---------------------------------------------------------------
set -e
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js not found. Install it from https://nodejs.org"
  exit 1
fi

if [ "$1" = "server" ]; then
  exec node gateway.js --server
else
  exec node gateway.js --open
fi
