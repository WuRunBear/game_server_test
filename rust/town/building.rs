//! A construction site holds actual bundles. Starting work reserves neither
//! land nor material. All hands, including visitors, use the same work check.
use super::*;
use actions::{Access, Action::*, SITE_RADIUS};
use serde_json::{Value, json};
use std::collections::HashSet;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Kind {
    Hut,
    Field,
    Depot,
}
impl Kind {
    fn required(self) -> u16 {
        match self {
            Self::Hut => 16,
            Self::Field => 6,
            Self::Depot => 12,
        }
    }
    fn start(a: Action) -> Option<Self> {
        match a {
            BuildHut => Some(Self::Hut),
            BuildField => Some(Self::Field),
            BuildDepot => Some(Self::Depot),
            _ => None,
        }
    }
}
impl Action {
    pub(super) fn construction(self) -> bool {
        matches!(self, Construct | Settle | DigDrain) || Kind::start(self).is_some()
    }
}
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Share {
    // Visitors are anonymous in public history.
    resident: Option<usize>,
    units: u16,
}
// Each bundle keeps its contributor until it is eaten, taken away or
// spoiled. The stock figure is checked against these lots on restart.
#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Pool {
    lots: std::collections::VecDeque<Share>,
    delivered: u64,
    used: u64,
    spoiled: u64,
    shared: u64,
}
impl Pool {
    fn valid(&self, stock: u16, count: usize, tick: u64) -> bool {
        self.lots.len() <= usize::from(CAP)
            && self
                .lots
                .iter()
                .all(|lot| (1..=CAP).contains(&lot.units) && lot.resident.is_none_or(|i| i < count))
            && self.lots.iter().map(|lot| lot.units).sum::<u16>() == stock
            && self.delivered <= tick.saturating_mul(u64::from(CAP))
            && self.shared <= self.used
            && self.used <= self.delivered
            && self.spoiled <= self.delivered - self.used
            && self.delivered - self.used - self.spoiled == u64::from(stock)
    }
    fn remove(&mut self, mut units: u16, recipient: Option<(Access, &mut Human)>) {
        if recipient.is_none() {
            self.spoiled += u64::from(units);
        } else {
            self.used += u64::from(units);
        }
        let mut recipient = recipient;
        while units > 0 {
            let lot = self
                .lots
                .front_mut()
                .expect("depot stock is backed by deposits");
            let n = units.min(lot.units);
            if let (Some((access, body)), Some(donor)) = (recipient.as_mut(), lot.resident)
                && access.actor != Some(donor)
            {
                self.shared += u64::from(n);
                // Deposits are signed at the depot. Learning is local to a visit.
                body.mind
                    .meet(donor, access.tick, i16::try_from(n.min(4)).unwrap());
            }
            units -= n;
            lot.units -= n;
            if lot.units == 0 {
                self.lots.pop_front();
            }
        }
    }
}
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Project {
    pub site: usize,
    pub kind: Kind,
    started: u64,
    finished: Option<u64>,
    shares: Vec<Share>,
    pub stock: u16,
    pool: Pool,
}
impl Project {
    pub fn lost(&mut self, n: u16) {
        self.pool.remove(n, None);
    }
    pub fn ready(&self) -> bool {
        self.finished.is_some()
    }
    pub fn helped(&self, i: usize) -> bool {
        self.shares.iter().any(|x| x.resident == Some(i))
    }
    pub fn crew(&self) -> impl Iterator<Item = usize> + '_ {
        self.shares.iter().filter_map(|x| x.resident)
    }
    fn progress(&self) -> u16 {
        self.shares.iter().map(|x| x.units).sum()
    }
    fn valid(&self, s: &EcologySave, tick: u64, count: usize) -> bool {
        let mut crew = HashSet::new();
        if !land(s, self.site)
            || self.started < Construct.duration().unwrap()
            || self.started > tick
            || self.shares.is_empty()
            || self.shares.len() > 8
            || self.shares.iter().any(|a| {
                a.units == 0
                    || a.units > self.kind.required()
                    || !a.units.is_multiple_of(2)
                    || !crew.insert(a.resident)
                    || a.resident.is_some_and(|k| k >= count)
            })
        {
            return false;
        }
        let n = self.progress();
        n <= self.kind.required()
            && (n == self.kind.required()) == self.ready()
            && self.finished.is_none_or(|t| self.started < t && t <= tick)
            && self.stock <= CAP
            && self.pool.valid(self.stock, count, tick)
            && (self.pool.delivered == 0 || self.kind == Kind::Depot && self.ready())
    }
}

