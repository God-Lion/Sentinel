#!/usr/bin/env bash
set -euo pipefail

SESSION_DIR="/content/ssh_session"
KEY_PATH="${SESSION_DIR}/id_ed25519"
CF_SSH_TOKEN="${CF_SSH_TOKEN:-}"
CF_SSH_HOST="${CF_SSH_HOST:-}"
DRIVE_KEY_DIR="/content/drive/MyDrive/colab_ssh"

mkdir -p /root/.ssh "${SESSION_DIR}" /etc/ssh/sshd_config.d
chmod 700 /root/.ssh "${SESSION_DIR}"

if ! command -v sshd >/dev/null 2>&1; then
  apt-get update -qq && apt-get install -y -qq openssh-server >/dev/null
fi

if ! command -v cloudflared >/dev/null 2>&1; then
  curl -fsSL -o /tmp/cf.deb https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64.deb
  dpkg -i /tmp/cf.deb >/dev/null
  rm -f /tmp/cf.deb
fi

rm -f "${KEY_PATH}" "${KEY_PATH}.pub"
ssh-keygen -t ed25519 -N "" -f "${KEY_PATH}" -C "colab-session" >/dev/null

cat "${KEY_PATH}.pub" > /root/.ssh/authorized_keys
chmod 600 /root/.ssh/authorized_keys "${KEY_PATH}"

mkdir -p /run/sshd
cat >/etc/ssh/sshd_config.d/99-colab.conf <<'EOF'
PermitRootLogin prohibit-password
PubkeyAuthentication yes
PasswordAuthentication no
EOF
service ssh restart >/dev/null 2>&1 || /usr/sbin/sshd

if [ -n "${CF_SSH_TOKEN}" ]; then
  if ! pgrep -f "cloudflared tunnel.*${CF_SSH_TOKEN}" >/dev/null 2>&1; then
    nohup cloudflared tunnel --no-autoupdate run --token "${CF_SSH_TOKEN}" >/content/cloudflared_ssh.log 2>&1 &
    sleep 2
    echo "✔ Cloudflare SSH tunnel running (log: /content/cloudflared_ssh.log)"
  else
    echo "✔ Cloudflare SSH tunnel already running"
  fi
else
  echo "⚠ CF_SSH_TOKEN not set — sshd is ready on :22, set CF_SSH_TOKEN (and CF_SSH_HOST) in Colab Secrets or env to start the Cloudflare tunnel."
fi

if [ -d "/content/drive/MyDrive" ]; then
  mkdir -p "${DRIVE_KEY_DIR}"
  cp "${KEY_PATH}" "${DRIVE_KEY_DIR}/id_ed25519"
  chmod 600 "${DRIVE_KEY_DIR}/id_ed25519"
  echo "✔ Copied session private key to ${DRIVE_KEY_DIR}/id_ed25519 (delete after pulling)"
fi

echo ""
echo "=== PRIVATE KEY (save locally as ~/.ssh/colab_id_ed25519, chmod 600) ==="
cat "${KEY_PATH}"

if [ -n "${CF_SSH_HOST}" ]; then
  echo ""
  echo "=== RUN ON YOUR LOCAL MACHINE ==="
  echo "ssh -i ~/.ssh/colab_id_ed25519 -o ProxyCommand=\"cloudflared access tcp --hostname ${CF_SSH_HOST} --url %h:%p\" root@${CF_SSH_HOST}"
fi
