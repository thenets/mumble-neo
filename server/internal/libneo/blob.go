package libneo

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"sync"
	"sync/atomic"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/thenets/mumble-neo/server/internal/libneo/lnpb"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// Content-addressed blobs (docs/protocol.md section 6), as
// web/src/net/blobs.ts moves them:
//
//	get (stream 0x01): BlobGet{hash} → BlobHeader{code,size,mime} + size bytes + FIN
//	put (stream 0x02): BlobPut{…, sha256} + size bytes + FIN → Result{hash}
//
// At most MaxBlobStreams transfers run at once; the others wait their turn
// (still cancellable). Each reports BLOB events with the id neo_blob_get /
// neo_blob_put returned: a get sends header, progress…, then done (with the
// bytes, checked against the hash) or error; a put sends progress…, then
// done (hash set) or error. done and error are always the last event of a
// transfer and are never dropped; progress is at most every 50 ms (plus the
// start and the end) and may be dropped when the event queue is full. A
// transfer ends with an error when its session does.

const (
	// MaxBlobStreams bounds transfers in flight.
	MaxBlobStreams = 4
	putChunk       = 128 * 1024
	getChunk       = 64 * 1024
	progressEvery  = 50 * time.Millisecond
	// maxBlobGet bounds a download's size (blobs are avatars, comments,
	// attachments: far below this).
	maxBlobGet = 256 << 20
)

type blobs struct {
	mu   sync.Mutex
	m    map[int64]*xfer
	sem  chan struct{}
	next atomic.Int64
	// active / peak count transfers past the semaphore (tests check peak).
	active, peak atomic.Int32
}

func (b *blobs) init() {
	b.m = map[int64]*xfer{}
	b.sem = make(chan struct{}, MaxBlobStreams)
}

type xfer struct {
	id        int64
	s         *session
	ctx       context.Context
	cancel    context.CancelFunc
	cancelled atomic.Bool
	hash      []byte
	mime      string
	size      uint64
}

// blobResultError is the server's refusal.
type blobResultError struct {
	code pb.Code
	msg  string
}

func (e *blobResultError) Error() string {
	if e.msg != "" {
		return fmt.Sprintf("%s: %s", e.code, e.msg)
	}
	return e.code.String()
}

func (c *Client) newXfer(s *session) *xfer {
	ctx, cancel := context.WithCancel(s.ctx)
	x := &xfer{id: c.blobs.next.Add(1), s: s, ctx: ctx, cancel: cancel}
	c.blobs.mu.Lock()
	c.blobs.m[x.id] = x
	c.blobs.mu.Unlock()
	return x
}

// BlobGet starts fetching the blob with this SHA-256; it returns the
// transfer id (> 0) its BlobEvents carry, or an error code (ErrState when
// not connected).
func (c *Client) BlobGet(hash []byte) int64 {
	if len(hash) != 32 {
		return ErrInvalid
	}
	s := c.sess.Load()
	if s == nil || !s.synced.Load() {
		return ErrState
	}
	x := c.newXfer(s)
	x.hash = append([]byte(nil), hash...)
	go c.runXfer(x, x.get)
	return x.id
}

// BlobPut starts uploading data with the metadata in put (an lnpb.BlobPut);
// it returns the transfer id (> 0), or an error code.
func (c *Client) BlobPut(put, data []byte) int64 {
	var p lnpb.BlobPut
	if err := proto.Unmarshal(put, &p); err != nil || len(data) == 0 {
		return ErrInvalid
	}
	s := c.sess.Load()
	if s == nil || !s.synced.Load() {
		return ErrState
	}
	x := c.newXfer(s)
	sum := sha256.Sum256(data)
	x.hash, x.mime, x.size = sum[:], p.GetMime(), uint64(len(data))
	go c.runXfer(x, func(ctx context.Context) error { return x.put(ctx, &p, data) })
	return x.id
}

// BlobCancel cancels a transfer; its last BlobEvent is an error with
// cancelled set. Unknown (or finished) ids fail with ErrInvalid.
func (c *Client) BlobCancel(id int64) int32 {
	if id <= 0 {
		return ErrInvalid
	}
	c.blobs.mu.Lock()
	x := c.blobs.m[id]
	c.blobs.mu.Unlock()
	if x == nil {
		return ErrInvalid
	}
	x.cancelled.Store(true)
	x.cancel()
	return OK
}

func (x *xfer) event() *lnpb.BlobEvent {
	return &lnpb.BlobEvent{Id: x.id, Hash: x.hash, Mime: x.mime, Size: x.size}
}

// runXfer runs one transfer in its turn and posts its last event.
func (c *Client) runXfer(x *xfer, body func(ctx context.Context) error) {
	defer func() {
		c.blobs.mu.Lock()
		delete(c.blobs.m, x.id)
		c.blobs.mu.Unlock()
		x.cancel()
	}()
	var err error
	select {
	case c.blobs.sem <- struct{}{}:
		n := c.blobs.active.Add(1)
		for p := c.blobs.peak.Load(); n > p && !c.blobs.peak.CompareAndSwap(p, n); p = c.blobs.peak.Load() {
		}
		err = body(x.ctx)
		c.blobs.active.Add(-1)
		<-c.blobs.sem
	case <-x.ctx.Done():
		err = x.ctx.Err()
	}
	if err == nil {
		return
	}
	ev := x.event()
	be := &lnpb.BlobError{Message: err.Error()}
	var re *blobResultError
	switch {
	case x.cancelled.Load():
		be.Cancelled, be.Message = true, "cancelled"
	case errors.As(err, &re):
		be.Code, be.Message = re.code, re.msg
	case x.s.ctx.Err() != nil:
		be.Message = "the connection was lost"
	}
	ev.Event = &lnpb.BlobEvent_Error{Error: be}
	c.postWaitMessage(nil, EventBlob, ev)
}

