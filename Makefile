# mumble-neo: development tasks. `make help` lists them.
#
# One Go binary (server/) serves the web client (web/, embedded at build time)
# over HTTPS on TCP and the WebTransport session over HTTP/3 on UDP, both on
# port 8443.

SHELL  := /usr/bin/env bash
GO     ?= go
NPM    ?= npm
PROTOC ?= protoc
BIN    := server/bin/mumble-neo

# Where `make run` / `make dev` listen, and the data directory they use.
LISTEN   ?= 0.0.0.0:8443
DATA_DIR ?= server/data
# Vite's port for `make web-dev` (5173 is taken on the dev box).
WEB_PORT ?= 5174

# Container image. CI overrides TAGS, VERSION and PLATFORMS; see
# .forgejo/workflows/ci.yaml.
DOCKER    ?= docker
IMAGE     ?= quay.io/dednets/mumble-neo
COMMIT    ?= $(shell git rev-parse --short=7 HEAD 2>/dev/null || echo unknown)
VERSION   ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo dev)
TAGS      ?= $(COMMIT)
PLATFORMS ?= linux/amd64,linux/arm64
LDFLAGS   := -X main.version=$(VERSION) -X main.commit=$(COMMIT)
# BuildKit skips the `test` stage unless it is the target.
DOCKER_BUILD = DOCKER_BUILDKIT=1 $(DOCKER) build --build-arg VERSION=$(VERSION) --build-arg COMMIT=$(COMMIT)

# Generated code locations (committed; `make proto-check` fails on drift).
PROTO_SRC := proto/neo/v1/neo.proto
PB_GO     := server/internal/pb
PB_TS     := web/src/net/proto/gen

.DEFAULT_GOAL := help
.PHONY: help tools proto proto-check web web-dev web-test server run dev \
	test test-race integration integration-race \
	e2e-real e2e-default e2e-speaker test-join test-settings \
	image image-test publish clean

