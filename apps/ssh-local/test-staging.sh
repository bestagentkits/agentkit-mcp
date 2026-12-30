#!/usr/bin/env bash
# Run on Linux with Docker Engine, Go, Node, Playwright, Chromium and the Debian test image.
# --preflight stops at the two sign-in screens. A full run needs an operator and a staging test account.
set -euo pipefail
umask 077
if (( $# > 1 )) || [[ $# == 1 && $1 != --preflight ]]; then
  echo 'usage: bash apps/ssh-local/test-staging.sh [--preflight]' >&2
  exit 2
fi
here=$(cd "$(dirname "$0")" && pwd)
image=ak-ssh-test:debian
docker image inspect "$image" >/dev/null
work=$(mktemp -d "${TMPDIR:-/tmp}/ak-ssh-stage-XXXXXXXX")
network=$(basename "$work")
host="$network-target"
target=
created=
cleanup() {
  if [[ -n "$target" ]]; then
    # The container's dedicated helper user owns the disposable event counters.
    docker exec "$target" rm -f /evidence/events/normal /evidence/events/pause >/dev/null 2>&1 || true
    docker rm -f "$target" >/dev/null
  fi
  if [[ -n "$created" ]]; then docker network rm "$created" >/dev/null; fi
  rm -rf -- "$work"
}
trap cleanup EXIT
mkdir "$work"/{public,private,evidence,state}
chmod 755 "$work/evidence"
for user in operations managed transfer; do
  ssh-keygen -q -t ed25519 -f "$work/private/$user" -N ''
  mv "$work/private/$user.pub" "$work/public/"
done
cp "$here/../ssh-runner/testdata/serve.sh" "$work/public/"
(cd "$here/../ssh-runner" && CGO_ENABLED=0 go build -trimpath -o "$work/public/ssh-runner" .)
created=$(docker network create --internal "$network")
target=$(docker run --pull never -d --network "$network" --name "$host" \
  -v "$work/evidence:/evidence" -v "$work/public:/fixture:ro" "$image" sh /fixture/serve.sh)
for i in {1..60}; do
  docker exec "$target" test -f /run/sshd.pid 2>/dev/null && break
  sleep .5
done
docker exec "$target" test -f /run/sshd.pid
docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$target" > "$work/state/ip"
docker exec "$target" ssh-keygen -lf /etc/agentkit/host.pub -E sha256 | awk '{print $2}' > "$work/state/pin"
SSH_STAGING_DIR="$work" node "$here/staging.mjs" "$@"
