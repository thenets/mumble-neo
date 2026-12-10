# syntax=docker/dockerfile:1
#
# mumble-neo: one static Go binary with the web client embedded, on
# distroless. Build with BuildKit (docker buildx, or DOCKER_BUILDKIT=1): the
# default target is the runtime image, and BuildKit skips the `test` stage
# unless it is asked for by name.
#
#   docker build -t dist.thenets.org/mumble-neo:dev .
#   docker build --target test .     # go vet + every Go test under -race
#
# The web and Go stages run on the BUILD platform and only the Go compiler
# targets the other architecture, so a multi-platform build never runs a
# toolchain under QEMU (the server has no cgo: quic-go, protobuf and the
# modernc sqlite are pure Go):
#
#   docker buildx build --platform linux/amd64,linux/arm64 .
#
# Go runs here rather than on the CI runner because the runner's job image has
# no Go toolchain and its egress is too flaky to download one on every run. The
# module download is its own layer, so the layer cache fetches modules once per
# go.sum change.

ARG GO_VERSION=1.27
ARG NODE_VERSION=24

# ---------------------------------------------------------------- web client
FROM --platform=$BUILDPLATFORM node:${NODE_VERSION}-trixie-slim AS web
WORKDIR /src/web
# playwright is a devDependency for the browser tests; its browsers are not
# needed to build, and downloading them is most of `npm ci`'s time.
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
COPY web/package.json web/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund
COPY web/ ./
# `npm run build` typechecks first.
RUN npm run build

# ---------------------------------------------------------------- Go source
FROM --platform=$BUILDPLATFORM golang:${GO_VERSION}-trixie AS gosrc
WORKDIR /src/server
# Never fetch a different toolchain at build time; the image is the toolchain.
ENV GOTOOLCHAIN=local
COPY server/go.mod server/go.sum ./
RUN go mod download
COPY server/ ./

# ---------------------------------------------------------------- tests
# go vet and every test, the in-process integration suite included (real QUIC
# on loopback, sqlite in temp dirs: no external services). -race needs cgo,
# which only the tests use; the shipped binary is built without it.
FROM gosrc AS test
# Unprivileged, so a test that only passes as root cannot sneak in.
RUN useradd --create-home --uid 1000 tester && chown -R tester /src/server
USER tester
ENV CGO_ENABLED=1
RUN --mount=type=cache,target=/home/tester/.cache/go-build,uid=1000 \
	go vet ./... && go test -race -count=1 ./...

# ---------------------------------------------------------------- build
FROM gosrc AS build
ARG TARGETOS TARGETARCH
ARG VERSION=dev
ARG COMMIT=unknown
# go:embed reads server/web/dist, as `make server` arranges.
COPY --from=web /src/web/dist ./web/dist
RUN --mount=type=cache,target=/root/.cache/go-build \
	CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath \
		-ldflags "-s -w -X main.version=${VERSION} -X main.commit=${COMMIT}" \
		-o /out/mumble-neo ./cmd/mumble-neo \
	&& mkdir -p /out/data

