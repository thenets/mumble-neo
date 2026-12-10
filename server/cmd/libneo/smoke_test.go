//go:build cgo

package main

import (
	"context"
	"encoding/hex"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/thenets/mumble-neo/server/internal/identity"
	"github.com/thenets/mumble-neo/server/internal/libneo/lnpb"
	"github.com/thenets/mumble-neo/server/internal/neotest"
	"github.com/thenets/mumble-neo/server/internal/pb"
)

// TestCSmoke builds this package as a c-archive, links testdata/smoke.c
// against it and libneo.h, and runs it against an in-process server: the
// ABI end to end from C, as the Swift app uses it (connect, events, send,
// free waiting for a callback in flight). macOS only (the C side signs with
// Security.framework); skipped with -short. Run it alone with
//
//	cd server && go test -run TestCSmoke -count=1 -v ./cmd/libneo
func TestCSmoke(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("the smoke program signs with Security.framework (macOS)")
	}
	if testing.Short() {
		t.Skip("builds a c-archive (-short)")
	}
	cc, err := exec.LookPath("cc")
	if err != nil {
		t.Skip("no C compiler")
	}
	dir := t.TempDir()
	archive := filepath.Join(dir, "libneo.a")
	gobin := filepath.Join(runtime.GOROOT(), "bin", "go")
	build := exec.Command(gobin, "build", "-buildmode=c-archive", "-o", archive, ".")
	build.Env = append(os.Environ(), "CGO_ENABLED=1")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("go build -buildmode=c-archive: %v\n%s", err, out)
	}
	bin := filepath.Join(dir, "smoke")
	link := exec.Command(cc, "-Wall", "-Werror", "-I", ".", "testdata/smoke.c", archive,
		"-framework", "CoreFoundation", "-framework", "Security", "-lresolv", "-o", bin)
	if out, err := link.CombinedOutput(); err != nil {
		t.Fatalf("cc: %v\n%s", err, out)
	}

	srv := neotest.Start(t)
	key, err := identity.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	spki, err := identity.MarshalPublicKey(&key.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	dh, err := key.ECDH()
	if err != nil {
		t.Fatal(err)
	}
	x963 := append(dh.PublicKey().Bytes(), dh.Bytes()...) // 04||X||Y||D
	cfg := marshal(t, &lnpb.ClientConfig{ClientVersion: "smoke", Os: "macOS", IdentitySpki: spki})
	opts := marshal(t, &lnpb.ConnectOptions{
		Address: srv.Addr, Username: "smoke", E2Ee: true, AutoReconnect: true,
		PinnedCertSha256: [][]byte{srv.RelayCertHashes[0][:]},
	})
	ping := marshal(t, &pb.ClientMessage{Msg: &pb.ClientMessage_Ping{Ping: &pb.Ping{ClientTimeUs: 1}}})

	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	run := exec.CommandContext(ctx, bin, hex.EncodeToString(cfg), hex.EncodeToString(opts), hex.EncodeToString(ping), hex.EncodeToString(x963))
	out, err := run.CombinedOutput()
	t.Logf("%s", out)
	if err != nil || !strings.Contains(string(out), "smoke: ok") {
		t.Fatalf("smoke: %v", err)
	}
}

// TestCABICheck builds this package as a c-archive and compiles, links and
// runs testdata/abi_check.c against it and libneo.h: every prototype in the
// header must resolve to an export, the disconnected return codes and the
// struct layouts must hold. Runs wherever cgo and cc are (macos/scripts/
// libneo.sh runs the same program on macOS); skipped with -short.
//
//	cd server && go test -run TestCABICheck -count=1 -v ./cmd/libneo
func TestCABICheck(t *testing.T) {
	if testing.Short() {
		t.Skip("builds a c-archive (-short)")
	}
	if runtime.GOOS == "windows" {
		t.Skip("abi_check.c uses pthreads")
	}
	cc, err := exec.LookPath("cc")
	if err != nil {
		t.Skip("no C compiler")
	}
	dir := t.TempDir()
	archive := filepath.Join(dir, "libneo.a")
	gobin := filepath.Join(runtime.GOROOT(), "bin", "go")
	build := exec.Command(gobin, "build", "-buildmode=c-archive", "-o", archive, ".")
	build.Env = append(os.Environ(), "CGO_ENABLED=1")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("go build -buildmode=c-archive: %v\n%s", err, out)
	}
	bin := filepath.Join(dir, "abi_check")
	args := []string{"-std=c11", "-Wall", "-Werror", "-I", ".", "testdata/abi_check.c", archive, "-o", bin}
	if runtime.GOOS == "darwin" {
		args = append(args, "-framework", "CoreFoundation", "-framework", "Security", "-lresolv")
	} else {
		args = append(args, "-lpthread", "-lresolv", "-ldl", "-lm")
	}
	if out, err := exec.Command(cc, args...).CombinedOutput(); err != nil {
		t.Fatalf("cc: %v\n%s", err, out)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, bin).CombinedOutput()
	t.Logf("%s", out)
	if err != nil || !strings.Contains(string(out), "abi_check: ok") {
		t.Fatalf("abi_check: %v", err)
	}
}

func marshal(t *testing.T, m proto.Message) []byte {
	b, err := proto.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	return b
}
