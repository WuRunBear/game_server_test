//! Only old records know a shared departure time. Reconstruct the exact
//! point reached before replacing schedules with individual clocks.
use super::*;

const DEPART: u64 = 100;
const ARRIVE: u64 = 300;
const RETURN: u64 = 400;
const HOME: u64 = 600;

fn traveling(phase: u64) -> bool {
    (DEPART..ARRIVE).contains(&phase) || (RETURN..HOME).contains(&phase)
}

impl Rabbit {
    fn legacy_route(&self, slot: usize, tick: u64, nav: Option<&Navigation>) -> Trip {
        let angle = slot as f64 * PI / 3.;
        let place = |(x, y): Pos| {
            let p = (x + 10. * angle.cos(), y + 10. * angle.sin());
            // Chests placed before version 6 can coincide with a resting place.
            nav.and_then(|n| n.route(p, p).pop()).unwrap_or(p)
        };
        let home = place(WARREN);
        let Some(index) = self.target else {
            return Trip::still(home);
        };
        let patch = place(SITES[index + 1]);
        let phase = tick % CYCLE;
        if !traveling(phase) {
            return Trip::still(patch);
        }
        let (from, goal, begin, end) = if phase >= RETURN {
            (patch, home, RETURN, HOME)
        } else {
            (home, patch, DEPART, ARRIVE)
        };
        let (from, start) = self
            .anchor
            .map_or((from, tick - phase + begin), |a| ((a.x, a.y), a.at));
        let steps = nav.map_or_else(|| vec![goal], |n| n.route(from, goal));
        Trip::new(from, steps, start, tick - phase + end)
    }
}

impl Habitat {
    pub(super) fn validate_old(&self, tick: u64, legacy: bool) -> Result<(), String> {
        if self.reserve > 6
            || self.stock.iter().any(|&n| n > 3)
            || self.rabbits.len() > POPULATION_LIMIT
        {
            return Err("invalid island habitat".into());
        }
        let phase = tick % CYCLE;
        let away = (DEPART..HOME).contains(&phase);
        let max_serial = 2 + tick / CYCLE + u64::from(phase >= HOME);
        let mut last = 0;
        for r in &self.rabbits {
            if r.serial <= last
                || r.serial > max_serial
                || r.age >= LIFESPAN
                || r.target.is_some() != away
                || r.target.is_some_and(|i| i >= PATCHES.len())
                || (r.ate && (!away || phase < ARRIVE))
            {
                return Err("invalid island rabbit".into());
            }
            if let Some(a) = r.anchor {
                let start = tick - phase + if phase >= RETURN { RETURN } else { DEPART };
                if legacy
                    || !traveling(phase)
                    || !(start..=tick).contains(&a.at)
                    || !near((a.x, a.y), WARREN, 125.)
                {
                    return Err("invalid island rabbit route".into());
                }
            }
            last = r.serial;
        }
        Ok(())
    }
}

impl Habitat {
    pub(super) fn migrate(&mut self, seed: u32, tick: u64, nav: &Navigation, straight: bool) {
        let phase = tick % CYCLE;
        self.next_serial = 3 + tick / CYCLE + u64::from(phase >= HOME);
        for (i, r) in self.rabbits.iter_mut().enumerate() {
            r.clock = Clock::new(seed, r.serial, i, tick - phase);
            if r.clock.birthday <= tick {
                r.clock.birthday += CYCLE;
            }
            r.clock.due = r.clock.due.max(tick + 1);
            if r.ate {
                r.hungry = false;
            } else if phase >= ARRIVE && r.target.is_some() {
                r.hungry = true;
            }
            r.clock.starves = if r.hungry {
                tick + CYCLE
            } else if phase < DEPART {
                tick - phase + 2 * CYCLE
            } else {
                tick + 2 * CYCLE
            };
            if traveling(phase) {
                let old = r
                    .legacy_route(i, tick, (!straight).then_some(nav))
                    .position(tick);
                let from = nav.route(old, old).pop().unwrap_or(old);
                r.begin(tick, from, phase >= RETURN, nav);
            } else if r.target.is_some() {
                r.clock.due = tick + (RETURN - phase);
            }
        }
    }
}

// Exact reproduction of the frozen v7 snapshots. No player world can use
// this code or its historical immigration rule.
#[cfg(test)]
impl Habitat {
    fn depart(&mut self, day: u64) {
        // Food can be gathered by a player before the rabbits arrive.
        let mut expected = self.stock.map(i32::from);
        for rabbit in &mut self.rabbits {
            let mut best = ((day + rabbit.serial - 1) % 3) as usize;
            for i in 0..expected.len() {
                if expected[i] > expected[best] {
                    best = i;
                }
            }
            rabbit.target = Some(best);
            expected[best] -= 1;
        }
    }

    fn eat(&mut self) {
        for r in &mut self.rabbits {
            r.anchor = None;
            let remaining = &mut self.stock[r.target.unwrap()];
            if *remaining > 0 {
                *remaining -= 1;
                r.ate = true;
            }
        }
    }

    fn settle(&mut self, day: u64) {
        self.rabbits.retain_mut(|r| {
            r.age += 1;
            if r.age >= LIFESPAN {
                return false;
            }
            if !r.ate && self.reserve > 0 {
                self.reserve -= 1;
                r.ate = true;
            }
            if !r.ate && r.hungry {
                return false;
            }
            r.hungry = !r.ate;
            r.ate = false;
            r.target = None;
            r.anchor = None;
            true
        });
        let surplus: u8 = self.stock.iter().sum();
        // The small island models a local warren. Its existing immigration rule
        // is specific to this scenario and does not apply to wilds or outpost.
        if self.rabbits.len() < 2 && surplus >= 3 {
            self.rabbits.push(Rabbit::new(day + 3, MATURE));
        } else if self.rabbits.len() < POPULATION_LIMIT
            && (self.reserve > 0 || surplus >= 6)
            && self
                .rabbits
                .iter()
                .filter(|r| r.age >= MATURE && !r.hungry)
                .count()
                >= 2
        {
            self.reserve = self.reserve.saturating_sub(1);
            self.rabbits.push(Rabbit::new(day + 3, 0));
        }
    }

    pub(super) fn historical_advance(&mut self, seed: u32, from: u64, to: u64) {
        for day in from / CYCLE..=to / CYCLE {
            let start = day * CYCLE;
            let crosses = |at: u64| from < at && at <= to;
            if crosses(start + DEPART) {
                self.depart(day);
            }
            if crosses(start + ARRIVE) {
                self.eat();
            }
            let rain = rain_end(seed, day);
            if crosses(rain) && rain <= start + HOME {
                self.regrow();
            }
            if crosses(start + HOME) {
                self.settle(day);
            }
            if crosses(rain) && rain > start + HOME {
                self.regrow();
            }
        }
    }
}
