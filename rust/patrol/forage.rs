//! Three player choices at the same instant in an unedited outpost. Watch
//! the same shoot and animal while the animal is approaching, at contact
//! and at dawn. Nobody holds a reservation on the shoot or the harvest.
use super::{COLS, CYCLE, World, act, advance_to, check, load, restart, state, walk};
use serde_json::{Value, json};
use std::collections::BTreeMap;

struct Site {
    world: &'static str,
    day: u64,
    patch: usize,
    harvest: u64,
    samples: &'static [u64],
    watch: &'static [&'static str],
}

const RABBIT: Site = Site {
    world: "wilds",
    day: 24,
    patch: 823,
    harvest: 900,
    samples: &[908, 920, 1038, 1039, 1079, 1080, CYCLE],
    watch: &["life-3231", "rabbit-5508", "vole-1022"],
};
const VOLE: Site = Site {
    world: "outpost",
    day: 28,
    patch: 614,
    harvest: 990,
    samples: &[994, 1000, 1101, 1102, 1136, 1137, CYCLE],
    watch: &["life-2297", "vole-6628", "vole-5569"],
};
const FUNGI: Site = Site {
    world: "outpost",
    day: 0,
    patch: 528,
    harvest: 1190,
    samples: &[CYCLE, CYCLE + 660, CYCLE + 661],
    watch: &["life-1864", "life-1867"],
};
const FIRE: Site = Site {
    world: "outpost",
    day: 25,
    patch: 814,
    harvest: 1190,
    samples: &[CYCLE],
    watch: &["life-3222", "life-3223", "life-3225"],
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
            "{label}  活草 {}  野菜 {}  枯落物 {}  土壤养分 {}  ",
            h["grass"], h["greenUnits"], h["litter"], h["nutrients"]
        );
        if h["burnAge"] == 1 {
            print!("过火  ");
        }
        for id in site.watch {
            if let Some(a) = self.life(id) {
                let matter = a.get("biomass").unwrap_or(&a["nutrients"]);
                print!("{id} 体养分 {matter} 能量 {}  ", a["energy"]);
                if let Some(shoot) = a["shootId"].as_str() {
                    print!("正走向 {shoot}  ");
                }
            } else {
                print!("{id} 本格未见  ");
            }
        }
        println!();
    }
}

type Branch = BTreeMap<u64, Observation>;

// Give the ranger the same public rest order on every day. This isolates
// the players' three actions from changes in autonomous patrol policy.
fn rest(w: &mut World) -> Result<(), String> {
    if w.observe(false).is_some() {
        check(
            w.submit(w.tick() / CYCLE, &json!({"action":"rest"})),
            "巡林员未接受休息指令",
        )?;
    }
    Ok(())
}

fn trial(site: &Site) -> Result<(Observation, [Branch; 3]), String> {
    let mut world = World::open(site.world, "outpost", COLS, None)?;
    for day in 0..=site.day {
        advance_to(&mut world, day * CYCLE)?;
        rest(&mut world)?;
    }
    let start = site.day * CYCLE;
    advance_to(&mut world, start + 600)?;
    let (id, token) = world.connect(None)?;
    let target = walk(&mut world, &id, &mut 0, site.patch)?;
    world.disconnect(&id);
    advance_to(&mut world, start + site.harvest)?;
    world.connect(Some(&token))?;
    let before = Observation::read(&world, &id, &target)?;
    let untouched = load(world.save())?;
    act(&mut world, &id, 1, "forage", &target)?;
    world.disconnect(&id);
    let mut taken = load(world.save())?;
    taken.connect(Some(&token))?;
    act(&mut taken, &id, 1, "eat", &target)?;
    taken.disconnect(&id);

    let observe = |mut w: World, left| -> Result<Branch, String> {
        let ground = state(&w);
        let food = ground["greens"].as_array().ok_or("地面食物记录缺失")?;
        check(
            food.iter().any(|i| i == site.patch) == left,
            "离线前野菜与本组行动不符",
        )?;
        let mut rows = Branch::new();
        for &phase in site.samples {
            // Restart between observations, including after a partial bite.
            let mut restored = restart(&w)?;
            advance_to(&mut restored, start + phase)?;
            while w.tick() < start + phase {
                w.step()?;
            }
            check(restored.save() == w.save(), "离线重启与逐帧推进不一致")?;
            w.connect(Some(&token))?;
            let row = Observation::read(&w, &id, &target)?;
            w.disconnect(&id);
            if phase == CYCLE {
                check(row.habitat["greenUnits"] == 0, "日界后仍有野菜")?;
                if site.samples.last() != Some(&CYCLE) {
                    rest(&mut w)?;
                }
            }
            rows.insert(phase, row);
        }
        Ok(rows)
    };
    Ok((
        before,
        [
            observe(untouched, false)?,
            observe(world, true)?,
            observe(taken, false)?,
        ],
    ))
}

