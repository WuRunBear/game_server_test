//! A hunter finishes one activity before choosing another. Absolute deadlines
//! (including journeys already under way) survive day changes and restarts.
//! The minimum deadline and territory reservations are derived runtime indexes.
use super::{
    Body, Entity, FoxStats, Individual, LIFESPAN, Location, MOVE_COST, Pack, Predation, Quarry,
    deposit,
};
use crate::{
    ecology::{CYCLE, Ecology, EcologySave, Fox, draw},
    fauna::Wildlife,
    motion::Point,
};
use serde::{Deserialize, Serialize};

mod spatial;
use spatial::Track;
pub(super) use spatial::spatial_affect;

const CROSS: u64 = 13;
const WALK: u64 = 25;
const BURN: u64 = CYCLE / 4;
const RECOVERY: u64 = 480;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub(crate) struct HunterClock(Vec<Schedule>);

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Schedule {
    id: u64,
    ready: u64,
    burn: u64,
    birthday: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    trip: Option<Trip>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    track: Option<Track>,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Trip {
    from: usize,
    to: usize,
    start: u64,
}

fn center(i: usize, cols: usize) -> Point {
    Point {
        x: (i % cols * 100 + 50) as f64,
        y: (i / cols * 100 + 50) as f64,
    }
}

impl Trip {
    fn position(self, tick: u64, cols: usize) -> (Point, bool) {
        let elapsed = tick.saturating_sub(self.start);
        let p = center(self.from, cols).toward(center(self.to, cols), 4. * elapsed as f64);
        (p, tick >= self.start && elapsed < WALK)
    }

    fn legacy(self, id: u64, now: u64) -> bool {
        now % CYCLE >= 1000 && self.start == now / CYCLE * CYCLE + 1000 + (id % 120) * 37 % 120
    }
}

impl Schedule {
    fn new(seed: u32, now: u64, fox: Fox) -> Self {
        let roll = u64::from(draw(seed ^ 0x3925, now, fox.id as usize));
        Self {
            id: fox.id,
            ready: now + 1 + roll % (u64::from(fox.energy) + 60),
            burn: now + 1 + (roll >> 8) % BURN,
            birthday: now
                + if fox.age == 0 {
                    CYCLE
                } else {
                    1 + (roll >> 16) % CYCLE
                },
            trip: None,
            track: None,
        }
    }
    fn wake(self, now: u64) -> u64 {
        let mut next = self.ready.min(self.burn).min(self.birthday);
        if let Some(r) = self.trip
            && r.start + CROSS > now
        {
            next = next.min(r.start + CROSS);
        }
        next
    }
}

impl EcologySave {
    pub(crate) fn fox_ready_at(&self, fox: &Fox) -> Option<u64> {
        let clock = self.hunter_clock.as_ref()?;
        let index = clock.0.binary_search_by_key(&fox.id, |a| a.id).ok()?;
        Some(clock.0[index].ready)
    }

    pub(crate) fn fox_position(&self, fox: &Fox, tick: u64) -> (Point, bool) {
        self.hunter_clock
            .as_ref()
            .and_then(|c| {
                let i = c.0.binary_search_by_key(&fox.id, |a| a.id).ok()?;
                let a = c.0[i];
                if let Some(r) = a.trip {
                    Some(r.position(tick, self.cols))
                } else {
                    a.track
                        .map(|t| (t.position, t.goal.is_some() || t.pounce.is_some()))
                }
            })
            .unwrap_or((center(fox.cell, self.cols), false))
    }
}

impl Pack {
    fn release(&mut self, r: Trip) {
        self.in_transit[r.from] = false;
        self.in_transit[r.to] = false;
    }
    fn sync(&self, entity: Entity, fox: &mut Fox) {
        let body = self.world.get::<Body>(entity).unwrap();
        fox.energy = body.energy as u8;
        fox.nutrients = body.nutrients as u8;
    }
    fn retire(&mut self, s: &mut EcologySave, fox: Fox, entity: Entity, route: Option<Trip>) {
        if let Some(trip) = route {
            self.release(trip);
        }
        deposit(
            s,
            fox.cell,
            self.world.get::<Body>(entity).unwrap().nutrients,
        );
        self.occupied[fox.cell] = None;
        self.world.despawn(entity);
        s.events.fox_deaths += 1;
        if fox.age >= LIFESPAN {
            self.stats.old_age += 1;
        } else if fox.energy == 0 {
            self.stats.starved += 1;
        }
    }
}

impl Ecology {
    pub(crate) fn restore_hunters(&mut self, phase: u64) -> Result<(), String> {
        let now = self.state.day * CYCLE + phase;
        let s = &mut self.state;
        let spatial = s.spatial();
        let schedule = s.hunter_clock.get_or_insert_with(|| {
            HunterClock(
                s.foxes
                    .iter()
                    .map(|&fox| Schedule::new(s.seed, now, fox))
                    .collect(),
            )
        });
        if schedule.0.len() != s.foxes.len() {
            return Err("invalid hunter roster".into());
        }
        let pack = &mut self.fauna.pack;
        if spatial {
            pack.rebuild_mobile(&s.foxes);
        }
        pack.in_transit.fill(false);
        pack.next_event = u64::MAX;
        for (a, fox) in schedule.0.iter_mut().zip(&s.foxes) {
            if a.id != fox.id
                || !(now + 1..=now + RECOVERY).contains(&a.ready)
                || !(now + 1..=now + BURN).contains(&a.burn)
                || !(now + 1..=now + CYCLE).contains(&a.birthday)
            {
                return Err("invalid hunter clock".into());
            }
            if let Some(r) = a.trip {
                if !self
                    .terrain
                    .neighbours
                    .get(r.from)
                    .is_some_and(|n| n.contains(&r.to))
                    || (r.start > now || now - r.start >= WALK) && !r.legacy(a.id, now)
                    || a.ready != (r.start + WALK).max(now + 1)
                    || pack.in_transit[r.to]
                    || pack.in_transit[r.from]
                {
                    return Err("invalid fox journey".into());
                }
                let cell = r.position(now, s.cols).0.cell(s.cols);
                let other = if cell == r.from { r.to } else { r.from };
                if cell != fox.cell || (a.track.is_none() && self.fox_at[other].is_some()) {
                    return Err("invalid fox location".into());
                }
                pack.in_transit[r.to] = true;
                pack.in_transit[r.from] = true;
            }
            if spatial {
                let p = a.trip.map(|r| r.position(now, s.cols).0);
                let track = a.track.get_or_insert_with(|| {
                    Track::new(p.unwrap_or_else(|| center(fox.cell, s.cols)))
                });
                if !track.valid(fox.cell, s.cols, now, a.ready)
                    || p.is_some_and(|p| {
                        p != track.position || track.goal.is_some() || track.pounce.is_some()
                    })
                {
                    return Err("invalid hunter track".into());
                }
            } else if a.track.is_some() {
                return Err("unexpected hunter track".into());
            }
            pack.next_event = pack.next_event.min(a.wake(now));
        }
        Ok(())
    }

    // Town v2..v5 charged for journeys only at dawn. Preserve the original
    // position and settle a completed, still unpaid trip on the next tick.
    pub(crate) fn import_hunter_trip(
        &mut self,
        id: u64,
        from: usize,
        to: usize,
        start: u64,
        now: u64,
    ) {
        let clock = self.state.hunter_clock.as_mut().unwrap();
        let k = clock
            .0
            .binary_search_by_key(&id, |a| a.id)
            .expect("validated route");
        let a = &mut clock.0[k];
        a.trip = Some(Trip { from, to, start });
        a.track = None;
        a.ready = (start + WALK).max(now + 1);
    }

    pub(crate) fn hunters(&mut self, tick: u64, wildlife: &mut Wildlife) {
        self.town_hunters(tick, wildlife, false);
    }

    pub(crate) fn town_hunters(&mut self, tick: u64, wildlife: &mut Wildlife, adaptive: bool) {
        if tick % CYCLE == 1 {
            self.state.begin_day();
            self.fauna.pack.stats = FoxStats::default();
        }
        if self.state.spatial() {
            self.spatial_hunters(tick, wildlife, adaptive);
            return;
        }
        if tick < self.fauna.pack.next_event {
            return;
        }
        self.hunter_events(tick, wildlife);
    }

    fn hunter_events(&mut self, tick: u64, quarry: &mut impl Quarry) {
        // Persisted ID order arbitrates simultaneous arrivals. Neither Bevy's
        // storage order nor the duration of a catch-up batch participates.
        let mut clock = self.state.hunter_clock.take().expect("live hunters");
        let mut i = 0;
        while i < clock.0.len() {
            let a = clock.0[i];
            if a.ready == tick
                || a.burn == tick
                || a.birthday == tick
                || a.trip.is_some_and(|r| r.start + CROSS == tick)
            {
                if a.trip.is_some_and(|r| r.start + CROSS == tick) {
                    let r = a.trip.unwrap();
                    self.move_fox(a.id, r.from, r.to);
                }
                if !self.visit_hunter(&mut clock, tick, i, quarry) {
                    let gone = self.state.foxes.remove(i);
                    self.fox_at[gone.cell] = None;
                    clock.0.remove(i);
                    for (k, f) in self.state.foxes.iter().enumerate().skip(i) {
                        self.fox_at[f.cell] = Some(k);
                    }
                    continue;
                }
            }
            i += 1;
        }
        self.fauna.pack.next_event = clock
            .0
            .iter()
            .map(|a| a.wake(tick))
            .min()
            .unwrap_or(u64::MAX);
        self.state.hunter_clock = Some(clock);
    }

    fn visit_hunter(
        &mut self,
        clock: &mut HunterClock,
        tick: u64,
        i: usize,
        quarry: &mut impl Quarry,
    ) -> bool {
        let s = &mut self.state;
        let pack = &mut self.fauna.pack;
        let a = &mut clock.0[i];
        let f = &mut s.foxes[i];
        let entity = pack.occupied[f.cell].expect("active hunter");
        if a.birthday == tick {
            f.age += 1;
            pack.world.get_mut::<Individual>(entity).unwrap().age = f.age;
            a.birthday += CYCLE;
        }
        let mut cost = 0;
        if a.burn == tick {
            a.burn += BURN;
            cost += super::DAILY_COST / 4;
        }
        let arrived = a.ready == tick && a.trip.is_some();
        if arrived {
            pack.release(a.trip.take().unwrap());
            cost += MOVE_COST;
            s.events.fox_moves += 1;
        }
        if cost > 0 {
            let mut body = pack.world.get_mut::<Body>(entity).unwrap();
            body.energy = body.energy.saturating_sub(cost);
            f.energy = body.energy as u8;
        }
        if f.age >= LIFESPAN || f.energy == 0 {
            let gone = *f;
            pack.retire(s, gone, entity, a.trip);
            return false;
        }
        if tick < a.ready {
            return true;
        }
        let cell = f.cell;
        let diet = *pack.world.get::<Predation>(entity).unwrap();
        let prior = f.energy;
        let id = f.id;
        let jitter = u64::from(draw(s.seed ^ 0x2c3d, tick, id as usize) % 61);
        let tried = diet.feed(
            s,
            cell,
            (id, tick),
            &mut pack.world.get_mut::<Body>(entity).unwrap(),
            0,
            quarry,
        );
        if tried {
            pack.stats.hunts += 1;
            pack.sync(entity, &mut s.foxes[i]);
            // Failed hunts need recovery. A full stomach keeps the hunter
            // resting longer; every later attempt reevaluates the actual prey.
            let gain = s.foxes[i].energy - prior;
            a.ready = tick + 120 + jitter + u64::from(gain) * 10;
            return true;
        }
        if let Some((mate, cub)) = pack.try_birth(s, &self.terrain, entity, id, tick) {
            let partner = self.fox_at[pack.world.get::<Location>(mate).unwrap().0].unwrap();
            pack.sync(entity, &mut s.foxes[i]);
            pack.sync(mate, &mut s.foxes[partner]);
            a.ready = tick + RECOVERY;
            clock.0[partner].ready = tick + RECOVERY;
            self.fox_at[cub.cell] = Some(s.foxes.len());
            s.foxes.push(cub);
            clock.0.push(Schedule::new(s.seed, tick, cub));
            return true;
        }
        // Search costs time. An empty site on arrival does not let a fox
        // race without pause across the whole map.
        if !arrived {
            let (to, _) = pack.destination(s, &self.terrain, cell, tick, true, false);
            if to != cell {
                a.trip = Some(Trip {
                    from: cell,
                    to,
                    start: tick,
                });
                a.ready = tick + WALK;
                pack.in_transit[cell] = true;
                pack.in_transit[to] = true;
                return true;
            }
        }
        a.ready = tick + 120 + u64::from(prior) * 2 + jitter;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn meadow(energy: u8, prey_here: bool) -> (Ecology, usize, usize) {
        let map = Ecology::open(7, 8, 0, None).unwrap();
        let from = *map
            .terrain
            .land
            .iter()
            .find(|&&i| map.terrain.neighbours[i].len() >= 2)
            .unwrap();
        let to = map.terrain.neighbours[from][0];
        let mut s = map.state;
        s.voles.fill(0);
        s.vole_energy.fill(0);
        s.vole_nutrients.fill(0);
        for (i, c) in s.cells.iter_mut().enumerate() {
            c[3] = u8::from(i == if prey_here { from } else { to }) * 24;
            c[4] = 0;
            s.rabbit_energy[i] = u16::from(c[3]) * 30;
            s.rabbit_nutrients[i] = u16::from(c[3]) * 4;
        }
        s.foxes = vec![Fox {
            id: 1,
            cell: from,
            energy,
            nutrients: 7,
            age: 24,
        }];
        s.next_fox_id = 2;
        let mut live = Ecology::open(7, 8, 0, Some(s)).unwrap();
        live.enable_life(false, 0).unwrap();
        (live, from, to)
    }

    fn step(live: &mut Ecology, tick: u64) {
        let mut prey = live.state.wildlife.take().unwrap();
        live.hunters(tick, &mut prey);
        live.state.wildlife = Some(prey);
    }

    fn clock(live: &mut Ecology) -> &mut Schedule {
        &mut live.state.hunter_clock.as_mut().unwrap().0[0]
    }

    #[test]
    fn hunger_and_recovery_set_the_interval_between_attempts() {
        let (mut hungry, from, _) = meadow(12, true);
        let (mut full, _, _) = meadow(100, true);
        for live in [&mut hungry, &mut full] {
            clock(live).ready = 7;
            live.restore_hunters(0).unwrap();
        }
        for tick in 1..=7 {
            step(&mut hungry, tick);
            step(&mut full, tick);
        }
        assert_eq!(full.fauna.pack.stats.hunts, 0);
        assert_eq!(hungry.fauna.pack.stats.hunts, 1);
        let ready = clock(&mut hungry).ready;
        assert!((127..=467).contains(&ready));
        for tick in 8..ready {
            step(&mut hungry, tick);
        }
        assert_eq!(hungry.fauna.pack.stats.hunts, 1);
        step(&mut hungry, ready);
        assert_eq!(hungry.fauna.pack.stats.hunts, 2);
        let s = &hungry.state;
        assert_eq!(s.events.kills, s.events.deaths);
        assert_eq!(s.events.kills + u32::from(s.cells[from][3]), 24);
    }

    #[test]
    fn a_trip_spans_midnight_and_rebuilds_occupancy_from_an_intermediate_save() {
        let (mut live, from, to) = meadow(100, false);
        let a = clock(&mut live);
        a.ready = 1190;
        a.burn = 1300;
        a.birthday = 1600;
        live.restore_hunters(1189).unwrap();
        step(&mut live, 1190);
        let trip = clock(&mut live).trip.unwrap();
        assert_eq!((trip.from, trip.to), (from, to));
        live.state.day = 1;
        let json = serde_json::to_vec(&live.state).unwrap();
        let snapshot = serde_json::from_slice(&json).unwrap();
        let mut copy = Ecology::open(7, 8, 1, Some(snapshot)).unwrap();
        copy.restore_hunters(0).unwrap();
        let p = copy.state.fox_position(&copy.state.foxes[0], 1200);
        assert!(p.1);
        assert_eq!(p.0.distance_squared(center(from, 8)), 1600.);
        for tick in 1201..=1215 {
            for e in [&mut live, &mut copy] {
                step(e, tick);
                let here = if tick < 1203 { from } else { to };
                assert_eq!(e.fox_at[here], Some(0));
                assert_eq!(e.state.foxes[0].cell, here);
                assert_eq!(e.state.foxes[0].energy, if tick < 1215 { 100 } else { 98 });
                assert_eq!(e.state.events.fox_moves, u32::from(tick == 1215));
            }
            assert_eq!(
                serde_json::to_vec(&live.state).unwrap(),
                serde_json::to_vec(&copy.state).unwrap()
            );
        }
        assert_eq!(clock(&mut live).trip, None);
        assert!(!live.fauna.pack.in_transit.iter().any(|&v| v));
    }

    #[test]
    fn inconsistent_deadlines_and_distant_claims_are_rejected() {
        let (mut live, from, to) = meadow(100, false);
        clock(&mut live).ready = 0;
        assert!(live.restore_hunters(0).is_err());
        clock(&mut live).ready = 25;
        clock(&mut live).trip = Some(Trip {
            from,
            to: usize::MAX,
            start: 0,
        });
        assert!(live.restore_hunters(0).is_err());
        clock(&mut live).trip = Some(Trip {
            from,
            to,
            start: u64::MAX,
        });
        assert!(live.restore_hunters(0).is_err());
        clock(&mut live).trip = Some(Trip { from, to, start: 0 });
        assert!(live.restore_hunters(0).is_ok());
        assert!(live.restore_hunters(13).is_err());
    }

    #[test]
    fn founders_move_off_center_and_resume_the_same_path() {
        let mut world = crate::World::open("town", "town", 32, None).unwrap();
        for tick in 1..200 {
            world.step().unwrap();
            let crate::world::Scene::Landscape(l) = &world.scene else {
                unreachable!()
            };
            let live = &l.eco;
            if let Some(f) = live
                .state
                .foxes
                .iter()
                .find(|f| live.state.fox_position(f, tick).1)
            {
                let id = f.id;
                let mut previous = live.state.fox_position(f, tick).0;
                let mut moved = false;
                let snapshot =
                    serde_json::from_slice(&serde_json::to_vec(&world.save()).unwrap()).unwrap();
                let mut copy = crate::World::open("town", "town", 32, Some(snapshot)).unwrap();
                for elapsed in 1..=WALK {
                    world.step().unwrap();
                    let crate::world::Scene::Landscape(l) = &world.scene else {
                        unreachable!()
                    };
                    let s = &l.eco.state;
                    let fox = s.foxes.iter().find(|f| f.id == id).unwrap();
                    let p = s.fox_position(fox, tick + elapsed).0;
                    assert!(previous.distance_squared(p) <= 5.501 * 5.501);
                    assert_eq!(p.cell(s.cols), fox.cell);
                    moved |= previous != p && p != center(fox.cell, s.cols);
                    previous = p;
                }
                assert!(moved);
                copy.advance_empty(WALK).unwrap();
                assert!(world.save() == copy.save());
                return;
            }
        }
        panic!("no hunter made progress");
    }

    #[test]
    fn no_hunter_can_claim_a_destination_that_is_already_promised() {
        let (mut live, from, to) = meadow(100, false);
        let Some(&other) = live.terrain.neighbours[to].iter().find(|&&i| i != from) else {
            panic!("fixture needs a second approach")
        };
        let competitor = Fox {
            id: 2,
            cell: other,
            ..live.state.foxes[0]
        };
        live.fauna.pack.spawn(competitor);
        live.state.foxes.push(competitor);
        live.state.next_fox_id = 3;
        live.fox_at[other] = Some(1);
        clock(&mut live).ready = 11;
        let mut schedule = *clock(&mut live);
        schedule.id = 2;
        live.state.hunter_clock.as_mut().unwrap().0.push(schedule);
        live.restore_hunters(0).unwrap();
        for tick in 1..=11 {
            step(&mut live, tick);
        }
        assert_eq!(clock(&mut live).trip.unwrap().to, to);
        let clock = live.state.hunter_clock.as_mut().unwrap();
        assert_ne!(clock.0[1].trip.map(|r| r.to), Some(to));
        clock.0[1].trip = Some(Trip {
            from: other,
            to,
            start: 11,
        });
        clock.0[1].ready = 11 + WALK;
        assert!(live.restore_hunters(11).is_err());
    }

    #[test]
    fn breeding_debits_both_parents_and_starts_an_independent_clock() {
        let (mut live, from, to) = meadow(100, false);
        let other = live.terrain.neighbours[from][1];
        let partner = Fox {
            id: 2,
            cell: other,
            ..live.state.foxes[0]
        };
        live.fauna.pack.spawn(partner);
        live.state.foxes.push(partner);
        live.state.next_fox_id = 3;
        live.fox_at[other] = Some(1);
        let tick = (1..100)
            .find(|&t| draw(7 ^ 0x8d91, t, 1) % 100 < 25)
            .unwrap();
        let a = clock(&mut live);
        a.ready = tick;
        a.burn = 300;
        let mut b = *a;
        b.id = 2;
        b.ready = tick + 1;
        live.state.hunter_clock.as_mut().unwrap().0.push(b);
        live.restore_hunters(0).unwrap();
        for i in 1..=tick {
            step(&mut live, i);
        }
        let foxes = &live.state.foxes;
        assert_eq!(foxes.len(), 3);
        assert_eq!(foxes[2].cell, to);
        assert_eq!(foxes[2].energy, 50);
        assert_eq!(foxes[2].nutrients, 4);
        let timers = &live.state.hunter_clock.as_ref().unwrap().0;
        for k in [0, 1] {
            assert_eq!((foxes[k].energy, foxes[k].nutrients), (75, 5));
            assert_eq!(timers[k].ready, tick + RECOVERY);
        }
        assert_eq!(timers[2].birthday, tick + CYCLE);
        assert!(timers[2].ready > tick);
        assert_eq!(live.state.events.fox_births, 1);
        live.restore_hunters(tick).unwrap();
    }

    #[test]
    fn a_hunter_that_dies_in_transit_returns_its_tissue_and_frees_the_route() {
        let (mut live, from, to) = meadow(1, false);
        let a = clock(&mut live);
        a.ready = 4;
        a.burn = 20;
        live.restore_hunters(0).unwrap();
        let before = live.state.litter[to];
        for tick in 1..20 {
            step(&mut live, tick);
        }
        assert_eq!(live.state.foxes[0].cell, to);
        step(&mut live, 20);
        assert!(live.state.foxes.is_empty());
        assert_eq!(live.state.litter[to], before + 7);
        assert_eq!(live.state.events.fox_deaths, 1);
        for cell in [from, to] {
            assert!(!live.fauna.pack.in_transit[cell]);
            assert!(live.fox_at[cell].is_none());
            assert!(!live.fauna.pack.present(cell));
        }
        live.restore_hunters(20).unwrap();
    }
}
