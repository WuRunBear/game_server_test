use super::*;
mod atlas;
mod landings;
mod sight;
use serde_json::{Value, json};

impl Town {
    pub(super) fn name(&self, index: usize) -> String {
        const FAMILIES: [&str; 10] = ["林", "周", "陈", "叶", "田", "江", "顾", "沈", "苏", "方"];
        const GIVEN: [&str; 10] = ["远", "青", "安", "秋", "禾", "澜", "宁", "舟", "竹", "松"];
        if index >= self.stores.founders() {
            return format!("新生居民 {}", index + 1);
        }
        if self.stores.scattered() {
            let n = index / FAMILIES.len();
            return format!(
                "{}{}{}",
                FAMILIES[index % FAMILIES.len()],
                GIVEN[n / GIVEN.len()],
                GIVEN[n % GIVEN.len()]
            );
        }
        format!(
            "{}{}",
            FAMILIES[index / FAMILY % FAMILIES.len()],
            GIVEN[(index + index / FAMILY * 2) % GIVEN.len()]
        )
    }
}

fn position(i: usize, cols: usize) -> (usize, usize) {
    ((i % cols) * 100 + 50, (i / cols) * 100 + 50)
}

impl crate::World {
    pub fn town_center(&self) -> Option<(f64, f64)> {
        let crate::world::Scene::Landscape(l) = &self.scene else {
            return None;
        };
        let p = l.town.as_ref()?.stores.entry();
        Some((p.x, p.y))
    }

    /// Advance an unoccupied town and count only settled bites. Resolve each
    /// roster slot before the next tick can reorder it. Keep the report out
    /// of saves and the normal server loop.
    pub fn survey_town_grazing(&mut self, ticks: u64) -> Result<Value, String> {
        if !self.online.is_empty()
            || ticks > CYCLE
            || ticks > crate::ecology::MAX_SAFE - self.tick
            || !matches!(&self.scene,crate::world::Scene::Landscape(l) if l.town.is_some())
        {
            return Err("expected an offline town and at most one day".into());
        }
        let crate::world::Scene::Landscape(l) = &mut self.scene else {
            unreachable!()
        };
        l.town.as_mut().unwrap().wildlife.start_demography();
        let mut wild = std::collections::HashSet::new();
        let mut stock = std::collections::HashSet::new();
        let (mut wild_bites, mut stock_bites, mut shared) = (0_u64, 0_u64, 0_u64);
        for _ in 0..ticks {
            self.advance_empty(1)?;
            let crate::world::Scene::Landscape(l) = &self.scene else {
                unreachable!()
            };
            let t = l.town.as_ref().unwrap();
            for (who, half) in l.eco.fauna.bites.diners() {
                shared += u64::from(half);
                match who {
                    Consumer::Wild(i) => {
                        wild.insert(t.wildlife.diner_id(i));
                        wild_bites += 1;
                    }
                    Consumer::Domestic(i) => {
                        stock.insert(t.stock.diner_id(i));
                        stock_bites += 1;
                    }
                }
            }
        }
        let crate::world::Scene::Landscape(l) = &mut self.scene else {
            unreachable!()
        };
        let life = l.town.as_mut().unwrap().wildlife.take_demography();
        Ok(
            json!({"life":life, "wildDiners":wild.len(),"stockDiners":stock.len(),"wildBites":wild_bites,
            "stockBites":stock_bites,"sharedBites":shared,"grassRemoved":wild_bites+stock_bites-shared}),
        )
    }

