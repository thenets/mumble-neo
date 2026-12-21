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
# The notices the build ships as THIRD_PARTY_NOTICES.txt (web/build/notices.ts).
COPY licenses/ /src/licenses/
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
	sed -i 's/^Types: deb$/Types: deb deb-src/' /etc/apt/sources.list.d/debian.sources; \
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
	# One list for configure and for the SOURCE note below, so they cannot
	# drift. No --enable-gpl and no --enable-nonfree: the result is LGPL.
	set -- --enable-cross-compile --cross-prefix="$triplet-" --arch="$arch" --target-os=linux \
		--pkg-config=pkg-config --pkg-config-flags=--static \
		--extra-ldexeflags=-static \
		--disable-everything --disable-autodetect --disable-network \
		--disable-doc --disable-debug --disable-ffplay --disable-ffprobe \
		--disable-avdevice --disable-swresample \
		--enable-libvpx --enable-encoder=libvpx_vp9 --enable-decoder=vp9 --enable-parser=vp9 \
		--enable-bsf=vp9_superframe,vp9_superframe_split \
		--enable-demuxer=ivf --enable-muxer=ivf --enable-protocol=pipe \
		--enable-filter=select,scale,format,null,fps,trim,setpts; \
	PKG_CONFIG_LIBDIR="/usr/lib/$triplet/pkgconfig:/usr/share/pkgconfig" ./configure "$@"; \
	make -j"$(nproc)" ffmpeg; \
	"$triplet-strip" ffmpeg; \
	mkdir -p /out/doc && cp ffmpeg /out/ffmpeg; \
	# What the LGPL asks of a binary distribution: the licence, and the
	# exact source with how it was built. ffmpeg's own texts come from the
	# tarball; the libraries linked in statically (libvpx, BSD-3-Clause, and
	# the GNU C Library, LGPL-2.1-or-later) bring Debian's copyright files.
	cp COPYING.LGPLv2.1 LICENSE.md /out/doc/; \
	cp -L /usr/share/doc/libvpx-dev/copyright /out/doc/copyright.libvpx; \
	cp -L /usr/share/doc/libc6-dev/copyright /out/doc/copyright.glibc; \
	{ \
		echo "ffmpeg in this image (/usr/local/bin/ffmpeg)"; \
		echo ""; \
		echo "Version:  ${FFMPEG_VERSION}"; \
		echo "Source:   https://ffmpeg.org/releases/ffmpeg-${FFMPEG_VERSION}.tar.xz"; \
		echo "SHA-256:  ${FFMPEG_SHA256}"; \
		echo "Licence:  LGPL-2.1-or-later (COPYING.LGPLv2.1 and LICENSE.md here are"; \
		echo "          from that tarball; configured without --enable-gpl and"; \
		echo "          without --enable-nonfree)"; \
		echo "Target:   linux/${TARGETARCH}"; \
		echo ""; \
		echo "Configured with:"; \
		echo "  ./configure$(printf ' %s' "$@")"; \
		echo "(with PKG_CONFIG_LIBDIR=/usr/lib/$triplet/pkgconfig:/usr/share/pkgconfig),"; \
		echo "then built with make ffmpeg and stripped."; \
		echo ""; \
		echo "Linked in statically, from the Debian packages of the build stage"; \
		echo "(their copyright files are copyright.libvpx and copyright.glibc here):"; \
		dpkg-query -W -f '  ${Package}:${Architecture} ${Version} (source package ${source:Package} ${source:Version})\n' \
			"libvpx-dev:$TARGETARCH" "libc6-dev:$TARGETARCH"; \
		echo "Their source and the ffmpeg tarball are in the accompanying"; \
		echo "mumble-neo-ffmpeg-${TARGETARCH}-sources.tar.xz. Debian also archives"; \
		echo "each version at https://snapshot.debian.org/package/."; \
		echo ""; \
		echo "The build recipe is the ffmpeg stage of the Dockerfile in the source"; \
		echo "repository this image names in its org.opencontainers.image.source"; \
		echo "label, at the revision in org.opencontainers.image.revision."; \
	} > /out/doc/SOURCE

# Export the matching source bundle with --target ffmpeg-sources and the same
# target architecture as the image. This stage reuses the actual ffmpeg build
# and its APT indices, so versions cannot drift between the binary and source.
FROM ffmpeg AS ffmpeg-source-archive
ARG TARGETARCH
RUN set -eux; \
	mkdir -p /out/sources/debian; \
	cp /tmp/ffmpeg.tar.xz "/out/sources/ffmpeg-${FFMPEG_VERSION}.tar.xz"; \
	cp -a /out/doc/. /out/sources/; \
	cd /out/sources/debian; \
	for pkg in "libvpx-dev:$TARGETARCH" "libc6-dev:$TARGETARCH"; do \
		source="$(dpkg-query -W -f '${source:Package}=${source:Version}' "$pkg")"; \
		apt-get source --download-only "$source"; \
	done; \
	cd /out/sources; \
	find . -type f -print0 | sort -z | xargs -0 sha256sum > /out/SHA256SUMS; \
	mv /out/SHA256SUMS .; \
	tar --sort=name --mtime=@0 --numeric-owner --owner=0 --group=0 \
		-cJf "/out/mumble-neo-ffmpeg-${TARGETARCH}-sources.tar.xz" .

FROM scratch AS ffmpeg-sources
COPY --from=ffmpeg-source-archive /out/*-sources.tar.xz /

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
# Its licence, source and the copyright files of what is linked into it.
COPY --from=ffmpeg /out/doc/ /usr/share/doc/ffmpeg/
COPY --from=ffmpeg-sources /*-sources.tar.xz /usr/share/doc/ffmpeg/
# The project's licence and the third-party notices of the server and the web
# client it embeds (`make notices`; docs/licensing.md).
COPY LICENSE licenses/server/THIRD_PARTY_NOTICES.txt /usr/share/doc/mumble-neo/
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
