//! Local flood prevention. A wet patch alone gives no reason to disturb it.
//! Check both banks again on arrival; a walk never reserves an outlet.
use super::*;
use search::Opportunity;

impl Decision<'_> {
    pub(super) fn drainage_options(&self, ops: &mut Vec<Opportunity>) {
        let b = &self.r.body;
        if b.vital.age < 12 || b.hunger >= 6 {
            return;
        }
        let at = self.r.motion.position;
        for i in visible(at, self.s.cols) {
            if let Some(value) = self.drain_bid(i) {
                let center = travel::at(i, self.s.cols);
                let here = at.distance_squared(center) <= 45. * 45.
                    && sample(self.s, at).depth <= sample(self.s, center).depth;
                ops.push(wishes::bid(
                    DigDrain,
                    Some(if here { at } else { center }),
                    value,
                ));
            }
        }
    }

    pub(super) fn drain_bid(&self, i: usize) -> Option<i32> {
        let s = self.s;
        let drains = &self.stores.drains;
        let water = s.cells[i][4];
        let deepen = drains.can_deepen(i);
        // Survey the whole rim before picking the lowest neighbour. No
        // information about a concealed outlet or future rain is available.
        if !land(s, i)
            || (drains.has(i) && !deepen)
            || (water < 4
                && (s.cells[i][1] < 58 || crate::terrain::weather::rain(s, i, self.tick) < 15))
            || !adjacent(i, s.cols).all(|j| self.sees(j))
            || sample(s, travel::at(i, s.cols)).depth >= safety::ALERT
            || (!deepen && s.cells[i][1] >= 95 && !drains.flow_possible(s, i))
        {
            return None;
        }
        let to = drains.outlet(s, i)?;
        let developed = |j| {
            self.stores.works.site(j).is_some()
                || self.stores.yard(j).is_some()
                || self.stores.gardens.sites.contains(&j)
        };
        // Estimate what would happen if all the visible ponding moved
        // downstream before any of it could soak in.
        // Deepening keeps the same outlet and only adds storage.
        if !deepen
            && land(s, to)
            && (developed(to)
                || sample(s, travel::at(to, s.cols))
                    .depth
                    .saturating_add(water)
                    >= safety::ALERT)
        {
            return None;
        }
        let at = self.r.motion.position;
        let home = self.r.house() == Some(i);
        let camp = !home && !developed(i);
        if camp && at.cell(s.cols) != i {
            return None;
        }
        let mut others = 0;
        for (n, r) in self.family.iter().enumerate() {
            let p = r.motion.position;
            if n == self.index || !r.body.alive() || !in_sight(at, p) {
                continue;
            }
            let present = p.cell(s.cols) == i;
            if present && r.body.working.is_some_and(|w| w.action == DigDrain)
                || r.walking_to(DigDrain).is_some_and(|q| q.cell(s.cols) == i)
            {
                return None;
            }
            others += usize::from(present);
        }
        let value = if home {
            96
        } else if camp {
            82
        } else {
            89
        };
        (!camp || others >= 2).then_some(value + 4 * i32::from(water))
    }
}
