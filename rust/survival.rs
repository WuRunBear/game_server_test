//! Compare trips using only what this individual can see and remembers.
//! A high score is never permission to enter a hazard or to claim the food.
#[derive(Clone, Copy)]
pub(crate) struct Prospect {
    pub gain: i32,
    pub cost: i32,
    pub risk: i32,
    pub confidence: i32,
}

impl Prospect {
    /// Pay travel costs even on failure. A pressing need makes taking a
    /// risk more attractive, but a dangerous option always has a cost.
    pub fn score(self, urgency: u8) -> i32 {
        let reward = i64::from(self.gain) * i64::from(self.confidence.clamp(0, 100)) / 100;
        let risk = i64::from(self.risk) * (150 - i64::from(urgency.min(100))) / 100;
        (reward - i64::from(self.cost) - risk).clamp(i32::MIN as i64, i32::MAX as i64) as i32
    }
}

/// Fraction of a predicted need that the available supply cannot meet.
pub(crate) fn pressure(stock: u32, demand: u32) -> u8 {
    if demand == 0 {
        return 0;
    }
    (u64::from(demand.saturating_sub(stock)) * 100 / u64::from(demand)) as u8
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn uncertainty_reduces_gain_but_does_not_pay_for_the_walk() {
        assert_eq!(pressure(4, 0), 0);
        assert_eq!(pressure(5, 4), 0);
        assert_eq!(pressure(4, 10), 60);
        let trip = Prospect {
            gain: 100,
            cost: 10,
            risk: 40,
            confidence: 50,
        };
        assert!(trip.score(0) < 0);
        assert!(trip.score(100) > 0);
        assert_eq!(
            Prospect {
                confidence: 0,
                risk: 0,
                ..trip
            }
            .score(100),
            -10
        );
    }
}
