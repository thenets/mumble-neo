package cryptstate

import (
	"bytes"
	"crypto/aes"
	"errors"
	"sync"
	"testing"
)

func mustState(t *testing.T, key, eiv, div []byte) *State {
	t.Helper()
	s, err := NewWithKey(key, eiv, div)
	if err != nil {
		t.Fatalf("NewWithKey: %v", err)
	}
	return s
}

// TestEncryptKnownAnswer is grumble's end-to-end packet vector for OCB2-AES128,
// lifted from mumble-voip/grumble pkg/cryptstate. It pins the whole wire format
// -- the nonce byte, the truncated tag and the ciphertext -- in one shot, so a
// mistake anywhere in the framing cannot pass.
//
// 15 bytes of plaintext must become exactly these 19 bytes.
func TestEncryptKnownAnswer(t *testing.T) {
	key := []byte{
		0x96, 0x8b, 0x1b, 0x0c, 0x53, 0x1e, 0x1f, 0x80,
		0xa6, 0x1d, 0xcb, 0x27, 0x94, 0x09, 0x6f, 0x32,
	}
	eiv := []byte{
		0x1e, 0x2a, 0x9b, 0xd0, 0x2d, 0xa6, 0x8e, 0x46,
		0x26, 0x85, 0x83, 0xe9, 0x14, 0x2a, 0xff, 0x2a,
	}
	div := []byte{
		0x73, 0x99, 0x9d, 0xa2, 0x03, 0x70, 0x00, 0x96,
		0xef, 0x55, 0x06, 0x7a, 0x8b, 0xbe, 0x00, 0x07,
	}
	plain := []byte{
		0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08,
		0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f,
	}
	want := []byte{
		0x1f, 0xfc, 0xdd, 0xb4, 0x68, 0x13, 0x68, 0xb7,
		0x92, 0x67, 0xca, 0x2d, 0xba, 0xb7, 0x0d, 0x44,
		0xdf, 0x32, 0xd4,
	}
	wantEIV := []byte{
		0x1f, 0x2a, 0x9b, 0xd0, 0x2d, 0xa6, 0x8e, 0x46,
		0x26, 0x85, 0x83, 0xe9, 0x14, 0x2a, 0xff, 0x2a,
	}

	s := mustState(t, key, eiv, div)
	out := make([]byte, len(plain)+Overhead)
	if err := s.Encrypt(out, plain); err != nil {
		t.Fatalf("Encrypt: %v", err)
	}
	if !bytes.Equal(out, want) {
		t.Errorf("packet = % x, want % x", out, want)
	}
	if !bytes.Equal(s.EncryptNonce(), wantEIV) {
		t.Errorf("encrypt nonce = % x, want % x", s.EncryptNonce(), wantEIV)
	}
}

// TestDecryptKnownAnswer decrypts the same vector in the opposite direction.
func TestDecryptKnownAnswer(t *testing.T) {
	key := []byte{
		0x96, 0x8b, 0x1b, 0x0c, 0x53, 0x1e, 0x1f, 0x80,
		0xa6, 0x1d, 0xcb, 0x27, 0x94, 0x09, 0x6f, 0x32,
	}
	eiv := []byte{
		0x1e, 0x2a, 0x9b, 0xd0, 0x2d, 0xa6, 0x8e, 0x46,
		0x26, 0x85, 0x83, 0xe9, 0x14, 0x2a, 0xff, 0x2a,
	}
	div := []byte{
		0x73, 0x99, 0x9d, 0xa2, 0x03, 0x70, 0x00, 0x96,
		0xef, 0x55, 0x06, 0x7a, 0x8b, 0xbe, 0x00, 0x07,
	}
	crypted := []byte{
		0x1f, 0xfc, 0xdd, 0xb4, 0x68, 0x13, 0x68, 0xb7,
		0x92, 0x67, 0xca, 0x2d, 0xba, 0xb7, 0x0d, 0x44,
		0xdf, 0x32, 0xd4,
	}
	want := []byte{
		0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08,
		0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f,
	}
	wantDIV := []byte{
		0x1f, 0x2a, 0x9b, 0xd0, 0x2d, 0xa6, 0x8e, 0x46,
		0x26, 0x85, 0x83, 0xe9, 0x14, 0x2a, 0xff, 0x2a,
	}

	// The peer's encrypt nonce plays the part of our decrypt nonce.
	s := mustState(t, key, div, eiv)
	out := make([]byte, len(crypted)-Overhead)
	n, err := s.Decrypt(out, crypted)
	if err != nil {
		t.Fatalf("Decrypt: %v", err)
	}
	if n != len(want) {
		t.Fatalf("plaintext length = %d, want %d", n, len(want))
	}
	if !bytes.Equal(out, want) {
		t.Errorf("plaintext = % x, want % x", out, want)
	}
	if !bytes.Equal(s.DecryptNonce(), wantDIV) {
		t.Errorf("decrypt nonce = % x, want % x", s.DecryptNonce(), wantDIV)
	}
}

