//! Compare a few feasible choices at the current location. A forecast is
//! local to the chooser. It does not reserve time, plants or household stock.
use super::*;
use crate::survival::{Prospect, pressure};

#[derive(Clone, Copy)]
pub(super) struct Reserve {
    pub target: u16,
    pub gap: u8,
    pub lean_season: bool,
}

impl Decision<'_> {
    // The astronomical calendar is known. No read of a later weather seed,
    // crop yield, pregnancy, distant pantry or hidden population is needed.
    pub(super) fn reserve(&self) -> Option<Reserve> {
        let home = self.r.house()?;
        let m = self.r.body.strategy.as_ref()?;
        if !self.sees(home) {
            return None;
        }
        let today = (self.tick / CYCLE) % 40;
        let lean_season = (17..30).contains(&today);
        let at = self.r.motion.position;
        let mut people = 0u16;
        let mut missing = 0u16;
        let mut returning = 0u16;
        for other in self.family.iter().filter(|r| {
            r.house() == Some(home) && r.body.alive() && in_sight(at, r.motion.position)
        }) {
            people += 1;
            missing += u16::from(other.body.hunger.min(4));
            if other
                .plan
                .is_some_and(|p| p.action == Store && p.target == home)
                || other
                    .walking_to(Store)
                    .is_some_and(|p| self.site(p).target(self.s, self.stores, Store) == home)
            {
                returning += other.body.carrying;
            }
        }
        // Estimate the others' needs from one's own meals. Visible loads
        // coming home count only half until they have really been stored.
        let quarters = 5 + u16::from(m.caution() / 40) + if lean_season { 3 } else { 0 };
        let target = (people * m.intake() * quarters / 4 + missing).min(CAP);
        let pantry = self.stores.yard(home)?.food + self.stores.rack_ready(home);
        let available = pantry + returning / 2;
        Some(Reserve {
            target,
            gap: pressure(available.into(), target.into()),
            lean_season,
        })
    }
    pub(super) fn remembered_risk(&self, p: Point) -> i32 {
        self.r.body.strategy.as_ref().map_or(0, |m| {
            i32::from(m.risk(p, self.tick)) * (50 + i32::from(m.caution())) / 100
        })
    }
    pub(super) fn gather_score(&self, p: Point, available: u8, distance: i32) -> i32 {
        let b = &self.r.body;
        let old = self.appeal(p, available) + b.mind.bias(p, self.tick);
        let Some(m) = &b.strategy else {
            return old - distance;
        };
        let expected = i32::from(u16::from(available).min(b.capacity.saturating_sub(b.carrying)));
        let risk = self.remembered_risk(p) + i32::from(sample(self.s, p).depth) * 4;
        let trip = Prospect {
            gain: expected * 14,
            confidence: m.confidence(Forage),
            cost: distance,
            risk,
        };
        old + trip.score(b.hunger * 8)
    }

    // An earlier flood is a warning, not a permanent ban on the site.
    pub(super) fn threatened_home(&self) -> bool {
        self.housing_warning()
            || self
                .r
                .house()
                .is_some_and(|h| self.remembered_risk(travel::at(h, self.s.cols)) >= 60)
    }
    pub(super) fn dry_out(&self) -> Option<Intent> {
        let b = &self.r.body;
        let m = b.strategy.as_ref()?;
        let threshold = 82 - m.caution() / 5 - b.vital.sick.min(10);
        if b.exposure.wet < threshold || b.hunger >= 5 || b.hunger > 0 && self.local(Eat).is_some()
        {
            return None;
        }
        let at = self.r.motion.position;
        let now = self.local_weather();
        if sample(self.s, at).depth == 0 && now.exposed() == 0 {
            return self.local(Shelter).or_else(|| self.local(Rest));
        }
        // Use the actual point of arrival, not the terrain under the icon.
        let mut best = None;
        for site in visible(at, self.s.cols) {
            let roof = self.stores.covered_site(site);
            let target = travel::at(site, self.s.cols).toward(at, if roof { 14. } else { 30. });
            let ground = sample(self.s, target);
            let distance = at.distance_squared(target).sqrt();
            if distance < 1.
                || ground.depth > 0
                || !self.clear_path(target)
                || !roof && crate::terrain::weather::rain(self.s, site, self.tick) > 0
            {
                continue;
            }
            let option = Prospect {
                gain: if roof { 125 } else { 90 },
                cost: distance as i32 / 3,
                risk: self.remembered_risk(target),
                confidence: 100,
            };
            let score = option.score(b.exposure.wet);
            if best.is_none_or(|(value, _)| score > value) {
                best = Some((score, Intent::new(if roof { Shelter } else { Walk }, site)));
            }
        }
        best.map(|(_, task)| task)
    }

    // Keep enough supplies for visible mouths before turning a load into
    // construction materials. Each step still has to succeed on arrival.
    pub(super) fn stock_up(&self) -> Option<Intent> {
        let b = &self.r.body;
        let forecast = self.reserve()?;
        if b.vital.age < 3 || forecast.gap < 32 || b.hunger >= 4 {
            return None;
        }
        let h = self.r.house()?;
        let home = travel::at(h, self.s.cols);
        if b.carrying > 0 {
            if let Some(task) = self.share() {
                return Some(task);
            }
            if !self.avoiding_home()
                && !self.threatened_home()
                && self.clear_path(home)
                && self.site(home).check(self.s, self.stores, b, Store).is_ok()
            {
                return Some(Intent::new(Store, h));
            }
            return None;
        }
        if b.stamina < 5 || forecast.gap < 53 || self.local_weather().rain > 35 {
            return None;
        }
        self.restocks(forecast)
    }
    fn restocks(&self, forecast: Reserve) -> Option<Intent> {
        let b = &self.r.body;
        let m = b.strategy.as_ref()?;
        let at = self.r.motion.position;
        let h = self.r.house()?;
        let farm = self.garden_work();
        if let Some(task) = farm
            && task.action != Harvest
        {
            return Some(task);
        }
        // Compare garden output and gathering. Do not count another
        // person's unharvested crop as edible or a guaranteed destination.
        let urgency = forecast.gap.max(b.hunger * 8);
        let food = i32::from(b.capacity) * 14;
        let mut best = None;
        let mut consider = |task: Intent, p: Point, confidence: i32, gain: i32| {
            let distance = at.distance_squared(p).sqrt();
            let cost = task.action.duration().unwrap_or(0) as i32 / 5 + (distance / 5.) as i32;
            let risk = self.remembered_risk(p) + i32::from(sample(self.s, p).depth) * 3;
            let score = Prospect {
                gain,
                cost,
                risk,
                confidence,
            }
            .score(urgency);
            if score > 0 && best.is_none_or(|(s, _)| score > s) {
                best = Some((score, task));
            }
        };
        if let Some(task) = farm {
            consider(task, at, m.confidence(Harvest), food);
        }
        if let Some(task) = self.gather() {
            let p = self.destination(task).unwrap_or(at);
            if self.clear_path(p) {
                consider(task, p, m.confidence(task.action), food);
            }
        }
        let pantry = self.stores.yard(h)?.food;
        if pantry < 8 && self.sees_plaza() {
            let i = self.stores.common();
            let p = travel::at(i, self.s.cols);
            if self.clear_path(p) && self.site(p).check(self.s, self.stores, b, Take).is_ok() {
                consider(
                    Intent::new(Take, i),
                    p,
                    95,
                    i32::from(b.capacity.min(self.stores.granary)) * 14,
                );
            }
        }
        best.map(|(_, task)| task)
    }
}

impl Town {
    pub(in crate::town) fn preparedness(
        &self,
        s: &EcologySave,
        tick: u64,
        index: usize,
        private: bool,
    ) -> Value {
        let r = &self.residents[index];
        let Some(m) = &r.body.strategy else {
            return Value::Null;
        };
        let mut view = if private {
            m.personal(tick)
        } else {
            m.summary(tick)
        };
        if r.body.alive() {
            let d = self.decision(s, tick, index);
            if let Some(forecast) = d.reserve() {
                view["reserveTarget"] = json!(forecast.target);
                view["leanSeason"] = json!(forecast.lean_season);
                if private {
                    view["shortfall"] = json!(forecast.gap);
                }
            }
            if let Some(h) = r.house() {
                view["homeRisk"] = json!(m.risk(travel::at(h, s.cols), tick));
            }
        }
        view
    }
}
