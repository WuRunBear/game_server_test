//! Follow one plant in the founding town. These are observation times
//! and visible identities only. No action changes the world for the trial.
use serde_json::Value;
use std::fs;
use world_runtime::{World, ecology::CYCLE};

#[path = "pasture/recording.rs"]
mod recording;

struct Sample {
    tick: u64,
    biomass: u64,
    distance: f64,
    animal: Value,
}

fn trial() -> Result<(Vec<Sample>, Value), String> {
    let mut town = World::open("town", "town", 32, None)?;
    town.advance_empty(1)?;
    let bytes = serde_json::to_vec(&town.save()).map_err(|e| e.to_string())?;
    let saved = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    let mut resumed = World::open("town", "town", 32, Some(saved))?;

    let replay = recording::record(&mut town)?;
    let point = &replay["shoot"];
    let mut samples = Vec::new();
    for frame in replay["frames"].as_array().unwrap() {
        let tick = frame["tick"].as_u64().unwrap();
        for a in frame["animals"].as_array().unwrap() {
            if a["tookBite"] == true
                || (a["shootId"] == point["id"] && (tick == 1 || a["working"]["startedAt"] == tick))
            {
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
    let shoot = &replay["shoot"];
    println!(
        "小镇首日，观察坐标 ({}, {}) 的草株 {}。距离按草株原坐标计算。",
        shoot["x"], shoot["y"], shoot["id"]
    );
    for sample in samples {
        let a = sample.animal;
        let species = match a["species"].as_str().or(a["kind"].as_str()) {
            Some("sheep") => "绵羊",
            Some("duck") => "鸭",
            Some("goat") => "山羊",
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
            _ if a["tookBite"] == true => "吃到一口",
            _ if a["working"]["action"] == "graze" => "开始取食，尚未扣草",
            _ if a["shootId"] == shoot["id"] => "正走向该草株",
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
fn recorded_bites_require_physical_contact() {
    let (samples, replay) = trial().unwrap();
    let frames = replay["frames"].as_array().unwrap();
    assert!(frames.len() > 1);
    let participants = frames[0]["animals"].as_array().unwrap().len();
    assert!(participants >= 2);
    for (step, f) in frames.iter().enumerate() {
        assert_eq!(f["tick"], step + 1);
        assert_eq!(f["animals"].as_array().unwrap().len(), participants);
    }
    let bites: Vec<_> = samples
        .iter()
        .filter(|a| a.animal["tookBite"] == true)
        .collect();
    assert!(bites.len() >= participants);
    assert!(bites.iter().all(|s| s.distance <= 8.));
    for bite in bites {
        let prior = frames[(bite.tick - 2) as usize]["animals"]
            .as_array()
            .unwrap()
            .iter()
            .find(|a| a["id"] == bite.animal["id"])
            .unwrap();
        assert_eq!(prior["shootId"], replay["shoot"]["id"]);
        assert_eq!(prior["working"]["action"], "graze");
        assert_eq!(prior["working"]["endsAt"], bite.tick);
        assert_eq!(prior["tookBite"], false);
    }
    assert!(
        frames
            .iter()
            .flat_map(|f| f["animals"].as_array().unwrap())
            .any(|a| a["shootId"] == replay["shoot"]["id"] && a["tookBite"] == false)
    );
}
