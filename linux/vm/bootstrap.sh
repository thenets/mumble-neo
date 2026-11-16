#!/usr/bin/env bash
# bootstrap.sh <public key line>: run once in a fresh VM as the image's
# `admin` (through `tart exec`, by create.sh). Creates `neo` (wheel,
# passwordless sudo) with the host key in authorized_keys, and makes sshd
# key-only. Idempotent.
set -euo pipefail
pub="$1"
user="${NEO_USER:-neo}" pass="${NEO_PASSWORD:-neo}"

if ! id "$user" >/dev/null 2>&1; then
	sudo useradd -m -G wheel -c "Mumble Neo" "$user"
fi
echo "$user:$pass" | sudo chpasswd
echo "$user ALL=(ALL) NOPASSWD: ALL" | sudo tee "/etc/sudoers.d/90-$user" >/dev/null
sudo chmod 0440 "/etc/sudoers.d/90-$user"
sudo install -d -m 0700 -o "$user" -g "$user" "/home/$user/.ssh"
echo "$pub" | sudo tee "/home/$user/.ssh/authorized_keys" >/dev/null
sudo chown "$user:$user" "/home/$user/.ssh/authorized_keys"
sudo chmod 0600 "/home/$user/.ssh/authorized_keys"
sudo restorecon -R "/home/$user/.ssh" 2>/dev/null || true
# Key only, from now on (the image ships admin/admin with password login).
printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\n' |
	sudo tee /etc/ssh/sshd_config.d/10-neo-keyonly.conf >/dev/null
sudo systemctl reload sshd
echo "bootstrap: $user ready"
