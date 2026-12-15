#!/bin/bash
# This process lives in the tmux pane. The CLI and its private app-server
# must survive Hub upgrades together, and leave no listener when the CLI exits.
codex=$1
shift
if [ -z "$BASH_VERSION" ] || [ "$(uname -s)" != Linux ] || ! command -v ss >/dev/null ||
   ! "$codex" --help 2>/dev/null | grep -q -- '--remote <'; then
  exec "$codex" "$@"
fi

directory=$(mktemp -d /tmp/ttyd-codex.XXXXXXXXXX) || exec "$codex" "$@"
endpoint="unix://$directory/app.sock"
"$codex" app-server --listen "$endpoint" </dev/null >/dev/null 2>&1 &
server=$!
cleanup() {
  trap - EXIT
  trap '' HUP TERM
  set +m
  kill "$server" 2>/dev/null
  n=0
  while kill -0 "$server" 2>/dev/null && [ "$n" -lt 20 ]; do
    n=$((n+1))
    sleep 0.1
  done
  if kill -0 "$server" 2>/dev/null; then kill -KILL "$server" 2>/dev/null; fi
  wait "$server" 2>/dev/null
  if [ -S "$directory/app.sock" ] || [ -L "$directory/app.sock" ]; then unlink "$directory/app.sock"; fi
  rmdir "$directory"
}
trap cleanup EXIT
trap 'cleanup; exit 1' HUP TERM
count=0
while [ ! -S "$directory/app.sock" ] && kill -0 "$server" 2>/dev/null && [ "$count" -lt 100 ]; do
  count=$((count+1))
  sleep 0.05
done
if [ -S "$directory/app.sock" ]; then
  # Remote resume restores the thread's existing permissions. The CLI rejects
  # a permission override on this path. Keep the original new-thread arguments.
  if [[ ${@: -3:1} == resume && ${!#} == --yolo ]]; then
    set -- "${@:1:$#-1}"
  fi
  # Give the TUI the foreground process group so tmux sees the native editor.
  set -m
  "$codex" --remote "$endpoint" "$@"
else
  cleanup
  trap - HUP TERM
  exec "$codex" "$@"
fi
