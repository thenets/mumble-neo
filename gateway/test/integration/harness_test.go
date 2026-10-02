// Package integration is the end-to-end suite.
//
// Every other test in this repo covers one hop and can all pass while the system
// as a whole is broken. These tests stand up a real murmur, a real gateway, and
// real WebRTC peers, and assert that audio actually crossed the path in both
// directions, byte for byte.
//
// The trick that makes that possible without a codec dependency is in
// internal/voiceprobe: the gateway never decodes Opus, so a recognisable pattern
// injected at one edge arrives intact at the other. That is a stronger claim than
// "audio was audible", and unlike an audibility check it cannot be passed by a
// decoder concealing corruption.
package integration

import (
	"context"
	"fmt"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/mumble-neo/gateway/internal/browserpeer"
	"github.com/mumble-neo/gateway/internal/gatewaytest"
	"github.com/mumble-neo/gateway/internal/mumble"
	"github.com/mumble-neo/gateway/internal/murmurtest"
	"github.com/mumble-neo/gateway/internal/voiceprobe"
)

func TestMain(m *testing.M) {
	// The browser peer carries a payload codec rather than importing one, so
	// the two halves of this arrangement are wired up here rather than in the
	// package that does not need to know about the other.
	browserpeer.SetFrameFunc(voiceprobe.Frame)
	browserpeer.SetFrameIDFunc(func(payload []byte) (byte, bool) { return voiceprobe.ID(payload) })
	os.Exit(m.Run())
}

// Timeouts. Generous, because a loaded CI runner is the normal case and a flaky
// timeout failure costs more time than a slow pass does.
const (
	// settle is how long to allow for a session to appear on a roster.
	settle = 10 * time.Second
	// audio is how long to wait for voice frames. Longer than settle, because
	// the path includes ICE, DTLS-SRTP, OCB2 and murmur's own relay.
	audio = 15 * time.Second
	// quiet is how long to wait before concluding something will not happen.
	// Negative assertions are the slowest tests in the suite for this reason.
	quiet = 2 * time.Second
)

// Peer id bytes. Each participant's frames carry its own id, which is what makes
// "B heard A" a fact rather than an inference from timing.
const (
	idAlice = 0
	idBob   = 1
	idCarol = 2
	idDave  = 3
	idErin  = 4
	idFrank = 5
)

// letter renders a peer id for a failure message.
func letter(id byte) string { return string(rune('A' + id)) }

// world is one murmur plus one gateway, shared by the tests in this package.
//
// Sharing is what keeps the suite fast: murmur costs about 1.5s to start because
// of its PBKDF2 benchmark, and a per-test server would spend most of its time
// waiting for that. The tests are all read-only with respect to each other, and
// each one names its peers uniquely, so there is nothing to collide over.
type world struct {
	Murmur  *murmurtest.Server
	Gateway *gatewaytest.Server
}

func newWorld(t *testing.T, opts ...gatewaytest.Option) *world {
	t.Helper()
	srv := murmurtest.Start(t)
	gw := gatewaytest.Start(t, append([]gatewaytest.Option{
		gatewaytest.WithMumbleAddr(srv.Addr),
	}, opts...)...)
	return &world{Murmur: srv, Gateway: gw}
}

func (w *world) join(t *testing.T, id byte, name string, opts ...browserpeer.Options) *browserpeer.Peer {
	t.Helper()
	opt := browserpeer.Options{Name: name, KeepSendingAudio: true}
	if len(opts) > 0 {
		opt = opts[0]
	}
	p := browserpeer.Join(t, w.Gateway.WSURL, id, opt)
	t.Logf("%s joined the gateway as %q", letter(id), name)
	return p
}

