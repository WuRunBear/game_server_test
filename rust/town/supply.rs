//! Controlled trials vary one capability at a time, always at founding.
//! No survivor counts, elapsed days or kill switches enter the decision tree.
use super::*;
use crate::{
    ecology::MAX_SAFE,
    environment::{DEEP, sample},
};
use actions::{Access, Action::*, REACH};
use serde_json::{Value, json};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SupplyPolicy {
    Original,
    Watch,
    Dormancy,
    Beds,
    Routes,
    Racks,
    Sharing,
    Explore,
    Local,
    Company,
    Salvage,
    Physiology,
    Vital,
    Weather,
    #[default]
    Adaptive,
}

impl crate::World {
    pub fn town_supply_trial(name: &str, policy: SupplyPolicy) -> Result<Self, String> {
        let mut w = Self::open(name, "town", COLS, None)?;
        let crate::world::Scene::Landscape(l) = &mut w.scene else {
            unreachable!()
        };
        l.town.as_mut().unwrap().stores.supply = Some(policy);
        Ok(w)
    }
}
impl Stores {
    pub(super) fn enabled(&self, p: SupplyPolicy) -> bool {
        self.supply.is_some_and(|v| v >= p)
    }
    pub(super) fn preserve_enabled(&self) -> bool {
        self.enabled(SupplyPolicy::Racks)
    }
    pub(super) fn permits_supply(&self, a: Action) -> bool {
        if a == DigDrain || a.earthwork() {
            self.scattered() && self.enabled(SupplyPolicy::Weather)
        } else if a == Shelter {
            self.enabled(SupplyPolicy::Weather)
        } else if a.construction() {
            self.enabled(SupplyPolicy::Vital)
        } else if a == UnloadRack {
            self.enabled(SupplyPolicy::Salvage)
        } else if a.preserving() {
            self.preserve_enabled()
        } else {
            !matches!(a, LeaveFood | Pickup) || self.enabled(SupplyPolicy::Sharing)
        }
    }
}
impl Town {
    pub(super) fn restore_supply(
        &mut self,
        version: u8,
        tick: u64,
        s: &EcologySave,
    ) -> Result<(), String> {
        let st = &mut self.stores;
        if (version >= 13) != st.supply.is_some() {
            return Err("invalid supply policy".into());
        }
        if version < 17 && st.enabled(SupplyPolicy::Adaptive)
            || version < 16 && st.enabled(SupplyPolicy::Weather)
            || version < 14 && st.enabled(SupplyPolicy::Explore)
            || version < 15 && st.enabled(SupplyPolicy::Physiology)
            || !st.enabled(SupplyPolicy::Physiology) && self.wildlife.has_stress()
        {
            return Err("unexpected foraging rules".into());
        }
        if !st.enabled(SupplyPolicy::Adaptive)
            && (self.wildlife.has_anticipation()
                || self.stock.has_anticipation()
                || self.residents.iter().any(|r| r.body.strategy.is_some())
                || self.visitors.values().any(|b| b.strategy.is_some()))
        {
            return Err("unexpected survival strategy".into());
        }
        if !st.enabled(SupplyPolicy::Explore)
            && (self.stock.has_trails() || self.wildlife.has_trails())
        {
            return Err("unexpected search history".into());
        }
        let enabled = st.preserve_enabled();
        st.preserving.restore(version, enabled, tick, s)?;
        if !st.permits_supply(UnloadRack) && st.preserving.unloaded() != 0 {
            return Err("unexpected rack withdrawals".into());
        }
        let sharing = st.enabled(SupplyPolicy::Sharing);
        st.portions.restore(version, sharing, tick, s)?;
        if self.residents.iter().any(|r| {
            !st.permits_supply(r.activity)
                || !st.enabled(SupplyPolicy::Routes)
                    && r.plan.is_some_and(|i| matches!(i.action, Eat | Harvest))
                || r.order
                    .iter()
                    .chain(&r.plan)
                    .any(|i| !st.permits_supply(i.action))
        }) || self
            .residents
            .iter()
            .map(|r| &r.body)
            .chain(self.visitors.values())
            .any(|b| !b.valid_supply(st))
        {
            return Err("unexpected supply action".into());
        }
        if version < 13
            || version == 13 && st.supply == Some(SupplyPolicy::Sharing)
            || version == 14 && st.supply == Some(SupplyPolicy::Salvage)
            || version == 15 && st.supply == Some(SupplyPolicy::Vital)
            || version == 16 && st.supply == Some(SupplyPolicy::Weather)
        {
            st.supply = Some(SupplyPolicy::default());
        }
        Ok(())
    }
}

