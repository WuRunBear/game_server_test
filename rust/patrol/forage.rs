//! Three player choices at the same instant in an unedited outpost. By step
//! 1190 the last travellers have stopped and neither grazers nor players move
//! again before dawn, so the same observer sees every survivor in this patch.
use super::{COLS, CYCLE, World, act, advance_to, check, load, restart, state, walk};
use serde_json::Value;

struct Site {
    world: &'static str,
    day: u64,
    patch: usize,
    watch: &'static [&'static str],
}

const RABBIT: Site = Site {
    world: "wilds",
    day: 32,
    patch: 453,
    watch: &["life-1433", "rabbit-218", "rabbit-1623"],
};
const VOLE: Site = Site {
    world: "shore-7",
    day: 34,
    patch: 615,
    watch: &["life-2317", "vole-1077"],
};
const FUNGI: Site = Site {
    world: "outpost",
    day: 0,
    patch: 528,
    watch: &["life-1866", "life-1867"],
};
const FIRE: Site = Site {
    world: "wilds",
    day: 23,
    patch: 175,
    watch: &["life-178", "life-183", "rabbit-23"],
};

#[derive(Debug, PartialEq)]
struct Observation {
    habitat: Value,
    grazers: Vec<Value>,
}

impl Observation {
    fn read(w: &World, observer: &str, target: &str) -> Result<Self, String> {
        let (snapshot, personal) = w.project(observer).ok_or("玩家未连接")?;
        check(personal["cellId"] == target, "观察者不在试验地点")?;
        let entities = snapshot["entities"].as_array().ok_or("缺少附近实体")?;
        let habitat = entities
            .iter()
            .find(|e| e["id"] == target)
            .ok_or("脚下地块不可见")?
            .clone();
        let grazers = entities
            .iter()
            .filter(|e| e["cellId"] == target && (e["kind"] == "rabbit" || e["kind"] == "vole"))
            .cloned()
            .collect();
        Ok(Self { habitat, grazers })
    }

    fn life(&self, id: &str) -> Option<&Value> {
        self.grazers
            .iter()
            .chain(self.habitat["organisms"].as_array()?)
            .find(|a| a["id"] == id)
    }

    fn describe(&self, site: &Site, label: &str) {
        let h = &self.habitat;
        print!(
            "{label}  活草 {}  枯落物 {}  土壤养分 {}  ",
            h["grass"], h["litter"], h["nutrients"]
        );
        if h["burnAge"] == 1 {
            print!("过火  ");
        }
        for id in site.watch {
            if let Some(a) = self.life(id) {
                let matter = a.get("biomass").unwrap_or(&a["nutrients"]);
                print!("{id} 体养分 {matter} 能量 {}  ", a["energy"]);
            } else {
                print!("{id} 已消失  ");
            }
        }
        println!();
    }
}

fn trial(site: &Site) -> Result<(Observation, [Observation; 3]), String> {
    let mut world = World::open(site.world, "outpost", COLS, None)?;
    advance_to(&mut world, site.day * CYCLE + 600)?;
    let (id, token) = world.connect(None)?;
    let target = walk(&mut world, &id, &mut 0, site.patch)?;
    world.disconnect(&id);
    let dawn = (site.day + 1) * CYCLE;
    advance_to(&mut world, dawn - 10)?;
    world.connect(Some(&token))?;
    let before = Observation::read(&world, &id, &target)?;
    let untouched = load(world.save())?;
    act(&mut world, &id, 1, "forage", &target)?;
    world.disconnect(&id);
    let mut taken = load(world.save())?;
    taken.connect(Some(&token))?;
    act(&mut taken, &id, 1, "eat", &target)?;
    taken.disconnect(&id);

    let observe_dawn = |mut w: World, left| -> Result<Observation, String> {
        let ground = state(&w);
        let food = ground["greens"].as_array().ok_or("地面食物记录缺失")?;
        check(
            food.iter().any(|i| i == site.patch) == left,
            "离线前野菜与本组行动不符",
        )?;
        let mut restored = restart(&w)?;
        advance_to(&mut restored, dawn)?;
        while w.tick() < dawn {
            w.step()?;
        }
        check(restored.save() == w.save(), "离线重启与逐帧推进不一致")?;
        check(
            state(&w)["greens"].as_array().is_some_and(Vec::is_empty),
            "日界后仍有野菜",
        )?;
        w.connect(Some(&token))?;
        Observation::read(&w, &id, &target)
    };
    Ok((
        before,
        [
            observe_dawn(untouched, false)?,
            observe_dawn(world, true)?,
            observe_dawn(taken, false)?,
        ],
    ))
}