// mumbleClient connects an independent Mumble client to the same server, which
// is how a test observes the gateway from outside itself: this client shares
// nothing with the gateway's own Mumble session except the server.
func (w *world) mumbleClient(t *testing.T, name string, password string, onAudio func(mumble.AudioFrame)) *mumble.Client {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	client, err := mumble.Dial(ctx, mumble.Config{
		Address:            w.Murmur.Addr,
		Username:           name,
		Password:           password,
		InsecureSkipVerify: true,
		OnAudio:            onAudio,
		DialTimeout:        5 * time.Second,
		Log:                quietLogger(t),
	})
	if err != nil {
		t.Fatalf("mumbleClient %s: dial %s: %v", name, w.Murmur.Addr, err)
	}
	t.Cleanup(func() { _ = client.Close() })

	// Voice setup happens after Dial returns: the server pushes CryptSetup and
	// the client confirms the UDP path in its own time.
	waitVoice(t, client, name)
	return client
}

// waitVoice blocks until a Mumble client's UDP channel is confirmed.
func waitVoice(t *testing.T, client *mumble.Client, who string) {
	t.Helper()
	deadline := time.Now().Add(settle)
	for time.Now().Before(deadline) {
		if _, _, _, up := client.VoiceStats(); up {
			return
		}
		select {
		case <-client.Done():
			t.Fatalf("%s: the Mumble session closed before its voice channel came up", who)
		case <-time.After(50 * time.Millisecond):
		}
	}
	t.Fatalf("%s: the Mumble voice channel did not come up within %s", who, settle)
}

// talker drives an independent Mumble client's voice, the way a desktop client
// with an open microphone would.
//
// It exists so that the independent client in the interop tests is a genuine
// participant rather than a fixture: it opens its own TCP and UDP sockets, it
// sends on a real cadence, and it can be stopped mid-conversation.
type talker struct {
	t        *testing.T
	client   *mumble.Client
	recorder *audioRecorder
	events   *eventLog
	id       byte

	stop chan struct{}
	once sync.Once
	seq  atomic64
}

// talk connects an independent Mumble client and starts it transmitting.
func (w *world) talk(t *testing.T, id byte, name string, password string, expected map[uint32]byte) *talker {
	t.Helper()
	recorder := newRecorder(expected)
	client := w.mumbleClient(t, name, password, recorder.record)

	tk := &talker{
		t: t, client: client, recorder: recorder, events: &eventLog{},
		id: id, stop: make(chan struct{}),
	}
	go tk.pump()
	go tk.run()
	t.Cleanup(tk.Stop)
	return tk
}

func (tk *talker) run() {
	// 20ms is the frame size both WebRTC and WebCodecs produce, so this matches
	// what a browser peer sends and a reader cannot tell them apart.
	ticker := time.NewTicker(20 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-tk.stop:
			return
		case <-tk.client.Done():
			return
		case <-ticker.C:
			seq := uint32(tk.seq.add(1))
			if err := tk.client.SendAudio(voiceprobe.Frame(tk.id, seq), false); err != nil {
				tk.t.Logf("talker: send failed: %v", err)
				return
			}
		}
	}
}

// Stop ends transmission and mutes the client, so a test can assert that silence
// really is silence.
func (tk *talker) Stop() {
	tk.once.Do(func() {
		close(tk.stop)
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		tk.client.SetSelfMute(ctx, true)
	})
}

// Sent reports how many frames this client handed to the server.
func (tk *talker) Sent() uint64 { return tk.seq.load() }

// Resume unmutes and keeps transmitting, for the recovery cases.
func (tk *talker) Resume(t *testing.T) {
	t.Helper()
	if err := tk.client.SetSelfMute(context.Background(), false); err != nil {
		t.Fatalf("talker: unmute: %v", err)
	}
	tk.seq.Store(0)
}

// Session reports the Mumble session id, which is how a test names this client in
// an audio frame's sender field.
func (tk *talker) Session() uint32 { return tk.client.Self().Session }

// Client exposes the underlying Mumble client.
func (tk *talker) Client() *mumble.Client { return tk.client }

// Recorder exposes what this client's Mumble session has heard.
func (tk *talker) Recorder() *audioRecorder { return tk.recorder }

