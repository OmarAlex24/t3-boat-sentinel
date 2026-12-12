#!/bin/bash
# Install the Mac's usage-only Sentinel independently of the source checkout.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
if [[ "$(uname -s)" != Darwin || $# -lt 3 ]]; then
  echo "Usage on macOS: [SENTINEL_CT=101] bash scripts/install-usage-archive.sh SSH_HOST ABSOLUTE_STATE_DIR DEFAULT_ENV [ENV ...]" >&2
  exit 1
fi
dir="$HOME/Library/Application Support/T3 Sentinel History"
label="dev.t3-sentinel.history"
agent="$HOME/Library/LaunchAgents/$label.plist"
domain="gui/$(id -u)"
bun="$(command -v bun)"
mkdir -p "$dir" "$(dirname "$agent")"
for app in "/Applications/T3 Code (Nightly).app" "/Applications/T3 Code.app"; do
  if [[ -f "$app/Contents/Info.plist" ]]; then
    export T3_VERSION="$(plutil -extract CFBundleShortVersionString raw "$app/Contents/Info.plist")"
    break
  fi
done
bun build scripts/usage-archive.ts --target=bun --outfile="$dir/history.new.mjs"
"$bun" "$dir/history.new.mjs" setup "$@"
mv "$dir/history.new.mjs" "$dir/history.mjs"
plutil -create xml1 "$agent.new"
plutil -insert Label -string "$label" "$agent.new"
plutil -insert ProgramArguments -array "$agent.new"
plutil -insert ProgramArguments.0 -string "$bun" "$agent.new"
plutil -insert ProgramArguments.1 -string "$dir/history.mjs" "$agent.new"
plutil -insert ProgramArguments.2 -string serve "$agent.new"
plutil -insert KeepAlive -bool YES "$agent.new"
plutil -insert StandardErrorPath -string "$dir/errors.log" "$agent.new"
plutil -insert ThrottleInterval -integer 60 "$agent.new"
plutil -lint "$agent.new"
mv "$agent.new" "$agent"
if launchctl print "$domain/$label" >/dev/null 2>&1; then
  launchctl bootout "$domain/$label"
fi
launchctl bootstrap "$domain" "$agent"
for attempt in {1..20}; do
  if curl -fsS --max-time 1 --noproxy '*' http://127.0.0.1:47361/.well-known/t3/environment 2>/dev/null | grep -q 'Sentinel History'; then
    break
  fi
  if [[ $attempt == 20 ]]; then
    echo "Sentinel History did not start. Check $dir/errors.log" >&2
    exit 1
  fi
  sleep 1
done
printf '#!/bin/bash\nexec %q %q pair\n' "$bun" "$dir/history.mjs" > "$dir/Pair.command"
chmod 700 "$dir/Pair.command"
echo "Installed. Run \"$dir/Pair.command\" to connect T3 Code."
