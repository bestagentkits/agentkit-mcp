#!/usr/bin/env bash
# Run from apps/ssh-runner. No host SSH ports, external servers or existing credentials.
set -euo pipefail
umask 077
dir=$(mktemp -d "${TMPDIR:-.}/.ak-ssh-test-XXXXXX")
network=ak-ssh-test-$$
host=ak-ssh-host-$$
trap 'docker rm -f "$host" >/dev/null 2>&1 || true; docker network rm "$network" >/dev/null 2>&1 || true; rm -rf "$dir"' EXIT
mkdir "$dir/public" "$dir/client"
for key in transfer operations managed; do
  ssh-keygen -q -t ed25519 -f "$dir/client/$key" -N ''
  mv "$dir/client/$key.pub" "$dir/public/"
done
cp testdata/serve.sh "$dir/public/"
CGO_ENABLED=0 GOOS=linux go build -o "$dir/public/ssh-runner" .
CGO_ENABLED=0 GOOS=linux go test -c -o "$dir/client/runner.test" .
docker network create --internal "$network" >/dev/null
command=()
if [[ "${1:-}" == --with ]]; then
  shift
  (($#)) || { echo "expected command" >&2; exit 2; }
  command=("$@")
  set -- debian
fi
for distro in "${@:-debian}"; do
  docker run -d --network "$network" --name "$host" -v "$(realpath "$dir/public"):/fixture:ro" "ak-ssh-test:$distro" sh /fixture/serve.sh >/dev/null
  for i in {1..30}; do
    docker exec "$host" test -f /run/sshd.pid 2>/dev/null && break
    sleep .5
  done
  docker exec "$host" test -f /run/sshd.pid || { docker logs "$host"; exit 1; }
  ip=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$host")
  pin=$(docker exec "$host" ssh-keygen -lf /etc/agentkit/host.pub -E sha256 | awk '{print $2}')
  echo "Testing $distro"
  docker run --rm --network "$network" -v "$(realpath "$dir/client"):/test:ro" \
    -e SSH_FIXTURE="$ip:2222" -e SSH_FIXTURE_PIN="$pin" "ak-ssh-test:$distro" /test/runner.test -test.v -test.run '^TestOpenSSH$' -test.timeout 60s
  if ((${#command[@]})); then
    export SSH_FIXTURE="$ip:2222" SSH_FIXTURE_PIN="$pin"
    SSH_FIXTURE_KEY=$(realpath "$dir/client/operations")
    SSH_RUNNER_BIN=$(realpath "$dir/public/ssh-runner")
    export SSH_FIXTURE_KEY SSH_RUNNER_BIN
    "${command[@]}"
  fi
  docker rm -f "$host" >/dev/null
done
