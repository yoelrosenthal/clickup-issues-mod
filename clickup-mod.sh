#!/bin/sh
# ClickUp mod for T3 Code on macOS and Linux. From a terminal or a scheduler:
#   sh clickup-mod.sh [install | update | status | uninstall | schedule [--every <minutes>] | unschedule]
#   options: --wait --start --log <file.log> --asar <path>
# With no command it installs, waiting for T3 Code to be quit if it must change, and starts it after.
# Exit codes: 0 done, 1 not installed (status), 2 error, 3 needs sudo, 4 T3 Code is open or
# updating (nothing changed). In a terminal it asks for sudo when T3 Code's files in /opt need it.
# It runs install.ts with T3 Code's own runtime, so Node need not be installed.
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
[ $# -eq 0 ] && set -- install --wait --start

runtime=""
for name in "T3 Code (Nightly)" "T3 Code (Beta)" "T3 Code"; do
  for exe in "/Applications/$name.app/Contents/MacOS/"* "$HOME/Applications/$name.app/Contents/MacOS/"* "/opt/$name/t3code"; do
    if [ -f "$exe" ] && [ -x "$exe" ]; then runtime=$exe; break 2; fi
  done
done
if [ -n "$runtime" ]; then
  set -- env ELECTRON_RUN_AS_NODE=1 ELECTRON_NO_ASAR=1 "$runtime" "$here/install.ts" "$@"
elif command -v node >/dev/null; then
  set -- node "$here/install.ts" "$@"
else
  echo "T3 Code wasn't found, and Node isn't installed. Pass --asar <path to app.asar>, with Node 22.18 or newer." >&2
  exit 2
fi

"$@"
code=$?
# Only someone at a terminal can type a password; a scheduler gets exit code 3.
if [ "$code" -eq 3 ] && [ -t 0 ]; then
  echo "Asking for your password to change T3 Code's files."
  sudo "$@"
  code=$?
fi
exit "$code"
