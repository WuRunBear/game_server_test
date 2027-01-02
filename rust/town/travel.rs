//! A patch supplies resources and hazards. Crossing its boundary is a
//! consequence of moving, not an instruction to teleport to its centre.
use super::{COLS, EcologySave};
use crate::environment::{sample, speed};
use crate::motion::Point;
use serde::{Deserialize, Serialize};

// Planning a crossing and moving must agree on the next footfall.
pub(super) fn footfall(s: &EcologySave, at: Point, goal: Point, pace: f64, depth: u8) -> Point {
    let step = pace * speed(depth);
    let grade = s.grade(at, at.toward(goal, step));
    at.toward(goal, step * crate::environment::pace(grade, false))
}

pub(super) fn center(cell: usize) -> Point {
    at(cell, COLS)
}
pub(super) fn at(cell: usize, cols: usize) -> Point {
    Point {
        x: (cell % cols * 100 + 50) as f64,
        y: (cell / cols * 100 + 50) as f64,
    }
}

// Historical starting layouts. This is not a travel destination.
pub(super) fn place(cell: usize, slot: usize) -> Point {
    offset(cell, slot, COLS)
}
pub(super) fn offset(cell: usize, slot: usize, cols: usize) -> Point {
    let center = at(cell, cols);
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

    pub fn restore(&mut self, version: u8, cell: usize, cols: usize) -> bool {
        if cell >= cols * cols {
            return false;
        }
        if version == 1 {
            if *self != Self::default() {
                return false;
            }
            *self = Self::at(center(cell));
        }
        let inside = |p: Point| {
            let bounds = 0.0..(cols * 100) as f64;
            bounds.contains(&p.x) && bounds.contains(&p.y)
        };
        inside(self.position)
            && *self != Self::default()
            && self.position.cell(cols) == cell
            && self.goal.is_none_or(|p| inside(p) && p != self.position)
    }

    // Water changes travel time. A fire can turn a mover away, but a
    // burning start must not trap it in place.
    pub fn advance(&mut self, s: &EcologySave, cell: &mut usize, pace: f64) -> bool {
        let Some(goal) = self.goal else { return true };
        let here = sample(s, self.position);
        let next = footfall(s, self.position, goal, pace, here.depth);
        if sample(s, goal).burning || (!here.burning && sample(s, next).burning) {
            self.goal = None;
            return false;
        }
        self.position = next;
        *cell = next.cell(s.cols);
        if next == goal {
            self.goal = None;
        }
        true
    }
}
