//! Follow one plant in the founding town. These are observation times
//! and visible identities only. No action changes the world for the trial.
use serde_json::Value;
use std::fs;
use world_runtime::{World, ecology::CYCLE};

#[path = "pasture/recording.rs"]
mod recording;
use recording::{PATCH, SHOOT, WATCH};

struct Sample {
    tick: u64,
    biomass: u64,
    distance: f64,
    animal: Value,
}

fn trial() -> Result<(Vec<Sample>, Value), String> {
    let mut town = World::open("town", "town", 32, None)?;
    town.advance_empty(WATCH[0].0)?;
    let (id, _) = town.connect(None)?;
    let bytes = serde_json::to_vec(&town.save()).map_err(|e| e.to_string())?;
    let saved = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    let mut resumed = World::open("town", "town", 32, Some(saved))?;

    let replay = recording::record(&mut town, &id)?;
    let point = &replay["shoot"];
    let mut samples = Vec::new();
    for frame in replay["frames"].as_array().unwrap() {
        let tick = frame["tick"].as_u64().unwrap();
        for a in frame["animals"].as_array().unwrap() {
            if WATCH.contains(&(tick, a["id"].as_str().unwrap())) {
                let delta = |k: &str| a[k].as_f64().unwrap() - point[k].as_f64().unwrap();
                samples.push(Sample {
                    tick,
                    biomass: frame["biomass"].as_u64().unwrap(),
                    distance: delta("x").hypot(delta("y")),
                    animal: a.clone(),
                });
            }
        }
    }
    town.disconnect(&id);
    while town.tick() < CYCLE {
        town.step()?;
    }
    resumed.advance_empty(CYCLE - resumed.tick())?;
    if town.save() != resumed.save() {
        return Err("同株取食的逐帧运行与途中重启结果不一致".into());
    }
    Ok((samples, replay))
}

pub fn run() -> Result<(), Box<dyn std::error::Error>> {
    let (samples, replay) = trial()?;
    println!("小镇首日，观察 {PATCH} 的草株 {SHOOT}。距离按草株原坐标计算。");
    for sample in samples {
        let a = sample.animal;
        let species = match a["species"].as_str().or(a["kind"].as_str()) {
            Some("sheep") => "羊",
            Some("chicken") => "鸡",
            Some("rabbit") => "野兔",
            Some("vole") => "田鼠",
            _ => "动物",
        };
        print!(
            "第 {} 步  草株组织 {}  {species} {}  距离 {:.2}  能量 {}",
            sample.tick,
            sample.biomass,
            a["id"].as_str().unwrap(),
            sample.distance,
            a["energy"]
        );
        if a["kind"] == "livestock" {
            print!("  胃中 {}/{}", a["eaten"], a["ration"]);
        }
        let activity = match a["activity"].as_str().unwrap() {
            _ if a["shootId"] == SHOOT => "正走向该草株",
            "grazing" => "采食",
            "hungry" => "未饱",
            other => other,
        };
        println!("  {activity}");
    }
    println!("逐帧运行与途中重启补算到次日的完整存档一致。");
    let page = recording::page(&replay);
    fs::create_dir_all("build")?;
    fs::write("build/pasture.html", page)?;
    println!("在浏览器打开 build/pasture.html 可逐步查看这株草的变化。");
    Ok(())
}

#[test]
fn farm_and_wild_animals_consume_the_same_shoot_in_arrival_order() {
    let (samples, replay) = trial().unwrap();
    let frames = replay["frames"].as_array().unwrap();
    assert_eq!(frames.len(), WATCH.last().unwrap().0 as usize);
    assert_eq!(replay["shoot"]["id"], SHOOT);
    for (k, frame) in frames.iter().enumerate() {
        assert_eq!(frame["tick"], k + 1);
        assert_eq!(frame["animals"].as_array().unwrap().len(), 9);
    }
    let at = |tick| samples.iter().find(|s| s.tick == tick).unwrap();
    for tick in [1, 5, 38, 55] {
        let s = at(tick);
        assert_eq!(s.animal["shootId"], SHOOT);
        assert!(s.distance > 8.);
    }
    let mut bites = 0;
    for (previous, current) in samples.iter().zip(&samples[1..]) {
        if current.biomass > previous.biomass {
            assert_eq!(current.tick, 58);
            assert_eq!(current.biomass - previous.biomass, 2);
        } else if current.biomass != previous.biomass {
            assert_eq!(current.animal["tookBite"], true);
            assert_eq!(previous.biomass, current.biomass + 1);
            assert!(current.distance <= 8.);
            assert_eq!(current.animal["cellId"], PATCH);
            bites += 1;
        }
    }
    assert_eq!(bites, 11);
    assert_eq!(at(6).animal["energy"], 24);
    assert_eq!(at(9).animal["energy"], 40);
    assert_eq!(at(58).biomass, 10);
    assert_eq!(at(114).biomass, 2);
    for (t, amount) in [(86, 1), (100, 2), (114, 3)] {
        assert_eq!(at(t).animal["eaten"], amount);
    }
}
