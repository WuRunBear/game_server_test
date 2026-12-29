//! Shared appraisal for autonomous choices. The body, surroundings and the
//! last outcome are the memory. Sampling it never advances time or rolls dice.
use crate::ecology::draw;
use serde::Serialize;

/// Signals use a common 0..=100 scale. The observer determines what counts
/// as food, danger or company. No species or action names enter the appraisal.
#[derive(Default, Clone, Copy)]
pub(crate) struct Stimulus {
    pub hunger: u8,
    pub fatigue: u8,
    pub danger: u8,
    pub crowd: u8,
    pub reward: u8,
    pub frustration: u8,
}

#[derive(Debug, PartialEq, Eq, Serialize, Clone, Copy)]
pub(crate) struct Affect {
    pub joy: u8,
    pub fear: u8,
    pub anger: u8,
    pub sadness: u8,
    pub disgust: u8,
    pub surprise: u8,
    pub social: u8,
    pub shelter: u8,
    pub appetite: u8,
    pub curiosity: u8,
}

impl Affect {
    pub(crate) fn sense(seed: u32, id: u64, input: Stimulus) -> Self {
        // Stable differences in sociability, wariness and exploration. A
        // change of day, control source or observation rate cannot reroll them.
        let traits = draw(seed, id, 0);
        let bias = |shift: u32| ((traits >> shift) & 31) as i32 - 15;
        let [hunger, tired, danger, crowd, reward, frustration] = [
            input.hunger,
            input.fatigue,
            input.danger,
            input.crowd,
            input.reward,
            input.frustration,
        ]
        .map(|v| i32::from(v.min(100)));
        let tend = |v: i32| v.clamp(0, 100);
        let bond = 50 + bias(0) * 2;
        let loneliness = (bond - crowd).max(0);
        let fear = tend(danger + tired / 5 + frustration / 4 + bias(5) - crowd / 8);
        let anger = tend(frustration * 3 / 4 + hunger / 4 - reward / 3);
        let sadness = tend((hunger + tired + loneliness + frustration) / 4 - reward / 3);
        let disgust = tend(danger / 2 + (crowd - bond).max(0) / 2 + frustration / 4);
        let surprise = tend((danger + reward + frustration) / 2);
        let joy = tend(55 + reward / 2 + crowd.min(bond) / 4 - sadness - fear / 2 - anger / 3);
        Self {
            joy: joy as u8,
            fear: fear as u8,
            anger: anger as u8,
            sadness: sadness as u8,
            disgust: disgust as u8,
            surprise: surprise as u8,
            social: tend(bond + loneliness / 3 + fear / 3 - disgust / 2 - anger / 2) as u8,
            shelter: tend(15 + bias(5) + fear + tired / 2 + sadness / 4) as u8,
            appetite: tend(15 + hunger + anger / 4 - fear / 4 - reward / 5) as u8,
            curiosity: tend(35 + bias(10) + joy / 2 + surprise / 3 - fear - tired / 2) as u8,
        }
    }

    /// Rank an already feasible destination. Company can become crowding,
    /// open ground trades refuge for exploration, danger always costs.
    pub(crate) fn attraction(self, food: u8, cover: u8, company: u8, risk: u8) -> i32 {
        let [food, cover, company, risk] =
            [food, cover, company, risk].map(|v| i32::from(v.min(100)));
        let social = i32::from(self.social);
        (food * i32::from(self.appetite)
            + cover * (i32::from(self.shelter) - i32::from(self.curiosity))
            - (company - social).abs() * 60
            - risk * (50 + i32::from(self.fear) + i32::from(self.disgust) / 2))
            / 150
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_observer_changes_priorities_without_a_new_personality() {
        let sense = |input| Affect::sense(12, 37, input);
        let calm = sense(Stimulus::default());
        let alarm = sense(Stimulus {
            danger: 100,
            ..Default::default()
        });
        let hungry = sense(Stimulus {
            hunger: 100,
            frustration: 80,
            ..Default::default()
        });
        let fed = sense(Stimulus {
            reward: 75,
            ..Default::default()
        });
        assert!(alarm.fear > calm.fear && alarm.shelter > calm.shelter);
        assert!(alarm.attraction(20, 100, 50, 0) > alarm.attraction(100, 0, 50, 50));
        assert!(hungry.attraction(100, 0, 50, 0) > fed.attraction(100, 0, 50, 0));
        assert!(hungry.anger > fed.anger && hungry.sadness > fed.sadness);
        assert_eq!(calm, sense(Stimulus::default()));
    }
}
