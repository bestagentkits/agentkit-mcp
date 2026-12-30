#!/bin/sh
# Disposable OpenSSH fixture on the integration test's private Docker network.
set -eu
mkdir -p /run/sshd /jail/inbox /etc/agentkit
for user in transfer operations; do
  useradd -m "$user" -s /bin/sh
  passwd_value=$(head -c 32 /dev/urandom | base64)
  printf '%s:%s\n' "$user" "$passwd_value" | chpasswd
  cp "/fixture/$user.pub" "/etc/agentkit/$user.pub"
  chmod 644 "/etc/agentkit/$user.pub"
done
chown transfer /jail/inbox
printf 'Alpha, β\n' > /jail/inbox/read.txt
ln -s read.txt /jail/inbox/link
printf '{"summary":true,"disk":true,"services":{"demo":{"name":"demo","restart":false}}}' > /etc/agentkit/helper.json
cp /fixture/ssh-runner /usr/bin/ak-ssh-fixture
chmod 755 /usr/bin/ak-ssh-fixture
ssh-keygen -q -t ed25519 -f /etc/agentkit/host -N ''
cat > /etc/agentkit/sshd_config <<'EOF'
HostKey /etc/agentkit/host
Port 2222
PidFile /run/sshd.pid
AllowUsers transfer operations
PasswordAuthentication no
PermitRootLogin no
KbdInteractiveAuthentication no
AuthenticationMethods publickey
AuthorizedKeysFile /etc/agentkit/%u.pub
DisableForwarding yes
PermitTTY no
PermitTunnel no
Subsystem sftp internal-sftp
Match User operations
  ForceCommand /usr/bin/ak-ssh-fixture helper /etc/agentkit/helper.json
Match User transfer
  ChrootDirectory /jail
  ForceCommand internal-sftp -u 0077
EOF
exec /usr/sbin/sshd -D -e -f /etc/agentkit/sshd_config