help: ## List the targets
	@grep -hE '^[a-zA-Z0-9_-]+:.*?## ' $(MAKEFILE_LIST) \
		| awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-17s\033[0m %s\n", $$1, $$2}'

tools: ## Check the toolchain (go, node, npm, protoc, protoc-gen-go)
	@echo "==> go     $$($(GO) version)"
	@echo "==> node   $$(node --version)"
	@echo "==> npm    $$($(NPM) --version)"
	@command -v $(PROTOC) >/dev/null && echo "==> protoc $$($(PROTOC) --version)" \
		|| { echo "==> protoc MISSING (sudo apt-get install -y protobuf-compiler)"; exit 1; }
	@command -v protoc-gen-go >/dev/null && echo "==> protoc-gen-go $$(protoc-gen-go --version)" \
		|| { echo "==> protoc-gen-go MISSING (go install google.golang.org/protobuf/cmd/protoc-gen-go@v1.36.11)"; exit 1; }

web/node_modules: web/package.json web/package-lock.json
	cd web && $(NPM) ci --no-audit --no-fund
	@touch $@

# --- code generation ---------------------------------------------------------

proto: web/node_modules ## Regenerate Go and TypeScript code from proto/neo/v1/neo.proto
	rm -rf $(PB_GO)/*.pb.go $(PB_TS)
	mkdir -p $(PB_GO) $(PB_TS)
	$(PROTOC) -I proto \
		--go_out=$(PB_GO) --go_opt=module=github.com/mumble-neo/server/internal/pb \
		--plugin=protoc-gen-es=web/node_modules/.bin/protoc-gen-es \
		--es_out=$(PB_TS) --es_opt=target=ts,import_extension=none \
		$(PROTO_SRC)

proto-check: proto ## Fail if the committed generated code differs from neo.proto
	@if [ -n "$$(git status --porcelain -- $(PB_GO) $(PB_TS))" ]; then \
		git status --short -- $(PB_GO) $(PB_TS); \
		echo "generated code is out of date: run make proto and commit"; exit 1; \
	fi
	@echo "generated code is up to date"

# --- build and run -------------------------------------------------------------

web: web/node_modules ## Build the web client into web/dist (typecheck + vite build)
	cd web && $(NPM) run build

web-dev: web/node_modules ## Vite with hot reload on 0.0.0.0:WEB_PORT (5174), proxying /api and /healthz to :8443
	@echo "==> WebTransport needs a secure context: over the LAN, http://<host>:$(WEB_PORT) only runs the UI"
	@echo "    against the fake engine (?fake=1). Use 'make dev' to test real voice from another machine."
	cd web && $(NPM) exec -- vite --host 0.0.0.0 --port $(WEB_PORT) --strictPort

web-test: web/node_modules ## Typecheck and unit-test the web client (vitest)
	cd web && $(NPM) run typecheck && $(NPM) test

server: web ## Build server/bin/mumble-neo (static, CGO_ENABLED=0) with the web client embedded
	@# go:embed resolves relative to the Go package, so the built assets have to
	@# live in server/web/dist. Copying keeps web/dist as the web client's own output.
	find server/web/dist -mindepth 1 ! -name .gitkeep -delete
	cp -r web/dist/. server/web/dist/
	cd server && CGO_ENABLED=0 $(GO) build -trimpath -ldflags "$(LDFLAGS)" -o bin/mumble-neo ./cmd/mumble-neo
	@echo "==> $(BIN) $$(./$(BIN) -version)"

run: server ## Build, then run the server in the foreground on 0.0.0.0:8443 with server/data
	./$(BIN) -listen $(LISTEN) -data-dir $(DATA_DIR)

dev: ## Rebuild + restart the server in the background on 0.0.0.0:8443; prints LAN URL and admin token
	@LISTEN=$(LISTEN) DATA_DIR=$(DATA_DIR) ./scripts/dev-restart.sh

# --- tests -----------------------------------------------------------------------

test: ## go vet + Go unit tests (without the integration suite) + web-test
	cd server && $(GO) vet ./... && $(GO) test $$($(GO) list ./... | grep -v /test/integration)
	$(MAKE) web-test

test-race: ## Every Go test, integration suite included, under the race detector
	cd server && CGO_ENABLED=1 $(GO) test -race ./...

integration: ## Go integration suite: the real server in-process against neoclient peers
	cd server && $(GO) test -count=1 ./test/integration/...

integration-race: ## The integration suite under the race detector
	cd server && CGO_ENABLED=1 $(GO) test -race -count=1 ./test/integration/...

# Browser end-to-end suites (web/integration, Playwright). Their scripts are
# being rewritten for the QUIC server; until then they still expect the old
# gateway stack and exit early.
e2e-real: ## Real browsers hear each other's distinct audio fixtures (web/integration/run.sh)
	./web/integration/run.sh

e2e-default: ## Real browsers, a first-time user on the defaults
	E2E_TARGET=default-voice-e2e.mjs ./web/integration/run.sh

e2e-speaker: ## Record a real audio output and prove what the speakers played
	./web/integration/speaker-e2e.sh

test-join: ## Check the join form is usable (needs a running server)
	cd web && $(NPM) run test:join

test-settings: ## Check settings persistence and the responsive tiers (needs a running server)
	cd web && $(NPM) run test:settings

# --- container image ------------------------------------------------------------

image: ## Build the container image for this machine, tagged IMAGE:dev
	$(DOCKER_BUILD) -t $(IMAGE):dev .

image-test: ## go vet + all Go tests (-race, integration too) in the image toolchain (CI)
	$(DOCKER_BUILD) --progress=plain --target test .

publish: ## Build PLATFORMS (amd64+arm64) with buildx and push IMAGE:<each of TAGS> (CI)
	$(DOCKER) buildx build --pull --platform $(PLATFORMS) --push \
		--build-arg VERSION=$(VERSION) --build-arg COMMIT=$(COMMIT) \
		$(foreach t,$(TAGS),-t $(IMAGE):$(t)) .

clean: ## Remove build output (keeps server/data)
	rm -rf server/bin web/dist
	find server/web/dist -mindepth 1 ! -name .gitkeep -delete
