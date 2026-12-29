//! Households keep animals in a yard with an adjacent day range. Animals
//! withdraw real biomass at the time of each meal. A trough can cover a
//! shortfall after they return, but does not give them a second appetite.

use super::{CAP, COLS, Motion, Yard, behavior::distance, land, neighbours, place, safe};
use crate::{
    ecology::{EcologySave, MAX_SAFE, draw},
    fauna::{Body, deposit},
    food::{PlantDiet, PlantFood, PlantSource},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Species {
    Chicken,
    Sheep,
}

// One climate cycle is forty island days. Reproduction takes a number of
// those days, including the period spent incubating eggs or carrying young.
struct Husbandry {
    diet: PlantDiet,
    ration: u8,
    maturity: u16,
    lifespan: u16,
    expecting: u8,
    nursing: u8,
    places: usize,
    milk: bool,
}

impl Species {
    fn traits(self) -> Husbandry {
        let diet = PlantDiet(&[PlantSource::Standing, PlantSource::Gathered]);
        match self {
            Self::Chicken => Husbandry {
                diet,
                ration: 1,
                maturity: 16,
                lifespan: 200,
                expecting: 3,
                nursing: 5,
                places: 8,
                milk: false,
            },
            Self::Sheep => Husbandry {
                diet,
                ration: 3,
                maturity: 40,
                lifespan: 400,
                expecting: 17,
                nursing: 14,
                places: 4,
                milk: true,
            },
        }
    }
}

#[derive(Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Brood {
    Ready,
    Expecting(u8),
    Nursing(u8),
}

#[derive(Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Activity {
    Sleeping,
    Roaming,
    Grazing,
    Hungry,
    Returning,
    Feeding,
    Sheltering,
    Stranded,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Animal {
    id: u64,
    home: usize,
    cell: usize,
    #[serde(default)]
    motion: Motion,
    species: Species,
    female: bool,
    age: u16,
    body: Body,
    eaten: u8,
    activity: Activity,
    brood: Brood,
    produced: bool,
}

impl Animal {
    fn new(id: u64, home: usize, species: Species, female: bool) -> Self {
        let size = u16::from(species.traits().ration);
        Self {
            id,
            home,
            cell: home,
            motion: Motion::at(place(home, 5 + id as usize % 20)),
            species,
            female,
            age: 0,
            body: Body {
                energy: 20 * size,
                nutrients: 2 * size,
            },
            eaten: 0,
            activity: Activity::Sleeping,
            brood: Brood::Ready,
            produced: false,
        }
    }

    fn head_for(&mut self, cell: usize, activity: Activity) {
        let goal = place(cell, 5 + self.id as usize % 20);
        self.motion.goal = (self.motion.position != goal).then_some(goal);
        self.activity = activity;
    }

    fn pasture(&mut self, eco: &EcologySave) {
        // A flood or fire can push an animal one step beyond its usual
        // pasture. It still needs a dry route to reach another pasture.
        let range = if safe(eco, self.home) && safe(eco, self.cell) {
            1
        } else {
            2
        };
        let target = neighbours(self.cell)
            .chain([self.cell])
            .filter(|&i| safe(eco, i) && (i == self.cell || distance(i, self.home) <= range))
            .max_by_key(|&i| {
                (
                    eco.cells[i][2] / 8,
                    draw(eco.seed ^ self.id as u32, eco.day, i),
                )
            });
        if let Some(i) = target {
            self.head_for(i, Activity::Roaming);
        } else {
            self.activity = Activity::Stranded;
        }
    }

    fn return_step(&mut self, eco: &EcologySave) {
        let remaining = distance(self.cell, self.home);
        let target = neighbours(self.cell)
            .filter(|&i| safe(eco, i) && distance(i, self.home) < remaining)
            .min_by_key(|&i| eco.cells[i][4]);
        if let Some(i) = target {
            self.head_for(i, Activity::Returning);
        } else if !safe(eco, self.cell) {
            self.activity = Activity::Stranded;
        } else if self.cell != self.home {
            self.activity = Activity::Sheltering;
        }
    }

