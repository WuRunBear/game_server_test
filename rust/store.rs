use std::sync::atomic::{AtomicU64, Ordering};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};
use world_runtime::{World, WorldSave, identifier};

pub const TICK_MS: u64 = 50;
const MAX_OFFLINE_MS: u64 = 86_400_000;
pub const TICK_RANGE: std::ops::RangeInclusive<u64> = 4..=72_000;

pub struct Store {
    pub history: crate::history::History,
    id: String,
    file: PathBuf,
    _lock: File,
    last_saved: AtomicU64,
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

impl Store {
    pub fn acquire(dir: &Path, id: &str) -> Result<Self, String> {
        if !identifier(id) || dir.as_os_str().is_empty() {
            return Err("invalid world ID or directory".into());
        }
        #[cfg(windows)]
        {
            let name = id.to_ascii_uppercase();
            if matches!(name.as_str(), "CON" | "PRN" | "AUX" | "NUL")
                || (name.len() == 4
                    && (name.starts_with("COM") || name.starts_with("LPT"))
                    && matches!(name.as_bytes()[3], b'1'..=b'9'))
            {
                return Err("reserved device name".into());
            }
        }
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        let file = dir.join(format!("{id}.json"));
        let lock = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(file.with_extension("lock"))
            .map_err(|e| e.to_string())?;
        lock.try_lock()
            .map_err(|e| format!("cannot lock world {id}: {e}"))?;
        Ok(Self {
            history: crate::history::History::new(&file, id),
            id: id.into(),
            file,
            _lock: lock,
            last_saved: AtomicU64::new(0),
        })
    }

    #[cfg(test)]
    pub fn load(&self, game: &str, cols: usize, now: u64) -> Result<World, String> {
        self.resume(game, cols, now, TICK_MS)
            .map(|(world, _)| world)
    }

    /// Return the world and the elapsed part of its next tick in the new cadence.
    /// The old cadence applies to the entire interval when the host was down.
    pub fn resume(
        &self,
        game: &str,
        cols: usize,
        now: u64,
        tick_ms: u64,
    ) -> Result<(World, u64), String> {
        if !TICK_RANGE.contains(&tick_ms) {
            return Err("WORLD_TICK_MS must be an integer in 4..=72000".into());
        }
        let bytes = match fs::read(&self.file) {
            Ok(b) => b,
            Err(e)
                if e.kind() == io::ErrorKind::NotFound
                    && fs::symlink_metadata(&self.file)
                        .is_err_and(|e| e.kind() == io::ErrorKind::NotFound) =>
            {
                let mut world = World::open(&self.id, game, cols, None)?;
                self.history.resume(&mut world, false, 0)?;
                return Ok((world, 0));
            }
            Err(e) => return Err(format!("cannot read world: {e}")),
        };
        let saved: WorldSave = serde_json::from_slice(&bytes).map_err(|e| {
            format!(
                "invalid world save at line {}, column {}",
                e.line(),
                e.column()
            )
        })?;
        let old_tick_ms = saved.tick_ms.unwrap_or(TICK_MS);
        if !TICK_RANGE.contains(&old_tick_ms) {
            return Err("invalid saved tick duration".into());
        }
        let elapsed = now
            .saturating_sub(saved.saved_at_ms.unwrap_or(now))
            .min(MAX_OFFLINE_MS)
            .min((MAX_OFFLINE_MS / TICK_MS) * old_tick_ms);
        self.last_saved
            .fetch_max(saved.saved_at_ms.unwrap_or(0), Ordering::Relaxed);
        let offset = saved.tick_offset_ms.unwrap_or_default();
        let mut world = World::open(&self.id, game, cols, Some(saved))?;
        let total = elapsed + offset;
        self.history.resume(&mut world, true, total / old_tick_ms)?;
        Ok((world, (total % old_tick_ms) * tick_ms / old_tick_ms))
    }

    pub fn write(&self, mut snapshot: WorldSave, now: u64) -> Result<(), String> {
        if snapshot.id() != self.id {
            return Err("cannot write another world".into());
        }
        if snapshot.durable_clock() {
            snapshot.saved_at_ms = Some(now.max(self.last_saved.fetch_max(now, Ordering::Relaxed)));
        }
        let bytes = serde_json::to_vec(&snapshot).map_err(|e| e.to_string())?;
        let tmp = self
            .file
            .with_extension(format!("{}.{}.tmp", std::process::id(), now));
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|e| e.to_string())?;
        let result = (|| -> io::Result<()> {
            f.write_all(&bytes)?;
            f.sync_all()?;
            drop(f);
            fs::rename(&tmp, &self.file)?;
            #[cfg(unix)]
            File::open(self.file.parent().unwrap())?.sync_all()?;
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(tmp);
        }
        result.map_err(|e| format!("failed to persist world: {e}"))?;
        self.history.commit(snapshot.tick())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diagonal_movement_preserves_exact_coordinates_across_disk_restart() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::acquire(dir.path(), "walk").unwrap();
        let mut world = store.load("wilds", 32, 0).unwrap();
        let (id, _) = world.connect(None).unwrap();
        // This y-coordinate from the foraging trial used to drift by one ULP.
        let y = 1846.2692644263334;
        for seq in 1..=150 {
            assert!(world.movement(&id, seq, 1800., y, true));
            world.step().unwrap();
        }
        assert_eq!(world.project(&id).unwrap().0["players"][0]["y"], y);
        world.disconnect(&id);
        store.write(world.save(), 100).unwrap();
        let resumed = store.load("wilds", 32, 100).unwrap();
        assert!(world.save() == resumed.save());
    }

    #[test]
    fn exclusive_and_fail_closed() {
        let dir = tempfile::tempdir().unwrap();
        assert!(Store::acquire(dir.path(), "../x").is_err());
        let store = Store::acquire(dir.path(), "a").unwrap();
        assert!(Store::acquire(dir.path(), "a").is_err());
        let world = store.load("wilds", 8, 0).unwrap();
        store.write(world.save(), 0).unwrap();
        assert!(store.load("wilds", 9, 0).is_err());
        assert!(store.load("outpost", 32, 0).is_err());
        assert_eq!(store.load("wilds", 8, 60_049).unwrap().tick(), 1200);
        assert_eq!(
            store.load("wilds", 8, 2 * MAX_OFFLINE_MS).unwrap().tick(),
            MAX_OFFLINE_MS / TICK_MS
        );
        store.write(world.save(), 100).unwrap();
        assert_eq!(store.load("wilds", 8, 1).unwrap().tick(), 0);
        fs::write(&store.file, b"{").unwrap();
        assert!(store.load("wilds", 8, 100).is_err());
        assert_eq!(fs::read(&store.file).unwrap(), b"{");
        drop(store);
        Store::acquire(dir.path(), "a").unwrap();
    }
}
