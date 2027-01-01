//! Domestic prey share the hunter's time, diet, reserves and live position.
//! The owner of the animal must still hand over that exact body on contact.
use super::*;
use crate::{
    contact::{Animal, Person, Signal, Target},
    fauna::{deposit, predation::SIGHT},
    survival::{Prospect, pressure},
};
use std::cmp::Reverse;

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Encounter {
    Flee,
    Chase(u64),
    Strike(u64),
}

impl Encounter {
    pub(super) fn valid(self, track: Track, now: u64, ready: u64) -> bool {
        if track.pounce.is_some() || ready <= now {
            return false;
        }
        match self {
            Self::Flee => track.goal.is_some() && ready <= now + SEARCH,
            Self::Chase(id) => {
                (1..MAX_SAFE).contains(&id) && track.goal.is_some() && ready <= now + SEARCH
            }
            Self::Strike(id) => {
                (1..MAX_SAFE).contains(&id)
                    && track.goal.is_none()
                    && ready > POUNCE
                    && ready <= now + POUNCE
            }
        }
    }
}

type TakeBird<'a> = dyn FnMut(&mut EcologySave, u64) -> Option<Body> + 'a;

pub(in crate::fauna::hunters::timing) struct Neighbours<'a> {
    people: &'a [Person],
    flock: &'a [Animal],
    take: &'a mut TakeBird<'a>,
    taken: Vec<u64>,
    out: &'a mut Vec<Signal>,
}

impl Ecology {
    pub(crate) fn contact_hunters(
        &mut self,
        tick: u64,
        wildlife: &mut Wildlife,
        people: &[Person],
        flock: &[Animal],
        mut take: impl FnMut(&mut EcologySave, u64) -> Option<Body>,
        out: &mut Vec<Signal>,
    ) {
        // Town::before_hunt has opened the day before resolving human hunts.
        let town = Neighbours {
            people,
            flock,
            take: &mut take,
            taken: Vec::new(),
            out,
        };
        self.spatial_hunters(tick, wildlife, true, Some(town));
    }
}

impl Schedule {
    // A shout can interrupt a chase, but escape is a walk and costs energy.
    fn retreat(&mut self, s: &EcologySave, from: Point, tick: u64) {
        self.rest(tick + SEARCH);
        let track = self.track.as_mut().unwrap();
        let at = track.position;
        let roll = draw(s.seed ^ 0x8913, tick, self.id as usize);
        let range = from.distance_squared(at).sqrt();
        track.goal = [50., 10.].into_iter().find_map(|extra| {
            refuge(s, at, roll, |p| {
                from.distance_squared(p) >= (range + extra).powi(2)
                    && (1..=5).all(|step| safe_at(s, at.toward(p, 25. * f64::from(step))))
            })
        });
        if track.goal.is_some() {
            track.encounter = Some(Encounter::Flee);
        }
    }
}

impl EcologySave {
    pub(crate) fn fox_activity(&self, fox: &Fox) -> Option<&'static str> {
        let clock = self.hunter_clock.as_ref()?;
        let index = clock.0.binary_search_by_key(&fox.id, |a| a.id).ok()?;
        let track = clock.0[index].track?;
        match track.encounter {
            Some(Encounter::Flee) => Some("fleeing"),
            Some(Encounter::Chase(_)) => Some("chasing"),
            Some(Encounter::Strike(_)) => Some("pouncing"),
            None => track.pounce.map(|_| "pouncing"),
        }
    }

    // Return the injury to the caller, which owns the human body.
    pub(crate) fn drive_fox(&mut self, id: u64, from: Point, tick: u64) -> Option<u8> {
        let clock = self.hunter_clock.as_ref()?;
        let index = clock.0.binary_search_by_key(&id, |a| a.id).ok()?;
        let mut a = clock.0[index];
        let at = a.track?.position;
        let d = at.distance_squared(from);
        if a.trip.is_some()
            || a.track?.encounter == Some(Encounter::Flee)
            || d > 64. * 64.
            || !safe_at(self, from)
            || !safe_at(self, at)
        {
            return None;
        }
        a.retreat(self, from, tick);
        let roll = draw(self.seed ^ 0xa83f, tick, id as usize);
        let cornered = a.track?.goal.is_none();
        let bitten = d <= 14. * 14. && roll % 100 < if cornered { 70 } else { 25 };
        self.hunter_clock.as_mut()?.0[index] = a;
        Some(if bitten {
            4 + (roll >> 16) as u8 % 7
        } else {
            0
        })
    }
}

