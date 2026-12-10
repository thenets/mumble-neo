package app

import (
	"encoding/hex"
	"fmt"
	"log/slog"
	"os"
	"strconv"
	"sync"

	"github.com/thenets/mumble-neo/server/internal/model"
)

// VoiceTapEnv names a file the server appends every relayed voice and share
// audio body to (the c->s datagram, header included), one line each:
// "<sender session> <body hex>". It is a test hook for the browser suites,
// which use it to prove that what the server relays is not readable audio
// (docs/e2ee.md). It is not a flag, and deliberately not under the
// MUMBLE_NEO_ prefix of the configuration variables, so no deployment sets
// it by copying configuration around; what it would record is ciphertext
// and metadata the server already sees. The file holds at most voiceTapMax
// lines.
const VoiceTapEnv = "NEO_E2E_VOICE_TAP"

const voiceTapMax = 20000

// voiceTapFromEnv returns the session.Options.VoiceTap for VoiceTapEnv (nil
// when unset) and a function that closes its file.
func voiceTapFromEnv(log *slog.Logger) (func(model.SessionID, []byte), func(), error) {
	path := os.Getenv(VoiceTapEnv)
	if path == "" {
		return nil, func() {}, nil
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return nil, nil, fmt.Errorf("%s: %w", VoiceTapEnv, err)
	}
	if log != nil {
		log.Warn("test hook: recording every relayed voice body", "file", path)
	}
	var mu sync.Mutex
	n, closed := 0, false
	tap := func(from model.SessionID, body []byte) {
		mu.Lock()
		defer mu.Unlock()
		if closed || n >= voiceTapMax {
			return
		}
		n++
		line := make([]byte, 0, 12+2*len(body))
		line = strconv.AppendUint(line, uint64(from), 10)
		line = append(line, ' ')
		line = hex.AppendEncode(line, body)
		_, _ = f.Write(append(line, '\n'))
	}
	closeTap := func() {
		mu.Lock()
		defer mu.Unlock()
		if !closed {
			closed = true
			_ = f.Close()
		}
	}
	return tap, closeTap, nil
}