// progress posts throttled progress events.
type progress struct {
	x    *xfer
	c    *Client
	last time.Time
}

func (p *progress) report(done uint64, final bool) {
	now := time.Now()
	if !final && done > 0 && now.Sub(p.last) < progressEvery {
		return
	}
	p.last = now
	ev := p.x.event()
	ev.Event = &lnpb.BlobEvent_Progress{Progress: &lnpb.BlobProgress{Transferred: done}}
	p.c.PostMessage(EventBlob, ev)
}

// stream opens a blob stream that ctx's end resets.
func (x *xfer) stream(ctx context.Context) (biStream, func(), error) {
	str, err := x.s.conn.OpenStreamSync(ctx)
	if err != nil {
		return nil, nil, err
	}
	stop := context.AfterFunc(ctx, func() {
		str.CancelRead(0)
		str.CancelWrite(0)
	})
	return str, func() { stop(); str.CancelRead(0) }, nil
}

func (x *xfer) get(ctx context.Context) error {
	c := x.s.c
	str, done, err := x.stream(ctx)
	if err != nil {
		return err
	}
	defer done()
	b, err := wire.AppendFrame([]byte{byte(wire.StreamBlobGet)}, &pb.BlobGet{Hash: x.hash})
	if err != nil {
		return err
	}
	if _, err := str.Write(b); err != nil {
		return err
	}
	if err := str.Close(); err != nil {
		return err
	}
	r := wire.NewReader(str)
	hdr := &pb.BlobHeader{}
	if err := r.Read(hdr); err != nil {
		return fmt.Errorf("blob header: %w", err)
	}
	if hdr.Code != pb.Code_CODE_OK {
		return &blobResultError{code: hdr.Code}
	}
	if hdr.Size > maxBlobGet {
		return fmt.Errorf("the blob is %d bytes, more than this client accepts", hdr.Size)
	}
	x.mime, x.size = hdr.Mime, hdr.Size
	ev := x.event()
	ev.Event = &lnpb.BlobEvent_Header{Header: &lnpb.BlobHeaderEvent{}}
	c.postWaitMessage(ctx.Done(), EventBlob, ev)

	p := &progress{x: x, c: c}
	p.report(0, false)
	data := make([]byte, hdr.Size)
	for got := uint64(0); got < hdr.Size; {
		end := min(got+getChunk, hdr.Size)
		n, err := io.ReadFull(r.Raw(), data[got:end])
		got += uint64(n)
		x.s.st.bytesRecv.Add(uint64(n))
		if err != nil {
			return fmt.Errorf("blob body: %w", err)
		}
		p.report(got, got == hdr.Size)
	}
	// Exactly size bytes, then FIN.
	var extra [1]byte
	if n, err := r.Raw().Read(extra[:]); n != 0 || !errors.Is(err, io.EOF) {
		return fmt.Errorf("blob stream not closed after %d bytes", hdr.Size)
	}
	if sum := sha256.Sum256(data); string(sum[:]) != string(x.hash) {
		return errors.New("the blob does not match its hash")
	}
	ev = x.event()
	ev.Event = &lnpb.BlobEvent_Done{Done: &lnpb.BlobDone{Data: data}}
	c.postWaitMessage(nil, EventBlob, ev)
	return nil
}

func (x *xfer) put(ctx context.Context, p *lnpb.BlobPut, data []byte) error {
	c := x.s.c
	str, done, err := x.stream(ctx)
	if err != nil {
		return err
	}
	defer done()
	hdr, err := wire.AppendFrame([]byte{byte(wire.StreamBlobPut)}, &pb.BlobPut{
		Purpose: p.GetPurpose(), TargetId: p.GetTargetId(), Size: x.size, Mime: p.GetMime(), Sha256: x.hash,
	})
	if err != nil {
		return err
	}
	// The server may answer from the header alone and stop reading the body
	// (STOP_SENDING): a failed write still leaves its Result to read.
	_, werr := str.Write(hdr)
	pr := &progress{x: x, c: c}
	pr.report(0, false)
	for sent := 0; werr == nil && sent < len(data); {
		end := min(sent+putChunk, len(data))
		var n int
		n, werr = str.Write(data[sent:end])
		sent += n
		x.s.st.bytesSent.Add(uint64(n))
		if werr == nil {
			pr.report(uint64(sent), sent == len(data))
		}
	}
	if werr == nil {
		werr = str.Close()
	}
	res := &pb.Result{}
	if err := wire.NewReader(str).Read(res); err != nil {
		if werr != nil {
			return werr
		}
		return fmt.Errorf("blob put result: %w", err)
	}
	if res.Code != pb.Code_CODE_OK {
		return &blobResultError{code: res.Code, msg: res.Message}
	}
	if len(res.Hash) == 32 {
		x.hash = res.Hash
	}
	ev := x.event()
	ev.Event = &lnpb.BlobEvent_Done{Done: &lnpb.BlobDone{}}
	c.postWaitMessage(nil, EventBlob, ev)
	return nil
}