    fn eat(&mut self, eco: &mut EcologySave, trough: Option<&mut Yard>) {
        let profile = self.species.traits();
        let i = self.cell;
        if !safe(eco, i) {
            return;
        }
        let mut meal = PlantFood {
            source: PlantSource::Standing,
            units: profile.ration - self.eaten,
        };
        if let Some(yard) = trough {
            if i != yard.home || meal.units == 0 {
                return;
            }
            meal.source = PlantSource::Gathered;
            meal.units = meal.units.min(yard.feed as u8);
            if !profile.diet.accepts(meal) {
                return;
            }
            yard.feed -= u16::from(meal.units);
            self.activity = Activity::Feeding;
        } else {
            meal.units = meal.units.min(eco.cells[i][2]);
            if !profile.diet.accepts(meal) {
                return;
            }
            eco.cells[i][2] -= meal.units;
            self.activity = Activity::Grazing;
        }
        self.eaten += meal.units;
        if self.eaten < profile.ration {
            self.activity = Activity::Hungry;
        }
        let amount = u16::from(meal.units);
        let size = u16::from(profile.ration);
        let waste = self.body.digest(
            Body {
                energy: 14 * amount,
                nutrients: amount,
            },
            Body {
                energy: 60 * size,
                nutrients: 6 * size,
            },
            0,
            1,
        );
        deposit(eco, i, waste);
    }

    fn settle(&mut self, eco: &mut EcologySave) -> bool {
        let profile = self.species.traits();
        let size = u16::from(profile.ration);
        self.age += 1;
        self.eaten = 0;
        self.produced = false;
        // Exposed animals cannot feed, and struggling in deeper water costs
        // more energy. Surviving one night buys a chance to leave tomorrow.
        let exposure = u16::from(eco.cells[self.cell][4].saturating_sub(20)).div_ceil(10);
        self.body.energy = self.body.energy.saturating_sub((10 + exposure) * size);
        if self.body.energy == 0 || self.age >= profile.lifespan || eco.burn_age[self.cell] == 1 {
            deposit(eco, self.cell, self.body.nutrients);
            return false;
        }
        self.activity = if !safe(eco, self.cell) {
            Activity::Stranded
        } else if self.cell == self.home {
            Activity::Sleeping
        } else {
            Activity::Sheltering
        };
        true
    }
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Stock {
    next_id: u64,
    animals: Vec<Animal>,
}

impl Stock {
    pub(super) fn new(homes: &[usize]) -> Self {
        let mut animals = Vec::new();
        for &home in homes {
            for (species, n) in [(Species::Chicken, 4), (Species::Sheep, 2)] {
                for k in 0..n {
                    let mut a = Animal::new(animals.len() as u64 + 1, home, species, k != 0);
                    a.age = species.traits().maturity + (a.id % 11) as u16;
                    a.body.energy *= 2;
                    a.body.nutrients *= 2;
                    animals.push(a);
                }
            }
        }
        Self {
            next_id: animals.len() as u64 + 1,
            animals,
        }
    }

    pub(super) fn restore_motion(&mut self, version: u8) -> Result<(), String> {
        for a in &mut self.animals {
            if !a.motion.restore(version, a.cell) {
                return Err("invalid livestock position".into());
            }
        }
        Ok(())
    }

    pub(super) fn validate(&self, homes: &[usize], eco: &EcologySave) -> Result<(), String> {
        let mut last = 0;
        if !(1..=MAX_SAFE).contains(&self.next_id) || self.animals.len() > homes.len() * 12 {
            return Err("invalid livestock capacity or ID".into());
        }
        for a in &self.animals {
            let t = a.species.traits();
            let size = u16::from(t.ration);
            if a.id <= last
                || a.id >= self.next_id
                || !homes.contains(&a.home)
                || !land(eco, a.cell)
                || a.motion.position.cell(COLS) != a.cell
                || a.motion.goal.is_some_and(|p| {
                    let i = p.cell(COLS);
                    !safe(eco, i)
                        || distance(i, a.cell) > 1
                        || distance(i, a.home) > 2
                        || p != place(i, 5 + a.id as usize % 20)
                        || !matches!(a.activity, Activity::Roaming | Activity::Returning)
                })
                || distance(a.cell, a.home) > 2
                || a.age >= t.lifespan
                || a.eaten > t.ration
                || !(1..=60 * size).contains(&a.body.energy)
                || !(1..=6 * size).contains(&a.body.nutrients)
                || ((a.produced || a.brood != Brood::Ready) && (!a.female || a.age < t.maturity))
                || matches!(a.brood, Brood::Expecting(n) if !(1..=t.expecting).contains(&n))
                || matches!(a.brood, Brood::Nursing(n) if !(1..=t.nursing).contains(&n))
            {
                return Err("invalid livestock".into());
            }
            last = a.id;
        }
        for &home in homes {
            for species in [Species::Chicken, Species::Sheep] {
                if self.places_used(home, species) > species.traits().places {
                    return Err("overcrowded livestock pen".into());
                }
            }
        }
        Ok(())
    }

