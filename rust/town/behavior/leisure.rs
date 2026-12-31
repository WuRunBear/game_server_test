use super::*;
use daily::Style;

impl Decision<'_> {
    fn style(&self) -> Style {
        Style::new(self.s.seed, self.index as u64)
    }

    fn company_near(&self) -> bool {
        let at = self.r.motion.position;
        self.guest_near
            || self.family.iter().enumerate().any(|(j, r)| {
                j != self.index
                    && r.body.alive()
                    && r.motion.position.distance_squared(at) <= mind::VOICE.powi(2)
                    && r.body.working.is_some_and(|w| {
                        w.action.leisure() && w.ends_at >= self.tick + daily::TOGETHER
                    })
                    && self.r.body.mind.trust(j) >= 0
            })
    }
    // The same free time can go to care, quiet recreation or active play.
    // The tree has already checked danger, carried goods, food and sleep.
    pub(super) fn personal_time(&self) -> Option<Intent> {
        let b = &self.r.body;
        if !self.stores.routines() || b.carrying > 0 || b.hunger >= 3 || b.vital.age < 3 {
            return None;
        }
        let n = &b.needs;
        let style = self.style();
        let shortage = self
            .r
            .house()
            .is_none_or(|h| self.sees(h) && self.stores.yard(h).is_some_and(|y| y.food < 8));
        let pressure = if shortage || b.hunger >= 2 { 25 } else { 0 };
        let wash = i32::from(n.dirt) + i32::from(style.tidy) / 4;
        let seeking = self.seeking_company();
        let join = self.stores.community() && n.company >= 18 && self.company_near();
        let leisure =
            i32::from(n.fun) + i32::from(self.affect.curiosity) / 6 + i32::from(style.playful) / 8;
        if wash >= 77 + pressure
            && wash >= leisure
            && let Some(clean) = self.local(Wash)
        {
            return Some(clean);
        }
        if !(join
            || leisure >= 68 + pressure
            || seeking && pressure == 0 && (n.fun >= 25 || self.visit().is_some()))
        {
            return None;
        }
        let active = i32::from(style.playful)
            + i32::from(self.affect.joy) / 2
            + if b.vital.age < 16 { 30 } else { 0 };
        let fatigue = i32::from(10 - b.stamina) * 6 + i32::from(self.affect.shelter) / 3;
        if active > 45 + fatigue
            && b.stamina >= 4
            && let Some(play) = self.local(Play)
        {
            return Some(play);
        }
        self.local(Unwind)
    }
    fn seeking_company(&self) -> bool {
        self.stores.community() && self.r.body.needs.company + self.affect.social / 4 >= 70
    }

    // Walking toward where someone was seen costs time, even if they leave.
    // Stop at a conversational distance. No forced participation or teleport.
    pub(super) fn visit(&self) -> Option<(usize, Point)> {
        let b = &self.r.body;
        let from = self.r.motion.position;
        if self.r.order.is_some()
            || !self.seeking_company()
            || b.stamina < 4
            || self.tick < b.needs.visit_at + CYCLE / 3
            || self.company_near()
        {
            return None;
        }
        self.family
            .iter()
            .enumerate()
            .filter_map(|(j, r)| {
                let p = r.motion.position;
                if j == self.index
                    || !r.body.alive()
                    || r.activity == Sleep
                    || r.motion.goal.is_some()
                    || !in_sight(from, p)
                    || b.mind.trust(j) < 0
                    || danger_at(self.s, p)
                {
                    return None;
                }
                let dist = from.distance_squared(p).sqrt();
                let active = r.body.working.is_some_and(|w| {
                    w.action.leisure()
                        && w.ends_at >= self.tick + daily::TOGETHER + (dist / HUMAN_STEP) as u64
                });
                let score = i32::from(b.mind.trust(j))
                    + i32::from(active) * 85
                    + i32::from(self.r.kin.partner == Some(j)) * 15
                    - (dist / 8.) as i32;
                Some((j, p, score))
            })
            .max_by_key(|(_, _, score)| *score)
            .and_then(|(j, p, _)| {
                let goal = p.toward(from, 18.);
                (from.distance_squared(p) > mind::VOICE.powi(2)
                    && (1..=9).all(|k| !danger_at(self.s, from.toward(goal, f64::from(k) * 25.))))
                .then_some((j, goal))
            })
    }
}
