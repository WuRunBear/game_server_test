//! Housing pressure, distance to food and nearby surplus compete for the
//! same bundles. A plan doesn't entitle anyone to a plot or to a meal.
use super::*;
use building::Kind;

struct Demand {
    crowded: bool,
    unsafe_home: bool,
    displaced: bool,
    pioneering: bool,
    surplus: bool,
}

impl Decision<'_> {
    fn demand(&self) -> Demand {
        let b = &self.r.body;
        let h = self.r.house();
        let origin = self.r.motion.position;
        let at = |i| travel::at(i, self.s.cols);
        let yard = h
            .filter(|&i| self.sees(i))
            .and_then(|i| self.stores.yard(i));
        let crowded = h.is_some()
            && self
                .family
                .iter()
                .filter(|p| p.house() == h && p.body.alive() && in_sight(origin, p.motion.position))
                .count()
                >= 4;
        let from_home = h.map_or(0., |i| self.range(i));
        let unsafe_home =
            self.threatened_home() || h.is_some_and(|i| self.sees(i) && danger_at(self.s, at(i)));
        let displaced = h.is_none() || from_home > SIGHT || unsafe_home;
        let pioneering = displaced
            && b.carrying >= 4
            && !b.rations
            && (unsafe_home || from_home > SIGHT * 1.5 && b.mind.bias(origin, self.tick) > 0);
        Demand {
            crowded,
            unsafe_home,
            displaced,
            pioneering,
            surplus: yard.is_some_and(|y| y.food >= 14),
        }
    }

    fn range(&self, site: usize) -> f64 {
        self.r
            .motion
            .position
            .distance_squared(travel::at(site, self.s.cols))
            .sqrt()
    }

    fn near_site(&self, site: usize) -> bool {
        self.sees(site) && self.clear_path(travel::at(site, self.s.cols))
    }

    // Home is remembered. Empty beds, food and work elsewhere must be seen.
    fn vacancies(&self, d: &Demand) -> impl Iterator<Item = usize> {
        let origin = self.r.motion.position;
        let h = self.r.house();
        let rooted = h.is_some_and(|i| self.stores.works.is_hut(i));
        let looking = !self.housing_warning()
            && (d.crowded
                || d.pioneering
                || d.unsafe_home
                || self.r.kin.partner.is_some()
                || !rooted);
        self.stores
            .works
            .projects
            .iter()
            .filter(move |p| {
                looking
                    && p.kind == Kind::Hut
                    && p.ready()
                    && Some(p.site) != h
                    && self.near_site(p.site)
                    && self.remembered_risk(travel::at(p.site, self.s.cols)) < 60
            })
            .filter(move |p| {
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
                            && (d.unsafe_home
                                || (!rooted && p.helped(self.index))
                                || d.pioneering
                                    && h.is_some_and(|home| {
                                        self.range(home) > self.range(p.site) + 200.
                                    })
                                    && (p.helped(self.index) || load > 0)))
            })
            .map(|p| p.site)
    }

    fn jobs(&self) -> impl Iterator<Item = (&building::Project, i32)> {
        self.stores
            .works
            .projects
            .iter()
            .filter(|p| {
                !p.ready()
                    && self.near_site(p.site)
                    && (!self.housing_warning()
                        || p.kind == Kind::Hut
                            && sample(self.s, travel::at(p.site, self.s.cols)).depth < 5)
            })
            .map(|p| {
                let reputation = p
                    .crew()
                    .map(|j| self.r.body.mind.trust(j))
                    .max()
                    .unwrap_or(0);
                let interest = if p.helped(self.index) {
                    20
                } else {
                    i32::from(self.affect.social)
                };
                (p, i32::from(reputation) + interest)
            })
    }

    // A job can be worth doing before the observer has bundles or stamina.
    // The planner checks the cost of getting both at the point of use.
    pub(super) fn projects(&self, mut offer: impl FnMut(Action, usize, i32)) {
        let b = &self.r.body;
        if !self.stores.enabled(SupplyPolicy::Vital) || b.vital.age < 12 {
            return;
        }
        let safer = self.safer_hut();
        if let Some(site) = safer {
            offer(Settle, site, 99);
        }
        if b.hunger >= 4 {
            return;
        }
        let d = self.demand();
        let mut vacancy = safer.is_some();
        for i in self.vacancies(&d) {
            vacancy = true;
            offer(Settle, i, 90);
        }
        if b.rations {
            return;
        }
        let conserving = !d.displaced && !d.surplus && b.carrying < 6;
        let mut unfinished_hut = false;
        for (job, interest) in self.jobs() {
            let bonus = self.follow_up(job.site);
            if conserving && (bonus == 0 || b.carrying < 2) {
                continue;
            }
            unfinished_hut |= job.kind == Kind::Hut;
            offer(
                Construct,
                job.site,
                72 + (interest / 8).clamp(-10, 10) + bonus,
            );
        }
        if conserving {
            return;
        }
        for task in self.proposals(&d) {
            if task == BuildHut && (vacancy || unfinished_hut) {
                continue;
            }
            if self.family.iter().any(|p| {
                p.body.working.is_some_and(|w| w.action == task)
                    && in_sight(self.r.motion.position, p.motion.position)
            }) {
                continue;
            }
            let site = if task == BuildHut {
                self.home_site()
            } else {
                self.plot(task)
            };
            if let Some(i) = site {
                offer(task, i, 65);
            }
        }
    }

    // The original town uses the first available kind of work.
    pub(super) fn expand(&self) -> Option<Intent> {
        let b = &self.r.body;
        if !self.stores.enabled(SupplyPolicy::Vital) || b.vital.age < 12 || b.hunger >= 4 {
            return None;
        }
        let d = self.demand();
        if let Some(site) = self.vacancies(&d).min_by_key(|&i| self.range(i) as usize) {
            return Some(Intent::new(Settle, site));
        }
        if b.stamina < 3 {
            return None;
        }
        // A field needs a seed gathered elsewhere. The picker can keep it,
        // return it to their household, or start the next crop here.
        let projects = &self.stores.works.projects;
        if let Some(i) = self
            .site(self.r.motion.position)
            .garden_site(&self.stores.gardens)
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
        let contribute = d.surplus || d.displaced;
        let can_build = !b.rations && b.carrying >= 2 && (contribute || b.carrying >= 6);
        if can_build
            && let Some((job, _)) = self
                .jobs()
                .min_by_key(|&(job, interest)| self.range(job.site) as i32 - interest)
        {
            return Some(Intent::new(Construct, job.site));
        }
        if !b.rations
            && contribute
            && b.carrying >= 4
            && let Some(p) = projects.iter().find(|p| {
                p.kind == Kind::Field
                    && p.ready()
                    && self.near_site(p.site)
                    && self.stores.gardens.seed_shortage(p.site)
            })
        {
            return Some(Intent::new(SortSeed, p.site));
        }
        if !b.rations
            && contribute
            && self.affect.social >= 35
            && let Some(i) = self
                .stores
                .works
                .public_sites()
                .filter(|&i| self.near_site(i) && self.stores.public_stock(i) < 10)
                .min_by_key(|&i| self.range(i) as u32)
        {
            return Some(Intent::new(Store, i));
        }
        if !can_build || b.stamina < 4 {
            return None;
        }
        let task = self.proposals(&d).next()?;
        self.plot(task).map(|i| Intent::new(task, i))
    }

    fn proposals(&self, d: &Demand) -> impl Iterator<Item = Action> {
        let nearby = |k| {
            self.stores
                .works
                .projects
                .iter()
                .any(|p| p.kind == k && self.sees(p.site))
        };
        let housed = self.r.house().is_some();
        let invest = d.pioneering || d.surplus;
        // A completed, full hut is not a reason to stop building.
        let hut = !housed
            || self.housing_warning()
            || invest
                && (d.crowded || d.pioneering || d.unsafe_home)
                && !nearby(Kind::Hut)
                && (self.affect.shelter >= 35 || d.pioneering || d.unsafe_home);
        let develop = housed && invest && !self.housing_warning();
        let field = develop && !nearby(Kind::Field) && (!d.displaced || nearby(Kind::Hut));
        let depot = develop
            && !nearby(Kind::Depot)
            && !self.sees_plaza()
            && self.affect.social >= 45
            && (nearby(Kind::Hut) || nearby(Kind::Field));
        [
            hut.then_some(BuildHut),
            field.then_some(BuildField),
            depot.then_some(BuildDepot),
        ]
        .into_iter()
        .flatten()
    }

    fn plot(&self, task: Action) -> Option<usize> {
        let h = self.r.house();
        let origin = self.r.motion.position;
        let at = |i| travel::at(i, self.s.cols);
        let willing = |i| {
            !self.family.iter().any(|p| {
                p.body.working.is_some_and(|w| w.action.construction())
                    && in_sight(origin, p.motion.position)
                    && p.cell == i
            })
        };
        visible(origin, self.s.cols)
            .filter(|&i| {
                self.clear_path(at(i))
                    && willing(i)
                    && (task != BuildField || {
                        let soil = sample(self.s, at(i));
                        soil.water >= 12 && soil.nutrients > 0
                    })
                    && if self.r.outlook.is_some() {
                        land(self.s, i) && self.stores.works.site(i).is_none()
                    } else {
                        self.site(at(i))
                            .check(self.s, self.stores, &self.r.body, task)
                            .is_ok()
                    }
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
                suitability - self.range(i) as i32 / 2 - 2 * self.remembered_risk(at(i))
                    + if task == BuildHut {
                        gap.min(340) / 2
                    } else {
                        0
                    }
            })
    }
}

