#!/usr/bin/env bash
# Starts a Lyrcloud workspace: restores the home folder, then runs code-server and ttyd on loopback
# and the gate on :8080. When the gate exits (idle, session limit or Stop) the container stops.
set -uo pipefail

if [ -n "${LYR_RESTORE_URL:-}" ]; then
  echo "Restoring your files…"
  if curl -sS --fail --retry 3 "$LYR_RESTORE_URL" -o /tmp/home.tar.zst; then
    zstd -q -d -c /tmp/home.tar.zst | tar -C "$HOME" -xf - && echo "Restored." || echo "Couldn't unpack the saved files; starting fresh."
    rm -f /tmp/home.tar.zst
  else
    echo "Couldn't download the saved files; starting fresh."
  fi
fi
unset LYR_RESTORE_URL

mkdir -p "$HOME/projects" "$HOME/.local/share/code-server/User"
[ -f "$HOME/.local/share/code-server/User/settings.json" ] || cp /opt/lyr/settings.json "$HOME/.local/share/code-server/User/settings.json"
[ -f "$HOME/.gitconfig" ] || { git config --global init.defaultBranch main; git config --global pull.rebase false; }
[ -f "$HOME/.bashrc" ] || cp /etc/skel/.bashrc "$HOME/.bashrc"
grep -q 'lyr-welcome' "$HOME/.bashrc" || cat >> "$HOME/.bashrc" <<'RC'
# lyr-welcome
[ "$PWD" = "$HOME" ] && builtin cd "$HOME/projects"
export PS1='\[\e[1;36m\]lyrcloud\[\e[0m\]:\[\e[1;34m\]\w\[\e[0m\]\$ '
RC

code-server --bind-addr 127.0.0.1:8081 --auth none --disable-telemetry --disable-update-check \
  --disable-workspace-trust "$HOME/projects" >/tmp/code-server.log 2>&1 &
ttyd --interface lo --port 7681 --base-path /terminal --writable \
  -t titleFixed="Lyrcloud terminal" -t fontSize=15 --cwd "$HOME/projects" bash -l >/tmp/ttyd.log 2>&1 &

# The gate is the main process: tini forwards Stop's SIGTERM to it, it saves the files and exits.
exec node /opt/lyr/gate.mjs
