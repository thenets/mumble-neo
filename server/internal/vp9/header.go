package vp9

// The uncompressed header, VP9 bitstream spec section 6.2 (syntax) and 7.2
// (semantics). Field names follow the spec.

const (
	syncCode = 0x498342
	csRGB    = 7
	csResvd  = 6

	// Tile column bounds in 64x64 superblocks (spec section 6.2.14).
	minTileWidthB64 = 4
	maxTileWidthB64 = 64
)

// Bits per segmentation feature value and whether a sign bit follows
// (segmentation_feature_bits, segmentation_feature_signed).
var (
	segFeatureBits   = [4]int{8, 6, 2, 0}
	segFeatureSigned = [4]int{1, 1, 0, 0}
)

// header is what ParseFrame needs from one frame's uncompressed header.
type header struct {
	key   bool // frame_type == KEY_FRAME
	shown bool // show_frame or show_existing_frame
}

// parseHeader validates one frame (not a superframe): its uncompressed
// header field by field, the trailing bits, and that header_size_in_bytes
// leaves at least one byte of tile data. Every frame must have cfg's size.
func parseHeader(b []byte, cfg Config) (header, error) {
	if len(b) == 0 {
		return header{}, errEmpty
	}
	r := bitReader{b: b}
	if r.f(2) != 2 {
		return header{}, errMarker
	}
	profileLow := r.f(1)
	if r.f(1)<<1|profileLow != 0 {
		// Profiles 1-3 are 4:2:2/4:4:4/RGB and 10/12-bit.
		return header{}, errProfile
	}
	if r.f(1) == 1 { // show_existing_frame
		r.f(3) // frame_to_show_map_idx: 3 bits, always a valid slot
		if len(b) != 1 {
			return header{}, errExistingExtra
		}
		return header{shown: true}, nil
	}
	key := r.f(1) == 0
	shown := r.f(1) == 1
	errorResilient := r.f(1) == 1
	if key {
		if r.f(24) != syncCode {
			return header{}, errSyncCode
		}
		// color_config for profile 0: always 8-bit 4:2:0.
		if cs := r.f(3); cs == csRGB || cs == csResvd {
			return header{}, errColorSpace
		}
		r.f(1) // color_range
		if err := r.frameSize(cfg); err != nil {
			return header{}, err
		}
		if err := r.renderSize(cfg); err != nil {
			return header{}, err
		}
	} else {
		intraOnly := !shown && r.f(1) == 1
		if !errorResilient {
			r.f(2) // reset_frame_context
		}
		if intraOnly {
			if r.f(24) != syncCode {
				return header{}, errSyncCode
			}
			// Profile 0 has no color_config here: 8-bit 4:2:0 is implied.
			r.f(8) // refresh_frame_flags
			if err := r.frameSize(cfg); err != nil {
				return header{}, err
			}
			if err := r.renderSize(cfg); err != nil {
				return header{}, err
			}
		} else {
			r.f(8) // refresh_frame_flags
			// ref_frame_idx[3] (3 bits: always one of the 8 slots) and
			// ref_frame_sign_bias.
			r.f(12)
			// frame_size_with_refs: a found reference has the declared
			// size (see the package comment); an explicit size must too.
			found := false
			for range 3 {
				if found = r.f(1) == 1; found {
					break
				}
			}
			if !found {
				if err := r.frameSize(cfg); err != nil {
					return header{}, err
				}
			}
			if err := r.renderSize(cfg); err != nil {
				return header{}, err
			}
			r.f(1)           // allow_high_precision_mv
			if r.f(1) == 0 { // is_filter_switchable
				r.f(2) // raw_interpolation_filter
			}
		}
	}
	if !errorResilient {
		r.f(1) // refresh_frame_context
		r.f(1) // frame_parallel_decoding_mode
	}
	r.f(2) // frame_context_idx

	// loop_filter_params
	r.f(6)           // loop_filter_level
	r.f(3)           // loop_filter_sharpness
	if r.f(1) == 1 { // loop_filter_delta_enabled
		if r.f(1) == 1 { // loop_filter_delta_update
			for range 4 + 2 { // ref deltas, then mode deltas
				if r.f(1) == 1 {
					r.f(7) // su(6)
				}
			}
		}
	}

	// quantization_params
	r.f(8)        // base_q_idx
	for range 3 { // delta_q_y_dc, delta_q_uv_dc, delta_q_uv_ac
		if r.f(1) == 1 {
			r.f(5) // su(4)
		}
	}

	// segmentation_params
	if r.f(1) == 1 { // segmentation_enabled
		if r.f(1) == 1 { // segmentation_update_map
			for range 7 {
				r.prob()
			}
			if r.f(1) == 1 { // segmentation_temporal_update
				for range 3 {
					r.prob()
				}
			}
		}
		if r.f(1) == 1 { // segmentation_update_data
			r.f(1)        // segmentation_abs_or_delta_update
			for range 8 { // MAX_SEGMENTS
				for j := range 4 { // SEG_LVL_MAX
					if r.f(1) == 1 { // feature_enabled
						r.f(segFeatureBits[j] + segFeatureSigned[j])
					}
				}
			}
		}
	}

	// tile_info: the column bounds follow from the (declared) width, so
	// tile_cols_log2 is in range by construction; rows are 0..2.
	sb64Cols := ((cfg.Width+7)>>3 + 7) >> 3
	minLog2 := 0
	for maxTileWidthB64<<minLog2 < sb64Cols {
		minLog2++
	}
	maxLog2 := 1
	for sb64Cols>>maxLog2 >= minTileWidthB64 {
		maxLog2++
	}
	maxLog2--
	for cols := minLog2; cols < maxLog2; cols++ {
		if r.f(1) == 0 { // increment_tile_cols_log2
			break
		}
	}
	if r.f(1) == 1 { // tile_rows_log2
		r.f(1) // increment_tile_rows_log2
	}

	headerSize := int(r.f(16))
	if r.over {
		return header{}, errTruncated
	}
	// trailing_bits: zero up to the byte boundary.
	if pad := -r.pos & 7; pad > 0 && r.f(pad) != 0 {
		return header{}, errTrailingBits
	}
	if headerSize == 0 {
		return header{}, errHeaderSize0
	}
	if headerSize >= len(b)-r.pos/8 {
		return header{}, errHeaderSize
	}
	return header{key: key, shown: shown}, nil
}

