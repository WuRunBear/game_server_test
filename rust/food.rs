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

/// One intact serving per occupied cell. Preserve the sorted v4 cell list.
/// Only the synchronous day boundary can split a serving into smaller bites.
#[derive(Default, Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(transparent)]
pub(crate) struct GroundFood(Vec<usize>);

impl GroundFood {
    pub fn validate(&mut self, accessible: impl Fn(usize) -> bool) -> Result<(), String> {
        self.0.sort_unstable();
        if self.0.windows(2).any(|p| p[0] == p[1]) || self.0.iter().any(|&i| !accessible(i)) {
            return Err("Invalid greens site".into());
        }
        Ok(())
    }

    pub fn slot(&self, cell: usize) -> Result<usize, usize> {
        self.0.binary_search(&cell)
    }

    pub fn edible_at(&self, cell: usize, diet: PlantDiet) -> Option<usize> {
        self.slot(cell).ok().filter(|_| diet.accepts(SERVING))
    }

    pub fn place(&mut self, slot: usize, cell: usize) {
        debug_assert_eq!(self.slot(cell), Err(slot));
        self.0.insert(slot, cell);
    }

    pub fn take(&mut self, slot: usize) -> PlantFood {
        self.0.remove(slot);
        SERVING
    }

    pub fn into_portions(self) -> impl Iterator<Item = (usize, PlantFood)> {
        self.0.into_iter().map(|cell| (cell, SERVING))
    }
}
