package session

import (
	"sync"
	"sync/atomic"
	"time"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/ratelimit"
	"github.com/thenets/mumble-neo/server/internal/store"
)

// Upload throughput floor: after uploadGrace, every uploadCheckEvery must
// bring at least uploadMinRate bytes/s, or the upload is aborted.
const (
	uploadGrace      = 10 * time.Second
	uploadCheckEvery = 5 * time.Second
	uploadMinRate    = 8 << 10
)

// uploadPacing is the throughput floor in effect (Options can override it).
type uploadPacing struct {
	grace, every time.Duration
	minRate      int
}

func (m *Manager) uploadPacing() uploadPacing {
	p := uploadPacing{grace: uploadGrace, every: uploadCheckEvery, minRate: uploadMinRate}
	if m.opts.UploadGrace > 0 {
		p.grace = m.opts.UploadGrace
	}
	if m.opts.UploadCheckEvery > 0 {
		p.every = m.opts.UploadCheckEvery
	}
	if m.opts.UploadMinRate > 0 {
		p.minRate = m.opts.UploadMinRate
	}
	return p
}

// uploadQuota is one session's blob upload byte bucket
// (-blob-upload-bytes-per-minute). Its burst is at least the largest blob
// limit, so any single allowed upload can pass on a full bucket; it follows
// the blob limits when an admin changes them (ServerConfigSet).
type uploadQuota struct {
	mu    sync.Mutex
	b     *ratelimit.Bucket // nil = unlimited
	burst int
}

func newUploadQuota(cfg *config.Config) *uploadQuota {
	q := &uploadQuota{}
	if per := cfg.BlobUploadBytesPerMinute; per > 0 {
		q.burst = quotaBurst(cfg)
		q.b = ratelimit.New(float64(per)/60, q.burst)
	}
	return q
}

func quotaBurst(cfg *config.Config) int {
	return int(max(cfg.BlobUploadBytesPerMinute, cfg.MaxBlobBytes()))
}

// allow takes n bytes from the bucket if they are available, under cfg
// (the configuration in effect).
func (q *uploadQuota) allow(n uint64, cfg *config.Config) bool {
	if q == nil || q.b == nil {
		return true
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	now := time.Now()
	if burst := quotaBurst(cfg); burst != q.burst {
		q.burst = burst
		q.b.SetLimit(now, float64(cfg.BlobUploadBytesPerMinute)/60, burst)
	}
	return q.b.AllowN(now, int(n))
}

// blobLimits holds the Manager's server-wide upload state.
type blobLimits struct {
	// inFlight is the declared size of every upload being received.
	inFlight atomic.Int64

	hashMu sync.Mutex
	hashes map[model.Hash]*hashLock
}

const (
	pendingBlobAge   = 5 * time.Minute
	pendingBlobBytes = 64 << 20
	pendingBlobCount = 4096
)

// uploadLimits reserves most of a bounded store for referenced content, with
// enough space in the pending pool for one maximally sized allowed upload.
// Uploads that install an avatar or a long text immediately are bounded by
// the in-flight quota until the actor has applied them.
func uploadLimits(cfg *config.Config, now time.Time, pending bool) store.BlobUploadLimits {
	limits := store.BlobUploadLimits{Now: now, Expires: now.Add(pendingBlobAge), MaxBytes: cfg.BlobStoreMaxBytes}
	if pending {
		limits.PendingBytes = pendingBlobBytes
		if limits.MaxBytes > 0 {
			limits.PendingBytes = min(limits.PendingBytes, limits.MaxBytes/4)
			largestProfile := max(cfg.MaxAvatarBytes, cfg.MaxCommentLength)
			limits.ReserveBytes = min(limits.MaxBytes/8, uint64(largestProfile))
		}
		largest := max(cfg.MaxAttachmentBytes, min(cfg.InlineTextThreshold, cfg.MaxCommentLength))
		limits.PendingBytes = max(limits.PendingBytes, uint64(largest), 1)
		limits.PendingCount = pendingBlobCount
	}
	return limits
}

type hashLock struct {
	mu   sync.Mutex
	refs int
}

// reserve adds n to the in-flight bytes unless that would pass limit (0 =
// unlimited).
func (l *blobLimits) reserve(n, limit uint64) bool {
	for {
		cur := l.inFlight.Load()
		if limit > 0 && uint64(cur)+n > limit {
			return false
		}
		if l.inFlight.CompareAndSwap(cur, cur+int64(n)) {
			return true
		}
	}
}

func (l *blobLimits) release(n uint64) { l.inFlight.Add(-int64(n)) }

// lockHash serialises uploads of the same content from store to the
// actor's answer, so one upload's cleanup of a refused fresh blob never
// deletes content another upload of the same hash relies on. It returns
// the unlock function.
func (l *blobLimits) lockHash(h model.Hash) func() {
	l.hashMu.Lock()
	if l.hashes == nil {
		l.hashes = map[model.Hash]*hashLock{}
	}
	hl := l.hashes[h]
	if hl == nil {
		hl = &hashLock{}
		l.hashes[h] = hl
	}
	hl.refs++
	l.hashMu.Unlock()
	hl.mu.Lock()
	return func() {
		hl.mu.Unlock()
		l.hashMu.Lock()
		if hl.refs--; hl.refs == 0 {
			delete(l.hashes, h)
		}
		l.hashMu.Unlock()
	}
}
