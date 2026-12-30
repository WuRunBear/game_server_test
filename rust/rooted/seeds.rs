//! Dormant grass propagules. One seed carries one unit of tissue and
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
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SeedBank {
    seeds: Vec<Seed>,
    pub sprouted: u64,
    pub decayed: u64,
}

impl SeedBank {
    pub fn count(&self) -> u64 {
        self.seeds.len() as u64
    }
    pub fn valid(&self, s: &EcologySave) -> bool {
        let Some(life) = s.rooted.as_ref() else {
            return false;
        };
        let mut ids = HashSet::new();
        let mut counts = vec![0; s.cells.len()];
        self.sprouted <= MAX_SAFE
            && self.decayed <= MAX_SAFE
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
                    && s.day - a.born < LIFETIME
                    && ids.insert(a.id)
            })
            && life.patches.iter().flatten().all(|a| !ids.contains(&a.id))
    }

    pub fn dawn(&mut self, eco: &mut Ecology) {
        let s = &mut eco.state;
        let mut life = s.rooted.take().unwrap();
        let mut counts = vec![0; s.cells.len()];
        let t = &mut eco.terrain;
        self.seeds.retain(|a| {
            let i = a.cell;
            let age = s.day - a.born;
            if age >= LIFETIME || s.burn_age[i] == 1 {
                s.litter[i] = s.litter[i].saturating_add(1);
                self.decayed += 1;
                return false;
            }
            let d = draw(s.seed ^ 0x3d71, a.born, a.id as usize);
            if age >= 4 + u64::from(d % 16) {
                let g = environment::sample(s, Rooted::position(s, i, a.id));
                let patch = &mut life.patches[i];
                if g.water >= 28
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
                parent.biomass -= 1;
                parent.energy -= 12;
                parent.activity = Activity::Spreading;
                s.cells[i][2] -= 1;
                self.seeds.push(Seed {
                    id: life.next_id,
                    cell: i,
                    born: s.day,
                });
                life.next_id += 1;
                counts[i] += 1;
            }
        }
        s.rooted = Some(life);
    }
}