# ---------------------------------------------------------------- ffmpeg
# The transcoded screen-share layer (-video-transcode, docs/protocol.md
# section 9) runs an ffmpeg child process. The runtime image has no libc, so
# this is a static ffmpeg cut down to what the transcoder uses: IVF in and
# out over pipes, the VP9 decoder, libvpx-vp9 (Debian's static libvpx), and
# the select/scale/format filters. About 7 MB, against hundreds for a
# distribution ffmpeg and its libraries. Like the Go stage it runs on the
# BUILD platform and cross-compiles, so it never runs a compiler under QEMU.
FROM --platform=$BUILDPLATFORM debian:trixie-slim AS ffmpeg
ARG TARGETARCH
ARG FFMPEG_VERSION=7.1.5
ARG FFMPEG_SHA256=de668509caf9e35e3cd162473441fdb29538c6d96ed080292b3cf9e6fc5d558f
RUN set -eux; \
	case "$TARGETARCH" in \
		amd64) triplet=x86_64-linux-gnu; arch=x86_64 ;; \
		arm64) triplet=aarch64-linux-gnu; arch=aarch64 ;; \
		*) echo "no ffmpeg recipe for $TARGETARCH" >&2; exit 1 ;; \
	esac; \
	# configure also needs a host compiler for its build tools.
	if [ "$TARGETARCH" = "$(dpkg --print-architecture)" ]; then \
		cc="gcc libc6-dev libvpx-dev"; \
	else \
		dpkg --add-architecture "$TARGETARCH"; \
		cc="gcc libc6-dev gcc-$triplet libc6-dev:$TARGETARCH libvpx-dev:$TARGETARCH"; \
	fi; \
	apt-get update; \
	DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates curl xz-utils make pkgconf nasm $cc; \
	# ffmpeg.org resets connections now and then (a CI publish failed on one):
	# retry, then the same tarball from its www host; the checksum decides.
	for url in "https://ffmpeg.org/releases/ffmpeg-${FFMPEG_VERSION}.tar.xz" "https://www.ffmpeg.org/releases/ffmpeg-${FFMPEG_VERSION}.tar.xz"; do \
		curl -fsSL --retry 5 --retry-all-errors --retry-delay 5 --connect-timeout 20 -o /tmp/ffmpeg.tar.xz "$url" && break; \
	done; \
	echo "${FFMPEG_SHA256}  /tmp/ffmpeg.tar.xz" | sha256sum -c -; \
	mkdir /src && tar -xJf /tmp/ffmpeg.tar.xz -C /src --strip-components=1; \
	cd /src; \
	PKG_CONFIG_LIBDIR="/usr/lib/$triplet/pkgconfig:/usr/share/pkgconfig" ./configure \
		--enable-cross-compile --cross-prefix="$triplet-" --arch="$arch" --target-os=linux \
		--pkg-config=pkg-config --pkg-config-flags=--static \
		--extra-ldexeflags=-static \
		--disable-everything --disable-autodetect --disable-network \
		--disable-doc --disable-debug --disable-ffplay --disable-ffprobe \
		--disable-avdevice --disable-swresample \
		--enable-libvpx --enable-encoder=libvpx_vp9 --enable-decoder=vp9 --enable-parser=vp9 \
		--enable-bsf=vp9_superframe,vp9_superframe_split \
		--enable-demuxer=ivf --enable-muxer=ivf --enable-protocol=pipe \
		--enable-filter=select,scale,format,null,fps,trim,setpts; \
	make -j"$(nproc)" ffmpeg; \
	"$triplet-strip" ffmpeg; \
	mkdir -p /out && cp ffmpeg /out/ffmpeg

# ---------------------------------------------------------------- runtime
FROM gcr.io/distroless/static-debian13:nonroot
ARG VERSION=dev
ARG COMMIT=unknown
LABEL org.opencontainers.image.title="mumble-neo" \
	org.opencontainers.image.description="Mumble-inspired voice chat over QUIC/WebTransport: one Go server with the web client embedded" \
	org.opencontainers.image.source="https://github.com/thenets/mumble-neo" \
	org.opencontainers.image.url="https://github.com/thenets/mumble-neo" \
	org.opencontainers.image.revision="${COMMIT}" \
	org.opencontainers.image.version="${VERSION}" \
	org.opencontainers.image.licenses="BSD-3-Clause"

COPY --from=build /out/mumble-neo /usr/local/bin/mumble-neo
# Found in PATH, so -video-transcode auto turns the transcoded layer on.
COPY --from=ffmpeg /out/ffmpeg /usr/local/bin/ffmpeg
COPY --from=build --chown=65532:65532 /out/data /data

# Every flag can be set as MUMBLE_NEO_<FLAG> (docs/configuration.md); the
# command line overrides the environment. Listening on all interfaces is what
# a container needs; the WebTransport Origin check still only admits pages
# served from the same host (or -allowed-origins).
ENV MUMBLE_NEO_LISTEN=0.0.0.0:8443 \
	MUMBLE_NEO_DATA_DIR=/data

# neo.db (channels, ACLs, registrations, bans, blobs), the development TLS
# certificate and the ACME cache. Back it up.
VOLUME /data
WORKDIR /data

# One port, both protocols: HTTPS (the web client, /healthz, /api/v1/info) on
# TCP and HTTP/3 + WebTransport (control and voice) on UDP. Publish both with
# the same number: -p 8443:8443/tcp -p 8443:8443/udp.
# 64738, also both protocols, is for classic Mumble clients
# (docs/mumble-classic.md; MUMBLE_NEO_MUMBLE_CLASSIC=false turns it off):
# -p 64738:64738/tcp -p 64738:64738/udp.
EXPOSE 8443/tcp 8443/udp 64738/tcp 64738/udp

USER 65532:65532

# The probe reads the same MUMBLE_NEO_* environment as the server, so it
# follows a changed listen port. Configure the container through the
# environment rather than flags if you change it.
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
	CMD ["/usr/local/bin/mumble-neo", "-healthcheck"]

ENTRYPOINT ["/usr/local/bin/mumble-neo"]
