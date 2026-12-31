# mumble-neo: development tasks. `make help` lists them.
#
# One Rust binary (core/neo-server) serves the embedded web client
# over HTTPS on TCP and the WebTransport session over HTTP/3 on UDP, both on
# port 8443.

SHELL  := /usr/bin/env bash
GO     ?= go
NPM    ?= npm
CARGO  ?= cargo
# protoc 3.21.12 and protoc-gen-go v1.36.11, the versions the committed code
# was generated with: the ones on PATH when they are those versions (CI),
# else pinned copies scripts/tools/ fetches into .tools/. Recursive variables:
# only the targets that use them run the scripts.
PROTOC        ?= $(shell scripts/tools/protoc.sh)
PROTOC_GEN_GO ?= $(shell scripts/tools/protoc-gen-go.sh)
CARGO_TARGET_DIR ?= $(CURDIR)/core/target
BIN    := $(CARGO_TARGET_DIR)/release/mumble-neo

# Where `make run` / `make dev` listen, and the data directory they use.
LISTEN   ?= 0.0.0.0:8443
DATA_DIR ?= server/data
# Vite's port for `make web-dev` (5173 is taken on the dev box).
WEB_PORT ?= 5174
# Vite's port for `make dialogs-lab` (the audio lab picks a free one itself).
DIALOGS_LAB_PORT ?= 5291
# Vite's port for `make vista-lab`.
VISTA_LAB_PORT ?= 5293
# Vite's port for `make screenshare-ui`.
SCREENSHARE_UI_PORT ?= 5321
# Vite's port for `make camera-ui`.
CAMERA_UI_PORT ?= 5339
# Vite's port for `make classic-ui`.
CLASSIC_UI_PORT ?= 5325
# Vite's port for `make photo-viewer`.
PHOTO_VIEWER_PORT ?= 5329
# Vite's port for `make avatar-ui`.
AVATAR_UI_PORT ?= 5327
# Vite's port for `make theme-ui`.
THEME_UI_PORT ?= 5333
# Vite's port for `make transfers-ui`.
TRANSFERS_UI_PORT ?= 5335
# Vite's port for `make status-ui`.
STATUS_UI_PORT ?= 5337

# Container image, built locally (`make image`). IMAGE is the public name
# people pull; the image is built from main and from release tags after CI
# passes, not from this Makefile.
DOCKER    ?= docker
IMAGE     ?= dist.thenets.org/mumble-neo
COMMIT    ?= $(shell git rev-parse HEAD 2>/dev/null || echo unknown)
VERSION   ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo dev)
LDFLAGS   := -X main.version=$(VERSION) -X main.commit=$(COMMIT)
DOCKER_BUILD = DOCKER_BUILDKIT=1 $(DOCKER) build --build-arg VERSION=$(VERSION) --build-arg COMMIT=$(COMMIT)

# Generated code locations (committed; `make proto-check` fails on drift).
PROTO_SRC := proto/neo/v1/neo.proto
PB_GO     := server/internal/pb
PB_TS     := web/src/net/proto/gen
# Mumble's own protocol (vendored, BSD-3; proto/mumble/README.md), Go only.
MUMBLE_PROTO  := proto/mumble
MUMBLE_PB_GO  := server/internal/mumble/mumblepb
MUMBLE_PB_PKG := github.com/thenets/mumble-neo/server/internal/mumble/mumblepb
# The C ABI payloads of the native macOS client's Go core (server/cmd/libneo):
# Go always; Swift (with neo.proto) on a Mac with Xcode, where
# `make proto-swift-check` guards it.
LIBNEO_PROTO := proto/libneo/v1/libneo.proto
LIBNEO_PB_GO := server/internal/libneo/lnpb
PB_SWIFT     := macos/Sources/NeoProto

.DEFAULT_GOAL := help
.PHONY: help tools proto proto-check proto-swift proto-swift-check web web-dev web-test server run dev \
	test test-race integration integration-race \
	e2e e2e-real e2e-default e2e-devices e2e-e2ee e2e-speaker e2e-speaker-one test-join test-settings \
	test-status test-unsupported e2e-reconnect e2e-admin e2e-admin-settings e2e-server-status e2e-cert e2e-relay e2e-update e2e-harness e2e-all e2e-mumble \
	audio-lab dialogs-lab vista-lab image image-test clean

