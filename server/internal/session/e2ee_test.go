package session_test

import (
	"bytes"
	"testing"

	"github.com/thenets/mumble-neo/server/internal/e2ee"
	"github.com/thenets/mumble-neo/server/internal/identity"
	"github.com/thenets/mumble-neo/server/internal/neoclient"
	"github.com/thenets/mumble-neo/server/internal/pb"
)

// The handshake requires a valid end-to-end encryption agreement key
// (docs/e2ee.md section 2.1): there is no unencrypted client.
func TestAuthenticateRequiresE2eeKey(t *testing.T) {
	t.Parallel()
	s := startServer(t, nil)
	other, err := identity.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	for name, f := range map[string]func(sid []byte, made *pb.E2EeKey) *pb.E2EeKey{
		"missing": func([]byte, *pb.E2EeKey) *pb.E2EeKey { return nil },
		"flipped signature": func(_ []byte, k *pb.E2EeKey) *pb.E2EeKey {
			k.Signature[5] ^= 1
			return k
		},
		"signed for another server": func(_ []byte, k *pb.E2EeKey) *pb.E2EeKey {
			return k // replaced below by the key option's identity
		},
		"another identity's signature": func(sid []byte, k *pb.E2EeKey) *pb.E2EeKey {
			otherSPKI, _ := identity.MarshalPublicKey(&other.PublicKey)
			k.Signature, _ = identity.SignP1363(other, e2ee.KeyTranscript(sid, otherSPKI, k.DhPublic))
			return k
		},
		"not a point": func(_ []byte, k *pb.E2EeKey) *pb.E2EeKey {
			k.DhPublic = bytes.Repeat([]byte{4}, e2ee.DHPublicSize)
			return k
		},
	} {
		t.Run(name, func(t *testing.T) {
			o := s.opts("eve", 1)
			o.E2eeKey = f
			if name == "signed for another server" {
				key, err := identity.GenerateKey()
				if err != nil {
					t.Fatal(err)
				}
				o.Key = key
				o.E2eeKey = func(_ []byte, k *pb.E2EeKey) *pb.E2EeKey {
					spki, _ := identity.MarshalPublicKey(&key.PublicKey)
					k.Signature, _ = identity.SignP1363(key, e2ee.KeyTranscript(bytes.Repeat([]byte{9}, 16), spki, k.DhPublic))
					return k
				}
			}
			rj := neoclient.JoinRejected(t, s.url, o)
			if rj.Reason != pb.RejectReason_REJECT_REASON_BAD_SIGNATURE {
				t.Fatalf("reject %+v", rj)
			}
		})
	}
	// The default (a fresh, correctly signed key) joins.
	c := neoclient.Join(t, s.url, s.opts("ok", 2))
	if c.AgreementKey() == nil {
		t.Fatal("no agreement key")
	}
}

// E2eeSenderKeys is limited by messages and by entries (docs/e2ee.md
// section 7); refused requests get CODE_RATE_LIMITED.
func TestSenderKeysRateLimit(t *testing.T) {
	t.Parallel()
	s := startServer(t, nil)
	alice := neoclient.Join(t, s.url, s.opts("alice", 1))
	bob := neoclient.Join(t, s.url, s.opts("bob", 2))
	entries := make([]*pb.E2EeSenderKeys_Entry, 1, 1024)
	entries[0] = &pb.E2EeSenderKeys_Entry{Session: bob.Session(), Wrapped: make([]byte, e2ee.WrappedSize)}
	for i := uint32(0); len(entries) < 1024; i++ {
		entries = append(entries, &pb.E2EeSenderKeys_Entry{Session: 10_000 + i, Wrapped: make([]byte, e2ee.WrappedSize)})
	}
	limited := 0
	// 8192 entries of burst: the ninth 1024-entry message must be refused
	// (the refill over the test's runtime is far below 1024).
	for i := 0; i < 12; i++ {
		_, err := alice.Request(ctxT(t), &pb.E2EeSenderKeys{Stream: 0, KeyId: uint32(i + 1), Entries: entries})
		if neoclient.CodeOf(err) == pb.Code_CODE_RATE_LIMITED {
			limited++
		} else if err != nil {
			t.Fatal(err)
		}
	}
	if limited == 0 {
		t.Fatal("no request was rate limited")
	}
}
