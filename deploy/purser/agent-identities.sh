#!/usr/bin/env bash
# Gives each kind of office worker its own GitLab identity, so its commits, pushes and merge
# requests show up as that GitLab user instead of one shared login.
#
#   Claude workers   -> the GitLab user whose token you give for "claude"
#   Codex workers    -> ... "codex"
#   Gemini workers   -> ... "gemini"  (they run through OpenCode)
#
# How: a tiny launcher for claude / codex / opencode sits ahead of the real program on the office's
# PATH (a systemd drop-in, which deploys don't touch). It points git at that identity's own config
# (name, email, GitLab credentials) and sets GITLAB_TOKEN for glab, then starts the real program.
# GitHub keeps using the office's shared `gh` sign-in.
#
# This is attribution, not isolation: every worker runs as the same Linux user and could read the
# other identities' tokens. Give each GitLab user Developer, not Maintainer.
#
# Run as opsadmin on the VM:  bash agent-identities.sh     Safe to re-run; it asks only for what's missing.
#
# SUPERSEDED by the office's own ☰ → Secrets (docs/secrets.md): add each token there as a "GitLab
# identity" and grant it to its agent. Tokens are then rotated from the office, and nothing here is
# needed. These launchers override what Secrets hands out, so take them away once you've moved over:
#   bash agent-identities.sh --remove
set -euo pipefail
[[ $EUID -ne 0 ]] || { echo "Run as opsadmin, not root (it uses sudo)." >&2; exit 1; }
if [[ "${1:-}" == "--remove" ]]; then
  sudo rm -f /etc/systemd/system/agent-office.service.d/identities.conf
  sudo systemctl daemon-reload
  sudo systemctl restart agent-office
  sudo rm -rf /home/agentoffice/.identities
  echo "Launchers and their tokens are gone. Workers already running keep theirs until they restart."
  exit 0
fi

GITLAB_HOST=gitlab.purser.cloud
RUN_USER=agentoffice
RUN_HOME=/home/agentoffice
ID_DIR=$RUN_HOME/.identities
REAL_BIN=$RUN_HOME/.local/bin
AGENTS=("claude:claude" "codex:codex" "gemini:opencode")   # identity:program

ask() { local v; read -rsp "$1: " v </dev/tty; echo >&2; printf '%s' "$v"; }
as_user() { sudo -u "$RUN_USER" -H "$@"; }

as_user install -d -m 700 "$ID_DIR" "$ID_DIR/bin"

for pair in "${AGENTS[@]}"; do
  agent=${pair%%:*}; prog=${pair##*:}
  dir=$ID_DIR/$agent
  echo
  echo "== $agent workers (program: $prog)"
  if ! as_user test -x "$REAL_BIN/$prog"; then
    echo "   $REAL_BIN/$prog isn't installed; skipping."
    continue
  fi
  if as_user test -s "$dir/token"; then
    echo "   already set up as $(as_user git config -f "$dir/gitconfig" user.name). Delete $dir to change it."
  else
    tok=$(ask "   GitLab token for the $agent workers' user (Enter to skip)")
    [[ -n "$tok" ]] || { echo "   skipped"; continue; }
    if ! info=$(curl -fsS -H "PRIVATE-TOKEN: $tok" "https://$GITLAB_HOST/api/v4/user"); then
      echo "   GitLab rejected that token; skipping $agent." >&2
      continue
    fi
    as_user install -d -m 700 "$dir"
    # Name, username and commit email come from GitLab itself, so commits link to that user.
    printf '%s' "$info" | as_user env TOK="$tok" DIR="$dir" HOSTNAME_="$GITLAB_HOST" RUN_HOME="$RUN_HOME" python3 -c '
import json, os, sys
u = json.load(sys.stdin)
d, tok, host, home = os.environ["DIR"], os.environ["TOK"], os.environ["HOSTNAME_"], os.environ["RUN_HOME"]
uid, uname, name = u["id"], u["username"], u["name"]
email = u.get("commit_email") or u.get("public_email") or u.get("email") or f"{uid}-{uname}@users.noreply.{host}"
os.umask(0o077)
open(f"{d}/token", "w").write(tok)
open(f"{d}/git-credentials", "w").write(f"https://{uname}:{tok}@{host}\n")
cred = f"https://{host}"
open(f"{d}/gitconfig", "w").write(
    f"[include]\n\tpath = {home}/.gitconfig\n"
    f"[user]\n\tname = {name}\n\temail = {email}\n"
    f"[credential \"{cred}\"]\n\thelper =\n\thelper = store --file {d}/git-credentials\n")
print(f"   {name} (@{uname}), commits as <{email}>")
'
  fi
  # The launcher: same name as the real program, earlier on the office's PATH.
  as_user tee "$ID_DIR/bin/$prog" >/dev/null <<EOF
#!/bin/sh
# Agent Office identity launcher for $agent workers (deploy/purser/agent-identities.sh).
id=$dir
if [ -s "\$id/token" ]; then
  export GIT_CONFIG_GLOBAL="\$id/gitconfig"
  export GITLAB_TOKEN="\$(cat "\$id/token")" GITLAB_HOST=$GITLAB_HOST
fi
exec $REAL_BIN/$prog "\$@"
EOF
  as_user chmod 755 "$ID_DIR/bin/$prog"
done

echo
echo "== Office PATH"
sudo install -d -m 755 /etc/systemd/system/agent-office.service.d
sudo tee /etc/systemd/system/agent-office.service.d/identities.conf >/dev/null <<EOF
# Agent Office identity launchers first (deploy/purser/agent-identities.sh).
[Service]
Environment=PATH=$ID_DIR/bin:$REAL_BIN:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
EOF
sudo systemctl daemon-reload
sudo systemctl restart agent-office
echo "   office restarted with the launchers first on its PATH"
echo
echo "New workers use these identities. Workers already running keep the old one until they're sent home."
