use super::*;

impl Action {
    pub(in crate::town) fn gardening(self) -> bool {
        matches!(
            self,
            SortSeed | SowBeans | SowTurnip | Harvest | Compost | Water
        )
    }
}

impl Access {
    pub(in crate::town) fn garden_site(self, g: &Gardens) -> Option<usize> {
        g.sites
            .iter()
            .copied()
            .filter(|&i| self.at(i))
            .min_by(|&a, &b| {
                self.position
                    .distance_squared(travel::at(a, self.cols))
                    .total_cmp(&self.position.distance_squared(travel::at(b, self.cols)))
            })
    }
    fn patch(self, g: &Gardens) -> Result<(usize, usize), &'static str> {
        if !g.enabled() {
            return Err("no_garden");
        }
        let i = self.garden_site(g).ok_or("no_garden")?;
        let j = g.sites.iter().position(|&site| site == i).unwrap();
        Ok((j, i))
    }
    pub(in crate::town) fn check_farm(
        self,
        s: &EcologySave,
        g: &Gardens,
        b: &Human,
        a: Action,
        selective: bool,
    ) -> Result<(), &'static str> {
        let (j, i) = self.patch(g)?;
        let p = &g.patches[j];
        if b.stamina == 0 {
            return Err("exhausted");
        }
        match a {
            SortSeed if b.rations || b.carrying < u16::from(crate::food::SERVING.units) => {
                Err("no_material")
            }
            SortSeed if p.seeds.iter().all(|&n| n >= SEEDS) => Err("seed_full"),
            SowBeans | SowTurnip => {
                let k = p.sowing_site(s, i, a, selective)?;
                let at = sample(s, root(i, k, s.cols));
                if at.burning || at.depth > DEEP {
                    return Err("unsafe");
                }
                if p.seeds[usize::from(a == SowTurnip)] == 0 || g.counts.planted >= MAX_SAFE {
                    return Err("no_seed");
                }
                Ok(())
            }
            Harvest if b.carrying > 0 => Err("hands_full"),
            Harvest if p.pick(s, i).is_none() => Err("unripe"),
            Compost if p.scraps + p.compost >= BIN => Err("compost_full"),
            Compost if s.litter[i] == 0 => Err("no_litter"),
            Water if p.dry(s, i) == 0 => Err("not_dry"),
            Water if p.thirsty(s, i).is_none() => Err("no_water"),
            _ => Ok(()),
        }
    }
    // Access::execute rechecks range, hazards and inventory at completion.
    pub(in crate::town) fn farm(
        self,
        s: &mut EcologySave,
        g: &mut Gardens,
        b: &mut Human,
        a: Action,
        selective: bool,
    ) -> Result<(), &'static str> {
        let (j, i) = self.patch(g)?;
        let p = &mut g.patches[j];
        match a {
            SortSeed => {
                // A cut of mixed wild herbs contains propagules. Separate
                // one unit from the load, never turn rations into seeds.
                let first = (draw(s.seed ^ 0x7ab1, self.tick, i) % 2) as usize;
                let k = if p.seeds[first] >= SEEDS {
                    1 - first
                } else {
                    first
                };
                p.seeds[k] += 1;
                b.carrying -= 1;
                g.counts.sorted += 1;
            }
            SowBeans | SowTurnip => {
                let k = p.sowing_site(s, i, a, selective)?;
                let species = if a == SowBeans {
                    Variety::Beans
                } else {
                    Variety::Turnip
                };
                p.seeds[species as usize] -= 1;
                g.counts.planted += 1;
                p.crops[k] = Some(Crop {
                    id: g.counts.planted,
                    species,
                    born: self.tick,
                    next: self.tick + species.interval(),
                    biomass: 1,
                    energy: 14,
                });
            }
            Harvest => {
                let k = p.pick(s, i).ok_or("unripe")?;
                let mut crop = p.crops[k].take().unwrap();
                let saved = p.seed_cost(crop);
                let n = p.ready(crop).min(b.capacity as u8);
                p.seeds[crop.species as usize] += saved;
                crop.biomass -= saved + n;
                if crop.species == Variety::Beans {
                    p.crops[k] = Some(crop);
                } else {
                    deposit(s, i, u16::from(crop.biomass));
                }
                b.rations = true;
                b.carrying = u16::from(n);
                g.counts.harvested += u64::from(n);
            }
            Compost => {
                let n = s.litter[i].min(u32::from(8.min(BIN - p.scraps - p.compost))) as u8;
                if p.scraps == 0 {
                    p.ripen_at = self.tick + COMPOST_STEP;
                }
                s.litter[i] -= u32::from(n);
                p.scraps += n;
            }
            Water => {
                let at = p.thirsty(s, i).ok_or("no_water")?;
                if p.cistern > 0 {
                    let amount = p.cistern.min(2);
                    s.fine.as_mut().unwrap().pour(i, at, s.cols, amount);
                    s.cells[i][1] += amount;
                    p.cistern -= amount;
                } else if !s.fine.as_mut().unwrap().irrigate(i, at, s.cols) {
                    return Err("no_water");
                }
                g.counts.irrigated += 1;
            }
            _ => unreachable!(),
        }
        b.stamina -= 1;
        Ok(())
    }
}

