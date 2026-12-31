//! A day is a sequence of individually compressed square blocks followed by
//! compressed metadata and its byte offset. A lookup inflates only nearby
//! blocks. Resident biographies skip the map entirely.
use super::events::Facts;
use flate2::{Compression, read::GzDecoder, write::GzEncoder};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    fs::File,
    io::{self, Read, Seek, SeekFrom, Write},
};
use world_runtime::{TOWN_RADIUS, World, ecology::CYCLE};

const WIDTH: usize = 1600;
const MAX_BLOCK: u64 = 64 << 20;

#[derive(Serialize, Deserialize)]
pub(super) struct Record {
    version: u8,
    id: String,
    pub tick: u64,
    pub state: Value,
    pub facts: Facts,
    pub events: Vec<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    atlas: Option<Value>,
    offsets: Vec<u64>,
}

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "invalid town day")
}

fn pack(file: &mut File, data: &impl Serialize) -> io::Result<()> {
    let mut writer = GzEncoder::new(file, Compression::fast());
    writer.write_all(&serde_json::to_vec(data)?)?;
    writer.finish()?;
    Ok(())
}

fn unpack<T: serde::de::DeserializeOwned>(file: &mut File, start: u64, end: u64) -> io::Result<T> {
    file.seek(SeekFrom::Start(start))?;
    let limit = end.checked_sub(start).ok_or_else(invalid)?;
    let mut decoder = GzDecoder::new(file.take(limit)).take(MAX_BLOCK + 1);
    let mut bytes = Vec::new();
    decoder.read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_BLOCK {
        return Err(invalid());
    }
    Ok(serde_json::from_slice(&bytes)?)
}

impl Record {
    pub fn size(&self) -> usize {
        self.state["size"].as_u64().unwrap_or(0) as usize
    }

    pub fn write(file: &mut File, world: &World, previous: Option<&Self>) -> io::Result<()> {
        let size = world.ecology().ok_or_else(invalid)?.cols * 100;
        let mut record = Self {
            id: world.id().to_owned(),
            tick: world.tick(),
            version: 1,
            state: Value::Null,
            facts: Facts::default(),
            events: vec![],
            atlas: world.town_atlas(true),
            offsets: vec![0],
        };
        // Include coordinates exactly on the far edge without a duplicate block.
        for y in (0..size).step_by(WIDTH) {
            for x in (0..size).step_by(WIDTH) {
                let mut block = world.town_history_block(x, y, WIDTH).ok_or_else(invalid)?;
                if record.state.is_null() {
                    record.state = block["game"]["state"].take();
                }
                let entities = block["entities"].as_array().ok_or_else(invalid)?;
                record.facts.collect(entities);
                // Write only public entities. No player list, credentials or
                // private inventory fields can reach the history file.
                pack(file, entities)?;
                record.offsets.push(file.stream_position()?);
            }
        }
        record.describe(previous);
        let start = file.stream_position()?;
        pack(file, &record)?;
        file.write_all(&start.to_le_bytes())
    }

    pub fn read(file: &mut File, id: &str, day: u64) -> io::Result<Self> {
        let end = file.seek(SeekFrom::End(-8))?;
        let mut start = [0; 8];
        file.read_exact(&mut start)?;
        let start = u64::from_le_bytes(start);
        let record: Self = unpack(file, start, end)?;
        if record.version != 1
            || record.id != id
            || record.tick / CYCLE != day
            || record.state["day"] != day
            || !(800..=12800).contains(&record.size())
            || record.offsets.len() != record.size().div_ceil(WIDTH).pow(2) + 1
            || record.offsets.first() != Some(&0)
            || record.offsets.last() != Some(&start)
            || record.offsets.windows(2).any(|a| a[0] >= a[1])
        {
            return Err(invalid());
        }
        Ok(record)
    }

    pub fn view(self, file: &mut File, x: f64, y: f64) -> io::Result<Option<Value>> {
        let size = self.size() as f64;
        if !(0.0..=size).contains(&x) || !(0.0..=size).contains(&y) {
            return Ok(None);
        }
        let side = self.size().div_ceil(WIDTH);
        let index = |v: f64| ((v / WIDTH as f64) as usize).min(side - 1);
        let nearby = |e: &Value| {
            let Some(u) = e["x"].as_f64() else {
                return false;
            };
            let Some(v) = e["y"].as_f64() else {
                return false;
            };
            (x - u).hypot(y - v) <= TOWN_RADIUS
        };
        let mut entities = Vec::new();
        for row in index(y - TOWN_RADIUS)..=index(y + TOWN_RADIUS) {
            for col in index(x - TOWN_RADIUS)..=index(x + TOWN_RADIUS) {
                let i = row * side + col;
                let block: Vec<Value> = unpack(file, self.offsets[i], self.offsets[i + 1])?;
                for mut e in block.into_iter().filter(&nearby) {
                    if let Some(organisms) = e.get_mut("organisms").and_then(Value::as_array_mut) {
                        organisms.retain(&nearby);
                    }
                    entities.push(e);
                }
            }
        }
        let mut frame = json!({"snapshot":{"worldId":self.id,"tick":self.tick,"onlineCount":0,"players":[],
            "game":{"id":"town"}}});
        frame["snapshot"]["entities"] = Value::Array(entities);
        frame["snapshot"]["game"]["state"] = self.state;
        frame["events"] = Value::Array(self.events);
        if let Some(atlas) = self.atlas {
            frame["atlas"] = atlas;
        }
        Ok(Some(frame))
    }
}
