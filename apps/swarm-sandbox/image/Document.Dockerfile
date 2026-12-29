# A separate, disposable parser image. It has no checkout, API keys or workspace services.
FROM public.ecr.aws/docker/library/node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6
RUN sed -i -E '/^# http/{N;s|^# (\S+)\nURIs:.*|URIs: \1|}' /etc/apt/sources.list.d/debian.sources \
  && apt-get -o Acquire::Check-Valid-Until=false update \
  && apt-get install -y --no-install-recommends python3 python3-pil poppler-utils tesseract-ocr tesseract-ocr-eng \
  && rm -rf /var/lib/apt/lists/* /var/log/apt /var/log/dpkg.log
COPY --chmod=0555 document.py /opt/document.py
USER node
