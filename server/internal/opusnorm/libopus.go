package opusnorm

import (
	"context"
	_ "embed"
	"encoding/binary"
	"errors"
	"fmt"
	"sync"

	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/api"
)

// libopus 1.5.2 compiled to WebAssembly (scripts/build-opus-wasm.sh, around
// libopus/shim.c) and run under wazero, so the server keeps no cgo and stays
// one static binary. The module is compiled once per process; every
// instance (one per Normaliser) has its own linear memory, so instances run
// concurrently without locks.

//go:embed libopus/opus.wasm
var opusWasm []byte

// libopus constants (include/opus_defines.h).
const (
	appVoIP  = 2048
	appAudio = 2049

	ctlSetBitrate    = 4002
	ctlSetVBR        = 4006
	ctlSetBandwidth  = 4008
	ctlSetComplexity = 4010
	ctlSetInbandFEC  = 4012
	ctlSetLossPerc   = 4014
	ctlResetState    = 4028

	opusBandwidthWideband = 1103
	opusBandwidthFullband = 1105
)

const (
	// maxFrameSamples is the longest packet libopus decodes, 120 ms at
	// 48 kHz, per channel.
	maxFrameSamples = 5760
	// maxEncodedBytes is what an encode may write: one 1275-byte frame plus
	// framing for up to 60 ms (three frames) in the tests' encoders.
	maxEncodedBytes = 4000
	// memoryLimitPages caps an instance's linear memory at 16 MiB, the
	// MAXIMUM_MEMORY the module is built with.
	memoryLimitPages = 256
)

var (
	compileOnce sync.Once
	runtime     wazero.Runtime
	compiled    wazero.CompiledModule
	compileErr  error
)

// module compiles the embedded libopus once per process.
func module() (wazero.Runtime, wazero.CompiledModule, error) {
	compileOnce.Do(func() {
		ctx := context.Background()
		rt := wazero.NewRuntimeWithConfig(ctx, wazero.NewRuntimeConfig().
			WithMemoryLimitPages(memoryLimitPages).
			WithCloseOnContextDone(false))
		// The standalone emscripten build imports only the memory growth
		// notification (emscripten keeps JS views in sync with it; there are
		// none here).
		if _, err := rt.NewHostModuleBuilder("env").
			NewFunctionBuilder().
			WithFunc(func(context.Context, uint32) {}).
			Export("emscripten_notify_memory_growth").
			Instantiate(ctx); err != nil {
			compileErr = fmt.Errorf("opusnorm: host module: %w", err)
			return
		}
		cm, err := rt.CompileModule(ctx, opusWasm)
		if err != nil {
			compileErr = fmt.Errorf("opusnorm: compile libopus: %w", err)
			return
		}
		runtime, compiled = rt, cm
	})
	return runtime, compiled, compileErr
}

// errLibopus: a libopus call failed or trapped; the message carries the
// libopus error code or the trap.
var errLibopus = errors.New("opusnorm: libopus")

// instance is one libopus module instance: its own memory, scratch buffers
// and any number of encoders and decoders. Not safe for concurrent use.
type instance struct {
	mod api.Module
	mem api.Memory

	encCreate, encCtl, encode, encDestroy   api.Function
	decCreate, decReset, decode, decDestroy api.Function
	malloc, free                            api.Function

	// Scratch buffers in the instance's memory: an input packet, PCM (up to
	// 120 ms of stereo), an encoded packet.
	pkt, pcm, out uint32

	stack [8]uint64
}

func newInstance() (*instance, error) {
	rt, cm, err := module()
	if err != nil {
		return nil, err
	}
	ctx := context.Background()
	cfg := wazero.NewModuleConfig().WithName("").WithStartFunctions("_initialize")
	mod, err := rt.InstantiateModule(ctx, cm, cfg)
	if err != nil {
		return nil, fmt.Errorf("opusnorm: instantiate libopus: %w", err)
	}
	in := &instance{mod: mod, mem: mod.Memory()}
	for name, fn := range map[string]*api.Function{
		"ne_encoder_create": &in.encCreate, "ne_encoder_ctl": &in.encCtl,
		"opus_encode": &in.encode, "opus_encoder_destroy": &in.encDestroy,
		"ne_decoder_create": &in.decCreate, "ne_decoder_reset": &in.decReset,
		"opus_decode": &in.decode, "opus_decoder_destroy": &in.decDestroy,
		"malloc": &in.malloc, "free": &in.free,
	} {
		if *fn = mod.ExportedFunction(name); *fn == nil {
			_ = mod.Close(ctx)
			return nil, fmt.Errorf("opusnorm: libopus does not export %s", name)
		}
	}
	for _, b := range []struct {
		p    *uint32
		size uint32
	}{{&in.pkt, MaxInputBytes}, {&in.pcm, maxFrameSamples * 2 * 2}, {&in.out, maxEncodedBytes}} {
		if *b.p, err = in.call1(in.malloc, uint64(b.size)); err != nil || *b.p == 0 {
			_ = mod.Close(ctx)
			return nil, fmt.Errorf("%w: scratch allocation failed", errLibopus)
		}
	}
	return in, nil
}

