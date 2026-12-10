package integration

import (
	"bytes"
	"crypto/tls"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/thenets/mumble-neo/server/internal/identity"
	"github.com/thenets/mumble-neo/server/internal/mumble/classictest"
	"github.com/thenets/mumble-neo/server/internal/mumble/mumblepb"
	"github.com/thenets/mumble-neo/server/internal/mumble/mumblewire"
	"github.com/thenets/mumble-neo/server/internal/neoclient"
	"github.com/thenets/mumble-neo/server/internal/neotest"
	"github.com/thenets/mumble-neo/server/internal/pb"
)

// TestServerSettings: an admin (root's admin group, through the bootstrap
// token: Write in root by the default ACL) changes server settings at
// runtime. Another connected client gets the new ServerConfig and welcome
// text and is held to the new limits at once (text length in the actor,
// the text rate and the avatar size in its session goroutines);
// /api/v1/info follows; a non-admin is refused; the values survive a
// restart and a reset puts the flag value back.
func TestServerSettings(t *testing.T) {
	s := neotest.Start(t)
	key, err := identity.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	admin := s.Client(t, "boss", neoclient.Options{Key: key, AdminToken: s.BootstrapToken()})
	bob := s.Client(t, "bob")

	_, err = bob.Request(ctx(t), &pb.ServerConfigSet{ServerName: proto.String("Mine")})
	if neoclient.CodeOf(err) != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("non-admin set: %v", err)
	}
	_, err = admin.Request(ctx(t), &pb.ServerConfigSet{MaxUsers: proto.Uint32(0)})
	if neoclient.CodeOf(err) != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("max_users 0: %v", err)
	}

	if _, err := neoclient.Call[*pb.Result](ctx(t), admin, &pb.ServerConfigSet{
		ServerName:        proto.String("Den"),
		TextMessageLength: proto.Uint32(20),
		MaxAvatarBytes:    proto.Uint32(100),
		WelcomeText:       proto.String("hello **den**"),
	}); err != nil {
		t.Fatal(err)
	}
	sc := neoclient.Await(t, bob, wait, func(m *pb.ServerConfig) bool { return m.ServerName == "Den" })
	if sc.TextMessageLength != 20 || sc.MaxAvatarBytes != 100 || sc.GetWelcomeText() != "hello **den**" || sc.Actor != admin.Session() {
		t.Fatalf("bob's ServerConfig: %v", sc)
	}
	bob.AwaitState(t, wait, "welcome text", func(st *neoclient.State) bool { return st.Sync.GetWelcomeText() == "hello **den**" })

	_, err = bob.Request(ctx(t), &pb.TextMessageSend{ChannelIds: []uint32{0}, Message: "this is longer than twenty bytes"})
	if neoclient.CodeOf(err) != pb.Code_CODE_TEXT_TOO_LONG {
		t.Fatalf("long text: %v", err)
	}
	_, err = bob.BlobPut(ctx(t), pb.BlobPurpose_BLOB_PURPOSE_AVATAR, 0, "image/png", bytes.Repeat([]byte{1}, 200))
	if neoclient.CodeOf(err) != pb.Code_CODE_BLOB_TOO_LARGE {
		t.Fatalf("200-byte avatar under a 100-byte limit: %v", err)
	}
	if name, users := info(t, s); name != "Den" || users != s.Config().MaxUsers {
		t.Fatalf("/api/v1/info: %q %d", name, users)
	}

	// The text rate limit is enforced by bob's session goroutine.
	if _, err := neoclient.Call[*pb.Result](ctx(t), admin, &pb.ServerConfigSet{
		MessageLimit: proto.Uint32(0), MessageBurst: proto.Uint32(1),
	}); err != nil {
		t.Fatal(err)
	}
	neoclient.Await(t, bob, wait, func(m *pb.ServerConfig) bool { return m.MessageBurst == 1 })
	if _, err := bob.Request(ctx(t), &pb.TextMessageSend{ChannelIds: []uint32{0}, Message: "one"}); err != nil {
		t.Fatal(err)
	}
	_, err = bob.Request(ctx(t), &pb.TextMessageSend{ChannelIds: []uint32{0}, Message: "two"})
	if neoclient.CodeOf(err) != pb.Code_CODE_RATE_LIMITED {
		t.Fatalf("second text with burst 1 and no refill: %v", err)
	}

	s.Restart(t)

	carol := s.Client(t, "carol")
	st := carol.State()
	if st.Config.ServerName != "Den" || st.Config.TextMessageLength != 20 || st.Config.MessageBurst != 1 ||
		st.Sync.GetWelcomeText() != "hello **den**" {
		t.Fatalf("after restart: %v / %v", st.Config, st.Sync)
	}

	// The admin (registered, so still in root's admin group) resets the
	// name and the welcome text to their flags.
	admin = s.Client(t, "boss", neoclient.Options{Key: key})
	if _, err := neoclient.Call[*pb.Result](ctx(t), admin, &pb.ServerConfigSet{
		ResetFields: []string{"server_name", "welcome_text"},
	}); err != nil {
		t.Fatal(err)
	}
	sc = neoclient.Await(t, carol, wait, func(m *pb.ServerConfig) bool { return m.ServerName == s.Config().ServerName })
	if sc.WelcomeText == nil || *sc.WelcomeText != s.Config().WelcomeText || sc.TextMessageLength != 20 {
		t.Fatalf("after reset: %v", sc)
	}
	if name, _ := info(t, s); name != s.Config().ServerName {
		t.Fatalf("/api/v1/info after reset: %q", name)
	}
}

// TestClassicServerSettings: a classic client gets a changed setting as
// classic's ServerConfig: the limits it knows and the new welcome text.
func TestClassicServerSettings(t *testing.T) {
	w := classicWorld(t)
	admin := w.admin(t, "root")
	configs := make(chan *mumblepb.ServerConfig, 16)
	classicClient(t, w, classictest.Config{Username: "carl", OnMessage: func(_ mumblewire.MessageType, m proto.Message) {
		if sc, ok := m.(*mumblepb.ServerConfig); ok {
			configs <- sc
		}
	}})
	select {
	case <-configs: // the one at join
	case <-time.After(wait):
		t.Fatal("no ServerConfig at join")
	}
	if _, err := neoclient.Call[*pb.Result](ctx(t), admin, &pb.ServerConfigSet{
		TextMessageLength: proto.Uint32(33),
		MaxUsers:          proto.Uint32(44),
		AllowRecording:    proto.Bool(true),
		WelcomeText:       proto.String("**hi**"),
	}); err != nil {
		t.Fatal(err)
	}
	select {
	case sc := <-configs:
		if sc.GetMessageLength() != 33 || sc.GetMaxUsers() != 44 || !sc.GetRecordingAllowed() || sc.GetWelcomeText() != "<b>hi</b>" {
			t.Fatalf("classic ServerConfig: %v", sc)
		}
	case <-time.After(wait):
		t.Fatal("the classic client got no ServerConfig")
	}
}

// info fetches /api/v1/info.
func info(t *testing.T, s *neotest.Server) (string, uint32) {
	t.Helper()
	hc := &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{
		InsecureSkipVerify: true, //nolint:gosec // the development certificate
	}}}
	req, err := http.NewRequestWithContext(ctx(t), http.MethodGet, s.InfoURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	res, err := hc.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var v struct {
		Name     string `json:"name"`
		MaxUsers uint32 `json:"maxUsers"`
	}
	if err := json.NewDecoder(res.Body).Decode(&v); err != nil {
		t.Fatal(err)
	}
	return v.Name, v.MaxUsers
}
