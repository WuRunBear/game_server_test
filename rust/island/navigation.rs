//! Chests are separated squares. Edges may be walked along, but sweeping
//! the entire motion segment prevents crossing a corner between two ticks.
type Point = (f64, f64);
const EPS: f64 = 1e-9;
const SIDE: f64 = 800.0;

fn in_bounds(p: Point) -> bool {
    (0.0..=SIDE).contains(&p.0) && (0.0..=SIDE).contains(&p.1)
}

pub(super) fn distance(a: Point, b: Point) -> f64 {
    (a.0 - b.0).hypot(a.1 - b.1)
}

#[derive(Clone, Copy)]
struct Rect {
    left: f64,
    right: f64,
    top: f64,
    bottom: f64,
}

struct Hit {
    rect: Rect,
    enter: f64,
    leave: f64,
}

impl Rect {
    fn contains(self, (x, y): Point) -> bool {
        x > self.left + EPS && x < self.right - EPS && y > self.top + EPS && y < self.bottom - EPS
    }

    fn crossing(self, a: Point, b: Point) -> Option<Hit> {
        if a.0.max(b.0) <= self.left + EPS || a.0.min(b.0) >= self.right - EPS ||
            a.1.max(b.1) <= self.top + EPS || a.1.min(b.1) >= self.bottom - EPS ||
            // A newly placed chest must allow anyone enclosed in it to leave.
            self.contains(a)
        {
            return None;
        }
        let mut enter = 0.0_f64;
        let mut leave = 1.0_f64;
        for (start, end, lo, hi) in [
            (a.0, b.0, self.left, self.right),
            (a.1, b.1, self.top, self.bottom),
        ] {
            let d = end - start;
            if d != 0.0 {
                let (first, last) = if d > 0.0 { (lo, hi) } else { (hi, lo) };
                enter = enter.max((first - start) / d);
                leave = leave.min((last - start) / d);
            }
        }
        (leave - enter > EPS / SIDE).then_some(Hit {
            rect: self,
            enter,
            leave,
        })
    }

    fn contact(self, a: Point, b: Point, t: f64) -> Point {
        let snap = |v, lo, hi| {
            if v <= lo + EPS {
                lo
            } else if v >= hi - EPS {
                hi
            } else {
                v
            }
        };
        (
            snap(a.0 + t * (b.0 - a.0), self.left, self.right),
            snap(a.1 + t * (b.1 - a.1), self.top, self.bottom),
        )
    }

    fn approach(self, a: Point, b: Point) -> Option<Point> {
        if !self.contains(a) {
            let enter = self.crossing(a, b).map_or(0.0, |h| h.enter);
            return Some(self.contact(a, b, enter));
        }
        [
            (self.left, a.1),
            (self.right, a.1),
            (a.0, self.top),
            (a.0, self.bottom),
        ]
        .into_iter()
        .filter(|&p| in_bounds(p))
        .min_by(|&p, &q| distance(a, p).total_cmp(&distance(a, q)))
    }

    fn detour(self, a: Point, b: Point) -> Option<Vec<Point>> {
        let corners = [
            (self.left, self.top),
            (self.right, self.top),
            (self.right, self.bottom),
            (self.left, self.bottom),
        ];
        let side = |p: Point| {
            if p.1 == self.top {
                0
            } else if p.0 == self.right {
                1
            } else if p.1 == self.bottom {
                2
            } else {
                3
            }
        };
        let clockwise = |from, to| {
            let mut arc = vec![from];
            let mut i = side(from);
            while i != side(to) {
                i = (i + 1) % 4;
                arc.push(corners[i]);
            }
            arc.push(to);
            arc
        };
        let mut reverse = clockwise(b, a);
        reverse.reverse();
        let length = |path: &[Point]| path.windows(2).map(|v| distance(v[0], v[1])).sum::<f64>();
        [clockwise(a, b), reverse]
            .into_iter()
            .filter(|path| path.iter().copied().all(in_bounds))
            .min_by(|p, q| length(p).total_cmp(&length(q)))
    }
}

pub(crate) struct Navigation {
    boxes: Vec<Rect>,
    version: u64,
}

impl Navigation {
    pub(super) fn new(centers: impl IntoIterator<Item = Point>, half: f64, version: u64) -> Self {
        let boxes = centers
            .into_iter()
            .map(|(x, y)| Rect {
                left: x - half,
                right: x + half,
                top: y - half,
                bottom: y + half,
            })
            .collect();
        Self { boxes, version }
    }

    pub(crate) fn version(&self) -> u64 {
        self.version
    }