impl Patch {
    // The first empty bed might be submerged, bone dry or stripped of minerals.
    // Resolve again at completion. Seeds do not claim a future vacancy.
    fn sowing_site(
        &self,
        s: &EcologySave,
        i: usize,
        action: Action,
        selective: bool,
    ) -> Result<usize, &'static str> {
        let first = self.open().ok_or("garden_full")?;
        if !selective {
            return Ok(first);
        }
        let needs = if action == SowBeans {
            Variety::Beans.moisture()
        } else {
            Variety::Turnip.moisture()
        };
        self.crops
            .iter()
            .enumerate()
            .filter_map(|(k, slot)| {
                if slot.is_some() {
                    return None;
                }
                let soil = sample(s, root(i, k, s.cols));
                if soil.depth > DEEP || soil.burning {
                    return None;
                }
                let minerals = soil.nutrients.saturating_add(self.compost);
                Some((
                    k,
                    (
                        soil.water >= needs && minerals > 0,
                        soil.water >= needs,
                        minerals.min(6),
                        soil.water,
                        std::cmp::Reverse(k),
                    ),
                ))
            })
            .max_by_key(|v| v.1)
            .map(|v| v.0)
            .ok_or("unsafe")
    }

    fn pick(&self, s: &EcologySave, i: usize) -> Option<usize> {
        self.crops
            .iter()
            .enumerate()
            .filter_map(|(k, c)| {
                let a = (*c)?;
                let at = sample(s, root(i, k, s.cols));
                (a.ripe() > 0 && at.depth <= DEEP && !at.burning).then_some((
                    k,
                    self.ready(a),
                    a.born,
                ))
            })
            .max_by_key(|&(_, n, born)| (n, std::cmp::Reverse(born)))
            .map(|(k, _, _)| k)
    }
}

impl Gardens {
    fn wash_source(&self, s: &EcologySave, access: Access) -> Option<(usize, usize)> {
        let (j, i) = access.patch(self).ok()?;
        let at = sample(s, travel::at(i, s.cols));
        (self.patches[j].cistern > 0
            && !at.burning
            && at.depth <= DEEP
            && (s.cells[i][1] < 100 || s.cells[i][4] < 40))
            .then_some((j, i))
    }
    pub(in crate::town) fn can_wash(&self, s: &EcologySave, access: Access) -> bool {
        self.wash_source(s, access).is_some()
    }
    pub(in crate::town) fn wash(
        &mut self,
        s: &mut EcologySave,
        access: Access,
    ) -> Result<(), &'static str> {
        let (j, i) = self.wash_source(s, access).ok_or("no_water")?;
        self.patches[j].cistern -= 1;
        // The rinse drains back into the catchment, with no second credit for rain.
        if s.cells[i][1] < 100 {
            s.cells[i][1] += 1;
            s.fine.as_mut().unwrap().drain_wash(i, s.cells[i][1]);
        } else {
            s.cells[i][4] += 1;
        }
        Ok(())
    }
    pub(in crate::town) fn picked(&mut self, action: Action, n: u8) {
        self.counts.picked += u64::from(n);
        if action == Clip {
            self.counts.clipped += 1;
        }
    }
    pub(in crate::town) fn seed_shortage(&self, i: usize) -> bool {
        self.enabled()
            && self
                .sites
                .iter()
                .copied()
                .position(|n| n == i)
                .is_some_and(|k| {
                    let p = &self.patches[k];
                    p.open().is_some() && p.seeds[0] + p.seeds[1] < 2
                })
    }
    pub(in crate::town) fn chores(
        &self,
        s: &EcologySave,
        i: usize,
        selective: bool,
    ) -> Vec<Action> {
        if !self.enabled() {
            return vec![];
        }
        let Some(j) = self.sites.iter().copied().position(|n| n == i) else {
            return vec![];
        };
        let p = &self.patches[j];
        let mut tasks = vec![];
        if p.count() > 0 && p.dry(s, i) > 0 {
            tasks.push(Water);
        }
        if let Ok(k) = p.sowing_site(s, i, SowTurnip, selective) {
            let here = root(i, k, s.cols);
            let water = sample(s, here).water;
            // If nobody can irrigate this bed, save seed for wetter days.
            let irrigation = p.cistern > 0
                || s.fine
                    .as_ref()
                    .is_some_and(|g| g.irrigation(i, here, s.cols).is_some());
            if water >= Variety::Turnip.moisture() {
                tasks.extend([SowTurnip, SowBeans]);
            } else if !self.explore() || irrigation {
                tasks.extend([SowBeans, SowTurnip]);
            } else if p.sowing_site(s, i, SowBeans, selective).is_ok_and(|slot| {
                sample(s, root(i, slot, s.cols)).water >= Variety::Beans.moisture()
            }) {
                tasks.push(SowBeans);
            }
        }
        if p.count() > 0 && p.scraps + p.compost < 12 && s.litter[i] >= 3 {
            tasks.push(Compost);
        }
        tasks
    }
}