#[derive(Default, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Works {
    pub projects: Vec<Project>,
    moves: u64,
}
impl Works {
    pub fn site(&self, i: usize) -> Option<&Project> {
        self.projects.iter().find(|p| p.site == i)
    }
    pub fn is_hut(&self, i: usize) -> bool {
        self.site(i)
            .is_some_and(|p| p.ready() && p.kind == Kind::Hut)
    }
    pub fn public_sites(&self) -> impl Iterator<Item = usize> + '_ {
        self.projects
            .iter()
            .filter(|p| p.ready() && p.kind == Kind::Depot)
            .map(|p| p.site)
    }
    pub fn material(&self) -> u64 {
        self.projects
            .iter()
            .map(|p| u64::from(p.progress() + p.stock))
            .sum()
    }
    pub fn summary(&self) -> Value {
        let count = |k| {
            self.projects
                .iter()
                .filter(|p| p.ready() && p.kind == k)
                .count()
        };
        json!({"costs":{"hut":Kind::Hut.required(),"field":Kind::Field.required(),"depot":Kind::Depot.required()},"started":self.projects.len(),"finished":self.projects.iter().filter(|p|p.ready()).count(),
            "huts":count(Kind::Hut),"fields":count(Kind::Field),"depots":count(Kind::Depot),
            "cooperative":self.projects.iter().filter(|p|p.ready() && p.shares.len()>1).count(),
            "moves":self.moves,
            "delivered":self.projects.iter().map(|p|p.pool.delivered).sum::<u64>(),
            "used":self.projects.iter().map(|p|p.pool.used).sum::<u64>(),
            "shared":self.projects.iter().map(|p|p.pool.shared).sum::<u64>(),
            "spoiled":self.projects.iter().map(|p|p.pool.spoiled).sum::<u64>()})
    }
}
impl Stores {
    pub fn public_stock(&self, i: usize) -> u16 {
        if Some(i) == self.plaza() {
            self.granary
        } else {
            self.works.site(i).unwrap().stock
        }
    }
    pub fn public_mut(&mut self, i: usize) -> &mut u16 {
        if Some(i) == self.plaza() {
            &mut self.granary
        } else {
            &mut self
                .works
                .projects
                .iter_mut()
                .find(|p| p.site == i)
                .unwrap()
                .stock
        }
    }
}
impl Access {
    pub fn transfer(self, stores: &mut Stores, b: &mut Human, a: Action, n: u16) {
        let Some(site) = self.depot(stores).filter(|&i| Some(i) != stores.plaza()) else {
            return;
        };
        let pool = &mut stores
            .works
            .projects
            .iter_mut()
            .find(|p| p.site == site)
            .unwrap()
            .pool;
        if a == Store {
            pool.delivered += u64::from(n);
            pool.lots.push_back(Share {
                resident: self.actor,
                units: n,
            });
        } else {
            pool.remove(n, Some((self, b)));
        }
    }

