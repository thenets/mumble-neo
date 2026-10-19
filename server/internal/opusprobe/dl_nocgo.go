//go:build !cgo

// Wave 1 (agent 5: voice/ opus/) owns this file.

package opusprobe

import "fmt"

// dlOpen has no cgo to reach libopus through.
//
// This file exists so the package still builds with CGO_ENABLED=0 -- a machine
// without a C compiler, which is a normal thing for `go build ./...` to meet --
// and so every interop test that wants the codec can be told it is unavailable
// rather than failing to compile.
func dlOpen() error {
	return fmt.Errorf("this binary was built with CGO_ENABLED=0")
}

// bindSymbols needs no library.
func bindSymbols() error { return nil }

// The codec state types exist so the rest of the package compiles unchanged.
// Every method reports the codec as unavailable, which the exported API already
// turns into ErrUnavailable.
type decoderState struct{}

func newDecoderState() (*decoderState, error) { return nil, ErrUnavailable }
func (s *decoderState) close()                {}
func (s *decoderState) packetSamples([]byte) (int, error) {
	return 0, ErrUnavailable
}
func (s *decoderState) decode([]byte) ([]float32, error) { return nil, ErrUnavailable }

type encoderState struct{}

func newEncoderState(int, int) (*encoderState, error)    { return nil, ErrUnavailable }
func (s *encoderState) close()                           {}
func (s *encoderState) encode([]float32) ([]byte, error) { return nil, ErrUnavailable }
