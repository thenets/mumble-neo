# mumble-neo — development tasks.
#
# Phase targets are added as each phase lands, so `make help` always lists only
# things that actually work.

SHELL := /usr/bin/env bash
GO    ?= go
NPM   ?= npm
BIN   := gateway/bin/mumble-neo-gateway

.DEFAULT_GOAL := help
.PHONY: help server tools test test-race mumblectl gateway run clean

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

test-race: ## Run Go tests under the race detector
	cd gateway && CGO_ENABLED=1 $(GO) test -race ./...

mumblectl: ## Build the protocol verification CLI
	cd gateway && $(GO) build -o bin/mumblectl ./cmd/mumblectl

gateway: ## Build the gateway binary
	cd gateway && $(GO) build -o bin/mumble-neo-gateway ./cmd/gateway

run: gateway ## Run the gateway with the frontend served from disk
	cd gateway && ./bin/mumble-neo-gateway -dev

clean: ## Remove build output and local server state
	rm -rf gateway/bin web/dist