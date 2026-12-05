# To Build Run: docker build . -t lianecx/mc-linker
# Pinned: `gl` (headless-gl) only ships prebuilt binaries for some Node ABIs; newer majors fall back to
# node-gyp, which fails on arm64 (clang-only -Wshorten-64-to-32 flag under g++). Bump only after checking gl prebuilds.
FROM node:24

# Create app directory
WORKDIR /usr/src/app

# Install docker
# Add Docker's official GPG key:
RUN apt-get update && \
    apt-get install -y ca-certificates curl && \
    install -m 0755 -d /etc/apt/keyrings && \
    curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc && \
    chmod a+r /etc/apt/keyrings/docker.asc

# Add the repository to Apt sources:
RUN echo \
  "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian \
  $(. /etc/os-release && echo "$VERSION_CODENAME") stable" | \
  tee /etc/apt/sources.list.d/docker.list > /dev/null && \
  apt-get update

RUN apt-get install -y docker-ce-cli docker-compose-plugin

# Native build deps for `gl` (headless-gl, the GL backend block-model-renderer renders items with).
# xvfb: headless-gl still opens a GLX context, which needs a (virtual) X server even for software
# rendering (Mesa llvmpipe) — there's no real GPU/display in this container, so run under Xvfb.
RUN apt-get install -y \
    python-is-python3 \
    build-essential \
    pkg-config \
    libgl1-mesa-dev \
    libxi-dev \
    libx11-dev \
    libxext-dev \
    xvfb

# Download Socket.IO Admin UI ui/dist folder
RUN git init socket.io-admin-ui && \
    cd socket.io-admin-ui && \
    git remote add -f origin https://github.com/socketio/socket.io-admin-ui.git && \
    git config core.sparseCheckout true && \
    echo "ui/dist/*" >> .git/info/sparse-checkout && \
    git pull origin main && \
    mv ui/dist/* . && \
    rm -rf ui

# A wildcard is used to ensure both package.json AND package-lock.json
# are copied where available (npm@5+)
COPY package*.json ./

# Install app dependencies
RUN npm ci

# Bundle app source
COPY . .

CMD xvfb-run -a node --max-old-space-size=$NODE_MAX_HEAP_SIZE main.js
