package client

import (
	"bytes"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"os"
	"testing"

	"github.com/thenets/mumble-neo/server/internal/e2ee"
	"github.com/thenets/mumble-neo/server/internal/identity"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"google.golang.org/protobuf/proto"
)

// The state machine against ../testdata/vectors.json, the bytes that
// web/src/e2ee/crypto.test.ts checks WebCrypto against: a Client given the
// vectors' agreement keys, sender key and nonce produces the vectors'
// wrapped key and frame body, and a Client given the vectors' key message
// opens the vectors' frames. So what the TypeScript client sends, this one
// reads, and the other way round.

type vecParty struct {
	Session  uint32            `json:"session"`
	DHPublic string            `json:"dhPublic"`
	DHJWK    map[string]string `json:"dhJwk"`
}

type vecFrame struct {
	Type       uint8     `json:"type"`
	Terminator bool      `json:"terminator"`
	Seq        uint16    `json:"seq"`
	KeyID      uint32    `json:"keyId"`
	Counter    uint32    `json:"counter"`
	Opus       string    `json:"opus"`
	Pos        []float32 `json:"pos"`
	Body       string    `json:"body"`
	SealedPos  string    `json:"sealedPos"`
}

type vecFile struct {
	ServerID     string     `json:"serverId"`
	IdentitySPKI string     `json:"identitySpki"`
	Fingerprint  string     `json:"fingerprint"`
	Signature    string     `json:"signature"`
	Sender       vecParty   `json:"sender"`
	Recipient    vecParty   `json:"recipient"`
	Stream       uint8      `json:"stream"`
	KeyID        uint32     `json:"keyId"`
	SenderKey    string     `json:"senderKey"`
	WrapNonce    string     `json:"wrapNonce"`
	Wrapped      string     `json:"wrapped"`
	Frames       []vecFrame `json:"frames"`
}

