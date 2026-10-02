# mumble-neo — development tasks.
#
# Phase targets are added as each phase lands, so `make help` always lists only
# things that actually work.

SHELL := /usr/bin/env bash
GO    ?= go
NPM   ?= npm
BIN   := gateway/bin/mumble-neo-gateway

.DEFAULT_GOAL := help
.PHONY: help server tools test test-race e2e e2e-real e2e-default e2e-speaker test-join test-settings test-sso-ui integration integration-race mumblectl web web-dev gateway run clean screenshare screenshare-test dev

help: ## List available targets
	@grep -hE '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) \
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

e2e-speaker: ## Record a real audio output and prove what the speakers played
	./web/integration/speaker-e2e.sh

# A single speaker scenario, for when only one question is in play:
#   make e2e-speaker-one SCENARIO=app-two-talkers
e2e-speaker-one: ## One speaker scenario by name (SCENARIO=...)
	./web/integration/speaker-e2e.sh --scenarios "$(SCENARIO)"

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