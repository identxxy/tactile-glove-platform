#!/usr/bin/env bash
set -euo pipefail

if [[ "$(uname -s)" != "Linux" ]]; then
  echo "This setup script is only required on Linux." >&2
  exit 1
fi

if [[ "${EUID}" -ne 0 ]]; then
  echo "Run this script with sudo: sudo ./scripts/setup-linux-serial.sh" >&2
  exit 1
fi

login_user="${SUDO_USER:-}"
if [[ -z "${login_user}" || "${login_user}" == "root" ]]; then
  echo "Unable to determine the desktop user. Run the script through sudo from that user's session." >&2
  exit 1
fi

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
rule_source="${script_dir}/99-tactile-glove-platform.rules"
rule_target="/etc/udev/rules.d/99-tactile-glove-platform.rules"

if ! getent group dialout >/dev/null; then
  groupadd dialout
fi

install -m 0644 "${rule_source}" "${rule_target}"
usermod -aG dialout "${login_user}"
udevadm control --reload-rules
udevadm trigger

echo "Tactile Glove Platform serial permissions installed for ${login_user}."
echo "Unplug and reconnect the glove, then sign out and sign back in before opening Chrome."
