use super::*;
use actions::Work;

impl Action {
    pub(in crate::town) fn contact(self) -> bool {
        matches!(self, Offer | Hunt | Drive)
    }
    pub(in crate::town) fn accepts(self, t: Target) -> bool {
        match self {
            Offer => !matches!(t, Target::Fox(_)),
            Hunt => matches!(t, Target::Rabbit(_) | Target::Vole(_)),
            Drive => true,
            _ => false,
        }
    }
    pub(in crate::town) fn reach(self) -> f64 {
        match self {
            Offer => 60.,
            Hunt => 34.,
            Drive => 64.,
            _ => 0.,
        }
    }
}
impl Intent {
    pub(in crate::town) fn animal(action: Action, a: Animal, cols: usize) -> Self {
        Self {
            action,
            animal: Some(a.target),
            target: a.at.cell(cols),
        }
    }
}
#[derive(Clone, Copy)]
struct Attempt {
    work: Work,
    key: Keeper,
    at: Point,
    tick: u64,
}
fn check(
    s: &EcologySave,
    b: &Human,
    pos: Point,
    tick: u64,
    action: Action,
    a: Animal,
    finish: bool,
) -> Result<(), &'static str> {
    if !b.alive() {
        return Err(b.fatal());
    }
    if !action.accepts(a.target) {
        return Err("invalid_action");
    }
    if tick < b.ready_at || !finish && b.working.is_some() {
        return Err("busy");
    }
    if !b.allows_load(action) {
        return Err("hands_full");
    }
    let reach = if finish && action == Offer {
        actions::REACH
    } else {
        action.reach()
    };
    if pos.distance_squared(a.at) > reach.powi(2) || !a.visible_to(s, pos, tick) {
        return Err(if finish { "escaped" } else { "too_far" });
    }
    if !land(s, pos.cell(s.cols)) || behavior::danger_at(s, pos) || behavior::danger_at(s, a.at) {
        return Err("unsafe");
    }
    if b.vital.age < if action == Offer { 3 } else { 12 } {
        return Err("too_young");
    }
    if b.stamina < if action == Hunt { 2 } else { 1 } {
        return Err("exhausted");
    }
    match action {
        Offer if b.rations => Err("not_fodder"),
        Offer if b.carrying == 0 => Err("empty_hands"),
        Offer if !a.hungry => Err("refused"),
        Hunt if b.carrying > 0 => Err("hands_full"),
        _ => Ok(()),
    }
}
impl Town {
    pub(in crate::town) fn animal_choices(
        &self,
        s: &EcologySave,
        tick: u64,
        pos: Point,
        b: &Human,
    ) -> Vec<Intent> {
        let mut choices = vec![];
        for a in self.sight(s, tick, pos, Drive.reach()) {
            for action in [Offer, Drive, Hunt] {
                if check(s, b, pos, tick, action, a, false).is_ok() {
                    choices.push(Intent::animal(action, a, s.cols));
                }
            }
        }
        choices
    }
    pub(in crate::town) fn start_visitor_contact(
        &mut self,
        s: &EcologySave,
        tick: u64,
        id: &str,
        position: Point,
        action: Action,
        t: Target,
    ) -> &'static str {
        if self.contacts.is_none() {
            return "invalid_action";
        }
        let Some(a) = self.animal(s, tick, t) else {
            return "too_far";
        };
        let site = Access {
            cols: s.cols,
            actor: None,
            home: None,
            position,
            tick,
        };
        site.start_contact(
            s,
            &self.stores,
            self.visitors.get_mut(id).unwrap(),
            action,
            a,
        )
        .err()
        .unwrap_or("started")
    }
    pub(super) fn finish_contacts(
        &mut self,
        s: &mut EcologySave,
        tick: u64,
        players: &[Player],
        early: bool,
        signals: &mut Vec<Signal>,
    ) {
        let mut pending = Vec::new();
        let mut collect = |key, at, b: &Human| {
            if let Some(work) = b.working
                && work.ends_at == tick
                && let Some(t) = work.animal
                && early == (work.action == Hunt || matches!(t, Target::Fox(_)))
            {
                pending.push(Attempt {
                    work,
                    key,
                    at,
                    tick,
                });
            }
        };
        for (i, r) in self.residents.iter().enumerate() {
            collect(Keeper::Resident(i), r.motion.position, &r.body);
        }
        for (i, p) in players.iter().enumerate() {
            collect(
                Keeper::Visitor(i),
                Point { x: p.x, y: p.y },
                &self.visitors[&p.id],
            );
        }
        let count = self.residents.len();
        pending.sort_unstable_by_key(|p| {
            let i = match p.key {
                Keeper::Resident(i) => i,
                Keeper::Visitor(i) => count + i,
            };
            (draw(s.seed, tick, i), i)
        });
        for task in pending {
            let target = task.work.animal.unwrap();
            let animal = self.animal(s, tick, target);
            let b = match task.key {
                Keeper::Resident(i) => &mut self.residents[i].body,
                Keeper::Visitor(i) => self.visitors.get_mut(&players[i].id).unwrap(),
            };
            let result = animal.ok_or("escaped").and_then(|a| {
                check(s, b, task.at, tick, task.work.action, a, true)?;
                task.complete(s, b, a, &mut self.stock, &mut self.wildlife, signals)
            });
            let activity = task.work.action;
            // A failed pursuit still costs effort. No food changes hands on failure.
            if b.alive() {
                b.stamina = b
                    .stamina
                    .saturating_sub(if activity == Hunt { 2 } else { 1 });
                b.metabolize(if activity == Hunt { 12 } else { 3 });
                b.worked(activity);
                b.mind.feel(if result.is_ok() { 8 } else { -6 });
            }
            if result.is_err() && activity != Drive {
                signals.push(
                    Signal::new(
                        if activity == Hunt {
                            "missed"
                        } else {
                            "refused"
                        },
                        target,
                        task.at,
                    )
                    .person(task.key),
                );
            }
            b.end(tick, result.err().unwrap_or("ok"));
            if let Keeper::Resident(i) = task.key {
                let r = &mut self.residents[i];
                if let Some(o) = &mut r.outlook {
                    o.receipt(tick, activity, result.is_ok());
                }
                if !r.body.alive() {
                    r.stop(s, tick);
                } else {
                    if result.is_err() {
                        r.activity = Blocked;
                    }
                    r.reconsider = 1;
                }
            }
        }
    }
}
impl Access {
    pub(in crate::town) fn check_contact(
        self,
        s: &EcologySave,
        b: &Human,
        action: Action,
        a: Animal,
    ) -> Result<(), &'static str> {
        check(s, b, self.position, self.tick, action, a, false)
    }
    pub(in crate::town) fn start_contact(
        self,
        s: &EcologySave,
        stores: &Stores,
        b: &mut Human,
        action: Action,
        a: Animal,
    ) -> Result<(), &'static str> {
        self.check_contact(s, b, action, a)?;
        self.start(stores, b, action)?;
        b.working.as_mut().unwrap().animal = Some(a.target);
        Ok(())
    }
}

