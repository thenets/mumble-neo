// Command parity is the client of the parity command (make parity,
// scripts/rust-port/parity-case.sh). It runs one recorded client scenario
// against a running server and writes the transcript of every connection:
// the frames the client sent and the frames and close codes the server
// answered with, in the order they happened, with what is random per run
// (challenges, keys, signatures, clocks) replaced by a marker. The script runs
// it against the Go and the Rust server and diffs the two transcripts.
//
// It speaks the protocol by itself (docs/protocol.md sections 2, 3 and 7):
// WebTransport, the control stream, length-delimited protobuf frames from
// internal/wire and internal/pb, and the handshake transcript signed with
// internal/identity. It does not use internal/neoclient, whose job is to
// hide exactly what this program records.
//
//	parity -url https://127.0.0.1:8443/neo/v1 -case join-admission -out go.txt
//
// The case "join-admission" needs a server started with
// -server-password parity-secret -max-users 3 (see Cases).
package main

import (
	"context"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/rand"
	"crypto/tls"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/quic-go/quic-go"
	"github.com/quic-go/webtransport-go"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"

	"github.com/thenets/mumble-neo/server/internal/e2ee"
	"github.com/thenets/mumble-neo/server/internal/identity"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// Cases maps a case name to the server flags it needs and the scenario.
var Cases = map[string]struct {
	ServerArgs []string
	Run        func(*run) error
}{
	"join-admission": {
		ServerArgs: []string{"-server-password", "parity-secret", "-max-users", "3"},
		Run:        joinAdmission,
	},
}

func main() {
	var (
		rawURL = flag.String("url", "", "WebTransport session URL, https://host:port/neo/v1")
		name   = flag.String("case", "join-admission", "scenario to run")
		out    = flag.String("out", "", "write the transcript here (default stdout)")
		args   = flag.Bool("server-args", false, "print the server flags the case needs and exit")
		list   = flag.Bool("list", false, "print the case names and exit")
	)
	flag.Parse()
	if *list {
		names := make([]string, 0, len(Cases))
		for n := range Cases {
			names = append(names, n)
		}
		sort.Strings(names)
		fmt.Println(strings.Join(names, " "))
		return
	}
	c, ok := Cases[*name]
	if !ok {
		fmt.Fprintf(os.Stderr, "parity: unknown case %q (-list)\n", *name)
		os.Exit(2)
	}
	if *args {
		fmt.Println(strings.Join(c.ServerArgs, " "))
		return
	}
	if *rawURL == "" {
		fmt.Fprintln(os.Stderr, "parity: -url is required")
		os.Exit(2)
	}
	r := &run{url: *rawURL}
	err := c.Run(r)
	text := r.transcript()
	if err != nil {
		// The error is part of the transcript, so a server that cannot do a
		// step (the Rust server has no WebTransport yet) shows up as a diff
		// against the reference, never as a silent pass.
		text += "ERROR " + scrubError(err) + "\n"
	}
	if *out == "" {
		fmt.Print(text)
	} else if werr := os.WriteFile(*out, []byte(text), 0o644); werr != nil {
		fmt.Fprintln(os.Stderr, "parity:", werr)
		os.Exit(2)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "parity:", err)
		os.Exit(1)
	}
}

// scrubError keeps an error to one line without addresses, which differ.
func scrubError(err error) string {
	s := strings.ReplaceAll(err.Error(), "\n", " ")
	if i := strings.Index(s, "127.0.0.1"); i >= 0 {
		s = s[:i] + "<addr>"
	}
	return s
}

// run is one scenario: the connections it opened, in order.
type run struct {
	url   string
	conns []*conn
	dials int
}

func (r *run) transcript() string {
	var b strings.Builder
	for _, c := range r.conns {
		fmt.Fprintf(&b, "== %s\n", c.label)
		for _, e := range c.snapshot() {
			b.WriteString(e)
			b.WriteByte('\n')
		}
	}
	return b.String()
}

// freeze stops every connection from recording, then closes them: closing
// makes the server send removals to the others, which are not part of the
// scenario.
func (r *run) freeze() {
	for _, c := range r.conns {
		c.freeze()
	}
	for _, c := range r.conns {
		if c.sess != nil {
			_ = c.sess.CloseWithError(0, "")
		}
	}
}

// conn is one client connection and its transcript.
type conn struct {
	label  string
	sess   *webtransport.Session
	ctrl   *webtransport.Stream
	key    *ecdsa.PrivateKey
	spki   []byte
	dh     *ecdh.PrivateKey
	serial uint32 // last req used

	mu     sync.Mutex
	events []string
	frozen bool
	change chan struct{}
	msgs   []*pb.ServerMessage
	closed bool
}

func (c *conn) add(line string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.frozen {
		c.events = append(c.events, line)
	}
	close(c.change)
	c.change = make(chan struct{})
}

func (c *conn) snapshot() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]string(nil), c.events...)
}

func (c *conn) freeze() {
	c.mu.Lock()
	c.frozen = true
	c.mu.Unlock()
}

