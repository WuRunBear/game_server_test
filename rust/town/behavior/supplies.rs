//! Short food trips use only what is in sight. Check again after travelling.
use super::*;

impl Decision<'_> {
    fn clear_path(&self, p: Point) -> bool {
        let from = self.r.motion.position;
        (1..=9).all(|n| !danger_at(self.s, from.toward(p, f64::from(n) * 25.)))
    }
    pub(super) fn closest_meal(&self, hint: Option<usize>) -> Option<Point> {
        let from = self.r.motion.position;
        self.stores
            .portions
            .visible(self.s, from, self.tick)
            .filter(|p| hint.is_none_or(|i| i == p.cell(COLS)) && self.clear_path(*p))
            .min_by(|a, b| {
                from.distance_squared(*a)
                    .total_cmp(&from.distance_squared(*b))
            })
    }
    pub(super) fn visible_meal(&self) -> Option<Intent> {
        let body = &self.r.body;
        if !self.stores.enabled(SupplyPolicy::Routes) || body.carrying > 0 {
            return None;
        }
        let from = self.r.motion.position;
        let pantry = HOMES
            .into_iter()
            .chain([COMMON])
            .filter(|&i| self.sees(i) && !self.site(from).at(i) && self.clear_path(center(i)))
            .filter_map(|i| {
                let there = self.site(center(i));
                [Eat, TakeDry, Harvest, Buy, Process]
                    .into_iter()
                    .find(|&a| there.check(self.s, self.stores, body, a).is_ok())
                    .map(|a| (Intent::new(a, i), center(i)))
            });
        let portion = self
            .closest_meal(None)
            .map(|p| (Intent::new(Pickup, p.cell(COLS)), p));
        pantry
            .chain(portion)
            .min_by_key(|(task, p)| {
                let trip = from.distance_squared(*p).sqrt() / HUMAN_STEP;
                let extra = if task.action == Eat {
                    0
                } else {
                    task.action.duration().unwrap()
                };
                trip as u64 + extra
            })
            .map(|(intent, _)| intent)
    }
    pub(super) fn share(&self) -> Option<Intent> {
        if !self.stores.enabled(SupplyPolicy::Sharing) {
            return None;
        }
        let from = self.r.motion.position;
        let hungry = self.family.iter().any(|other| {
            other.body.alive()
                && other.body.hunger >= 6
                && other.body.carrying == 0
                && from.distance_squared(other.motion.position) <= (REACH * 2.).powi(2)
                && (self.r.house() == other.house() || self.affect.social >= 40)
        });
        hungry.then(|| self.local(LeaveFood)).flatten()
    }
    pub(super) fn preserve(&self, task: Action) -> Option<Intent> {
        if !self.stores.preserve_enabled() {
            return None;
        }
        let site = self.site(self.r.motion.position);
        let i = site.rack_site()?;
        let (stock, _) = site.pantry(self.stores)?;
        if task == DryFood && !preserving::Preserving::fair_weather(self.s, i, self.tick) {
            return None;
        }
        if stock < if task == BuildRack { 12 } else { 24 }
            || self.family.iter().any(|r| {
                r.body.working.is_some_and(|w| w.action == task)
                    && self.site(r.motion.position).at(i)
            })
        {
            return None;
        }
        self.local(task)
    }
}