// UserByName finds a user on this client's own view of the roster, which is the
// server's view rather than the gateway's local echo.
func (tk *talker) UserByName(name string) (mumble.User, bool) { return tk.client.UserByName(name) }

// AwaitMuted blocks until a named user is muted or unmuted as asked.
func (tk *talker) AwaitMuted(t *testing.T, name string, muted bool, within time.Duration) {
	t.Helper()
	waitFor(t, fmt.Sprintf("%s to appear muted=%v on an independent client", name, muted), within, func() bool {
		u, ok := tk.client.UserByName(name)
		return ok && u.SelfMute == muted
	})
}

// AwaitDeaf blocks until a named user is deafened or not.
func (tk *talker) AwaitDeaf(t *testing.T, name string, deaf bool, within time.Duration) {
	t.Helper()
	waitFor(t, fmt.Sprintf("%s to appear deaf=%v on an independent client", name, deaf), within, func() bool {
		u, ok := tk.client.UserByName(name)
		return ok && u.SelfDeaf == deaf
	})
}

// WaitForN is audioRecorder.WaitFor with the recorder's own name in the message.
func (tk *talker) WaitForN(t *testing.T, sender uint32, n int, within time.Duration) [][]byte {
	t.Helper()
	return tk.recorder.WaitFor(t, sender, n, within)
}

// WaitForSession blocks until a named user is on this client's roster.
func (tk *talker) WaitForUser(t *testing.T, name string, within time.Duration) mumble.User {
	t.Helper()
	deadline := time.Now().Add(within)
	for time.Now().Before(deadline) {
		if u, ok := tk.client.UserByName(name); ok {
			return u
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("mumble client never saw %q on the roster within %s", name, within)
	return mumble.User{}
}

// AwaitUserGone blocks until a name leaves this client's roster.
func (tk *talker) AwaitUserGone(t *testing.T, name string, within time.Duration) {
	t.Helper()
	deadline := time.Now().Add(within)
	for time.Now().Before(deadline) {
		if _, ok := tk.client.UserByName(name); !ok {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("%q was still on the roster after %s", name, within)
}

// upstreamVerdict says where a missing speaker was lost, from the gateway's own
// counters.
//
// A gateway that received plenty of voice and wrote plenty of RTP to the browser is
// a gateway whose browser received nothing, which is a different bug from a gateway
// that received little. Collapsing the two into "no audio" is how a slot assignment
// problem gets misattributed to the relay.
func upstreamVerdict(s *browserpeer.WireStats) string {
	switch {
	case s.MumbleRecv == 0:
		return "the gateway received nothing from the server"
	case s.PacketsSent == 0:
		return "the gateway received voice but wrote none to the browser"
	default:
		return "voice reached the browser, so the loss is inside it"
	}
}

// atomic64 is a counter safe to touch from an audio goroutine.
type atomic64 struct {
	mu sync.Mutex
	n  uint64
}

func (a *atomic64) add(d uint64) uint64 {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.n += d
	return a.n
}

func (a *atomic64) load() uint64 {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.n
}

func (a *atomic64) Store(v uint64) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.n = v
}

// audioRecorder collects frames per sender, so a test can ask "did this speaker's
// audio arrive, and was any of it corrupt".
type audioRecorder struct {
	mu       sync.Mutex
	frames   map[uint32][][]byte
	corrupt  map[uint32]int
	expected map[uint32]byte
}

func newRecorder(expected map[uint32]byte) *audioRecorder {
	return &audioRecorder{
		frames:   map[uint32][][]byte{},
		corrupt:  map[uint32]int{},
		expected: expected,
	}
}

// record is the OnAudio callback. It is called on the client's read loop, so it
// only takes a lock and appends.
func (r *audioRecorder) record(f mumble.AudioFrame) {
	r.mu.Lock()
	defer r.mu.Unlock()
	payload := make([]byte, len(f.Opus))
	copy(payload, f.Opus)
	r.frames[f.Sender] = append(r.frames[f.Sender], payload)
	if id, ok := r.expected[f.Sender]; ok && !voiceprobe.Verify(id, payload) {
		r.corrupt[f.Sender]++
	}
}

// Count reports how many frames a sender's audio arrived in.
func (r *audioRecorder) Count(sender uint32) int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.frames[sender])
}

// Corrupt reports how many frames failed their byte pattern.
func (r *audioRecorder) Corrupt(sender uint32) int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.corrupt[sender]
}