help: ## List the targets
	@grep -hE '^[a-zA-Z0-9_-]+:.*?## ' $(MAKEFILE_LIST) \
		| awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-17s\033[0m %s\n", $$1, $$2}'

tools: ## Check the toolchain (go, node, npm, protoc 3.21.12, protoc-gen-go; the pinned ones are fetched into .tools/)
	@echo "==> go     $$($(GO) version)"
	@echo "==> node   $$(node --version)"
	@echo "==> npm    $$($(NPM) --version)"
	@[ -n "$(PROTOC)" ] && echo "==> protoc $$($(PROTOC) --version) ($(PROTOC))" \
		|| { echo "==> protoc MISSING (scripts/tools/protoc.sh could not fetch 3.21.12; or: sudo apt-get install -y protobuf-compiler)"; exit 1; }
	@[ -n "$(PROTOC_GEN_GO)" ] && echo "==> protoc-gen-go $$($(PROTOC_GEN_GO) --version) ($(PROTOC_GEN_GO))" \
		|| { echo "==> protoc-gen-go MISSING (go install google.golang.org/protobuf/cmd/protoc-gen-go@v1.36.11)"; exit 1; }

web/node_modules: web/package.json web/package-lock.json
	cd web && $(NPM) ci --no-audit --no-fund
	@touch $@

# --- code generation ---------------------------------------------------------

proto: web/node_modules ## Regenerate Go and TypeScript from proto/neo, Go from proto/mumble and proto/libneo, and Swift on a Mac with Xcode
	@[ -n "$(PROTOC)" ] && [ -n "$(PROTOC_GEN_GO)" ] || { echo "no protoc 3.21.12 or protoc-gen-go v1.36.11 (make tools)"; exit 1; }
	rm -f $(PB_GO)/*.pb.go
	@. scripts/lib/safe-rm.sh && safe_rm_dir "$(CURDIR)/$(PB_TS)" "$(CURDIR)/web/src/net/proto"
	mkdir -p $(PB_GO) $(PB_TS)
	$(PROTOC) -I proto --plugin=protoc-gen-go=$(PROTOC_GEN_GO) \
		--go_out=$(PB_GO) --go_opt=module=github.com/thenets/mumble-neo/server/internal/pb \
		--plugin=protoc-gen-es=web/node_modules/.bin/protoc-gen-es \
		--es_out=$(PB_TS) --es_opt=target=ts,import_extension=none \
		$(PROTO_SRC)
	rm -f $(MUMBLE_PB_GO)/*.pb.go $(MUMBLE_PB_GO)/udppb/*.pb.go
	mkdir -p $(MUMBLE_PB_GO)/udppb
	$(PROTOC) -I $(MUMBLE_PROTO) --plugin=protoc-gen-go=$(PROTOC_GEN_GO) \
		--go_out=$(MUMBLE_PB_GO) --go_opt=module=$(MUMBLE_PB_PKG) \
		--go_opt=MMumble.proto=$(MUMBLE_PB_PKG) \
		--go_opt=MMumbleUDP.proto=$(MUMBLE_PB_PKG)/udppb \
		$(MUMBLE_PROTO)/Mumble.proto $(MUMBLE_PROTO)/MumbleUDP.proto
	rm -f $(LIBNEO_PB_GO)/*.pb.go
	mkdir -p $(LIBNEO_PB_GO)
	$(PROTOC) -I proto --plugin=protoc-gen-go=$(PROTOC_GEN_GO) \
		--go_out=$(LIBNEO_PB_GO) --go_opt=module=github.com/thenets/mumble-neo/server/internal/libneo/lnpb \
		$(LIBNEO_PROTO)
	@if [ "$$(uname -s)" = Darwin ] && command -v xcrun >/dev/null 2>&1 && xcrun --find swift >/dev/null 2>&1; then \
		$(MAKE) --no-print-directory proto-swift PROTOC="$(PROTOC)"; \
	else echo "==> Swift code left as it is (needs a Mac with Xcode; make proto-swift-check guards it there)"; fi

proto-check: proto ## Fail if the committed generated code differs from neo.proto, proto/mumble or proto/libneo
	@if [ -n "$$(git status --porcelain -- $(PB_GO) $(PB_TS) $(MUMBLE_PB_GO) $(LIBNEO_PB_GO))" ]; then \
		git status --short -- $(PB_GO) $(PB_TS) $(MUMBLE_PB_GO) $(LIBNEO_PB_GO); \
		echo "generated code is out of date: run make proto and commit"; exit 1; \
	fi
	@echo "generated code is up to date"

# protoc-gen-swift is built from the swift-protobuf release macos/Package.resolved
# pins, so the generated code always matches the runtime it compiles against.
proto-swift: ## Regenerate the Swift protobuf code in macos/Sources/NeoProto from neo.proto and libneo.proto (needs Xcode)
	@[ -n "$(PROTOC)" ] || { echo "no protoc 3.21.12 (make tools)"; exit 1; }
	@gen="$$(scripts/tools/protoc-gen-swift.sh)" || exit 1; \
	rm -f $(PB_SWIFT)/*.pb.swift; mkdir -p $(PB_SWIFT); \
	echo "$(PROTOC) -I proto --plugin=protoc-gen-swift=$$gen --swift_out=$(PB_SWIFT) $(PROTO_SRC) $(LIBNEO_PROTO)"; \
	$(PROTOC) -I proto --plugin=protoc-gen-swift="$$gen" \
		--swift_out=$(PB_SWIFT) --swift_opt=Visibility=Public --swift_opt=FileNaming=DropPath \
		$(PROTO_SRC) $(LIBNEO_PROTO)

proto-swift-check: proto-swift ## Fail if the committed Swift protobuf code differs from neo.proto or libneo.proto (needs Xcode)
	@if [ -n "$$(git status --porcelain -- $(PB_SWIFT))" ]; then \
		git status --short -- $(PB_SWIFT); \
		echo "generated Swift code is out of date: run make proto-swift and commit"; exit 1; \
	fi
	@echo "generated Swift code is up to date"

# --- build and run -------------------------------------------------------------

web: web/node_modules ## Build the web client into web/dist (typecheck + vite build)
	cd web && $(NPM) run build

web-dev: web/node_modules ## Vite with hot reload on 0.0.0.0:WEB_PORT (5174), proxying /api and /healthz to :8443
	@echo "==> WebTransport needs a secure context: over the LAN, http://<host>:$(WEB_PORT) only runs the UI"
	@echo "    against the fake engine (?fake=1). Use 'make dev' to test real voice from another machine."
	cd web && $(NPM) exec -- vite --host 0.0.0.0 --port $(WEB_PORT) --strictPort

web-test: web/node_modules ## Typecheck and unit-test the web client (vitest)
	cd web && $(NPM) run typecheck && $(NPM) test

.PHONY: rust-server go-server
server: web ## Build the Rust server with the web client embedded
	$(MAKE) --no-print-directory rust-server

rust-server: ## Build the locked Rust server, embedding web/dist when present
	MUMBLE_NEO_VERSION="$(VERSION)" MUMBLE_NEO_COMMIT="$(COMMIT)" CARGO_TARGET_DIR="$(CARGO_TARGET_DIR)" \
		$(CARGO) build --locked --release --manifest-path core/Cargo.toml -p neo-server
	@"$(BIN)" -version

go-server: web ## Build the Go reference with the web client embedded
	find server/internal/app/webassets/dist -mindepth 1 ! -name .gitkeep -delete
	cp -r web/dist/. server/internal/app/webassets/dist/
	cd server && CGO_ENABLED=0 $(GO) build -trimpath -ldflags "$(LDFLAGS)" -o bin/mumble-neo ./cmd/mumble-neo
	@server/bin/mumble-neo -version

run: server ## Build, then run the server in the foreground on 0.0.0.0:8443 with server/data
	"$(BIN)" -listen $(LISTEN) -data-dir $(DATA_DIR)

dev: ## Rebuild + restart the server in the background on 0.0.0.0:8443; prints LAN URL and admin token
	@LISTEN=$(LISTEN) DATA_DIR=$(DATA_DIR) ./scripts/dev-restart.sh

# --- tests -----------------------------------------------------------------------

test: ## Run the Rust server and web client tests
	$(MAKE) integration
	$(MAKE) web-test

.PHONY: go-test test-changed
go-test: ## Vet and test the permitted Go reference packages (vet compiles server/test too)
	cd server && $(GO) vet ./internal/... ./cmd/mumble-neo ./test/... && $(GO) test ./internal/... ./cmd/mumble-neo

.PHONY: go-integration
go-integration: ## The Go reference's integration suite (server/test/integration); NEO_SERVER_BIN=<binary> runs it against that binary
	cd server && $(GO) test -count=1 -p 1 ./test/integration/

# What test-changed compares with: the merge base of BASE and HEAD, plus the
# working tree (staged, unstaged, untracked).
BASE ?= origin/main
test-changed: ## Only the checks that cover what changed since BASE (origin/main) and in the working tree (DRY_RUN=1: list them; KEEP_GOING=1)
	@node scripts/affected.mjs --base $(BASE) $(if $(DRY_RUN),--dry-run) $(if $(KEEP_GOING),--keep-going)

.PHONY: public-guard hooks
public-guard: ## Nothing private in the tracked files (scripts/public-guard.sh tree), then the guard's self-test
	scripts/public-guard.sh tree
	scripts/public-guard.test.sh

.PHONY: parity
GO_SERVER   ?= server/bin/mumble-neo
RUST_SERVER ?= core/target/release/mumble-neo
CASE        ?= join-admission
parity: ## One recorded client scenario against two server binaries, transcripts compared: make parity GO_SERVER=... RUST_SERVER=... CASE=join-admission [REPEAT=10 PARITY_SHOW=1]
	scripts/rust-port/parity-case.sh "$(CASE)" "$(GO_SERVER)" "$(RUST_SERVER)"

.PHONY: notices notices-check notices-native notices-native-check
# docs/licensing.md. The server notices read the Cargo and npm lockfiles. The
# native clients' (macOS, iPhone, Apple Watch, Windows, Linux) read the
# manifest, its licence texts and core/Cargo.lock (the Rust libneo), not npm.
notices: web/node_modules notices-native ## Regenerate every shipped artefact's notices
	node scripts/notices.mjs write
	python3 scripts/rust-notices.py server

notices-check: web/node_modules notices-native-check ## Check every shipped artefact's notices
	node scripts/notices.mjs --check
	python3 scripts/rust-notices.py server --check

notices-native: ## Regenerate the native clients' notices and the Rust libneo crate report
	python3 scripts/rust-notices.py core
	node scripts/notices.mjs write native
	node scripts/notices.mjs write apple
	node scripts/notices.mjs write macos

notices-native-check: ## Check the native clients' notices and the Rust libneo crate report
	python3 scripts/rust-notices.py core --check
	node scripts/notices.mjs --check native
	node scripts/notices.mjs --check apple
	node scripts/notices.mjs --check macos

hooks: ## Turn on the git hooks in .githooks/ (the public guard on commit and push) for this clone and its worktrees
	git config core.hooksPath .githooks
	@echo "hooks: core.hooksPath=.githooks (pre-commit, commit-msg, pre-push)"

test-race: ## Run the Go reference tests under the race detector
	cd server && CGO_ENABLED=1 $(GO) test -race ./internal/... ./cmd/mumble-neo ./test/...

integration: ## Build and test the Rust server, including its executable integration tests
	$(CARGO) test --locked --no-fail-fast --manifest-path core/Cargo.toml -p neo-server

integration-race: test-race ## Run the Go reference tests under the race detector

# --- the shared app art (design/icons/) ------------------------------------------------
#
# The app icon and the tray and badge icons every native app uses (the Linux
# and Windows trays, the Flatpak and AppImage, dist.toml), committed. Rendered
# from design/icons/art.mjs by Playwright's Chromium, from web/node_modules.
# The Tauri app keeps its own copies: run desktop-tauri-icons after it.
.PHONY: app-icons
app-icons: web/node_modules ## Regenerate design/icons (the app icon, tray and badges) from design/icons/art.mjs (committed; then make desktop-tauri-icons)
	node design/icons/icons.mjs

# --- desktop app, Tauri (desktop-tauri/, docs/desktop-tauri.md) ---------------------
#
# A thin shell in Tauri 2 around a server's own web client, on the system web
# view, macOS first. Its picker page (desktop-tauri/picker/, plain HTML, CSS
# and JavaScript) is copied into desktop-tauri/out, its frontendDist, with the
# logo from design/icons. Needs Rust (rustup); cargo is
# looked for on PATH, then in ~/.cargo/bin. On Linux, the WebKitGTK 4.1 dev
# packages (docs/desktop-tauri.md).
CARGO ?= cargo
# The Tauri CLI, pinned (it builds the .app and .dmg; it also runs cargo).
TAURI_CLI ?= $(NPM) exec --yes -- @tauri-apps/cli@2.12.4
# rustup's ~/.cargo/bin, for shells that do not have it on PATH.
CARGO_ENV = env PATH="$$PATH:$(HOME)/.cargo/bin"
# Passed to `tauri build` as it is, e.g. "--bundles app" or "--target universal-apple-darwin".
DESKTOP_TAURI_TARGETS ?=
# The server `make desktop-tauri-run` opens (host:port); empty: the picker, or the last one.
DESKTOP_SERVER ?=
# The port of the server `make desktop-tauri-test` starts (empty: a free one).
DESKTOP_TAURI_TEST_PORT ?=
# xvfb-run when there is no display to draw on (CI already wraps it: no double wrap).
DESKTOP_XVFB = $(if $(DISPLAY),,$(shell command -v xvfb-run >/dev/null && echo xvfb-run -a))

.PHONY: desktop-tauri desktop-tauri-icons desktop-tauri-assets desktop-tauri-run desktop-tauri-dist desktop-tauri-test
# The picker page, as the Tauri app serves it (frontendDist desktop-tauri/out,
# tauri.conf.json's beforeBuildCommand): picker.html, .css, .js as they are,
# and its logo in icons/. The build embeds it, so it has to exist first.
desktop-tauri-assets:
	mkdir -p desktop-tauri/out/icons
	cp desktop-tauri/picker/picker.html desktop-tauri/picker/picker.css desktop-tauri/picker/picker.js desktop-tauri/out/
	cp design/icons/app-icons/icon.png desktop-tauri/out/icons/icon.png

# `tauri icon` also writes Store, Android and iOS sets, so it writes to target/
# (git-ignored) and only the files the app uses are copied. 32x32.png is the
# shared small drawing (a heavier mark); tray/ holds copies of app-icons/.
desktop-tauri-icons: ## Tauri desktop app: regenerate desktop-tauri/icons from design/icons (committed)
	mkdir -p desktop-tauri/target/icons
	cd desktop-tauri && $(TAURI_CLI) icon ../design/icons/icon.svg -o target/icons
	cd desktop-tauri/target/icons && cp 128x128.png 128x128@2x.png icon.png icon.icns icon.ico ../../icons/
	cp design/icons/app-icons/tray-idle.png desktop-tauri/icons/32x32.png
	cp design/icons/app-icons/tray-*.png design/icons/app-icons/badge-*.png desktop-tauri/icons/tray/

desktop-tauri: desktop-tauri-assets ## Tauri desktop app: the picker page, then a debug build in desktop-tauri/target/debug
	cd desktop-tauri && $(CARGO_ENV) $(CARGO) build --locked

desktop-tauri-run: desktop-tauri ## Run the Tauri desktop app (debug build; DESKTOP_SERVER=host:port opens that server)
	cd desktop-tauri && MUMBLE_NEO_DESKTOP_SERVER=$(DESKTOP_SERVER) ./target/debug/mumble-neo-desktop

desktop-tauri-dist: ## Package the Tauri desktop app: macOS .app and .dmg, ad-hoc signed, in desktop-tauri/target/release/bundle
	@# CI=true: the dmg is made without scripting Finder to arrange its window
	@# (bundle_dmg.sh --skip-jenkins), which needs an Automation permission (a
	@# prompt) and times out in a headless session.
	cd desktop-tauri && $(CARGO_ENV) CI=true $(TAURI_CLI) build --ci $(DESKTOP_TAURI_TARGETS)
	@find desktop-tauri/target -path '*/release/bundle/*' -maxdepth 6 \( -name '*.app' -o -name '*.dmg' -o -name '*.deb' -o -name '*.AppImage' \) -prune \
		-exec du -sh {} + 2>/dev/null || true

desktop-tauri-test: desktop-tauri ## Tauri desktop app: cargo test, then its smoke suite against a real server (run `make server` first; DESKTOP_TAURI_TEST_PORT)
	cd desktop-tauri && $(CARGO_ENV) $(CARGO) test --locked
	$(DESKTOP_XVFB) env $(if $(DESKTOP_TAURI_TEST_PORT),E2E_PORT=$(DESKTOP_TAURI_TEST_PORT)) E2E_TARGET=../../desktop-tauri/test/smoke.mjs ./web/integration/run.sh

# --- native macOS app (macos/) ---------------------------------------------------------
#
# SwiftUI on top of the Rust client core: core/neo-ffi built as static
# archives into macos/build/libneo-rs/LibNeo.xcframework, with the header and
# module map of core/neo-ffi/include (macos/scripts/libneo-rs.sh), and the VP9
# codec (libvpx + dotnet/scripts/neo_vpx.c) into
# macos/Frameworks/NeoVpx.xcframework (macos/scripts/vpx.sh), then the SwiftPM package in macos/, then "macos/build/Mumble Neo.app"
# (macos/scripts/bundle.sh, ad-hoc signed with the hardened runtime unless
# MACOS_SIGN_IDENTITY names a certificate). Needs a Mac with Xcode and Rust
# with the Apple targets (core/scripts/README.md; macos/scripts/toolchain.sh
# says what is missing). Host tests raise no prompts; tests that open audio
# devices or the Keychain run only with NEO_DEVICE_TESTS=1 (in the test VM),
# and the end-to-end suite only with MACOS_GATE=1.
# The Go cgo library (server/cmd/libneo, macos/scripts/libneo.sh) is kept only
# as a reference; no app or release build uses it.
LIBNEO_BUILD = macos/scripts/libneo-rs.sh

.PHONY: rust-core rust-interop
rust-core: ## Format, lint, test and verify the Rust ABI and license inventory
	core/scripts/test.sh

rust-interop: ## Run admission, post-join and voice with the Rust client against the selected server
	scripts/rust-port/ensure-server.sh
	core/interop/web/admission.sh
	core/interop/web/post-join.sh
	core/interop/web/run.sh

MACOS_APP := macos/build/Mumble Neo.app

.PHONY: macos-libneo macos-vpx macos macos-run macos-dist macos-test macos-e2e
macos-libneo: macos-vpx ## Build the LibNeo (Rust core) and NeoVpx frameworks for macOS
	$(LIBNEO_BUILD)

macos-vpx: ## Native macOS app: build macos/Frameworks/NeoVpx.xcframework, the VP9 codec (libvpx + neo_vpx.c; arm64; UNIVERSAL=1 adds x86_64)
	macos/scripts/vpx.sh

macos: macos-libneo ## Native macOS app: debug build, assembled and signed as macos/build/Mumble Neo.app
	macos/scripts/cache-guard.sh
	cd macos && swift build
	macos/scripts/bundle.sh

macos-run: macos ## Native macOS app: build, then run it in the foreground (its log on this terminal)
	"$(MACOS_APP)/Contents/MacOS/MumbleNeo"

macos-dist: ## Native macOS app: universal (arm64 + x86_64) release build and a .dmg in macos/dist/
	UNIVERSAL=1 $(LIBNEO_BUILD)
	UNIVERSAL=1 macos/scripts/vpx.sh
	macos/scripts/cache-guard.sh
	@# Two --arch: SwiftPM builds with Swift Build (.build/apple), whose
	@# prelink of each library target (NeoKit_Module.o, ld -r) passes -lneo
	@# without the -L of the products folder the xcframeworks' archives are
	@# copied to; a clean tree (CI) fails with "library not found for -lneo".
	@# -Xlinker does not reach that step; clang's LIBRARY_PATH does.
	cd macos && LIBRARY_PATH="$(CURDIR)/macos/.build/apple/Products/Release$${LIBRARY_PATH:+:$$LIBRARY_PATH}" \
		swift build -c release --arch arm64 --arch x86_64
	CONFIG=release UNIVERSAL=1 macos/scripts/bundle.sh
	macos/scripts/dmg.sh "$(VERSION)"
	@# Notarized and stapled when MACOS_NOTARY_PROFILE names a notarytool
	@# keychain profile, or MACOS_NOTARY_KEY an API key's .p8 (CI; docs/macos.md
	@# "Developer ID and notarization"). It changes the .dmg, so it comes
	@# before anything hashes or signs the file.
	@if [ -n "$(MACOS_NOTARY_PROFILE)$(MACOS_NOTARY_KEY)" ]; then macos/scripts/notarize.sh "macos/dist/MumbleNeo-$(VERSION).dmg"; fi

macos-test: macos-libneo ## Native macOS app: swift test on the host (NEO_DEVICE_TESTS=1 adds the audio-device and Keychain tests)
	macos/scripts/cache-guard.sh
	cd macos && swift test

# The VM suite (macos/test/e2e-voice.mjs): the app in its test mode against a
# server run.sh starts and a headless Chromium web client; voice both ways,
# E2EE, QUIC and relay, a whisper, a server restart; screenshots in
# .gate/logs/macos-e2e/. Never on a developer's Mac (audio devices, windows).
# The VM's output is muted first: tart passes the guest's audio to the host's
# speakers, and the suite plays real voice. The suite measures the audio
# inside the app, so the device's volume does not matter to it.
macos-e2e: ## Native macOS app: the end-to-end suite in the test VM (SKIPPED unless MACOS_GATE=1; builds the app, and the server if missing)
	@if [ "$${MACOS_GATE:-}" != 1 ]; then \
		echo "macos-e2e: SKIPPED: runs only with MACOS_GATE=1 (set in the mumble-neo-mac test VM)"; \
	else \
		{ osascript -e 'set volume output muted true' -e 'set volume output volume 0' || true; } && \
		$(MAKE) --no-print-directory macos && \
		scripts/rust-port/ensure-server.sh && \
		E2E_TARGET=../../macos/test/e2e-voice.mjs E2E_TIMEOUT=$${E2E_TIMEOUT:-45000} E2E_SETTLE=$${E2E_SETTLE:-20000} \
			$(if $(MACOS_E2E_PORT),E2E_PORT=$(MACOS_E2E_PORT)) ./web/integration/run.sh; \
	fi

# --- native iOS app (ios/, docs/ios.md) ---------------------------------------------------
#
# The iPhone app reuses the macOS app's SwiftPM package (macos/, its library
# products) and its two xcframeworks, which gain iOS slices (ios-arm64 and
# ios-arm64-simulator; IOS=1 macos/scripts/libneo-rs.sh and vpx.sh) next to the
# macOS one. ios/project.yml is an xcodegen spec: ios/MumbleNeo.xcodeproj is
# generated from it on every build (gitignored), with macos/Package.resolved
# as its pins. Built for the simulator, unsigned, into ios/build/; a device
# build signs with the team in IOS_TEAM_ID. The simulator is the one named
# IOS_SIM (ios/scripts/sim.sh creates it when missing). Needs a Mac with
# Xcode and its iOS platform, Rust and xcodegen (ios/scripts/toolchain.sh says
# what is missing). ios-test runs the package's platform-neutral test targets
# on the simulator, one shared scheme each in macos/.swiftpm/xcode/
# xcshareddata/xcschemes (IOS_TEST_SCHEMES), then the app's own tests
# (ios/Tests, in the MumbleNeo scheme of the generated project; IOS_APP_TESTS=0
# skips them, `make ios-test IOS_TEST_SCHEMES=` runs them alone). ios-run
# hands IOS_ENV to the app as its environment (IOS_ENV="NEO_FAKE=default
# NEO_SCREEN=chat"; the switches are listed in ios/Sources/App/LaunchOptions.swift).
IOS_SIM          ?= mumble-neo-ios
IOS_TEST_SCHEMES ?= NeoKitTests NeoAudioTests NeoUITests NeoVideoTests NeoLiveTests NeoTestModeTests
IOS_APP_TESTS    ?= 1
IOS_ENV          ?=
# ios-install: the developer team that signs (never written in the tree), the
# paired iPhone (a name or identifier from `xcrun devicectl list devices`),
# and, without an Apple ID in Xcode, an App Store Connect API key
# (IOS_ASC_KEY: the .p8 file).
IOS_TEAM_ID      ?=
IOS_DEVICE       ?=
IOS_ASC_KEY      ?=
IOS_ASC_KEY_ID   ?=
IOS_ASC_ISSUER   ?=
IOS_DEVICE_APP   := ios/build/DeviceDerivedData/Build/Products/Debug-iphoneos/MumbleNeo.app
XCODEGEN         ?= xcodegen
IOS_APP          := ios/build/DerivedData/Build/Products/Debug-iphonesimulator/MumbleNeo.app
IOS_BUNDLE_ID    := org.thenets.mumbleneo.ios
# The package's dependencies are cloned once into ios/build/SourcePackages, at
# the versions macos/Package.resolved pins, for the app and the tests alike.
IOS_PACKAGES     := -clonedSourcePackagesDirPath $(CURDIR)/ios/build/SourcePackages -disableAutomaticPackageResolution

.PHONY: ios-libneo ios-vpx ios-project ios ios-run ios-install ios-test ios-icons ios-e2e
ios-libneo: ios-vpx ## Build the LibNeo (Rust core) and NeoVpx frameworks for iOS devices and simulators
	IOS=1 $(LIBNEO_BUILD)

ios-vpx: ## Native iOS app: add the iOS slices (device, simulator) to macos/Frameworks/NeoVpx.xcframework, the VP9 codec
	IOS=1 macos/scripts/vpx.sh

# Standalone watch client with the paired iPhone companion.
WATCH_SIM ?= mumble-neo-watch
WATCH_BUILD := ios/build/WatchDerivedData
WATCH_APP := $(WATCH_BUILD)/Build/Products/Debug-watchsimulator/MumbleNeoWatch.app
WATCH_XCODE = xcodebuild -quiet -project ios/MumbleNeoCompanion.xcodeproj -configuration Debug -derivedDataPath $(WATCH_BUILD) $(IOS_PACKAGES)
.PHONY: watch-project watch watch-test watch-run watch-companion watch-e2e

watch-project: ios-vpx
	ios/scripts/watch-opus.sh
	IOS=1 WATCH=1 macos/scripts/libneo-rs.sh
	cd ios && $(XCODEGEN) generate --quiet --spec watch.yml
	mkdir -p ios/MumbleNeoCompanion.xcodeproj/project.xcworkspace/xcshareddata/swiftpm
	cp macos/Package.resolved ios/MumbleNeoCompanion.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved

watch: watch-project ## Build the watchOS simulator voice client
	$(WATCH_XCODE) -scheme MumbleNeoWatch -destination 'generic/platform=watchOS Simulator' $$(ios/scripts/version.sh) build

watch-companion: watch-project ## Build the iPhone simulator app with the watch app embedded
	$(WATCH_XCODE) -scheme MumbleNeo -destination 'generic/platform=iOS Simulator' $$(ios/scripts/version.sh) build

watch-test: watch-project ## Run the watchOS simulator tests
	id="$$(WATCH_SIM='$(WATCH_SIM)' ios/scripts/watch-sim.sh)" && \
		$(WATCH_XCODE) -scheme MumbleNeoWatch -destination "platform=watchOS Simulator,id=$$id" $$(ios/scripts/version.sh) test

watch-e2e: watch-companion ## Test paired simulator configuration handoff and authenticated voice against a real server
	@scripts/rust-port/ensure-server.sh
	WATCH_SIM='$(WATCH_SIM)' ios/scripts/watch-e2e.sh

watch-run: watch ## Launch the watch app on WATCH_SIM
	id="$$(WATCH_SIM='$(WATCH_SIM)' ios/scripts/watch-sim.sh --boot)" && \
		xcrun simctl install "$$id" $(WATCH_APP) && xcrun simctl launch "$$id" org.thenets.mumbleneo.ios.watchkitapp

ios-project: ## Native iOS app: generate ios/MumbleNeo.xcodeproj from ios/project.yml (xcodegen), pinned to macos/Package.resolved
	cd ios && $(XCODEGEN) generate --quiet --spec project.yml
	mkdir -p ios/MumbleNeo.xcodeproj/project.xcworkspace/xcshareddata/swiftpm
	cp macos/Package.resolved ios/MumbleNeo.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved

ios: ios-libneo ios-project ## Native iOS app: generate ios/MumbleNeo.xcodeproj (xcodegen) and build it for the simulator (debug, into ios/build/)
	version="$$(ios/scripts/version.sh)" && xcodebuild -quiet -project ios/MumbleNeo.xcodeproj -scheme MumbleNeo \
		-configuration Debug -destination 'generic/platform=iOS Simulator' \
		-derivedDataPath ios/build/DerivedData $(IOS_PACKAGES) $$version build

ios-run: ios ## Native iOS app: build, boot the IOS_SIM simulator (mumble-neo-ios), install and launch it (its stdout on this terminal)
	id="$$(IOS_SIM='$(IOS_SIM)' ios/scripts/sim.sh --boot)" && \
		xcrun simctl install "$$id" "$(IOS_APP)" && \
		env $(foreach v,$(IOS_ENV),SIMCTL_CHILD_$(v)) xcrun simctl launch --console-pty --terminate-running-process "$$id" $(IOS_BUNDLE_ID)

ios-install: ios-libneo ios-project ## Native iOS app: build it for a device, signed by the team IOS_TEAM_ID (automatic provisioning), and install it on the paired iPhone IOS_DEVICE (USB or Wi-Fi)
	@[ -n "$(IOS_TEAM_ID)" ] || { echo "ios-install: set IOS_TEAM_ID to the Apple developer team that signs the app"; exit 1; }
	@[ -n "$(IOS_DEVICE)" ] || { echo "ios-install: set IOS_DEVICE to a paired iPhone's name or identifier:"; xcrun devicectl list devices; exit 1; }
	version="$$(ios/scripts/version.sh)" && IOS_TEAM_ID='$(IOS_TEAM_ID)' xcodebuild -quiet -project ios/MumbleNeo.xcodeproj -scheme MumbleNeo \
		-configuration Debug -destination 'generic/platform=iOS' \
		-derivedDataPath ios/build/DeviceDerivedData $(IOS_PACKAGES) \
		-allowProvisioningUpdates -allowProvisioningDeviceRegistration \
		$(if $(IOS_ASC_KEY),-authenticationKeyPath '$(abspath $(IOS_ASC_KEY))' -authenticationKeyID '$(IOS_ASC_KEY_ID)' -authenticationKeyIssuerID '$(IOS_ASC_ISSUER)') \
		$$version build
	xcrun devicectl device install app --device '$(IOS_DEVICE)' '$(IOS_DEVICE_APP)'

ios-test: ios-libneo ios-project ## Native iOS app: the package's platform-neutral tests (IOS_TEST_SCHEMES: NeoKitTests NeoAudioTests NeoUITests NeoVideoTests NeoLiveTests NeoTestModeTests), then the app's own (ios/Tests), on the IOS_SIM simulator
	id="$$(IOS_SIM='$(IOS_SIM)' ios/scripts/sim.sh)" && mkdir -p ios/build && cd macos && for scheme in $(IOS_TEST_SCHEMES); do \
		log="../ios/build/test-$$scheme.log"; \
		echo "==> ios-test: $$scheme on $(IOS_SIM) (log: ios/build/test-$$scheme.log)"; \
		xcodebuild test -scheme "$$scheme" -destination "id=$$id" \
			-derivedDataPath ../ios/build/PackageDerivedData $(IOS_PACKAGES) >"$$log" 2>&1; rc=$$?; \
		grep -E 'error:|^✘|Test run with|Executed [1-9]' "$$log" | awk '!seen[$$0]++' | head -50; \
		[ "$$rc" = 0 ] || { echo "ios-test: $$scheme failed (xcodebuild exit $$rc); see ios/build/test-$$scheme.log"; exit 1; }; \
	done
	if [ "$(IOS_APP_TESTS)" = 1 ]; then \
		id="$$(IOS_SIM='$(IOS_SIM)' ios/scripts/sim.sh)" && version="$$(ios/scripts/version.sh)" && log=ios/build/test-MumbleNeo.log && \
		echo "==> ios-test: MumbleNeoTests, the app's own, on $(IOS_SIM) (log: $$log)"; \
		xcodebuild test -project ios/MumbleNeo.xcodeproj -scheme MumbleNeo -destination "id=$$id" \
			-derivedDataPath ios/build/DerivedData $(IOS_PACKAGES) $$version >"$$log" 2>&1; rc=$$?; \
		grep -E 'error:|^✘|Test run with|Executed [1-9]' "$$log" | awk '!seen[$$0]++' | head -50; \
		[ "$$rc" = 0 ] || { echo "ios-test: MumbleNeoTests failed (xcodebuild exit $$rc); see $$log"; exit 1; }; \
	fi

ios-icons: ## Native iOS app: regenerate the iPhone and Watch app icons and the join screen's logo from design/icons/art.mjs (committed; needs web/node_modules for Playwright)
	node ios/scripts/icons.mjs

.PHONY: macos-icon
macos-icon: ## Native macOS app: rebuild macos/Resources/AppIcon.icns from design/icons/icon.icns (committed; run after make app-icons)
	node macos/scripts/icon.mjs

# The simulator suite (ios/test/e2e-voice.mjs): the app in its test mode
# against a server run.sh starts and headless Chromium web clients, on two
# simulators (IOS_SIM and IOS_SIM-2: the camera and identity steps run two
# app instances, and a simulator runs one). The app plays nothing
# (NEO_TEST_SILENT) and never opens the microphone (the test tone), so the
# host's speakers and microphone are left alone. Screenshots in
# .gate/logs/ios-e2e/. IOS_E2E_PORT: the server's port (default: a free one).
ios-e2e: ios ## Native iOS app: the end-to-end suite on two simulators (IOS_SIM, IOS_SIM-2; builds the app, and the server if missing)
	@a="$$(IOS_SIM='$(IOS_SIM)' ios/scripts/sim.sh --boot)" && b="$$(IOS_SIM='$(IOS_SIM)-2' ios/scripts/sim.sh --boot)" && \
		xcrun simctl install "$$a" "$(IOS_APP)" && xcrun simctl install "$$b" "$(IOS_APP)" && \
		scripts/rust-port/ensure-server.sh && \
		IOS_SIM_IDS="$$a,$$b" E2E_TARGET=../../ios/test/e2e-voice.mjs E2E_TIMEOUT=$${E2E_TIMEOUT:-45000} E2E_SETTLE=$${E2E_SETTLE:-20000} \
			$(if $(IOS_E2E_PORT),E2E_PORT=$(IOS_E2E_PORT)) ./web/integration/run.sh

# --- shared .NET code of the native clients (dotnet/) ----------------------------------
#
# C# (.NET 9) over the same Rust client core, shared by the Windows app
# (windows/) and the Linux one: the portable projects (Neo.Proto, Neo.Native,
# Neo.Core, Neo.Audio, Neo.Live, Neo.Shell; dotnet/Neo.sln) build and test on
# this host. core/neo-ffi (cargo, with zig as the cross linker) and the
# vendored libopus are cross-built into dotnet/native/<rid>/
# (dotnet/scripts/native.sh): libneo.dll and
# opus.dll (win-*), libneo.so and libopus.so (linux-*), plus the host's for
# the tests. dotnet/scripts/toolchain.sh says what is missing on the host.
DOTNET ?= $(shell dotnet/scripts/toolchain.sh --dotnet 2>/dev/null || echo dotnet)

.PHONY: dotnet-native dotnet-test windows-native windows-test
dotnet-native: ## Native clients: libneo, opus and the VP9 codec (neovpx, libvpx) for win-arm64, win-x64, linux-arm64, linux-x64 and the host, in dotnet/native/<rid>/
	dotnet/scripts/native.sh

dotnet-test: ## Native clients: the host's libraries, then dotnet test of the portable projects (dotnet/Neo.sln) and node --test windows/test/*.test.mjs linux/test/*.test.mjs
	dotnet/scripts/native.sh host
	@# Honour the selected server, or build the usual fixture without a web client.
	@set -e; \
	if [ -n "$${NEO_SERVER_BIN:-}$${SERVER_IMPL:-}" ]; then \
		NEO_SERVER_BIN="$$(scripts/rust-port/server-bin.sh)"; export NEO_SERVER_BIN; \
	else \
		$(MAKE) --no-print-directory rust-server; \
		NEO_SERVER_BIN="$(BIN)"; export NEO_SERVER_BIN; \
	fi; \
	DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1 "$(DOTNET)" test dotnet/Neo.sln
	@# The VM suites' driver, host-side (no VM): its wait windows, the platform flags.
	node --test windows/test/*.test.mjs linux/test/*.test.mjs

windows-native: dotnet-native ## Alias of dotnet-native

windows-test: dotnet-test ## Alias of dotnet-test

# --- native Windows app (windows/) -----------------------------------------------------
#
# WinUI 3 over dotnet/ (above): the app itself (windows/src/Neo.App,
# Neo.Platform) builds only on Windows, in the mumble-neo-win VM
# (windows/vm/), which gets dotnet/ and dotnet/native/win-* with each sync.
# WINDOWS_LANE names the VM folder C:\neo\<lane>.
WINDOWS_LANE ?= main
WINDOWS_RID ?= win-arm64

.PHONY: windows windows-dist windows-e2e
windows: ## Native Windows app: the DLLs, then sync to the VM and dotnet publish (WINDOWS_RID, default win-arm64) in C:\neo\WINDOWS_LANE
	dotnet/scripts/native.sh $(WINDOWS_RID)
	windows/vm/sync.sh "$(CURDIR)" "$(WINDOWS_LANE)"
	windows/vm/ssh.sh 'cd C:\neo\$(WINDOWS_LANE)\windows; dotnet publish src\Neo.App\Neo.App.csproj -c Debug -r $(WINDOWS_RID) -o publish\$(WINDOWS_RID); exit $$LASTEXITCODE'

windows-dist: ## Native Windows app: self-contained release zips (win-arm64, win-x64) built in the VM, copied to windows/dist/ (build number: RELEASE_BUILD, the commit count)
	dotnet/scripts/native.sh win-arm64 win-x64
	windows/vm/sync.sh "$(CURDIR)" "$(WINDOWS_LANE)"
	windows/vm/ssh.sh 'cd C:\neo\$(WINDOWS_LANE)\windows; powershell -NoProfile -ExecutionPolicy Bypass -File scripts\publish.ps1 -Version "$(VERSION)" -Build $(RELEASE_BUILD); exit $$LASTEXITCODE'
	mkdir -p windows/dist
	windows/vm/ssh.sh 'tar.exe -C C:\neo\$(WINDOWS_LANE)\windows\dist -cf - .' | tar -C windows/dist -xf -
	@ls -l windows/dist/*.zip

# The VM suite (windows/test/e2e-voice.mjs, steps in web/integration/native-e2e.mjs):
# the server and headless Chromium on this host, bound where the VM reaches
# them (WINDOWS_E2E_HOST, the UTM shared network's gateway), the app in the
# VM's desktop in its test mode, driven over TCP. It builds the app in
# C:\neo\$(WINDOWS_E2E_LANE) and holds windows/vm/lock.sh for the whole run
# (waiting up to WINDOWS_LOCK_WAIT seconds). WINDOWS_SYNC_FLAGS=--dirty sends
# uncommitted changes too. Screenshots in .gate/logs/windows-e2e/.
WINDOWS_E2E_LANE ?= e2e
WINDOWS_E2E_HOST ?= 192.168.64.1
WINDOWS_LOCK_WAIT ?= 3600
WINDOWS_SYNC_FLAGS ?=
.PHONY: windows-e2e-locked
windows-e2e: ## Native Windows app: the end-to-end suite, app in the Windows VM (SKIPPED unless WINDOWS_GATE=1; builds the app there, and the server if missing)
	@if [ "$${WINDOWS_GATE:-}" != 1 ]; then \
		echo "windows-e2e: SKIPPED: runs only with WINDOWS_GATE=1 (and the mumble-neo-win VM up)"; \
	else \
		windows/vm/lock.sh -w $(WINDOWS_LOCK_WAIT) -- $(MAKE) --no-print-directory windows-e2e-locked; \
	fi

windows-e2e-locked: # (windows-e2e, under the VM lock)
	@scripts/rust-port/ensure-server.sh
	dotnet/scripts/native.sh $(WINDOWS_RID)
	windows/vm/sync.sh "$(CURDIR)" "$(WINDOWS_E2E_LANE)" $(WINDOWS_SYNC_FLAGS)
	windows/vm/ssh.sh 'cd C:\neo\$(WINDOWS_E2E_LANE)\windows; $$env:MSBUILDDISABLENODEREUSE=1; $$env:DOTNET_CLI_USE_MSBUILD_SERVER=0; dotnet publish src\Neo.App\Neo.App.csproj -c Debug -r $(WINDOWS_RID) -o publish\$(WINDOWS_RID) -nodeReuse:false -p:UseSharedCompilation=false -clp:ErrorsOnly -v:q; exit $$LASTEXITCODE'
	WINDOWS_LANE=$(WINDOWS_E2E_LANE) WINDOWS_APP='C:\neo\$(WINDOWS_E2E_LANE)\windows\publish\$(WINDOWS_RID)\MumbleNeo.exe' \
		E2E_HOST=$(WINDOWS_E2E_HOST) E2E_TARGET=../../windows/test/e2e-voice.mjs E2E_TIMEOUT=$${E2E_TIMEOUT:-45000} E2E_SETTLE=$${E2E_SETTLE:-20000} \
		$(if $(WINDOWS_E2E_PORT),E2E_PORT=$(WINDOWS_E2E_PORT)) ./web/integration/run.sh

# --- native Linux app (linux/, docs/linux.md) ------------------------------------------
#
# GTK 4 + libadwaita over dotnet/ (above), built and tested in the Fedora VM
# mumble-neo-linux (linux/vm/), which gets the worktree (sync.sh) plus
# dotnet/native/linux-* with each sync. LINUX_LANE names the VM folder
# ~/neo/<lane>. Both targets hold linux/vm/lock.sh for the VM part (waiting
# up to LINUX_LOCK_WAIT seconds); LINUX_LOCKED=1 when the caller already
# holds it. LINUX_SYNC_FLAGS=--dirty sends uncommitted changes too. In the
# VM, linux/native/build.sh first builds libneo_apm.so (echo cancellation,
# over webrtc-audio-processing-1) into linux/native/out/<rid>/.
LINUX_LANE ?= main
LINUX_RID ?= linux-arm64
LINUX_LOCK_WAIT ?= 7200
LINUX_SYNC_FLAGS ?=
LINUX_LOCK = $(if $(filter 1,$(LINUX_LOCKED)),,linux/vm/lock.sh -w $(LINUX_LOCK_WAIT) --)
LINUX_DOTNET = DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1 MSBUILDDISABLENODEREUSE=1 DOTNET_CLI_USE_MSBUILD_SERVER=0

.PHONY: linux linux-test linux-locked linux-test-locked
linux: ## Native Linux app: libneo and opus (LINUX_RID), then in the VM: sync to ~/neo/LINUX_LANE, libneo_apm.so, dotnet build linux/MumbleNeo.Linux.sln
	dotnet/scripts/native.sh $(LINUX_RID)
	$(LINUX_LOCK) $(MAKE) --no-print-directory linux-locked

linux-locked: # (linux, under the VM lock)
	linux/vm/sync.sh "$(CURDIR)" "$(LINUX_LANE)" $(LINUX_SYNC_FLAGS)
	linux/vm/ssh.sh 'cd ~/neo/$(LINUX_LANE) && linux/native/build.sh && cd linux && $(LINUX_DOTNET) dotnet build MumbleNeo.Linux.sln -c Debug -nodeReuse:false -clp:ErrorsOnly -v:q'

linux-test: ## Native Linux app: in the VM, dotnet test linux/MumbleNeo.Linux.sln (PulseAudio null sinks, echo cancellation loopback, D-Bus); sync and libneo_apm.so as `make linux`
	dotnet/scripts/native.sh $(LINUX_RID)
	$(LINUX_LOCK) $(MAKE) --no-print-directory linux-test-locked

linux-test-locked: # (linux-test, under the VM lock)
	linux/vm/sync.sh "$(CURDIR)" "$(LINUX_LANE)" $(LINUX_SYNC_FLAGS)
	linux/vm/ssh.sh 'cd ~/neo/$(LINUX_LANE) && linux/native/build.sh && cd linux && NEO_REQUIRE_PULSE=1 $(LINUX_DOTNET) dotnet test MumbleNeo.Linux.sln -v:q --blame-hang-timeout 10m --logger "console;verbosity=detailed"'

# The VM suite (linux/test/e2e-voice.mjs, steps in web/integration/native-e2e.mjs):
# the server and headless Chromium on this host, bound where the VM reaches
# them (LINUX_E2E_HOST, the Tart NAT's gateway), the app in the VM's GNOME
# session in its test mode (linux/vm/run-session.sh), driven over TCP. It
# builds the app (Debug) in ~/neo/$(LINUX_E2E_LANE) and holds linux/vm/lock.sh
# for the whole run (LINUX_LOCKED=1 when the caller holds it already).
# LINUX_SYNC_FLAGS=--dirty sends uncommitted changes too; LINUX_E2E_STEPS
# picks steps. Screenshots in .gate/logs/linux-e2e/.
LINUX_E2E_LANE ?= e2e
LINUX_E2E_HOST ?= 192.168.64.1
.PHONY: linux-e2e linux-e2e-locked
linux-e2e: ## Native Linux app: the end-to-end suite, app in the Linux VM (SKIPPED unless LINUX_GATE=1; builds the app there, and the server if missing)
	@if [ "$${LINUX_GATE:-}" != 1 ]; then \
		echo "linux-e2e: SKIPPED: runs only with LINUX_GATE=1 (and the mumble-neo-linux VM up)"; \
	else \
		dotnet/scripts/native.sh $(LINUX_RID) && \
		$(LINUX_LOCK) $(MAKE) --no-print-directory linux-e2e-locked; \
	fi

linux-e2e-locked: # (linux-e2e, under the VM lock)
	@scripts/rust-port/ensure-server.sh
	linux/vm/sync.sh "$(CURDIR)" "$(LINUX_E2E_LANE)" $(LINUX_SYNC_FLAGS)
	linux/vm/ssh.sh 'cd ~/neo/$(LINUX_E2E_LANE) && linux/native/build.sh && cd linux && $(LINUX_DOTNET) dotnet build src/Neo.Linux.App/Neo.Linux.App.csproj -c Debug -nodeReuse:false -clp:ErrorsOnly -v:q'
	LINUX_E2E_APP=dev LINUX_LANE=$(LINUX_E2E_LANE) E2E_HOST=$(LINUX_E2E_HOST) E2E_TARGET=../../linux/test/e2e-voice.mjs E2E_TIMEOUT=$${E2E_TIMEOUT:-45000} E2E_SETTLE=$${E2E_SETTLE:-20000} \
		$(if $(LINUX_E2E_PORT),E2E_PORT=$(LINUX_E2E_PORT)) ./web/integration/run.sh

# The same suite against a package (steps quic, chat and restart unless
# LINUX_E2E_STEPS says otherwise): LINUX_E2E_APP=flatpak installs
# linux/dist/MumbleNeo-$(LINUX_VERSION)-aarch64.flatpak for neo in the VM
# (flatpak install --user --reinstall --bundle) and runs `flatpak run`;
# LINUX_E2E_APP=appimage copies the AppImage to ~/neo/$(LINUX_E2E_LANE)/packages/.
# Build them first (make linux-flatpak, make linux-appimage). Screenshots in
# .gate/logs/linux-<flatpak|appimage>-e2e/. SKIPPED unless LINUX_GATE=1.
LINUX_E2E_PACKAGE ?= flatpak
.PHONY: linux-e2e-package linux-e2e-package-locked
linux-e2e-package: ## Native Linux app: the VM suite against the Flatpak or AppImage (LINUX_E2E_PACKAGE=flatpak|appimage, from linux/dist; SKIPPED unless LINUX_GATE=1)
	@if [ "$${LINUX_GATE:-}" != 1 ]; then \
		echo "linux-e2e-package: SKIPPED: runs only with LINUX_GATE=1 (and the mumble-neo-linux VM up)"; \
	else \
		$(LINUX_LOCK) $(MAKE) --no-print-directory linux-e2e-package-locked; \
	fi

linux-e2e-package-locked: # (linux-e2e-package, under the VM lock)
	@scripts/rust-port/ensure-server.sh
	@case "$(LINUX_E2E_PACKAGE)" in flatpak) f=linux/dist/MumbleNeo-$(LINUX_VERSION)-aarch64.flatpak ;; appimage) f=linux/dist/MumbleNeo-$(LINUX_VERSION)-aarch64.AppImage ;; \
		*) echo "LINUX_E2E_PACKAGE must be flatpak or appimage" >&2; exit 2 ;; esac; \
		[ -f "$$f" ] || { echo "linux-e2e-package: $$f is missing; run make linux-$(LINUX_E2E_PACKAGE) (or set LINUX_VERSION)" >&2; exit 2; }; \
		b=$$(basename "$$f"); echo "== installing $$f in the VM"; \
		linux/vm/ssh.sh 'mkdir -p ~/neo/$(LINUX_E2E_LANE)/packages' && \
		linux/vm/ssh.sh --raw "cat > ~/neo/$(LINUX_E2E_LANE)/packages/$$b" < "$$f" && \
		if [ "$(LINUX_E2E_PACKAGE)" = flatpak ]; then \
			linux/vm/ssh.sh "flatpak install --user --noninteractive --reinstall --bundle ~/neo/$(LINUX_E2E_LANE)/packages/$$b"; \
		else \
			linux/vm/ssh.sh "cd ~/neo/$(LINUX_E2E_LANE)/packages && chmod +x $$b && ln -sf $$b MumbleNeo.AppImage"; \
		fi
	LINUX_E2E_APP=$(LINUX_E2E_PACKAGE) LINUX_LANE=$(LINUX_E2E_LANE) E2E_HOST=$(LINUX_E2E_HOST) E2E_TARGET=../../linux/test/e2e-voice.mjs E2E_TIMEOUT=$${E2E_TIMEOUT:-45000} E2E_SETTLE=$${E2E_SETTLE:-20000} \
		$(if $(LINUX_E2E_PORT),E2E_PORT=$(LINUX_E2E_PORT)) ./web/integration/run.sh

# --- native Linux app: packages (linux/packaging/, docs/linux.md "Packaging") ----------
#
# Built in the VM in ~/neo/LINUX_LANE under the VM lock, then copied to
# linux/dist/ here: the Flatpak bundle (linux/packaging/flatpak.sh,
# flatpak-builder against GNOME 48) and the AppImage
# (linux/packaging/appimage/build.sh: a self-contained publish, then GTK 4 +
# libadwaita bundled by linuxdeploy in a podman Debian 13 container).
# linux-dist adds the x86_64 builds, under qemu-user in the VM (built, not run).
# LINUX_VERSION names the files: MumbleNeo-<version>-<arch>.{flatpak,AppImage}.
# Both are stamped with RELEASE_BUILD (the commit count, NeoBuild: what the
# updater compares with the manifest's build), as windows-dist. The AppImage
# carries no update information for other tools (docs/linux.md "Updates").
LINUX_VERSION ?= $(patsubst v%,%,$(VERSION))

.PHONY: linux-flatpak linux-appimage linux-dist linux-packages-locked
linux-flatpak: ## Native Linux app: the Flatpak bundle (aarch64), built in the VM, in linux/dist/
	dotnet/scripts/native.sh linux-arm64
	$(LINUX_LOCK) $(MAKE) --no-print-directory linux-packages-locked LINUX_PACKAGES="flatpak:aarch64"

linux-appimage: ## Native Linux app: the AppImage (aarch64), built in a container in the VM, in linux/dist/
	dotnet/scripts/native.sh linux-arm64
	$(LINUX_LOCK) $(MAKE) --no-print-directory linux-packages-locked LINUX_PACKAGES="appimage:aarch64"

linux-dist: ## Native Linux app: Flatpak bundles and AppImages for aarch64 and x86_64 (x86_64 under qemu-user), in linux/dist/ (build number: RELEASE_BUILD, the commit count)
	dotnet/scripts/native.sh linux-arm64 linux-x64
	$(LINUX_LOCK) $(MAKE) --no-print-directory linux-packages-locked \
		LINUX_PACKAGES="flatpak:aarch64 appimage:aarch64 flatpak:x86_64 appimage:x86_64"

linux-packages-locked: # (the packages in LINUX_PACKAGES, kind:arch, under the VM lock)
	linux/vm/sync.sh "$(CURDIR)" "$(LINUX_LANE)" $(LINUX_SYNC_FLAGS)
	@set -e; for p in $(LINUX_PACKAGES); do \
		kind=$${p%%:*}; arch=$${p#*:}; \
		case $$kind in \
		flatpak) script=linux/packaging/flatpak.sh ;; \
		appimage) script=linux/packaging/appimage/build.sh ;; \
		*) echo "unknown package $$p" >&2; exit 2 ;; \
		esac; \
		echo "== $$kind $$arch"; \
		linux/vm/ssh.sh "cd ~/neo/$(LINUX_LANE) && VERSION='$(LINUX_VERSION)' NEO_BUILD='$(RELEASE_BUILD)' $$script $$arch"; \
	done
	mkdir -p linux/dist
	linux/vm/ssh.sh 'cd ~/neo/$(LINUX_LANE)/linux/dist && tar -cf - MumbleNeo-$(LINUX_VERSION)-*' | tar -C linux/dist -xf -
	@ls -l linux/dist/MumbleNeo-$(LINUX_VERSION)-*

# --- Android app (android/, docs/android.md) ----------------------------------------
#
# Compose, Rust libneo and native media. Gradle (wrapper committed) with a JDK and the Android SDK in
# user space: `make android-sdk` installs them under ANDROID_TOOLS_DIR, or
# JAVA_HOME / ANDROID_HOME are used when already set.
ANDROID_TOOLS_DIR ?= $(HOME)/.local/share/mumble-neo-android
# The version a release build gets (empty: android/gradle.properties neoVersion).
ANDROID_VERSION ?=
# Extra Gradle flags (CI: --no-daemon).
ANDROID_GRADLE_FLAGS ?=
ANDROID_GRADLE = ANDROID_TOOLS_DIR=$(ANDROID_TOOLS_DIR) GRADLE_FLAGS="$(ANDROID_GRADLE_FLAGS)" android/scripts/gradle.sh \
	$(if $(ANDROID_VERSION),-PneoVersion=$(ANDROID_VERSION))
ANDROID_APK_VERSION = $(or $(ANDROID_VERSION),$(shell sed -n 's/^neoVersion=//p' android/gradle.properties))

.PHONY: android-sdk android android-test android-apk android-lint android-icons android-e2e android-ui android-upgrade
android-sdk: ## Android toolchain in user space: JDK 21 + SDK, NDK and Rust targets under ANDROID_TOOLS_DIR; idempotent
	ANDROID_TOOLS_DIR=$(ANDROID_TOOLS_DIR) android/scripts/sdk.sh

android: android-sdk ## Android app: debug APK + JVM unit tests (android/app/build/outputs/apk/debug/)
	$(ANDROID_GRADLE) assembleDebug testDebugUnitTest

android-test: ## Android JVM tests (session, media, UI, identity, trust, updater); needs `make android-sdk`
	$(ANDROID_GRADLE) testDebugUnitTest

android-e2e: ## Native Android and Chromium on two dedicated, booted emulators (ANDROID_SERIALS)
	@test -n "$(ANDROID_SERIALS)" || { echo "Set ANDROID_SERIALS to two dedicated emulator serials separated by a comma"; exit 2; }
	@scripts/rust-port/ensure-server.sh
	$(ANDROID_GRADLE) assembleDebug
	@ANDROID_SERIALS="$(ANDROID_SERIALS)" node android/test/install.mjs android/app/build/outputs/apk/debug/app-debug.apk
	ANDROID_SERIALS="$(ANDROID_SERIALS)" E2E_TARGET=../../android/test/e2e-voice.mjs E2E_HOST=127.0.0.1 \
		E2E_TIMEOUT=$${E2E_TIMEOUT:-45000} E2E_SETTLE=$${E2E_SETTLE:-20000} web/integration/run.sh

android-ui: ## Drive the debug phone UI on a dedicated portrait emulator (ANDROID_SERIAL)
	@echo "$(ANDROID_SERIAL)" | grep -Eq '^emulator-[0-9]+$$' || { echo "Set ANDROID_SERIAL to an emulator"; exit 2; }
	$(ANDROID_GRADLE) assembleDebug
	adb -s "$(ANDROID_SERIAL)" install --user 0 -r android/app/build/outputs/apk/debug/app-debug.apk
	ANDROID_SERIAL="$(ANDROID_SERIAL)" node android/test/ui.mjs

android-upgrade: ## In-place migration on a prepared emulator (docs/android.md)
	$(ANDROID_GRADLE) assembleDebug
	ANDROID_SERIAL="$(ANDROID_SERIAL)" node android/test/upgrade.mjs android/app/build/outputs/apk/debug/app-debug.apk "$(LEGACY_ADDRESS)" "$(LEGACY_ID)" "$(LEGACY_NAME)" $(LEGACY_FINGERPRINT)

android-lint: ## Android lint, debug and release
	$(ANDROID_GRADLE) lintDebug lintRelease

android-apk: android-sdk ## Release APK -> android/app/build/outputs/apk/release/mumble-neo-<version>.apk and android/dist/ (ANDROID_KEYSTORE…; else the debug key)
	$(ANDROID_GRADLE) assembleRelease
	ANDROID_TOOLS_DIR=$(ANDROID_TOOLS_DIR) android/scripts/check-apk.sh android/app/build/outputs/apk/release/app-release.apk
	cp android/app/build/outputs/apk/release/app-release.apk android/app/build/outputs/apk/release/mumble-neo-$(ANDROID_APK_VERSION).apk
	mkdir -p android/dist
	cp android/app/build/outputs/apk/release/mumble-neo-$(ANDROID_APK_VERSION).apk android/dist/
	cp android/dist/mumble-neo-$(ANDROID_APK_VERSION).apk android/dist/mumble-neo-$(ANDROID_APK_VERSION)-x86_64.apk
	@echo "==> android/dist/mumble-neo-$(ANDROID_APK_VERSION).apk$(if $(ANDROID_KEYSTORE),, (signed with the DEBUG key: ANDROID_KEYSTORE is not set))"

# A release on dist.thenets.org (docs/release.md): the native packages built
# with one version, then published by the maintainer's `dist` tool as
# dist.toml describes them. Publish from the commit the packages were built
# from: the build number is its commit count, and the commit is recorded
# with the release (the manifest and the download page link it).
RELEASE_VERSION ?= $(patsubst v%,%,$(shell git describe --tags --abbrev=0 2>/dev/null))
RELEASE_BUILD   ?= $(shell git rev-list --count HEAD)
RELEASE_COMMIT  ?= $(shell git rev-parse HEAD)
RELEASE_TARGETS ?= macos-dist android-apk windows-dist linux-dist
DIST            ?= dist
DIST_CHANNEL    ?= beta

.PHONY: release-build release-publish release-version
release-version:
	@echo "$(RELEASE_VERSION)" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$$' || { echo "RELEASE_VERSION must be like 1.2.3 (got '$(RELEASE_VERSION)')" >&2; exit 2; }

release-build: release-version ## The native packages for RELEASE_VERSION, into */dist (RELEASE_TARGETS: macos-dist android-apk windows-dist linux-dist, one after the other)
	@set -e; for t in $(RELEASE_TARGETS); do \
		echo "==> $$t $(RELEASE_VERSION)"; \
		NEO_VERSION="$(RELEASE_VERSION)" $(MAKE) --no-print-directory $$t VERSION="$(RELEASE_VERSION)" ANDROID_VERSION="$(RELEASE_VERSION)"; \
	done

release-publish: release-version ## Stage the */dist packages and sign the appcasts (DIST_STAGE_DIR; DIST_FLAGS=--dry-run)
	DIST="$(DIST)" DIST_STAGE_DIR="$(DIST_STAGE_DIR)" macos/scripts/stage-release.sh publish --app-config dist.toml --version "$(RELEASE_VERSION)" --build "$(RELEASE_BUILD)" --channel "$(DIST_CHANNEL)" --commit "$(RELEASE_COMMIT)" $(DIST_FLAGS)

android-icons: ## Regenerate the Android launcher icon from the app art (design/icons) (committed; needs web/node_modules for Playwright)
	node android/scripts/icons.mjs

# --- container image ------------------------------------------------------------

image: ## Build the container image for this machine, tagged IMAGE:dev
	$(DOCKER_BUILD) -t $(IMAGE):dev .

image-test: image ## Build and smoke-test the Rust image
	DOCKER="$(DOCKER)" python3 scripts/rust-port/image-smoke.py "$(IMAGE):dev" "$(VERSION)" "$(COMMIT)"

clean: ## Remove build output (keeps server/data)
	@. scripts/lib/safe-rm.sh && for d in server/bin web/dist desktop-tauri/out \
		android/app/build android/build android/dist dotnet/native windows/native windows/dist linux/native/out; do \
		echo "safe_rm_dir $$d"; safe_rm_dir "$(CURDIR)/$$d" "$(CURDIR)" || exit 1; \
	done
	find server/internal/app/webassets/dist -mindepth 1 ! -name .gitkeep -delete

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

e2e-devices: ## Real browsers: the microphone and the speakers switched mid-call, many times and back to back; the device chosen last is the one in use, nothing leaks, voice still flows
	E2E_TARGET=devices-e2e.mjs ./web/integration/run.sh

e2e-e2ee: ## End-to-end encryption: leavers, listeners, whispers and joiners get the right keys; the server relays ciphertext
	E2E_TARGET=e2ee-e2e.mjs ./web/integration/run.sh

e2e-reconnect: ## The server freezes and restarts mid-call; voice comes back without a reload
	E2E_TARGET=reconnect-e2e.mjs ./web/integration/run.sh

e2e-admin: ## Bootstrap admin: create a channel, ACL, kick, ban, unban through the dialogs
	E2E_TARGET=admin-e2e.mjs ./web/integration/run.sh

e2e-server-status: ## Server status window: an admin sees live numbers from the real server, a guest has no button
	E2E_TARGET=server-status-e2e.mjs ./web/integration/run.sh

e2e-admin-settings: ## Settings > Administration: admins only; channels, groups, admin rights, bans, server settings (E2E_SHOTS=dir for screenshots)
	E2E_TARGET=admin-settings-e2e.mjs ./web/integration/run.sh

.PHONY: e2e-avatar
e2e-avatar: ## Avatars: a big JPEG, a transparent PNG, the limit lowered live; the server takes what the client fits
	E2E_TARGET=avatar-e2e.mjs ./web/integration/run.sh

.PHONY: e2e-transfers
e2e-transfers: ## Real browsers: a big picture fitted under a 1 MB limit crosses with progress over QUIC and the relay; a refused microphone shows the bar, listening goes on, granting it hides the bar
	E2E_TARGET=transfers-e2e.mjs E2E_SERVER_ARGS='-max-attachment-bytes 1048576' ./web/integration/run.sh

.PHONY: e2e-screenshare
e2e-screenshare: ## Real browsers: share, watch, share audio, volumes, refusals, late joiner, server restart
	E2E_TARGET=screenshare-e2e.mjs ./web/integration/run.sh

.PHONY: e2e-camera
e2e-camera: ## Real browsers: camera on/off, the grid, sender quality, viewer caps, a share beside it, other channels and ?camera=0 clients, channel moves (E2E_SHOTS=dir)
	E2E_TARGET=camera-e2e.mjs ./web/integration/run.sh

.PHONY: netimpair
netimpair: ## Build server/bin/netimpair: the test proxy (latency, jitter, loss, a real bottleneck per direction; changeable at runtime on stdin) in front of a server
	cd server && CGO_ENABLED=0 $(GO) build -trimpath -o bin/netimpair ./cmd/netimpair

.PHONY: e2e-screenshare-net
e2e-screenshare-net: netimpair ## A 2560x1440 share through netimpair links: fixed tiers (NET_TIERS), then a viewer downlink and a sharer uplink that change mid-share (NET_MODES, default fast,quality,change,uplink; NET_REPORT_ONLY=1: numbers only)
	E2E_TARGET=screenshare-net-e2e.mjs E2E_TIMEOUT=$${E2E_TIMEOUT:-60000} ./web/integration/run.sh

e2e-relay: ## UDP blocked / black-holed / behind Caddy (docker): the WebSocket relay carries everything, QUIC wins when it can
	E2E_TARGET=relay-e2e.mjs ./web/integration/run.sh

e2e-update: web/node_modules ## The client updates itself when the server restarts with a new build: in a call, on the relay, on the join form; no reload loop
	E2E_TARGET=update-e2e.mjs ./web/integration/run.sh

e2e-harness: web/node_modules ## The browser harness itself: Harness.open() survives a page that reloads itself
	E2E_TARGET=harness-e2e.mjs ./web/integration/run.sh

e2e-cert: ## WebTransport trusts only the certificate hashes from /api/v1/info
	E2E_TARGET=cert-e2e.mjs ./web/integration/run.sh

e2e-speaker: ## Record a real audio output (PulseAudio in docker) and prove what the speakers played
	./web/integration/speaker-e2e.sh

e2e-speaker-one: ## One speaker scenario by name (SCENARIO=...)
	./web/integration/speaker-e2e.sh --scenarios "$(SCENARIO)"

e2e-mumble: ## The real Mumble desktop client (headless): stays connected, UDP both ways, tones both ways, UDP blocked and lost (MUMBLE_E2E_SERVER=murmur|neo, MUMBLE_E2E_SOAK=2m)
	./scripts/mumble-client-e2e/run.sh

test-join: ## The join form: usable, refusals shown under the right field, usable again
	E2E_TARGET=../join-test.mjs ./web/integration/run.sh

test-settings: ## Settings sections, persistence and the responsive tiers
	E2E_TARGET=../settings-test.mjs ./web/integration/run.sh

test-status: ## The connection line under your name tells the truth
	E2E_TARGET=../status-test.mjs ./web/integration/run.sh

test-unsupported: ## Browsers without WebTransport and WebSocket / an Opus encoder are told so
	E2E_TARGET=../unsupported-test.mjs ./web/integration/run.sh

E2E_ALL := ../e2e.mjs voice-e2e.mjs default-voice-e2e.mjs devices-e2e.mjs reconnect-e2e.mjs admin-e2e.mjs admin-settings-e2e.mjs server-status-e2e.mjs cert-e2e.mjs \
	../join-test.mjs ../settings-test.mjs ../status-test.mjs ../unsupported-test.mjs \
	avatar-e2e.mjs screenshare-e2e.mjs camera-e2e.mjs relay-e2e.mjs update-e2e.mjs e2ee-e2e.mjs harness-e2e.mjs

# Browser suites e2e-all runs at once (each has its own server, port and data
# dir; relay still runs with no other beside it). E2E_JOBS=1: one by one.
E2E_JOBS ?= 6

.PHONY: e2e-list
e2e-list:
	@echo $(E2E_ALL)

e2e-all: ## Every browser suite except the speaker recording, each against a fresh server, E2E_JOBS (6) at a time (above 1 it also runs e2e-transfers)
ifeq ($(E2E_JOBS),1)
	@failed=""; for t in $(E2E_ALL); do \
		echo "=== $$t"; E2E_TARGET=$$t ./web/integration/run.sh || failed="$$failed $$t"; \
	done; \
	if [ -n "$$failed" ]; then echo "e2e-all: FAILED:$$failed"; exit 1; fi; echo "e2e-all: all suites passed"
else
	@JOBS=$(E2E_JOBS) GATE_BUILD=0 ./scripts/gate.sh e2e
endif

# The whole gate in one command, suites side by side (scripts/gate.sh):
# build once, then go vet + Go unit tests, vitest, every lab page and every
# browser suite, JOBS (6) at a time. Prefixed live output, a log per suite in
# .gate/logs/latest/, a summary table. SUITES narrows it: groups unit, labs,
# e2e, or names from `scripts/gate.sh --list`. JOBS=1 runs them one by one.
.PHONY: gate
gate: ## The full test gate in parallel: build once, Go + vitest + labs + browser suites, JOBS (6) at a time (SUITES="e2e go ...")
	@$(if $(JOBS),JOBS=$(JOBS)) ./scripts/gate.sh $(SUITES)

# The lab pages (web/audio-lab.html, web/dialogs-lab.html, web/vista-lab.html) run without a
# server; these drive them headless in Chromium (Playwright).
audio-lab: web/node_modules ## Audio lab check: capture -> Opus -> simulated network -> playout, in Chromium
	cd web && node src/audio/lab/lab-check.mjs

.PHONY: video-lab
video-lab: web/node_modules ## Video lab check: canvas capture -> VP9 -> impaired network -> validator -> decoder -> canvas, in Chromium
	cd web && node src/video/lab/lab-check.mjs

.PHONY: wasm-rnnoise wasm-deepfilter wasm-opus
wasm-rnnoise: ## Rebuild web/vendor/rnnoise (RNNoise 0.2 to WebAssembly; needs docker)
	scripts/build-rnnoise-wasm.sh

wasm-deepfilter: ## Rebuild web/vendor/deepfilter (DeepFilterNet 3 to WebAssembly; needs docker)
	scripts/build-deepfilter-wasm.sh

wasm-opus: ## Rebuild server/internal/opusnorm/libopus/opus.wasm (libopus 1.5.2 to WebAssembly; needs docker)
	scripts/build-opus-wasm.sh

dialogs-lab: web/node_modules ## Dialogs lab check: every dialog at desktop and phone widths, focus, Escape, overflow
	@cd web && { ./node_modules/.bin/vite --host 127.0.0.1 --port $(DIALOGS_LAB_PORT) --strictPort >/dev/null 2>&1 & vite=$$!; \
		trap 'kill $$vite 2>/dev/null' EXIT; \
		for i in $$(seq 100); do curl -sf -o /dev/null http://127.0.0.1:$(DIALOGS_LAB_PORT)/dialogs-lab.html && break; sleep 0.2; done; \
		LAB_URL=http://127.0.0.1:$(DIALOGS_LAB_PORT)/dialogs-lab.html SHOTS="$${SHOTS:-$$(mktemp -d)}" \
			node src/components/dialogs/lab/check.mjs; }

vista-lab: web/node_modules ## Vista lab check: every design-system primitive, light and dark; menu/dropdown keyboard, glass leak, sizes; screenshots
	@cd web && { ./node_modules/.bin/vite --host 0.0.0.0 --port $(VISTA_LAB_PORT) --strictPort >/dev/null 2>&1 & vite=$$!; \
		trap 'kill $$vite 2>/dev/null' EXIT; \
		for i in $$(seq 100); do curl -sf -o /dev/null http://127.0.0.1:$(VISTA_LAB_PORT)/vista-lab.html && break; sleep 0.2; done; \
		LAB_URL=http://127.0.0.1:$(VISTA_LAB_PORT)/vista-lab.html SHOTS="$${SHOTS:-$$(mktemp -d)}" \
			node src/vista/lab/check.mjs; }

# Re-encodes the real frames in Chromium and rebuilds the malformed ones;
# the vectors are committed, so only run this on purpose.
vp9-vectors: web/node_modules ## Regenerate the VP9 golden vectors (server/internal/vp9/testdata) with Chromium WebCodecs
	cd web && node src/video/lab/gen-vectors.mjs

.PHONY: screenshare-ui
screenshare-ui: web/node_modules ## Screen sharing UI check against the fake engine: badges, viewer, volumes, your share, tiers
	@cd web && { ./node_modules/.bin/vite --host 0.0.0.0 --port $(SCREENSHARE_UI_PORT) --strictPort >/dev/null 2>&1 & vite=$$!; \
		trap 'kill $$vite 2>/dev/null' EXIT; \
		for i in $$(seq 100); do curl -sf -o /dev/null http://127.0.0.1:$(SCREENSHARE_UI_PORT)/ && break; sleep 0.2; done; \
		LAB_URL=http://127.0.0.1:$(SCREENSHARE_UI_PORT)/ SHOTS="$${SHOTS:-$$(mktemp -d)}" node screenshare-ui-test.mjs; }

.PHONY: camera-ui
camera-ui: web/node_modules ## Camera UI check against the fake engine: the button and menu, the grid, badges, Settings > Video, tiers
	@cd web && { ./node_modules/.bin/vite --host 0.0.0.0 --port $(CAMERA_UI_PORT) --strictPort >/dev/null 2>&1 & vite=$$!; \
		trap 'kill $$vite 2>/dev/null' EXIT; \
		for i in $$(seq 100); do curl -sf -o /dev/null http://127.0.0.1:$(CAMERA_UI_PORT)/ && break; sleep 0.2; done; \
		LAB_URL=http://127.0.0.1:$(CAMERA_UI_PORT)/ SHOTS="$${SHOTS:-$$(mktemp -d)}" node camera-ui-test.mjs; }

.PHONY: avatar-ui
avatar-ui: web/node_modules ## Avatar upload check against the fake engine: any image in, crop, fit under the live limit, refusals
	@cd web && { ./node_modules/.bin/vite --host 0.0.0.0 --port $(AVATAR_UI_PORT) --strictPort >/dev/null 2>&1 & vite=$$!; \
		trap 'kill $$vite 2>/dev/null' EXIT; \
		for i in $$(seq 100); do curl -sf -o /dev/null http://127.0.0.1:$(AVATAR_UI_PORT)/ && break; sleep 0.2; done; \
		LAB_URL=http://127.0.0.1:$(AVATAR_UI_PORT)/ SHOTS="$${SHOTS:-$$(mktemp -d)}" node avatar-ui-test.mjs; }

.PHONY: classic-ui
classic-ui: web/node_modules ## Classic Mumble client UI check against the fake engine: Classic badge, not-E2EE warning, encryption details, tiers
	@cd web && { ./node_modules/.bin/vite --host 0.0.0.0 --port $(CLASSIC_UI_PORT) --strictPort >/dev/null 2>&1 & vite=$$!; \
		trap 'kill $$vite 2>/dev/null' EXIT; \
		for i in $$(seq 100); do curl -sf -o /dev/null http://127.0.0.1:$(CLASSIC_UI_PORT)/ && break; sleep 0.2; done; \
		LAB_URL=http://127.0.0.1:$(CLASSIC_UI_PORT)/ SHOTS="$${SHOTS:-$$(mktemp -d)}" node classic-ui-test.mjs; }

.PHONY: photo-viewer
photo-viewer: web/node_modules ## Photo viewer check against the fake engine: open from the chat, fit, zoom, pan, rotate, prev/next, slide show, Info, save, phone
	@cd web && { ./node_modules/.bin/vite --host 0.0.0.0 --port $(PHOTO_VIEWER_PORT) --strictPort >/dev/null 2>&1 & vite=$$!; \
		trap 'kill $$vite 2>/dev/null' EXIT; \
		for i in $$(seq 100); do curl -sf -o /dev/null http://127.0.0.1:$(PHOTO_VIEWER_PORT)/ && break; sleep 0.2; done; \
		LAB_URL=http://127.0.0.1:$(PHOTO_VIEWER_PORT)/ SHOTS="$${SHOTS:-$$(mktemp -d)}" node photo-viewer-test.mjs; }

.PHONY: theme-ui
theme-ui: web/node_modules ## Theme check against the fake engine: system default follows the device live, Settings > Appearance > Theme, dialogs and the photo viewer live, no flash on reload, phone
	@cd web && { ./node_modules/.bin/vite --host 0.0.0.0 --port $(THEME_UI_PORT) --strictPort >/dev/null 2>&1 & vite=$$!; \
		trap 'kill $$vite 2>/dev/null' EXIT; \
		for i in $$(seq 100); do curl -sf -o /dev/null http://127.0.0.1:$(THEME_UI_PORT)/ && break; sleep 0.2; done; \
		LAB_URL=http://127.0.0.1:$(THEME_UI_PORT)/ SHOTS="$${SHOTS:-$$(mktemp -d)}" node theme-test.mjs; }

.PHONY: transfers-ui
transfers-ui: web/node_modules ## Chat picture transfers and the mic bar against the fake engine: any image fitted to the live limits, send/receive progress, cancel, retry, mic refused/allowed; both themes, phone
	@cd web && { ./node_modules/.bin/vite --host 0.0.0.0 --port $(TRANSFERS_UI_PORT) --strictPort >/dev/null 2>&1 & vite=$$!; \
		trap 'kill $$vite 2>/dev/null' EXIT; \
		for i in $$(seq 100); do curl -sf -o /dev/null http://127.0.0.1:$(TRANSFERS_UI_PORT)/ && break; sleep 0.2; done; \
		LAB_URL=http://127.0.0.1:$(TRANSFERS_UI_PORT)/ SHOTS="$${SHOTS:-$$(mktemp -d)}" node transfers-test.mjs; }

.PHONY: status-ui
status-ui: web/node_modules ## Server status window (admin task manager) against the fake engine: button right of Settings, live tabs, sorting, problems, polling stops, denied, phone, both themes
	@cd web && { ./node_modules/.bin/vite --host 0.0.0.0 --port $(STATUS_UI_PORT) --strictPort >/dev/null 2>&1 & vite=$$!; \
		trap 'kill $$vite 2>/dev/null' EXIT; \
		for i in $$(seq 100); do curl -sf -o /dev/null http://127.0.0.1:$(STATUS_UI_PORT)/ && break; sleep 0.2; done; \
		LAB_URL=http://127.0.0.1:$(STATUS_UI_PORT)/ SHOTS="$${SHOTS:-$$(mktemp -d)}" node status-ui-test.mjs; }
