// Ported from Mumble's src/crypto/CryptStateOCB2.cpp
// (https://github.com/mumble-voip/mumble):
// Copyright The Mumble Developers. All rights reserved.
// Used under the BSD 3-Clause licence, whose text is in proto/mumble/LICENSE.

// Package cryptstate is Mumble's UDP encryption, OCB2-AES128, ported from
// upstream src/crypto/CryptStateOCB2.cpp (master) so that it interoperates
// byte for byte with Mumble clients and murmur:
//
//   - packet = [ivbyte][tag 3 bytes][ciphertext], 4 bytes of overhead, where
//     ivbyte is the low byte of the 128-bit IV (a little-endian counter)
//     and the tag is the first three bytes of the OCB2 tag;
//   - the receiver rebuilds the full IV from ivbyte, accepting packets up to
//     29 behind (late) and any distance ahead (lost), refusing replays with
//     a 256-entry history, and counting good, late and lost packets;
//   - the counter-measure Mumble added in 1.3.1/1.4 against the 2019 OCB2
//     attack (https://eprint.iacr.org/2019/311, section 9): the encrypter
//     flips one bit of a plaintext whose second-to-last block is all zero but
//     for its last byte, and the decrypter refuses a last block equal to
//     delta in all but its last byte.
//
// OCB2 is a weak mode; Mumble keeps it with these mitigations, and so must
// anything that wants to talk to Mumble.
//
// # Who holds which IV
//
// One key, two IVs. Each side encrypts with its encrypt IV and decrypts with
// its decrypt IV, and each side's encrypt IV is the other's decrypt IV. In
// CryptSetup (upstream Server::msgAuthenticate and MainWindow::msgCryptSetup)
// the server sends:
//
//	key          = the key
//	server_nonce = the server's encrypt IV (= the client's decrypt IV)
//	client_nonce = the server's decrypt IV (= the client's encrypt IV)
//
// so a server calls New and sends Key, EncryptIV as server_nonce and
// DecryptIV as client_nonce, and a client calls
// SetKey(key, client_nonce, server_nonce).
//
// Resync, when decryption keeps failing (the IVs drifted apart):
//
//   - client asks: it sends an empty CryptSetup; the server answers with
//     server_nonce = its EncryptIV; the client calls SetDecryptIV with it
//     (and counts Resync).
//   - server asks: it sends an empty CryptSetup; the client answers with
//     client_nonce = its EncryptIV; the server calls SetDecryptIV with it
//     (and counts Resync).
//
// Both sides only ask after 5 s without a good packet, at most every 5 s.
//
// A CryptState is not safe for concurrent use; callers that encrypt and
// decrypt from different goroutines must lock around it.
package cryptstate

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/subtle"
	"errors"
	"fmt"
	"time"
)

// Sizes.
const (
	// KeySize is the AES-128 key length.
	KeySize = 16
	// BlockSize is the AES block and IV length.
	BlockSize = aes.BlockSize
	// Overhead is how much longer a packet is than its plaintext.
	Overhead = 4
)

// Errors returned by Decrypt. All mean "drop the packet".
var (
	// ErrShort is a packet shorter than Overhead.
	ErrShort = errors.New("cryptstate: packet too short")
	// ErrReplay is a packet whose IV was already used, or too far behind.
	ErrReplay = errors.New("cryptstate: replayed or too late")
	// ErrAuth is a packet that fails authentication.
	ErrAuth = errors.New("cryptstate: authentication failed")
	// ErrNoKey is Encrypt or Decrypt before a key is set.
	ErrNoKey = errors.New("cryptstate: no key")
)