    /// Offline trial totals without a player session or access to credentials.
    pub fn town_census(&self) -> Option<Value> {
        let crate::world::Scene::Landscape(l) = &self.scene else {
            return None;
        };
        let t = l.town.as_ref()?;
        let mut row = t.summary(&l.eco.state);
        row["day"] = json!(l.eco.state.day);
        let living = || t.residents.iter().filter(|r| r.body.alive());
        row["floods"] = json!(
            t.residents
                .iter()
                .map(|r| r.body.climate_log.floods)
                .sum::<u64>()
        );
        row["submerged"] = json!(
            living()
                .filter(
                    |r| crate::environment::sample(&l.eco.state, r.motion.position).depth
                        > crate::environment::DEEP
                )
                .count()
        );
        row["soaked"] = json!(living().filter(|r| r.body.exposure.wet >= 80).count());
        row["severe"] = json!(living().filter(|r| r.body.vital.sick >= 6).count());
        row["barter"] = t.barter.census();
        use life::Death::*;
        for (name, cause) in [
            ("drowned", Drowned),
            ("injuries", Injury),
            ("starved", Starved),
            ("illness", Illness),
            ("oldAge", Age),
        ] {
            row[name] = json!(
                t.residents
                    .iter()
                    .filter(|r| r.body.vital.death == Some(cause))
                    .count()
            );
        }
        let market = t.stores.market.view();
        for key in ["sales", "wages", "losses", "raw", "meals"] {
            row[key] = market[key].clone()
        }
        let living = || t.residents.iter().filter(|r| r.body.alive());
        row["memories"] = json!(living().map(|r| r.body.mind.count()).sum::<usize>());
        row["reports"] = json!(living().map(|r| r.body.mind.reports()).sum::<usize>());
        row["beds"] = json!(t.stores.yards.iter().filter(|y| y.bed > 0).count());
        row["couples"] = json!(
            living()
                .filter(|r| r.kin.partner.is_some_and(|j| t.residents[j].body.alive()))
                .count()
                / 2
        );
        row["baskets"] = json!(
            t.residents
                .iter()
                .filter(|r| r.body.trade.basket > 0)
                .count()
        );
        row["materials"] = json!(t.material());
        row["foxes"] = json!(l.eco.state.foxes.len());
        // Count only complete inland windows. These are sampling units, never
        // simulation boundaries, and the animals are counted from live indices.
        let s = &l.eco.state;
        let mut bins = [0usize; 4];
        for y in (0..s.cols / 4).map(|v| v * 4) {
            'block: for x in (0..s.cols / 4).map(|v| v * 4) {
                let mut mask = 0;
                for row in y..y + 4 {
                    for i in row * s.cols + x..row * s.cols + x + 4 {
                        if s.cells[i][0] == 0 {
                            continue 'block;
                        }
                        mask |= usize::from(s.cells[i][3] > 0) | (usize::from(s.voles[i] > 0) << 1);
                    }
                }
                bins[mask] += 1;
            }
        }
        row["habitats"] = json!({"wildBlocks": bins.iter().sum::<usize>(), "emptyPreyBlocks":bins[0], "preyCaughtToday":s.events.kills+s.events.vole_kills,
            "rabbitBlocks": bins[1]+bins[3], "voleBlocks": bins[2]+bins[3], "mixedBlocks": bins[3]});
        row["largeGrass"] = json!(l.eco.state.rooted.as_ref()?.large_grass());
        row["minerals"] = json!(
            l.eco
                .state
                .nutrients
                .iter()
                .map(|&n| u64::from(n))
                .sum::<u64>()
        );
        row["grass"] = json!(
            l.eco
                .state
                .cells
                .iter()
                .map(|c| u64::from(c[2]))
                .sum::<u64>()
        );
        let origins = t.stores.landings.unwrap_or_else(|| homes(l.eco.state.cols));
        row["localGrass"] = json!(
            l.eco
                .state
                .cells
                .iter()
                .enumerate()
                .filter(|(i, _)| origins.iter().any(|&h| behavior::grid_distance(
                    *i,
                    h,
                    l.eco.state.cols
                ) <= 2))
                .map(|(_, c)| u64::from(c[2]))
                .sum::<u64>()
        );
        row["litter"] = json!(
            l.eco
                .state
                .litter
                .iter()
                .map(|&n| u64::from(n))
                .sum::<u64>()
        );
        let (producers, decomposers, _) = l.eco.state.rooted_totals();
        row["producers"] = json!(producers);
        row["decomposers"] = json!(decomposers);
        row["food"] = json!(t.stores.yards.iter().map(|y| y.food).sum::<u16>());
        row["feed"] = json!(t.stores.yards.iter().map(|y| y.feed).sum::<u16>());
        Some(row)
    }
}

