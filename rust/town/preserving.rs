//! Outdoor drying racks. Each site holds one batch; fresh additions cannot
//! inherit an earlier batch's sunshine. Drying changes usability, not mass.
use super::*;
use crate::environment::{DEEP, sample};
use crate::terrain::{Terrain, climate};
use actions::{Access, Action::*};
use serde_json::{Value, json};

#[cfg(test)]
mod tests;

const FRAME: u16 = 4;
const WEAR_DAYS: u64 = 6;
const BATCH: u16 = 12;
const RESERVE: u16 = 12;
const SUN: u8 = 10;
const SUNRISE: u64 = 100;
const SUNSET: u64 = 900;

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Batch {
    units: u16,
    loaded: u64, // tick of actual transfer
    sun: u8,
    dried: u64, // day of completion, zero while still wet
}

#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Rack {
    frame: u16,
    built: u64,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    batch: Option<Batch>,
}

#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Counts {
    built: u64,
    weathered: u64,
    loaded: u64,
    dried: u64,
    taken: u64,
    spoiled: u64,
}

enum Loss {
    Rain,
    Decay,
    Collapse,
    Disaster,
}

#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Losses {
    rain: u64,
    decay: u64,
    collapse: u64,
    disaster: u64,
    unknown: u64,
}

impl Losses {
    fn record(&mut self, cause: Loss, amount: u16) {
        let total = match cause {
            Loss::Rain => &mut self.rain,
            Loss::Decay => &mut self.decay,
            Loss::Collapse => &mut self.collapse,
            Loss::Disaster => &mut self.disaster,
        };
        *total += u64::from(amount);
    }

    fn total(&self) -> Option<u64> {
        [
            self.rain,
            self.decay,
            self.collapse,
            self.disaster,
            self.unknown,
        ]
        .into_iter()
        .try_fold(0, u64::checked_add)
    }
}

#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Ledger {
    unloaded: u64,
    losses: Losses,
}

#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Preserving {
    // Only legacy towns have fixed rack locations. For a new settlement
    // each completed dwelling opens an empty slot, not a free frame.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sites: Option<Vec<usize>>,
    racks: Vec<Rack>,
    counts: Counts,
    // Absent only on legacy input. Explicit null is not a valid ledger.
    #[serde(default, deserialize_with = "read_ledger")]
    ledger: Option<Ledger>,
}

fn rack_sites(sites: Option<&[usize]>, cols: usize) -> impl Iterator<Item = usize> + '_ {
    original_sites(cols)
        .take(if sites.is_none() { HOMES.len() + 1 } else { 0 })
        .chain(sites.unwrap_or_default().iter().copied())
}

fn read_ledger<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Ledger>, D::Error> {
    Ledger::deserialize(d).map(Some)
}

impl Rack {
    fn stock(&self) -> u16 {
        self.batch.as_ref().map_or(0, |b| b.units)
    }
    fn ready(&self) -> u16 {
        self.batch
            .as_ref()
            .filter(|b| b.dried != 0)
            .map_or(0, |b| b.units)
    }
    fn remaining(built: u64, day: u64) -> u16 {
        let age = (day * CYCLE).saturating_sub(built) / CYCLE;
        FRAME - (age / WEAR_DAYS).min(u64::from(FRAME)) as u16
    }
    fn valid(&self, tick: u64) -> bool {
        let day = tick / CYCLE;
        if self.frame == 0 {
            return self == &Self::default();
        }
        self.built <= tick
            && self.frame == Self::remaining(self.built, day)
            && self.batch.as_ref().is_none_or(|b| {
                (1..=BATCH).contains(&b.units)
                    && (self.built..=tick).contains(&b.loaded)
                    && (b.sun == 0 || b.daylight(day) > 0)
                    && if b.dried == 0 {
                        b.sun < SUN
                    } else {
                        b.sun == SUN && b.dried <= day && b.daylight(b.dried) > 0
                    }
            })
    }
}

impl Batch {
    // The previous daylight window intersects the time spent on the rack.
    fn daylight(&self, day: u64) -> u64 {
        let Some(yesterday) = day.checked_sub(1) else {
            return 0;
        };
        let phase = self.loaded.saturating_sub(yesterday * CYCLE);
        SUNSET.saturating_sub(phase.max(SUNRISE))
    }

