FROM node:26-bookworm

LABEL io.axiom.docker-terminal="12" \
      io.axiom.session-writer-lock="1" \
      io.axiom.docker-sudo="1" \
      io.axiom.docker-port-forward="1" \
      io.axiom.ssh-worker="1"
ENV AXIOM_VIRTUALIZED=1 \
    AXIOM_SESSION_WRITER_LOCK=flock \
    AXIOM_BROWSER_INSTALL_DIR=/opt/axiom-browser \
    AXIOM_BROWSER_TLS_PYTHON=/opt/axiom-browser-tls/bin/python \
    XDG_CACHE_HOME=/opt/axiom-browser/.cache \
    LANG=en_US.UTF-8 \
    LC_ALL=en_US.UTF-8

RUN apt-get update \
    && apt-get install -y --no-install-recommends python3-venv ripgrep sudo util-linux ca-certificates unzip locales \
       xvfb libasound2 libdbus-glib-1-2 libfontconfig1 libgbm1 libgtk-3-0 libnss3 libx11-xcb1 libxtst6 \
       fonts-liberation fonts-dejavu-core fonts-noto-core \
    && sed -i 's/^# *en_US.UTF-8 UTF-8/en_US.UTF-8 UTF-8/' /etc/locale.gen \
    && locale-gen \
    && rg --version \
    && python3 -m venv /opt/semble \
    && /opt/semble/bin/pip install --no-cache-dir 'semble==0.8.0' \
    && ln -s /opt/semble/bin/semble /usr/local/bin/semble \
    && semble --version \
    && python3 -m venv /opt/axiom-browser-tls \
    && /opt/axiom-browser-tls/bin/pip install --no-cache-dir 'curl_cffi>=0.10,<1' \
    && /opt/axiom-browser-tls/bin/python -c "from curl_cffi import CurlOpt; from curl_cffi.requests import AsyncSession; assert hasattr(CurlOpt, 'RESOLVE'); s = AsyncSession(impersonate='firefox', default_headers=False); print('curl_cffi ok')" \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/axiom-browser
COPY plugins/browser-camoucat/package.json plugins/browser-camoucat/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY plugins/browser-camoucat/install.mjs plugins/browser-camoucat/pins.mjs plugins/browser-camoucat/network-sandbox.c ./
RUN npm run install:browser \
    && mkdir -p /opt/axiom-browser/.cache \
    && XDG_CACHE_HOME=/opt/axiom-browser/.cache node -e "import('fpgen-js').then(m => m.ensureModel())"
COPY plugins/browser-camoucat/index.mjs plugins/browser-camoucat/broker.mjs plugins/browser-camoucat/isolation.mjs plugins/browser-camoucat/tls-transport.py ./
RUN /opt/axiom-browser-tls/bin/python -m py_compile /opt/axiom-browser/tls-transport.py \
    && chmod -R a+rX /opt/axiom-browser

WORKDIR /opt/axiom
COPY package.json package-lock.json ./
COPY packages/bridge/package.json packages/bridge/package.json
COPY packages/bridge/web/package.json packages/bridge/web/package.json
COPY packages/core/package.json packages/core/package.json
COPY packages/harness/package.json packages/harness/package.json
COPY packages/settings/package.json packages/settings/package.json
COPY packages/tui/package.json packages/tui/package.json
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY packages/core/src packages/core/src
COPY packages/harness/src packages/harness/src
COPY packages/settings/src packages/settings/src
COPY packages/bridge/src packages/bridge/src
COPY packages/bridge/web packages/bridge/web
COPY packages/tui/src packages/tui/src
COPY docker/live_mount.c /tmp/axiom-live-mount.c
COPY docker/read_only_exec.c /tmp/axiom-readonly-exec.c
COPY --chmod=0755 docker/sudo_entrypoint.sh /usr/local/bin/axiom-sudo-entrypoint
RUN cc -Wall -Wextra -Werror -O2 /tmp/axiom-live-mount.c -o /usr/local/bin/axiom-live-mount \
    && cc -static -Wall -Wextra -Werror -O2 /tmp/axiom-readonly-exec.c -o /usr/local/bin/axiom-readonly-exec \
    && mkdir /axiom-connected
# The live-mount helper attaches /connect directories with their Git protection mounts.
LABEL io.axiom.git-protection="1"

# Reuse the baked model and put generated font configuration on the runtime tmpfs.
ENV CAMOUCAT_FPGEN_DATA=/opt/axiom-browser/.cache/fpgen \
    XDG_CACHE_HOME=/tmp/axiom-cache

CMD ["node", "--experimental-strip-types", "/opt/axiom/packages/tui/src/cli.ts"]
