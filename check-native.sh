#!/usr/bin/env bash
# Rebuild native modules a Node upgrade broke; non-zero = don't restart.
set -euo pipefail
cd "$(dirname "$0")"

# Test with the service's Node, not whichever one the caller's PATH finds.
UNIT="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/agent-remote.service"
if [ -f "$UNIT" ]; then
  unit_path="$(sed -n 's/^Environment=PATH=//p' "$UNIT" | tail -n1)"
  if [ -n "$unit_path" ]; then export PATH="$unit_path"; fi
fi

loads() {
  case "$1" in
    # The binary is only loaded once a database is opened.
    better-sqlite3) node -e 'new (require("better-sqlite3"))(":memory:").close()' ;;
    *) node -e 'require(process.argv[1])' "$1" ;;
  esac
}

for mod in better-sqlite3 node-pty; do
  if loads "$mod" 2>/dev/null; then continue; fi
  echo "$mod doesn't load on Node $(node -v), rebuilding..."
  # Fresh inodes: overwriting a binary the live server has mapped can crash it.
  for bin in "node_modules/$mod"/build/Release/*.node; do
    if [ -f "$bin" ]; then cp -p "$bin" "$bin.tmp" && mv "$bin.tmp" "$bin"; fi
  done
  if ! npm rebuild "$mod" || ! loads "$mod"; then
    echo "error: $mod still doesn't load, not restarting" >&2
    exit 1
  fi
done
echo "Native modules OK (Node $(node -v))."