#[test]
fn an_empty_handed_observer_can_compare_a_vacancy_and_several_visible_jobs() {
    let mut w = crate::World::open("town-pioneers", "town", 128, None).unwrap();
    let crate::world::Scene::Landscape(scene) = &mut w.scene else {
        unreachable!()
    };
    let t = scene.town.as_mut().unwrap();
    let s = &mut scene.eco.state;
    s.fine = None;
    s.cells.fill([60, 40, 0, 0, 0]);
    s.burn_age.fill(0);
    let i = s.cols * 64 + 64;
    let r = &mut t.residents[0];
    r.cell = i;
    r.motion = Motion::at(travel::at(i, s.cols));
    r.body = Human::new(8, 0);
    r.body.stamina = 1;
    for (site, task, rounds) in [
        (i, BuildHut, 8),
        (i + 1, BuildField, 1),
        (i - 1, BuildHut, 1),
        (i + 3, BuildDepot, 1),
    ] {
        let access = t.decision(s, 100, 1).site(travel::at(site, s.cols));
        for n in 0..rounds {
            let mut builder = Human::new(8, 0);
            builder.carrying = 2;
            access.build(
                &mut t.stores,
                &mut builder,
                if n == 0 { task } else { Construct },
            );
        }
    }
    let inspect = |s: &EcologySave| {
        let mut options = vec![];
        t.decision(s, 101, 0)
            .projects(|a, site, _| options.push((a, site)));
        options
    };
    let options = inspect(s);
    assert_eq!(options.len(), 3);
    assert!(options.contains(&(Settle, i)));
    assert!(options.contains(&(Construct, i + 1)));
    assert!(options.contains(&(Construct, i - 1)));
    s.cells[i + 1][4] = 40;
    assert!(!inspect(s).contains(&(Construct, i + 1)));
    assert_eq!(t.residents[0].house(), None);
    assert_eq!(t.residents[0].body.carrying, 0);
}
