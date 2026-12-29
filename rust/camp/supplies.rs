//! All cutting, carrying, feeding and construction draw from one shared stock.

use super::{EcologySave, HashSet, usable};
use serde::{Deserialize, Serialize};

pub(super) const STAMINA: u8 = 3;
const GREENS: u8 = 4;
const MIN_GRASS: u8 = 15;
const ROOF: u8 = 30;
const CARRY: u8 = 100;
const PILE: u8 = 200;

/// A local action has no owner. The caller must first arrive at the site.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Action {
    Clear,
    Forage,
    Eat,
    Rest,
}

impl Action {
    pub(super) fn parse(name: &str) -> Option<Self> {
        match name {
            "clear" => Some(Self::Clear),
            "forage" => Some(Self::Forage),
            "eat" => Some(Self::Eat),
            "rest" => Some(Self::Rest),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Refusal {
    Exhausted,
    NotTired,
    PileFull,
    FoodWaiting,
    Depleted,
}

impl Refusal {
    pub(super) fn code(self) -> &'static str {
        match self {
            Self::Exhausted => "exhausted",
            Self::NotTired => "not_tired",
            Self::PileFull => "pile_full",
            Self::FoodWaiting => "food_waiting",
            Self::Depleted => "depleted",
        }
    }
}

// Indices are valid only during the synchronous action. Plans retain a cell,
// never this result or an index into a stock that other actors can change.
pub(super) enum Effect {
    Cut(Site),
    Pick(usize),
    Consume(usize),
    Recover(u8),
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

    pub(super) fn enough_for_roof(self, harvest: u8) -> bool {
        self.cut_grass.saturating_add(harvest) >= ROOF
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

    /// Planning and execution check the same stock. An observation reserves nothing.
    pub(super) fn resolve(
        &self,
        action: Action,
        stamina: u8,
        i: usize,
        eco: &EcologySave,
        greens: &[usize],
    ) -> Result<Effect, Refusal> {
        let grass = eco.cells[i][2];
        match action {
            Action::Clear | Action::Forage if stamina == 0 => Err(Refusal::Exhausted),
            Action::Eat | Action::Rest if stamina == STAMINA => Err(Refusal::NotTired),
            Action::Clear => {
                let site = self.site(i);
                if !site.fits(grass) {
                    Err(Refusal::PileFull)
                } else if grass < MIN_GRASS {
                    Err(Refusal::Depleted)
                } else {
                    Ok(Effect::Cut(site))
                }
            }
            Action::Forage => match greens.binary_search(&i) {
                Ok(_) => Err(Refusal::FoodWaiting),
                Err(_) if grass < GREENS => Err(Refusal::Depleted),
                Err(at) => Ok(Effect::Pick(at)),
            },
            Action::Eat => greens
                .binary_search(&i)
                .map(Effect::Consume)
                .map_err(|_| Refusal::Depleted),
            Action::Rest => Ok(Effect::Recover(if self.roof(i) {
                STAMINA
            } else {
                stamina + 1
            })),
        }
    }

    pub(super) fn execute(
        &mut self,
        action: Action,
        stamina: &mut u8,
        i: usize,
        eco: &mut EcologySave,
        greens: &mut Vec<usize>,
    ) -> Result<(), Refusal> {
        match self.resolve(action, *stamina, i, eco, greens)? {
            Effect::Cut(mut site) => {
                site.cut_grass += std::mem::take(&mut eco.cells[i][2]);
                self.store(site);
                *stamina -= 1;
            }
            Effect::Pick(at) => {
                eco.cells[i][2] -= GREENS;
                greens.insert(at, i);
                *stamina -= 1;
            }
            Effect::Consume(at) => {
                greens.remove(at);
                recycle(eco, i, GREENS);
                *stamina = STAMINA.min(*stamina + 2);
            }
            Effect::Recover(energy) => *stamina = energy,
        }
        Ok(())
    }

    pub(super) fn build(&mut self, i: usize) -> &'static str {
        let mut site = self.site(i);
        if site.thatch > 0 {
            return "already_built";
        }
        if !site.enough_for_roof(0) {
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
            _ => {
                let Some(action) = Action::parse(name) else {
                    return "invalid_action";
                };
                if action == Action::Rest && w.rest_day == Some(day) {
                    return "already_rested";
                }
                if let Err(reason) = self.execute(action, &mut w.stamina, i, eco, greens) {
                    return reason.code();
                }
                if action == Action::Rest {
                    w.rest_day = Some(day);
                }
            }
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
