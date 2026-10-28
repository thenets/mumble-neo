package monitor

// ring keeps the last len(buf) values pushed.
type ring[T any] struct {
	buf  []T
	next int
	full bool
}

func newRing[T any](n int) *ring[T] { return &ring[T]{buf: make([]T, n)} }

func (r *ring[T]) push(v T) {
	r.buf[r.next] = v
	r.next++
	if r.next == len(r.buf) {
		r.next, r.full = 0, true
	}
}

// len is how many values it holds.
func (r *ring[T]) len() int {
	if r.full {
		return len(r.buf)
	}
	return r.next
}

// last returns the n most recent values, oldest first (fewer when it
// holds fewer).
func (r *ring[T]) last(n int) []T {
	n = min(n, r.len())
	out := make([]T, n)
	start := r.next - n
	if start < 0 {
		start += len(r.buf)
	}
	for i := range n {
		out[i] = r.buf[(start+i)%len(r.buf)]
	}
	return out
}

// all returns every value, oldest first.
func (r *ring[T]) all() []T { return r.last(r.len()) }

// newest is the most recent value (zero when empty).
func (r *ring[T]) newest() T {
	var zero T
	if r.len() == 0 {
		return zero
	}
	i := r.next - 1
	if i < 0 {
		i += len(r.buf)
	}
	return r.buf[i]
}

// window is a ring of per-second event deltas.
type window struct{ r *ring[uint64] }

func newWindow(n int) *window { return &window{r: newRing[uint64](n)} }

// sum is the total of the last n deltas.
func (w *window) sum(n int) (s uint64) {
	for _, v := range w.r.last(n) {
		s += v
	}
	return s
}