    fn places_used(&self, home: usize, species: Species) -> usize {
        self.animals
            .iter()
            .filter(|a| a.home == home && a.species == species)
            .map(|a| 1 + usize::from(matches!(a.brood, Brood::Expecting(_))))
            .sum()
    }

    fn night(&mut self, eco: &EcologySave, yard: &mut Yard, species: Species) {
        let p = species.traits();
        let size = u16::from(p.ration);
        let home = yard.home;
        let mut space = p.places - self.places_used(home, species);
        let present = |a: &Animal| {
            a.home == home
                && a.cell == home
                && a.species == species
                && a.age >= p.maturity
                && safe(eco, home)
        };
        let mate = self
            .animals
            .iter()
            .any(|a| present(a) && !a.female && a.body.energy >= 20 * size);
        let mut born = Vec::new();
        for a in self
            .animals
            .iter_mut()
            .filter(|a| a.home == home && a.species == species && a.female && a.age >= p.maturity)
        {
            let roll = draw(eco.seed ^ 0xd234, eco.day, a.id as usize);
            let healthy = a.body.energy > 35 * size && a.body.nutrients > 3 * size;
            a.brood = match a.brood {
                Brood::Ready
                    if present(a) && healthy && mate && space > 0 && roll.is_multiple_of(6) =>
                {
                    space -= 1;
                    Brood::Expecting(p.expecting)
                }
                Brood::Expecting(1) => {
                    if present(a) && healthy && self.next_id < MAX_SAFE {
                        let child = Animal::new(self.next_id, home, species, roll & 1 == 0);
                        self.next_id += 1;
                        a.body.energy -= child.body.energy + 3 * size;
                        a.body.nutrients -= child.body.nutrients;
                        born.push(child);
                        Brood::Nursing(p.nursing)
                    } else {
                        Brood::Ready
                    }
                }
                Brood::Expecting(n) => Brood::Expecting(n - 1),
                Brood::Nursing(1) => Brood::Ready,
                Brood::Nursing(n) => Brood::Nursing(n - 1),
                Brood::Ready => Brood::Ready,
            };
            // Eggs need no rooster. Milk is only available during lactation.
            let producing = if p.milk {
                matches!(a.brood, Brood::Nursing(_))
            } else {
                a.brood == Brood::Ready && !roll.is_multiple_of(3)
            };
            if producing
                && present(a)
                && yard.food < CAP
                && a.body.energy > 20 * size
                && a.body.nutrients > 2 * size
            {
                a.body.energy -= 3;
                a.body.nutrients -= 1;
                yard.food += 1;
                a.produced = true;
            }
        }
        self.animals.extend(born);
    }

    pub(super) fn step(&mut self, phase: u64, eco: &mut EcologySave, yards: &mut [Yard]) {
        if self.animals.is_empty() {
            return;
        }
        if phase == 1100 {
            self.animals.retain_mut(|a| a.settle(eco));
            for yard in yards {
                for species in [Species::Chicken, Species::Sheep] {
                    self.night(eco, yard, species);
                }
            }
        } else {
            let window = phase - phase % 100;
            for a in &mut self.animals {
                if a.motion.goal.is_some() {
                    let speed = match a.species {
                        Species::Chicken => 2.5,
                        Species::Sheep => 3.,
                    };
                    if !a.motion.advance(eco, &mut a.cell, speed) {
                        a.activity = Activity::Stranded;
                    }
                    continue;
                }
                // Stagger departures and access to forage, independently each day.
                if phase % 100 >= 20
                    || phase % 100 != u64::from(draw(eco.seed, eco.day, a.id as usize) % 20)
                {
                    continue;
                }
                match window {
                    200 => a.pasture(eco),
                    400 => a.eat(eco, None),
                    800 if distance(a.cell, a.home) > 1 => a.return_step(eco),
                    900 => a.return_step(eco),
                    1000 if a.cell == a.home => {
                        let yard = yards
                            .iter_mut()
                            .find(|y| y.home == a.home)
                            .expect("validated yard");
                        a.eat(eco, Some(yard));
                    }
                    _ => {}
                }
            }
        }
    }