    pub(crate) fn clip(&self, from: Point, to: Point) -> Point {
        let end = if in_bounds(to) {
            to
        } else {
            let mut t = 1.0_f64;
            for (a, b) in [(from.0, to.0), (from.1, to.1)] {
                if a != b {
                    t = t.min(((if b > a { SIDE } else { 0.0 }) - a) / (b - a));
                }
            }
            Rect {
                left: 0.0,
                top: 0.0,
                right: SIDE,
                bottom: SIDE,
            }
            .contact(from, to, t)
        };
        self.boxes
            .iter()
            .filter_map(|r| r.crossing(from, end))
            .min_by(|a, b| a.enter.total_cmp(&b.enter))
            .map_or(end, |h| h.rect.contact(from, end, h.enter))
    }

    pub(crate) fn route(&self, from: Point, goal: Point) -> Vec<Point> {
        if !in_bounds(from) || !in_bounds(goal) {
            return vec![];
        }
        let end = match self.boxes.iter().find(|r| r.contains(goal)) {
            Some(r) => match r.approach(from, goal) {
                Some(p) if in_bounds(p) => p,
                _ => return vec![],
            },
            None => goal,
        };
        let mut hits: Vec<_> = self
            .boxes
            .iter()
            .filter_map(|r| r.crossing(from, end))
            .collect();
        if hits.is_empty() {
            return vec![end];
        }
        hits.sort_by(|a, b| a.enter.total_cmp(&b.enter));
        let clear = |a, b| self.boxes.iter().all(|r| r.crossing(a, b).is_none());
        let mut path = vec![from];
        let mut append = |p| {
            let last = *path.last().unwrap();
            if distance(last, p) < EPS {
                return true;
            }
            if !clear(last, p) {
                return false;
            }
            while path.len() >= 2 && clear(path[path.len() - 2], p) {
                path.pop();
            }
            path.push(p);
            true
        };
        for hit in hits {
            let enter = hit.rect.contact(from, end, hit.enter);
            let leave = hit.rect.contact(from, end, hit.leave);
            let Some(arc) = hit.rect.detour(enter, leave) else {
                return vec![];
            };
            if !arc.into_iter().all(&mut append) {
                return vec![];
            }
        }
        if !append(end) {
            return vec![];
        }
        path.remove(0);
        path
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn walk(nav: &Navigation, start: Point, end: Point) -> Vec<Point> {
        let path = nav.route(start, end);
        assert!(!path.is_empty());
        let mut at = start;
        for &p in &path {
            assert_eq!(nav.clip(at, p), p);
            let count = (distance(at, p) / 2.25).ceil() as usize;
            for n in (1..=count).rev() {
                let next = (
                    at.0 + (p.0 - at.0) / n as f64,
                    at.1 + (p.1 - at.1) / n as f64,
                );
                at = nav.clip(at, next);
                assert!(distance(at, next) < 1e-8);
            }
            assert!(distance(at, p) < 1e-8);
        }
        path
    }
    #[test]
    fn swept_motion_touches_edges_without_crossing() {
        let nav = Navigation::new([(150., 100.), (100., 100.)], 8., 0);
        assert_eq!(nav.clip((20., 100.), (500., 100.)), (92., 100.));
        assert_eq!(nav.clip((500., 100.), (20., 100.)), (158., 100.));
        assert_eq!(nav.clip((92., 92.), (108., 108.)), (92., 92.));
        assert_eq!(nav.clip((92., 92.), (108., 92.)), (108., 92.));
        assert_eq!(nav.clip((80., 104.), (104., 80.)), (104., 80.));
        assert_eq!(nav.clip((100., 100.), (180., 100.)), (142., 100.));
        assert_eq!(nav.clip((799., 400.), (802., 403.)), (800., 401.));
        assert_eq!(
            walk(&nav, (30., 100.), (150., 100.)).last(),
            Some(&(142., 100.))
        );
        assert_eq!(walk(&nav, (95., 100.), (100., 100.)), [(92., 100.)]);
    }

    #[test]
    fn detour_walks_whole_corners_independently_of_construction_order() {
        let centers = (0..24).map(|i| (80. + i as f64 * 26., 110.125));
        let start = (10., 110.125);
        let goal = (790., 110.125);
        let nav = Navigation::new(centers.clone(), 8., 0);
        let path = walk(&nav, start, goal);
        assert_eq!(path.len(), 3);
        assert_eq!(
            Navigation::new(centers.rev(), 8., 0).route(start, goal),
            path
        );
        let edge = Navigation::new([(400., 4.)], 8., 0);
        assert_eq!(walk(&edge, (10., 0.), (790., 0.)).last(), Some(&(790., 0.)));
    }
}
