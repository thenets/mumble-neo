package app

import (
	"fmt"
	"log/slog"
	"os/exec"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/transcode"
	"github.com/thenets/mumble-neo/server/internal/video"
)

// videoTranscoder resolves -video-transcode, -ffmpeg and
// -video-transcode-max into the screen share relay's transcoder factory
// and cap (docs/protocol.md section 9, "Transcoded layer"). The factory needs an ffmpeg with libvpx-vp9
// (transcode.Available). A nil factory means shares get no transcoded layer. With "auto" a missing ffmpeg only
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
	if err := transcode.Available(path); err != nil {
		if cfg.VideoTranscode == "on" {
			return nil, 0, fmt.Errorf("-video-transcode on: %w", err)
		}
		log.Info("screen share transcoding off: ffmpeg cannot transcode VP9", "ffmpeg", path, "err", err)
		return nil, 0, nil
	}
	log.Info("screen share transcoding on", "ffmpeg", path, "max", cfg.VideoTranscodeMax)
	return transcode.Factory(path, transcode.WithLogger(log)), int(cfg.VideoTranscodeMax), nil
}
