//! Plant tissue keeps its mass when it is gathered. A serving on the ground
//! is public, regardless of who collected it or who might consume it next.

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PlantSource {
    Standing,
    Gathered,
}

#[derive(Clone, Copy)]
pub(crate) struct PlantFood {
    pub source: PlantSource,
    pub units: u8,
}

pub(crate) const SERVING: PlantFood = PlantFood {
    source: PlantSource::Gathered,
    units: 4,
};

#[derive(Clone, Copy)]
pub(crate) struct PlantDiet(pub &'static [PlantSource]);

impl PlantDiet {
    pub fn accepts(self, food: PlantFood) -> bool {
        self.0.contains(&food.source)
    }
}

/// Old saves use a bare cell for a fresh serving. Partially eaten greens
/// keep only their remaining tissue. No consumer reserves the rest.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum Portion {
    Whole(usize),
    Part { cell: usize, units: u8 },
}
impl Portion {
    fn cell(self) -> usize {
        match self {
            Self::Whole(i) | Self::Part { cell: i, .. } => i,
        }
    }
    fn food(self) -> PlantFood {
        let units = match self {
            Self::Whole(_) => SERVING.units,
            Self::Part { units, .. } => units,
        };
        PlantFood { units, ..SERVING }
    }
}

#[derive(Default, Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(transparent)]
pub(crate) struct GroundFood(Vec<Portion>);
impl GroundFood {
    pub fn validate(&mut self, accessible: impl Fn(usize) -> bool) -> Result<(), String> {
        self.0.sort_unstable_by_key(|p| p.cell());
        if self.0.windows(2).any(|p| p[0].cell() == p[1].cell())
            || self.0.iter().any(|p| {
                !accessible(p.cell())
                    || matches!(p,Portion::Part{units,..} if !(1..SERVING.units).contains(units))
            })
        {
            return Err("Invalid greens site".into());
        }
        Ok(())
    }
    pub fn slot(&self, cell: usize) -> Result<usize, usize> {
        self.0.binary_search_by_key(&cell, |p| p.cell())
    }
    pub fn units(&self, cell: usize) -> u8 {
        self.slot(cell).map_or(0, |at| self.0[at].food().units)
    }
    pub fn edible_at(&self, cell: usize, diet: PlantDiet) -> Option<usize> {
        self.slot(cell)
            .ok()
            .filter(|&at| diet.accepts(self.0[at].food()))
    }
    pub fn place(&mut self, slot: usize, cell: usize) {
        debug_assert_eq!(self.slot(cell), Err(slot));
        self.0.insert(slot, Portion::Whole(cell));
    }
    pub fn take(&mut self, slot: usize) -> PlantFood {
        self.0.remove(slot).food()
    }
    pub fn bite(&mut self, cell: usize) -> bool {
        let Ok(at) = self.slot(cell) else {
            return false;
        };
        let units = self.0[at].food().units - 1;
        if units == 0 {
            self.0.remove(at);
        } else {
            self.0[at] = Portion::Part { cell, units };
        }
        true
    }
    pub fn into_portions(self) -> impl Iterator<Item = (usize, PlantFood)> {
        self.0.into_iter().map(|p| (p.cell(), p.food()))
    }
}
