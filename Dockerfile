# syntax=docker/dockerfile:1

FROM --platform=$BUILDPLATFORM node:24-bookworm AS builder

RUN apt-get update && apt-get install -y --no-install-recommends \
    curl \
    git \
    ca-certificates \
    build-essential \
    pkg-config \
    binaryen \
    && rm -rf /var/lib/apt/lists/*

ENV RUSTUP_HOME=/usr/local/rustup \
    CARGO_HOME=/usr/local/cargo \
    PATH=/usr/local/cargo/bin:$PATH \
    SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
    GIT_SSL_CAINFO=/etc/ssl/certs/ca-certificates.crt

RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --default-toolchain stable \
    && rustup target add wasm32-unknown-unknown

RUN cargo install wasm-bindgen-cli --version 0.2.105

RUN --mount=type=secret,id=hostca,required=false \
    if [ -f /run/secrets/hostca ]; then \
        export SSL_CERT_FILE=/run/secrets/hostca GIT_SSL_CAINFO=/run/secrets/hostca CARGO_HTTP_CAINFO=/run/secrets/hostca; \
    fi \
    && CARGO_NET_GIT_FETCH_WITH_CLI=true cargo install --git https://github.com/r58Playz/wasm-snip

RUN corepack enable && corepack prepare pnpm@12.17.0 --activate

WORKDIR /src
COPY . .

RUN --mount=type=secret,id=hostca,required=false \
    if [ -f /run/secrets/hostca ]; then \
        export SSL_CERT_FILE=/run/secrets/hostca NODE_EXTRA_CA_CERTS=/run/secrets/hostca; \
    fi \
    && pnpm install --frozen-lockfile

RUN rustup toolchain install nightly --target wasm32-unknown-unknown --component rust-src \
    && CV_YES=1 ./cv build demo

FROM node:24-bookworm-slim AS runtime

WORKDIR /app

RUN npm install --no-save @mercuryworkshop/wisp-js@0.4.1 && npm cache clean --force

COPY --from=builder /src/packages/demo/dist ./dist
COPY server.mjs ./server.mjs

ENV NODE_ENV=production \
    PORT=4141 \
    HOST=0.0.0.0 \
    WISP_ALLOW_PRIVATE_IPS=false

EXPOSE 4141

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4141) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.mjs"]