const SHELF_LIFE: u64 = CYCLE / 2;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Portion {
    id: u64,
    position: Point,
    units: u8,
    expires_at: u64,
}
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Portions {
    next_id: u64,
    food: Vec<Portion>,
    placed: u64,
    taken: u64,
    spoiled: u64,
}
impl Portions {
    pub fn new() -> Self {
        Self {
            next_id: 1,
            ..Self::default()
        }
    }
    pub fn material(&self) -> u64 {
        self.food.iter().map(|a| u64::from(a.units)).sum()
    }
    pub fn summary(&self) -> Value {
        json!({"placed":self.placed,"taken":self.taken,"spoiled":self.spoiled,"onGround":self.material()})
    }
    pub fn entities(
        &self,
        nearby: impl Fn(f64, f64) -> bool,
        cols: usize,
    ) -> impl Iterator<Item = Value> {
        self.food
            .iter()
            .filter(move |f| nearby(f.position.x, f.position.y))
            .map(move |f| {
                json!({"id":format!("portion-{}",f.id),"kind":"portion",
                "x":f.position.x,"y":f.position.y,"cellId":format!("h{}",f.position.cell(cols)),
                "units":f.units,"expiresAt":f.expires_at})
            })
    }
    fn restore(
        &mut self,
        version: u8,
        enabled: bool,
        tick: u64,
        s: &EcologySave,
    ) -> Result<(), String> {
        if version < 13 {
            if *self != Self::default() {
                return Err("unexpected old ground meals".into());
            }
            *self = Self::new();
            return Ok(());
        }
        let valid = |f: &Portion| {
            f.id > 0
                && f.id < self.next_id
                && (1..=2).contains(&f.units)
                && f.expires_at > tick
                && f.expires_at <= tick + SHELF_LIFE
                && [f.position.x, f.position.y]
                    .iter()
                    .all(|x| (0.0..(s.cols * 100) as f64).contains(x))
                && land(s, f.position.cell(s.cols))
        };
        if (!enabled && *self != Self::new())
            || !(1..=MAX_SAFE).contains(&self.next_id)
            || self.placed > MAX_SAFE
            || self.taken > self.placed
            || self.spoiled > self.placed
            || self.next_id - 1 > self.placed
            || self.placed > 2 * (self.next_id - 1)
            || self.taken + self.spoiled + self.material() != self.placed
            || self.food.iter().any(|f| !valid(f))
            || self.food.windows(2).any(|w| w[0].id >= w[1].id)
        {
            return Err("invalid ground food or history".into());
        }
        Ok(())
    }
    fn accessible(s: &EcologySave, p: Point) -> bool {
        let g = sample(s, p);
        !g.burning && g.depth <= DEEP
    }
    pub(super) fn share_with_grazers(
        &mut self,
        s: &mut EcologySave,
        tick: u64,
        wild: &mut Wildlife,
        log: &mut Vec<Signal>,
    ) {
        self.food.retain_mut(|food| {
            if let Some(target) = encounters::nibble(s, tick, wild, food.position) {
                food.units -= 1;
                self.taken += 1;
                log.push(Signal::new("scraps", target, food.position));
            }
            food.units > 0
        });
    }
    pub fn age(&mut self, s: &mut EcologySave, tick: u64) {
        self.food.retain(|p| {
            if p.expires_at > tick && Self::accessible(s, p.position) {
                return true;
            }
            deposit(s, p.position.cell(s.cols), u16::from(p.units));
            self.spoiled += u64::from(p.units);
            false
        });
    }
    fn closest(&self, s: &EcologySave, from: Point, range: f64) -> Option<usize> {
        self.food
            .iter()
            .enumerate()
            .filter_map(|(i, f)| {
                let d = from.distance_squared(f.position);
                (d <= range.powi(2) && Self::accessible(s, f.position)).then_some((i, d))
            })
            .min_by(|a, b| a.1.total_cmp(&b.1))
            .map(|(i, _)| i)
    }
    pub fn visible(&self, s: &EcologySave, from: Point, tick: u64) -> impl Iterator<Item = Point> {
        self.food
            .iter()
            .filter(move |f| {
                f.expires_at > tick + Pickup.duration().unwrap()
                    && from.distance_squared(f.position) <= actions::SIGHT.powi(2)
                    && Self::accessible(s, f.position)
            })
            .map(|f| f.position)
    }
}
impl Access {
    pub(super) fn check_portion(
        self,
        s: &EcologySave,
        stores: &Stores,
        b: &Human,
        a: Action,
    ) -> Result<(), &'static str> {
        if !stores.enabled(SupplyPolicy::Sharing) {
            return Err("invalid_action");
        }
        let m = &stores.portions;
        match a {
            LeaveFood if b.carrying == 0 => Err("empty_hands"),
            LeaveFood
                if m.next_id >= MAX_SAFE
                    || m.placed > MAX_SAFE - 2
                    || m.closest(s, self.position, REACH).is_some() =>
            {
                Err("pile_full")
            }
            Pickup if b.carrying != 0 => Err("hands_full"),
            Pickup if m.closest(s, self.position, REACH).is_none() => Err("depleted"),
            _ => Ok(()),
        }
    }
    pub(super) fn portion(
        self,
        s: &EcologySave,
        stores: &mut Stores,
        b: &mut Human,
        a: Action,
    ) -> Result<(), &'static str> {
        let m = &mut stores.portions;
        match a {
            LeaveFood => {
                let n = b.carrying.min(2);
                b.carrying -= n;
                m.food.push(Portion {
                    id: m.next_id,
                    position: self.position,
                    units: n as u8,
                    expires_at: self.tick + SHELF_LIFE,
                });
                m.next_id += 1;
                m.placed += u64::from(n);
            }
            Pickup => {
                let i = m.closest(s, self.position, REACH).ok_or("depleted")?;
                let food = m.food.remove(i);
                b.carrying = u16::from(food.units);
                b.rations = true;
                m.taken += u64::from(food.units);
            }
            _ => unreachable!(),
        }
        Ok(())
    }
}
