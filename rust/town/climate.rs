//! The calendar is derived from the world's own clock. A controller may
//! choose to wait inside, but dryness depends on where the body really is.
use super::*;
use crate::terrain::{climate, weather, weather::daylight};
use serde_json::{Value, json};

pub(super) const ROOF: f64 = 30.;

pub(super) fn sunlight(tick: u64) -> u8 {
    let (rise, set) = daylight(tick);
    let phase = tick % CYCLE;
    let since = phase as f64 - (rise - 50) as f64;
    let arc = (since / (set - rise + 100) as f64).clamp(0., 1.) * std::f64::consts::PI;
    (arc.sin() * 100.).round() as u8
}

impl Town {
    pub(crate) fn sky(&self, tick: u64) -> Value {
        if !self.stores.enabled(SupplyPolicy::Weather) {
            return Value::Null;
        }
        let day = weather::day(tick);
        let index = (day - 1) % 40;
        let phase = tick % CYCLE;
        let (rise, set) = daylight(tick);
        let period = if phase < rise - 50 || phase >= set + 50 {
            "夜间"
        } else if phase < rise + 55 {
            "清晨"
        } else if phase >= set - 55 {
            "傍晚"
        } else {
            "白天"
        };
        let season = ["春", "夏", "秋", "冬"][(index / 10) as usize];
        json!({"season":season,
            "seasonDay":index%10+1, "seasonLength":10, "climate":climate(day).0,
            "minute":phase*1440/CYCLE, "period":period, "sunlight":sunlight(tick),
            "sunrise":rise*1440/CYCLE, "sunset":set*1440/CYCLE})
    }
    pub(crate) fn rain_now(&self, s: &EcologySave, i: usize, tick: u64) -> u8 {
        if self.stores.enabled(SupplyPolicy::Weather) {
            weather::rain(s, i, tick)
        } else {
            0
        }
    }
}

#[derive(Clone, Copy, Default)]
pub(super) struct Weather {
    pub rain: u8,
    pub roof: Option<usize>,
    pub need: u8,
}
impl Weather {
    pub fn exposed(self) -> u8 {
        if self.roof.is_some() { 0 } else { self.rain }
    }
    pub fn building(self) -> Option<String> {
        self.roof.map(|i| format!("h{i}"))
    }
}

impl Stores {
    pub fn covered_site(&self, site: usize) -> bool {
        Some(site) == self.plaza()
            || self.yard(site).is_some()
            || self
                .works
                .site(site)
                .is_some_and(|p| p.ready() && p.kind == building::Kind::Depot)
    }
    pub fn roof(&self, pos: Point) -> Option<usize> {
        let i = pos.cell(self.cols());
        (pos.distance_squared(travel::at(i, self.cols())) <= ROOF * ROOF && self.covered_site(i))
            .then_some(i)
    }
    pub fn weather_at(&self, s: &EcologySave, b: &Human, pos: Point, tick: u64) -> Weather {
        if !self.enabled(SupplyPolicy::Weather) {
            return Weather::default();
        }
        let rain = weather::rain(s, pos.cell(s.cols), tick);
        let roof = self.roof(pos);
        // A roof prevents new exposure. A soaked person still needs time to
        // dry before going out again. When it clears, work can resume.
        let need = if !b.alive() || rain == 0 {
            0
        } else {
            let wet = b.exposure.wet;
            let frail = b.vital.sick.min(10)
                + if b.vital.age < 12 || b.vital.age > 100 {
                    12
                } else {
                    0
                };
            (rain * 2 / 3 + wet / 2 + frail).min(100)
        };
        Weather { rain, roof, need }
    }
}
