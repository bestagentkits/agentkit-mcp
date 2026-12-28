# A fixed Debian snapshot ships with the pinned Node base. The build never copies a checkout.
# Keep the tool versions in sync with packages/swarm/src/setup-plan-pins.ts.
FROM public.ecr.aws/docker/library/node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS native
RUN sed -i -E '/^# http/{N;s|^# (\S+)\nURIs:.*|URIs: \1|}' /etc/apt/sources.list.d/debian.sources \
  && apt-get -o Acquire::Check-Valid-Until=false update \
  && apt-get install -y --no-install-recommends git build-essential python3-dev python3-venv python-is-python3 ca-certificates \
  && rm -rf /var/lib/apt/lists/* /var/log/apt /var/log/dpkg.log \
  && install -d -o node -g node /workspace

# Registry artifacts have fixed versions and checksums. No lifecycle scripts or runtime downloads
# of package managers. An optional CA bundle for a build proxy never enters an image layer.
RUN --mount=type=secret,id=proxy_ca <<'TOOLS'
set -eu
if [ -f /run/secrets/proxy_ca ]; then
    export PIP_CERT=/run/secrets/proxy_ca NODE_EXTRA_CA_CERTS=/run/secrets/proxy_ca
fi
test "$(node --version)" = v24.24.0
test "$(npm --version)" = 11.21.3
test "$(yarn --version)" = 1.22.22
test "$(python3 -V)" = 'Python 3.13.5'
export npm_config_cache=/tmp/npm-cache
tool() {
    archive=$(npm pack --ignore-scripts --loglevel=error --fetch-retries=2 "$1")
    test "$(openssl dgst -sha512 -binary "$archive" | openssl base64 -A)" = "$2"
    mkdir -p "/opt/$3"
    tar xzf "$archive" --strip-components=1 -C "/opt/$3"
    ln -s "/opt/$3/$4" "/usr/local/bin/$3"
    rm -f "$archive"
}
tool pnpm@9.15.5 'hFGWAmqrHMPwmKBHS2TfurKv56G06R3YaJXY5Koyp6bQMEni0K13C75N4COnEi+2jBodbg0DPHB2CF+dXUgA1A==' pnpm bin/pnpm.cjs
tool @yarnpkg/cli-dist@4.12.0 'r0AVfpKUXIbgajKFY0wWMZLwZou+CJmtqt+Y5LTimbPaA78srI0SnLJIS4ikPE1mv8YTPQ7mqRUdoDB7W+kDDA==' yarn4 bin/yarn.js
case "$(dpkg --print-architecture)" in
  amd64) tool @oven/bun-linux-x64-baseline@1.3.11 'KZlf1jKtf4jai8xiQv/0XRjxVVhHnw/HtUKtLdOeQpTOQ1fQFhLoz2FGGtVRd0LVa/yiRbSz9HlWIzWlmJClng==' bun bin/bun ;;
  arm64) tool @oven/bun-linux-aarch64@1.3.11 '8XMLyRNxHF4jfLajkWt+F8UDxsWbzysyxQVMZKUXwoeGvaxB0rVd07r3YbgDtG8U6khhRFM3oaGp+CQ0whwmdA==' bun bin/bun ;;
  *) echo "Unsupported CPU architecture" >&2; exit 1 ;;
esac
test "$(pnpm -v)" = 9.15.5
test "$(yarn4 -v)" = 4.12.0
test "$(bun -v)" = 1.3.11
python3 -m venv /tmp/toolchain
/tmp/toolchain/bin/pip --version |grep -F 'pip 25.1.1 '
echo 'uv==0.11.1 --hash=sha256:41ccc438dbb905240a3630265feb25be1bda61656ec7c32682a83648a686f4aa --hash=sha256:44f528ba3d66321cea829770982cccb14af142203e4e19d00ff0c23b28e3cd33' >/tmp/uv.txt
/tmp/toolchain/bin/pip install --disable-pip-version-check --no-cache-dir --only-binary=:all: --no-deps --require-hashes -r /tmp/uv.txt
install -m 755 /tmp/toolchain/bin/uv /usr/local/bin/uv
test "$(uv --version | cut -d' ' -f2)" = 0.11.1
rm -rf /tmp/uv.txt /tmp/toolchain /tmp/npm-cache
TOOLS
WORKDIR /workspace

# Select with --target browser only for an isolated browser workspace.
FROM native AS browser
RUN --mount=type=secret,id=proxy_ca <<'BROWSER'
set -eu
if [ -f /run/secrets/proxy_ca ]; then
    export NODE_EXTRA_CA_CERTS=/run/secrets/proxy_ca
fi
apt-get -o Acquire::Check-Valid-Until=false update
apt-get install -y --no-install-recommends chromium-headless-shell=156.0.8078.149-1~deb13u1 fonts-liberation
archive=$(npm pack --cache=/tmp/npm-cache --ignore-scripts --loglevel=error playwright-core@1.59.1)
test "$(openssl dgst -sha512 -binary "$archive" | openssl base64 -A)" = 'HBV/RJg81z5BiiZ9yPzIiClYV/QMsDCKUyogwH9p3MCP6IYjUFu/MActgYAvK0oWyV9NlwM3GLBjADyWgydVyg=='
mkdir /opt/playwright-core
tar xzf "$archive" -C /opt/playwright-core --strip-components=1
rm -rf "$archive" /tmp/npm-cache /var/lib/apt/lists/* /var/log/apt /var/log/dpkg.log
BROWSER
COPY --chmod=0555 image/browser-check.cjs /usr/local/bin/swarm-browser-check

# Wrangler builds this target by default. Chromium remains opt-in.
FROM native AS workspace