// TestRoundTripStreams walks a realistic sequence of Opus-sized packets in both
// directions at once, which is what the voice path actually does.
func TestRoundTripStreams(t *testing.T) {
	key := bytes.Repeat([]byte{0x42}, BlockSize)
	eiv := bytes.Repeat([]byte{0x01}, NonceSize)
	div := bytes.Repeat([]byte{0x02}, NonceSize)

	// Each side's decrypt nonce must be the other side's encrypt nonce: alice
	// encrypts with eiv, so bob must decrypt expecting eiv.
	aliceTx := mustState(t, key, eiv, div)
	aliceRx := mustState(t, key, eiv, div)
	bobTx := mustState(t, key, div, eiv)
	bobRx := mustState(t, key, div, eiv)

	for i := 0; i < 200; i++ {
		// 20 ms of Opus at 48 kHz is a few dozen bytes; vary it so a stale
		// buffer would show up.
		frame := make([]byte, 40+i%17)
		for j := range frame {
			frame[j] = byte(i + j)
		}

		pkt := make([]byte, len(frame)+Overhead)
		if err := aliceTx.Encrypt(pkt, frame); err != nil {
			t.Fatalf("alice encrypt %d: %v", i, err)
		}
		got := make([]byte, len(pkt)-Overhead)
		if _, err := bobRx.Decrypt(got, pkt); err != nil {
			t.Fatalf("bob decrypt %d: %v", i, err)
		}
		if !bytes.Equal(got, frame) {
			t.Fatalf("packet %d: alice->bob mismatch", i)
		}

		frame2 := []byte{byte(i), 0xFF, 0x00, 0x7F}
		pkt2 := make([]byte, len(frame2)+Overhead)
		if err := bobTx.Encrypt(pkt2, frame2); err != nil {
			t.Fatalf("bob encrypt %d: %v", i, err)
		}
		got2 := make([]byte, len(pkt2)-Overhead)
		if _, err := aliceRx.Decrypt(got2, pkt2); err != nil {
			t.Fatalf("alice decrypt %d: %v", i, err)
		}
		if !bytes.Equal(got2, frame2) {
			t.Fatalf("packet %d: bob->alice mismatch", i)
		}
	}

	if good, _, _, _, _ := aliceTx.Stats(); good != 0 {
		t.Errorf("encrypt-side good count = %d, want 0 (we only encrypt)", good)
	}
	if good, _, _, _, _ := bobRx.Stats(); good != 200 {
		t.Errorf("bob good = %d, want 200", good)
	}
}

// TestDecryptRejectsReplay confirms a captured packet cannot be replayed, which
// is the entire reason the nonce counter exists.
func TestDecryptRejectsReplay(t *testing.T) {
	key := bytes.Repeat([]byte{0x42}, BlockSize)
	tx := mustState(t, key, bytes.Repeat([]byte{0x01}, NonceSize), bytes.Repeat([]byte{0x02}, NonceSize))
	rx := mustState(t, key, bytes.Repeat([]byte{0x02}, NonceSize), bytes.Repeat([]byte{0x01}, NonceSize))

	frame := []byte("the quick brown fox")
	pkt := make([]byte, len(frame)+Overhead)
	if err := tx.Encrypt(pkt, frame); err != nil {
		t.Fatal(err)
	}

	out := make([]byte, len(pkt)-Overhead)
	if _, err := rx.Decrypt(out, pkt); err != nil {
		t.Fatalf("first delivery rejected: %v", err)
	}
	// Immediately replaying the same packet must fail, and must not corrupt
	// the receiver's nonce state.
	if _, err := rx.Decrypt(out, pkt); !errors.Is(err, ErrReplay) {
		t.Fatalf("replay err = %v, want ErrReplay", err)
	}
	// The next genuine packet must still work.
	next := []byte("and then some more")
	pkt2 := make([]byte, len(next)+Overhead)
	if err := tx.Encrypt(pkt2, next); err != nil {
		t.Fatal(err)
	}
	if _, err := rx.Decrypt(out, pkt2); err != nil {
		t.Fatalf("packet after replay rejected: %v", err)
	}
}

