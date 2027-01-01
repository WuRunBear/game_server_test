//! Stable identities and observations shared by creatures and their controllers.
//! A location is never an identity. Creature numbers belong to their roster.
use crate::{
    ecology::{CYCLE, MAX_SAFE},
    motion::Point,
};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub(crate) enum Target {
    Livestock(u64),
    Fox(u64),
    Rabbit(u64),
    Vole(u64),
}

impl From<Target> for String {
    fn from(t: Target) -> Self {
        match t {
            Target::Livestock(i) => format!("livestock-{i}"),
            Target::Fox(i) => format!("fox-{i}"),
            Target::Rabbit(i) => format!("rabbit-{i}"),
            Target::Vole(i) => format!("vole-{i}"),
        }
    }
}
impl TryFrom<String> for Target {
    type Error = &'static str;
    fn try_from(v: String) -> Result<Self, Self::Error> {
        let error = "invalid animal";
        let (kind, id) = v.split_once('-').ok_or(error)?;
        let n = id.parse().map_err(|_| error)?;
        if !(1..MAX_SAFE).contains(&n) || id != n.to_string() {
            return Err(error);
        }
        Ok(match kind {
            "livestock" => Self::Livestock(n),
            "fox" => Self::Fox(n),
            "rabbit" => Self::Rabbit(n),
            "vole" => Self::Vole(n),
            _ => return Err(error),
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Keeper {
    Resident(usize),
    Visitor(usize),
}
impl Keeper {
    pub(crate) fn public(self) -> Option<String> {
        match self {
            Self::Resident(i) => Some(format!("resident-{}", i + 1)),
            Self::Visitor(_) => None,
        }
    }
    pub(crate) fn valid(self, residents: usize, visitors: usize) -> bool {
        match self {
            Self::Resident(i) => i < residents,
            Self::Visitor(i) => i < visitors,
        }
    }
}

// Memory belongs to the animal. A new feeder competes with an existing bond.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Bond {
    key: Option<Keeper>,
    last: u64,
    value: u8,
}
impl Bond {
    pub(crate) fn trust(&self, tick: u64) -> u8 {
        self.value
            .saturating_sub(((tick.saturating_sub(self.last) / CYCLE) * 8).min(100) as u8)
    }
    pub(crate) fn friend(&self, tick: u64) -> Option<Keeper> {
        self.key.filter(|_| self.trust(tick) > 0)
    }
    pub(crate) fn reward(&mut self, key: Keeper, tick: u64) {
        let trust = self.trust(tick);
        if trust > 30 && self.key != Some(key) {
            self.value = trust - 30;
        } else {
            self.value = if self.key == Some(key) {
                (trust + 30).min(100)
            } else {
                30
            };
            self.key = Some(key);
        }
        self.last = tick;
    }
    pub(crate) fn scare(&mut self, tick: u64) {
        self.value = self.trust(tick).saturating_sub(60);
        if self.value == 0 {
            self.key = None;
        }
        self.last = tick;
    }
    pub(crate) fn valid(&self, tick: u64, residents: usize, visitors: usize) -> bool {
        self.last <= tick
            && self.value <= 100
            && self.key.is_some() == (self.value > 0)
            && self.key.is_none_or(|k| k.valid(residents, visitors))
    }
}
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Person {
    pub key: Keeper,
    pub at: Point,
    pub home: Option<usize>,
    pub offering: Option<Target>,
}
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Animal {
    pub target: Target,
    pub at: Point,
    pub moving: bool,
    pub hungry: bool,
    pub trust: u8,
    pub friend: Option<Keeper>,
    pub poultry: bool,
}
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Signal {
    pub kind: &'static str,
    pub target: Target,
    pub at: Point,
    pub person: Option<Keeper>,
    pub other: Option<Target>,
}
impl Signal {
    pub(crate) fn new(kind: &'static str, target: Target, at: Point) -> Self {
        Self {
            kind,
            target,
            at,
            person: None,
            other: None,
        }
    }
    pub(crate) fn person(mut self, key: Keeper) -> Self {
        self.person = Some(key);
        self
    }
    pub(crate) fn other(mut self, t: Target) -> Self {
        self.other = Some(t);
        self
    }
}
