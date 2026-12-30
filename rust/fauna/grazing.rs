//! A bite is resolved at contact. Animal lists have different owners and
//! overlapping IDs, but their requests compete for the same living tissue.
use super::Body;
use crate::{
    ecology::{EcologySave, draw, safe_ground},
    food::{PlantDiet, PlantFood, PlantSource, SERVING},
    motion::Point,
    rooted::Rooted,
};

pub(crate) const BITE: PlantFood = PlantFood {
    source: PlantSource::Standing,
    units: 1,
};
pub(crate) const REACH: f64 = 8.;

pub(crate) fn within_reach(position: Point, goal: Point, cols: usize) -> bool {
    position.cell(cols) == goal.cell(cols) && position.distance_squared(goal) <= REACH * REACH
}

pub(crate) fn choose_shoot(
    s: &EcologySave,
    cell: usize,
    position: Point,
    diet: PlantDiet,
) -> Option<(u64, Point)> {
    if !diet.accepts(BITE) || !safe_ground(s, cell) || s.cells[cell][2] == 0 {
        return None;
    }
    s.rooted.as_ref()?.nearest_grass(s, cell, position)
}

// Indices are valid only within this step. They never set the priority.
#[derive(Clone, Copy)]
pub(crate) enum Consumer {
    Wild(usize),
    Domestic(usize),
}

pub(crate) struct Diner {
    pub consumer: Consumer,
    pub id: u64,
    pub diet: PlantDiet,
    pub position: Point,
    pub shares_per_unit: u16,
}

struct Claim {
    source: u64,
    cell: usize,
    diner: Diner,
}

#[derive(Default)]
pub(crate) struct Grazing(Vec<Claim>);

impl Grazing {
    pub(crate) fn arrive(&mut self, s: &EcologySave, shoot: u64, diner: Diner) {
        let cell = diner.position.cell(s.cols);
        if diner.diet.accepts(BITE)
            && safe_ground(s, cell)
            && within_reach(diner.position, Rooted::position(s, cell, shoot), s.cols)
        {
            self.0.push(Claim {
                source: shoot,
                cell,
                diner,
            });
        }
    }

    pub(crate) fn resolve(
        self,
        s: &mut EcologySave,
        phase: u64,
        receive: impl FnMut(&mut EcologySave, Consumer, Body),
    ) {
        self.distribute(s, phase, EcologySave::bite, receive);
    }

    pub(super) fn at_serving(&mut self, s: &EcologySave, diner: Diner) {
        let cell = diner.position.cell(s.cols);
        if diner.diet.accepts(SERVING) && safe_ground(s, cell) {
            self.0.push(Claim {
                source: cell as u64,
                cell,
                diner,
            });
        }
    }

    pub(super) fn leftovers(
        self,
        s: &mut EcologySave,
        portions: &mut [u8],
        receive: impl FnMut(&mut EcologySave, Consumer, Body),
    ) {
        self.distribute(
            s,
            crate::ecology::CYCLE,
            |_, i, _| {
                if portions[i] == 0 {
                    return false;
                }
                portions[i] -= 1;
                true
            },
            receive,
        );
    }

    fn distribute(
        mut self,
        s: &mut EcologySave,
        phase: u64,
        mut take: impl FnMut(&mut EcologySave, usize, u64) -> bool,
        mut receive: impl FnMut(&mut EcologySave, Consumer, Body),
    ) {
        self.0.sort_unstable_by_key(|claim| {
            let id = claim.diner.id;
            let namespace = match claim.diner.consumer {
                Consumer::Wild(_) => 0,
                Consumer::Domestic(_) => 0x57ac,
            };
            (
                claim.source,
                draw(s.seed ^ namespace ^ phase as u32, s.day, id as usize),
                id,
                namespace,
            )
        });
        // A unit is either eaten whole or split into two small bites.
        // Only the second half at this source in this tick can use the
        // energy already paid for. Matter transfers exactly once.
        let mut half = None;
        for Claim {
            source,
            cell,
            diner,
        } in self.0
        {
            let split = diner.shares_per_unit == 2;
            let shared = split && half == Some(source);
            if !shared && !take(s, cell, source) {
                continue;
            }
            if split {
                half = (!shared).then_some(source);
            }
            receive(
                s,
                diner.consumer,
                Body {
                    energy: 14 / diner.shares_per_unit,
                    nutrients: u16::from(!shared),
                },
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ecology::Ecology;

    const PATCH: usize = 36;
    const DIET: PlantDiet = PlantDiet(&[PlantSource::Standing]);

    fn blade() -> (EcologySave, u64, Point) {
        let mut s = Ecology::open(4, 8, 0, None).unwrap().state;
        s.cells[PATCH] = [60, 50, 1, 0, 0];
        s.rooted = Some(Rooted::found(&mut s));
        let (id, pos) = choose_shoot(&s, PATCH, Point::default(), DIET).unwrap();
        (s, id, pos)
    }

    #[test]
    fn overlapping_ids_from_different_rosters_compete_independently_of_iteration_order() {
        let (original, shoot, position) = blade();
        let contest = |phase, order: [Consumer; 2]| {
            let mut s = original.clone();
            let mut queue = Grazing::default();
            for consumer in order {
                queue.arrive(
                    &s,
                    shoot,
                    Diner {
                        consumer,
                        id: 1,
                        diet: DIET,
                        position,
                        shares_per_unit: 1,
                    },
                );
            }
            let mut winner = None;
            queue.resolve(&mut s, phase, |_, who, body| {
                assert!(winner.is_none());
                assert_eq!((body.energy, body.nutrients), (14, 1));
                winner = Some(matches!(who, Consumer::Wild(_)));
            });
            assert_eq!(s.cells[PATCH][2], 0);
            s.rooted.as_ref().unwrap().validate(&s).unwrap();
            winner.unwrap()
        };
        let mut wild_wins = 0;
        for phase in 200..232 {
            let a = contest(phase, [Consumer::Wild(0), Consumer::Domestic(1)]);
            let b = contest(phase, [Consumer::Domestic(5), Consumer::Wild(4)]);
            assert_eq!(a, b);
            wild_wins += u32::from(a);
        }
        assert!((1..32).contains(&wild_wins));
    }

    #[test]
    fn a_diet_or_distance_mismatch_rejects_a_direct_claim() {
        let (mut s, shoot, position) = blade();
        let gathered = PlantDiet(&[PlantSource::Gathered]);
        assert!(choose_shoot(&s, PATCH, position, gathered).is_none());
        let mut distant = position;
        distant.x += if position.x < 450. { 12. } else { -12. };
        let mut queue = Grazing::default();
        for (diet, position) in [(gathered, position), (DIET, distant)] {
            queue.arrive(
                &s,
                shoot,
                Diner {
                    consumer: Consumer::Domestic(0),
                    id: 1,
                    diet,
                    position,
                    shares_per_unit: 1,
                },
            );
        }
        queue.resolve(&mut s, 200, |_, _, _| panic!("invalid meal"));
        assert_eq!(s.cells[PATCH][2], 1);
    }
}
