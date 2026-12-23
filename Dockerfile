# Stage 1: Compile single static-assets Rust binary
FROM rust:1-alpine AS builder
RUN apk add --no-cache musl-dev
WORKDIR /src

COPY Cargo.toml Cargo.lock ./
COPY src ./src
COPY web ./web

RUN cargo build --release --locked

# Stage 2: Minimal hardened runtime (~8 MB total image)
FROM alpine:3.20
RUN apk add --no-cache ca-certificates wget \
    && adduser -D -H -u 10001 tether

COPY --from=builder /src/target/release/tether /usr/local/bin/tether

USER tether
EXPOSE 54321

ENV TETHER_HOST=0.0.0.0 \
    TETHER_PORT=54321

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:54321/healthz >/dev/null || exit 1

ENTRYPOINT ["/usr/local/bin/tether"]
