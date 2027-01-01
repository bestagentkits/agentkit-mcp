#!/bin/sh
# Disposable OpenSSH fixture on the integration test's private Docker network.
set -eu
mkdir -p /run/sshd /jail/inbox /etc/agentkit
users="transfer operations"
if test -f /fixture/managed.pub; then
  users="$users managed"
fi
for user in $users; do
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
AllowUsers transfer operations managed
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
if test -f /fixture/managed.pub; then
  mkdir -m 700 /managed
  touch /managed/.ak.lock /managed/public.txt
  chmod 600 /managed/.ak.lock
  chmod 644 /managed/public.txt
  chown managed /managed /managed/.ak.lock /managed/public.txt
  ln -s /jail/inbox /managed/redirect
  printf '{"rootId":"project","backend":"managed","read":true,"export":true,"write":true,"replace":true,"directory":"/managed"}' >/etc/agentkit/files.json
  cat >> /etc/agentkit/sshd_config <<'EOF'
Match User managed
  ForceCommand /usr/bin/ak-ssh-fixture file-helper /etc/agentkit/files.json
EOF
fi
# Optional acceptance fixture. Only this container can write the two counters.
if test -d /evidence; then
  mkdir -p /evidence/events
  chmod 755 /evidence/events
  touch /evidence/events/normal /evidence/events/pause
  chown operations /evidence/events/normal /evidence/events/pause
  chmod 644 /evidence/events/normal /evidence/events/pause
  cat > /etc/agentkit/helper.json <<'EOF'
{"summary":true,"disk":true,"tasks":{"task.record":{"run":"/usr/bin/record-event","verify":"/usr/bin/check-event"},"task.pause":{"run":"/usr/bin/pause-after-event","verify":"/usr/bin/check-pause"}}}
EOF
  printf '%s\n' '#!/bin/sh' 'echo done >> /evidence/events/normal' > /usr/bin/record-event
  printf '%s\n' '#!/bin/sh' 'test -s /evidence/events/normal' > /usr/bin/check-event
  printf '%s\n' '#!/bin/sh' 'echo done >> /evidence/events/pause' '/bin/sleep 15' > /usr/bin/pause-after-event
  printf '%s\n' '#!/bin/sh' 'test -s /evidence/events/pause' > /usr/bin/check-pause
  chmod 755 /usr/bin/record-event /usr/bin/check-event /usr/bin/pause-after-event /usr/bin/check-pause
  /usr/bin/ak-ssh-fixture task-digests /etc/agentkit/helper.json > /evidence/digests.json
fi
exec /usr/sbin/sshd -D -e -f /etc/agentkit/sshd_config