    pub(super) fn entities(&self, nearby: impl Fn(f64, f64) -> bool) -> Vec<Value> {
        self.animals.iter().filter(|a|nearby(a.motion.position.x,a.motion.position.y)).map(|a| json!({
            "id":format!("livestock-{}",a.id), "kind":"livestock", "species":a.species,
            "cellId":format!("h{}",a.cell), "home":format!("h{}",a.home),
            "x":a.motion.position.x, "y":a.motion.position.y, "moving":a.motion.goal.is_some(), "activity":a.activity,
            "age":a.age,"female":a.female,"energy":a.body.energy,"nutrients":a.body.nutrients,
            "produced":a.produced,
            "brood":match a.brood {Brood::Ready=>"ready", Brood::Expecting(_)=>"expecting", Brood::Nursing(_)=>"nursing"}
        })).collect()
    }

    pub(super) fn counts(&self) -> (usize, usize) {
        let chickens = self
            .animals
            .iter()
            .filter(|a| a.species == Species::Chicken)
            .count();
        (chickens, self.animals.len() - chickens)
    }

    pub(super) fn products(&self) -> (u16, u16) {
        let mut result = (0, 0);
        for a in self.animals.iter().filter(|a| a.produced) {
            if a.species.traits().milk {
                result.1 += 1;
            } else {
                result.0 += 1;
            }
        }
        result
    }

    pub(super) fn need(&self, home: usize) -> u16 {
        self.animals
            .iter()
            .filter(|a| a.home == home)
            .map(|a| u16::from(a.species.traits().ration))
            .sum()
    }

