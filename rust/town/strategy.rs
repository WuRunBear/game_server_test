//! Small, personal estimates. Neither a report nor a memory grants access to
//! current conditions. Only first-hand warnings can be passed to a neighbour.
use super::*;
use crate::environment::{DEEP, sample};
use serde_json::{Value, json};

const PLACES: usize = 6;
const LIFETIME: u64 = 6 * CYCLE;

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Warning {
    at: Point,
    tick: u64,
    severity: u8,
    source: Option<usize>,
}

impl Warning {
    fn remaining(self, now: u64) -> u8 {
        (u64::from(self.severity) * LIFETIME.saturating_sub(now.saturating_sub(self.tick))
            / LIFETIME) as u8
    }
    fn near(self, p: Point) -> bool {
        self.at.distance_squared(p) <= 55. * 55.
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Strategy {
    caution: u8,
    warnings: Vec<Warning>,
    // Learned reliability of bringing home a load, not an inventory.
    gathering: u8,
    reaping: u8,
    consumed: u8,
    daily: u8,
    // Separate exposure to falling rain from standing water. Counters
    // describe the latest completed day plus the part still in progress.
    today: ExposureTime,
    previous: ExposureTime,
}

#[derive(Clone, Copy, Default, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ExposureTime {
    rain: u16,
    water: u16,
    drying: u16,
}
impl ExposureTime {
    fn valid(self, steps: u64) -> bool {
        u64::from(self.rain) + u64::from(self.water) + u64::from(self.drying) <= steps
    }
}

impl Strategy {
    fn new(caution: u8) -> Self {
        Self {
            caution,
            warnings: Vec::new(),
            gathering: 70,
            reaping: 70,
            consumed: 0,
            daily: 4,
            today: ExposureTime::default(),
            previous: ExposureTime::default(),
        }
    }
    pub fn offspring(a: &Human, b: &Human, variation: u32) -> Option<Self> {
        // Only an inclination is inherited. Experience, recent illness and
        // the parents' assessment of any particular place stay with them.
        let (a, b) = (a.strategy.as_ref()?, b.strategy.as_ref()?);
        let mean = (i32::from(a.caution) + i32::from(b.caution)) / 2;
        Some(Self::new(
            (mean + (variation % 17) as i32 - 8).clamp(0, 100) as u8,
        ))
    }
    pub fn valid(
        &self,
        tick: u64,
        cols: usize,
        people: usize,
        me: Option<usize>,
        alive: bool,
    ) -> bool {
        self.caution <= 100
            && self.gathering <= 100
            && self.reaping <= 100
            && (4..=10).contains(&self.daily)
            && self.consumed <= 42
            && self.today.valid(if alive { tick % CYCLE } else { CYCLE })
            && self.previous.valid(if tick < CYCLE { 0 } else { CYCLE })
            && self.warnings.len() <= PLACES
            && self.warnings.iter().enumerate().all(|(k, m)| {
                m.tick <= tick
                    && m.tick > 0
                    && (1..=100).contains(&m.severity)
                    && m.source.is_none_or(|i| i < people && Some(i) != me)
                    && [m.at.x, m.at.y]
                        .into_iter()
                        .all(|v| (0.0..(cols * 100) as f64).contains(&v))
                    && self.warnings[..k].iter().all(|e| e.tick <= m.tick)
            })
    }
    pub fn caution(&self) -> u8 {
        self.caution
    }
    pub fn risk(&self, p: Point, tick: u64) -> u8 {
        self.warnings
            .iter()
            .filter(|w| w.near(p))
            .map(|w| w.remaining(tick))
            .max()
            .unwrap_or(0)
    }
    fn store(&mut self, m: Warning) {
        self.warnings.retain(|old| !old.near(m.at));
        self.warnings.push(m);
        self.warnings.sort_by_key(|w| w.tick);
        if self.warnings.len() > PLACES {
            self.warnings.remove(0);
        }
    }
    fn firsthand(&self, tick: u64) -> Option<Warning> {
        self.warnings
            .iter()
            .rev()
            .find(|m| m.source.is_none() && tick.saturating_sub(m.tick) < CYCLE * 2)
            .copied()
    }
    pub fn tell(&self, listener: &mut Human, source: usize, tick: u64) {
        let trust = listener.mind.trust(source);
        let Some(listener) = listener.strategy.as_mut() else {
            return;
        };
        let Some(mut m) = self.firsthand(tick) else {
            return;
        };
        if trust < 0
            || listener
                .warnings
                .iter()
                .any(|e| e.near(m.at) && (e.tick >= m.tick || e.source.is_none()))
        {
            return;
        }
        m.source = Some(source);
        m.severity = (i16::from(m.severity) * (40 + trust / 2) / 100).max(1) as u8;
        listener.store(m);
    }
    pub fn confidence(&self, action: Action) -> i32 {
        i32::from(if action == Action::Harvest {
            self.reaping
        } else {
            self.gathering
        })
    }
    pub fn intake(&self) -> u16 {
        u16::from(self.daily)
    }
    pub fn result(&mut self, action: Action, amount: u16, capacity: u16) {
        let estimate = match action {
            Action::Eat => {
                self.consumed = self.consumed.saturating_add(amount as u8).min(42);
                return;
            }
            Action::Forage | Action::Clip => &mut self.gathering,
            Action::Harvest => &mut self.reaping,
            _ => return,
        };
        // A partial load still teaches something. Blend it into the prior estimate.
        let success = 100 * amount.min(capacity) / capacity.max(1);
        *estimate = ((2 * u16::from(*estimate) + success) / 3) as u8;
    }
    fn observe_ground(&mut self, p: Point, tick: u64, depth: u8, fire: bool) {
        self.warnings.retain(|m| m.remaining(tick) > 0);
        if fire || depth >= 4 {
            let severity = if fire || depth > DEEP {
                100
            } else {
                (depth * 3 + 12 + self.risk(p, tick) * 2 / 3).min(100)
            };
            self.store(Warning {
                at: p,
                tick,
                severity,
                source: None,
            });
        } else if depth == 0 {
            // A later safe visit reduces a warning. Don't erase the risk of
            // periodic flooding just because the ground dried after a storm.
            for m in self.warnings.iter_mut().filter(|m| m.near(p)) {
                m.severity = m.severity.saturating_sub(4);
            }
            self.warnings.retain(|m| m.severity > 0);
        }
    }
    fn begin_day(&mut self) {
        self.daily =
            ((2 * u16::from(self.daily) + u16::from(self.consumed) + 1) / 3).clamp(4, 10) as u8;
        self.consumed = 0;
        self.previous = std::mem::take(&mut self.today);
    }
    pub fn summary(&self, tick: u64) -> Value {
        json!({"caution":self.caution,"daily":self.daily,"gather":self.gathering,"harvest":self.reaping,
            "warnings":self.warnings.iter().filter(|w|w.remaining(tick)>0).count(),
            "previous":self.previous})
    }
    pub fn personal(&self, tick: u64) -> Value {
        let mut view = self.summary(tick);
        view["today"] = json!(self.today);
        view["places"] = json!(
            self.warnings
                .iter()
                .filter(|w| w.remaining(tick) > 0)
                .map(
                    |w| json!({"x":w.at.x,"y":w.at.y,"risk":w.remaining(tick),"tick":w.tick,
                "source":w.source.map(|i|format!("resident-{}",i+1))})
                )
                .collect::<Vec<_>>()
        );
        view
    }
}

impl Human {
    pub fn observe_exposure(&mut self, s: &EcologySave, p: Point, tick: u64, id: u64, rain: u8) {
        // Tick zero is the founding survey. No exposure interval has elapsed.
        if tick == 0 || !self.alive() {
            return;
        }
        let m = self
            .strategy
            .get_or_insert_with(|| Strategy::new((draw(s.seed ^ 0x76e1, id, 0) % 101) as u8));
        let ground = sample(s, p);
        if ground.depth > 0 {
            m.today.water += 1;
        } else if rain > 0 {
            m.today.rain += 1;
        } else if self.exposure.wet > 0 {
            m.today.drying += 1;
        }
        if tick.is_multiple_of(60)
            || ground.depth > DEEP && self.exposure.air == 100
            || ground.burning && self.working.is_some()
        {
            m.observe_ground(p, tick, ground.depth, ground.burning);
        }
        if tick.is_multiple_of(CYCLE) {
            m.begin_day();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn experience_is_not_inherited_or_relayed_and_can_be_corrected() {
        let p = travel::center(COMMON);
        let mut a = Human::new(8, 0);
        let mut b = Human::new(8, 0);
        let mut c = Human::new(8, 0);
        a.strategy = Some(Strategy::new(80));
        b.strategy = Some(Strategy::new(40));
        c.strategy = Some(Strategy::new(10));
        let m = a.strategy.as_mut().unwrap();
        m.observe_ground(p, 60, 30, false);
        let learned = m.risk(p, 60);
        assert_eq!(learned, 100);
        m.tell(&mut b, 0, 100);
        let hearsay = b.strategy.as_ref().unwrap().risk(p, 100);
        assert!(hearsay > 0 && hearsay < learned);
        b.strategy.as_ref().unwrap().tell(&mut c, 1, 120);
        assert_eq!(c.strategy.as_ref().unwrap().risk(p, 120), 0);
        let child = Strategy::offspring(&a, &b, 8).unwrap();
        assert_eq!(child.caution(), 60);
        assert_eq!(child.risk(p, 120), 0);
        let m = a.strategy.as_mut().unwrap();
        m.observe_ground(p, 120, 0, false);
        assert!(m.risk(p, 120) < learned);
        assert_eq!(m.risk(p, 120 + LIFETIME), 0);
    }
    #[test]
    fn a_failed_trip_changes_the_estimate_without_altering_abilities() {
        let mut m = Strategy::new(50);
        let old = m.confidence(Action::Clip);
        m.result(Action::Clip, 0, 8);
        assert!(m.confidence(Action::Forage) < old);
        assert_eq!(m.confidence(Action::Harvest), old);
        for _ in 0..3 {
            m.result(Action::Forage, 8, 8);
        }
        assert!(m.confidence(Action::Clip) > old);
        for _ in 0..4 {
            m.result(Action::Eat, 2, 8);
        }
        m.begin_day();
        assert!(m.intake() > 4);
        assert_eq!(m.consumed, 0);
    }
}