pub fn run() -> Result<(), String> {
    for site in [RABBIT, VOLE, FUNGI, FIRE] {
        let (before, [untouched, left, taken]) = trial(&site)?;
        println!(
            "\n前哨站 {} 第 {} 天 h{}，第 1190 步采集，次日清晨复查。",
            site.world, site.day, site.patch
        );
        before.describe(&site, "行动前");
        untouched.describe(&site, "不采  ");
        left.describe(&site, "留下  ");
        taken.describe(&site, "自吃  ");
    }
    println!("各组均已核对玩家离线后的连续推进与重启结果。");
    Ok(())
}

#[test]
fn a_late_meal_sustains_the_hungry_animal_without_feeding_its_neighbour_twice() {
    for (site, id, energy) in [(RABBIT, "rabbit-218", 11), (VOLE, "vole-1077", 3)] {
        let (before, [untouched, left, taken]) = trial(&site).unwrap();
        assert_eq!(before.life(id).unwrap()["activity"], "hungry");
        assert!(untouched.life(id).is_none() && taken.life(id).is_none());
        let survivor = left.life(id).unwrap();
        assert_eq!(survivor["energy"], energy);
        // The two harvests take the same shoot. The body of the animal that
        // died in the third trial accounts for its additional detritus.
        assert_eq!(left.habitat["grass"], taken.habitat["grass"]);
        assert_eq!(
            taken.habitat["litter"],
            left.habitat["litter"].as_u64().unwrap() + survivor["nutrients"].as_u64().unwrap()
        );
        if id == "rabbit-218" {
            for branch in [&untouched, &left, &taken] {
                assert_eq!(branch.life("rabbit-1623").unwrap()["energy"], 30);
            }
        }
    }
}

#[test]
fn unclaimed_greens_feed_the_same_fungus_and_release_soil_nutrients() {
    let (before, [untouched, left, taken]) = trial(&FUNGI).unwrap();
    assert!(before.grazers.is_empty());
    assert_eq!(before.habitat["litter"], 0);
    assert_eq!(left, taken); // Eating also returns the serving to the litter here.
    let pair = [&untouched, &left];
    assert_eq!(
        pair.map(|b| b.life("life-1866").unwrap()["biomass"].as_u64().unwrap()),
        [12, 8]
    );
    assert_eq!(
        pair.map(|b| b.life("life-1867").unwrap()["biomass"].as_u64().unwrap()),
        [1, 2]
    );
    assert_eq!(
        pair.map(|b| b.habitat["nutrients"].as_u64().unwrap()),
        [71, 72]
    );
    assert_eq!(pair.map(|b| b.habitat["litter"].as_u64().unwrap()), [1, 3]);
}

#[test]
fn a_fire_removes_plants_and_fungi_in_all_three_interventions() {
    let (before, branches) = trial(&FIRE).unwrap();
    assert!(before.life("life-178").is_some() && before.life("life-183").is_some());
    for observation in branches {
        assert_eq!(observation.habitat["burnAge"], 1);
        assert!(
            observation.habitat["organisms"]
                .as_array()
                .unwrap()
                .is_empty()
        );
        assert_eq!(observation.life("rabbit-23").unwrap()["energy"], 27);
    }
}
