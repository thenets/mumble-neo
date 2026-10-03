# syntax=docker/dockerfile:1
#
# mumble-neo: the gateway binary with the web client embedded, in a distroless
# image. Build with BuildKit (docker buildx, or DOCKER_BUILDKIT=1): the default
# target is the runtime image, and BuildKit skips the `test` and `integration`
# stages unless they are asked for by name.
#
#   docker build -t quay.io/dednets/mumble-neo:dev .
#   docker build --target test .          # go vet + unit tests
#   docker build --target integration .   # end-to-end suite against a real murmur
#
# The frontend and Go stages run on the BUILD platform and only the Go compiler
# targets the other architecture, so a multi-platform build never runs a
# toolchain under QEMU. The gateway has no cgo (pion, protobuf and the OCB2 port
# are pure Go); an arm64 image is a GOARCH away:
#
#   docker buildx build --platform linux/amd64,linux/arm64 .
#
# Go runs here rather than on the CI runner because the runner's job image has
# no Go toolchain and its egress is too flaky to download one on every run. The
# module download is its own layer, so the host's layer cache fetches modules
# once per go.sum change.

ARG GO_VERSION=1.27
ARG NODE_VERSION=24

# ---------------------------------------------------------------- frontend
FROM --platform=$BUILDPLATFORM node:${NODE_VERSION}-trixie-slim AS web
WORKDIR /src/web
# playwright is a devDependency for the browser tests; its browsers are not
# needed to build, and downloading them is most of `npm ci`'s time.
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
COPY web/package.json web/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund
COPY web/ ./
RUN npm run build

# ---------------------------------------------------------------- Go source
FROM --platform=$BUILDPLATFORM golang:${GO_VERSION}-trixie AS gosrc
WORKDIR /src/gateway
# Never fetch a different toolchain at build time; the image is the toolchain.
ENV GOTOOLCHAIN=local
COPY gateway/go.mod gateway/go.sum ./
RUN go mod download
COPY gateway/ ./
# go:embed reads web/dist relative to the package, as `make gateway` arranges.
COPY --from=web /src/web/dist ./web/dist

# ---------------------------------------------------------------- unit tests
FROM gosrc AS test
RUN --mount=type=cache,target=/root/.cache/go-build \
	go vet ./... && go test ./internal/... ./cmd/...

# ---------------------------------------------------------------- integration
# A real murmur (1.5, from trixie) and libopus for the native-client tests,
# which decode with libopus via dlopen and therefore need cgo.
FROM gosrc AS integration
RUN export DEBIAN_FRONTEND=noninteractive \
	&& apt-get update \
	&& apt-get install -y --no-install-recommends mumble-server libopus0 \
	&& rm -rf /var/lib/apt/lists/*
# Unprivileged, so a test that only passes as root cannot sneak in.
RUN useradd --create-home --uid 1000 tester
USER tester
ENV CGO_ENABLED=1
RUN --mount=type=cache,target=/home/tester/.cache/go-build,uid=1000 \
	go test -count=1 ./test/integration/...

# ---------------------------------------------------------------- build
FROM gosrc AS build
ARG TARGETOS TARGETARCH
ARG VERSION=dev
ARG COMMIT=unknown
RUN --mount=type=cache,target=/root/.cache/go-build \
	CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath \
		-ldflags "-s -w -X main.version=${VERSION} -X main.commit=${COMMIT}" \
		-o /out/mumble-neo-gateway ./cmd/gateway \
	&& mkdir -p /out/data

# ---------------------------------------------------------------- runtime
FROM gcr.io/distroless/static-debian13:nonroot
ARG VERSION=dev
ARG COMMIT=unknown
LABEL org.opencontainers.image.title="mumble-neo" \
	org.opencontainers.image.description="Browser client for Mumble: a single gateway binary with the web UI embedded" \
	org.opencontainers.image.source="https://github.com/thenets/mumble-neo" \
	org.opencontainers.image.url="https://github.com/thenets/mumble-neo" \
	org.opencontainers.image.revision="${COMMIT}" \
	org.opencontainers.image.version="${VERSION}" \
	org.opencontainers.image.licenses="BSD-3-Clause"

COPY --from=build /out/mumble-neo-gateway /usr/local/bin/mumble-neo-gateway
COPY --from=build --chown=65532:65532 /out/data /data

# Every flag can be set as MUMBLE_NEO_<FLAG> (see docs/configuration.md). These are
# the container defaults; the command line overrides any of them.
#
# Listening on all interfaces is what a container needs. It does not relax the
# websocket origin check: that compares the Origin header with the Host header,
# which matches both for direct access and behind a proxy that forwards Host.
#
# Every browser's media shares one UDP port (an ICE UDP mux), so a single
# `-p 20000:20000/udp` covers any number of them. In a bridge network also set
# MUMBLE_NEO_ICE_PUBLIC_IP to the host's address as browsers see it; otherwise
# the gateway advertises the container's private address, which only the host
# itself can reach. See docs/deployment.md.
#
# MUMBLE_NEO_DATA_DIR only takes effect with SSO on (an issuer or -sso-mode
# configured); setting it does not turn SSO on.
ENV MUMBLE_NEO_LISTEN=0.0.0.0:8080 \
	MUMBLE_NEO_ICE_UDP_PORT=20000 \
	MUMBLE_NEO_DATA_DIR=/data

# State lives here: a -tls-dir certificate, and with SSO the session key and
# the per-user Mumble certificates (losing those orphans murmur registrations).
VOLUME /data
WORKDIR /data

# 8080/tcp: web UI, /ws signaling, /healthz.
# 20000/udp: WebRTC media (ICE), every browser on this one port. Publish it as
# the same number on both sides and set MUMBLE_NEO_ICE_PUBLIC_IP, or run with
# --network host; change it with MUMBLE_NEO_ICE_UDP_PORT.
EXPOSE 8080/tcp 20000/udp

USER 65532:65532

# The probe reads the same MUMBLE_NEO_* environment as the server, so it follows
# a changed listen port or TLS. Configure the container through the environment
# rather than command-line flags if you change either.
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
	CMD ["/usr/local/bin/mumble-neo-gateway", "-healthcheck"]

ENTRYPOINT ["/usr/local/bin/mumble-neo-gateway"]