// Cover, water and the bird's ability to dodge still count at the strike.
fn chance(s: &EcologySave, at: Point) -> i32 {
    let i = at.cell(s.cols);
    48 - i32::from(s.cells[i][2] / 6 + s.canopy[i] / 12 + sample(s, at).depth / 2)
}

impl Neighbours<'_> {
    pub(super) fn bird(&self, id: u64) -> Option<Point> {
        self.flock
            .iter()
            .find(|p| p.poultry && p.target == Target::Livestock(id) && !self.taken.contains(&id))
            .map(|p| p.at)
    }

    pub(super) fn avoid_people(
        &mut self,
        s: &EcologySave,
        a: &mut Schedule,
        fox: Fox,
        tick: u64,
    ) -> bool {
        let at = a.track.unwrap().position;
        let caution = 10. + f64::from(fox.energy) / 4.;
        let Some(p) = self
            .people
            .iter()
            .filter(|p| at.distance_squared(p.at) <= caution * caution)
            .min_by(|p, q| {
                at.distance_squared(p.at)
                    .total_cmp(&at.distance_squared(q.at))
            })
        else {
            return false;
        };
        a.retreat(s, p.at, tick);
        self.out
            .push(Signal::new("foxFlee", Target::Fox(fox.id), at).person(p.key));
        true
    }

    pub(super) fn pursue(
        &mut self,
        s: &EcologySave,
        a: &mut Schedule,
        search: &Search,
        diet: &Predation,
        alternative: i32,
    ) -> bool {
        let energy = u16::from(search.energy);
        if energy >= diet.hunt_below || !diet.poultry {
            return false;
        }
        let at = search.track.position;
        let need = pressure(
            u32::from(energy.saturating_sub(DAILY_COST)),
            u32::from(diet.hunt_below),
        );
        // Estimate yield from size, not the hidden reserves of this individual.
        let gain =
            (40 * diet.energy_percent / 100).min(diet.capacity.energy.saturating_sub(energy));
        let best = self
            .flock
            .iter()
            .filter_map(|bird| {
                let Target::Livestock(id) = bird.target else {
                    return None;
                };
                let p = bird.at;
                if !bird.poultry
                    || at.distance_squared(p) > SIGHT * SIGHT
                    || self.taken.contains(&id)
                {
                    return None;
                }
                let (cost, risk) = search.route(s, p)?;
                let guarded = self.people.iter().any(|person| {
                    at.distance_squared(person.at) <= SIGHT * SIGHT
                        && p.distance_squared(person.at) <= ALERT * ALERT
                });
                let value = Prospect {
                    gain: i32::from(gain) * 100,
                    confidence: chance(s, p),
                    cost,
                    risk: risk
                        + 650 * i32::from(guarded)
                        + search
                            .track
                            .miss
                            .map_or(0, |miss| miss.penalty(p, search.tick)),
                }
                .score(need);
                (value > alternative).then_some(((value, Reverse(id)), p))
            })
            .max_by_key(|&(key, _)| key);
        let Some(((_, Reverse(id)), p)) = best else {
            return false;
        };
        let track = a.track.as_mut().unwrap();
        let close = within_reach(at, p);
        let next = if close {
            Encounter::Strike(id)
        } else {
            Encounter::Chase(id)
        };
        if track.encounter != Some(next) {
            self.out.push(
                Signal::new(
                    if close { "pounce" } else { "chase" },
                    Target::Fox(a.id),
                    at,
                )
                .other(Target::Livestock(id)),
            );
        }
        track.encounter = Some(next);
        track.goal = (!close).then_some(p);
        a.ready = search.tick + if close { POUNCE } else { SEARCH };
        true
    }

    pub(super) fn strike(
        &mut self,
        s: &mut EcologySave,
        (fox, tick): (u64, u64),
        at: Point,
        id: u64,
        diet: &Predation,
        body: &mut Body,
    ) -> bool {
        let Some(p) = self.bird(id) else { return false };
        if !within_reach(at, p)
            || !safe_at(s, p)
            || !diet.poultry
            || (draw(s.seed ^ 0x37ab, tick, fox as usize) % 100) as i32 >= chance(s, p)
        {
            return false;
        }
        let Some(mut meal) = (self.take)(s, id) else {
            return false;
        };
        self.taken.push(id);
        meal.energy = meal.energy * diet.energy_percent / 100;
        let waste = body.digest(meal, diet.capacity, 0, diet.nutrient_divisor);
        deposit(s, at.cell(s.cols), waste);
        self.out
            .push(Signal::new("killBird", Target::Fox(fox), at).other(Target::Livestock(id)));
        true
    }
}
