#!/usr/bin/env bash
# Run from the repository root after building the Node app, issuer and runner.
set -euo pipefail
umask 077
image=ak-ssh-test:debian
runner=$(realpath "${SSH_RUNNER:-apps/ssh-runner/ssh-runner}")
test -x "$runner"
here=$(pwd)
fixture="$here/apps/ssh-runner/testdata"
# Mount only public app code and dependencies. Database, token material and runner state are disposable.
profile() {
  docker run --rm --pull never "$@" --tmpfs /state:rw,mode=700 --env SSH_DOCKER_FIXTURE=yes \
    -v "$(realpath "$(command -v node)"):/node:ro" \
    -v "$here/apps/node/dist:/gateway:ro" \
    -v "$here/apps/ssh-local/issuer:/issuer:ro" \
    "$image" /node --test /issuer/test-profile.mjs
}

# Zero external interfaces, including the authorization server.
profile --network none

# A second isolated test needs a real unicast target. The runner rejects loopback SSH destinations.
work=$(mktemp -d)
network=ak-ssh-offline-$$
host=ak-ssh-target-$$
cleanup() {
  docker stop -t 2 "$host" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
  find "$work" -depth -delete
}
trap cleanup EXIT
mkdir "$work/public" "$work/private" "$work/evidence"
mkdir "$work/evidence/events"
chmod 755 "$work/evidence" "$work/evidence/events"
for user in transfer operations managed; do
  ssh-keygen -q -t ed25519 -f "$work/private/$user" -N ''
  mv "$work/private/$user.pub" "$work/public/"
done
cp "$fixture/serve.sh" "$work/public/"
cp "$runner" "$work/public/ssh-runner"
docker network create --internal "$network" >/dev/null
docker run --rm --pull never -d --network "$network" --name "$host" \
  -v "$work/evidence:/evidence" -v "$work/public:/fixture:ro" "$image" sh /fixture/serve.sh >/dev/null
for i in {1..60}; do
  docker exec "$host" test -f /run/sshd.pid 2>/dev/null && break
  sleep .5
done
docker exec "$host" test -f /run/sshd.pid
ip=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$host")
pin=$(docker exec "$host" ssh-keygen -lf /etc/agentkit/host.pub -E sha256 | awk '{print $2}')
profile --network "$network" -e SSH_TEST_RECOVERY="${SSH_TEST_RECOVERY:-0}" -e SSH_TEST_RESTORE="${SSH_TEST_RESTORE:-0}" \
  -v "$work/evidence:/evidence:ro" -v "$work/private:/etc/agentkit:ro" -v "$runner:/ssh-runner:ro" \
  -v "$fixture/example.json:/example.json:ro" -e SSH_FIXTURE="$ip:2222" -e SSH_FIXTURE_PIN="$pin"