// CryptState is one side's OCB2-AES128 state for a connection: the key, both
// IVs, the replay history and the packet statistics.
type CryptState struct {
	key       [KeySize]byte
	encryptIV [BlockSize]byte
	decryptIV [BlockSize]byte
	// decryptHistory[b] is byte 1 of the last accepted IV whose byte 0 is b,
	// valid only where decryptSeen[b] is set. Upstream keeps the history alone,
	// zeroed, so "never seen" reads as "seen with byte 1 = 0": with a decrypt IV
	// whose byte 1 is 0 (1 in 256), the first packet after a gap looked like a
	// replay, and so did every later one until byte 0 wrapped.
	decryptHistory [256]byte
	decryptSeen    [256]bool
	block          cipher.Block

	// Good counts packets decrypted, Late those that arrived after a later
	// one, Lost the gaps in the IV sequence (minus late arrivals that filled
	// them). Resync is maintained by the caller: increment it when a
	// CryptSetup resets the decrypt IV. These are the numbers Mumble's Ping
	// and UserStats report.
	Good, Late, Lost, Resync uint32
	// LastGood is when the last packet was decrypted (zero before any).
	LastGood time.Time
}

// New returns a state with a random key and random IVs (upstream genKey),
// as a server creates for each connection.
func New() (*CryptState, error) {
	var key, eiv, div [BlockSize]byte
	for _, b := range [][]byte{key[:], eiv[:], div[:]} {
		if _, err := rand.Read(b); err != nil {
			return nil, err
		}
	}
	c := new(CryptState)
	if err := c.SetKey(key[:], eiv[:], div[:]); err != nil {
		return nil, err
	}
	return c, nil
}

// SetKey sets the key and both IVs, as a client does from CryptSetup (see
// the package doc for which nonce is which). The replay history and the
// statistics are kept, as upstream.
func (c *CryptState) SetKey(key, encryptIV, decryptIV []byte) error {
	if len(key) != KeySize || len(encryptIV) != BlockSize || len(decryptIV) != BlockSize {
		return fmt.Errorf("cryptstate: key and IVs must be %d bytes", KeySize)
	}
	b, err := aes.NewCipher(key)
	if err != nil {
		return err
	}
	copy(c.key[:], key)
	copy(c.encryptIV[:], encryptIV)
	copy(c.decryptIV[:], decryptIV)
	c.block = b
	return nil
}

// Valid reports whether a key is set.
func (c *CryptState) Valid() bool { return c.block != nil }

// Key returns a copy of the key.
func (c *CryptState) Key() []byte { return clone(c.key[:]) }

// EncryptIV returns a copy of the current encrypt IV.
func (c *CryptState) EncryptIV() []byte { return clone(c.encryptIV[:]) }

// DecryptIV returns a copy of the current decrypt IV.
func (c *CryptState) DecryptIV() []byte { return clone(c.decryptIV[:]) }

// SetEncryptIV replaces the encrypt IV.
func (c *CryptState) SetEncryptIV(iv []byte) error {
	if len(iv) != BlockSize {
		return fmt.Errorf("cryptstate: IV must be %d bytes", BlockSize)
	}
	copy(c.encryptIV[:], iv)
	return nil
}

// SetDecryptIV replaces the decrypt IV: the resync step, with the nonce the
// other side sent in CryptSetup. It does not count Resync.
func (c *CryptState) SetDecryptIV(iv []byte) error {
	if len(iv) != BlockSize {
		return fmt.Errorf("cryptstate: IV must be %d bytes", BlockSize)
	}
	copy(c.decryptIV[:], iv)
	return nil
}

func clone(b []byte) []byte { return append([]byte(nil), b...) }

// Encrypt advances the encrypt IV and appends the packet for plain
// (len(plain)+Overhead bytes) to dst. dst and plain must not overlap. It
// panics without a key (a programming error).
func (c *CryptState) Encrypt(dst, plain []byte) []byte {
	if c.block == nil {
		panic(ErrNoKey)
	}
	for i := range c.encryptIV {
		c.encryptIV[i]++
		if c.encryptIV[i] != 0 {
			break
		}
	}
	start := len(dst)
	dst = append(dst, make([]byte, Overhead+len(plain))...)
	out := dst[start:]
	var tag [BlockSize]byte
	c.ocbEncrypt(out[Overhead:], plain, &c.encryptIV, &tag, true)
	out[0] = c.encryptIV[0]
	copy(out[1:4], tag[:3])
	return dst
}

