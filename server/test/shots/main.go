// Command shots populates a running mumble-neo server with the demo scene
// the product screenshots are taken in (docs/screenshots.md): a small
// channel tree, a few named bots spread across it, one of them talking
// without pause, one muted, one deafened, and a short chat in Game night
// that is posted whenever the viewer (-viewer, "Sam") arrives there (unless
// switched off: -no-auto-chat, or "auto off" on stdin; "auto on" switches it
// back), or when "chat" is written to its stdin.
//
// The bots are real clients (internal/neoclient) with the end-to-end
// encryption state machine on (internal/e2ee/client), so every client,
// native ones included, opens their voice as it opens anyone's; the voice
// is real Opus (internal/opusnorm's libopus), a quiet synthetic vowel
// babble. scripts/shots/scene.mjs starts the server and runs this; it is
// not part of the server or of any test.
//
// Output on stdout, one line each: "bots: ready", "chat: posted",
// "auto: on|off", and errors prefixed "bots:". Everything else goes to stderr.
package main

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"flag"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"math"
	"math/rand/v2"
	"os"
	"os/signal"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	e2eeclient "github.com/thenets/mumble-neo/server/internal/e2ee/client"
	"github.com/thenets/mumble-neo/server/internal/neoclient"
	"github.com/thenets/mumble-neo/server/internal/opusnorm"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// The channel tree, parents before children. Root is the server itself.
var channels = []struct{ name, parent string }{
	{"Lobby", ""},
	{"Game night", ""},
	{"Music", ""},
	{"Work", ""},
	{"Standup", "Work"},
	{"Pairing", "Work"},
	{"AFK", ""},
}

// The viewer's channel: where the talker, the chat and the screenshots are.
const stage = "Game night"

type botSpec struct {
	name    string
	channel string
	talking bool
	mute    bool
	deaf    bool
	avatar  [2]color.RGBA // gradient; zero = no avatar (initials)
}

var bots = []botSpec{
	{name: "Ana", channel: stage, talking: true, avatar: [2]color.RGBA{{0xff, 0x9a, 0x8b, 255}, {0xff, 0x6a, 0x88, 255}}},
	{name: "Bruno", channel: stage, avatar: [2]color.RGBA{{0x4f, 0xac, 0xfe, 255}, {0x00, 0xc6, 0xb8, 255}}},
	{name: "Carla", channel: stage, mute: true},
	{name: "Diego", channel: stage, deaf: true, avatar: [2]color.RGBA{{0xa1, 0x8c, 0xd1, 255}, {0x6b, 0x5b, 0xd6, 255}}},
	{name: "Elif", channel: "Music", avatar: [2]color.RGBA{{0xf6, 0xd3, 0x65, 255}, {0xfd, 0xa0, 0x85, 255}}},
	{name: "Mika", channel: "Standup"},
	{name: "Noor", channel: "Standup", avatar: [2]color.RGBA{{0x84, 0xfa, 0xb0, 255}, {0x2f, 0xb8, 0x8f, 255}}},
	{name: "Theo", channel: "Pairing"},
	{name: "Lena", channel: "Lobby"},
	{name: "Ravi", channel: "AFK", mute: true, deaf: true},
}

// The conversation posted in the stage channel: who, what (Markdown).
var conversation = []struct{ from, text string }{
	{"Bruno", "Who's up for another round tonight?"},
	{"Ana", "Me! Same map as last week?"},
	{"Carla", "Let's try the **desert** map, it's *so* much better at night 🌙"},
	{"Bruno", "Deal. Loser picks the snacks 🍕"},
	{"Diego", "brb, grabbing a drink"},
	{"Ana", "Lobby code is `NEO-4242`, see you in five"},
	{"Carla", "Ready when you are!"},
}