func loadVectors(t *testing.T) vecFile {
	t.Helper()
	raw, err := os.ReadFile("../testdata/vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var v vecFile
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func hx(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func dhOf(t *testing.T, p vecParty) *ecdh.PrivateKey {
	t.Helper()
	d, err := base64.RawURLEncoding.DecodeString(p.DHJWK["d"])
	if err != nil {
		t.Fatal(err)
	}
	k, err := ecdh.P256().NewPrivateKey(d)
	if err != nil {
		t.Fatal(err)
	}
	return k
}

// withDH makes the next Announce use dh.
func withDH(t *testing.T, dh *ecdh.PrivateKey) {
	t.Helper()
	old := newDH
	newDH = func() (*ecdh.PrivateKey, error) { return dh, nil }
	t.Cleanup(func() { newDH = old })
}

// vectorIdentity is the identity the vectors' announcement was signed by
// (vectors_test.go's fixedIdentity).
func vectorIdentity(t *testing.T) (*ecdsa.PrivateKey, []byte) {
	t.Helper()
	k, err := ecdsa.ParseRawPrivateKey(elliptic.P256(), bytes.Repeat([]byte{0x11}, 32))
	if err != nil {
		t.Fatal(err)
	}
	spki, err := identity.MarshalPublicKey(&k.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	return k, spki
}

func snapshot(c *Client, self uint32, users ...*pb.UserState) {
	c.Apply(&pb.ServerMessage{Msg: &pb.ServerMessage_ChannelState{ChannelState: &pb.ChannelState{ChannelId: 0}}})
	for _, u := range users {
		c.Apply(&pb.ServerMessage{Msg: &pb.ServerMessage_UserState{UserState: u}})
	}
	c.Apply(&pb.ServerMessage{Msg: &pb.ServerMessage_ServerSync{ServerSync: &pb.ServerSync{Session: self}}})
}

func TestVectorsRecipient(t *testing.T) {
	v := loadVectors(t)
	idKey, spki := vectorIdentity(t)
	if hex.EncodeToString(spki) != v.IdentitySPKI {
		t.Fatal("the vectors' identity changed")
	}
	withDH(t, dhOf(t, v.Recipient))
	c := New(Options{})
	if _, err := c.Announce(idKey, spki, hx(t, v.ServerID)); err != nil {
		t.Fatal(err)
	}
	snapshot(c, v.Recipient.Session,
		&pb.UserState{Session: v.Recipient.Session, ChannelId: proto.Uint32(0), Fingerprint: proto.String(v.Fingerprint)},
		&pb.UserState{Session: v.Sender.Session, ChannelId: proto.Uint32(0), Fingerprint: proto.String(v.Fingerprint),
			E2EeKey: &pb.E2EeKey{DhPublic: hx(t, v.Sender.DHPublic), Signature: hx(t, v.Signature), IdentitySpki: spki}})
	// The vectors' key message, as the server relays it.
	c.Apply(&pb.ServerMessage{Msg: &pb.ServerMessage_SenderKey{SenderKey: &pb.E2EeSenderKey{
		Sender: v.Sender.Session, Stream: uint32(v.Stream), KeyId: v.KeyID, Wrapped: hx(t, v.Wrapped),
	}}})
	if st := c.Stats(); st.KeysReceived != 1 || st.PeersVerified != 1 {
		t.Fatalf("the vectors' key was not accepted: %+v", st)
	}
	// Counter 9 after 0xfffffffe would be outside the replay window, so
	// the frames go in counter order.
	for _, i := range []int{0, 2, 1, 3} {
		f := v.Frames[i]
		r := Received{Type: f.Type, Context: 2 /* whisper: stream 5 */, Sender: v.Sender.Session, Seq: f.Seq, Terminator: f.Terminator, Body: hx(t, f.Body)}
		if f.SealedPos != "" {
			r.Pos = hx(t, f.SealedPos)
		}
		o, st := c.Open(r)
		if f.Type == 2 {
			// A share audio frame under a voice target's key: wrong context.
			if st != StatusDropped || c.Stats().WrongContext != 1 {
				t.Fatalf("frame %d: a type 2 frame opened under a stream %d key", i, v.Stream)
			}
			continue
		}
		if st != StatusOpened || !bytes.Equal(o.Opus, hx(t, f.Opus)) {
			t.Fatalf("frame %d did not open (%d)", i, st)
		}
		if f.Pos != nil && (o.Pos == nil || *o.Pos != [3]float32{f.Pos[0], f.Pos[1], f.Pos[2]}) {
			t.Fatalf("frame %d position %v", i, o.Pos)
		}
	}
}

func TestVectorsSender(t *testing.T) {
	v := loadVectors(t)
	idKey, spki := vectorIdentity(t)
	withDH(t, dhOf(t, v.Sender))
	var out []*pb.ClientMessage
	c := New(Options{
		// The sender key, then the wrap nonce.
		Rand: bytes.NewReader(append(hx(t, v.SenderKey), hx(t, v.WrapNonce)...)),
		Send: func(m *pb.ClientMessage) error { out = append(out, m); return nil },
	})
	ek, err := c.Announce(idKey, spki, hx(t, v.ServerID))
	if err != nil {
		t.Fatal(err)
	}
	if hex.EncodeToString(ek.DhPublic) != v.Sender.DHPublic {
		t.Fatal("announced another key")
	}
	if err := e2ee.VerifyAgreementKey(spki, hx(t, v.ServerID), ek.DhPublic, ek.Signature); err != nil {
		t.Fatal("the announcement does not verify")
	}
	// The recipient's announcement (same identity: only its dh differs).
	rPub := hx(t, v.Recipient.DHPublic)
	rSig, err := identity.SignP1363(idKey, e2ee.KeyTranscript(hx(t, v.ServerID), spki, rPub))
	if err != nil {
		t.Fatal(err)
	}
	snapshot(c, v.Sender.Session,
		&pb.UserState{Session: v.Sender.Session, ChannelId: proto.Uint32(0), Fingerprint: proto.String(v.Fingerprint)},
		&pb.UserState{Session: v.Recipient.Session, ChannelId: proto.Uint32(1), Fingerprint: proto.String(v.Fingerprint),
			E2EeKey: &pb.E2EeKey{DhPublic: rPub, Signature: rSig, IdentitySpki: spki}})
	c.nextKeyID = v.KeyID // the vectors' key id (a client counts from 1)
	c.ProposeTarget(uint32(v.Stream), []*pb.VoiceTargetSet_Target{{Sessions: []uint32{v.Recipient.Session}}})
	f := v.Frames[0]
	sl, err := c.Seal(v.Stream, Outgoing{Type: f.Type, Seq: f.Seq, Terminator: f.Terminator, Opus: hx(t, f.Opus)})
	if err != nil {
		t.Fatal(err)
	}
	if hex.EncodeToString(sl.Body) != f.Body {
		t.Fatalf("body\n got %x\nwant %s", sl.Body, f.Body)
	}
	if len(out) != 1 {
		t.Fatalf("%d messages sent", len(out))
	}
	sk := out[0].GetSenderKeys()
	if sk == nil || sk.Stream != uint32(v.Stream) || sk.KeyId != v.KeyID || len(sk.Entries) != 1 ||
		sk.Entries[0].Session != v.Recipient.Session || hex.EncodeToString(sk.Entries[0].Wrapped) != v.Wrapped {
		t.Fatalf("distribution differs from the vectors: %v", sk)
	}
}