    fn dawn(&mut self, day: u64, rain: u8, heat: u8, weather: bool) -> Option<Loss> {
        let dawn = day * CYCLE;
        if self.loaded >= dawn {
            return None;
        }
        // Keep one loss at most per batch per day. Rain wins ties with age.
        let wet = self.dried == 0;
        let (age, interval, threshold) = if wet {
            ((dawn - self.loaded) / CYCLE, 3, 20)
        } else {
            (day - self.dried, 10, 24)
        };
        let cause = if rain >= threshold {
            Some(Loss::Rain)
        } else if age > 0 && age.is_multiple_of(interval) {
            Some(Loss::Decay)
        } else {
            None
        };
        if cause.is_some() {
            self.units -= 1;
        }
        if !wet {
            return cause;
        }
        if rain >= 20 {
            self.sun = self.sun.saturating_sub(2);
            return cause;
        }
        // The same local weather front that supplied the soil also shades
        // the rack. Evaporation is slower on wet days.
        let light = (heat + 1).saturating_sub(rain / 3);
        let gained = if weather {
            let start = dawn - CYCLE;
            let (rise, set) = crate::terrain::weather::daylight(start);
            let duration = set.saturating_sub(rise.max(self.loaded.saturating_sub(start)));
            u64::from(light) * duration / (CYCLE / 2)
        } else {
            u64::from(light) * self.daylight(day) / (SUNSET - SUNRISE)
        };
        self.sun = (self.sun + gained as u8).min(SUN);
        if self.sun == SUN {
            self.dried = day;
        }
        cause
    }
}

impl Preserving {
    // People can see today's sky and their local rain. Tomorrow's weather
    // is unknown, even if the server could compute it from the seed.
    pub(super) fn fair_weather(s: &EcologySave, site: usize, tick: u64, weather: bool) -> bool {
        if weather {
            return crate::terrain::weather::rain(s, site, tick) < 10
                && super::climate::sunlight(tick) >= 25
                && super::climate::sunlight(tick + DryFood.duration().unwrap()) >= 25;
        }
        let (_, rain, heat) = climate(s.day);
        let wet = Terrain::local_rain(s, site, s.day, rain);
        let phase = tick % CYCLE;
        phase >= SUNRISE
            && phase + DryFood.duration().unwrap() < SUNSET
            && wet < 20
            && u32::from(wet / 3) < heat
    }