func main() {
	url := flag.String("url", "https://127.0.0.1:18473", "the server's base URL")
	adminToken := flag.String("admin-token", "", "the server's admin bootstrap token (to create the channels)")
	viewer := flag.String("viewer", "Sam", "post the chat when a user of this name arrives in "+stage)
	noAuto := flag.Bool("no-auto-chat", false, "do not post the chat when the viewer arrives (stdin \"auto on\" / \"auto off\" switch it)")
	flag.Parse()
	if *adminToken == "" {
		fatal(errors.New("-admin-token is required"))
	}
	base := strings.TrimSuffix(*url, "/")
	s := &scene{url: base + "/neo/v1", viewer: *viewer, clients: map[string]*neoclient.Client{}}
	s.auto.Store(!*noAuto)
	if err := s.setup(*adminToken); err != nil {
		fatal(err)
	}
	if err := s.connect(); err != nil {
		fatal(err)
	}
	fmt.Println("bots: ready")

	go s.watchViewer()
	go func() {
		in := bufio.NewScanner(os.Stdin)
		for in.Scan() {
			switch strings.TrimSpace(in.Text()) {
			case "chat":
				s.postChat()
			case "auto off":
				s.auto.Store(false)
				fmt.Println("auto: off")
			case "auto on":
				s.auto.Store(true)
				fmt.Println("auto: on")
			}
		}
	}()
	usr1 := make(chan os.Signal, 1)
	signal.Notify(usr1, syscall.SIGUSR1)
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM)
	for {
		select {
		case <-usr1:
			go s.postChat()
		case <-stop:
			for _, c := range s.clients {
				c.Close()
			}
			return
		}
	}
}

func fatal(err error) {
	fmt.Printf("bots: %v\n", err)
	os.Exit(1)
}

type scene struct {
	url     string
	viewer  string
	clients map[string]*neoclient.Client
	ids     map[string]uint32
	chatMu  sync.Mutex
	auto    atomic.Bool // post the chat when the viewer arrives
}

func (s *scene) opts(name string) neoclient.Options {
	return neoclient.Options{
		Name: name,
		// A throwaway server with a self-signed certificate on this machine.
		InsecureSkipVerify: true,
		ClientName:         "mumble-neo demo bot",
		E2ee:               &e2eeclient.Options{},
		RequestTimeout:     10 * time.Second,
	}
}

func ctx() (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), 15*time.Second)
}

// setup creates the channel tree with an admin session, then leaves.
func (s *scene) setup(token string) error {
	c, cancel := ctx()
	defer cancel()
	o := s.opts("scene-setup")
	o.AdminToken = token
	o.E2ee = nil
	admin, err := dial(c, s.url, o)
	var rej *neoclient.RejectError
	if errors.As(err, &rej) {
		// A kept data directory (scene.mjs --data-dir): the bootstrap token
		// was redeemed by an earlier run, which made the channels. Look them
		// up as a guest.
		o.AdminToken, o.Name = "", "scene-lookup" // scene-setup is registered
		admin, err = dial(c, s.url, o)
	}
	if err != nil {
		return fmt.Errorf("setup session: %w", err)
	}
	defer admin.Close()
	s.ids = map[string]uint32{"": 0}
	for i, ch := range channels {
		if existing := admin.ChannelNamed(ch.name); existing != nil {
			s.ids[ch.name] = existing.GetChannelId()
			continue
		}
		r, err := neoclient.Call[*pb.Result](c, admin, &pb.ChannelCreate{Parent: s.ids[ch.parent], Name: ch.name, Position: int32(i)})
		if err != nil {
			return fmt.Errorf("create channel %q: %w", ch.name, err)
		}
		s.ids[ch.name] = r.GetChannelId()
	}
	return nil
}

// dial retries what the server's per-IP CONNECT limit (2/s, burst 10)
// refuses: every bot comes from the same address.
func dial(c context.Context, url string, o neoclient.Options) (*neoclient.Client, error) {
	for {
		cl, err := neoclient.Dial(c, url, o)
		var he *neoclient.HTTPError
		if !errors.As(err, &he) || he.Status != 429 {
			return cl, err
		}
		select {
		case <-c.Done():
			return nil, err
		case <-time.After(600 * time.Millisecond):
		}
	}
}