// waitFor blocks until pred holds for the server messages received so far
// (or the connection is closed), or fails after 10 s.
func (c *conn) waitFor(what string, pred func(msgs []*pb.ServerMessage, closed bool) bool) error {
	deadline := time.After(10 * time.Second)
	for {
		c.mu.Lock()
		ok := pred(c.msgs, c.closed)
		ch := c.change
		c.mu.Unlock()
		if ok {
			return nil
		}
		select {
		case <-ch:
		case <-deadline:
			return fmt.Errorf("%s: timed out waiting for %s", c.label, what)
		}
	}
}

// dial opens a WebTransport session and records nothing yet. Connections are
// spaced out: the server allows 2 new connections per second per address
// after a burst of 10 (docs/protocol.md section 2).
func (r *run) dial(label string) (*conn, error) {
	r.dials++
	if r.dials > 6 {
		time.Sleep(550 * time.Millisecond)
	}
	u, err := url.Parse(r.url)
	if err != nil {
		return nil, err
	}
	d := &webtransport.Dialer{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true, MinVersion: tls.VersionTLS13}, //nolint:gosec // a test client of a development certificate
		QUICConfig:      &quic.Config{EnableDatagrams: true, EnableStreamResetPartialDelivery: true, MaxIdleTimeout: 30 * time.Second},
	}
	hdr := http.Header{}
	hdr.Set("Origin", "https://"+u.Host)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	rsp, sess, err := d.Dial(ctx, r.url, hdr)
	if err != nil {
		if rsp != nil {
			return nil, fmt.Errorf("%s: CONNECT answered %d", label, rsp.StatusCode)
		}
		return nil, fmt.Errorf("%s: dial: %w", label, err)
	}
	c := &conn{label: label, sess: sess, change: make(chan struct{})}
	r.conns = append(r.conns, c)
	go c.watchSession()
	return c, nil
}

// watchSession records how the session ended: the close code and message.
func (c *conn) watchSession() {
	for {
		s, err := c.sess.AcceptUniStream(context.Background())
		if err != nil {
			line := "close"
			var se *webtransport.SessionError
			if errors.As(err, &se) {
				line = fmt.Sprintf("close code=%d remote=%v message=%q", se.ErrorCode, se.Remote, se.Message)
			} else {
				line = "close (no session error)"
			}
			c.mu.Lock()
			c.closed = true
			c.mu.Unlock()
			c.add(line)
			return
		}
		s.CancelRead(0) // the server's voice and video streams are not part of this scenario
	}
}

// openControl opens the control stream (kind byte 0x00) and starts reading it.
func (c *conn) openControl() error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	st, err := c.sess.OpenStreamSync(ctx)
	if err != nil {
		return fmt.Errorf("%s: open control stream: %w", c.label, err)
	}
	c.ctrl = st
	if _, err := st.Write([]byte{byte(wire.StreamControl)}); err != nil {
		return fmt.Errorf("%s: write stream kind: %w", c.label, err)
	}
	go func() {
		rd := wire.NewReader(st)
		for {
			sm := &pb.ServerMessage{}
			if err := rd.Read(sm); err != nil {
				return // the close line says why
			}
			c.mu.Lock()
			c.msgs = append(c.msgs, sm)
			c.mu.Unlock()
			c.add("< " + render(sm))
		}
	}()
	return nil
}

// send writes one client message and records it. req 0 is "no reply wanted".
func (c *conn) send(m *pb.ClientMessage) error {
	b, err := wire.EncodeFrame(m)
	if err != nil {
		return err
	}
	c.add("> " + render(m))
	_, err = c.ctrl.Write(b)
	return err
}

func (c *conn) nextReq() uint32 { c.serial++; return c.serial }

// handshake opens the control stream, sends Hello, waits for ServerHello,
// and sends Authenticate with the given tweaks. It returns when the server's
// answer to Authenticate is a ServerSync, a Reject, or the close.
type authOpts struct {
	major     uint32
	name      string
	password  string
	badSig    bool
	stopAfter bool // stop after Hello (do not authenticate)
}

