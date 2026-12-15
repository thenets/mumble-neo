// This file is added to server/cmd/libneo through the Go overlay in run.sh.
// That gives the harness the same server fixture and C programs as the Go ABI.
package main

import (
	"context"
	"encoding/hex"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/identity"
	"github.com/thenets/mumble-neo/server/internal/libneo/lnpb"
	"github.com/thenets/mumble-neo/server/internal/neotest"
	"github.com/thenets/mumble-neo/server/internal/netimpair"
	"github.com/thenets/mumble-neo/server/internal/pb"
)

func TestLibneoInterop(t *testing.T) {
	implementations := []struct{ name, archive string }{
		{"Go", os.Getenv("NEO_INTEROP_GO")},
		{"Rust", os.Getenv("NEO_INTEROP_RUST")},
	}
	for _, backend := range implementations {
		t.Run(backend.name, func(t *testing.T) {
			if !filepath.IsAbs(backend.archive) {
				t.Fatal("set the absolute archive paths via core/interop/run.sh")
			}
			t.Run("ABI", func(t *testing.T) {
				bin := linkInteropFixture(t, backend.archive, "abi_check")
				runInteropFixture(t, bin, "abi_check: ok")
			})
			t.Run("Relay", func(t *testing.T) {
				if runtime.GOOS != "darwin" {
					t.Skip("the shared Go C connection smoke fixture signs with Security.framework")
				}
				bin := linkInteropFixture(t, backend.archive, "smoke")
				srv := neotest.Start(t, neotest.Options{LogLevel: slog.LevelError})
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
				x963 := append(dh.PublicKey().Bytes(), dh.Bytes()...)
				cfg := marshal(t, &lnpb.ClientConfig{ClientVersion: "interop", Os: "macOS", IdentitySpki: spki})
				opts := marshal(t, &lnpb.ConnectOptions{
					Address: srv.Addr, Username: "interop", E2Ee: true, AutoReconnect: true,
					Transport: lnpb.Transport_TRANSPORT_RELAY, PinnedCertSha256: [][]byte{srv.RelayCertHashes[0][:]},
				})
				ping := marshal(t, &pb.ClientMessage{Msg: &pb.ClientMessage_Ping{Ping: &pb.Ping{ClientTimeUs: 1}}})
				runInteropFixture(t, bin, "smoke: ok", hex.EncodeToString(cfg), hex.EncodeToString(opts),
					hex.EncodeToString(ping), hex.EncodeToString(x963))
			})
		})
	}
}