// connect joins every bot, uploads avatars, moves them and sets their state.
func (s *scene) connect() error {
	for _, b := range bots {
		c, cancel := ctx()
		cl, err := dial(c, s.url, s.opts(b.name))
		if err != nil {
			cancel()
			return fmt.Errorf("%s: %w", b.name, err)
		}
		s.clients[b.name] = cl
		if b.avatar[0].A != 0 {
			if _, err := cl.BlobPut(c, pb.BlobPurpose_BLOB_PURPOSE_AVATAR, 0, "image/png", avatar(b.avatar[0], b.avatar[1], len(b.name))); err != nil {
				fmt.Fprintf(os.Stderr, "bots: %s: avatar: %v\n", b.name, err)
			}
		}
		if err := cl.JoinChannel(c, s.ids[b.channel]); err != nil {
			cancel()
			return fmt.Errorf("%s: join %s: %w", b.name, b.channel, err)
		}
		if b.mute || b.deaf {
			if err := cl.SetSelf(c, b.mute || b.deaf, b.deaf); err != nil {
				cancel()
				return fmt.Errorf("%s: mute/deafen: %w", b.name, err)
			}
		}
		cancel()
		go keepAlive(cl)
		if b.talking {
			go talk(cl)
		}
	}
	return nil
}

// keepAlive pings on the control stream, as the web client does: the server
// removes a session with no control traffic for a minute (state.IdleTimeout),
// and a scene outlives that while a slower capture (an emulator, a VM) runs.
func keepAlive(cl *neoclient.Client) {
	for {
		select {
		case <-cl.Closed():
			return
		case <-time.After(15 * time.Second):
		}
		c, cancel := ctx()
		_, _ = cl.Ping(c)
		cancel()
	}
}

// watchViewer posts the chat each time the viewer arrives in the stage.
func (s *scene) watchViewer() {
	watcher := s.clients[bots[0].name]
	stageID := s.ids[stage]
	inStage := false
	for {
		select {
		case <-watcher.Closed():
			fmt.Println("bots: the watching session closed")
			return
		case <-time.After(200 * time.Millisecond):
		}
		u := watcher.UserNamed(s.viewer)
		now := u != nil && u.GetChannelId() == stageID
		if now && !inStage && s.auto.Load() {
			fmt.Fprintf(os.Stderr, "bots: %s arrived in %s\n", s.viewer, stage)
			go func() {
				time.Sleep(1500 * time.Millisecond)
				s.postChat()
			}()
		}
		inStage = now
	}
}

// postChat sends the conversation, a line every ~300 ms.
func (s *scene) postChat() {
	s.chatMu.Lock()
	defer s.chatMu.Unlock()
	for _, line := range conversation {
		cl := s.clients[line.from]
		c, cancel := ctx()
		err := cl.Chat(c, line.text, s.ids[stage])
		cancel()
		if err != nil {
			fmt.Printf("bots: chat from %s: %v\n", line.from, err)
			return
		}
		time.Sleep(300 * time.Millisecond)
	}
	fmt.Println("chat: posted")
}

// talk sends 20 ms Opus frames to the current channel until the session
// ends: a quiet vowel babble, never silent, so the talking indicator stays
// lit whenever a screenshot is taken.
func talk(cl *neoclient.Client) {
	codec, err := opusnorm.NewCodec(24000)
	if err != nil {
		fmt.Printf("bots: opus: %v\n", err)
		return
	}
	defer codec.Close()
	v := newVoice()
	var seq uint16
	tick := time.NewTicker(20 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-cl.Closed():
			return
		case <-tick.C:
		}
		pkt, err := codec.Encode(v.frame())
		if err != nil {
			fmt.Printf("bots: opus encode: %v\n", err)
			return
		}
		// ErrNotSynced / ErrWait: no key yet; the frame is dropped, as an
		// encoder's would be.
		if err := cl.SendEncrypted(wire.TargetNormal, seq, pkt, false, nil); err != nil &&
			!errors.Is(err, e2eeclient.ErrWait) && !errors.Is(err, e2eeclient.ErrNotSynced) && !errors.Is(err, neoclient.ErrClosed) {
			fmt.Fprintf(os.Stderr, "bots: voice: %v\n", err)
		}
		seq += 2 // 10 ms units
	}
}