impl Town {
    pub(crate) fn summary(&self, s: &EcologySave) -> Value {
        let (chickens, sheep) = self.stock.counts();
        let (eggs, milk) = self.stock.products();
        let (ducks, goats) = self.stock.ducks_goats();
        let (duck_eggs, goat_milk) = self.stock.duck_eggs_goat_milk();
        json!({
            "interactions":self.contacts.as_ref().map(|book|&book.totals),
            "autonomy":self.stores.scattered().then(||self.autonomy_summary()),
            "drainage":self.stores.permits_supply(Action::DigDrain).then(|| self.stores.drains.summary(s)),
            "earthworks": self.stores.scattered().then(||s.earth_summary()),
            "hasPlaza":self.stores.plaza().is_some(),
            "founders":self.stores.founders(),
            "unhoused":self.residents.iter().filter(|r|r.body.alive() && r.house().is_none()).count(),
            "settlements":self.settlements(),"construction":self.stores.works.summary(),"residents":self.residents.iter().filter(|r|r.body.alive()).count(),"chickens":chickens,"sheep":sheep,"ducks":ducks,"goats":goats,
            "duckEggs":duck_eggs,"goatMilk":goat_milk,"daily":self.daily_summary(),"preserving":self.stores.preserving.summary(),"portions":self.stores.portions.summary(),"gardens":self.stores.gardens.summary(),
            "rabbits":s.cells.iter().map(|c|usize::from(c[3])).sum::<usize>(),
            "voles":s.voles.iter().copied().map(usize::from).sum::<usize>(),
            "hungry":self.residents.iter().filter(|r|r.body.alive() && r.body.hunger>=6).count(),
            "granary":if self.stores.scattered(){self.stores.works.projects.iter().map(|p|u64::from(p.stock)).sum::<u64>()}else{u64::from(self.stores.granary)},"eggs":eggs,"milk":milk,
            "births":self.residents.len()-self.stores.founders(), "deaths":self.residents.iter().filter(|r|!r.body.alive()).count(),
            "ill":self.residents.iter().filter(|r|r.body.alive() && r.body.vital.sick>0).count(),
            "sales":self.stores.market.sales,"barter":self.barter.summary()
        })
    }
    pub(crate) fn entities(
        &self,
        nearby: impl Fn(f64, f64) -> bool,
        eco: &Ecology,
        tick: u64,
        sightings: Option<&sight::Sightings>,
    ) -> Vec<Value> {
        let s = &eco.state;
        let visible = |cell| {
            let (x, y) = position(cell, s.cols);
            nearby(x as f64, y as f64)
        };
        let mut result =
            self.stock
                .entities(&nearby, s, tick, &eco.fauna.bites, &self.stores.yards);
        result.extend(self.stores.portions.entities(&nearby, s.cols));
        result.extend(
            self.wildlife
                .entities_where(&nearby, s, &eco.fauna, |target| {
                    sightings.is_none_or(|sight| sight.sees(target))
                }),
        );
        for fox in &s.foxes {
            let (p, moving) = s.fox_position(fox, tick);
            if nearby(p.x, p.y) && sightings.is_none_or(|sight| sight.sees_fox(fox.id)) {
                result.push(json!({"kind":"fox","id":format!("fox-{}",fox.id),"cellId":format!("h{}",fox.cell),
                    "x":p.x,"y":p.y,"moving":moving,"activity":s.fox_activity(fox),"energy":fox.energy,"age":fox.age,
                    "exposure":s.fox_exposure(fox).view(),"working":s.fox_work(fox),
                    "nextAt":s.fox_ready_at(fox),"affect":crate::fauna::fox_affect(s,fox,&self.wildlife)}));
            }
        }
        for (index, r) in self.residents.iter().enumerate() {
            let p = r.motion.position;
            if !nearby(p.x, p.y) {
                continue;
            }
            let local = self.stores.weather_at(s, &r.body, p, tick);
            result.push(
                json!({"id":format!("resident-{}",index+1),"kind":"resident",
                "rainNow":local.rain,"roof":local.building(),"shelterNeed":local.need,
                "strategy":self.preparedness(s,tick,index,false),
                "outlook":r.outlook.as_ref().map(|o|o.view(s.seed,index,r)),
                "seekingRoof":r.plan.is_some_and(|t| t.action==Action::Shelter) || r.walking_to(Action::Shelter).is_some(),
                "x":p.x,"y":p.y,"moving":r.motion.goal.is_some(),"name":self.name(index),"home":r.house().map(|h|format!("h{h}")),
                "cellId":format!("h{}",r.cell),"activity":r.activity,
                "hunger":r.body.hunger,"stamina":r.body.stamina,"carrying":r.body.carrying,"earth":r.body.earth,
                "kin":r.kin.public(),"vital":r.body.vital,"skill":r.body.trade.practice,"basket":r.body.trade.basket,"exposure":r.body.condition(),"depth":crate::environment::sample(s,p).depth,
                "readyAt":r.body.ready_at,"working":r.body.working,"lastAction":r.body.last_action,
                "nextAt":(r.motion.goal.is_none() && r.body.alive()).then_some(tick + u64::from(r.reconsider)),
                "needs":r.body.needs.view(daily::Style::new(s.seed,index as u64)),"barter":self.barter.view(index),"experience":r.body.mind.summary(),"affect":self.resident_affect(s,index)}),
            );
        }
        for yard in self.stores.yards.iter().take(if self.stores.scattered() {
            0
        } else {
            HOMES.len()
        }) {
            if !visible(yard.home) {
                continue;
            }
            let (x, y) = position(yard.home, s.cols);
            result.push(
                json!({"id":format!("house-{}",yard.home),"kind":"house","x":x,"y":y,
                "cellId":format!("h{}",yard.home),"rack":self.stores.rack_view(yard.home),"garden":self.stores.gardens.view(s,yard.home,tick),"food":yard.food,"feed":yard.feed,"bed":yard.bed}),
            );
        }
        if let Some(log) = &self.contacts {
            log.annotate(&mut result, tick, &nearby);
        }
        if let Some(sight) = sightings {
            sight.conceal_references(&mut result);
        }
        result.extend(self.construction_entities(s, tick, visible));
        if self.stores.scattered() || !visible(common(s.cols)) {
            return result;
        }
        let (x, y) = position(common(s.cols), s.cols);
        result.push(json!({"id":"granary","kind":"granary","x":x,"y":y,
            "cellId":format!("h{}",common(s.cols)),"rack":self.stores.rack_view(common(s.cols)),"garden":self.stores.gardens.view(s,common(s.cols),tick),"food":self.stores.granary,"market":self.stores.market.view(),"marketX":self.stores.market_point().x,"marketY":self.stores.market_point().y}));
        result
    }
}
