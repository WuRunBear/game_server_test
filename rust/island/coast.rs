use super::{
    CRABS, RANGE, Survivor, bag_limit,
    environment::{TIDE, tide_at},
    near,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::f64::consts::PI;

const CAPACITY: u8 = 3;
const HALF_WINDOW: u64 = 120;

// Exposure straddles low tide. At tick zero we are halfway through window zero.
fn window(tick: u64) -> u64 {
    (tick + HALF_WINDOW) / TIDE
}
fn covered_at(tick: u64) -> u64 {
    window(tick) * TIDE + HALF_WINDOW
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Coast {
    remaining: u8,
}

impl Default for Coast {
    fn default() -> Self {
        Self {
            remaining: CAPACITY,
        }
    }
}

impl Coast {
    pub fn validate(&self) -> Result<(), String> {
        if self.remaining > CAPACITY {
            return Err("invalid island crab stock".into());
        }
        Ok(())
    }
    pub fn advance(&mut self, from: u64, to: u64) {
        let gained = window(to) - window(from);
        self.remaining = (u64::from(self.remaining) + gained).min(u64::from(CAPACITY)) as u8;
    }
    pub fn gather(&mut self, tick: u64, pos: (f64, f64), p: &mut Survivor) -> &'static str {
        if !near(pos, CRABS, RANGE) {
            return "too_far";
        }
        if tick >= covered_at(tick) {
            return "high_tide";
        }
        if self.remaining == 0 {
            return "depleted";
        }
        if p.crab >= bag_limit("crab") {
            return "bag_full";
        }
        self.remaining -= 1;
        p.crab += 1;
        "ok"
    }
    pub fn view(&self, tick: u64) -> Value {
        let covered = covered_at(tick);
        let exposed = tick < covered;
        let refill = (window(tick) + 1) * TIDE - HALF_WINDOW;
        let phase = 2. * PI * (tick % TIDE) as f64 / TIDE as f64;
        let retreat = 34. * tide_at(tick).level.powi(2);
        let animals: Vec<_> = (0..self.remaining)
            .map(|i| {
                let i = f64::from(i);
                json!({"x":CRABS.0-retreat+5.*(3.*phase+2.*i).sin(),
                "y":CRABS.1+9.*(i-1.)+2.*(2.*phase+2.*i).cos()})
            })
            .collect();
        json!({"id":"crabs","x":CRABS.0,"y":CRABS.1,"capacity":CAPACITY,"remaining":self.remaining,
            "exposed":exposed,"changesAt":if exposed{covered}else{refill},"refillAt":refill,"animals":animals})
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exposed_window_straddles_low_tide_and_refills_once() {
        let mut coast = Coast { remaining: 1 };
        let mut p = Survivor::new("a");
        assert_eq!(coast.gather(119, CRABS, &mut p), "ok");
        assert_eq!(coast.gather(119, CRABS, &mut p), "depleted");
        assert_eq!(coast.gather(120, CRABS, &mut p), "high_tide");
        coast.advance(119, 479);
        assert_eq!(coast.remaining, 0);
        coast.advance(479, 480);
        assert_eq!(coast.gather(480, CRABS, &mut p), "bag_full");
        assert_eq!(coast.remaining, 1);
        coast.advance(480, 1080);
        assert_eq!(coast.remaining, 2);
        coast.advance(1080, 1_200_000_000);
        assert_eq!(coast.remaining, 3);
    }
}