// Frames returns a sender's payloads.
func (r *audioRecorder) Frames(sender uint32) [][]byte {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.frames[sender]
}

// WaitFor blocks until a sender has at least n frames, then returns them.
func (r *audioRecorder) WaitFor(t *testing.T, sender uint32, n int, within time.Duration) [][]byte {
	t.Helper()
	deadline := time.Now().Add(within)
	for time.Now().Before(deadline) {
		if got := r.Frames(sender); len(got) >= n {
			return got
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("only %d frames arrived from session %d within %s, wanted %d",
		r.Count(sender), sender, within, n)
	return nil
}

// CreateChannel makes a new channel and returns its id.
//
// The gateway deliberately never creates channels: it presents the server's tree
// as it is. So a test that needs a second channel has to make one the way a user
// would, through an ordinary client.
// channelMaker is set by each test that needs to arrange a channel tree.
//
// It is a closure rather than a method because creating a channel needs an
// administrator, and murmur grants a guest nothing: it answers a channel request
// with a PermissionDenied whose reason is empty. The administrator's password is
// only in murmur's own startup log, so a test that wants a channel tree has to
// reach for it explicitly. Keeping it a closure documents that at the call site.
type channelMaker func(t *testing.T, name string, parent uint32) uint32

// adminChannels returns a maker backed by murmur's SuperUser.
func adminChannels(s *murmurtest.Server) channelMaker {
	return func(t *testing.T, name string, parent uint32) uint32 {
		t.Helper()
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		admin, err := mumble.Dial(ctx, mumble.Config{
			Address:            s.Addr,
			Username:           "SuperUser",
			Password:           s.SuperUser(t),
			InsecureSkipVerify: true,
			DialTimeout:        5 * time.Second,
			Log:                quietLogger(t),
		})
		if err != nil {
			t.Fatalf("dial as SuperUser: %v", err)
		}
		defer admin.Close()

		id, err := admin.CreateChannel(ctx, name, parent)
		if err != nil {
			t.Fatalf("create channel %q: %v", name, err)
		}
		return id
	}
}

// SessionChannel reports the channel this client is sitting in.
func (tk *talker) SessionChannel() uint32 { return tk.client.Self().ChannelID }

// eventLog is a non-consuming view of a Mumble client's event stream.
//
// It exists because the gateway already reads its own session's events, and two
// readers on one channel is a race rather than a convenience: whichever goroutine
// wins the receive gets the message, so a test "watching" for chat would quietly
// steal it from the relay and see nothing. One pump reads the stream once and
// everything else subscribes to this.
//
// awaitChat and expectChatAbsent deliberately do not filter out events they are
// not interested in. A chat message that nobody dequeued would simply never be
// seen again, and a test that drains the stream has to drain all of it or it is
// measuring its own filtering.
func (tk *talker) awaitChat(substr string, within time.Duration) (string, bool) {
	tk.t.Helper()
	deadline := time.Now().Add(within)
	for time.Now().Before(deadline) {
		if text, ok := tk.events.find(substr); ok {
			return text, true
		}
		select {
		case <-tk.client.Done():
			tk.t.Fatalf("the Mumble session closed while waiting for chat %q", substr)
		case <-time.After(25 * time.Millisecond):
		}
	}
	return "", false
}

// expectChatAbsent asserts no chat containing substr arrives within a window.
func (tk *talker) expectChatAbsent(substr string, within time.Duration) {
	tk.t.Helper()
	if _, ok := tk.awaitChat(substr, within); ok {
		tk.t.Errorf("a Mumble client received chat it should not have: %q", substr)
	}
}

// eventLog records everything a client's event stream produced.
type eventLog struct {
	mu      sync.Mutex
	texts   []mumble.TextMessage
	denials []string
}

func (l *eventLog) add(ev any) {
	switch e := ev.(type) {
	case mumble.TextMessage:
		l.mu.Lock()
		l.texts = append(l.texts, e)
		l.mu.Unlock()
	case mumble.PermissionDenied:
		l.mu.Lock()
		l.denials = append(l.denials, e.Reason)
		l.mu.Unlock()
	}
}

func (l *eventLog) find(substr string) (string, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, t := range l.texts {
		if strings.Contains(t.Message, substr) {
			return t.Message, true
		}
	}
	return "", false
}

func (l *eventLog) denialsSeen() []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]string(nil), l.denials...)
}

