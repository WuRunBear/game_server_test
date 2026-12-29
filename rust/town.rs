//! Town owns its households, livestock and human needs. Actors only propose
//! intentions. The same local rules debit the actor and the physical stocks.
mod actions;
mod behavior;
mod stock;
#[cfg(test)]
mod tests;
mod view;

use crate::ecology::{CYCLE, Ecology, EcologySave};
use crate::fauna::deposit;
use actions::{Action, Human, Intent};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use stock::Stock;

pub(crate) const SLOT: u64 = 100;
const MORNING: u64 = 200;
const COLS: usize = 32;
const COMMON: usize = 528;
const HOMES: [usize; 10] = [460, 462, 464, 466, 468, 588, 590, 592, 594, 596];
const FAMILY: usize = 5;
const PEOPLE: usize = FAMILY * HOMES.len();
const CAP: u16 = 80;
const PUBLIC_CAP: u16 = 240;

fn neighbours(i: usize) -> impl Iterator<Item = usize> {
    [
        (!i.is_multiple_of(COLS)).then(|| i - 1),
        (i % COLS + 1 < COLS).then_some(i + 1),
        (i >= COLS).then(|| i - COLS),
        (i + COLS < COLS * COLS).then_some(i + COLS),
    ]
    .into_iter()
    .flatten()
}

fn land(s: &EcologySave, i: usize) -> bool {
    s.cells.get(i).is_some_and(|c| c[0] > 0)
}
fn safe(s: &EcologySave, i: usize) -> bool {
    land(s, i) && s.burn_age[i] != 1 && s.cells[i][4] <= 20
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Yard {
    home: usize,
    food: u16,
    feed: u16,
}
impl Yard {
    fn new(home: usize) -> Self {
        Self {
            home,
            food: 0,
            feed: 0,
        }
    }
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Stores {
    yards: Vec<Yard>,
    granary: u16,
}

impl Stores {
    fn yard(&self, i: usize) -> Option<&Yard> {
        self.yards.iter().find(|y| y.home == i)
    }
    fn spoil(&mut self, s: &mut EcologySave) {
        // A roof slows decay. A flooded or burning store loses its contents.
        let mut decay = |cell, n: &mut u16| {
            let lost = if safe(s, cell) {
                *n / 16 + u16::from(*n > 0 && s.day.is_multiple_of(4))
            } else {
                *n
            };
            *n -= lost;
            deposit(s, cell, lost);
        };
        for y in &mut self.yards {
            decay(y.home, &mut y.food);
            decay(y.home, &mut y.feed);
        }
        decay(COMMON, &mut self.granary);
    }
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Resident {
    cell: usize,
    body: Human,
    activity: Action,
    // A journey may still be in progress when the world is saved.
    #[serde(deserialize_with = "Deserialize::deserialize")]
    plan: Option<Intent>,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    order: Option<Intent>,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Town {
    stores: Stores,
    residents: Vec<Resident>,
    stock: Stock,
    visitors: BTreeMap<String, Human>,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct TownSave {
    version: u8,
    ecology: EcologySave,
    settlement: Town,
}

impl TownSave {
    pub(crate) fn restore(
        self,
        seed: u32,
        tick: u64,
        ids: &[String],
    ) -> Result<(Ecology, Town), String> {
        let eco = Ecology::open(seed, COLS, tick / CYCLE, Some(self.ecology))?;
        let t = self.settlement;
        let s = &eco.state;
        if self.version != 1
            || t.stores.yards.len() != HOMES.len()
            || t.stores.granary > PUBLIC_CAP
            || t.stores
                .yards
                .iter()
                .zip(HOMES)
                .any(|(y, cell)| y.home != cell || y.food > CAP || y.feed > CAP)
            || t.residents.len() != PEOPLE
            || t.visitors.len() != ids.len()
            || ids.iter().any(|id| {
                !t.visitors
                    .get(id)
                    .is_some_and(|b| b.valid(tick) && b.capacity == 8)
            })
        {
            return Err("invalid town stores or population".into());
        }
        for (index, r) in t.residents.iter().enumerate() {
            if !land(s, r.cell)
                || !r.body.valid(tick)
                || r.body.capacity != capacity(index)
                || r.order.is_some() && tick % CYCLE >= MORNING
                || r.order
                    .is_some_and(|p| !p.valid(s, r.cell, home(index), true))
                || r.plan.is_some_and(|p| {
                    r.activity != Action::Walk || !p.valid(s, r.cell, home(index), false)
                })
            {
                return Err(format!("invalid town resident {}", index + 1));
            }
        }
        t.stock.validate(&HOMES, s)?;
        Ok((eco, t))
    }
}
fn home(index: usize) -> usize {
    HOMES[index / FAMILY]
}
fn capacity(index: usize) -> u16 {
    [8, 8, 12, 8, 4][index % FAMILY]
}

impl Town {
    pub(crate) fn new(s: &mut EcologySave) -> Self {
        // Initial provisions come from the settlement sites, once, on founding.
        let mut harvest = |i: usize| {
            let amount = s.cells[i][2].min(20);
            s.cells[i][2] -= amount;
            u16::from(amount)
        };
        let yards = HOMES
            .into_iter()
            .map(|i| {
                let mut y = Yard::new(i);
                y.food = harvest(i);
                y
            })
            .collect();
        let residents = (0..PEOPLE)
            .map(|i| Resident {
                cell: home(i),
                body: Human::new(capacity(i), 2),
                activity: Action::Sleep,
                plan: None,
                order: None,
            })
            .collect();
        Self {
            stores: Stores {
                yards,
                granary: harvest(COMMON),
            },
            residents,
            stock: Stock::new(&HOMES),
            visitors: BTreeMap::new(),
        }
    }
    pub(crate) fn save(&self, ecology: EcologySave) -> TownSave {
        TownSave {
            version: 1,
            ecology,
            settlement: self.clone(),
        }
    }
    pub(crate) fn index(actor: &str) -> Option<usize> {
        let n: usize = actor.strip_prefix("resident-")?.parse().ok()?;
        if !(1..=PEOPLE).contains(&n) || actor != format!("resident-{n}") {
            return None;
        }
        Some(n - 1)
    }
    pub(crate) fn join(&mut self, id: &str) {
        self.visitors.insert(id.to_owned(), Human::new(8, 2));
    }

    pub(crate) fn step(&mut self, tick: u64, eco: &mut Ecology) {
        let phase = tick % CYCLE;
        if phase == 0 {
            eco.dawn(&[], Default::default());
            self.stores.spoil(&mut eco.state);
        }
        if matches!(phase, 0 | 700) {
            for b in self
                .visitors
                .values_mut()
                .chain(self.residents.iter_mut().map(|r| &mut r.body))
            {
                b.hunger = (b.hunger + 2).min(12);
            }
        }
        if phase == 0 {
            return;
        }
        if phase >= MORNING {
            // Stable rotating priority when several hands reach the last meal.
            let first = (eco.state.day as usize + (phase / SLOT) as usize) % PEOPLE;
            for offset in 0..PEOPLE {
                self.turn((first + offset) % PEOPLE, tick, &mut eco.state);
            }
        }
        self.stock
            .step(phase, &mut eco.state, &mut self.stores.yards);
    }
}