    pub(super) fn new() -> Self {
        Self {
            racks: vec![Rack::default(); HOMES.len() + 1],
            ledger: Some(Ledger::default()),
            ..Self::default()
        }
    }
    pub(super) fn unsettled() -> Self {
        Self {
            sites: Some(Vec::new()),
            ledger: Some(Ledger::default()),
            ..Self::default()
        }
    }
    pub(super) fn open_site(&mut self, site: usize) {
        self.sites.as_mut().expect("dynamic rack sites").push(site);
        self.racks.push(Rack::default());
    }
    pub(super) fn sites_match(&self, yards: &[Yard]) -> bool {
        self.sites
            .as_ref()
            .is_some_and(|sites| sites.iter().copied().eq(yards.iter().map(|y| y.home)))
    }
    pub(super) fn unloaded(&self) -> u64 {
        self.ledger.as_ref().unwrap().unloaded
    }
    pub(super) fn material(&self) -> u64 {
        self.racks
            .iter()
            .map(|r| u64::from(r.frame + r.stock()))
            .sum()
    }
    pub(super) fn summary(&self) -> Value {
        let mut row = serde_json::to_value(&self.counts).unwrap();
        row["racks"] = json!(self.racks.iter().filter(|r| r.frame > 0).count());
        row["drying"] = json!(
            self.racks
                .iter()
                .map(|r| u64::from(r.stock() - r.ready()))
                .sum::<u64>()
        );
        row["ready"] = json!(self.racks.iter().map(|r| u64::from(r.ready())).sum::<u64>());
        row["unloaded"] = json!(self.unloaded());
        row["losses"] = json!(self.ledger.as_ref().unwrap().losses);
        row
    }
    pub(super) fn dawn(&mut self, s: &mut EcologySave, rain_start: Option<u64>) {
        let (_, rain, heat) = climate(s.day);
        for (site, r) in rack_sites(self.sites.as_deref(), s.cols).zip(&mut self.racks) {
            if r.frame == 0 {
                continue;
            }
            let ground = sample(s, travel::at(site, s.cols));
            let disaster = ground.burning || ground.depth > DEEP;
            let frame = if disaster {
                0
            } else {
                Rack::remaining(r.built, s.day)
            };
            let worn = r.frame - frame;
            let before = r.stock();
            let mut cause = None;
            if frame == 0 {
                cause = Some(if disaster {
                    Loss::Disaster
                } else {
                    Loss::Collapse
                });
                *r = Rack::default();
            } else {
                r.frame = frame;
                if let Some(b) = &mut r.batch {
                    let wet = b.dried == 0;
                    let rain = if let Some(start) = rain_start {
                        crate::terrain::weather::rain_since(s, site, b.loaded.max(start))
                    } else {
                        Terrain::local_rain(s, site, s.day, rain)
                    };
                    cause = b.dawn(s.day, rain, heat as u8, rain_start.is_some());
                    if b.units == 0 {
                        r.batch = None;
                    } else if wet && b.dried != 0 {
                        self.counts.dried += u64::from(b.units);
                    }
                }
            }
            let lost = before - r.stock();
            if let Some(cause) = cause {
                self.ledger.as_mut().unwrap().losses.record(cause, lost);
            }
            self.counts.weathered += u64::from(worn);
            self.counts.spoiled += u64::from(lost);
            deposit(s, site, worn + lost);
        }
    }
    pub(super) fn restore(
        &mut self,
        version: u8,
        enabled: bool,
        tick: u64,
        s: &EcologySave,
    ) -> Result<(), String> {
        if version < 13 {
            if self != &Self::default() {
                return Err("unexpected legacy drying racks".into());
            }
            *self = Self::new();
            return Ok(());
        }
        let c = &self.counts;
        if version == 13 {
            if self.ledger.is_some() {
                return Err("unexpected legacy drying ledger".into());
            }
            let mut ledger = Ledger::default();
            ledger.losses.unknown = c.spoiled;
            self.ledger = Some(ledger);
        }
        let ledger = self.ledger.as_ref().ok_or("missing drying ledger")?;
        let unloaded = ledger.unloaded;
        // Taking back a wet batch frees the rack for another load that day.
        // Only the amount left after those withdrawals is bounded by one
        // full batch per site per day. Gross loads still take at least a tick.
        let slots = self.sites.as_ref().map_or(HOMES.len() + 1, Vec::len);
        if self.sites.is_some() != (version >= 18)
            || slots > s.cells.len()
            || self.racks.len() != slots
        {
            return Err("invalid drying sites".into());
        }
        let opportunities = (s.day + 1) * slots as u64;
        if tick / CYCLE != s.day
            || !enabled && self != &Self::new()
            || self.racks.iter().any(|r| !r.valid(tick))
            || c.built > opportunities
            || c.loaded > (tick + 1).saturating_mul(slots as u64 * u64::from(BATCH))
            || unloaded > c.loaded
            || c.loaded - unloaded > opportunities * u64::from(BATCH)
            || ledger.losses.total() != Some(c.spoiled)
            || c.built == 0 && c.loaded > 0
            || c.taken > c.loaded - unloaded
            || c.spoiled > c.loaded - unloaded
            || c.dried > c.loaded - unloaded
            || c.weathered > c.built * u64::from(FRAME)
        {
            return Err("invalid drying rack or batch".into());
        }
        let frames = self.racks.iter().map(|r| u64::from(r.frame)).sum::<u64>();
        let units = self.racks.iter().map(|r| u64::from(r.stock())).sum::<u64>();
        let ready = self.racks.iter().map(|r| u64::from(r.ready())).sum::<u64>();
        if c.built * u64::from(FRAME) != frames + c.weathered
            || c.loaded - unloaded != units + c.taken + c.spoiled
            || c.dried < c.taken + ready
            || c.dried + units - ready > c.loaded - unloaded
        {
            return Err("unbalanced drying racks".into());
        }
        Ok(())
    }
}

impl Action {
    pub(in crate::town) fn preserving(self) -> bool {
        matches!(self, BuildRack | DryFood | TakeDry | UnloadRack)
    }
}

impl Stores {
    fn rack_index(&self, site: usize) -> Option<usize> {
        rack_sites(self.preserving.sites.as_deref(), self.cols()).position(|i| i == site)
    }
    fn rack_at(&self, site: usize) -> Option<&Rack> {
        self.preserving.racks.get(self.rack_index(site)?)
    }
    pub(super) fn rack_built(&self, site: usize) -> bool {
        self.rack_frame(site) > 0
    }
    pub(super) fn rack_frame(&self, site: usize) -> u16 {
        self.rack_at(site).map_or(0, |r| r.frame)
    }
    pub(super) fn rack_empty(&self, site: usize) -> bool {
        self.rack_at(site)
            .is_some_and(|r| r.frame > 0 && r.batch.is_none())
    }
    pub(super) fn rack_ready(&self, site: usize) -> u16 {
        self.rack_at(site).map_or(0, Rack::ready)
    }
    pub(super) fn rack_drying(&self, site: usize) -> u16 {
        self.rack_at(site).map_or(0, |r| r.stock() - r.ready())
    }
    pub(super) fn rack_view(&self, site: usize) -> Option<Value> {
        let r = self.rack_at(site)?;
        Some(
            json!({"frame":r.frame,"capacity":BATCH,"drying":r.stock()-r.ready(),"ready":r.ready(),
              "sun":r.batch.as_ref().map_or(0,|b|b.sun),"required":SUN}),
        )
    }
}

