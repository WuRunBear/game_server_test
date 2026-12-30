use super::*;

fn price_ok(grass: u16, uses: u8) -> bool {
    (1..=PRICES as u16).contains(&grass) && (1..=USES).contains(&uses)
}

impl Book {
    pub(in crate::town) fn restore(
        &mut self,
        version: u8,
        tick: u64,
        residents: &[Resident],
    ) -> Result<(), String> {
        if version < 10 {
            if self != &Self::default() {
                return Err("unexpected barter ledger".into());
            }
            self.grow(residents.len());
        }
        let c = &self.counts;
        let n = residents.len();
        if self.records.len() != n
            || c.offers > crate::ecology::MAX_SAFE
            || c.agreed > c.offers
            || c.revised > c.agreed
            || c.commissioned > c.agreed
            || c.delivered_new > c.commissioned
            || c.delivered_new > c.completed
            || c.completed > c.agreed
            || c.failed > c.agreed
            || c.completed + c.failed + self.pending.len() as u64 != c.agreed
            || c.grass < c.completed
            || c.grass > c.completed * PRICES as u64
            || c.traded_uses > c.forages
            || c.traded_uses > c.completed * u64::from(USES)
            || c.weaves > crate::ecology::MAX_SAFE
            || c.forages > crate::ecology::MAX_SAFE
            || matches!(self.policy, BarterPolicy::Off | BarterPolicy::Plan) && c.offers != 0
            || self.policy == BarterPolicy::Once && c.revised != 0
        {
            return Err("invalid barter totals".into());
        }
        let mut involved = vec![false; n];
        for d in &self.pending {
            if d.seller >= n
                || d.buyer >= n
                || d.seller == d.buyer
                || involved[d.seller]
                || involved[d.buyer]
                || !d.valid(tick, &residents[d.seller], &residents[d.buyer])
            {
                return Err("invalid pending barter".into());
            }
            involved[d.seller] = true;
            involved[d.buyer] = true;
        }
        let mut sold = 0u128;
        let mut bought = 0u128;
        for (i, r) in self.records.iter().enumerate() {
            let body = &residents[i].body;
            if r.bought > c.completed
                || r.sold > c.completed
                || r.acquired && (r.bought == 0 || body.trade.basket == 0 && body.alive())
                || (r.sold + r.bought > 0 && r.last.is_none())
                || r.last.is_some_and(|v| {
                    v.peer >= n
                        || v.peer == i
                        || v.tick > tick
                        || !price_ok(v.grass, v.uses)
                        || v.success && (if v.selling { r.sold } else { r.bought }) == 0
                })
                || r.quotes
                    .iter()
                    .flatten()
                    .any(|q| q.accepted > q.sent || u64::from(q.sent) > c.offers)
                || !involved[i] && body.working.is_some_and(|w| w.action == Barter)
                || version < 10 && (residents[i].activity == Barter || body.last_barter())
            {
                return Err("invalid resident barter history".into());
            }
            sold += u128::from(r.sold);
            bought += u128::from(r.bought);
        }
        if sold != u128::from(c.completed) || sold != bought {
            return Err("unequal barter histories".into());
        }
        Ok(())
    }
}

impl Deal {
    fn valid(self, tick: u64, seller: &Resident, buyer: &Resident) -> bool {
        let gap = seller
            .motion
            .position
            .distance_squared(buyer.motion.position);
        if !price_ok(self.grass, self.uses)
            || self.make && self.uses != USES
            || self.until <= tick
            || gap > mind::VOICE.powi(2)
            || [seller, buyer].into_iter().any(|r| {
                !r.body.alive()
                    || r.body.vital.age < 3
                    || r.plan.is_some()
                    || r.order.is_some()
                    || r.advised
            })
            || buyer.motion.goal.is_some()
            || buyer.body.trade.basket != 0
        {
            return false;
        }
        let starting = self.make && matches!(self.stage, Stage::Waiting | Stage::Weaving);
        if seller.body.trade.basket != if starting { 0 } else { self.uses } {
            return false;
        }
        let idle = |r: &Resident| r.body.working.is_none() && r.body.ready_at <= tick;
        let working = |r: &Resident, a| {
            r.body
                .working
                .is_some_and(|w| w.action == a && w.ends_at == self.until)
        };
        match self.stage {
            Stage::Waiting => {
                !self.make
                    && seller.motion.goal.is_none()
                    && self.until == seller.body.ready_at.max(buyer.body.ready_at).max(tick + 1)
                    && [seller, buyer].into_iter().all(|r| {
                        idle(r)
                            || r.body.working.is_some_and(|w| {
                                w.action == Rest
                                    || matches!(w.action, Forage | Clip) && r.body.trade.basket == 0
                            })
                    })
            }
            Stage::Weaving => {
                self.make
                    && seller.motion.goal.is_none()
                    && working(seller, Weave)
                    && (idle(buyer)
                        || buyer.body.working.is_some_and(|w| {
                            matches!(w.action, Forage | Clip) && w.ends_at <= self.until
                        }))
            }
            Stage::Approaching => {
                self.until <= tick + APPROACH
                    && idle(seller)
                    && idle(buyer)
                    && seller
                        .motion
                        .goal
                        .is_some_and(|p| p.distance_squared(buyer.motion.position) <= REACH.powi(2))
            }
            Stage::Handover => {
                seller.motion.goal.is_none()
                    && gap <= REACH.powi(2)
                    && working(seller, Barter)
                    && working(buyer, Barter)
            }
        }
    }
}
