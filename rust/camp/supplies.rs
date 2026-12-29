//! All cutting, carrying, feeding and construction draw from one shared stock.

use super::{EcologySave, HashSet, Outcome, usable};
use serde::{Deserialize, Serialize};

pub(super) const STAMINA: u8 = 3;
const GREENS: u8 = 4;
const MIN_GRASS: u8 = 15;
const ROOF: u8 = 30;
const CARRY: u8 = 100;
const PILE: u8 = 200;

pub(super) fn rested(energy: u8, roof: bool) -> u8 {
    if roof {
        STAMINA
    } else {
        STAMINA.min(energy + 1)
    }
}

pub(super) fn fed(energy: u8) -> u8 {
    STAMINA.min(energy + 2)
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Site {
    cell: usize,
    pub cut_grass: u8,
    pub thatch: u8,
}

impl Site {
    fn fits(self, amount: u8) -> bool {
        amount <= PILE - self.cut_grass
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Worker {
    player_id: String,
    pub carrying: u8,
    pub stamina: u8,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub rest_day: Option<u64>,
}

#[derive(Default, Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Supplies {
    // Preserve v4 insertion order including deletion of a site's last ground stock.
    sites: Vec<Site>,
    workers: Vec<Worker>,
}

fn recycle(eco: &mut EcologySave, i: usize, amount: u8) {
    eco.litter[i] = eco.litter[i].saturating_add(u32::from(amount));
}

pub(super) fn clear(eco: &mut EcologySave, i: usize) -> Option<u8> {
    let grass = &mut eco.cells[i][2];
    (*grass >= MIN_GRASS).then(|| std::mem::take(grass))
}

pub(super) fn consume(greens: &mut Vec<usize>, i: usize, eco: &mut EcologySave) -> bool {
    let Ok(at) = greens.binary_search(&i) else {
        return false;
    };
    greens.remove(at);
    recycle(eco, i, GREENS);
    true
}

impl Supplies {
    pub(super) fn validate(
        &self,
        known: &HashSet<&str>,
        day: u64,
        eco: &EcologySave,
    ) -> Result<(), String> {
        let mut cells = HashSet::new();
        for site in &self.sites {
            if !usable(eco, site.cell)
                || !cells.insert(site.cell)
                || site.cut_grass > PILE
                || site.thatch > ROOF
                || (site.cut_grass == 0 && site.thatch == 0)
            {
                return Err("Invalid camp site".into());
            }
        }
        let mut ids = HashSet::new();
        for w in &self.workers {
            if !known.contains(w.player_id.as_str())
                || !ids.insert(w.player_id.as_str())
                || w.carrying > CARRY
                || w.stamina > STAMINA
                || w.rest_day.is_some_and(|d| d > day)
            {
                return Err("Invalid camp worker".into());
            }
        }
        Ok(())
    }

    pub(super) fn worker(&self, id: &str) -> Worker {
        self.workers
            .iter()
            .find(|w| w.player_id == id)
            .cloned()
            .unwrap_or_else(|| Worker {
                player_id: id.into(),
                carrying: 0,
                stamina: STAMINA,
                rest_day: None,
            })
    }

    pub(super) fn site(&self, cell: usize) -> Site {
        self.sites
            .iter()
            .find(|s| s.cell == cell)
            .copied()
            .unwrap_or(Site {
                cell,
                cut_grass: 0,
                thatch: 0,
            })
    }

    fn store(&mut self, site: Site) {
        if let Some(at) = self.sites.iter().position(|s| s.cell == site.cell) {
            if site.cut_grass == 0 && site.thatch == 0 {
                self.sites.remove(at);
            } else {
                self.sites[at] = site;
            }
        } else {
            self.sites.push(site);
        }
    }

    pub(super) fn roof(&self, i: usize) -> bool {
        self.site(i).thatch > 0
    }

    pub(super) fn can_cut(&self, i: usize, amount: u8) -> bool {
        amount >= MIN_GRASS && self.site(i).fits(amount)
    }

    pub(super) fn cut(&mut self, i: usize, eco: &mut EcologySave) -> Outcome {
        let mut site = self.site(i);
        if !site.fits(eco.cells[i][2]) {
            return Outcome::PileFull;
        }
        let Some(amount) = clear(eco, i) else {
            return Outcome::Depleted;
        };
        site.cut_grass += amount;
        self.store(site);
        Outcome::Ok
    }

    pub(super) fn build(&mut self, i: usize) -> &'static str {
        let mut site = self.site(i);
        if site.thatch > 0 {
            return "already_built";
        }
        if site.cut_grass < ROOF {
            return "not_enough_grass";
        }
        site.cut_grass -= ROOF;
        site.thatch = ROOF;
        self.store(site);
        "ok"
    }

    pub(super) fn act(
        &mut self,
        day: u64,
        id: &str,
        i: usize,
        name: &str,
        eco: &mut EcologySave,
        greens: &mut Vec<usize>,
    ) -> &'static str {
        if name == "build" {
            return self.build(i);
        }
        let mut w = self.worker(id);
        match name {
            "clear" => {
                if w.stamina == 0 {
                    return "exhausted";
                }
                match self.cut(i, eco) {
                    Outcome::Ok => w.stamina -= 1,
                    Outcome::Depleted => return "depleted",
                    Outcome::PileFull => return "pile_full",
                    _ => unreachable!("Non-harvest outcome"),
                }
            }
            "forage" => {
                if w.stamina == 0 {
                    return "exhausted";
                }
                let Err(at) = greens.binary_search(&i) else {
                    return "food_waiting";
                };
                let grass = &mut eco.cells[i][2];
                if *grass < GREENS {
                    return "depleted";
                }
                *grass -= GREENS;
                greens.insert(at, i);
                w.stamina -= 1;
            }
            "eat" => {
                if w.stamina == STAMINA {
                    return "not_tired";
                }
                if !consume(greens, i, eco) {
                    return "depleted";
                }
                w.stamina = fed(w.stamina);
            }
            "take" => {
                let mut site = self.site(i);
                if site.cut_grass == 0 {
                    return "depleted";
                }
                let amount = site.cut_grass.min(CARRY - w.carrying);
                if amount == 0 {
                    return "bag_full";
                }
                w.carrying += amount;
                site.cut_grass -= amount;
                self.store(site);
            }
            "drop" => {
                if w.carrying == 0 {
                    return "empty_hands";
                }
                let mut site = self.site(i);
                if !site.fits(w.carrying) {
                    return "pile_full";
                }
                site.cut_grass += std::mem::take(&mut w.carrying);
                self.store(site);
            }
            "rest" => {
                if w.rest_day == Some(day) {
                    return "already_rested";
                }
                if w.stamina == STAMINA {
                    return "not_tired";
                }
                w.stamina = rested(w.stamina, self.roof(i));
                w.rest_day = Some(day);
            }
            _ => return "invalid_action",
        }

        // Invalid actions never create workers or spend energy.
        if let Some(slot) = self.workers.iter_mut().find(|row| row.player_id == id) {
            *slot = w;
        } else {
            self.workers.push(w);
        }
        "ok"
    }

    pub(super) fn before_dawn(
        &mut self,
        eco: &mut EcologySave,
        greens: &mut Vec<usize>,
    ) -> Vec<u8> {
        let mut fuel = vec![0; eco.cells.len()];
        for i in greens.drain(..) {
            recycle(eco, i, GREENS);
        }
        self.sites.retain_mut(|s| {
            recycle(eco, s.cell, s.cut_grass + u8::from(s.thatch != 0));
            s.cut_grass = 0;
            s.thatch = s.thatch.saturating_sub(1);
            fuel[s.cell] = s.thatch;
            s.thatch != 0
        });
        fuel
    }

    pub(super) fn after_dawn(&mut self, eco: &EcologySave) {
        // The fire step already counted the remaining roof as fuel and ash.
        self.sites.retain(|s| eco.burn_age[s.cell] != 1);
    }
}
