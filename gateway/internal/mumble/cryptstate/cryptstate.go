// Package cryptstate implements Mumble's UDP packet encryption: AES-128 in OCB2
// mode with a per-packet nonce derived from an incrementing IV.
//
// # Packet format
//
// Each datagram is
//
//	byte 0     low byte of the encrypting side's nonce counter
//	bytes 1-3  first three bytes of the OCB2 authentication tag
//	bytes 4-   OCB2 ciphertext of the payload
//
// so the overhead is four bytes. Only the low byte of the nonce travels in the
// clear; the receiver reconstructs the full 16-byte nonce from its own copy of
// the counter, which is why the counters must be kept in step. That is also
// where packet loss and reordering are detected.
//
// murmur hardcodes this mode (ServerUser.cpp constructs a CryptStateOCB2
// unconditionally), so there is nothing to negotiate: a 1.5-era server will not
// accept anything else.
package cryptstate

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/subtle"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"time"

	"github.com/mumble-neo/gateway/internal/mumble/cryptstate/ocb2"
)

const (
	// BlockSize is the AES block size.
	BlockSize = 16
	// NonceSize is the full nonce size.
	NonceSize = 16
	// TagBytes is how much of the OCB2 tag travels on the wire. Mumble
	// truncates to three; that is the format, not a shortcut.
	TagBytes = 3
	// Overhead is the per-packet size cost: one nonce byte plus the tag.
	Overhead = 1 + TagBytes
)

var (
	// ErrShortPacket means the datagram is too small to contain a header.
	ErrShortPacket = errors.New("cryptstate: packet shorter than the 4 byte header")
	// ErrTagMismatch means authentication failed: wrong key, wrong nonce
	// (that is, out of step or replayed), or corrupted in flight.
	ErrTagMismatch = errors.New("cryptstate: authentication tag mismatch")
	// ErrUnusableIV means the packet's nonce byte is too far from what we
	// expect to be a plausible gap, so we will not even attempt decryption.
	ErrUnusableIV = errors.New("cryptstate: no plausible nonce for this packet")
	// ErrReplay means this nonce has already been accepted.
	ErrReplay = errors.New("cryptstate: replayed packet")
)

// State encrypts and decrypts Mumble UDP packets.
//
// It is safe for concurrent use, with one lock per direction. The two directions
// genuinely do not contend -- encryption touches only the encrypt nonce and
// decryption only the decrypt nonce and the replay history -- so splitting the
// lock keeps a full-duplex session from serialising its send and receive halves.
//
// The encrypt lock is not optional, though. A session encrypts from more than one
// goroutine: the audio path and the voice keepalive ping both call Encrypt, and
// both advance the same counter. Unserialised, two of them read-modify-write one
// array element, and the loser's nonce is reused or skipped. Neither shows up as
// an error here -- the packet is encrypted perfectly -- but the receiver sees a
// nonce it has already accepted and drops the frame as a replay. The symptom is
// sporadic missing audio under load, which is very hard to attribute.
type State struct {
	block cipher.Block

	// encMu guards encryptIV. See above for why it exists.
	encMu     sync.Mutex
	encryptIV [NonceSize]byte

	// decMu guards decryptIV, decryptHistory and historyValid, which have to move
	// together because a nonce change invalidates the history.
	decMu          sync.Mutex
	decryptIV      [NonceSize]byte
	decryptHistory [256]byte
	historyValid   bool

	good, late, lost, resync uint32
	lastGood                 atomic.Int64
}

// New builds a State with a fresh random key and nonces. It is what a client
// does before the CryptSetup exchange.
func New() (*State, error) {
	var key [BlockSize]byte
	if _, err := rand.Read(key[:]); err != nil {
		return nil, fmt.Errorf("cryptstate: read key: %w", err)
	}
	var eiv, div [NonceSize]byte
	if _, err := rand.Read(eiv[:]); err != nil {
		return nil, fmt.Errorf("cryptstate: read encrypt nonce: %w", err)
	}
	if _, err := rand.Read(div[:]); err != nil {
		return nil, fmt.Errorf("cryptstate: read decrypt nonce: %w", err)
	}
	return NewWithKey(key[:], eiv[:], div[:])
}