// TestDecryptToleratesLoss covers a gap in the packet sequence.
func TestDecryptToleratesLoss(t *testing.T) {
	key := bytes.Repeat([]byte{0x42}, BlockSize)
	tx := mustState(t, key, bytes.Repeat([]byte{0x01}, NonceSize), bytes.Repeat([]byte{0x02}, NonceSize))
	rx := mustState(t, key, bytes.Repeat([]byte{0x02}, NonceSize), bytes.Repeat([]byte{0x01}, NonceSize))

	// Drop the first three packets on the wire.
	var kept [][]byte
	for i := 0; i < 6; i++ {
		frame := []byte{byte(i), 0xAA, 0xBB}
		pkt := make([]byte, len(frame)+Overhead)
		if err := tx.Encrypt(pkt, frame); err != nil {
			t.Fatal(err)
		}
		if i >= 3 {
			kept = append(kept, pkt)
		}
	}

	out := make([]byte, 64)
	for i, pkt := range kept {
		n, err := rx.Decrypt(out, pkt)
		if err != nil {
			t.Fatalf("packet %d after loss: %v", i, err)
		}
		if !bytes.Equal(out[:n], []byte{byte(i + 3), 0xAA, 0xBB}) {
			t.Fatalf("packet %d: wrong plaintext % x", i, out[:n])
		}
	}
	if _, _, lost, _, _ := rx.Stats(); lost != 3 {
		t.Errorf("lost count = %d, want 3", lost)
	}
}

// TestDecryptToleratesReordering covers a late packet arriving after a newer one.
func TestDecryptToleratesReordering(t *testing.T) {
	key := bytes.Repeat([]byte{0x42}, BlockSize)
	tx := mustState(t, key, bytes.Repeat([]byte{0x01}, NonceSize), bytes.Repeat([]byte{0x02}, NonceSize))
	rx := mustState(t, key, bytes.Repeat([]byte{0x02}, NonceSize), bytes.Repeat([]byte{0x01}, NonceSize))

	var pkts [][]byte
	for i := 0; i < 4; i++ {
		frame := []byte{byte(i), 0xCC}
		pkt := make([]byte, len(frame)+Overhead)
		if err := tx.Encrypt(pkt, frame); err != nil {
			t.Fatal(err)
		}
		pkts = append(pkts, pkt)
	}

	// Deliver 0, 1, 3, then the late 2.
	order := []int{0, 1, 3, 2}
	out := make([]byte, 64)
	for _, idx := range order {
		n, err := rx.Decrypt(out, pkts[idx])
		if err != nil {
			t.Fatalf("packet %d: %v", idx, err)
		}
		if !bytes.Equal(out[:n], []byte{byte(idx), 0xCC}) {
			t.Fatalf("packet %d: wrong plaintext % x", idx, out[:n])
		}
	}
	if _, late, _, _, _ := rx.Stats(); late == 0 {
		t.Error("late count = 0, expected the reordered packet to be counted")
	}
}

// TestDecryptRejectsForeignPacket makes sure a packet from some other source
// cannot poison our nonce state and silence the stream.
func TestDecryptRejectsForeignPacket(t *testing.T) {
	key := bytes.Repeat([]byte{0x42}, BlockSize)
	other := bytes.Repeat([]byte{0x99}, BlockSize)

	rx := mustState(t, key, bytes.Repeat([]byte{0x02}, NonceSize), bytes.Repeat([]byte{0x01}, NonceSize))
	attacker := mustState(t, other, bytes.Repeat([]byte{0x01}, NonceSize), bytes.Repeat([]byte{0x02}, NonceSize))

	// The attacker's nonce byte lands plausibly inside the window but the tag
	// cannot verify, which is the dangerous case: it must be rejected *and*
	// leave our nonce counter untouched.
	frame := []byte("intruder")
	pkt := make([]byte, len(frame)+Overhead)
	if err := attacker.Encrypt(pkt, frame); err != nil {
		t.Fatal(err)
	}
	out := make([]byte, 64)
	if _, err := rx.Decrypt(out, pkt); !errors.Is(err, ErrTagMismatch) {
		t.Fatalf("foreign packet err = %v, want ErrTagMismatch", err)
	}
	// The real peer must still work afterwards.
	tx := mustState(t, key, bytes.Repeat([]byte{0x01}, NonceSize), bytes.Repeat([]byte{0x02}, NonceSize))
	good := []byte("legitimate")
	goodPkt := make([]byte, len(good)+Overhead)
	if err := tx.Encrypt(goodPkt, good); err != nil {
		t.Fatal(err)
	}
	if _, err := rx.Decrypt(out, goodPkt); err != nil {
		t.Fatalf("legitimate packet after a foreign one: %v", err)
	}
}

