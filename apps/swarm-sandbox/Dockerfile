# The workspace image: Node and Git, nothing of ours. The digest pins the base image, and the base
# image names the Debian snapshot it was built from, so the same file installs the same packages.
# Amazon's mirror of the official image, because Docker Hub limits anonymous pulls.
FROM public.ecr.aws/docker/library/node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6
RUN sed -i -E '/^# http/{N;s|^# (\S+)\nURIs:.*|URIs: \1|}' /etc/apt/sources.list.d/debian.sources \
  && apt-get -o Acquire::Check-Valid-Until=false update \
  && apt-get install -y --no-install-recommends git \
  && rm -rf /var/lib/apt/lists/* /var/log/apt /var/log/dpkg.log \
  && install -d -o node -g node /workspace
WORKDIR /workspace
