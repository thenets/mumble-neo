use super::plan::Step;

fn scaled(value: u32, factor: f64) -> u32 {
    (f64::from(value) * factor).round() as u32
}

pub(super) fn ceilings(step: &Step) -> [u32; 2] {
    [
        scaled(step.layers[0].bitrate, 0.85),
        step.layers.get(1).map_or(0, |l| scaled(l.bitrate, 0.85)),
    ]
}

#[derive(Clone, Copy)]
pub(super) struct RateState {
    pub index: usize,
    pub target: [u32; 2],
    pub paused: bool,
    up_wait: f64,
    up_at: Option<f64>,
    step_at: f64,
}

pub(super) struct Rate {
    pub state: RateState,
    pub ladder: Vec<Step>,
    clean: u32,
    severe: u32,
    at_floor: u32,
    base_rtt: f64,
    paused_at: f64,
    resumed_at: f64,
    probe: f64,
}

impl Rate {
    pub fn new(ladder: Vec<Step>, index: usize, previous: Option<RateState>) -> Self {
        let max = ceilings(&ladder[index]);
        let mut state = previous.unwrap_or(RateState {
            index,
            target: max,
            paused: false,
            up_wait: 8000.0,
            up_at: None,
            step_at: f64::NEG_INFINITY,
        });
        for (target, max) in state.target.iter_mut().zip(max) {
            *target = if *target == 0 {
                max
            } else {
                (*target).min(max)
            };
        }
        state.index = index;
        state.paused = false;
        Self {
            state,
            ladder,
            clean: 0,
            severe: 0,
            at_floor: 0,
            base_rtt: f64::INFINITY,
            paused_at: f64::NEG_INFINITY,
            resumed_at: f64::NEG_INFINITY,
            probe: 8000.0,
        }
    }

    pub fn step(&self) -> &Step {
        &self.ladder[self.state.index]
    }

    fn floors(&self, max: [u32; 2]) -> [u32; 2] {
        let part = if self.state.index + 1 == self.ladder.len() {
            0.30
        } else {
            0.55
        };
        [
            max[0].min(80_000.max((f64::from(max[0]) * part) as u32)),
            max[1].min(60_000.max((f64::from(max[1]) * part) as u32)),
        ]
    }

    pub fn cut(&mut self) {
        let [top_floor, small_floor] = self.floors(ceilings(self.step()));
        let [top, small] = &mut self.state.target;
        *top = top_floor.max(scaled(*top, 0.6));
        *small = small_floor.max(scaled(*small, 0.8));
        self.clean = 0;
    }

    pub fn pause(&mut self, now: f64) {
        if self.state.target[1] == 0 || self.state.paused {
            return;
        }
        self.state.paused = true;
        self.probe = if now - self.resumed_at < 10_000.0 {
            (self.probe * 2.0).min(60_000.0)
        } else {
            8000.0
        };
        self.paused_at = now;
    }

    /// Returns true when the declared dimensions must change.
    pub fn sample(
        &mut self,
        now: f64,
        budget_drops: bool,
        fill: f64,
        growth: f64,
        rtt: f64,
        loss: f64,
    ) -> bool {
        if rtt > 0.0 {
            self.base_rtt = self.base_rtt.min(rtt);
        }
        let congested = budget_drops
            || fill > 0.2
            || growth > 0.05
            || loss > 0.05
            || (rtt > 150.0 && rtt > self.base_rtt * 2.0 + 50.0);
        self.severe = if fill >= 1.0 {
            self.severe.saturating_add(1)
        } else {
            0
        };
        let max = ceilings(self.step());
        let floor = self.floors(max);
        let index = self.state.index;
        if congested {
            self.clean = 0;
            let severe = self.severe >= 2;
            let factor = if severe { 0.5 } else { 0.7 };
            if severe && max[1] > 0 && !self.state.paused {
                self.at_floor = 0;
                self.state.target[0] = floor[0];
                self.pause(now);
            } else if !self.state.paused && self.state.target[0] > floor[0] {
                self.state.target[0] = floor[0].max(scaled(self.state.target[0], factor));
            } else {
                self.at_floor += 1;
                if self.at_floor >= 2 {
                    self.at_floor = 0;
                    if index + 1 < self.ladder.len() {
                        return self.move_to(index + 1, now);
                    }
                    if !self.state.paused {
                        self.pause(now);
                    } else {
                        self.state.target[1] = floor[1].max(scaled(self.state.target[1], factor));
                    }
                }
            }
            return false;
        }
        self.at_floor = 0;
        self.clean = if fill > 0.05 {
            0
        } else {
            self.clean.saturating_add(1)
        };
        if self.state.up_at.is_some_and(|at| now - at >= 10_000.0) {
            self.state.up_wait = 8000.0;
        }
        if self.clean < 3 {
            return false;
        }
        if self.state.target[1] < max[1] {
            self.state.target[1] = max[1].min(scaled(self.state.target[1], 1.15));
        } else if self.state.paused {
            if now - self.paused_at >= self.probe {
                self.state.paused = false;
                self.state.target[0] = floor[0];
                self.resumed_at = now;
                self.clean = 0;
            }
        } else if self.state.target[0] < max[0] {
            self.state.target[0] = max[0].min(scaled(self.state.target[0], 1.15));
        } else if index > 0
            && f64::from(self.clean - 3) * 1000.0 >= self.state.up_wait
            && now - self.state.step_at >= self.state.up_wait
        {
            return self.move_to(index - 1, now);
        }
        false
    }

    fn move_to(&mut self, index: usize, now: f64) -> bool {
        let up = index < self.state.index;
        let old = self.step();
        let next = &self.ladder[index];
        let resize = (old.width, old.height) != (next.width, next.height);
        let max = ceilings(next);
        let state = &mut self.state;
        if up {
            state.up_at = Some(now);
        } else if state.up_at.is_some_and(|at| now - at < 10_000.0) {
            state.up_at = None;
            state.up_wait = (state.up_wait * 2.0).min(60_000.0);
        }
        state.step_at = now;
        state.index = index;
        self.clean = 0;
        if resize {
            state.target[0] = if up {
                scaled(max[0], 0.7)
            } else {
                max[0].min(state.target[0].max(scaled(max[0], 0.8)))
            };
            state.target[1] = if up {
                scaled(max[1], 0.85)
            } else if state.target[1] == 0 {
                max[1]
            } else {
                state.target[1].min(max[1])
            };
            state.paused = false;
        } else {
            state.target[0] = state.target[0].min(max[0]);
            state.target[1] = state.target[1].min(max[1]);
        }
        resize
    }
}

pub(super) struct Bucket {
    pub capacity: f64,
    tokens: f64,
    last: f64,
    rate: f64,
}

impl Bucket {
    pub fn new(bitrate: u32, limit: usize, now: f64) -> Self {
        let rate = f64::from(bitrate) / 8000.0;
        let capacity = (rate * 1000.0).max((limit + 10) as f64 + rate) * 0.75;
        Self {
            capacity,
            tokens: capacity,
            rate: rate * 0.95,
            last: now,
        }
    }
    pub fn level(&mut self, now: f64) -> f64 {
        self.tokens = self
            .capacity
            .min(self.tokens + (now - self.last).max(0.0) * self.rate);
        self.last = now.max(self.last);
        self.tokens
    }
    pub fn take(&mut self, bytes: usize, now: f64) {
        self.level(now);
        self.tokens -= bytes as f64;
    }
}