    pub fn at_market(self, stores: &Stores) -> bool {
        stores.plaza().is_some()
            && self.position.distance_squared(stores.market_point()) <= SITE_RADIUS.powi(2)
    }
    pub fn depot(self, stores: &Stores) -> Option<usize> {
        // 55 units of reach can cross a 100-unit index boundary. Choose
        // by distance, including an actor's own pantry in the comparison.
        let distance = |i| self.position.distance_squared(travel::at(i, self.cols));
        let home = self.home.map_or(f64::INFINITY, distance);
        stores
            .works
            .public_sites()
            .chain(stores.plaza())
            .filter(|&i| self.at(i) && distance(i) <= home)
            .min_by(|&a, &b| distance(a).total_cmp(&distance(b)))
    }
    pub fn check_build(
        self,
        s: &EcologySave,
        stores: &Stores,
        b: &Human,
        a: Action,
    ) -> Result<(), &'static str> {
        if !stores.permits_supply(a) {
            return Err("invalid_action");
        }
        if b.vital.age < 12 {
            return Err("too_young");
        }
        let i = self.position.cell(self.cols);
        let p = travel::at(i, self.cols);
        if self.position.distance_squared(p) > 45. * 45. {
            return Err("no_site");
        }
        if behavior::danger_at(s, p) {
            return Err("unsafe");
        }
        let site = stores.works.site(i);
        if a == Settle {
            if self.actor.is_none() || self.home == Some(i) || !stores.works.is_hut(i) {
                return Err("no_site");
            }
            return Ok(());
        }
        b.check_effort(a)?;
        if a == DigDrain {
            return stores
                .drains
                .check_site(s, i, b.working.map_or(self.tick, |w| w.started_at));
        }
        if a == Construct {
            if site.is_none_or(Project::ready) {
                return Err("no_site");
            }
        } else if !stores.scattered() && original_sites(self.cols).any(|x| x == i) || site.is_some()
        {
            return Err("occupied");
        }
        Ok(())
    }
    pub fn build(self, stores: &mut Stores, b: &mut Human, a: Action) {
        let site = self.position.cell(self.cols);
        if a == Settle {
            stores.works.moves += 1;
            return;
        }
        if let Some(kind) = Kind::start(a) {
            stores.works.projects.push(Project {
                site,
                kind,
                started: self.tick,
                finished: None,
                shares: Vec::new(),
                stock: 0,
                pool: Pool::default(),
            });
        }
        let job = stores
            .works
            .projects
            .iter_mut()
            .find(|p| p.site == site)
            .unwrap();
        if let Some(hand) = job.shares.iter_mut().find(|x| x.resident == self.actor) {
            hand.units += 2;
        } else {
            job.shares.push(Share {
                resident: self.actor,
                units: 2,
            });
        }
        b.carrying -= 2;
        b.stamina -= 2;
        if job.progress() == job.kind.required() {
            job.finished = Some(self.tick);
            match job.kind {
                Kind::Hut => {
                    stores.yards.push(Yard::new(site));
                    if stores.scattered() {
                        stores.preserving.open_site(site);
                    }
                }
                Kind::Field => stores.gardens.open_field(site),
                Kind::Depot => {}
            }
        }
    }
}
impl Stores {
    pub fn market_point(&self) -> Point {
        let mut p = travel::at(self.common(), self.cols());
        // Earlier controlled trials traded at the granary door itself.
        if self.enabled(SupplyPolicy::Vital) {
            p.x += 40.;
        }
        p
    }
}

