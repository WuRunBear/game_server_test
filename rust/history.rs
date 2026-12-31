//! One immutable public map per town day. The world lock also owns these files.
//! Daily snapshots are staged before a checkpoint and committed only once the
//! main save covers them. Uncommitted future days after a crash are ignored.
mod events;
mod map;
#[cfg(test)]
mod tests;

use map::Record;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs::{self, File},
    io,
    path::{Path, PathBuf},
    sync::{Arc, RwLock},
};
use world_runtime::{World, WorldSave, ecology::CYCLE};

#[derive(Clone)]
pub struct History {
    id: String,
    root: PathBuf,
    days: Arc<RwLock<BTreeMap<u64, Entry>>>,
}

#[derive(Clone, Copy)]
enum Entry {
    Draft,
    Sealed,
}

fn error(reason: impl ToString) -> String {
    format!("town history: {}", reason.to_string())
}

impl History {
    pub fn new(save: &Path, id: &str) -> Self {
        Self {
            id: id.into(),
            root: save.with_extension("history"),
            days: Arc::default(),
        }
    }

    fn path(&self, day: u64, entry: Entry) -> PathBuf {
        let ext = match entry {
            Entry::Draft => "draft",
            Entry::Sealed => "day",
        };
        self.root.join(format!("{day}.{ext}"))
    }

    fn open(&self, day: u64) -> io::Result<Option<File>> {
        let days = self.days.read().unwrap();
        days.get(&day)
            .map(|&entry| File::open(self.path(day, entry)))
            .transpose()
    }

    /// Read the existing prefix before offline time advances. A legacy town
    /// starts at its first available tick. We cannot reconstruct earlier days.
    pub fn resume(&self, world: &mut World, saved: bool, ticks: u64) -> Result<(), String> {
        if world.game() != "town" {
            return world.advance_empty(ticks);
        }
        let day = world.tick() / CYCLE;
        fs::create_dir_all(&self.root).map_err(error)?;
        let mut index = BTreeMap::new();
        for file in fs::read_dir(&self.root).map_err(error)? {
            let path = file.map_err(error)?.path();
            let entry = match path.extension().and_then(|s| s.to_str()) {
                Some("draft") => Entry::Draft,
                Some("day") => Entry::Sealed,
                _ => continue,
            };
            let d = path
                .file_stem()
                .and_then(|v| v.to_str()?.parse::<u64>().ok())
                .ok_or_else(|| error("invalid date"))?;
            if !saved || d > day {
                if matches!(entry, Entry::Sealed) {
                    return Err(error("committed dates exceed the world save"));
                }
                continue;
            }
            if index.insert(d, entry).is_some() {
                return Err(error("duplicate date"));
            }
        }
        if let Some((&last, &entry)) = index.last_key_value() {
            let mut file = File::open(self.path(last, entry)).map_err(error)?;
            let record = Record::read(&mut file, &self.id, last).map_err(error)?;
            if record.tick > world.tick() || record.size() != world.ecology().unwrap().cols * 100 {
                return Err(error("archive belongs to a different clock or town"));
            }
        }
        *self.days.write().unwrap() = index;
        if saved {
            self.commit(world.tick())?;
        }
        self.record(world)?;
        let mut left = ticks;
        while left > 0 {
            let n = left.min(CYCLE - world.tick() % CYCLE);
            world.advance_empty(n)?;
            left -= n;
            if world.tick().is_multiple_of(CYCLE) {
                self.record(world)?;
            }
        }
        Ok(())
    }

    /// Called on a blocking worker, never on the network task. Reopening the
    /// owned snapshot builds the spatial indexes without sharing mutable ECS state.
    pub fn capture(&self, snapshot: WorldSave, cols: usize) -> Result<(), String> {
        let world = World::open(&self.id, "town", cols, Some(snapshot)).map_err(error)?;
        self.record(&world)
    }

    fn record(&self, world: &World) -> Result<(), String> {
        let day = world.tick() / CYCLE;
        if self.days.read().unwrap().contains_key(&day) {
            return Ok(());
        }
        let previous = if let Some(prev) = day.checked_sub(1)
            && let Some(mut file) = self.open(prev).map_err(error)?
        {
            Some(Record::read(&mut file, &self.id, prev).map_err(error)?)
        } else {
            None
        };
        let tmp = self.root.join(format!("{}.tmp", std::process::id()));
        let mut file = File::create(&tmp).map_err(error)?;
        Record::write(&mut file, world, previous.as_ref()).map_err(error)?;
        file.sync_all().map_err(error)?;
        drop(file);
        fs::rename(tmp, self.path(day, Entry::Draft)).map_err(error)?;
        #[cfg(unix)]
        File::open(&self.root)
            .and_then(|f| f.sync_all())
            .map_err(error)?;
        self.days.write().unwrap().insert(day, Entry::Draft);
        Ok(())
    }

    pub fn commit(&self, tick: u64) -> Result<(), String> {
        let mut index = self.days.write().unwrap();
        for (&day, entry) in index.range_mut(..=tick / CYCLE) {
            if matches!(entry, Entry::Sealed) {
                continue;
            }
            fs::rename(self.path(day, *entry), self.path(day, Entry::Sealed)).map_err(error)?;
            *entry = Entry::Sealed;
        }
        Ok(())
    }

    pub fn query(&self, path: &str) -> io::Result<Option<Value>> {
        let parts: Vec<_> = path.split('/').collect();
        match parts.as_slice() {
            ["", "history"] => {
                let days = self.days.read().unwrap();
                let dates: Vec<_> = days.keys().copied().collect();
                Ok(Some(
                    json!({"worldId":self.id,"firstDay":dates.first(),"lastDay":dates.last(),"days":dates}),
                ))
            }
            ["", "history", "day", day, x, y] => {
                let (Ok(day), Ok(x), Ok(y)) =
                    (day.parse::<u64>(), x.parse::<f64>(), y.parse::<f64>())
                else {
                    return Ok(None);
                };
                let Some(mut file) = self.open(day)? else {
                    return Ok(None);
                };
                Record::read(&mut file, &self.id, day)?.view(&mut file, x, y)
            }
            ["", "history", "life", id]
                if id
                    .strip_prefix("resident-")
                    .is_some_and(|v| v.parse::<u64>().is_ok()) =>
            {
                let days: Vec<_> = self.days.read().unwrap().keys().copied().collect();
                let mut events = vec![];
                for day in days {
                    let Some(mut file) = self.open(day)? else {
                        continue;
                    };
                    let record = Record::read(&mut file, &self.id, day)?;
                    if record.life(id, &mut events) {
                        break;
                    }
                }
                Ok(
                    (!events.is_empty())
                        .then(|| json!({"id":id,"worldId":self.id,"events":events})),
                )
            }
            _ => Ok(None),
        }
    }
}
