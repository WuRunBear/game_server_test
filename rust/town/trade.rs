//! One physical stall. Fresh bundles must be delivered, then processed.
//! Balances are claims, never edible resources.
use super::{
    actions::{Access, Action::*},
    *,
};
use serde_json::{Value, json};
const FUND: u16 = 160;
const WALLET: u16 = 6;
pub(super) const BASKET: u16 = 2;
pub(super) const USES: u8 = 8;
pub(super) const SAVING: u64 = 20;
const BED: u16 = 3;

#[derive(Default, Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Craft {
    pub coins: u16,
    pub practice: u16,
    pub basket: u8,
    pub offences: u16,
}
impl Craft {
    pub fn scrap(&mut self) -> u16 {
        if std::mem::take(&mut self.basket) > 0 {
            BASKET
        } else {
            0
        }
    }
}

#[derive(Default, Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Market {
    pub coins: u16,
    raw: u16,
    meals: u16,
    pub sales: u64,
    wages: u64,
    losses: u64,
}
impl Market {
    pub fn found() -> Self {
        Self {
            coins: FUND,
            ..Self::default()
        }
    }
    fn ask(&self) -> u16 {
        match self.meals {
            0..=4 => 5,
            5..=12 => 4,
            _ => 3,
        }
    }
    fn bid(&self) -> u16 {
        if self.raw + self.meals < 10 { 2 } else { 1 }
    }
    pub fn view(&self) -> Value {
        json!({"raw":self.raw,"meals":self.meals,"ask":self.ask(),"bid":self.bid(),
            "sales":self.sales,"wages":self.wages,"losses":self.losses,"coins":self.coins})
    }
    pub fn stock(&self) -> u16 {
        self.raw + self.meals
    }
    pub fn spoil(&mut self, ruined: bool, day: u64) -> u16 {
        let before = self.stock();
        if ruined {
            self.meals = 0;
            self.raw = 0;
        } else {
            self.raw = self.raw.saturating_sub(self.raw.div_ceil(6));
            if day.is_multiple_of(6) {
                self.meals = self.meals.saturating_sub(1)
            }
        }
        before - self.stock()
    }
}
impl Yard {
    pub fn material(&self) -> u16 {
        u16::from(self.bed > 0) * BED
    }
}
impl Town {
    pub(super) fn init_trade(&mut self) {
        self.stores.market = Market::found();
        for r in &mut self.residents[..PEOPLE] {
            r.body.trade.coins = WALLET;
        }
    }
    pub(super) fn balanced(&self) -> bool {
        let m = &self.stores.market;
        let people = self
            .residents
            .iter()
            .map(|r| &r.body)
            .chain(self.visitors.values());
        // No pre-funded stall or circulation of coins in an unsettled world.
        if self.stores.scattered() {
            return *m == Market::default()
                && people.into_iter().all(|b| b.trade.coins == 0)
                && self.stores.yards.iter().all(|y| y.bed <= 24);
        }
        m.raw <= CAP
            && m.meals <= CAP
            && m.stock() <= CAP
            && m.wages <= (1_u64 << 53)
            && m.sales <= m.wages
            && m.losses <= m.wages - m.sales
            && u64::from(m.meals) <= m.wages - m.sales - m.losses
            && self.stores.yards.iter().all(|y| y.bed <= 24)
            && u64::from(m.coins) + people.map(|b| u64::from(b.trade.coins)).sum::<u64>()
                == u64::from(FUND) + PEOPLE as u64 * u64::from(WALLET)
    }
    pub(super) fn material(&self) -> u64 {
        self.stores.gardens.material()
            + self.stores.preserving.material()
            + self.stores.portions.material()
            + u64::from(self.stores.market.stock())
            + self.stores.works.material()
            + self
                .stores
                .yards
                .iter()
                .map(|y| u64::from(y.material()))
                .sum::<u64>()
            + self
                .residents
                .iter()
                .map(|r| u64::from(r.inventory()))
                .sum::<u64>()
            + self
                .visitors
                .values()
                .map(|b| u64::from(b.stock_on_hand()))
                .sum::<u64>()
    }
    pub(super) fn witnesses(
        &mut self,
        actor: Option<usize>,
        p: Point,
        tick: u64,
        players: &[crate::world::Player],
        actor_player: Option<&str>,
    ) {
        let mut seen = false;
        for (i, r) in self.residents.iter_mut().enumerate() {
            if Some(i) == actor
                || !r.body.alive()
                || r.activity == Sleep
                || r.motion.position.distance_squared(p) > 75. * 75.
            {
                continue;
            }
            seen = true;
            if let Some(j) = actor {
                r.body.mind.meet(j, tick, -35)
            }
            r.body.mind.feel(-10);
        }
        for player in players {
            if Some(player.id.as_str()) == actor_player
                || (Point {
                    x: player.x,
                    y: player.y,
                })
                .distance_squared(p)
                    > 75. * 75.
            {
                continue;
            }
            let b = self.visitors.get_mut(&player.id).unwrap();
            if b.alive() {
                seen = true;
                if let Some(j) = actor {
                    b.mind.meet(j, tick, -35)
                }
            }
        }
        if seen {
            let b = if let Some(i) = actor {
                &mut self.residents[i].body
            } else {
                self.visitors.get_mut(actor_player.unwrap()).unwrap()
            };
            let fine = b.trade.coins.min(3);
            self.stores.market.coins += fine;
            b.trade.coins -= fine;
            b.trade.offences = b.trade.offences.saturating_add(1);
            b.mind.feel(-30);
        }
    }
}

