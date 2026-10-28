package app

import (
	"fmt"
	"log/slog"
	"os/exec"

	"github.com/mumble-neo/server/internal/config"
	"github.com/mumble-neo/server/internal/video"
)

// videoTranscoder resolves -video-transcode, -ffmpeg and
// -video-transcode-max into the screen share relay's transcoder factory
// and cap (docs/protocol.md section 9, "Transcoded layer"). A nil factory
// means shares get no transcoded layer. With "auto" a missing ffmpeg only
// turns transcoding off; with "on" it fails startup.
func videoTranscoder(cfg *config.Config, log *slog.Logger) (video.TranscoderFactory, int, error) {
	if cfg.VideoTranscode == "off" {
		return nil, 0, nil
	}
	path, err := exec.LookPath(cfg.FFmpeg)
	if err != nil {
		if cfg.VideoTranscode == "on" {
			return nil, 0, fmt.Errorf("-video-transcode on: ffmpeg %q: %w", cfg.FFmpeg, err)
		}
		log.Info("screen share transcoding off: ffmpeg not found", "ffmpeg", cfg.FFmpeg)
		return nil, 0, nil
	}
	max := int(cfg.VideoTranscodeMax)
	// TRANSCODER PLUG POINT: the ffmpeg transcoder (server/internal/transcode)
	// is wired here once it lands, e.g.
	//
	//	return transcode.Factory(path), max, nil
	//
	// Until then the factory stays nil: no transcoded layer.
	_ = path
	return nil, max, nil
}
