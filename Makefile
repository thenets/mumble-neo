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
	test-status test-unsupported e2e-reconnect e2e-admin e2e-cert e2e-all \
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

# Browser suites. Each one runs through web/integration/run.sh, which starts
# server/bin/mumble-neo on a free port with a fresh data dir (run `make server`
# first) and tears it down afterwards. To run one against a server you started
# yourself: cd web && node <suite> --url https://host:port/
e2e: ## Two real browsers join and voice crosses both ways (quick check)
	E2E_TARGET=../e2e.mjs ./web/integration/run.sh

e2e-real: ## Two real browsers hear each other, identified by session and frequency
	./web/integration/run.sh

e2e-default: ## Real browsers, a first-time user on the defaults with a quiet mic
	E2E_TARGET=default-voice-e2e.mjs ./web/integration/run.sh

e2e-reconnect: ## The server freezes and restarts mid-call; voice comes back without a reload
	E2E_TARGET=reconnect-e2e.mjs ./web/integration/run.sh

e2e-admin: ## Bootstrap admin: create a channel, ACL, kick, ban, unban through the dialogs
	E2E_TARGET=admin-e2e.mjs ./web/integration/run.sh

e2e-cert: ## WebTransport trusts only the certificate hashes from /api/v1/info
	E2E_TARGET=cert-e2e.mjs ./web/integration/run.sh

e2e-container: ## Server image on a docker bridge, remote browsers (rewritten in Wave 4)
	./web/integration/container-e2e.sh

e2e-speaker: ## Record a real audio output (PulseAudio in docker) and prove what the speakers played
	./web/integration/speaker-e2e.sh

e2e-speaker-one: ## One speaker scenario by name (SCENARIO=...)
	./web/integration/speaker-e2e.sh --scenarios "$(SCENARIO)"

test-join: ## The join form: usable, refusals shown under the right field, usable again
	E2E_TARGET=../join-test.mjs ./web/integration/run.sh

test-settings: ## Settings sections, persistence and the responsive tiers
	E2E_TARGET=../settings-test.mjs ./web/integration/run.sh

test-status: ## The connection line under your name tells the truth
	E2E_TARGET=../status-test.mjs ./web/integration/run.sh

test-unsupported: ## Browsers without WebTransport / an Opus encoder are told so
	E2E_TARGET=../unsupported-test.mjs ./web/integration/run.sh

E2E_ALL := ../e2e.mjs voice-e2e.mjs default-voice-e2e.mjs reconnect-e2e.mjs admin-e2e.mjs cert-e2e.mjs \
	../join-test.mjs ../settings-test.mjs ../status-test.mjs ../unsupported-test.mjs

e2e-all: ## Every browser suite except the speaker recording, each against a fresh server
	@failed=""; for t in $(E2E_ALL); do \
		echo "=== $$t"; E2E_TARGET=$$t ./web/integration/run.sh || failed="$$failed $$t"; \
	done; \
	if [ -n "$$failed" ]; then echo "e2e-all: FAILED:$$failed"; exit 1; fi; echo "e2e-all: all suites passed"

image: ## Build the container image locally, tagged IMAGE:dev (Dockerfile rewritten in Wave 3)
	$(DOCKER_BUILD) -t $(IMAGE):dev .

image-test: ## go vet + Go unit tests in the image's toolchain (what CI runs)
	$(DOCKER_BUILD) --progress=plain --target test .

publish: ## Build and push IMAGE:<each of TAGS> (CI; needs docker login)
	$(DOCKER_BUILD) $(foreach t,$(TAGS),-t $(IMAGE):$(t)) .
	$(foreach t,$(TAGS),$(DOCKER) push $(IMAGE):$(t) &&) true
