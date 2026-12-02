# The Lyrcloud workspace image: VS Code in the browser (code-server), a terminal (ttyd) and the gate
# (gate.mjs) in front of both. Built by the image builder in infra/aws/workspaces.yml
# (scripts/deploy-workspaces.sh). Based on ECR Public's Debian, so CodeBuild avoids Docker Hub's pull limits.
FROM public.ecr.aws/docker/library/debian:bookworm-slim

ARG CODE_SERVER_VERSION=
ARG TARGETARCH=amd64

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl git git-lfs openssh-client sudo zstd tar gzip unzip less nano vim-tiny jq \
      build-essential python3 python3-pip python3-venv procps locales tini \
 && curl -fsSL https://deb.nodesource.com/setup_24.x | bash - \
 && apt-get install -y --no-install-recommends nodejs \
 && sed -i 's/^# *en_US.UTF-8/en_US.UTF-8/' /etc/locale.gen && locale-gen \
 && rm -rf /var/lib/apt/lists/*

# code-server (standalone release) and ttyd (static binary).
RUN curl -fsSL https://code-server.dev/install.sh \
      | sh -s -- --method=standalone --prefix=/usr/local ${CODE_SERVER_VERSION:+--version=$CODE_SERVER_VERSION} \
 && curl -fsSL -o /usr/local/bin/ttyd "https://github.com/tsl0922/ttyd/releases/latest/download/ttyd.$( [ "$TARGETARCH" = arm64 ] && echo aarch64 || echo x86_64 )" \
 && chmod +x /usr/local/bin/ttyd \
 && code-server --version && ttyd --version

# The person's user. Only /home/coder is kept between sessions (saved to S3 by the gate).
RUN useradd --create-home --uid 1000 --shell /bin/bash coder \
 && echo 'coder ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/coder && chmod 0440 /etc/sudoers.d/coder

COPY gate.mjs /opt/lyr/gate.mjs
COPY start.sh /opt/lyr/start.sh
COPY settings.json /opt/lyr/settings.json
RUN chmod +x /opt/lyr/start.sh

ENV LANG=en_US.UTF-8 HOME=/home/coder SHELL=/bin/bash
USER coder
WORKDIR /home/coder
EXPOSE 8080
ENTRYPOINT ["/usr/bin/tini", "--", "/opt/lyr/start.sh"]
