#!/usr/bin/env bash
# Disposable Ubuntu 24.04 systemd VM only. Run from apps/ssh-runner:
# AK_SSH_DISPOSABLE_VM=1 bash testdata/systemd.sh
# Requires Go, OpenSSH server/client, openssl, dbus, polkitd and sudo -n or root.
set -euo pipefail
umask 077
[[ ${AK_SSH_DISPOSABLE_VM:-} == 1 && -d /run/systemd/system && $(cat /proc/1/comm) == systemd ]] ||
  { echo "Requires an explicitly opted-in disposable systemd VM" >&2; exit 2; }
if [[ ${1:-} != --fixture ]]; then
  build=$(mktemp -d)
  trap 'rm -f "$build/ssh-runner" "$build/runner.test"; rmdir "$build"' EXIT
  CGO_ENABLED=0 go build -o "$build/ssh-runner" .
  CGO_ENABLED=0 go test -c -o "$build/runner.test" .
  if (( EUID == 0 )); then
    bash "$0" --fixture "$build"
  else
    sudo -n env AK_SSH_DISPOSABLE_VM=1 bash "$0" --fixture "$build"
  fi
  exit
fi
(( EUID == 0 )) || exit 2
for cmd in /usr/bin/systemctl /usr/bin/pkcheck /usr/sbin/sshd ssh-keygen openssl setpriv; do
  command -v "$cmd" >/dev/null || { echo "Missing $cmd" >&2; exit 2; }
done
dir=$(mktemp -d /var/lib/ak-ssh-test-XXXXXXXX)
suffix=${dir##*-}
user=akssh${suffix,,}
unit=ak-ssh-fixture-${suffix}.service
unitfile=/run/systemd/system/$unit
rule=/etc/polkit-1/rules.d/00-ak-ssh-$suffix.rules
cleanup() {
  set +e
  if [[ -n ${server:-} ]]; then kill "$server"; wait "$server"; fi
  if [[ -n ${probe:-} ]]; then kill "$probe" 2>/dev/null; wait "$probe"; fi
  if [[ -f $rule ]]; then rm "$rule"; fi
  if [[ -f $rule.tmp ]]; then rm "$rule.tmp"; fi
  if [[ -f $unitfile ]]; then
    systemctl stop "$unit"
    rm "$unitfile"
    systemctl daemon-reload
  fi
  if [[ -n ${created:-} ]]; then userdel "$user"; fi
  find "$dir" -depth -delete
}
[[ ! -e $unitfile && ! -e $rule ]] || { rmdir "$dir"; exit 2; }
trap cleanup EXIT
trap 'exit 1' INT TERM
chmod 755 "$dir"
install -m 755 "$2/ssh-runner" "$dir/helper"
install -dm 700 "$dir/private"
install -m 700 "$2/runner.test" "$dir/private/runner.test"
useradd --no-create-home --home-dir "$dir" --shell /bin/sh "$user"
created=1
printf '%s:%s\n' "$user" "$(openssl rand -hex 32)" | chpasswd
ssh-keygen -q -t ed25519 -N '' -f "$dir/private/host"
ssh-keygen -q -t ed25519 -N '' -f "$dir/private/client"
chmod 600 "$dir/private/client" "$dir/private/host"
install -m 644 "$dir/private/client.pub" "$dir/authorized_keys"
printf '{"services":{"demo":{"name":"%s","restart":true}}}\n' "${unit%.service}" > "$dir/policy.json"
chmod 644 "$dir/policy.json"
cat > "$unitfile" <<'UNIT'
[Unit]
Description=Disposable AgentKit SSH restart fixture
[Service]
ExecStart=/usr/bin/sleep infinity
DynamicUser=yes
NoNewPrivileges=yes
UNIT
chmod 644 "$unitfile"
# Publish a complete, readable file in one rename. polkit may otherwise
# observe an empty rule or a root-only mode during its directory watch.
cat > "$rule.tmp" <<RULE
polkit.addRule(function(action, subject) {
  if (subject.user === "$user" && action.id === "org.freedesktop.systemd1.manage-units"
      && action.lookup("unit") === "$unit" && action.lookup("verb") === "restart") {
    return polkit.Result.YES;
  }
});
RULE
chmod 644 "$rule.tmp"
mv "$rule.tmp" "$rule"
systemctl daemon-reload
systemctl start "$unit"
# Only the root fixture can ask polkit to evaluate action details for a
# different process. Check the exact service identity and verb, allow time
# for the directory watch, and never broaden permissions on a failed check.
uid=$(id -u "$user")
setpriv --reuid="$uid" --regid="$(id -g "$user")" --clear-groups /usr/bin/sleep 30 &
probe=$!
for i in {1..50}; do
  [[ $(stat -c %u "/proc/$probe") == "$uid" ]] && break
  sleep .1
done
[[ $(stat -c %u "/proc/$probe") == "$uid" ]] || exit 1
subject="$probe,$(awk '{print $22}' "/proc/$probe/stat"),$uid"
check_verb() {
  /usr/bin/pkcheck --process "$subject" --action-id org.freedesktop.systemd1.manage-units \
    --detail unit "$unit" --detail verb "$1"
}
for i in {1..30}; do
  if check_verb restart; then break; fi
  sleep .3
done
if ! check_verb restart; then
  echo "polkit denied manage-units restart for fixture user $user on $unit" >&2
  systemctl is-active polkit.service || true
  exit 1
fi
if check_verb stop; then
  echo "Refusing fixture with broader permissions than restart" >&2
  exit 1
fi
echo "Confirmed polkit permits only restart of $unit for $user in the tested verbs"
kill "$probe"
wait "$probe" || true
unset probe
cat > "$dir/sshd_config" <<CONF
ListenAddress 127.0.0.1
Port 23173
HostKey $dir/private/host
PidFile $dir/private/sshd.pid
AllowUsers $user
AuthorizedKeysFile $dir/authorized_keys
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
DisableForwarding yes
PermitTTY no
PermitTunnel no
ForceCommand $dir/helper helper $dir/policy.json
CONF
mkdir -p /run/sshd
/usr/sbin/sshd -D -e -f "$dir/sshd_config" &
server=$!
for i in {1..50}; do [[ -s "$dir/private/sshd.pid" ]] && break; sleep .1; done
[[ -s "$dir/private/sshd.pid" ]] && kill -0 "$server" || exit 1
cd "$dir/private"
AK_TEST_SYSTEMD="$unit" AK_FIXTURE_USER="$user" ./runner.test -test.v -test.run '^TestSystemdOpenSSH$' -test.timeout 90s
