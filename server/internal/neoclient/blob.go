package neoclient

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"time"

	"github.com/mumble-neo/server/internal/pb"
	"github.com/mumble-neo/server/internal/wire"
	"github.com/quic-go/webtransport-go"
)

// BlobGet fetches a blob on a 0x01 stream. A non-OK header comes back with
// a *ResultError carrying its code. The bytes are checked against the hash.
func (c *Client) BlobGet(ctx context.Context, hash []byte) (*pb.BlobHeader, []byte, error) {
	ctx, cancel := c.withTimeout(ctx)
	defer cancel()
	s, err := c.sess.OpenStreamSync(ctx)
	if err != nil {
		return nil, nil, err
	}
	defer s.CancelRead(0)
	if dl, ok := ctx.Deadline(); ok {
		_ = s.SetDeadline(dl)
	}
	b, err := wire.AppendFrame([]byte{byte(wire.StreamBlobGet)}, &pb.BlobGet{Hash: hash})
	if err != nil {
		return nil, nil, err
	}
	if _, err := s.Write(b); err != nil {
		return nil, nil, err
	}
	if err := s.Close(); err != nil {
		return nil, nil, err
	}
	r := wire.NewReader(s)
	hdr := &pb.BlobHeader{}
	if err := r.Read(hdr); err != nil {
		return nil, nil, fmt.Errorf("neoclient: blob header: %w", err)
	}
	if hdr.Code != pb.Code_CODE_OK {
		return hdr, nil, &ResultError{Result: &pb.Result{Code: hdr.Code}}
	}
	if hdr.Size > uint64(wire.MaxFrameSize)*64 {
		return hdr, nil, fmt.Errorf("neoclient: blob header claims %d bytes", hdr.Size)
	}
	data := make([]byte, hdr.Size)
	if _, err := io.ReadFull(r.Raw(), data); err != nil {
		return hdr, nil, fmt.Errorf("neoclient: blob body: %w", err)
	}
	// Exactly size bytes, then FIN.
	var extra [1]byte
	if n, err := r.Raw().Read(extra[:]); n != 0 || !errors.Is(err, io.EOF) {
		return hdr, data, fmt.Errorf("neoclient: blob stream not closed after %d bytes (n=%d, err=%v)", hdr.Size, n, err)
	}
	if sum := sha256.Sum256(data); len(hash) == 32 && string(sum[:]) != string(hash) {
		return hdr, data, fmt.Errorf("neoclient: blob content does not match its hash")
	}
	return hdr, data, nil
}

// BlobPut uploads a blob on a 0x02 stream and returns the server's Result
// (hash set on OK); a non-OK Result also comes back as a *ResultError.
func (c *Client) BlobPut(ctx context.Context, purpose pb.BlobPurpose, targetID uint32, mime string, data []byte) (*pb.Result, error) {
	sum := sha256.Sum256(data)
	return c.BlobPutRaw(ctx, &pb.BlobPut{
		Purpose: purpose, TargetId: targetID, Size: uint64(len(data)), Mime: mime, Sha256: sum[:],
	}, data)
}

// BlobPutRaw is BlobPut with a caller-built header, so tests can lie about
// the size or hash.
func (c *Client) BlobPutRaw(ctx context.Context, put *pb.BlobPut, data []byte) (*pb.Result, error) {
	ctx, cancel := c.withTimeout(ctx)
	defer cancel()
	s, err := c.sess.OpenStreamSync(ctx)
	if err != nil {
		return nil, err
	}
	defer s.CancelRead(0)
	if dl, ok := ctx.Deadline(); ok {
		_ = s.SetDeadline(dl)
	}
	b, err := wire.AppendFrame([]byte{byte(wire.StreamBlobPut)}, put)
	if err != nil {
		return nil, err
	}
	// The server may answer from the header alone and stop reading the
	// body (STOP_SENDING): a failed write still leaves its Result to read.
	_, werr := s.Write(append(b, data...))
	if werr == nil {
		werr = s.Close()
	}
	res := &pb.Result{}
	if err := wire.NewReader(s).Read(res); err != nil {
		if werr != nil {
			return nil, werr
		}
		return nil, fmt.Errorf("neoclient: blob put result: %w", err)
	}
	if res.Code != pb.Code_CODE_OK {
		return res, &ResultError{Result: res}
	}
	return res, nil
}

// BlobUpload is an upload stream whose body the caller writes itself (tests
// of slow, partial or refused uploads).
type BlobUpload struct {
	s *webtransport.Stream
}

// BlobPutOpen opens a 0x02 stream and writes the kind byte and put.
func (c *Client) BlobPutOpen(ctx context.Context, put *pb.BlobPut) (*BlobUpload, error) {
	s, err := c.sess.OpenStreamSync(ctx)
	if err != nil {
		return nil, err
	}
	b, err := wire.AppendFrame([]byte{byte(wire.StreamBlobPut)}, put)
	if err != nil {
		return nil, err
	}
	if _, err := s.Write(b); err != nil {
		return nil, err
	}
	return &BlobUpload{s: s}, nil
}

// Write sends body bytes.
func (u *BlobUpload) Write(p []byte) (int, error) { return u.s.Write(p) }

// Finish sends the FIN.
func (u *BlobUpload) Finish() error { return u.s.Close() }

// Result waits up to within for the server's Result (any code). The stream
// is released afterwards.
func (u *BlobUpload) Result(within time.Duration) (*pb.Result, error) {
	defer u.s.CancelRead(0)
	defer u.s.CancelWrite(0)
	_ = u.s.SetReadDeadline(time.Now().Add(within))
	res := &pb.Result{}
	if err := wire.NewReader(u.s).Read(res); err != nil {
		return nil, fmt.Errorf("neoclient: blob put result: %w", err)
	}
	return res, nil
}

func (c *Client) withTimeout(ctx context.Context) (context.Context, context.CancelFunc) {
	if _, ok := ctx.Deadline(); ok {
		return context.WithCancel(ctx)
	}
	d := c.opts.RequestTimeout
	if d == 0 {
		d = 10 * time.Second
	}
	return context.WithTimeout(ctx, d)
}