    #[cfg(test)]
    pub(super) fn nutrients(&self) -> u64 {
        self.animals
            .iter()
            .map(|a| u64::from(a.body.nutrients))
            .sum()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ecology::Ecology;

    const HOME: usize = super::super::HOMES[0];

    impl Stock {
        fn window(&mut self, start: u64, eco: &mut EcologySave, yards: &mut [Yard]) {
            for phase in start..start + 100 {
                self.step(phase, eco, yards);
            }
        }
    }
    fn farm() -> (EcologySave, Stock, [Yard; 1]) {
        let mut eco = Ecology::open(4, COLS, 0, None).unwrap().state;
        for (i, cell) in eco.cells.iter_mut().enumerate() {
            if distance(HOME, i) <= 2 {
                cell[2] = 0;
            }
        }
        (eco, Stock::new(&[HOME]), [Yard::new(HOME)])
    }

    fn matter(eco: &EcologySave, stock: &Stock, yard: &Yard) -> u64 {
        stock.nutrients()
            + u64::from(yard.feed + yard.food)
            + (0..eco.cells.len())
                .filter(|&i| distance(HOME, i) <= 2)
                .map(|i| u64::from(eco.cells[i][2]) + u64::from(eco.litter[i]))
                .sum::<u64>()
    }

    #[test]
    fn a_rival_can_crop_the_pasture_before_the_flock_reaches_it() {
        let (mut eco, mut stock, mut yards) = farm();
        yards[0].feed = 10;
        eco.cells[HOME + 1][2] = 20;
        let initial = stock.clone();
        for phase in 200..=220 {
            stock.step(phase, &mut eco, &mut yards);
        }
        assert!(
            stock
                .animals
                .iter()
                .zip(&initial.animals)
                .any(|(a, b)| a.cell == HOME
                    && a.motion.position != b.motion.position
                    && a.motion.goal.is_some())
        );
        eco.cells[HOME + 1][2] = 3;
        let before = matter(&eco, &stock, &yards[0]);
        for phase in 221..400 {
            stock.step(phase, &mut eco, &mut yards);
        }
        assert!(
            stock
                .animals
                .iter()
                .all(|a| a.cell == HOME + 1 && a.motion.goal.is_none())
        );
        stock.window(400, &mut eco, &mut yards);
        assert_eq!(eco.cells[HOME + 1][2], 0);
        let mut restored: Stock = serde_json::from_value(json!(stock)).unwrap();
        restored.validate(&[HOME], &eco).unwrap();
        let (mut copy, mut pens) = (eco.clone(), yards.clone());
        for phase in [900, 1000, 1100] {
            stock.window(phase, &mut eco, &mut yards);
            restored.window(phase, &mut copy, &mut pens);
        }
        assert_eq!(yards[0].feed, 3);
        assert_eq!(before, matter(&eco, &stock, &yards[0]));
        assert!(restored == stock && copy == eco && pens == yards);
    }

    #[test]
    fn stored_feed_supports_offspring_eggs_and_milk_but_not_unlimited_growth() {
        let (mut eco, mut stock, mut yards) = farm();
        let mut totals = (0, 0);
        for day in 0..60 {
            eco.day = day;
            yards[0].feed = stock.need(HOME);
            yards[0].food = 0;
            let before = matter(&eco, &stock, &yards[0]);
            for phase in [200, 400, 900, 1000, 1100] {
                stock.window(phase, &mut eco, &mut yards);
            }
            let (eggs, milk) = stock.products();
            totals.0 += eggs;
            totals.1 += milk;
            assert_eq!(eggs + milk, yards[0].food);
            assert_eq!(before, matter(&eco, &stock, &yards[0]));
            stock.validate(&[HOME], &eco).unwrap();
        }
        let (birds, sheep) = stock.counts();
        assert!(birds > 4 && sheep > 2 && totals.0 > 0 && totals.1 > 0);
        stock.animals[0].id = stock.animals[1].id;
        assert!(stock.validate(&[HOME], &eco).is_err());
    }

    #[test]
    fn stranded_animals_can_shelter_outside_the_pasture_and_walk_back() {
        let (mut eco, mut stock, mut yards) = farm();
        for a in &mut stock.animals {
            a.cell = HOME + 1;
            a.motion = Motion::at(place(a.cell, 5 + a.id as usize));
        }
        eco.cells[HOME][4] = 50;
        eco.cells[HOME + 1][4] = 35;
        eco.cells[HOME + 2][2] = 24;
        stock.window(200, &mut eco, &mut yards);
        assert!(stock.animals.iter().all(|a| a.cell == HOME + 2));
        stock.validate(&[HOME], &eco).unwrap();
        for phase in [400, 800, 900, 1000, 1100] {
            stock.window(phase, &mut eco, &mut yards);
        }
        assert!(
            stock
                .animals
                .iter()
                .all(|a| a.cell == HOME + 2 && a.activity == Activity::Sheltering)
        );
        eco.cells[HOME][4] = 0;
        eco.cells[HOME + 1][4] = 0;
        stock.window(800, &mut eco, &mut yards);
        assert!(stock.animals.iter().all(|a| a.cell == HOME + 1));
        stock.window(900, &mut eco, &mut yards);
        assert!(stock.animals.iter().all(|a| a.cell == HOME));
    }

    #[test]
    fn a_flood_costs_energy_but_a_trapped_animal_cannot_survive_fire() {
        let (mut eco, mut stock, mut yards) = farm();
        for i in neighbours(HOME).chain([HOME]) {
            eco.cells[i][4] = 40;
        }
        let before = matter(&eco, &stock, &yards[0]);
        for phase in [200, 400, 800, 900, 1000, 1100] {
            stock.window(phase, &mut eco, &mut yards);
        }
        assert_eq!(stock.counts(), (4, 2));
        assert_eq!(stock.animals[0].body.energy, 28);
        assert_eq!(stock.products(), (0, 0));
        eco.cells[HOME][4] = 0;
        eco.burn_age[HOME] = 1;
        for phase in [200, 400, 800, 900, 1000, 1100] {
            stock.window(phase, &mut eco, &mut yards);
        }
        assert_eq!(stock.counts(), (0, 0));
        assert_eq!(before, matter(&eco, &stock, &yards[0]));
    }

    #[test]
    fn flooded_yard_blocks_feed_and_no_animal_is_reseeded() {
        let (mut eco, mut stock, mut yards) = farm();
        eco.cells[HOME][4] = 21;
        eco.burn_age[HOME + 1] = 1;
        eco.cells[HOME + 1][2] = 80;
        yards[0].feed = CAP;
        let before = matter(&eco, &stock, &yards[0]);
        for day in 0..5 {
            eco.day = day;
            for phase in [200, 400, 900, 1000, 1100] {
                stock.window(phase, &mut eco, &mut yards);
            }
        }
        assert_eq!(yards[0].feed, CAP);
        assert_eq!(stock.counts(), (0, 0));
        assert_eq!(before, matter(&eco, &stock, &yards[0]));
        let mut restored: Stock = serde_json::from_value(json!(stock)).unwrap();
        restored.validate(&[HOME], &eco).unwrap();
        eco.cells[HOME][4] = 0;
        restored.window(1100, &mut eco, &mut yards);
        assert_eq!(restored.counts(), (0, 0));
    }
}
