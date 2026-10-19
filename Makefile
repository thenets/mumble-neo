# mumble-neo — development tasks.
#
# `make help` lists only targets that work on this branch. The QUIC rewrite
# lands in waves; e2e/integration/image targets are rebuilt by later waves.

SHELL := /usr/bin/env bash
GO    ?= go
NPM   ?= npm
PROTOC ?= protoc
BIN   := server/bin/mumble-neo

# Container image. CI overrides TAGS (and VERSION on a release tag); see
# .forgejo/workflows/ci.yaml.
DOCKER  ?= docker
IMAGE   ?= quay.io/dednets/mumble-neo
COMMIT  ?= $(shell git rev-parse --short=7 HEAD 2>/dev/null || echo unknown)
VERSION ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo dev)
TAGS    ?= $(COMMIT)
LDFLAGS := -X main.version=$(VERSION) -X main.commit=$(COMMIT)
# BuildKit skips the test stages unless they are the target; the legacy builder
# would run every stage on every image build.
DOCKER_BUILD = DOCKER_BUILDKIT=1 $(DOCKER) build --build-arg VERSION=$(VERSION) --build-arg COMMIT=$(COMMIT)

# Generated code locations (committed; `make proto-check` fails on drift).
PROTO_SRC := proto/neo/v1/neo.proto
PB_GO     := server/internal/pb
PB_TS     := web/src/net/proto/gen

.DEFAULT_GOAL := help
.PHONY: help tools proto proto-check server run test test-race web web-dev web-test clean \
	dev e2e e2e-real e2e-default e2e-container e2e-speaker e2e-speaker-one test-join test-settings \
	image image-test publish

help: ## List available targets
	@grep -hE '^[a-zA-Z0-9_-]+:.*?## ' $(MAKEFILE_LIST) \
		| sort \
		| awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-16s\033[0m %s\n", $$1, $$2}'

tools: ## Verify the toolchain is present
	@echo "==> go     $$($(GO) version)"
	@echo "==> node   $$(node --version)"
	@echo "==> npm    $$($(NPM) --version)"
	@command -v $(PROTOC) >/dev/null && echo "==> protoc $$($(PROTOC) --version)" \
		|| { echo "==> protoc MISSING (sudo apt-get install -y protobuf-compiler)"; exit 1; }
	@command -v protoc-gen-go >/dev/null && echo "==> protoc-gen-go $$(protoc-gen-go --version)" \
		|| { echo "==> protoc-gen-go MISSING (go install google.golang.org/protobuf/cmd/protoc-gen-go@v1.36.11)"; exit 1; }

web/node_modules: web/package.json web/package-lock.json
	cd web && $(NPM) install --silent
	@touch $@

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

web: web/node_modules ## Build the frontend into web/dist
	cd web && $(NPM) run build

web-dev: web/node_modules ## Run the Vite dev server on 0.0.0.0:5173 (proxies /api and /healthz to :8443)
	cd web && $(NPM) run dev

web-test: web/node_modules ## Typecheck and unit-test the frontend
	cd web && $(NPM) run typecheck && $(NPM) test

server: web ## Build server/bin/mumble-neo with the frontend embedded
	@# go:embed resolves relative to the Go package, so the built assets have to
	@# live in server/web/dist. Copying keeps web/dist as the frontend's own output.
	find server/web/dist -mindepth 1 ! -name .gitkeep -delete
	cp -r web/dist/. server/web/dist/
	cd server && CGO_ENABLED=0 $(GO) build -trimpath -ldflags "$(LDFLAGS)" -o bin/mumble-neo ./cmd/mumble-neo

run: ## Run the server on 0.0.0.0:8443 serving the frontend from web/dist (no rebuild of the binary)
	cd server && $(GO) run -ldflags "$(LDFLAGS)" ./cmd/mumble-neo \
		-listen 0.0.0.0:8443 -data-dir data -web-dir ../web/dist -log-level debug

test: ## Run Go vet + unit tests and the frontend unit tests
	cd server && $(GO) vet ./... && $(GO) test ./...
	$(MAKE) web-test

test-race: ## Run Go tests under the race detector
	cd server && CGO_ENABLED=1 $(GO) test -race ./...

clean: ## Remove build output (keeps server/data)
	rm -rf server/bin web/dist
	find server/web/dist -mindepth 1 ! -name .gitkeep -delete

# --- Below: carried over from the gateway; rebuilt for the QUIC server in later waves. ---

dev: ## Rebuild the frontend and restart the dev server (rewritten in Wave 3)
	@./scripts/dev-restart.sh

e2e: ## Drive two real browsers through the full voice path (rewritten in Wave 4)
	cd web && $(NPM) run e2e

e2e-real: ## Real browsers with distinct audio fixtures (rewritten in Wave 4)
	./web/integration/run.sh

e2e-default: ## Real browsers, a first-time user on the defaults (rewritten in Wave 4)
	E2E_TARGET=default-voice-e2e.mjs ./web/integration/run.sh

e2e-container: ## Server image on a docker bridge, remote browsers (rewritten in Wave 4)
	./web/integration/container-e2e.sh

e2e-speaker: ## Record a real audio output and prove what the speakers played (rewritten in Wave 4)
	./web/integration/speaker-e2e.sh

e2e-speaker-one: ## One speaker scenario by name (SCENARIO=...)
	./web/integration/speaker-e2e.sh --scenarios "$(SCENARIO)"

test-join: ## Check the join form is usable (needs the server running)
	cd web && $(NPM) run test:join

test-settings: ## Check settings persistence and the responsive tiers (needs the server running)
	cd web && $(NPM) run test:settings

image: ## Build the container image locally, tagged IMAGE:dev (Dockerfile rewritten in Wave 3)
	$(DOCKER_BUILD) -t $(IMAGE):dev .

image-test: ## go vet + Go unit tests in the image's toolchain (what CI runs)
	$(DOCKER_BUILD) --progress=plain --target test .

publish: ## Build and push IMAGE:<each of TAGS> (CI; needs docker login)
	$(DOCKER_BUILD) $(foreach t,$(TAGS),-t $(IMAGE):$(t)) .
	$(foreach t,$(TAGS),$(DOCKER) push $(IMAGE):$(t) &&) true
