use super::{abi, pb};

const POINTS: [(u32, u32, u32); 9] = [
    (720, 30, 2_000_000),
    (720, 24, 1_600_000),
    (540, 30, 1_200_000),
    (540, 24, 1_000_000),
    (360, 30, 700_000),
    (360, 24, 560_000),
    (360, 20, 450_000),
    (360, 15, 350_000),
    (180, 15, 150_000),
];

#[derive(Clone, Debug)]
pub(super) struct Step {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub layers: Vec<pb::ScreenShareLayer>,
}

pub(super) fn default_limit(value: u32, default: u32) -> u32 {
    if value == 0 { default } else { value }
}

pub(super) fn frame_limit(value: u32) -> usize {
    default_limit(value, 1 << 20).min(4 << 20) as usize
}

pub(super) fn ladder(o: &abi::CameraStartOptions, c: &pb::CameraConfig) -> Vec<Step> {
    let (short_cap, fps_cap, rate_cap) = match o.quality {
        2 => (540, 30, 1_000_000),
        3 => (360, 30, 500_000),
        4 => (180, 15, 150_000),
        _ => POINTS[0],
    };
    let (w, h) = (f64::from(o.capture_width), f64::from(o.capture_height));
    let (long, short) = (w.max(h), w.min(h));
    let max_scale = 1.0_f64
        .min(f64::from(default_limit(c.max_width, 1280)) / long)
        .min(f64::from(default_limit(c.max_height, 720)) / short);
    let even = |value: f64| ((value / 2.0).floor() as u32 * 2).max(16);
    let mut result: Vec<Step> = Vec::new();
    for (side, fps, rate) in POINTS {
        if side > short_cap || fps > fps_cap {
            continue;
        }
        let scale = max_scale.min(f64::from(side) / short);
        let (width, height) = (even(w * scale), even(h * scale));
        let fps = fps.min(default_limit(c.max_fps, 30));
        if result
            .iter()
            .any(|s| (s.width, s.height, s.fps) == (width, height, fps))
        {
            continue;
        }
        let budget = rate
            .min(rate_cap)
            .min(default_limit(c.max_bitrate, 2_000_000))
            .max(50_000);
        let mut layers = vec![pb::ScreenShareLayer {
            width,
            height,
            bitrate: budget,
            ..Default::default()
        }];
        if width.min(height) >= 360 {
            let top = (f64::from(budget) * 0.75).round() as u32;
            layers[0].bitrate = top;
            layers.push(pb::ScreenShareLayer {
                width: even(f64::from(width) / 2.0),
                height: even(f64::from(height) / 2.0),
                bitrate: budget - top,
                ..Default::default()
            });
        }
        result.push(Step {
            width,
            height,
            fps,
            layers,
        });
    }
    result
}

pub(super) fn view_cap(want: &abi::CameraWant, info: &pb::CameraInfo) -> pb::CameraViewCap {
    if let Some(cap) = &want.cap {
        return *cap;
    }
    let (max_short_side, max_fps, max_bitrate) = match want.quality {
        0 => {
            let short = if want.tile_width == 0 || want.tile_height == 0 {
                360
            } else {
                let aspect = if info.width > 0 && info.height > 0 {
                    f64::from(info.width) / f64::from(info.height)
                } else {
                    16.0 / 9.0
                };
                let height = (f64::from(want.tile_width) / aspect).min(f64::from(want.tile_height));
                let shown = height.min(height * aspect);
                if shown <= 120.0 {
                    180
                } else {
                    [360, 540, 720]
                        .into_iter()
                        .find(|&side| shown <= f64::from(side) * 1.1)
                        .unwrap_or(0)
                }
            };
            (short, 0, 0)
        }
        2 => (540, 30, 1_200_000),
        3 => (360, 15, 500_000),
        4 => (180, 8, 150_000),
        _ => (0, 0, 0),
    };
    pb::CameraViewCap {
        max_short_side,
        max_fps,
        max_bitrate,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn portrait_ladder_and_very_low_preset() {
        let mut options = abi::CameraStartOptions {
            capture_width: 1080,
            capture_height: 1920,
            ..Default::default()
        };
        let steps = ladder(&options, &Default::default());
        assert_eq!(steps.len(), 9);
        assert_eq!(
            (steps[0].width, steps[0].height, steps[0].fps),
            (720, 1280, 30)
        );
        assert_eq!(steps[0].layers[1].bitrate, 500_000);
        options.quality = 4;
        let steps = ladder(&options, &Default::default());
        assert_eq!(steps.len(), 1);
        assert_eq!(
            (steps[0].width, steps[0].height, steps[0].fps),
            (180, 320, 15)
        );
        assert_eq!(steps[0].layers.len(), 1);
    }
}