// pump drains a client's events into the log and the audio recorder.
//
// It returns when the event channel closes, which is the only correct place to
// stop: polling with a select on client.Done() instead would leave the channel
// unread and race every other reader for the last few events.
func (tk *talker) pump() {
	for ev := range tk.client.Events() {
		tk.events.add(ev)
	}
}

// WaitForUserIn blocks until a named user is in a specific channel.
func (tk *talker) WaitForUserIn(t *testing.T, name string, channel uint32, within time.Duration) {
	t.Helper()
	waitFor(t, fmt.Sprintf("%s to be in channel %d", name, channel), within, func() bool {
		u, ok := tk.client.UserByName(name)
		return ok && u.ChannelID == channel
	})
}

// HasSession reports whether a Mumble session id is on this client's roster.
//
// The only reliable way to tell users apart when two share a display name: the
// client deliberately drops a name from its lookup when it becomes ambiguous
// rather than returning whichever user happened to register last.
func (tk *talker) HasSession(session uint32) bool {
	_, ok := tk.client.UserBySession(session)
	return ok
}

// SessionList reports every Mumble session id on this client's roster.
func (tk *talker) SessionList() []uint32 {
	var out []uint32
	for _, u := range tk.client.Users() {
		out = append(out, u.Session)
	}
	return out
}

// UserList renders this client's roster for a failure message.
func (tk *talker) UserList() string {
	var parts []string
	for _, u := range tk.client.Users() {
		parts = append(parts, fmt.Sprintf("%s#%d(ch=%d)", u.Name, u.Session, u.ChannelID))
	}
	return strings.Join(parts, " ")
}

// waitForSpeakerWithin is waitForSpeaker with an explicit frame threshold, for
// tests running many sessions at once where the default threshold would be
// measuring the machine rather than the path.
func waitForSpeakerWithin(t *testing.T, p *browserpeer.Peer, from byte, n int, within time.Duration) {
	t.Helper()
	deadline := time.Now().Add(within)
	for time.Now().Before(deadline) {
		if slot := p.SlotOf(from); slot >= 0 && p.CountAudioFrom(slot, from) >= n {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("speaker %s was not heard within %s (slots seen %v, frames %d)",
		letter(from), within, p.SlotsSeen(), p.CountAudioFrom(p.SlotOf(from), from))
}

// AwaitListening blocks until a named user is subscribed to a channel.
//
// A user can hear a channel they are not in by adding it to their listening set,
// which is a deliberate client-side request rather than a default. Nothing in the
// gateway's own protocol exposes that, so this asserts against a Mumble client
// directly.
func (tk *talker) AwaitListening(t *testing.T, name string, channel uint32, within time.Duration) {
	t.Helper()
	waitFor(t, fmt.Sprintf("%s to listen to channel %d", name, channel), within, func() bool {
		u, ok := tk.client.UserByName(name)
		if !ok {
			return false
		}
		for _, c := range u.ListeningChannels {
			if c == channel {
				return true
			}
		}
		return false
	})
}
