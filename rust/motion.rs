//! Distances are in world units. A controller supplies a destination or a
//! direction, never the next position. All movers share the same speed limit.
use serde::{Deserialize, Serialize};

pub(crate) const HUMAN_STEP: f64 = 5.;

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Point {
    pub x: f64,
    pub y: f64,
}

impl Point {
    pub fn distance_squared(self, other: Self) -> f64 {
        (self.x - other.x).powi(2) + (self.y - other.y).powi(2)
    }

    pub fn toward(self, goal: Self, budget: f64) -> Self {
        let (dx, dy) = (goal.x - self.x, goal.y - self.y);
        let distance = dx.hypot(dy);
        if distance <= budget {
            goal
        } else {
            self.offset(dx, dy, budget / distance)
        }
    }

    pub fn steer(self, dx: f64, dy: f64, budget: f64) -> Self {
        self.offset(dx, dy, budget / dx.hypot(dy).max(1.))
    }

    fn offset(self, dx: f64, dy: f64, scale: f64) -> Self {
        Self {
            x: self.x + dx * scale,
            y: self.y + dy * scale,
        }
    }

    pub fn cell(self, cols: usize) -> usize {
        crate::world::column(self.y, cols) * cols + crate::world::column(self.x, cols)
    }
}
