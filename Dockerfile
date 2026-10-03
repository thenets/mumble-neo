# mumble-neo gateway: the single binary, frontend embedded.
#
#   docker buildx build --platform linux/amd64,linux/arm64 -t mumble-neo .
#
# Both build stages run on the BUILD platform and only the Go compiler targets
# the other architecture. The gateway has no cgo (pion, protobuf and the OCB2
# port are pure Go), so an arm64 image is a GOARCH away and never runs the
# toolchain under QEMU.

FROM --platform=$BUILDPLATFORM node:24-alpine AS web
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
RUN npm run build

FROM --platform=$BUILDPLATFORM golang:1.27-alpine AS gateway
ARG TARGETOS TARGETARCH
WORKDIR /src/gateway
COPY gateway/go.mod gateway/go.sum ./
RUN go mod download
COPY gateway/ ./
# go:embed resolves relative to the package, so the build lands in
# gateway/web/dist exactly as `make gateway` does it.
COPY --from=web /src/web/dist ./web/dist
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH \
    go build -trimpath -ldflags "-s -w" -o /out/mumble-neo-gateway ./cmd/gateway

# `--target test` runs the Go suite against the same toolchain and the real
# embedded frontend. CI builds it before publishing; nothing ships from it.
FROM gateway AS test
RUN go vet ./... && go test ./...

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=gateway /out/mumble-neo-gateway /usr/local/bin/mumble-neo-gateway
USER nonroot:nonroot
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/mumble-neo-gateway"]