// TestNonceCounterWraps drives the low nonce byte past 0xff so the carry into
// byte 1 is exercised, which is the part that silently breaks otherwise.
func TestNonceCounterWraps(t *testing.T) {
	key := bytes.Repeat([]byte{0x42}, BlockSize)
	// Low byte one below the wrap.
	eiv := bytes.Repeat([]byte{0x00}, NonceSize)
	eiv[0] = 0xFE
	eiv[1] = 0x00
	tx := mustState(t, key, eiv, bytes.Repeat([]byte{0x02}, NonceSize))
	rx := mustState(t, key, bytes.Repeat([]byte{0x02}, NonceSize), eiv)

	out := make([]byte, 64)
	for i := 0; i < 5; i++ {
		frame := []byte{byte(i)}
		pkt := make([]byte, len(frame)+Overhead)
		if err := tx.Encrypt(pkt, frame); err != nil {
			t.Fatal(err)
		}
		n, err := rx.Decrypt(out, pkt)
		if err != nil {
			t.Fatalf("packet %d across nonce wrap: %v", i, err)
		}
		if out[0] != byte(i) {
			t.Fatalf("packet %d: plaintext % x", i, out[:n])
		}
	}
	if got := tx.EncryptNonce()[0]; got != 0x03 {
		t.Errorf("low nonce byte = %#02x, want 0x03 after wrapping 0xFE,0xFF,0x00,0x01,0x02", got)
	}
}

func TestOverheadIsFourBytes(t *testing.T) {
	if Overhead != aes.BlockSize/4 {
		t.Errorf("Overhead = %d, want 4 (1 nonce byte + 3 tag bytes)", Overhead)
	}
}

// TestConcurrentEncryptNeverReusesANonce is the regression test for a race the
// integration suite found with the race detector.
//
// A live session encrypts from more than one goroutine: the audio path and the
// voice keepalive ping both call Encrypt, and both advance the same counter.
// Unserialised they race on it, and the loser either reuses a nonce the receiver
// has already accepted or skips one. Neither is visible from here -- the packet
// is still encrypted correctly -- but the receiver drops a reused nonce as a
// replay, so the symptom is sporadic missing audio that nothing in the product
// attributes to this.
//
// The assertion is the invariant a monotonic counter has: only the low byte of the
// nonce travels, so it cycles through every value. Across N packets each value must
// appear either floor(N/256) or ceil(N/256) times. A value that appears more often
// than that was reused; one that appears fewer times was skipped.
func TestConcurrentEncryptNeverReusesANonce(t *testing.T) {
	state := mustState(t, make([]byte, BlockSize), make([]byte, NonceSize), make([]byte, NonceSize))

	const (
		workers = 8
		each    = 500
	)
	const total = workers * each

	var mu sync.Mutex
	counts := map[byte]int{}
	var wg sync.WaitGroup

	for w := range workers {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for i := range each {
				src := []byte{byte(worker), byte(i), 0x5A}
				dst := make([]byte, len(src)+Overhead)
				if err := state.Encrypt(dst, src); err != nil {
					t.Errorf("encrypt: %v", err)
					return
				}
				mu.Lock()
				counts[dst[0]]++
				mu.Unlock()
			}
		}(w)
	}
	wg.Wait()

	low, high := total/256, (total+255)/256
	var reused, skipped int
	for value, n := range counts {
		if n > high {
			reused += n - high
			t.Errorf("nonce byte %#x was used %d times, more than the %d a monotonic counter allows",
				value, n, high)
		}
		if n < low {
			skipped += low - n
			t.Errorf("nonce byte %#x was used only %d times, fewer than the %d a monotonic counter allows",
				value, n, low)
		}
	}
	if len(counts) != 256 {
		t.Errorf("only %d of the 256 nonce byte values were used", len(counts))
	}
	if reused == 0 && skipped == 0 {
		t.Logf("%d packets across %d goroutines used every nonce value %d or %d times, never more, never fewer",
			total, workers, low, high)
	}
}