impl Town {
    pub(super) fn after_build(&mut self, i: usize, a: Action, at: Access) {
        let site = at.position.cell(at.cols);
        if a == Settle {
            let r = &mut self.residents[i];
            if let Some(o) = &mut r.outlook {
                o.moved_home(r.kin.house, site, r.body.carrying, at.tick);
            }
            r.kin.house = Some(site);
            return;
        }
        // Only partners still within speaking distance know who helped.
        let p = self.stores.works.site(site).unwrap();
        if let Some(o) = &mut self.residents[i].outlook {
            o.delivered(p, at.tick);
        }
        for j in p.crew().filter(|&j| j != i) {
            let peer = &self.residents[j];
            if peer.body.alive()
                && peer.motion.position.distance_squared(at.position) <= mind::VOICE.powi(2)
            {
                self.residents[i].body.mind.meet(j, at.tick, 6);
                self.residents[j].body.mind.meet(i, at.tick, 6);
            }
        }
    }
    pub(super) fn valid_buildings(&self, s: &EcologySave, version: u8, tick: u64) -> bool {
        let st = &self.stores;
        let enabled = version >= 15 && st.enabled(SupplyPolicy::Vital);
        if !enabled && st.works != Works::default()
            || st.works.moves > tick.saturating_mul(self.residents.len() as u64)
        {
            return false;
        }
        let original_homes = if st.scattered() { 0 } else { HOMES.len() };
        let original_gardens = original_homes + usize::from(!st.scattered());
        let mut used: HashSet<_> = original_sites(s.cols).take(original_gardens).collect();
        let mut rows = HashSet::new();
        let mut fields = HashSet::new();
        for p in &st.works.projects {
            if !p.valid(s, tick, self.residents.len()) || !used.insert(p.site) {
                return false;
            }
            if p.ready() {
                match p.kind {
                    Kind::Hut => {
                        rows.insert(p.site);
                    }
                    Kind::Field => {
                        fields.insert(p.site);
                    }
                    _ => {}
                }
            }
        }
        (!st.scattered() || st.preserving.sites_match(&st.yards))
            && st.yards.len() == original_homes + rows.len()
            && st
                .yards
                .iter()
                .take(original_homes)
                .zip(homes(s.cols))
                .all(|(y, cell)| y.home == cell && y.food <= CAP && y.feed <= CAP)
            && st
                .yards
                .iter()
                .skip(original_homes)
                .all(|y| rows.remove(&y.home) && y.food <= CAP && y.feed <= CAP)
            && st.gardens.sites.len() == original_gardens + fields.len()
            && st
                .gardens
                .sites
                .iter()
                .copied()
                .take(original_gardens)
                .eq(original_sites(s.cols).take(original_gardens))
            && st
                .gardens
                .sites
                .iter()
                .skip(original_gardens)
                .all(|i| fields.remove(i))
    }
    pub(super) fn construction_entities(
        &self,
        s: &EcologySave,
        tick: u64,
        visible: impl Fn(usize) -> bool,
    ) -> Vec<Value> {
        self.stores.works.projects.iter().filter(|p|visible(p.site)).map(|p|{
            let pos=travel::at(p.site,s.cols);
            let mut v=json!({"kind":"construction","id":format!("build-{}",p.site),"building":p.kind,
                "cellId":format!("h{}",p.site),"x":pos.x,"y":pos.y,"progress":p.progress(),"required":p.kind.required(),
                "startedAt":p.started,"completedAt":p.finished,
                "contributors":p.shares.iter().map(|c|json!({"actor":c.resident.map_or_else(||"visitor".into(),|i|format!("resident-{}",i+1)),"units":c.units})).collect::<Vec<_>>()});
            if p.ready() {
                match p.kind {
                    Kind::Hut=>{let y=self.stores.yard(p.site).unwrap(); v["food"]=json!(y.food);v["feed"]=json!(y.feed);v["bed"]=json!(y.bed);if self.stores.scattered(){v["rack"]=json!(self.stores.rack_view(p.site));}},
                    Kind::Depot=>{v["food"]=json!(p.stock);v["shared"]=json!(p.pool.shared);v["delivered"]=json!(p.pool.delivered);v["used"]=json!(p.pool.used);v["spoiled"]=json!(p.pool.spoiled);},
                    Kind::Field=>v["garden"]=json!(self.stores.gardens.view(s,p.site,tick)),
                }
            }
            v
        }).collect()
    }
    // A hamlet is a connected group of occupied or abandoned dwellings.
    // Nobody assigns a settlement or draws a boundary before people build.
    pub(super) fn settlements(&self) -> Vec<Value> {
        let mut homes: Vec<_> = self.stores.yards.iter().map(|y| y.home).collect();
        let mut towns = Vec::new();
        let at = |i| travel::at(i, self.stores.cols());
        while let Some(first) = homes.pop() {
            let mut group = vec![first];
            let mut next = 0;
            while next < group.len() {
                let here = at(group[next]);
                homes.retain(|&i| {
                    let linked = here.distance_squared(at(i)) <= actions::SIGHT.powi(2)
                        || !self.stores.scattered()
                            && here.distance_squared(at(self.stores.common()))
                                <= actions::SIGHT.powi(2)
                            && at(i).distance_squared(at(self.stores.common()))
                                <= actions::SIGHT.powi(2);
                    if linked {
                        group.push(i);
                    }
                    !linked
                });
                next += 1;
            }
            let origin = !self.stores.scattered()
                && group
                    .iter()
                    .any(|i| super::homes(self.stores.cols()).contains(i));
            let id = if origin {
                self.stores.common()
            } else {
                *group.iter().min().unwrap()
            };
            let pos = at(id);
            let residents = self
                .residents
                .iter()
                .filter(|r| r.body.alive() && r.house().is_some_and(|h| group.contains(&h)))
                .count();
            towns.push(json!({"id":format!("h{id}"),"x":pos.x,"y":pos.y,"homes":group.len(),"residents":residents}));
        }
        towns.sort_by_key(|v| std::cmp::Reverse(v["homes"].as_u64()));
        towns
    }
}
