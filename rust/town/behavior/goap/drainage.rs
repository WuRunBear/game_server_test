//! A wet place worth protecting creates demand for higher, firmer ground.
//! Cutting a path for runoff supplies material. Search still has to find a
//! safe, affordable way to walk to both places and do the work.
use super::*;
use crate::environment::{Earth, SPACING};
use search::Opportunity;
use wishes::{alternatives, bid};

const STEP: f64 = SPACING as f64;

pub(super) fn same_patch(a: Point, b: Point) -> bool {
    let index = |x: f64| x as usize / SPACING;
    index(a.x) == index(b.x) && index(a.y) == index(b.y)
}

// Four central patches around the occupied ground. Each has two routes
// to the edge, one by each axis. Test actual slopes before opening either.
fn banks(center: Point) -> impl Iterator<Item = Point> {
    let offsets = [-STEP * 0.5, STEP * 0.5];
    offsets.into_iter().flat_map(move |dx| {
        offsets.into_iter().map(move |dy| Point {
            x: center.x + dx,
            y: center.y + dy,
        })
    })
}

impl Decision<'_> {
    fn developed(&self, i: usize) -> bool {
        self.stores.works.site(i).is_some()
            || self.stores.yard(i).is_some()
            || self.stores.gardens.sites.contains(&i)
    }

    fn pressure(&self, i: usize) -> Option<i32> {
        let s = self.s;
        let water = s.cells[i][4];
        let at = self.r.motion.position;
        let center = travel::at(i, s.cols);
        if !land(s, i)
            || at.distance_squared(center) > (SIGHT - 70.).powi(2)
            || (water < 3
                && (s.cells[i][1] < 55 || crate::terrain::weather::rain(s, i, self.tick) < 15))
            || sample(s, center).depth >= safety::ALERT
            || s.burn_age[i] == 1
        {
            return None;
        }
        let home = self.r.house() == Some(i);
        let camp = !home && !self.developed(i);
        if camp && at.cell(s.cols) != i {
            return None;
        }
        // Only count people actually seen here and journeys already in progress.
        let mut others = 0;
        for (n, r) in self.family.iter().enumerate() {
            let p = r.motion.position;
            if n == self.index || !r.body.alive() || !in_sight(at, p) {
                continue;
            }
            let here = p.cell(s.cols) == i;
            if here
                && (r.body.earth.is_some() || r.body.working.is_some_and(|w| w.action.earthwork()))
                || [Dig, Fill, Tamp].into_iter().any(|a| {
                    r.walking_to(a)
                        .is_some_and(|q| q.cell(s.cols) == i && in_sight(at, q))
                })
            {
                return None;
            }
            others += usize::from(here);
        }
        let value = if home {
            98
        } else if camp {
            85
        } else {
            92
        };
        (!camp || others >= 2).then_some(value + 3 * i32::from(water))
    }

    fn safe_column(&self, p: Point) -> Option<Earth> {
        let bounds = 0.0..(self.s.cols * 100) as f64;
        if !bounds.contains(&p.x) || !bounds.contains(&p.y) || !in_sight(self.r.motion.position, p)
        {
            return None;
        }
        let g = sample(self.s, p);
        if g.burning || g.depth >= safety::ALERT {
            return None;
        }
        self.s.earth_at(p)
    }

    fn cut_rank(&self, cut: Point, bank: Point) -> Option<i32> {
        let s = self.s;
        let edge = self.safe_column(cut)?;
        let low = self.safe_column(bank)?;
        if edge.delta != 0 || low.delta != 0 || s.check_dig(cut).is_err() {
            return None;
        }
        s.check_fill(bank, s.dug_load(cut)?).ok()?;
        let beyond = cut.steer(cut.x - bank.x, cut.y - bank.y, STEP);
        let outlet = self.safe_column(beyond)?;
        // Avoid routing a whole pulse into occupied or already wet land.
        let head = low.height + i16::from(low.water);
        let fall = head - outlet.height - i16::from(outlet.water);
        if fall < 2
            || edge.height - 4 > head - 2
            || self.developed(beyond.cell(s.cols))
            || outlet.water.saturating_add(low.water) >= safety::ALERT
        {
            return None;
        }
        let gap = self.r.motion.position.distance_squared(cut).sqrt();
        Some(
            i32::from(fall.min(12))
                - i32::from(low.height)
                - i32::from(sample(s, cut).depth) * 2
                - gap as i32 / 10,
        )
    }

    fn unload_options(&self, ops: &mut Vec<Opportunity>, load: crate::environment::SoilLoad) {
        // After a flood, rejection or change of controller, keep the actual
        // parcel. Use a nearby untouched bank without undoing someone's cut.
        let from = self.r.motion.position;
        let sites = visible(from, self.s.cols).flat_map(|i| banks(travel::at(i, self.s.cols)));
        alternatives(
            ops,
            sites.filter_map(|p| {
                let e = self.safe_column(p)?;
                if e.delta != 0 || self.s.check_fill(p, load).is_err() {
                    return None;
                }
                let gap = from.distance_squared(p).sqrt() as i32;
                let score = 20 * i32::from(self.developed(p.cell(self.s.cols)))
                    - gap
                    - i32::from(e.water) * 3;
                Some((score, bid(Fill, Some(p), 100)))
            }),
        );
    }

    pub(super) fn drainage_options(&self, ops: &mut Vec<Opportunity>) {
        let b = &self.r.body;
        if b.vital.age < 12 || b.carrying > 0 {
            return;
        }
        if let Some(load) = b.earth {
            self.unload_options(ops, load);
            return;
        }
        if b.hunger >= 4 {
            return;
        }
        let from = self.r.motion.position;
        let s = self.s;
        // Loose deposited soil can still be firmed after water recedes.
        if !self.stores.gardens.sites.contains(&from.cell(s.cols)) {
            for p in banks(travel::at(from.cell(s.cols), s.cols)) {
                if self
                    .safe_column(p)
                    .is_some_and(|e| e.delta > 0 && e.compact == 0)
                    && s.check_tamp(p).is_ok()
                    && !self.tamping(p)
                {
                    ops.push(bid(Tamp, Some(p), 90));
                }
            }
        }
        let sites = visible(from, s.cols).filter_map(|i| {
            let value = self.pressure(i)?;
            let center = travel::at(i, s.cols);
            let cuts = banks(center).flat_map(|p| {
                [
                    p.steer(p.x - center.x, 0., STEP),
                    p.steer(0., p.y - center.y, STEP),
                ]
                .into_iter()
                .filter_map(move |cut| self.cut_rank(cut, p).map(|rank| (rank, cut, p)))
            });
            let (_, cut, bank) = cuts.max_by_key(|&(rank, _, _)| rank)?;
            Some((value, cut, bank))
        });
        if let Some((value, cut, bank)) =
            sites.max_by_key(|&(value, p, _)| value - from.distance_squared(p).sqrt() as i32 / 8)
        {
            ops.push(bid(Dig, Some(cut), 0));
            ops.push(bid(Fill, Some(bank), value));
        }
    }

    fn tamping(&self, p: Point) -> bool {
        self.family.iter().enumerate().any(|(i, r)| {
            let at = r.motion.position;
            i != self.index
                && r.body.alive()
                && in_sight(self.r.motion.position, at)
                && (same_patch(at, p) && r.body.working.is_some_and(|w| w.action == Tamp)
                    || r.walking_to(Tamp).is_some_and(|q| same_patch(q, p)))
        })
    }

    // The plan reserves neither the outlet nor the receiving surface.
    pub(super) fn useful_earthwork(&self, plan: &Plan) -> bool {
        let at = self.r.motion.position;
        let Some(e) = self.safe_column(at) else {
            return false;
        };
        match plan.steps[0].action() {
            Dig => {
                let [.., Step::Go(bank), Step::Do(Fill)] = plan.steps.as_slice() else {
                    return false;
                };
                self.r.body.hunger < 4
                    && self.pressure(at.cell(self.s.cols)).is_some()
                    && self.cut_rank(at, *bank).is_some()
            }
            Fill => e.delta == 0,
            Tamp => e.delta > 0 && e.compact == 0 && !self.tamping(at),
            _ => false,
        }
    }
}
