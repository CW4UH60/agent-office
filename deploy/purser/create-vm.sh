#!/usr/bin/env bash
# Run ON THE PROXMOX HOST as root. Creates a new, dedicated Ubuntu 24.04 VM for Agent Office.
# Never touches an existing VM, host networking or storage. Adapted from the FMPP
# infra/proxmox/create-linux-vm.sh.
#
#   bash create-vm.sh [vmid] [storage] [ssh-public-key-file]
#   defaults: 923 fast-vm /root/.ssh/authorized_keys  (every key root on the host accepts)
#
# This VM is NOT the FMPP runner VM. FMPP's CI.md requires that runner stay FMPP-only.
set -euo pipefail
vmid=${1:-923}
storage=${2:-fast-vm}
public_key=${3:-/root/.ssh/authorized_keys}
name=agent-office
pin=04e8f2461a16a44e78a370284471f29616cdd9baf1893df25807b71f985b6c94   # FMPP's reviewed build

[[ "$vmid" =~ ^[0-9]+$ ]] || { echo "VMID must be a number" >&2; exit 1; }
[[ -s "$public_key" ]] || { echo "No such key file: $public_key" >&2; exit 1; }
pvesm status --storage "$storage" >/dev/null || { echo "Unknown storage: $storage" >&2; exit 1; }
if qm status "$vmid" >/dev/null 2>&1; then
  echo "Refusing to modify existing VM $vmid" >&2; exit 1
fi
# Prefer FMPP's pinned image; otherwise the Ubuntu 24.04 cloud image already on bulk-iso.
image=""
for candidate in \
  /bulk/iso/template/iso/fmpp-migration-20261105/ubuntu-24.04-server-cloudimg-amd64.img \
  "$(pvesm path bulk-iso:iso/ubuntu-24.04-noble-server-cloudimg-amd64.img 2>/dev/null)"; do
  [[ -n "$candidate" && -f "$candidate" ]] && { image=$candidate; break; }
done
[[ -n "$image" ]] || { echo "No Ubuntu 24.04 cloud image found on bulk-iso" >&2; exit 1; }
sum=$(sha256sum "$image" | cut -d' ' -f1)
if [[ "$sum" == "$pin" ]]; then echo "Image: $image (matches FMPP's reviewed pin)"
else echo "Image: $image"; echo "  sha256 $sum (not FMPP's pinned build; record this)"; fi
echo "SSH keys the VM's 'opsadmin' user will accept:"
grep -v '^\s*#' "$public_key" | awk 'NF{print "  " $1 " ..." $NF}'

snippet="/bulk/iso/snippets/${name}-$(date +%Y%m%d).yaml"
[[ ! -e "$snippet" ]] || { echo "Refusing to overwrite $snippet" >&2; exit 1; }
install -d -m0755 /bulk/iso/snippets
cat >"$snippet" <<'YAML'
#cloud-config
package_update: true
package_upgrade: true
ssh_pwauth: false
disable_root: true
timezone: America/Chicago
packages: [qemu-guest-agent, git, ca-certificates, curl, ufw, chrony]
write_files:
  - path: /etc/ssh/sshd_config.d/60-agent-office.conf
    permissions: '0644'
    content: |
      PasswordAuthentication no
      KbdInteractiveAuthentication no
      PermitRootLogin no
      X11Forwarding no
runcmd:
  - [systemctl, enable, --now, qemu-guest-agent]
  - [systemctl, enable, --now, chrony]
  # Nothing inbound except SSH from the LAN. Cloudflare's tunnel is outbound-only.
  - [ufw, default, deny, incoming]
  - [ufw, default, allow, outgoing]
  - [ufw, allow, from, 192.168.68.0/22, to, any, port, '22', proto, tcp]
  - [ufw, --force, enable]
  - [systemctl, restart, ssh.socket]
  - [systemctl, enable, --now, fstrim.timer]
YAML

# Agents compile, run tests and dev servers: give them room. Adjust to taste.
qm create "$vmid" --name "$name" --memory 16384 --balloon 8192 --cores 8 \
  --cpu host --machine q35 --scsihw virtio-scsi-single \
  --net0 virtio,bridge=vmbr0,firewall=1 --serial0 socket --vga serial0 \
  --agent enabled=1,fstrim_cloned_disks=1 --ostype l26 --onboot 1 \
  --tags 'agent-office;linux' \
  --description 'Agent Office (github.com/AgentSystemLabs/agent-office), deployed from gitlab.purser.cloud/agent-office/agent-office. Reached only through its own Cloudflare tunnel.'
qm importdisk "$vmid" "$image" "$storage" --format raw
qm set "$vmid" --scsi0 "$storage:vm-$vmid-disk-0,discard=on,iothread=1,ssd=1" \
  --ide2 "$storage:cloudinit" --boot order=scsi0 --ciuser opsadmin \
  --sshkeys "$public_key" --ipconfig0 ip=dhcp \
  --cicustom "vendor=bulk-iso:snippets/$(basename "$snippet")"
qm resize "$vmid" scsi0 120G
qm start "$vmid"
echo "Started VM $vmid ($name). Its IP shows in the Proxmox Summary tab once the guest agent is up."