// Decrypt authenticates and decrypts packet, appending the plaintext to dst,
// and updates the decrypt IV, the replay history and the statistics. On
// error dst is returned unchanged and so is the state: a rejected packet
// leaves no trace. dst and packet must not overlap.
func (c *CryptState) Decrypt(dst, packet []byte) ([]byte, error) {
	if c.block == nil {
		return dst, ErrNoKey
	}
	if len(packet) < Overhead {
		return dst, ErrShort
	}
	saveIV := c.decryptIV
	ivbyte := packet[0]
	restore := false
	lost, late := 0, 0

	div := &c.decryptIV
	if div[0]+1 == ivbyte {
		// In order, as expected.
		if ivbyte > div[0] {
			div[0] = ivbyte
		} else if ivbyte < div[0] {
			div[0] = ivbyte
			for i := 1; i < BlockSize; i++ {
				div[i]++
				if div[i] != 0 {
					break
				}
			}
		} else {
			return dst, ErrReplay
		}
	} else {
		// Out of order, or a repeat.
		diff := int(ivbyte) - int(div[0])
		if diff > 128 {
			diff -= 256
		} else if diff < -128 {
			diff += 256
		}
		switch {
		case ivbyte < div[0] && diff > -30 && diff < 0:
			// Late packet, no wraparound.
			late, lost = 1, -1
			div[0] = ivbyte
			restore = true
		case ivbyte > div[0] && diff > -30 && diff < 0:
			// Late packet from before a wraparound: last was 0x02, here
			// comes 0xff.
			late, lost = 1, -1
			div[0] = ivbyte
			for i := 1; i < BlockSize; i++ {
				div[i]--
				if div[i] != 0xff {
					break
				}
			}
			restore = true
		case ivbyte > div[0] && diff > 0:
			// Lost a few packets, otherwise fine.
			lost = int(ivbyte) - int(div[0]) - 1
			div[0] = ivbyte
		case ivbyte < div[0] && diff > 0:
			// Lost a few packets and wrapped around.
			lost = 256 - int(div[0]) + int(ivbyte) - 1
			div[0] = ivbyte
			for i := 1; i < BlockSize; i++ {
				div[i]++
				if div[i] != 0 {
					break
				}
			}
		default:
			return dst, ErrReplay
		}
		if c.decryptSeen[div[0]] && c.decryptHistory[div[0]] == div[1] {
			c.decryptIV = saveIV
			return dst, ErrReplay
		}
	}

	start := len(dst)
	dst = append(dst, make([]byte, len(packet)-Overhead)...)
	var tag [BlockSize]byte
	ok := c.ocbDecrypt(dst[start:], packet[Overhead:], div, &tag)
	if !ok || subtle.ConstantTimeCompare(tag[:3], packet[1:4]) != 1 {
		c.decryptIV = saveIV
		clear(dst[start:])
		return dst[:start], ErrAuth
	}
	c.decryptHistory[div[0]] = div[1]
	c.decryptSeen[div[0]] = true
	if restore {
		c.decryptIV = saveIV
	}

	c.Good++
	// Upstream adds late and lost to unsigned counters, refusing to go
	// below zero; note it keeps a count of exactly 1 when subtracting 1.
	c.Late = addClamped(c.Late, late)
	c.Lost = addClamped(c.Lost, lost)
	c.LastGood = time.Now()
	return dst, nil
}

func addClamped(n uint32, d int) uint32 {
	if d > 0 {
		return n + uint32(d)
	}
	if int64(n) > int64(-d) {
		return n - uint32(-d)
	}
	return n
}
