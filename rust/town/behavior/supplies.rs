//! Short food trips use only what is in sight. Check again after travelling.
use super::*;

impl Decision<'_> {
    pub(super) fn clear_path(&self, p: Point) -> bool {
        let from = self.r.motion.position;
        (1..=9).all(|n| !danger_at(self.s, from.toward(p, f64::from(n) * 25.)))
    }
    pub(super) fn closest_meal(&self, hint: Option<usize>) -> Option<Point> {
        let from = self.r.motion.position;
        self.stores
            .portions
            .visible(self.s, from, self.tick)
            .filter(|p| hint.is_none_or(|i| i == p.cell(self.s.cols)) && self.clear_path(*p))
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
        let pantry = self
            .stores
            .gardens
            .sites
            .iter()
            .copied()
            .chain(self.stores.works.public_sites())
            .chain(self.r.house())
            .filter(|&i| {
                self.sees(i)
                    && !self.site(from).at(i)
                    && self.clear_path(travel::at(i, self.s.cols))
            })
            .filter_map(|i| {
                let there = self.site(travel::at(i, self.s.cols));
                [Eat, TakeDry, Harvest, UnloadRack, Buy, Process]
                    .into_iter()
                    .find(|&a| there.check(self.s, self.stores, body, a).is_ok())
                    .map(|a| (Intent::new(a, i), travel::at(i, self.s.cols)))
            });
        let portion = self
            .closest_meal(None)
            .map(|p| (Intent::new(Pickup, p.cell(self.s.cols)), p));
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
                && (self.r.house().is_some() && self.r.house() == other.house()
                    || self.affect.social >= 40)
        });
        hungry.then(|| self.local(LeaveFood)).flatten()
    }
    // A frail rack or heavy rain can make keeping the batch indoors
    // worthwhile, even before the actor needs to eat.
    pub(super) fn salvage(&self) -> Option<Intent> {
        if !self.stores.permits_supply(UnloadRack) {
            return None;
        }
        let site = self.site(self.r.motion.position);
        let i = site.rack_site(self.stores)?;
        let (stock, _) = site.pantry(self.stores)?;
        if self.stores.rack_drying(i) == 0 || stock >= 24 {
            return None;
        }
        let heavy_rain = if self.stores.enabled(SupplyPolicy::Weather) {
            crate::terrain::weather::rain(self.s, i, self.tick) >= 42
        } else {
            let (_, rain, _) = crate::terrain::climate(self.s.day);
            crate::terrain::Terrain::local_rain(self.s, i, self.s.day, rain) >= 20
        };
        if self.stores.rack_frame(i) > 1 && !heavy_rain {
            return None;
        }
        if self.family.iter().any(|r| {
            r.body.working.is_some_and(|w| w.action == UnloadRack)
                && self.site(r.motion.position).at(i)
        }) {
            return None;
        }
        self.local(UnloadRack)
    }
    pub(super) fn preserve(&self, task: Action) -> Option<Intent> {
        if !self.stores.preserve_enabled() {
            return None;
        }
        let site = self.site(self.r.motion.position);
        let i = site.rack_site(self.stores)?;
        let (stock, _) = site.pantry(self.stores)?;
        if task == DryFood
            && (!preserving::Preserving::fair_weather(
                self.s,
                i,
                self.tick,
                self.stores.enabled(SupplyPolicy::Weather),
            ) || self.stores.permits_supply(UnloadRack) && self.stores.rack_frame(i) <= 1)
        {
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
