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

fn sites() -> impl Iterator<Item = usize> {
    HOMES.into_iter().chain([COMMON])
}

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

#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Preserving {
    racks: Vec<Rack>,
    counts: Counts,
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

    fn dawn(&mut self, day: u64, rain: u8, heat: u8) {
        let dawn = day * CYCLE;
        if self.loaded >= dawn {
            return;
        }
        if self.dried != 0 {
            if rain >= 24 || (day - self.dried).is_multiple_of(10) {
                self.units -= 1;
            }
            return;
        }
        // Only daylight after loading counts. A late delivery can get
        // rained on overnight but cannot claim the previous afternoon.
        let age = (dawn - self.loaded) / CYCLE;
        if rain >= 20 || age > 0 && age.is_multiple_of(3) {
            self.units -= 1;
        }
        if rain >= 20 {
            self.sun = self.sun.saturating_sub(2);
            return;
        }
        // The same local weather front that supplied the soil also shades
        // the rack. Evaporation is slower on wet days.
        let light = (heat + 1).saturating_sub(rain / 3);
        let gained = u64::from(light) * self.daylight(day) / (SUNSET - SUNRISE);
        self.sun = (self.sun + gained as u8).min(SUN);
        if self.sun == SUN {
            self.dried = day;
        }
    }
}

impl Preserving {
    // People can see today's sky and their local rain. Tomorrow's weather
    // is unknown, even if the server could compute it from the seed.
    pub(super) fn fair_weather(s: &EcologySave, site: usize, tick: u64) -> bool {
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
            ..Self::default()
        }
    }
    fn at(&self, site: usize) -> Option<&Rack> {
        self.racks.get(sites().position(|i| i == site)?)
    }
    pub(super) fn built(&self, site: usize) -> bool {
        self.at(site).is_some_and(|r| r.frame > 0)
    }
    pub(super) fn empty(&self, site: usize) -> bool {
        self.at(site)
            .is_some_and(|r| r.frame > 0 && r.batch.is_none())
    }
    pub(super) fn ready(&self, site: usize) -> u16 {
        self.at(site).map_or(0, Rack::ready)
    }
    pub(super) fn material(&self) -> u64 {
        self.racks
            .iter()
            .map(|r| u64::from(r.frame + r.stock()))
            .sum()
    }
    pub(super) fn view(&self, site: usize) -> Option<Value> {
        let r = self.at(site)?;
        Some(
            json!({"frame":r.frame,"capacity":BATCH,"drying":r.stock()-r.ready(),"ready":r.ready(),
              "sun":r.batch.as_ref().map_or(0,|b|b.sun),"required":SUN}),
        )
    }
    pub(super) fn summary(&self) -> Value {
        let mut row = serde_json::to_value(&self.counts).unwrap();
        row["racks"] = json!(self.racks.iter().filter(|r| r.frame > 0).count());
        row["drying"] = json!(
            self.racks
                .iter()
                .map(|r| r.stock() - r.ready())
                .sum::<u16>()
        );
        row["ready"] = json!(self.racks.iter().map(Rack::ready).sum::<u16>());
        row
    }
    pub(super) fn dawn(&mut self, s: &mut EcologySave) {
        let (_, rain, heat) = climate(s.day);
        for (site, r) in sites().zip(&mut self.racks) {
            if r.frame == 0 {
                continue;
            }
            let ground = sample(s, travel::center(site));
            let frame = if ground.burning || ground.depth > DEEP {
                0
            } else {
                Rack::remaining(r.built, s.day)
            };
            let worn = r.frame - frame;
            let before = r.stock();
            if frame == 0 {
                *r = Rack::default();
            } else {
                r.frame = frame;
                if let Some(b) = &mut r.batch {
                    let wet = b.dried == 0;
                    b.dawn(s.day, Terrain::local_rain(s, site, s.day, rain), heat as u8);
                    if b.units == 0 {
                        r.batch = None;
                    } else if wet && b.dried != 0 {
                        self.counts.dried += u64::from(b.units);
                    }
                }
            }
            let lost = before - r.stock();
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
        // A site cannot be rebuilt or cleared of a wet batch more than
        // once in a day. Reject impossible counters even if they net to zero.
        let opportunities = (s.day + 1) * (HOMES.len() as u64 + 1);
        if tick / CYCLE != s.day
            || self.racks.len() != HOMES.len() + 1
            || !enabled && self != &Self::new()
            || self.racks.iter().any(|r| !r.valid(tick))
            || c.built > opportunities
            || c.loaded > opportunities * u64::from(BATCH)
            || c.built == 0 && c.loaded > 0
            || c.taken > c.loaded
            || c.spoiled > c.loaded
            || c.dried > c.loaded
            || c.weathered > c.built * u64::from(FRAME)
        {
            return Err("invalid drying rack or batch".into());
        }
        let frames = self.racks.iter().map(|r| u64::from(r.frame)).sum::<u64>();
        let units = self.racks.iter().map(|r| u64::from(r.stock())).sum::<u64>();
        let ready = self.racks.iter().map(|r| u64::from(r.ready())).sum::<u64>();
        if c.built * u64::from(FRAME) != frames + c.weathered
            || c.loaded != units + c.taken + c.spoiled
            || c.dried < c.taken + ready
            || c.dried + units - ready > c.loaded
        {
            return Err("unbalanced drying racks".into());
        }
        Ok(())
    }
}

impl Action {
    pub(in crate::town) fn preserving(self) -> bool {
        matches!(self, BuildRack | DryFood | TakeDry)
    }
}

impl Access {
    pub(in crate::town) fn rack_site(self) -> Option<usize> {
        sites().find(|&i| self.at(i))
    }
    fn batch_size(self, stores: &Stores, b: &Human) -> u16 {
        if b.carrying > 0 {
            b.carrying.min(BATCH)
        } else {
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
            .rack_site()
            .filter(|_| stores.preserve_enabled())
            .ok_or("no_rack")?;
        let ground = sample(s, travel::center(i));
        if ground.burning || ground.depth > DEEP {
            return Err("unsafe");
        }
        let p = &stores.preserving;
        match a {
            BuildRack if p.built(i) => Err("equipped"),
            BuildRack if b.rations || b.carrying < FRAME => Err("no_material"),
            DryFood | TakeDry if !p.built(i) => Err("no_rack"),
            DryFood if !p.empty(i) => Err("rack_busy"),
            DryFood if self.batch_size(stores, b) == 0 => Err("no_surplus"),
            BuildRack | DryFood if b.stamina == 0 => Err("exhausted"),
            TakeDry if b.carrying != 0 => Err("hands_full"),
            TakeDry if p.ready(i) == 0 => Err("not_ready"),
            BuildRack | DryFood | TakeDry => Ok(()),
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
        let j = sites().position(|i| self.at(i)).ok_or("no_rack")?;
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
            TakeDry => {
                let rack = &mut stores.preserving.racks[j];
                let batch = rack.batch.as_mut().ok_or("not_ready")?;
                let n = b.capacity.min(batch.units);
                b.carrying = n;
                b.rations = true;
                batch.units -= n;
                if batch.units == 0 {
                    rack.batch = None;
                }
                stores.preserving.counts.taken += u64::from(n);
            }
            _ => unreachable!(),
        }
        Ok(())
    }
}