func (c *conn) handshake(authority string, o authOpts) error {
	if err := c.openControl(); err != nil {
		return err
	}
	major := o.major
	if major == 0 {
		major = wire.ProtoMajor
	}
	hello := &pb.ClientMessage{Req: c.nextReq(), Msg: &pb.ClientMessage_Hello{Hello: &pb.Hello{
		ProtoMajor: major, ClientName: "parity", ClientVersion: "0", Os: "test",
		MaxDatagramSize: uint32(wire.MaxVoiceDatagram), Capabilities: []string{wire.CapE2eeAudio},
	}}}
	if err := c.send(hello); err != nil {
		return err
	}
	if o.stopAfter {
		return nil
	}
	var sh *pb.ServerHello
	err := c.waitFor("ServerHello", func(msgs []*pb.ServerMessage, closed bool) bool {
		for _, m := range msgs {
			if m.GetServerHello() != nil || m.GetReject() != nil {
				sh = m.GetServerHello()
				return true
			}
		}
		return closed
	})
	if err != nil || sh == nil {
		return err // a Reject or a close is an answer; the transcript has it
	}
	spki, key := c.spki, c.key
	tr := identity.Transcript(authority, sh.Challenge, sh.ServerId)
	sig, err := identity.SignP1363(key, tr)
	if err != nil {
		return err
	}
	if o.badSig {
		sig[0] ^= 0xff
	}
	c.dh, err = ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return err
	}
	ekSig, err := identity.SignP1363(key, e2ee.KeyTranscript(sh.ServerId, spki, c.dh.PublicKey().Bytes()))
	if err != nil {
		return err
	}
	auth := &pb.ClientMessage{Req: c.nextReq(), Msg: &pb.ClientMessage_Authenticate{Authenticate: &pb.Authenticate{
		KeyType: pb.KeyType_KEY_TYPE_ECDSA_P256_SHA256, PublicKeySpki: spki, Signature: sig,
		Username: o.name, ServerPassword: o.password,
		E2EeKey: &pb.E2EeKey{DhPublic: c.dh.PublicKey().Bytes(), Signature: ekSig},
	}}}
	if err := c.send(auth); err != nil {
		return err
	}
	return c.waitFor("ServerSync, Reject or close", func(msgs []*pb.ServerMessage, closed bool) bool {
		for _, m := range msgs {
			if m.GetServerSync() != nil || m.GetReject() != nil {
				return true
			}
		}
		return closed
	})
}

// join is dial + handshake with an identity (a new one when key is nil).
func (r *run) join(label string, key *ecdsa.PrivateKey, o authOpts) (*conn, error) {
	c, err := r.dial(label)
	if err != nil {
		return nil, err
	}
	if key == nil {
		if key, err = identity.GenerateKey(); err != nil {
			return nil, err
		}
	}
	c.key = key
	if c.spki, err = identity.MarshalPublicKey(&key.PublicKey); err != nil {
		return nil, err
	}
	u, _ := url.Parse(r.url)
	if err := c.handshake(u.Host, o); err != nil {
		return c, err
	}
	return c, nil
}

// waitClosed waits for the session to be closed by the server.
func (c *conn) waitClosed() error {
	return c.waitFor("the server to close the session", func(_ []*pb.ServerMessage, closed bool) bool { return closed })
}

// request sends a request and waits for the reply with its req.
func (c *conn) request(body *pb.ClientMessage) error {
	body.Req = c.nextReq()
	if err := c.send(body); err != nil {
		return err
	}
	return c.waitFor("the reply to req "+fmt.Sprint(body.Req), func(msgs []*pb.ServerMessage, closed bool) bool {
		for _, m := range msgs {
			if m.Req == body.Req {
				return true
			}
		}
		return closed
	})
}

// has reports whether a server message matching pred was received.
func (c *conn) has(pred func(*pb.ServerMessage) bool) func([]*pb.ServerMessage, bool) bool {
	return func(msgs []*pb.ServerMessage, closed bool) bool {
		for _, m := range msgs {
			if pred(m) {
				return true
			}
		}
		return closed
	}
}

// --- the transcript lines ----------------------------------------------------------

// volatile fields (protojson names) hold per-run values: random bytes,
// clocks, keys and signatures. Their presence is kept, their value is not.
var volatile = map[string]bool{
	"challenge": true, "serverId": true, "publicKeySpki": true, "signature": true,
	"dhPublic": true, "serverTimeUs": true, "clientTimeUs": true, "fingerprint": true,
	"identitySpki": true, "quicRttUs": true, "certHashes": true, "uptimeS": true, "connectedSinceUnix": true, "adminBootstrapToken": true,
}

// render prints a message as "TypeName {json}" with sorted keys and the
// volatile values replaced.
func render(m proto.Message) string {
	b, err := protojson.MarshalOptions{UseProtoNames: false}.Marshal(m)
	if err != nil {
		return fmt.Sprintf("<unprintable %T: %v>", m, err)
	}
	var v any
	if err := json.Unmarshal(b, &v); err != nil {
		return string(b)
	}
	v = scrub(v)
	out, _ := json.Marshal(v) // map keys are sorted by encoding/json
	return typeName(m) + " " + string(out)
}

func scrub(v any) any {
	switch x := v.(type) {
	case map[string]any:
		for k, e := range x {
			if volatile[k] {
				x[k] = "<random>"
				continue
			}
			x[k] = scrub(e)
		}
		return x
	case []any:
		for i := range x {
			x[i] = scrub(x[i])
		}
		return x
	}
	return v
}

// typeName is the oneof member a client or server message carries.
func typeName(m proto.Message) string {
	r := m.ProtoReflect()
	od := r.Descriptor().Oneofs().ByName("msg")
	if od != nil {
		if fd := r.WhichOneof(od); fd != nil {
			return string(fd.Name())
		}
	}
	return string(r.Descriptor().Name())
}