impl Access {
    pub(in crate::town) fn rack_site(self, stores: &Stores) -> Option<usize> {
        let distance = |i| self.position.distance_squared(travel::at(i, self.cols));
        rack_sites(stores.preserving.sites.as_deref(), self.cols)
            .filter(|&i| self.at(i))
            .min_by(|&a, &b| distance(a).total_cmp(&distance(b)))
    }
    fn batch_size(self, stores: &Stores, b: &Human) -> u16 {
        if b.carrying > 0 {
            b.carrying.min(BATCH)
        } else {
            // An overlapping depot or a neighbour's pantry cannot feed this rack.
            let site = self.rack_site(stores);
            let pantry = self.depot(stores).or(self.home);
            if pantry != site {
                return 0;
            }
            self.pantry(stores)
                .map_or(0, |(n, _)| n.saturating_sub(RESERVE).min(BATCH))
        }
    }
    pub(in crate::town) fn check_rack(
        self,
        s: &EcologySave,
        stores: &Stores,
        b: &Human,
        a: Action,
    ) -> Result<(), &'static str> {
        let i = self
            .rack_site(stores)
            .filter(|_| stores.permits_supply(a))
            .ok_or("no_rack")?;
        let ground = sample(s, travel::at(i, s.cols));
        if ground.burning || ground.depth > DEEP {
            return Err("unsafe");
        }
        match a {
            BuildRack if stores.rack_built(i) => Err("equipped"),
            BuildRack if b.rations || b.carrying < FRAME => Err("no_material"),
            DryFood | TakeDry | UnloadRack if !stores.rack_built(i) => Err("no_rack"),
            DryFood if !stores.rack_empty(i) => Err("rack_busy"),
            DryFood if self.batch_size(stores, b) == 0 => Err("no_surplus"),
            BuildRack | DryFood if b.stamina == 0 => Err("exhausted"),
            TakeDry | UnloadRack if b.carrying != 0 => Err("hands_full"),
            TakeDry if stores.rack_ready(i) == 0 => Err("not_ready"),
            UnloadRack if stores.rack_drying(i) == 0 => Err("no_wet"),
            BuildRack | DryFood | TakeDry | UnloadRack => Ok(()),
            _ => Err("invalid_action"),
        }
    }
    // Access::execute repeats the site's checks at the end of paid work.
    pub(in crate::town) fn rack(
        self,
        _s: &mut EcologySave,
        stores: &mut Stores,
        b: &mut Human,
        a: Action,
    ) -> Result<(), &'static str> {
        let j = self
            .rack_site(stores)
            .and_then(|i| stores.rack_index(i))
            .ok_or("no_rack")?;
        match a {
            BuildRack => {
                b.carrying -= FRAME;
                b.stamina -= 1;
                stores.preserving.racks[j] = Rack {
                    frame: FRAME,
                    built: self.tick,
                    batch: None,
                };
                stores.preserving.counts.built += 1;
            }
            DryFood => {
                let n = self.batch_size(stores, b);
                if b.carrying > 0 {
                    b.carrying -= n;
                    b.rations &= b.carrying > 0;
                } else {
                    *self.pantry_mut(stores) -= n;
                }
                b.stamina -= 1;
                stores.preserving.racks[j].batch = Some(Batch {
                    units: n,
                    loaded: self.tick,
                    sun: 0,
                    dried: 0,
                });
                stores.preserving.counts.loaded += u64::from(n);
            }
            TakeDry | UnloadRack => {
                let rack = &mut stores.preserving.racks[j];
                let batch = rack.batch.as_mut().ok_or("not_ready")?;
                let n = b.capacity.min(batch.units);
                b.carrying = n;
                b.rations = true;
                batch.units -= n;
                if batch.units == 0 {
                    rack.batch = None;
                }
                if a == TakeDry {
                    stores.preserving.counts.taken += u64::from(n);
                } else {
                    stores.preserving.ledger.as_mut().unwrap().unloaded += u64::from(n);
                }
            }
            _ => unreachable!(),
        }
        Ok(())
    }
}
