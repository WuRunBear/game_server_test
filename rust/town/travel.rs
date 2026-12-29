//! A patch supplies resources and hazards. Crossing its boundary is a
//! consequence of moving, not an instruction to teleport to its centre.
use super::{COLS, EcologySave, safe};
use crate::motion::Point;
use serde::{Deserialize, Serialize};

pub(super) fn center(cell: usize) -> Point {
    Point {
        x: (cell % COLS * 100 + 50) as f64,
        y: (cell / COLS * 100 + 50) as f64,
    }
}

// Different hands can approach the same resource from different positions.
// Vary the landing point by patch, but keep it stable across reconnections.
pub(super) fn place(cell: usize, slot: usize) -> Point {
    let center = center(cell);
    let slot = (slot * 7 + cell * 9) % 25;
    Point {
        x: center.x + 17. * ((slot % 5) as f64 - 2.),
        y: center.y + 16. * ((slot / 5 % 5) as f64 - 2.) + (cell % 7) as f64 - 3.,
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Motion {
    pub position: Point,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub goal: Option<Point>,
}

impl Motion {
    pub fn at(position: Point) -> Self {
        Self {
            position,
            goal: None,
        }
    }

    pub fn restore(&mut self, version: u8, cell: usize) -> bool {
        if cell >= COLS * COLS {
            return false;
        }
        if version == 1 {
            if *self != Self::default() {
                return false;
            }
            *self = Self::at(center(cell));
        }
        let inside = |p: Point| {
            let bounds = 0.0..(COLS * 100) as f64;
            bounds.contains(&p.x) && bounds.contains(&p.y)
        };
        inside(self.position)
            && *self != Self::default()
            && self.position.cell(COLS) == cell
            && self.goal.is_none_or(|p| inside(p) && p != self.position)
    }

    // Recheck the next stretch on every tick. Escape from a hazardous
    // starting patch is allowed, cutting diagonally through a hazard is not.
    pub fn advance(&mut self, s: &EcologySave, cell: &mut usize, speed: f64) -> bool {
        let Some(goal) = self.goal else { return true };
        let next = self.position.toward(goal, speed);
        let dest = next.cell(COLS);
        let diagonal = dest / COLS != *cell / COLS && dest % COLS != *cell % COLS;
        if !safe(s, goal.cell(COLS))
            || (dest != *cell && !safe(s, dest))
            || diagonal
                && (!safe(s, *cell / COLS * COLS + dest % COLS)
                    || !safe(s, dest / COLS * COLS + *cell % COLS))
        {
            self.goal = None;
            return false;
        }
        self.position = next;
        *cell = dest;
        if next == goal {
            self.goal = None;
        }
        true
    }
}