func TestLibneoMixedPeers(t *testing.T) {
	if runtime.GOOS != "darwin" && runtime.GOOS != "linux" {
		t.Skip("the mixed C peer supports Security.framework on macOS or OpenSSL on Linux")
	}
	goArchive, rustArchive := os.Getenv("NEO_INTEROP_GO"), os.Getenv("NEO_INTEROP_RUST")
	if !filepath.IsAbs(goArchive) || !filepath.IsAbs(rustArchive) {
		t.Fatal("set the absolute archive paths via core/interop/run.sh")
	}
	goPeer := linkInteropFixture(t, goArchive, "peer")
	rustPeer := linkInteropFixture(t, rustArchive, "peer")
	for _, path := range []struct {
		name  string
		value lnpb.Transport
		wire  string
	}{
		{"QUIC", lnpb.Transport_TRANSPORT_QUIC, "1"},
		{"Relay", lnpb.Transport_TRANSPORT_RELAY, "2"},
		{"BlockedUDP", lnpb.Transport_TRANSPORT_AUTO, "2"},
	} {
		t.Run(path.name, func(t *testing.T) {
			srv := neotest.Start(t, neotest.Options{LogLevel: slog.LevelError})
			address := srv.Addr
			if path.value == lnpb.Transport_TRANSPORT_AUTO {
				address = srv.Impair(t, netimpair.Config{Loss: 1}).Addr
			}
			doneDir := t.TempDir()
			aDone, bDone := filepath.Join(doneDir, "a"), filepath.Join(doneDir, "b")
			metadata := hex.EncodeToString(marshal(t, &lnpb.BlobPut{Purpose: pb.BlobPurpose_BLOB_PURPOSE_ATTACHMENT, Mime: "image/png"}))
			camera := hex.EncodeToString(marshal(t, &lnpb.CameraStartOptions{CaptureWidth: 320, CaptureHeight: 180, CaptureFps: 30, TemporalLayers: 1}))
			a := append(peerArgs(t, srv, address, "alice", path.value), metadata, "A", "B", path.wire, aDone, bDone, camera)
			b := append(peerArgs(t, srv, address, "bob", path.value), metadata, "B", "A", path.wire, bDone, aDone, camera)
			ctx, cancel := context.WithTimeout(t.Context(), 90*time.Second)
			defer cancel()
			type peerResult struct {
				name string
				out  []byte
				err  error
			}
			results := make(chan peerResult, 2)
			run := func(name, bin string, args []string) {
				out, err := exec.CommandContext(ctx, bin, args...).CombinedOutput()
				results <- peerResult{name, out, err}
			}
			go run("Go", goPeer, a)
			go run("Rust", rustPeer, b)
			// Restart with both peers actively sending and watching. Each host
			// reissues its watch after sync, while the core restores the sender.
			for {
				if _, err := os.Stat(aDone + ".camera"); err == nil {
					if _, err := os.Stat(bDone + ".camera"); err == nil {
						break
					}
				}
				select {
				case peer := <-results:
					cancel()
					<-results
					t.Fatalf("%s exited before restart: %v\n%s", peer.name, peer.err, peer.out)
				case <-ctx.Done():
					t.Fatal(ctx.Err())
				case <-time.After(25 * time.Millisecond):
				}
			}
			srv.Restart(t)
			for range 2 {
				peer := <-results
				t.Logf("%s peer: %s", peer.name, peer.out)
				if peer.err != nil || !strings.Contains(string(peer.out), "peer: ok") {
					t.Errorf("%s peer: %v", peer.name, peer.err)
					cancel()
				}
			}
		})
	}
}

func peerArgs(t *testing.T, srv *neotest.Server, address, name string, transport lnpb.Transport) []string {
	t.Helper()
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
	x963 := append(dh.PublicKey().Bytes(), dh.Bytes()...)
	cfg := marshal(t, &lnpb.ClientConfig{ClientVersion: "interop", Os: runtime.GOOS, IdentitySpki: spki, Camera: true})
	opts := marshal(t, &lnpb.ConnectOptions{
		Address: address, Username: name, E2Ee: true, AutoReconnect: true, Transport: transport,
		PinnedCertSha256: [][]byte{srv.RelayCertHashes[0][:]},
	})
	return []string{hex.EncodeToString(cfg), hex.EncodeToString(opts), hex.EncodeToString(x963)}
}

func linkInteropFixture(t *testing.T, archive, name string) string {
	t.Helper()
	cc := os.Getenv("CC")
	if cc == "" {
		cc = "cc"
	}
	bin := filepath.Join(t.TempDir(), name)
	source := filepath.Join("testdata", name+".c")
	if name == "peer" {
		source = filepath.Join("..", "..", "..", "core", "interop", "peer.c")
	}
	args := []string{"-std=c11", "-Wall", "-Werror", "-I", ".", "-I", "testdata", source, archive, "-o", bin}
	if runtime.GOOS == "darwin" {
		args = append(args, "-framework", "CoreFoundation", "-framework", "Security", "-framework", "SystemConfiguration", "-lresolv")
	} else {
		args = append(args, "-lpthread", "-lresolv", "-ldl", "-lm")
		if runtime.GOOS == "linux" {
			args = append(args, "-lrt", "-lutil")
			if name == "peer" {
				args = append(args, "-lcrypto")
			}
		}
	}
	if out, err := exec.Command(cc, args...).CombinedOutput(); err != nil {
		t.Fatalf("link %s: %v\n%s", filepath.Base(archive), err, out)
	}
	return bin
}

func runInteropFixture(t *testing.T, bin, marker string, args ...string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, bin, args...).CombinedOutput()
	t.Logf("%s", out)
	if err != nil || !strings.Contains(string(out), marker) {
		t.Fatalf("%s: %v", filepath.Base(bin), err)
	}
}
