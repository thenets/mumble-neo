# mumble-neo — development tasks.
#
# Phase targets are added as each phase lands, so `make help` always lists only
# things that actually work.

SHELL := /usr/bin/env bash
GO    ?= go
NPM   ?= npm
BIN   := gateway/bin/mumble-neo-gateway

# Container image. CI overrides TAGS (and VERSION on a release tag); see
# .forgejo/workflows/ci.yaml.
DOCKER  ?= docker
IMAGE   ?= quay.io/dednets/mumble-neo
COMMIT  ?= $(shell git rev-parse --short=7 HEAD 2>/dev/null || echo unknown)
VERSION ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo dev)
TAGS    ?= $(COMMIT)
# BuildKit skips the test stages unless they are the target; the legacy builder
# would run every stage on every image build.
DOCKER_BUILD = DOCKER_BUILDKIT=1 $(DOCKER) build --build-arg VERSION=$(VERSION) --build-arg COMMIT=$(COMMIT)

.DEFAULT_GOAL := help
.PHONY: help server tools test test-race e2e e2e-real e2e-default e2e-speaker e2e-container test-pocketid e2e-sso test-join test-settings test-sso-ui integration integration-race mumblectl web web-dev gateway run clean screenshare screenshare-test dev image image-test image-integration publish

help: ## List available targets
	@grep -hE '^[a-zA-Z0-9_-]+:.*?## ' $(MAKEFILE_LIST) \
		| sort \
		| awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-16s\033[0m %s\n", $$1, $$2}'

server: ## Run the dev murmur server in the foreground
	@./server/up.sh

tools: ## Verify the toolchain is present
	@echo "==> go    $$($(GO) version)"
	@echo "==> node  $$(node --version)"
	@echo "==> npm   $$(npm --version)"
	@command -v mumble-server >/dev/null \
		&& echo "==> mumble-server $$(mumble-server --version)" \
		|| { echo "==> mumble-server MISSING (sudo apt-get install -y mumble-server)"; exit 1; }

test: ## Run Go tests
	cd gateway && $(GO) test ./...

e2e: ## Drive two real browsers through the full voice path (needs server + gateway running)
	cd web && $(NPM) run e2e

e2e-real: ## Real browsers with distinct audio fixtures (starts its own murmur + gateway)
	./web/integration/run.sh

e2e-default: ## Real browsers, a first-time user on the defaults and a speech-level mic
	E2E_TARGET=default-voice-e2e.mjs ./web/integration/run.sh

e2e-container: ## Gateway image on a docker bridge, remote browsers via published ports (-ice-public-ip)
	./web/integration/container-e2e.sh

e2e-speaker: ## Record a real audio output and prove what the speakers played
	./web/integration/speaker-e2e.sh

# A single speaker scenario, for when only one question is in play:
#   make e2e-speaker-one SCENARIO=app-two-talkers
e2e-speaker-one: ## One speaker scenario by name (SCENARIO=...)
	./web/integration/speaker-e2e.sh --scenarios "$(SCENARIO)"

test-pocketid: ## Prove the Pocket ID (SSO provider) harness alone: docker + a real browser, no gateway
	./web/integration/pocketid/selftest.sh

e2e-sso: gateway ## SSO end to end: real Pocket ID (docker), murmur, the gateway binary and real browsers
	./web/integration/sso-e2e.sh

test-join: ## Check the join form is usable (needs the gateway running)
	cd web && $(NPM) run test:join

test-settings: ## Check settings persistence, the VAD gate and the responsive tiers (needs the gateway running)
	cd web && $(NPM) run test:settings

test-sso-ui: ## Check the sign-in, signed-in and guest-password UI with /api/me mocked (needs the gateway running)
	cd web && $(NPM) run test:sso-ui

dev: ## Rebuild the frontend, restart the gateway on https://127.0.0.1:8080, wait for it
	@./scripts/dev-restart.sh

screenshare: ## Run the screen-share PoC relay (needs the murmur server)
	cd gateway && $(GO) run ./poc/screenshare/relay/cmd/relay -listen 127.0.0.1:8090

screenshare-test: ## Screen-share PoC end to end (needs the relay running)
	cd gateway/poc/screenshare && $(NPM) run e2e

# TESTFLAGS goes to both, so a single failing case can be re-run on its own:
#   make integration TESTFLAGS='-run TestEverySpeaker -v'
TESTFLAGS ?=

integration: ## End-to-end: real murmur, real gateway, real WebRTC peers, byte-exact audio
	cd gateway && $(GO) test ./test/integration/... $(TESTFLAGS)

integration-race: ## The same end-to-end suite under the race detector
	cd gateway && CGO_ENABLED=1 $(GO) test -race ./test/integration/... $(TESTFLAGS)

test-race: ## Run Go tests under the race detector
	cd gateway && CGO_ENABLED=1 $(GO) test -race ./...

mumblectl: ## Build the protocol verification CLI
	cd gateway && $(GO) build -o bin/mumblectl ./cmd/mumblectl

web: ## Build the frontend into gateway/web/dist (required before `make gateway`)
	cd web && $(NPM) install --silent && $(NPM) run build

web-dev: ## Run the Vite dev server with hot reload
	cd web && $(NPM) install --silent && $(NPM) run dev

gateway: web ## Build the gateway binary with the frontend embedded
	@# go:embed resolves relative to the Go package, so the built assets have to
	@# live in gateway/web/dist. Copying keeps web/dist as the frontend's own
	@# output rather than pointing Vite outside its project root.
	rm -rf gateway/web/dist
	cp -r web/dist gateway/web/dist
	cd gateway && $(GO) build -o bin/mumble-neo-gateway ./cmd/gateway

run: ## Run the gateway with the frontend served from disk (hot reload friendly)
	cd gateway && $(GO) run ./cmd/gateway -dev -log-level debug

clean: ## Remove build output and local server state
	rm -rf gateway/bin web/dist

image: ## Build the container image locally, tagged IMAGE:dev
	$(DOCKER_BUILD) -t $(IMAGE):dev .

image-test: ## go vet + Go unit tests in the image's toolchain (what CI runs)
	$(DOCKER_BUILD) --progress=plain --target test .

image-integration: ## The end-to-end Go suite against a real murmur, in Docker (what CI runs)
	$(DOCKER_BUILD) --progress=plain --target integration .

publish: ## Build and push IMAGE:<each of TAGS> (CI; needs docker login)
	$(DOCKER_BUILD) $(foreach t,$(TAGS),-t $(IMAGE):$(t)) .
	$(foreach t,$(TAGS),$(DOCKER) push $(IMAGE):$(t) &&) true