pub fn run() -> Result<(), String> {
    println!("巡林员休息，玩家分别不采、采后留下或自己食用。野菜按剩余组织量计。");
    for site in [RABBIT, VOLE, FUNGI, FIRE] {
        let (before, branches) = trial(&site)?;
        println!(
            "\n前哨站 {} 第 {} 天 h{}，第 {} 步选择是否采集。",
            site.world, site.day, site.patch, site.harvest
        );
        before.describe(&site, "行动前");
        for &phase in site.samples {
            println!("第 {} 天第 {} 步", site.day + phase / CYCLE, phase % CYCLE);
            for (label, branch) in ["不采  ", "留下  ", "自吃  "].into_iter().zip(&branches) {
                branch[&phase].describe(&site, label);
            }
        }
    }
    println!("各组均已核对玩家离线后的连续推进与重启结果。");
    Ok(())
}

#[test]
fn harvesting_a_target_in_transit_changes_when_and_whether_the_animal_eats() {
    for (site, first, second) in [
        (RABBIT, (908, 1080, 32, 40), (920, 1039, 17, 24)),
        (VOLE, (994, 1102, 16, 23), (1000, 1137, 14, 21)),
    ] {
        let (before, [untouched, left, taken]) = trial(&site).unwrap();
        let shoot = site.watch[0];
        assert_eq!(before.habitat["grass"], 4);
        for (&who, (arrival, next, initial, fed)) in site.watch[1..].iter().zip([first, second]) {
            let approaching = before.life(who).unwrap();
            assert_eq!(approaching["shootId"], shoot);
            assert_eq!(approaching["energy"], initial);
            let standing = &untouched[&arrival];
            assert!(standing.life(shoot).unwrap()["biomass"].as_u64().unwrap() < 4);
            assert_eq!(standing.life(who).unwrap()["energy"], fed);
            assert_eq!(standing.life(who).unwrap()["activity"], "grazing");
            for missed in [&left[&arrival], &taken[&arrival]] {
                assert!(missed.life(shoot).is_none());
                assert_eq!(missed.life(who).unwrap()["activity"], "hungry");
                assert_eq!(missed.life(who).unwrap()["energy"], initial);
            }
            assert_eq!(left[&arrival].habitat["greenUnits"], 4);
            assert_eq!(taken[&arrival].habitat["greenUnits"], 0);

            // The next search, not arrival or dawn, gives a second chance.
            let prior = &left[&(next - 1)];
            let after = &left[&next];
            assert_eq!(
                prior.life(who).unwrap()["energy"],
                taken[&next].life(who).unwrap()["energy"]
            );
            assert!(
                after.life(who).unwrap()["energy"].as_u64()
                    > prior.life(who).unwrap()["energy"].as_u64()
            );
            assert_eq!(after.life(who).unwrap()["activity"], "grazing");
            assert_eq!(
                prior.habitat["greenUnits"],
                after.habitat["greenUnits"].as_u64().unwrap() + 1
            );
        }
    }
}

#[test]
fn unclaimed_greens_feed_the_same_fungus_and_release_soil_nutrients() {
    let (before, [untouched, left, taken]) = trial(&FUNGI).unwrap();
    let biomass = |o: &Observation, id: &str| o.life(id).unwrap()["biomass"].as_u64().unwrap();
    assert!(before.grazers.is_empty());
    assert_eq!(before.habitat["litter"], 1);
    assert_eq!(left, taken); // The player also returns the meal to the litter here.
    let [grass, fungus] = [FUNGI.watch[0], FUNGI.watch[1]];
    assert_eq!(biomass(&left[&CYCLE], grass) + 4, biomass(&before, grass));
    let prior = &left[&(CYCLE + 660)];
    let after = &left[&(CYCLE + 661)];
    assert_eq!(untouched[&CYCLE].habitat["litter"], 1);
    assert_eq!(left[&CYCLE].habitat["litter"], 5);
    assert_eq!(prior.habitat["litter"], 5);
    assert_eq!(after.habitat["litter"], 3);
    assert_eq!(biomass(prior, fungus), 1);
    assert_eq!(biomass(after, fungus), 2);
    assert_eq!(biomass(&untouched[&(CYCLE + 661)], fungus), 1);
    assert_eq!(
        after.habitat["nutrients"],
        prior.habitat["nutrients"].as_u64().unwrap() + 1
    );
}

#[test]
fn a_fire_removes_plants_and_fungi_in_all_three_interventions() {
    let (before, branches) = trial(&FIRE).unwrap();
    for (id, kind) in FIRE.watch.iter().zip(["grass", "tree", "fungus"]) {
        assert_eq!(before.life(id).unwrap()["kind"], kind);
    }
    for branch in branches {
        let burned = &branch[&CYCLE].habitat;
        assert_eq!(burned["burnAge"], 1);
        assert_eq!(burned["grass"], 0);
        assert_eq!(burned["litter"], 0);
        assert!(burned["organisms"].as_array().unwrap().is_empty());
    }
}
