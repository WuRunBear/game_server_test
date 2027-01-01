//! An address tells you where to look. Only a new observation can tell you
//! whether work remains, the plot is dry, or a house is still available.
use super::*;
use building::Kind;
use search::Opportunity;

const KEEP: u64 = 3 * CYCLE;
const CAPACITY: usize = 8;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Use {
    Open,
    Project(Kind),
    Hut,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Report {
    speaker: usize,
    heard: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Place {
    site: usize,
    use_at_visit: Use,
    seen: u64,
    report: Option<Report>,
    contributed: bool,
    left: bool,
}

#[derive(Clone, Default, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Places {
    recent: Vec<Place>,
    pub(super) heard: u64,
    pub(super) resumed: u64,
    pub(super) joined: u64,
}

impl Places {
    pub(super) fn empty(&self) -> bool {
        self == &Self::default()
    }

    pub(super) fn valid(
        &self,
        stores: &Stores,
        me: usize,
        count: usize,
        tick: u64,
        version: u8,
    ) -> bool {
        if version < 27 {
            return self.empty();
        }
        let cols = stores.cols();
        self.recent.len() <= CAPACITY
            && self.heard <= tick
            && self.joined <= self.heard
            && self.resumed.saturating_add(self.joined) <= tick / Construct.duration().unwrap()
            && self.recent.iter().enumerate().all(|(i, m)| {
                m.site < cols * cols
                    && (1..=tick).contains(&m.seen)
                    && self.recent[..i].iter().all(|e| e.site != m.site)
                    && (!m.left || m.contributed)
                    && (!m.contributed
                        || m.report.is_none()
                            && matches!(m.use_at_visit, Use::Project(_))
                            && stores.works.site(m.site).is_some_and(|p| p.helped(me)))
                    && m.report.is_none_or(|r| {
                        self.heard > 0
                            && r.speaker < count
                            && r.speaker != me
                            && (1..=tick).contains(&r.heard)
                            && m.seen.abs_diff(r.heard) < KEEP
                    })
                    && match m.use_at_visit {
                        Use::Open => true,
                        Use::Project(kind) => {
                            stores.works.site(m.site).is_some_and(|p| p.kind == kind)
                        }
                        Use::Hut => stores.works.is_hut(m.site),
                    }
            })
    }

    pub(super) fn view(&self) -> Value {
        let recent: Vec<_> = self
            .recent
            .iter()
            .map(|m| {
                let (kind, project) = match m.use_at_visit {
                    Use::Open => ("open", None),
                    Use::Hut => ("hut", None),
                    Use::Project(k) => ("project", Some(k)),
                };
                json!({"site":format!("h{}",m.site),"kind":kind,"project":project,
                "seen":m.seen,"source":m.report.map(|r|format!("resident-{}",r.speaker+1)),
                "heard":m.report.map(|r|r.heard),"contributed":m.contributed,"left":m.left})
            })
            .collect();
        json!({"recent":recent,"heard":self.heard,"resumed":self.resumed,"joined":self.joined})
    }

    fn put(&mut self, place: Place) {
        self.recent.retain(|m| m.site != place.site);
        if self.recent.len() == CAPACITY {
            let rank = |p: &Place| {
                (
                    p.contributed,
                    matches!(p.use_at_visit, Use::Project(_)),
                    p.use_at_visit != Use::Open,
                    p.seen,
                )
            };
            let (i, old) = self
                .recent
                .iter()
                .enumerate()
                .min_by_key(|(_, p)| rank(p))
                .unwrap();
            if rank(&place) < rank(old) {
                return;
            }
            self.recent.remove(i);
        }
        self.recent.insert(0, place);
    }

    fn observe(&mut self, site: usize, usage: Use, tick: u64) {
        let previous = self
            .recent
            .iter()
            .find(|m| m.site == site && m.use_at_visit == usage);
        self.put(Place {
            site,
            use_at_visit: usage,
            seen: tick,
            report: previous.and_then(|m| m.report),
            contributed: previous.is_some_and(|m| m.contributed),
            left: previous.is_some_and(|m| m.left),
        });
    }
}

impl Resident {
    pub(in crate::town::behavior) fn notice_places(
        &mut self,
        s: &EcologySave,
        stores: &Stores,
        tick: u64,
    ) {
        let Some(o) = self.outlook.as_mut() else {
            return;
        };
        let book = &mut o.places;
        let from = self.motion.position;
        let awake = self.activity != Sleep;
        book.recent.retain_mut(|m| {
            if tick - m.seen >= KEEP {
                return false;
            }
            if m.report.is_some_and(|r| tick - r.heard >= KEEP) {
                m.report = None;
            }
            let p = travel::at(m.site, s.cols);
            if !in_sight(from, p) {
                m.left |= m.contributed;
                return true;
            }
            if !awake {
                return true;
            }
            if !usable(s, p) {
                return false;
            }
            match (m.use_at_visit, stores.works.site(m.site)) {
                (Use::Open, None) => true,
                (Use::Project(k), Some(job)) => !job.ready() && k == job.kind,
                (Use::Hut, Some(job)) => job.ready() && job.kind == Kind::Hut,
                _ => false,
            }
        });
        if !awake {
            return;
        }
        let mut plot = None;
        for site in visible(from, s.cols) {
            let p = travel::at(site, s.cols);
            if !usable(s, p) {
                continue;
            }
            match stores.works.site(site) {
                Some(job) if !job.ready() => book.observe(site, Use::Project(job.kind), tick),
                Some(job) if job.kind == Kind::Hut => book.observe(site, Use::Hut, tick),
                None => {
                    let quality = 3 * i32::from(s.cells[site][0])
                        - from.distance_squared(p).sqrt() as i32 / 4;
                    plot = plot.max(Some((quality, site)));
                }
                _ => {}
            }
        }
        if let Some((_, site)) = plot {
            book.observe(site, Use::Open, tick);
        }
    }
}

fn usable(s: &EcologySave, p: Point) -> bool {
    let g = sample(s, p);
    land(s, p.cell(s.cols)) && !g.burning && g.depth < 5
}

impl Town {
    // A completed conversation can pass on one first-hand observation each
    // way. No one obtains the other person's private task or a job order.
    pub(in crate::town) fn exchange_places(&mut self, i: usize, j: usize, tick: u64) {
        for (speaker, listener) in [(i, j), (j, i)] {
            let a = &self.residents[speaker];
            let b = &self.residents[listener];
            let (Some(src), Some(dst)) = (&a.outlook, &b.outlook) else {
                continue;
            };
            if b.body.mind.trust(speaker) < 4 {
                continue;
            }
            let news = src
                .places
                .recent
                .iter()
                .filter(|m| m.report.is_none() && tick - m.seen < CYCLE)
                .filter_map(|&m| {
                    let Some(old) = dst.places.recent.iter().find(|old| old.site == m.site) else {
                        return Some(m);
                    };
                    // The listener may know the site without knowing that
                    // this speaker has put material into it. A personal
                    // account never supersedes a newer, different observation.
                    if old.contributed || old.report.is_some() {
                        return None;
                    }
                    if old.use_at_visit == m.use_at_visit {
                        return m.contributed.then_some(Place {
                            seen: old.seen.max(m.seen),
                            ..m
                        });
                    }
                    (m.seen > old.seen).then_some(m)
                })
                .max_by_key(|m| {
                    (
                        m.contributed,
                        matches!(m.use_at_visit, Use::Project(_)),
                        m.use_at_visit != Use::Open,
                        m.seen,
                    )
                });
            if let Some(mut news) = news {
                news.report = Some(Report {
                    speaker,
                    heard: tick,
                });
                news.contributed = false;
                news.left = false;
                let book = &mut self.residents[listener].outlook.as_mut().unwrap().places;
                book.put(news);
                if book.recent.first() == Some(&news) {
                    book.heard += 1;
                }
            }
        }
    }
}

impl Outlook {
    // Called only after materials and labor have actually been paid.
    pub(in crate::town) fn delivered(&mut self, job: &building::Project, tick: u64) {
        let b = &mut self.places;
        if let Some(m) = b.recent.iter().find(|m| {
            m.site == job.site && m.use_at_visit == Use::Project(job.kind) && tick - m.seen < KEEP
        }) {
            if m.left && m.contributed {
                b.resumed += 1;
            }
            if m.report.is_some_and(|report| {
                tick - report.heard >= Construct.duration().unwrap() && job.helped(report.speaker)
            }) {
                b.joined += 1;
            }
        }
        b.recent.retain(|m| m.site != job.site);
        if !job.ready() {
            b.put(Place {
                site: job.site,
                use_at_visit: Use::Project(job.kind),
                seen: tick,
                report: None,
                contributed: true,
                left: false,
            });
        }
    }
}

impl Decision<'_> {
    fn willingness(&self, m: &Place) -> i32 {
        if m.contributed {
            return 18;
        }
        m.report.map_or(0, |msg| {
            let trust = self.r.body.mind.trust(msg.speaker);
            if trust < 4 {
                0
            } else {
                6 + i32::from(trust.min(32)) / 4 + i32::from(self.affect.social) / 12
            }
        })
    }

    pub(in crate::town::behavior) fn follow_up(&self, site: usize) -> i32 {
        self.r
            .outlook
            .as_ref()
            .and_then(|o| {
                o.places.recent.iter().find(|m| {
                    m.site == site
                        && self.tick.saturating_sub(m.seen) < KEEP
                        && matches!(m.use_at_visit, Use::Project(_))
                })
            })
            .map_or(0, |m| self.willingness(m))
    }

    pub(super) fn revisit(&self, ops: &[Opportunity]) -> Option<Plan> {
        let r = self.r;
        let b = &r.body;
        let o = r.outlook.as_ref()?;
        if b.hunger >= 3
            || b.stamina < 3
            || b.exposure.air < 100
            || b.vital.health < 50
            || b.vital.age < 12
            || r.order.is_some()
            || ops.iter().any(|op| op.action == Settle)
        {
            return None;
        }
        let local_work = ops.iter().any(|op| op.action == Construct);
        let needs_home = self.housing_warning() || r.house().is_none();
        let from = r.motion.position;
        o.places
            .recent
            .iter()
            .filter_map(|m| {
                let target = travel::at(m.site, self.s.cols);
                let age = self.tick.saturating_sub(m.seen);
                if local_work && !m.contributed
                    || age >= KEEP
                    || in_sight(from, target)
                    || r.house() == Some(m.site)
                    || self.remembered_risk(target) >= 60
                {
                    return None;
                }
                let interest = self.willingness(m);
                if m.report.is_some() && interest == 0 {
                    return None;
                }
                let value = match m.use_at_visit {
                    Use::Project(kind)
                        if !b.rations
                            && (interest > 0 || needs_home && kind == Kind::Hut)
                            && (!self.housing_warning() || kind == Kind::Hut) =>
                    {
                        70 + interest
                    }
                    Use::Hut if needs_home => 86,
                    Use::Open if needs_home && !ops.iter().any(|op| op.action == BuildHut) => 68,
                    _ => return None,
                };
                let price =
                    from.distance_squared(target).sqrt() as i32 / 32 + (age * 18 / KEEP) as i32;
                search::toward_place(self, target, value - price)
            })
            .max_by_key(|p| p.assessment.unwrap().score(p.cost))
    }
}
