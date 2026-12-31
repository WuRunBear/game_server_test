//! Inherited traits and first-hand experience of mobile grazers. A newborn
//! receives two alleles at each locus but never its parents' observations.
use crate::{
    ecology::{EcologySave, draw},
    motion::Point,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const LIMIT: usize = 4;
const MAX_ALLELE: u8 = 8;
pub(super) const MAX_BONUS: f64 = 32.;

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Genome {
    pace: [u8; 2],
    retention: [u8; 2],
    generation: u32,
    parents: [u64; 2],
}

impl Genome {
    pub(crate) fn founder(seed: u32, id: u64) -> Self {
        let allele = |index| (draw(seed ^ 0xA11E, id, index) % 9) as u8;
        Self {
            pace: [allele(0), allele(1)],
            retention: [allele(2), allele(3)],
            generation: 0,
            parents: [0, 0],
        }
    }

    pub(crate) fn offspring(self, other: Self, parents: [u64; 2], seed: u32, at: u64) -> Self {
        let salt = draw(seed ^ 0xBC19, parents[0], parents[1] as usize);
        let pass = |pair: [u8; 2], index| {
            let roll = draw(salt, at, index);
            let allele = pair[(roll & 1) as usize];
            // One mutation opportunity in 32 per transmitted allele.
            if (roll >> 1).is_multiple_of(32) {
                if allele == 0 || (allele < MAX_ALLELE && roll & 64 != 0) {
                    allele + 1
                } else {
                    allele - 1
                }
            } else {
                allele
            }
        };
        Self {
            pace: [pass(self.pace, 0), pass(other.pace, 1)],
            retention: [pass(self.retention, 2), pass(other.retention, 3)],
            generation: self.generation.max(other.generation).saturating_add(1),
            parents,
        }
    }

    pub(crate) fn valid(self, child: u64) -> bool {
        self.pace
            .into_iter()
            .chain(self.retention)
            .all(|v| v <= MAX_ALLELE)
            && if self.generation == 0 {
                self.parents == [0, 0]
            } else {
                u64::from(self.generation) < child
                    && self.parents[0] != self.parents[1]
                    && self.parents.iter().all(|id| (1..child).contains(id))
            }
    }

    // Greater pace increases metabolic cost per distance as well as speed.
    pub(crate) fn pace(self) -> u16 {
        84 + 2 * u16::from(self.pace[0] + self.pace[1])
    }
    pub(crate) fn speed(self) -> f64 {
        f64::from(self.pace()) / 100.
    }
    pub(crate) fn valid_brood(self, mother: u64, next_id: u64) -> bool {
        self.valid(next_id) && (self.generation == 0 || self.parents[0] == mother)
    }
    fn retention(self) -> u64 {
        1 + u64::from(self.retention[0] + self.retention[1]) / 2
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Outcome {
    Meal,
    Miss,
    Danger,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Place {
    at: Point,
    day: u64,
    outcome: Outcome,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Individual {
    pub(crate) genome: Genome,
    places: Vec<Place>,
    // A bounded trail of empty searches. A meal starts a new search.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    trail: Vec<Point>,
}

impl Individual {
    pub(crate) fn new(genome: Genome) -> Self {
        Self {
            genome,
            places: Vec::new(),
            trail: Vec::new(),
        }
    }

    pub(crate) fn valid(&self, s: &EcologySave, id: u64) -> bool {
        let bounds = 0.0..(s.cols * 100) as f64;
        self.genome.valid(id)
            && self.trail.len() <= LIMIT
            && self
                .trail
                .iter()
                .all(|p| bounds.contains(&p.x) && bounds.contains(&p.y))
            && self.places.len() <= LIMIT
            && self.places.windows(2).all(|w| w[0].day <= w[1].day)
            && self
                .places
                .iter()
                .all(|m| m.day <= s.day && bounds.contains(&m.at.x) && bounds.contains(&m.at.y))
    }

    pub(crate) fn remember(&mut self, day: u64, at: Point, outcome: Outcome) {
        if matches!(outcome, Outcome::Meal) {
            self.trail.clear();
        }
        let keep = self.genome.retention();
        self.places.retain(|m| {
            day - m.day < keep
                && ((m.outcome == Outcome::Danger) != (outcome == Outcome::Danger)
                    || m.at.distance_squared(at) > 25. * 25.)
        });
        if self.places.len() == LIMIT {
            self.places.remove(0);
        }
        self.places.push(Place { at, day, outcome });
    }

    fn strength(&self, m: &Place, day: u64, at: Point) -> f64 {
        let keep = self.genome.retention();
        let age = day - m.day;
        if age >= keep {
            return 0.;
        }
        let proximity = (1. - m.at.distance_squared(at) / (60. * 60.)).max(0.);
        proximity * (keep - age) as f64 / keep as f64
    }

    pub(crate) fn alarm(&self, day: u64, at: Point) -> u8 {
        self.places
            .iter()
            .filter(|m| m.outcome == Outcome::Danger)
            .map(|m| (65. * self.strength(m, day, at)) as u8)
            .max()
            .unwrap_or(0)
    }

    // How reliable has this area been? A dangerous encounter can
    // coexist with a meal. Alarm is assessed separately from reliability.
    pub(crate) fn confidence(&self, day: u64, at: Point) -> i32 {
        let mut chance = 80.;
        for m in &self.places {
            chance += self.strength(m, day, at)
                * match m.outcome {
                    Outcome::Meal => 20.,
                    Outcome::Miss => -36.,
                    Outcome::Danger => 0.,
                };
        }
        chance.round().clamp(10., 100.) as i32
    }

    // Translate past experiences into the extra distance worth travelling.
    // Never use memories to make an invisible shoot a legal target.
    pub(crate) fn bias(&self, day: u64, at: Point) -> f64 {
        self.places
            .iter()
            .map(|m| {
                let value = match m.outcome {
                    Outcome::Meal => 28.,
                    Outcome::Miss => -25.,
                    Outcome::Danger => -70.,
                };
                value * self.strength(m, day, at)
            })
            .sum::<f64>()
            .clamp(-80., MAX_BONUS)
    }

    // With nothing in sight, search toward a remembered meal without
    // looking up any current resource at that remote position. Once in
    // view, trust direct observation and resume normal exploration.
    pub(crate) fn search(&self, day: u64, at: Point, sight: f64) -> Option<Point> {
        self.places
            .iter()
            .rev()
            .find(|m| {
                m.outcome == Outcome::Meal
                    && day - m.day < self.genome.retention()
                    && m.at.distance_squared(at) > sight * sight
                    && self.bias(day, m.at) > 0.
            })
            .map(|m| at.toward(m.at, sight.min(120.)))
    }

    pub(crate) fn searching(&self) -> bool {
        !self.trail.is_empty()
    }

    // Only call after a local scan with no acceptable shoots. A remembered
    // meal inside this empty view no longer warrants a return journey.
    pub(super) fn scanned(&mut self, at: Point, sight: f64) {
        self.places
            .retain(|m| m.outcome != Outcome::Meal || m.at.distance_squared(at) > sight * sight);
        if self
            .trail
            .last()
            .is_some_and(|p| p.distance_squared(at) < 16. * 16.)
        {
            return;
        }
        if self.trail.len() == LIMIT {
            self.trail.remove(0);
        }
        self.trail.push(at);
    }
    pub(super) fn search_score(&self, day: u64, p: Point) -> f64 {
        let mut value = self.bias(day, p);
        for at in &self.trail {
            value -= (195. - at.distance_squared(p).sqrt()).max(0.);
        }
        value
    }
    pub(crate) fn view(&self, day: u64) -> Value {
        let days = self.genome.retention();
        json!({"generation": self.genome.generation, "pace": self.genome.pace(),
            "retention": days, "memories": self.places.iter().filter(|m| day - m.day < days).count()})
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recombination_can_change_traits_but_never_imports_experience() {
        let mut a = Genome::founder(34, 1);
        a.pace = [0, 3];
        let mut b = Genome::founder(34, 2);
        b.pace = [5, 8];
        let mut inherited = [false; 4];
        let mut mutated = false;
        for tick in 1..=512 {
            let child = a.offspring(b, [1, 2], 34, tick);
            assert_eq!(child, a.offspring(b, [1, 2], 34, tick));
            assert_eq!(child.generation, 1);
            assert!(child.valid_brood(1, 3) && !child.valid_brood(2, 3));
            assert!(child.pace[0] <= 4 && child.pace[1] >= 4);
            for (flag, allele) in inherited.iter_mut().zip([0, 3, 5, 8]) {
                *flag |= child.pace.contains(&allele);
            }
            mutated |= !a.pace.contains(&child.pace[0]) || !b.pace.contains(&child.pace[1]);
        }
        assert!(inherited.into_iter().all(|v| v) && mutated);
    }

    #[test]
    fn a_familiar_meadow_can_guide_search_but_its_memory_fades() {
        let mut life = Individual::new(Genome::founder(9, 2));
        life.genome.retention = [2, 4];
        let meadow = Point { x: 400., y: 300. };
        let here = Point { x: 100., y: 300. };
        life.remember(1, meadow, Outcome::Meal);
        assert_eq!(life.search(2, here, 95.), Some(Point { x: 195., y: 300. }));
        assert!(life.search(2, meadow, 95.).is_none());
        assert!(life.search(5, here, 95.).is_none());
        assert!(life.bias(3, meadow) > 0. && life.bias(3, meadow) < life.bias(2, meadow));
        life.remember(3, meadow, Outcome::Danger);
        assert!(life.search(3, here, 95.).is_none());
        assert!(life.alarm(3, meadow) > 0);
        assert_eq!(life.alarm(3, here), 0);
        assert_eq!(life.alarm(7, meadow), 0);
        for n in 1..=6 {
            life.remember(
                n + 4,
                Point {
                    x: 50. * n as f64,
                    y: 42.,
                },
                Outcome::Meal,
            );
        }
        assert!(life.places.len() <= LIMIT);
    }
}
