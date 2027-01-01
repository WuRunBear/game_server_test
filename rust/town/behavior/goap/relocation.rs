//! Extend a chosen move with local, optional pantry operations. The
//! household changes only after the actual Settle receipt, even on reload.
use super::*;

impl Plan {
    pub(super) fn with_household_load(mut self, d: &Decision<'_>) -> Self {
        use Step::*;
        let Some(old) = d.r.house() else {
            return self;
        };
        let to = match self.steps.as_slice() {
            [Go(to), Do(Settle)] => *to,
            [Do(Settle)] => d.r.motion.position,
            _ => return self,
        };
        let target = to.cell(d.s.cols);
        if old == target {
            return self;
        }
        self.goal = Goal::Relocate;
        let from = d.r.motion.position;
        let hands = d.r.body.carrying;
        let mut load = hands;
        // Never send anyone back to a flooded house to fetch a load.
        // Leave a meal for each visible housemate when taking provisions.
        if hands == 0
            && matches!(self.steps.first(), Some(Go(_)))
            && d.site(from).at(old)
            && d.local(Take) == Some(Intent::new(Take, old))
            && d.r.body.hunger < 4
            && sample(d.s, from).depth < 10
            && let Some(y) = d.stores.yard(old)
        {
            let reserve = d
                .family
                .iter()
                .enumerate()
                .filter(|(i, m)| {
                    *i != d.index
                        && m.body.alive()
                        && m.house() == Some(old)
                        && in_sight(from, m.motion.position)
                })
                .count()
                * 2;
            let amount = y.food.min(d.r.body.capacity);
            if amount > 0 && usize::from(y.food - amount) >= reserve {
                self.steps.insert(0, Do(Take));
                self.cost += Take.duration().unwrap();
                load = amount;
            }
        }
        if load > 0 && d.stores.yard(target).is_some_and(|y| y.food < CAP) {
            self.steps.push(Do(Store));
            self.cost += Store.duration().unwrap();
        }
        self
    }

    pub(super) fn valid_move(&self, r: &Resident, stores: &Stores) -> bool {
        use Step::*;
        let cols = stores.cols();
        let Some(home) = r.house() else { return false };
        let at = r.motion.position;
        let mut remaining = self.steps.as_slice();
        if let [Do(Store)] = remaining {
            // A perishable load may spoil while storage is underway.
            // The action will then fail its normal completion check.
            return home == at.cell(cols)
                && r.outlook
                    .as_ref()
                    .is_some_and(|o| o.housing.moved_since(self.since));
        }
        if let [Do(Take), Go(_), ..] = remaining {
            if r.body.carrying > 0
                || at.distance_squared(travel::at(home, cols)) > actions::SITE_RADIUS.powi(2)
            {
                return false;
            }
            remaining = &remaining[1..];
        }
        let to = if let [Go(to), rest @ ..] = remaining {
            remaining = rest;
            *to
        } else {
            at
        };
        if ![to.x, to.y]
            .into_iter()
            .all(|v| (0.0..(cols * 100) as f64).contains(&v))
        {
            return false;
        }
        let destination = to.cell(cols);
        destination != home
            && stores.works.is_hut(destination)
            && to.distance_squared(travel::at(destination, cols)) <= 45. * 45.
            && matches!(remaining, [Do(Settle)] | [Do(Settle), Do(Store)])
    }
}
