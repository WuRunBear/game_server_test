//! Housing pressure, distance to food and nearby surplus compete for the
//! same bundles. A plan doesn't entitle anyone to a plot or to a meal.
use super::*;
use building::Kind;

impl Decision<'_> {
    pub(super) fn expand(&self) -> Option<Intent> {
        let b = &self.r.body;
        if !self.stores.enabled(SupplyPolicy::Vital) || b.vital.age < 12 || b.hunger >= 4 {
            return None;
        }
        let h = self.r.house();
        let origin = self.r.motion.position;
        let at = |i| travel::at(i, self.s.cols);
        let range = |i| origin.distance_squared(at(i)).sqrt();
        let sees = |i| range(i) <= SIGHT;
        let near = |i| sees(i) && self.clear_path(at(i));
        let projects = &self.stores.works.projects;
        let yard = h.filter(|&i| sees(i)).and_then(|i| self.stores.yard(i));
        let crowded = h.is_some()
            && self
                .family
                .iter()
                .filter(|p| p.house() == h && p.body.alive() && in_sight(origin, p.motion.position))
                .count()
                >= 4;
        let from_home = h.map_or(0., range);
        let unsafe_home =
            self.threatened_home() || h.is_some_and(|i| sees(i) && danger_at(self.s, at(i)));
        let displaced = h.is_none() || from_home > SIGHT || unsafe_home;
        let rooted = h.is_some_and(|i| self.stores.works.is_hut(i));
        let pioneering = displaced
            && b.carrying >= 4
            && !b.rations
            && (unsafe_home || from_home > SIGHT * 1.5 && b.mind.bias(origin, self.tick) > 0);
        // Home is remembered. Empty beds, food and work elsewhere must be seen.
        if let Some(site) = self.safer_hut() {
            return Some(Intent::new(Settle, site));
        }
        if !self.housing_warning()
            && (crowded || pioneering || unsafe_home || self.r.kin.partner.is_some() || !rooted)
            && let Some(hut) = projects
                .iter()
                .filter(|p| {
                    p.kind == Kind::Hut
                        && p.ready()
                        && Some(p.site) != h
                        && near(p.site)
                        && self.remembered_risk(at(p.site)) < 60
                })
                .filter(|p| {
                    let occupants = self.family.iter().enumerate().filter(|(_, r)| {
                        r.house() == Some(p.site)
                            && r.body.alive()
                            && in_sight(origin, r.motion.position)
                    });
                    let partner = occupants
                        .clone()
                        .any(|(j, _)| self.r.kin.partner == Some(j));
                    let load = occupants.count();
                    load < 4
                        && (h.is_none()
                            || partner && !rooted
                            || load < 2
                                && (unsafe_home
                                    || (!rooted && p.helped(self.index))
                                    || pioneering
                                        && from_home > range(p.site) + 200.
                                        && (p.helped(self.index) || load > 0)))
                })
                .min_by_key(|p| range(p.site) as usize)
        {
            return Some(Intent::new(Settle, hut.site));
        }
        if b.stamina < 3 {
            return None;
        }
        // A field needs a seed gathered elsewhere. The picker can keep it,
        // return it to their household, or start the next crop here.
        if let Some(i) = self.site(origin).garden_site(&self.stores.gardens)
            && projects
                .iter()
                .any(|p| p.site == i && p.kind == Kind::Field && p.ready())
        {
            if self.stores.gardens.seed_shortage(i)
                && let Some(task) = self.local(SortSeed)
            {
                return Some(task);
            }
            if let Some(task) = self.garden_work() {
                return Some(task);
            }
        }
        if b.carrying == 0 {
            return None;
        }
        let surplus = yard.is_some_and(|y| y.food >= 14);
        let can_build = !b.rations && b.carrying >= 2 && (surplus || displaced || b.carrying >= 6);
        let willing = |i| {
            !self.family.iter().any(|p| {
                p.body.working.is_some_and(|w| w.action.construction())
                    && in_sight(origin, p.motion.position)
                    && p.cell == i
            })
        };
        if can_build
            && let Some(job) = projects
                .iter()
                .filter(|p| {
                    !p.ready()
                        && near(p.site)
                        && (!self.housing_warning()
                            || p.kind == Kind::Hut && sample(self.s, at(p.site)).depth < 5)
                })
                .min_by_key(|p| {
                    let reputation = p.crew().map(|j| b.mind.trust(j)).max().unwrap_or(0);
                    range(p.site) as i32
                        - i32::from(reputation)
                        - if p.helped(self.index) {
                            20
                        } else {
                            i32::from(self.affect.social)
                        }
                })
        {
            return Some(Intent::new(Construct, job.site));
        }
        if !b.rations
            && b.carrying >= 4
            && (surplus || displaced)
            && let Some(p) = projects.iter().find(|p| {
                p.kind == Kind::Field
                    && p.ready()
                    && near(p.site)
                    && self.stores.gardens.seed_shortage(p.site)
            })
        {
            return Some(Intent::new(SortSeed, p.site));
        }
        if !b.rations
            && (surplus || displaced)
            && self.affect.social >= 35
            && let Some(i) = self
                .stores
                .works
                .public_sites()
                .filter(|&i| near(i) && self.stores.public_stock(i) < 10)
                .min_by_key(|&i| range(i) as u32)
        {
            return Some(Intent::new(Store, i));
        }
        if !can_build || b.stamina < 4 || (h.is_some() && !pioneering && !surplus) {
            return None;
        }
        if self.housing_warning() {
            return self.home_site().map(|i| Intent::new(BuildHut, i));
        }
        let nearby = |k| projects.iter().any(|p| p.kind == k && sees(p.site));
        // A completed, full hut is not a reason to stop building.
        let task = if h.is_none()
            || (crowded || pioneering || unsafe_home)
                && !nearby(Kind::Hut)
                && (self.affect.shelter >= 35 || pioneering || unsafe_home)
        {
            BuildHut
        } else if !nearby(Kind::Field) && (!displaced || nearby(Kind::Hut)) {
            BuildField
        } else if !nearby(Kind::Depot)
            && !self.sees_plaza()
            && self.affect.social >= 45
            && (nearby(Kind::Hut) || nearby(Kind::Field))
        {
            BuildDepot
        } else {
            return None;
        };
        if task == BuildHut && self.r.outlook.is_some() {
            return self.home_site().map(|i| Intent::new(task, i));
        }
        visible(origin, self.s.cols)
            .filter(|&i| {
                near(i)
                    && willing(i)
                    && (task != BuildField || {
                        let soil = sample(self.s, at(i));
                        soil.water >= 12 && soil.nutrients > 0
                    })
                    && self.site(at(i)).check(self.s, self.stores, b, task).is_ok()
            })
            .max_by_key(|&i| {
                let soil = sample(self.s, at(i));
                let water = i32::from(soil.water);
                let nutrients = i32::from(soil.nutrients);
                let suitability = if task == BuildField {
                    2 * nutrients + water
                } else {
                    i32::from(self.s.cells[i][0]) - water - 10 * i32::from(soil.depth)
                };
                let gap = h.map_or(0, |home| at(i).distance_squared(at(home)).sqrt() as i32);
                suitability - range(i) as i32 / 2 - 2 * self.remembered_risk(at(i))
                    + if task == BuildHut {
                        gap.min(340) / 2
                    } else {
                        0
                    }
            })
            .map(|i| Intent::new(task, i))
    }
}