// NewWithKey builds a State from explicit material, as the CryptSetup exchange
// provides.
func NewWithKey(key, encryptIV, decryptIV []byte) (*State, error) {
	if len(key) != BlockSize {
		return nil, fmt.Errorf("cryptstate: key must be %d bytes, got %d", BlockSize, len(key))
	}
	if len(encryptIV) != NonceSize {
		return nil, fmt.Errorf("cryptstate: encrypt nonce must be %d bytes, got %d", NonceSize, len(encryptIV))
	}
	if len(decryptIV) != NonceSize {
		return nil, fmt.Errorf("cryptstate: decrypt nonce must be %d bytes, got %d", NonceSize, len(decryptIV))
	}

	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, fmt.Errorf("cryptstate: %w", err)
	}

	s := &State{block: block}
	copy(s.encryptIV[:], encryptIV)
	copy(s.decryptIV[:], decryptIV)
	return s, nil
}

// SetDecryptNonce replaces the nonce we expect the peer's packets to use. The
// server asks for this when it decides our packets are failing to decrypt.
func (s *State) SetDecryptNonce(nonce []byte) error {
	if len(nonce) != NonceSize {
		return fmt.Errorf("cryptstate: decrypt nonce must be %d bytes, got %d", NonceSize, len(nonce))
	}
	s.decMu.Lock()
	defer s.decMu.Unlock()
	copy(s.decryptIV[:], nonce)
	s.historyValid = false
	return nil
}

// EncryptNonce returns a copy of the nonce we encrypt with.
func (s *State) EncryptNonce() []byte {
	out := make([]byte, NonceSize)
	s.encMu.Lock()
	defer s.encMu.Unlock()
	copy(out, s.encryptIV[:])
	return out
}

// DecryptNonce returns a copy of the nonce we expect from the peer.
func (s *State) DecryptNonce() []byte {
	out := make([]byte, NonceSize)
	s.decMu.Lock()
	defer s.decMu.Unlock()
	copy(out, s.decryptIV[:])
	return out
}

// Stats reports the packet counters we publish to the server in Ping messages.
func (s *State) Stats() (good, late, lost, resync uint32, lastGood time.Time) {
	return atomic.LoadUint32(&s.good), atomic.LoadUint32(&s.late),
		atomic.LoadUint32(&s.lost), atomic.LoadUint32(&s.resync),
		time.Unix(s.lastGood.Load(), 0)
}

// Encrypt writes src to dst, which must be at least len(src)+Overhead bytes.
func (s *State) Encrypt(dst, src []byte) error {
	if len(dst) < len(src)+Overhead {
		return fmt.Errorf("cryptstate: destination needs %d bytes, got %d", len(src)+Overhead, len(dst))
	}

	// Advance the nonce counter, least significant byte first, and remember
	// only its low byte on the wire.
	//
	// Held across the encryption too, not just the increment: the nonce is the
	// input to OCB2, so releasing it between the bump and the cipher call would
	// let another goroutine change it mid-packet and produce a frame encrypted
	// under a nonce its header does not claim.
	s.encMu.Lock()
	defer s.encMu.Unlock()

	for i := 0; i < NonceSize; i++ {
		s.encryptIV[i]++
		if s.encryptIV[i] != 0 {
			break
		}
	}

	var tag [ocb2.TagSize]byte
	ocb2.Encrypt(s.block, dst[Overhead:], src, s.encryptIV[:], tag[:], true)

	dst[0] = s.encryptIV[0]
	copy(dst[1:Overhead], tag[:TagBytes])
	return nil
}

// Decrypt authenticates and decrypts src into dst, returning the plaintext
// length. dst must be at least len(src)-Overhead bytes.
//
// Nonce reconstruction is the subtle part: only one byte of the nonce is
// visible, so we infer the rest from how far the counter has advanced. A
// counter that jumps implausibly far is refused rather than decrypted, since
// attempting it would only burn a nonce value and confuse the real one.
func (s *State) Decrypt(dst, src []byte) (int, error) {
	if len(src) < Overhead {
		return 0, ErrShortPacket
	}
	if len(dst) < len(src)-Overhead {
		return 0, fmt.Errorf("cryptstate: destination needs %d bytes, got %d", len(src)-Overhead, len(dst))
	}

	// Held for the whole operation: the nonce is rolled forward speculatively and
	// rolled back on any failure, so the counter, the history and the validity
	// flag have to move together or the state ends up describing a nonce we did
	// not accept.
	s.decMu.Lock()
	defer s.decMu.Unlock()

	nonceByte := src[0]
	tag := src[1:Overhead]
	body := src[Overhead:]

	saved := s.decryptIV

	late, lost, restore, err := s.stepDecryptIV(nonceByte)
	if err != nil {
		return 0, err
	}

	if s.historyValid && s.decryptHistory[s.decryptIV[0]] == s.decryptIV[1] {
		s.decryptIV = saved
		return 0, ErrReplay
	}

	if !ocb2.Decrypt(s.block, dst[:len(body)], body, s.decryptIV[:], tag, true) {
		s.decryptIV = saved
		return 0, ErrTagMismatch
	}

	s.decryptHistory[s.decryptIV[0]] = s.decryptIV[1]
	s.historyValid = true

	// A late packet must not rewind our idea of where the counter is.
	if restore {
		s.decryptIV = saved
	}

	atomic.AddUint32(&s.good, 1)
	s.lastGood.Store(time.Now().Unix())
	switch {
	case late > 0:
		atomic.AddUint32(&s.late, uint32(late))
	case late < 0:
		atomic.AddUint32(&s.late, ^uint32(-late-1))
	}
	switch {
	case lost > 0:
		atomic.AddUint32(&s.lost, uint32(lost))
	case lost < 0:
		atomic.AddUint32(&s.lost, ^uint32(-lost-1))
	}

	return len(body), nil
}

