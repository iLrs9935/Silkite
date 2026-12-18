set -eu
command -v wmctrl >/dev/null
for app in codex antigravity; do
  if [ "$app" = codex ]; then [ "$NS_CODEX" = 1 ] || continue
  else [ "$NS_ANTIGRAVITY" = 1 ] || continue; fi
  pid=$(wmctrl -lpx | awk -v app="$app" 'tolower($4)==app"."app" {print $3;exit}')
  if [ -z "$pid" ] || { [ "$NS_MODE" = restart ] && ! command -v "$app" >/dev/null; }; then echo idle; continue; fi
  exe=$(readlink "/proc/$pid/exe" || true)
  if [ "$(basename "$exe" | tr '[:upper:]' '[:lower:]')" != "$app" ]; then echo denied; continue; fi
  if [ "$NS_MODE" = inspect ]; then echo running; continue; fi
  wmctrl -lpx | awk -v pid="$pid" '$3==pid {print $1}' | while read -r id; do wmctrl -ic "$id"; done
  i=0
  while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 15 ]; do sleep 1; i=$((i+1)); done
  if kill -0 "$pid" 2>/dev/null; then echo timeout; elif [ "$NS_MODE" = close ]; then echo closed; else
    nohup "$app" </dev/null >/dev/null 2>&1 &
    echo opened
  fi
done