impl Attempt {
    fn complete(
        self,
        s: &mut EcologySave,
        b: &mut Human,
        a: Animal,
        stock: &mut Stock,
        wild: &mut Wildlife,
        signals: &mut Vec<Signal>,
    ) -> Result<(), &'static str> {
        let Self {
            key,
            at,
            tick,
            work,
        } = self;
        let event = |kind| Signal::new(kind, a.target, at).person(key);
        match work.action {
            Offer => {
                let accepted = match a.target {
                    Target::Livestock(id) => stock.offer(s, id, key, tick),
                    _ => wild.offer(s, a.target, key, tick),
                };
                if !accepted {
                    return Err("refused");
                }
                b.carrying -= 1;
                signals.push(event("offer"));
            }
            Drive => {
                let mut bitten = false;
                let moved = match a.target {
                    Target::Fox(id) => {
                        let damage = s.drive_fox(id, at, tick).ok_or("escaped")?;
                        if damage > 0 {
                            b.vital.health = b.vital.health.saturating_sub(damage);
                            b.mind.learn(at, tick, -75);
                            if b.vital.health == 0 {
                                b.die(s, at, tick, life::Death::Injury);
                            }
                            bitten = true;
                        }
                        true
                    }
                    Target::Livestock(id) => stock.shoo(s, id, at, tick),
                    _ => wild.shoo(s, a.target, at, tick),
                };
                if !moved {
                    return Err("escaped");
                }
                signals.push(event("drive"));
                if bitten {
                    signals.push(event("bitten"));
                }
            }
            Hunt => {
                if at.distance_squared(a.at) > 16. * 16. {
                    wild.shoo(s, a.target, at, tick);
                    return Err("escaped");
                }
                let body = wild.take_prey(s, a.target).ok_or("escaped")?;
                // A portion is one nutrient. Inedible tissue remains at the kill.
                let meal = (body.nutrients / 2)
                    .max(1)
                    .min(body.nutrients)
                    .min(b.capacity);
                deposit(s, a.at.cell(s.cols), body.nutrients - meal);
                b.carrying = meal;
                b.rations = meal > 0;
                signals.push(event("hunt"));
            }
            _ => return Err("invalid_action"),
        }
        Ok(())
    }
}
