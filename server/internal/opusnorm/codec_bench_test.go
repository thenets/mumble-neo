package opusnorm

import (
	"fmt"
	"testing"
)

// libopus's own cost under wazero, without the Normaliser around it.

func BenchmarkEncode20ms(b *testing.B) {
	for _, c := range []int{0, 5, 10} {
		b.Run(fmt.Sprintf("complexity%d", c), func(b *testing.B) {
			enc := newCodec(b, encConfig{bitrate: 40000})
			if err := enc.in.encoderCtl(enc.enc, ctlSetComplexity, c); err != nil {
				b.Fatal(err)
			}
			pcm := tone(440, 0, frameSamples20, 1)
			for b.Loop() {
				enc.encode(pcm)
			}
		})
	}
}

func BenchmarkDecode20ms(b *testing.B) {
	c := newCodec(b, encConfig{bitrate: 40000})
	pkts := c.stream(20, testRate)
	i := 0
	for b.Loop() {
		c.decode(pkts[i])
		i = (i + 1) % len(pkts)
	}
}
