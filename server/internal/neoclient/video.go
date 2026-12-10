package neoclient

import (
	"context"
	"errors"
	"fmt"
	"io"
	"testing"
	"time"

	"github.com/quic-go/webtransport-go"

	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// Screen sharing (docs/protocol.md section 9). A client opts in with
// Options.ScreenShare, which advertises the screen-share-v2 capability;
// without it the server never sends it video or share audio.

// maxVideoFrame bounds a received 0x14 frame (the largest
// -max-video-frame-bytes the server accepts).
const maxVideoFrame = 16 << 20

// maxGOPsKept bounds the received GOP history.
const maxGOPsKept = 1024

// VideoGOP is one 0x14 (screen) or 0x15 (camera) stream as received.
type VideoGOP struct {
	Header wire.VideoHeader
	// Camera: the stream was a 0x15.
	Camera bool
	Frames []wire.VideoFrame
	// Done: the stream ended with FIN. Reset is the server's reset code
	// when it was reset (0 otherwise). Neither: still open.
	Done  bool
	Reset uint32
	// Err is a framing error the client found (a contract violation).
	Err error
	At  time.Time
}

// Bytes is the VP9 payload received on the stream.
func (g *VideoGOP) Bytes() int {
	n := 0
	for _, f := range g.Frames {
		n += len(f.Data)
	}
	return n
}

// ShareAudioFrame is one s->c share audio body as received.
type ShareAudioFrame struct {
	wire.ShareAudio
	At     time.Time
	Stream bool // on the 0x13 fallback stream
}

// ShareStart sends ScreenShareStart and returns the share id.
func (c *Client) ShareStart(ctx context.Context, m *pb.ScreenShareStart) (uint32, error) {
	st, err := Call[*pb.ScreenShareStarted](ctx, c, m)
	if err != nil {
		return 0, err
	}
	return st.ShareId, nil
}

// ShareStop sends ScreenShareStop.
func (c *Client) ShareStop(ctx context.Context) error {
	_, err := c.Request(ctx, &pb.ScreenShareStop{})
	return err
}

// ShareUpdate sends ScreenShareUpdate (share audio on or off).
func (c *Client) ShareUpdate(ctx context.Context, hasAudio bool) error {
	_, err := c.Request(ctx, &pb.ScreenShareUpdate{HasAudio: hasAudio})
	return err
}

// Watch subscribes to (on) or unsubscribes from a user's screen share.
func (c *Client) Watch(ctx context.Context, sharer uint32, on bool) error {
	_, err := c.Request(ctx, &pb.ScreenShareWatch{Session: sharer, Watch: on})
	return err
}

// CameraStart sends CameraStart and returns the camera's share id.
func (c *Client) CameraStart(ctx context.Context, m *pb.CameraStart) (uint32, error) {
	st, err := Call[*pb.CameraStarted](ctx, c, m)
	if err != nil {
		return 0, err
	}
	return st.ShareId, nil
}

// CameraStop sends CameraStop.
func (c *Client) CameraStop(ctx context.Context) error {
	_, err := c.Request(ctx, &pb.CameraStop{})
	return err
}

// CameraWatch sends one CameraWatch with subs.
func (c *Client) CameraWatch(ctx context.Context, subs ...*pb.CameraSubscription) error {
	_, err := c.Request(ctx, &pb.CameraWatch{Subscriptions: subs})
	return err
}

// WatchCamera subscribes to (on) or unsubscribes from one user's camera,
// with an optional cap (nil: none).
func (c *Client) WatchCamera(ctx context.Context, user uint32, on bool, vcap *pb.CameraViewCap) error {
	return c.CameraWatch(ctx, &pb.CameraSubscription{Session: user, Watch: on, Cap: vcap})
}

// VideoUp is an open 0x04 or 0x05 stream (one GOP).
type VideoUp struct {
	s sendStream
}

// OpenVideoUp opens a 0x04 stream of layer 0 and writes its header.
func (c *Client) OpenVideoUp(shareID, gop uint32) (*VideoUp, error) {
	return c.OpenVideoUpLayer(shareID, 0, gop)
}

// OpenVideoUpLayer opens a 0x04 stream of a client layer and writes its
// header.
func (c *Client) OpenVideoUpLayer(shareID uint32, layer uint8, gop uint32) (*VideoUp, error) {
	return c.openUp(wire.StreamVideoUp, shareID, layer, gop)
}

// OpenCameraUp opens a 0x05 stream of a camera's client layer and writes
// its header.
func (c *Client) OpenCameraUp(shareID uint32, layer uint8, gop uint32) (*VideoUp, error) {
	return c.openUp(wire.StreamCameraUp, shareID, layer, gop)
}

// SendCameraGOP opens a 0x05 stream of layer, writes frames and ends it
// (FIN).
func (c *Client) SendCameraGOP(shareID uint32, layer uint8, gop uint32, frames ...wire.VideoFrame) (*VideoUp, error) {
	u, err := c.WriteCameraGOP(shareID, layer, gop, frames...)
	if err != nil {
		return u, err
	}
	return u, u.Close()
}

// WriteCameraGOP is SendCameraGOP leaving the stream open.
func (c *Client) WriteCameraGOP(shareID uint32, layer uint8, gop uint32, frames ...wire.VideoFrame) (*VideoUp, error) {
	u, err := c.OpenCameraUp(shareID, layer, gop)
	if err != nil {
		return nil, err
	}
	var b []byte
	for _, f := range frames {
		b = wire.AppendVideoFrame(b, f)
	}
	return u, u.WriteRaw(b)
}

func (c *Client) openUp(kind wire.StreamKind, shareID uint32, layer uint8, gop uint32) (*VideoUp, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	s, err := c.sess.OpenUniStreamSync(ctx)
	if err != nil {
		return nil, err
	}
	hdr := wire.AppendVideoUpHeader([]byte{byte(kind)}, wire.VideoHeader{ShareID: shareID, Layer: layer, GOP: gop})
	if _, err := s.Write(hdr); err != nil {
		return nil, err
	}
	return &VideoUp{s: s}, nil
}

// WriteFrame writes one frame (K from f.Keyframe, T from f.Temporal).
func (u *VideoUp) WriteFrame(f wire.VideoFrame) error {
	_, err := u.s.Write(wire.AppendVideoFrame(nil, f))
	return err
}

// WriteRaw writes bytes unchanged (malformed-input tests).
func (u *VideoUp) WriteRaw(b []byte) error {
	_, err := u.s.Write(b)
	return err
}

// Close ends the GOP (FIN).
func (u *VideoUp) Close() error { return u.s.Close() }

// Abort resets the stream.
func (u *VideoUp) Abort() { u.s.CancelWrite(0) }

// WaitReset waits until the server stops the stream (STOP_SENDING) and
// returns its code. Call it on a stream that is still open: once the
// server has read the FIN, QUIC does not report a STOP_SENDING.
func (u *VideoUp) WaitReset(within time.Duration) (uint32, error) {
	deadline := time.Now().Add(within)
	for {
		_, err := u.s.Write(nil)
		var se *webtransport.StreamError
		if errors.As(err, &se) {
			return uint32(se.ErrorCode), nil
		}
		if time.Now().After(deadline) {
			return 0, fmt.Errorf("neoclient: video stream not reset after %s (last write: %v)", within, err)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// SendVideoGOP opens a 0x04 stream of layer 0, writes frames and ends it
// (FIN). The first frame should be the keyframe (Keyframe set).
func (c *Client) SendVideoGOP(shareID, gop uint32, frames ...wire.VideoFrame) (*VideoUp, error) {
	return c.SendVideoGOPLayer(shareID, 0, gop, frames...)
}

// SendVideoGOPLayer is SendVideoGOP on a client layer.
func (c *Client) SendVideoGOPLayer(shareID uint32, layer uint8, gop uint32, frames ...wire.VideoFrame) (*VideoUp, error) {
	u, err := c.WriteVideoGOPLayer(shareID, layer, gop, frames...)
	if err != nil {
		return u, err
	}
	return u, u.Close()
}

// WriteVideoGOP is SendVideoGOP leaving the stream open (to WaitReset).
func (c *Client) WriteVideoGOP(shareID, gop uint32, frames ...wire.VideoFrame) (*VideoUp, error) {
	return c.WriteVideoGOPLayer(shareID, 0, gop, frames...)
}

// WriteVideoGOPLayer is WriteVideoGOP on a client layer.
func (c *Client) WriteVideoGOPLayer(shareID uint32, layer uint8, gop uint32, frames ...wire.VideoFrame) (*VideoUp, error) {
	u, err := c.OpenVideoUpLayer(shareID, layer, gop)
	if err != nil {
		return nil, err
	}
	var b []byte
	for _, f := range frames {
		b = wire.AppendVideoFrame(b, f)
	}
	return u, u.WriteRaw(b)
}

// readVideoDown serves one 0x14 stream (or 0x15 when camera; kind byte
// consumed).
func (c *Client) readVideoDown(s recvStream, r interface {
	Read([]byte) (int, error)
	ReadByte() (byte, error)
}, camera bool) {
	g := &VideoGOP{At: time.Now(), Camera: camera}
	h, err := wire.ReadVideoDownHeader(r)
	if err != nil {
		var se *webtransport.StreamError
		if !errors.As(err, &se) && !c.isClosed() {
			c.addViolation(fmt.Sprintf("bad 0x14 header: %v", err))
		}
		return
	}
	g.Header = h
	c.mu.Lock()
	if camera && !c.opts.Camera {
		c.violations = append(c.violations, "server sent camera video to a client without camera-v1")
	}
	if !camera && !c.screenShare() {
		c.violations = append(c.violations, "server sent video to a client without screen-share-v2")
	}
	if len(c.video) == maxGOPsKept {
		c.video = append(c.video[:0], c.video[1:]...)
	}
	c.video = append(c.video, g)
	c.notifyLocked()
	c.mu.Unlock()
	for {
		f, err := wire.ReadVideoFrame(r, nil, maxVideoFrame)
		c.mu.Lock()
		switch {
		case err == nil:
			g.Frames = append(g.Frames, f)
		case errors.Is(err, wire.ErrVideoFrameSize), errors.Is(err, wire.ErrVideoFlags):
			g.Err = err
			c.violations = append(c.violations, fmt.Sprintf("bad 0x14 frame: %v", err))
		default:
			var se *webtransport.StreamError
			if errors.As(err, &se) {
				g.Reset = uint32(se.ErrorCode)
			} else if errors.Is(err, io.EOF) {
				g.Done = true
			} else {
				g.Err = err
			}
		}
		c.notifyLocked()
		c.mu.Unlock()
		if err != nil {
			if g.Err != nil {
				s.CancelRead(0)
			}
			return
		}
	}
}

func (c *Client) screenShare() bool { return c.opts.ScreenShare }

// VideoGOPs returns copies of the received 0x14 streams from sender (0 =
// every sender), oldest first.
func (c *Client) VideoGOPs(sender uint32) []VideoGOP {
	c.mu.Lock()
	defer c.mu.Unlock()
	var out []VideoGOP
	for _, g := range c.video {
		if sender == 0 || g.Header.Sender == sender {
			cp := *g
			cp.Frames = append([]wire.VideoFrame(nil), g.Frames...)
			out = append(out, cp)
		}
	}
	return out
}

// WaitVideo waits until cond holds on the received GOPs (all senders).
// cond runs under the client's lock and must not call back into it.
func (c *Client) WaitVideo(within time.Duration, cond func(gops []*VideoGOP) bool) error {
	return c.waitFor(within, func() bool { return cond(c.video) })
}

// AwaitVideo is WaitVideo failing t.
func (c *Client) AwaitVideo(t testing.TB, within time.Duration, what string, cond func(gops []*VideoGOP) bool) {
	t.Helper()
	if err := c.WaitVideo(within, cond); err != nil {
		t.Fatalf("%s: %s: %v", c.opts.Name, what, err)
	}
}

// SendShareAudio sends one c->s share audio body as a datagram (or on the
// 0x03 fallback stream when it does not fit or stream is set).
func (c *Client) SendShareAudio(seq uint16, payload []byte, terminator, stream bool) error {
	body := (&wire.ShareAudio{Seq: seq, Terminator: terminator, Body: payload}).AppendClient(nil)
	if !stream && !c.opts.NoDatagrams && len(body) <= c.maxDatagram() {
		if err := c.sess.SendDatagram(body); err == nil {
			return nil
		}
	}
	return c.sendVoiceStream(body)
}

// ShareAudio returns copies of the share audio bodies received from sender.
func (c *Client) ShareAudio(sender uint32) []ShareAudioFrame {
	c.mu.Lock()
	defer c.mu.Unlock()
	var out []ShareAudioFrame
	for _, f := range c.shareAudio {
		if f.Sender == sender {
			out = append(out, f)
		}
	}
	return out
}

// WaitShareAudio waits until n share audio bodies from sender arrived.
func (c *Client) WaitShareAudio(sender uint32, n int, within time.Duration) error {
	return c.waitFor(within, func() bool {
		k := 0
		for _, f := range c.shareAudio {
			if f.Sender == sender {
				k++
			}
		}
		return k >= n
	})
}

// handleShareAudio records one s->c share audio body. Callers hold c.mu.
func (c *Client) handleShareAudioLocked(b []byte, stream bool) {
	a, err := wire.ParseServerShareAudio(b)
	if err != nil {
		c.badVoice++
		return
	}
	if !c.screenShare() {
		c.violations = append(c.violations, "server sent share audio to a client without screen-share-v2")
	}
	a.Body = append([]byte(nil), a.Body...)
	if len(c.shareAudio) == maxFramesKept {
		c.shareAudio = append(c.shareAudio[:0], c.shareAudio[1:]...)
	}
	c.shareAudio = append(c.shareAudio, ShareAudioFrame{ShareAudio: a, At: time.Now(), Stream: stream})
}
