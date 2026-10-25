package opusnorm

import "fmt"

// Codec is a plain mono 48 kHz libopus encoder and decoder in a module
// instance of its own, for code outside this package that needs real Opus:
// the classic gateway's tests make the packets a Mumble client sends with
// it (10, 20, 40 or 60 ms) and decode what neo peers receive. The server
// itself only uses Normaliser. Not safe for concurrent use.
type Codec struct {
	in       *instance
	enc, dec uint32
}

// NewCodec makes a VoIP encoder at bitrate bits per second, constant
// bitrate as Mumble encodes (DefaultBitrate when bitrate <= 0), and a mono
// decoder.
func NewCodec(bitrate int) (*Codec, error) {
	if bitrate <= 0 {
		bitrate = DefaultBitrate
	}
	in, err := newInstance()
	if err != nil {
		return nil, err
	}
	enc, err := in.newEncoder(1, appVoIP)
	if err == nil {
		err = in.encoderCtl(enc, ctlSetBitrate, min(max(bitrate, minBitrate), maxBitrate))
	}
	if err == nil {
		err = in.encoderCtl(enc, ctlSetVBR, 0)
	}
	var dec uint32
	if err == nil {
		dec, err = in.newDecoder(1)
	}
	if err != nil {
		in.close()
		return nil, err
	}
	return &Codec{in: in, enc: enc, dec: dec}, nil
}

// Encode encodes one packet of pcm: 480, 960, 1920 or 2880 samples (10, 20,
// 40 or 60 ms).
func (c *Codec) Encode(pcm []int16) ([]byte, error) {
	switch len(pcm) {
	case 480, 960, 1920, 2880:
	default:
		return nil, fmt.Errorf("opusnorm: cannot encode %d samples", len(pcm))
	}
	return c.in.encodeInto(nil, c.enc, pcm, 1)
}

// Decode decodes one packet to mono PCM; the decoder follows the stream it
// is given.
func (c *Codec) Decode(packet []byte) ([]int16, error) {
	return c.in.decodeInto(nil, c.dec, packet, maxFrameSamples, 1, false)
}

// Close releases the instance.
func (c *Codec) Close() { c.in.close() }