// maxPlausibleGap bounds how far the nonce counter may appear to jump before we
// conclude we are not talking to the peer we think we are. Real gaps are packet
// loss: a few, occasionally a burst. 100 leaves generous headroom while still
// catching a genuinely foreign packet source.
const maxPlausibleGap = 100

// stepDecryptIV moves the decrypt nonce forward to the one nonceByte implies.
//
// The counter increments once per packet, so an in-order packet is always +1.
// Everything else is either a small gap (loss), a small negative move
// (reordering), or nonsense.
//
// It returns late and lost as signed counters for the Ping stats: late is how
// many reordered packets we accepted, lost how many we infer went missing. A
// negative value subtracts.
func (s *State) stepDecryptIV(nonceByte byte) (late, lost int, restore bool, err error) {
	if byte(s.decryptIV[0]+1) == nonceByte {
		// In order. The carry only matters when the low byte wrapped.
		if nonceByte < s.decryptIV[0] {
			incNonceTail(s.decryptIV[:])
		}
		s.decryptIV[0] = nonceByte
		return 0, 0, false, nil
	}

	// Signed distance, treating the byte as circular.
	diff := int(nonceByte) - int(s.decryptIV[0])
	if diff > 128 {
		diff -= 256
	} else if diff < -128 {
		diff += 256
	}

	switch {
	case diff == 0:
		// The nonce counter is exactly where we already are, so this counter
		// value has been consumed. That is a replay, not a lost packet.
		return 0, 0, false, ErrReplay

	case nonceByte < s.decryptIV[0] && diff < 0 && -diff <= maxPlausibleGap:
		// Arrived late, no wraparound: an earlier packet we had not seen.
		late, lost = 1, -1
		s.decryptIV[0] = nonceByte
		restore = true

	case nonceByte > s.decryptIV[0] && diff < 0 && -diff <= maxPlausibleGap:
		// Arrived late after the counter wrapped: we were at 0x02 and this is
		// 0xff from the previous round.
		late, lost = 1, -1
		s.decryptIV[0] = nonceByte
		decNonceTail(s.decryptIV[:])
		restore = true

	case nonceByte > s.decryptIV[0] && diff > 0 && diff <= maxPlausibleGap:
		// Lost some packets.
		lost = diff - 1
		s.decryptIV[0] = nonceByte

	case nonceByte < s.decryptIV[0] && diff > 0 && diff <= maxPlausibleGap:
		// Lost some packets and the counter wrapped.
		lost = 256 - int(s.decryptIV[0]) + int(nonceByte) - 1
		s.decryptIV[0] = nonceByte
		incNonceTail(s.decryptIV[:])

	default:
		return 0, 0, false, ErrUnusableIV
	}
	return late, lost, restore, nil
}

// incNonceTail adds one to the nonce starting at byte 1, propagating carry.
func incNonceTail(nonce []byte) {
	for i := 1; i < len(nonce); i++ {
		nonce[i]++
		if nonce[i] != 0 {
			return
		}
	}
}

// decNonceTail subtracts one from the nonce starting at byte 1, propagating
// borrow.
func decNonceTail(nonce []byte) {
	for i := 1; i < len(nonce); i++ {
		nonce[i]--
		if nonce[i] != 0xFF {
			return
		}
	}
}

// tagEqual is kept separate so the comparison of the truncated tag is easy to
// audit; subtle.ConstantTimeCompare wants equal lengths.
func tagEqual(a, b []byte) bool {
	return subtle.ConstantTimeCompare(a, b) == 1
}
