//! Public snapshots from an isolated founding town. Both the CLI and
//! the demo page use the same sample, never the running world's save.
use serde_json::{Value, json};
use world_runtime::World;

use std::collections::{BTreeMap, BTreeSet};

#[derive(Default)]
struct Grass {
    origin: Value,
    biomass: Vec<u64>,
    eaters: BTreeSet<String>,
    species: BTreeSet<String>,
    bites: usize,
    across: bool,
}

// Observe six seconds. Pick a publicly observed interaction, never a
// predetermined animal, location or outcome. An absent animal might have
// left the field of view, so only replay continuously visible participants.
pub(super) fn record(town: &mut World) -> Result<Value, String> {
    let (x, y) = town.town_center().ok_or("需要小镇场景")?;
    let start = town.tick();
    const FRAMES: usize = 120;
    let mut plants = BTreeMap::<String, Grass>::new();
    let mut tracks = BTreeMap::<String, Vec<Value>>::new();
    for step in 0..FRAMES {
        if step > 0 {
            town.step()?;
        }
        let view = town.observe_town(x, y).ok_or("无法观察镇中心")?;
        let rows = view["entities"].as_array().ok_or("缺少附近实体")?;
        for p in rows.iter().filter(|p| p["kind"] == "habitat") {
            for a in p["organisms"].as_array().ok_or("缺少草木记录")? {
                let name = a["id"].as_str().unwrap();
                if step == 0 && a["kind"] == "grass" {
                    plants.entry(name.to_owned()).or_default().origin = json!({
                        "id":name,"x":a["x"],"y":a["y"],"cellId":p["id"]
                    });
                }
                if let Some(grass) = plants.get_mut(name) {
                    grass.biomass.push(a["biomass"].as_u64().unwrap());
                }
            }
        }
        for a in rows
            .iter()
            .filter(|a| matches!(a["kind"].as_str(), Some("livestock" | "rabbit" | "vole")))
        {
            let who = a["id"].as_str().unwrap();
            let species = a.get("species").unwrap_or(&a["kind"]);
            let bite = &a["bite"]["shootId"];
            if step > 0
                && let Some(grass) = bite.as_str().and_then(|k| plants.get_mut(k))
            {
                grass.bites += 1;
                grass.eaters.insert(who.to_owned());
                grass.species.insert(species.as_str().unwrap().to_owned());
                grass.across |= grass.origin["cellId"] != a["cellId"];
            }
            tracks.entry(who.to_owned()).or_default().push(json!({
                "id": who, "kind": a["kind"], "cellId":a["cellId"], "bite":bite,"species":species,
                "x": a["x"], "y": a["y"], "energy": a["energy"],
                "eaten": a["eaten"], "ration": a["ration"],
                "shootId": a["shootId"], "activity": a["activity"], "working":a["working"]
            }));
        }
    }
    let (shoot, grass) = plants
        .into_iter()
        .filter(|(_, g)| g.bites > 0 && g.eaters.iter().all(|name| tracks[name].len() == FRAMES))
        .max_by_key(|(_, g)| {
            (
                g.species.len() > 1,
                g.across,
                g.biomass.windows(2).any(|w| w[1] > w[0]),
                g.eaters.len(),
                g.bites,
            )
        })
        .ok_or("这段时间内未见完整的取食过程")?;
    let frames:Vec<_>=(0..FRAMES).map(|step|{
        let animals:Vec<_>=grass.eaters.iter().map(|name|{
            let mut a=tracks.get_mut(name).unwrap()[step].take();
            let bite=a.as_object_mut().unwrap().remove("bite").unwrap();
            a["tookBite"]=json!(step>0 && bite==shoot);
            a
        }).collect();
        json!({"tick":start+step as u64,"biomass":grass.biomass.get(step).copied().unwrap_or(0),"animals":animals})
    }).collect();
    Ok(json!({"shoot":grass.origin,"frames":frames}))
}

pub(super) fn page(replay: &Value) -> String {
    let encoded = replay.to_string().replace('<', "\\u003c");
    include_str!("../../client/pasture.html").replace("__PASTURE_DATA__", &encoded)
}
