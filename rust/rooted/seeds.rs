//! Dormant grass propagules. Each carries one living unit, may have a coat and
//! reserves an organism id. No adult or history is required for germination.
use super::*;
use crate::ecology::Ecology;

const LIFETIME: u64 = 38;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Seed {
    id: u64,
    cell: usize,
    born: u64,
    #[serde(default)]
    coated: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SeedBank {
    seeds: Vec<Seed>,
    pub sprouted: u64,
    pub decayed: u64,
    #[serde(default)]
    pub delayed: u64,
}

impl Seed {
    fn lifetime(&self) -> u64 {
        if self.coated { 120 } else { LIFETIME }
    }
}
impl SeedBank {
    pub fn count(&self) -> u64 {
        self.seeds.len() as u64
    }
    pub fn coated(&self) -> u64 {
        self.seeds.iter().filter(|a| a.coated).count() as u64
    }
    pub fn material(&self) -> u64 {
        self.count() + self.coated()
    }
    pub fn valid(&self, s: &EcologySave) -> bool {
        let Some(life) = s.rooted.as_ref() else {
            return false;
        };
        let mut ids = HashSet::new();
        let mut counts = vec![0; s.cells.len()];
        self.sprouted <= MAX_SAFE
            && self.decayed <= MAX_SAFE
            && self.delayed <= self.sprouted
            && self.sprouted + self.decayed + self.count() < life.next_id
            && self.seeds.iter().all(|a| {
                if a.cell >= counts.len() {
                    return false;
                }
                counts[a.cell] += 1;
                counts[a.cell] <= Kind::Grass.space()
                    && s.cells[a.cell][0] > 0
                    && a.id > 0
                    && a.id < life.next_id
                    && a.born > 0
                    && a.born <= s.day
                    && s.day - a.born < a.lifetime()
                    && ids.insert(a.id)
            })
            && life.patches.iter().flatten().all(|a| !ids.contains(&a.id))
    }

    pub fn dawn(&mut self, eco: &mut Ecology, invest: bool) {
        let s = &mut eco.state;
        let mut life = s.rooted.take().unwrap();
        let mut counts = vec![0; s.cells.len()];
        let t = &mut eco.terrain;
        self.seeds.retain(|a| {
            let i = a.cell;
            let age = s.day - a.born;
            if age >= a.lifetime() || s.burn_age[i] == 1 {
                s.litter[i] = s.litter[i].saturating_add(1 + u32::from(a.coated));
                self.decayed += 1;
                return false;
            }
            let d = draw(s.seed ^ 0x3d71, a.born, a.id as usize);
            let delay = if a.coated {
                18 + u64::from(d % 64)
            } else {
                4 + u64::from(d % 16)
            };
            if age >= delay {
                let g = environment::sample(s, Rooted::position(s, i, a.id));
                let patch = &mut life.patches[i];
                if g.water >= if a.coated { 35 } else { 28 }
                    && g.depth <= DEEP
                    && g.nutrients > 0
                    && s.cells[i][2] + s.nutrients[i] < CAPACITY
                    && s.cells[i][2] < Kind::Grass.limit(s, t, i, g.depth)
                    && patch.iter().filter(|a| a.kind == Kind::Grass).count() < Kind::Grass.space()
                {
                    let k = patch.len();
                    patch.push(Life {
                        id: a.id,
                        kind: Kind::Grass,
                        born: s.day,
                        next: 0,
                        biomass: 1,
                        energy: 8,
                        activity: Activity::Resting,
                    });
                    s.cells[i][2] += 1;
                    life.schedule(s, t, i, k, s.day * CYCLE);
                    if a.coated {
                        self.delayed += 1;
                        s.litter[i] = s.litter[i].saturating_add(1);
                    }
                    self.sprouted += 1;
                    return false;
                }
            }
            counts[i] += 1;
            true
        });
        for (i, patch) in life.patches.iter_mut().enumerate() {
            for parent in patch.iter_mut() {
                if counts[i] >= Kind::Grass.space() || life.next_id >= MAX_SAFE {
                    break;
                }
                if parent.kind != Kind::Grass
                    || parent.biomass < 9
                    || parent.energy < 12
                    || !draw(s.seed ^ 0x1c43, s.day, parent.id as usize).is_multiple_of(9)
                {
                    continue;
                }
                // A thicker coat costs actual parent tissue and energy. Vary
                // dormancy among siblings, never consult the current population.
                let coated = invest
                    && parent.biomass >= 10
                    && parent.energy >= 24
                    && draw(s.seed ^ 0x94f3, s.day, parent.id as usize).is_multiple_of(3);
                let units = 1 + u8::from(coated);
                parent.biomass -= units;
                parent.energy -= 12 * units;
                parent.activity = Activity::Spreading;
                s.cells[i][2] -= units;
                self.seeds.push(Seed {
                    id: life.next_id,
                    cell: i,
                    coated,
                    born: s.day,
                });
                life.next_id += 1;
                counts[i] += 1;
            }
        }
        s.rooted = Some(life);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fertile() -> (Ecology, SeedBank) {
        let mut eco = Ecology::open(crate::ecology::weather_seed("town"), 32, 0, None).unwrap();
        eco.enable_life(true, 0).unwrap();
        let s = &mut eco.state;
        s.day = 1;
        for plant in s.rooted.as_mut().unwrap().patches.iter_mut().flatten() {
            plant.energy = 30;
        }
        (eco, SeedBank::default())
    }
    fn totals(eco: &Ecology) -> (u64, u64, u64) {
        let s = &eco.state;
        (
            s.cells.iter().map(|c| u64::from(c[2])).sum(),
            s.rooted
                .as_ref()
                .unwrap()
                .patches
                .iter()
                .flatten()
                .map(|a| u64::from(a.energy))
                .sum(),
            s.litter.iter().map(|&n| u64::from(n)).sum(),
        )
    }
    #[test]
    fn parents_fund_every_coat_and_expired_seeds_feed_the_ground() {
        let (mut eco, mut bank) = fertile();
        let (grass, energy, dead) = totals(&eco);
        bank.dawn(&mut eco, true);
        let (after, spent, _) = totals(&eco);
        let cost = bank.material();
        assert!(bank.coated() > 0 && bank.coated() < bank.count());
        assert_eq!(grass - after, cost);
        assert_eq!(energy - spent, cost * 12);
        assert!(bank.valid(&eco.state));
        let count = bank.count();
        for plant in eco
            .state
            .rooted
            .as_mut()
            .unwrap()
            .patches
            .iter_mut()
            .flatten()
        {
            plant.energy = 0;
        }
        eco.state.day = 121;
        bank.dawn(&mut eco, true);
        assert_eq!(bank.material(), 0);
        assert_eq!(count, bank.decayed);
        assert_eq!(totals(&eco).2, dead + cost);
        eco.state.day += 1;
        bank.dawn(&mut eco, true);
        assert_eq!(bank.material(), 0);
    }
    #[test]
    fn delayed_germination_returns_only_the_coat_to_litter() {
        let (mut eco, mut bank) = fertile();
        bank.dawn(&mut eco, true);
        bank.seeds.retain(|a| a.coated);
        let s = &mut eco.state;
        for (i, patch) in s.rooted.as_mut().unwrap().patches.iter_mut().enumerate() {
            patch.retain(|a| a.kind != Kind::Grass);
            s.cells[i][2] = 0;
        }
        let (grass, _, dead) = totals(&eco);
        let count = bank.count();
        eco.state.day = 18;
        bank.dawn(&mut eco, true);
        assert_eq!(bank.sprouted, 0);
        eco.state.day = 83;
        bank.dawn(&mut eco, true);
        assert!(bank.delayed > 0);
        assert_eq!(bank.delayed, bank.sprouted);
        assert_eq!(count, bank.count() + bank.delayed);
        let (after, _, litter) = totals(&eco);
        assert_eq!(after - grass, bank.delayed);
        assert_eq!(litter - dead, bank.delayed);
    }
}