impl Human {
    pub fn stock_on_hand(&self) -> u16 {
        self.carrying
            + self.vital.reserve
            + u16::from(self.trade.basket > 0) * BASKET
            + self.earth.map_or(0, |soil| u16::from(soil.minerals))
    }
    pub fn duration(&self, a: Action) -> Option<u64> {
        let base = a.duration()?;
        Some(if matches!(a, Forage | Clip) {
            base - u64::from((self.trade.practice / 4).min(5)) * 4
                - u64::from(self.trade.basket > 0) * SAVING
        } else if matches!(a, Weave | Furnish) {
            base - u64::from(self.needs.skill()) / 4
        } else {
            base
        })
    }
    pub fn practice(&mut self, s: &mut EcologySave, p: Point) {
        self.trade.practice = self.trade.practice.saturating_add(1);
        if self.trade.basket > 0 {
            self.trade.basket -= 1;
            if self.trade.basket == 0 {
                deposit(s, p.cell(s.cols), BASKET)
            }
        }
    }
}

impl Access {
    pub fn quote(self, stores: &Stores, a: Action) -> Option<u16> {
        match a {
            Sell => Some(stores.market.bid()),
            Buy => Some(stores.market.ask()),
            _ => None,
        }
    }
    pub fn check_trade(self, stores: &Stores, b: &Human, a: Action) -> Result<(), &'static str> {
        let m = &stores.market;
        if matches!(a, Sell | Buy | Process | Steal) && !self.at_market(stores) {
            return Err("no_market");
        }
        let raw = if b.rations { 0 } else { b.carrying };
        match a {
            Buy | Steal if b.carrying > 0 => Err("hands_full"),
            Buy | Steal if m.meals == 0 => Err("depleted"),
            Buy if b.trade.coins < m.ask() => Err("poor"),
            Sell if raw == 0 => Err("no_material"),
            Sell if m.stock() >= CAP => Err("market_full"),
            Sell if m.coins < m.bid() + 1 => Err("unfunded"),
            Process if m.raw == 0 => Err("depleted"),
            Process if m.coins == 0 => Err("unfunded"),
            Process | Weave | Furnish if b.stamina < 1 => Err("exhausted"),
            Weave if b.trade.basket > 0 => Err("equipped"),
            Weave if raw < BASKET => Err("no_material"),
            Furnish if !self.home.is_some_and(|h| self.at(h)) => Err("not_home"),
            Furnish if stores.yard(self.home.unwrap()).unwrap().bed > 0 => Err("equipped"),
            Furnish if raw < BED => Err("no_material"),
            Treat if b.vital.sick == 0 => Err("healthy"),
            Treat if raw == 0 => Err("no_material"),
            _ => Ok(()),
        }
    }
    pub fn transact(
        self,
        s: &mut EcologySave,
        stores: &mut Stores,
        b: &mut Human,
        a: Action,
    ) -> Result<(), &'static str> {
        if b.working.and_then(|w| w.quote) != self.quote(stores, a) {
            return Err("price_changed");
        }
        let m = &mut stores.market;
        match a {
            Weave => {
                b.carrying -= BASKET;
                b.trade.basket = USES;
                b.stamina -= 1;
            }
            Furnish => {
                b.carrying -= BED;
                b.stamina -= 1;
                stores
                    .yards
                    .iter_mut()
                    .find(|y| Some(y.home) == self.home)
                    .unwrap()
                    .bed = 24;
            }
            Treat => {
                b.carrying -= 1;
                b.vital.sick = b.vital.sick.saturating_sub(6);
                deposit(s, self.position.cell(s.cols), 1);
            }
            Sell => {
                let price = m.bid();
                b.carrying -= 1;
                b.trade.coins += price;
                m.coins -= price;
                m.raw += 1;
            }
            Process => {
                b.stamina -= 1;
                m.raw -= 1;
                m.meals += 1;
                m.wages += 1;
                m.coins -= 1;
                b.trade.coins += 1;
            }
            Buy | Steal => {
                if a == Buy {
                    let price = m.ask();
                    b.trade.coins -= price;
                    m.coins += price;
                    m.sales += 1;
                } else {
                    m.losses += 1;
                }
                m.meals -= 1;
                b.carrying = 1;
                b.rations = true;
            }
            _ => unreachable!(),
        }
        Ok(())
    }
}