// voice is a crude vowel synthesiser: a glottal pulse train with a gliding
// pitch through three formant resonators, the vowel and loudness changing
// every syllable. At about -30 dBFS it is audible only if turned up.
type voice struct {
	rng        *rand.Rand
	t          int // samples generated
	phase      float64
	pitch      float64
	target     float64
	syllable   int // samples left in this syllable
	length     int
	formants   [3]resonator
	gain, next float64
}

type resonator struct{ a1, a2, b0, y1, y2 float64 }

func (r *resonator) set(freq, bw float64) {
	const fs = 48000.0
	rad := math.Exp(-math.Pi * bw / fs)
	r.a1 = 2 * rad * math.Cos(2*math.Pi*freq/fs)
	r.a2 = -rad * rad
	r.b0 = 1 - rad
}

func (r *resonator) step(x float64) float64 {
	y := r.b0*x + r.a1*r.y1 + r.a2*r.y2
	r.y2, r.y1 = r.y1, y
	return y
}

// Formant frequencies (Hz) of a few vowels.
var vowels = [][3]float64{{730, 1090, 2440}, {530, 1840, 2480}, {270, 2290, 3010}, {570, 840, 2410}, {440, 1020, 2240}, {660, 1720, 2410}}

func newVoice() *voice {
	v := &voice{rng: rand.New(rand.NewPCG(7, 11)), pitch: 190, target: 200}
	v.newSyllable()
	return v
}

func (v *voice) newSyllable() {
	f := vowels[v.rng.IntN(len(vowels))]
	for i := range v.formants {
		v.formants[i].set(f[i], 80+float64(i)*40)
	}
	v.length = 48000 * (120 + v.rng.IntN(200)) / 1000
	v.syllable = v.length
	v.target = 170 + v.rng.Float64()*70
	v.next = 0.5 + v.rng.Float64()*0.5
}

func (v *voice) frame() []int16 {
	out := make([]int16, 960)
	for i := range out {
		if v.syllable == 0 {
			v.newSyllable()
		}
		// Syllable envelope: rise, hold, fall, never below a murmur.
		pos := 1 - float64(v.syllable)/float64(v.length)
		env := 0.25 + 0.75*math.Sin(math.Pi*pos)
		v.gain += (v.next - v.gain) * 0.0005
		v.pitch += (v.target - v.pitch) * 0.0003
		v.phase += v.pitch / 48000
		var src float64
		if v.phase >= 1 {
			v.phase -= 1
			src = 1
		}
		src += (v.rng.Float64() - 0.5) * 0.02
		s := v.formants[0].step(src) + 0.6*v.formants[1].step(src) + 0.3*v.formants[2].step(src)
		x := s * env * v.gain * 0.35
		out[i] = int16(max(-1, min(1, x)) * 32767)
		v.syllable--
		v.t++
	}
	return out
}

// avatar is a 256x256 PNG: a diagonal gradient between a and b with a few
// soft translucent circles, different per seed.
func avatar(a, b color.RGBA, seed int) []byte {
	const n = 256
	img := image.NewRGBA(image.Rect(0, 0, n, n))
	rng := rand.New(rand.NewPCG(uint64(seed), 3))
	type circle struct{ x, y, r, alpha float64 }
	var circles []circle
	for range 4 {
		circles = append(circles, circle{rng.Float64() * n, rng.Float64() * n, 40 + rng.Float64()*90, 0.10 + rng.Float64()*0.15})
	}
	lerp := func(p, q uint8, t float64) float64 { return float64(p) + (float64(q)-float64(p))*t }
	for y := range n {
		for x := range n {
			t := (float64(x) + float64(y)) / (2 * n)
			r, g, bl := lerp(a.R, b.R, t), lerp(a.G, b.G, t), lerp(a.B, b.B, t)
			for _, c := range circles {
				d := math.Hypot(float64(x)-c.x, float64(y)-c.y)
				// Anti-aliased edge over 1.5 px.
				cover := max(0, min(1, (c.r-d)/1.5))
				al := c.alpha * cover
				r, g, bl = r+(255-r)*al, g+(255-g)*al, bl+(255-bl)*al
			}
			img.SetRGBA(x, y, color.RGBA{uint8(r), uint8(g), uint8(bl), 255})
		}
	}
	var buf bytes.Buffer
	_ = png.Encode(&buf, img)
	return buf.Bytes()
}
