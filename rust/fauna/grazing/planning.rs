//! One visible meal ahead. Identical rules apply to wild and domestic
//! grazers. A full stomach permits travelling, never claiming a bite early.
use super::{
    BITE, BITE_TICKS, EcologySave, Individual, PlantDiet, PlantFood, PlantSource, Point, REACH,
    Rooted, rain, safe_at,
};
use crate::{
    environment::{sample, speed},
    survival::Prospect,
};

// At most one ordinary rest interval, far shorter than a metabolic day.
pub(crate) const HORIZON: u64 = 96;

pub(crate) struct Search<'a> {
    pub at: Point,
    // During preparation use only base sight: an appetite change on
    // the way cannot reveal the state of a now-invisible destination.
    pub sight: f64,
    pub speed: f64,
    pub life: &'a Individual,
    pub urgency: u8,
    pub digest_in: u64,
    pub swims: bool,
    // The closest visible mouth currently eating. No other animal's
    // target, intentions or food stores are available to a decision.
    pub diner: Option<Point>,
}

#[derive(Clone, Copy)]
pub(crate) struct Opportunity {
    pub point: Point,
    pub shoot: Option<u64>,
    units: u8,
}

impl Search<'_> {
    // Value a meal in the same units as travel and waiting time. Extra
    // tissue offers a margin against another bite, not a larger reward.
    fn score(&self, s: &EcologySave, food: Opportunity, preferred: bool) -> i32 {
        let target = food.point;
        let distance = self.at.distance_squared(target).sqrt();
        let middle = self.at.toward(target, distance / 2.);
        let depth = sample(s, target).depth.max(sample(s, middle).depth);
        let walk = ((distance - REACH).max(0.) / (self.speed * speed(depth))).ceil() as i32;
        let effort = (f64::from(walk) * self.life.genome.speed().powi(3) / 3.).round() as i32;
        let loss = if self
            .diner
            .is_some_and(|p| p.distance_squared(target) <= (REACH * 2.).powi(2))
        {
            1
        } else {
            0
        };
        let buffer = i32::from(food.units.saturating_sub(loss).min(3));
        let confidence = self.life.confidence(s.day, target);
        let danger = i32::from(self.life.alarm(s.day, target));
        let immersion = if self.swims { 0 } else { i32::from(depth) * 2 };
        let prospects = Prospect {
            gain: 90 + if preferred { 8 } else { 0 },
            // Steps taken while waiting to digest still cost energy,
            // but do not delay the next possible meal.
            cost: (walk - self.digest_in as i32).max(0) + walk / 3 + BITE_TICKS as i32 + effort,
            risk: danger + immersion,
            confidence: if buffer == 0 {
                confidence / 4
            } else {
                confidence + 3 * (buffer - 1)
            },
        };
        prospects.score(self.urgency)
    }

    pub fn best(
        &self,
        s: &EcologySave,
        diet: PlantDiet,
        trough: Option<(Point, u16)>,
        preferred: impl Fn(Point) -> bool,
        acceptable: impl Fn(Point) -> bool,
    ) -> Option<Opportunity> {
        let grass = s
            .reachable_grass(self.at, self.sight)
            .filter(|(_, _, _, n)| *n > 0 && diet.accepts(BITE))
            .map(|(_, cell, id, units)| Opportunity {
                point: Rooted::position(s, cell, id),
                shoot: Some(id),
                units,
            });
        let fodder = trough
            .filter(|(p, n)| {
                self.at.distance_squared(*p) <= self.sight.powi(2)
                    && *n > 0
                    && diet.accepts(PlantFood {
                        source: PlantSource::Gathered,
                        units: 1,
                    })
                    && safe_at(s, *p)
            })
            .map(|(point, n)| Opportunity {
                point,
                shoot: None,
                units: n.min(255) as u8,
            });
        let mut best = None;
        for food in grass.chain(fodder) {
            let quality = self.score(s, food, preferred(food.point));
            // A ready eater still needs the safest available meal. An
            // anticipator can wait and look again when digestion finishes.
            if self.digest_in > 0 && quality <= 0 {
                continue;
            }
            let rank = (quality, std::cmp::Reverse(food.shoot));
            if best.is_none_or(|(old, _)| rank > old)
                && acceptable(food.point)
                && rain::clear_path(s, self.at, food.point, &acceptable)
            {
                best = Some((rank, food));
            }
        }
        best.map(|(_, food)| food)
    }
}