// bitReader reads big-endian bit fields; past the end it reads zeros and
// remembers the overrun.
type bitReader struct {
	b    []byte
	pos  int
	over bool
}

// f reads an n-bit unsigned field, n <= 32 (spec f(n)).
func (r *bitReader) f(n int) uint32 {
	var v uint32
	for range n {
		if r.pos >= len(r.b)*8 {
			r.over = true
			v <<= 1
			continue
		}
		v = v<<1 | uint32(r.b[r.pos>>3]>>(7-r.pos&7)&1)
		r.pos++
	}
	return v
}

// prob reads a segmentation probability (spec read_prob).
func (r *bitReader) prob() {
	if r.f(1) == 1 { // prob_coded
		r.f(8)
	}
}

// frameSize reads frame_size() and checks it against the declaration.
func (r *bitReader) frameSize(cfg Config) error {
	w := int(r.f(16)) + 1
	h := int(r.f(16)) + 1
	if !r.over && (w != cfg.Width || h != cfg.Height) {
		return errFrameSize
	}
	return nil
}

// renderSize reads render_size(); the render size may not exceed the
// (declared) frame size.
func (r *bitReader) renderSize(cfg Config) error {
	if r.f(1) == 1 { // render_and_frame_size_different
		w := int(r.f(16)) + 1
		h := int(r.f(16)) + 1
		if !r.over && (w > cfg.Width || h > cfg.Height) {
			return errRenderSize
		}
	}
	return nil
}
