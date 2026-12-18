#!/usr/bin/env bash
# Run ONCE on the new agent-office VM, as the `opsadmin` user (it uses sudo):
#
#   curl -fsSL -H "PRIVATE-TOKEN: <your token>" \
#     "https://gitlab.purser.cloud/api/v4/projects/agent-office%2Fagent-office/repository/files/deploy%2Fpurser%2Fbootstrap-vm.sh/raw?ref=main" -o bootstrap-vm.sh
#   bash bootstrap-vm.sh
#
# It asks for three secrets (typed, not echoed, never saved in shell history):
#   1. the GitLab deploy token (read_repository) for agent-office/agent-office
#   2. the Cloudflare tunnel token for the new "agent-office" tunnel
#   3. the GitLab runner authentication token (glrt-…) for the new project runner
# and then:
#   - installs Agent Office as a systemd service on 127.0.0.1:4600 (the repo's own provision.sh)
#   - installs cloudflared as a service for that tunnel (outbound only; no inbound ports)
#   - installs a GitLab Runner (shell executor) for this project only, and lets it run
#     /usr/local/sbin/agent-office-deploy, and nothing else, as root
# Safe to re-run: each step checks what's already there.
set -euo pipefail
[[ $EUID -ne 0 ]] || { echo "Run as the opsadmin user, not root (it uses sudo)." >&2; exit 1; }
step() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
ask() { local v; read -rsp "$1: " v </dev/tty; echo >&2; printf '%s' "$v"; }

GITLAB=https://gitlab.purser.cloud
PROJECT=agent-office/agent-office

step "1/4 GitLab deploy token (so the VM can pull the app)"
if sudo test -s /etc/agent-office-deploy/app-repo; then
  echo "    already set; delete /etc/agent-office-deploy/app-repo to change it"
else
  dt_user=$(read -rp "Deploy token username (gitlab+deploy-token-N): " u </dev/tty; printf '%s' "$u")
  dt_pass=$(ask "Deploy token value")
  sudo install -d -m 700 /etc/agent-office-deploy
  printf 'https://%s:%s@%s/%s.git\n' "$dt_user" "$dt_pass" "${GITLAB#https://}" "$PROJECT" |
    sudo tee /etc/agent-office-deploy/app-repo >/dev/null
  sudo chmod 600 /etc/agent-office-deploy/app-repo
  sudo git ls-remote "$(sudo cat /etc/agent-office-deploy/app-repo)" main >/dev/null ||
    { echo "That token can't read $PROJECT. Check it and re-run." >&2; sudo rm -f /etc/agent-office-deploy/app-repo; exit 1; }
fi

step "2/4 Agent Office (first install; prints your one-time claim link at the end)"
tmp=$(mktemp -d); trap 'sudo rm -rf "$tmp"' EXIT
sudo git clone --quiet --depth 1 --branch main "$(sudo cat /etc/agent-office-deploy/app-repo)" "$tmp/src"
sudo install -m 755 -o root -g root "$tmp/src/deploy/purser/agent-office-deploy" /usr/local/sbin/agent-office-deploy
# Cloudflare's tunnel is a reverse proxy: secure cookies, and real visitor IPs for sign-in limits.
sudo install -d -m 755 /etc/agent-office && sudo touch /etc/agent-office/trust-proxy
# Run here, not in CI, so the one-time claim link prints to your terminal only. setsid detaches the
# terminal so provision.sh skips its GitHub sign-in prompt (no GitHub for now; sign in later with
# `gh auth login` from any desk in the office).
sudo setsid --wait env APP_REPO="$(sudo cat /etc/agent-office-deploy/app-repo)" APP_REF=main \
  bash "$tmp/src/deploy/provision.sh" </dev/null
echo "    The link above says http://localhost:4600/claim?t=…  Use https://<your office hostname>/claim?t=… instead once the tunnel is up."

step "3/4 Cloudflare tunnel connector"
if systemctl is-active --quiet cloudflared; then
  echo "    cloudflared is already running"
else
  sudo install -d -m 755 /usr/share/keyrings
  curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg | sudo tee /usr/share/keyrings/cloudflare-main.gpg >/dev/null
  echo "deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main" |
    sudo tee /etc/apt/sources.list.d/cloudflared.list >/dev/null
  sudo apt-get update -qq && sudo apt-get install -y -qq cloudflared
  cf_token=$(ask "Cloudflare tunnel token")
  sudo cloudflared service install "$cf_token"
  systemctl is-active --quiet cloudflared && echo "    cloudflared is running"
fi

step "4/4 GitLab Runner (shell executor, this project only)"
if ! command -v gitlab-runner >/dev/null; then
  curl -fsSL https://packages.gitlab.com/install/repositories/runner/gitlab-runner/script.deb.sh | sudo bash >/dev/null
  sudo apt-get install -y -qq gitlab-runner
fi
if sudo gitlab-runner list 2>&1 | grep -q agent-office; then
  echo "    runner already registered"
else
  rt=$(ask "Runner authentication token (glrt-…)")
  sudo gitlab-runner register --non-interactive --url "$GITLAB" --token "$rt" \
    --executor shell --name agent-office
fi
# The runner may run the deploy wrapper as root, and nothing else.
echo 'gitlab-runner ALL=(root) NOPASSWD: /usr/local/sbin/agent-office-deploy' |
  sudo tee /etc/sudoers.d/agent-office-deploy >/dev/null
sudo chmod 440 /etc/sudoers.d/agent-office-deploy
sudo visudo -cqf /etc/sudoers.d/agent-office-deploy

echo
echo "Done. Next: finish the Cloudflare Access policy, open the office through the tunnel, claim it,"
echo "then run the 'deploy' job once from GitLab to prove the pipeline."