func (in *instance) close() {
	if in != nil && in.mod != nil {
		_ = in.mod.Close(context.Background())
		in.mod = nil
	}
}

// call1 calls fn with up to len(in.stack) arguments and returns its first
// result as a 32-bit value, without allocating.
func (in *instance) call1(fn api.Function, args ...uint64) (uint32, error) {
	n := copy(in.stack[:], args)
	if err := fn.CallWithStack(context.Background(), in.stack[:max(n, 1)]); err != nil {
		return 0, fmt.Errorf("%w: %v", errLibopus, err)
	}
	return uint32(in.stack[0]), nil
}

func (in *instance) newEncoder(channels, application int) (uint32, error) {
	st, err := in.call1(in.encCreate, uint64(channels), uint64(application))
	if err == nil && st == 0 {
		err = fmt.Errorf("%w: opus_encoder_create failed", errLibopus)
	}
	return st, err
}

func (in *instance) encoderCtl(st uint32, request, value int) error {
	r, err := in.call1(in.encCtl, uint64(st), uint64(request), api.EncodeI32(int32(value)))
	if err == nil && int32(r) != 0 {
		err = fmt.Errorf("%w: encoder ctl %d(%d): error %d", errLibopus, request, value, int32(r))
	}
	return err
}

func (in *instance) newDecoder(channels int) (uint32, error) {
	st, err := in.call1(in.decCreate, uint64(channels))
	if err == nil && st == 0 {
		err = fmt.Errorf("%w: opus_decoder_create failed", errLibopus)
	}
	return st, err
}

func (in *instance) resetDecoder(st uint32) error {
	_, err := in.call1(in.decReset, uint64(st))
	return err
}

// encodeInto encodes pcm (interleaved, len(pcm)/channels samples per
// channel) and appends the packet to dst.
func (in *instance) encodeInto(dst []byte, st uint32, pcm []int16, channels int) ([]byte, error) {
	if len(pcm) > maxFrameSamples*2 {
		return dst, fmt.Errorf("%w: %d samples is too long to encode", errLibopus, len(pcm))
	}
	buf, ok := in.mem.Read(in.pcm, uint32(2*len(pcm)))
	if !ok {
		return dst, fmt.Errorf("%w: pcm buffer out of range", errLibopus)
	}
	for i, s := range pcm {
		binary.LittleEndian.PutUint16(buf[2*i:], uint16(s))
	}
	n, err := in.call1(in.encode, uint64(st), uint64(in.pcm), uint64(len(pcm)/channels), uint64(in.out), maxEncodedBytes)
	if err != nil {
		return dst, err
	}
	if int32(n) < 0 {
		return dst, fmt.Errorf("%w: opus_encode: error %d", errLibopus, int32(n))
	}
	b, _ := in.mem.Read(in.out, n)
	return append(dst, b...), nil
}

// decodeInto decodes packet (nil asks for concealment) into at most
// frameSize samples per channel, appending them to dst. With fec, the packet
// is the one after the loss and libopus recovers the lost audio from its
// in-band FEC where it has any, concealing the rest.
func (in *instance) decodeInto(dst []int16, st uint32, packet []byte, frameSize, channels int, fec bool) ([]int16, error) {
	if frameSize > maxFrameSamples || len(packet) > MaxInputBytes {
		return dst, fmt.Errorf("%w: decode request out of range", errLibopus)
	}
	var ptr uint32
	if packet != nil {
		ptr = in.pkt
		if !in.mem.Write(ptr, packet) {
			return dst, fmt.Errorf("%w: packet buffer out of range", errLibopus)
		}
	}
	f := uint64(0)
	if fec {
		f = 1
	}
	n, err := in.call1(in.decode, uint64(st), uint64(ptr), uint64(len(packet)), uint64(in.pcm), uint64(frameSize), f)
	if err != nil {
		return dst, err
	}
	if int32(n) < 0 {
		return dst, fmt.Errorf("%w: opus_decode: error %d", errLibopus, int32(n))
	}
	total := int(n) * channels
	buf, ok := in.mem.Read(in.pcm, uint32(2*total))
	if !ok {
		return dst, fmt.Errorf("%w: pcm buffer out of range", errLibopus)
	}
	for i := 0; i < total; i++ {
		dst = append(dst, int16(binary.LittleEndian.Uint16(buf[2*i:])))
	}
	return dst, nil
}
