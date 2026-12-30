use super::*;
use crate::ecology::Ecology;

const HOME: usize = 528;
const NORTH: usize = HOME - COLS;

#[test]
fn a_workers_rest_follows_elapsed_time_across_dawn_and_reload() {
    let mut eco = island();
    eco.version = 10;
    let mut c = Camp::new();
    for (tick, site) in [(1, HOME), (1195, NORTH)] {
        eco.cells[site][2] = 22;
        assert_eq!(act(&mut c, &mut eco, tick, "p", site, "clear"), "ok");
        assert_eq!(act(&mut c, &mut eco, tick, "p", site, "rest"), "ok");
    }
    eco.day = 1;
    let mut c = reload(&c, &eco, 1200);
    assert_eq!(c.personal(1200, "p")["restReadyAt"], 1355);
    assert_eq!(
        act(&mut c, &mut eco, 1200, "p", HOME, "rest"),
        "already_rested"
    );
    eco.cells[HOME][2] = 22;
    assert_eq!(act(&mut c, &mut eco, 1201, "p", HOME, "clear"), "ok");
    assert_eq!(act(&mut c, &mut eco, 1355, "p", HOME, "rest"), "ok");
}

#[test]
fn additional_work_can_be_interrupted_without_rewriting_the_first_agreement() {
    let mut eco = island();
    eco.version = 10;
    for i in local(NORTH) {
        eco.cells[i][2] = 0;
    }
    let further = NORTH - COLS;
    for i in [HOME, NORTH, further] {
        eco.cells[i][2] = 20;
    }
    let mut c = Camp::new();
    assert_eq!(act(&mut c, &mut eco, 0, "p", HOME, "offer"), "ok");
    assert!(c.submit(1, &eco, 0, &json!({"action":"clear","target":"h496"})));
    assert_eq!(act(&mut c, &mut eco, 3, "p", HOME, "clear"), "ok");
    // A shoot spreading later can't undo an action the ranger observed.
    eco.cells[HOME][2] = 1;
    for tick in [DECIDE, FINISH] {
        c.event(tick, &mut eco);
    }
    let start = c.next_event(FINISH);
    assert!(start > FINISH && start < FOLLOW_UP);
    c.event(start, &mut eco);
    assert_eq!(c.state.ranger.plan, Some(Plan::Clear(further)));
    assert_eq!(c.ranger(start + 20, &eco)["y"], 1500.);
    let end = c.next_event(start);
    let mut late = reload(&c, &eco, start + 20);
    let mut taken = eco.clone();
    assert_eq!(
        act(&mut late, &mut taken, start + 20, "q", further, "clear"),
        "ok"
    );
    c.event(end, &mut eco);
    late.event(end, &mut taken);
    assert_eq!(late.state.ranger.last, Outcome::Depleted);
    assert_eq!(late.state.ranger.energy, 2);
    assert_eq!(c.state.ranger.energy, 1);
    assert_eq!(c.state.ranger.cell, further);
    assert!(late.next_event(end) < c.next_event(end));
    let mut resumed = reload(&c, &eco, end);
    let offer = &resumed.personal(end, "p")["cooperation"];
    assert_eq!(offer["rangerTarget"], "h496");
    assert_eq!(offer["status"], "kept");
    let mut phase = end;
    while resumed.next_event(phase) < CYCLE {
        phase = resumed.next_event(phase);
        resumed.event(phase, &mut eco);
        resumed = reload(&resumed, &eco, phase);
    }
    resumed.before_dawn(&mut eco);
    resumed.after_dawn(CYCLE, &eco);
    assert_eq!(
        resumed.personal(CYCLE, "p")["lastCooperation"]["result"],
        "kept"
    );
    assert!(resumed.state.routine.is_none());
}

#[test]
fn subsequent_food_tasks_keep_their_deadlines_and_only_use_remaining_tissue() {
    let mut eco = island();
    eco.version = 10;
    eco.cells[HOME][2] = 20;
    eco.cells[NORTH][2] = 8;
    let mut c = Camp::new();
    c.state.ranger.energy = 2;
    c.event(DECIDE, &mut eco);
    c.event(FINISH, &mut eco);
    assert_eq!(c.state.ranger.energy, 1);
    let start = c.next_event(FINISH);
    c.event(start, &mut eco);
    assert_eq!(c.state.ranger.plan, Some(Plan::ForageAt(NORTH)));
    let arrival = c.next_event(start);
    assert!(arrival > start + WALK);
    for invalid in [start, arrival - 1, CYCLE + 1] {
        let mut malformed = c.save();
        malformed.routine.as_mut().unwrap().due = invalid;
        assert!(Camp::restore(malformed, start, &eco, &[]).is_err());
    }
    let mut c = reload(&c, &eco, arrival - 1);
    assert_eq!(c.site(NORTH)["greenUnits"], 0);
    c.event(arrival, &mut eco);
    assert_eq!(c.site(NORTH)["greenUnits"], 4);
    assert_eq!(c.state.ranger.last, Outcome::Foraged);
    let meal = c.next_event(arrival);
    assert!(meal > arrival && meal != FOLLOW_UP);
    assert!(c.ground().bite(NORTH) && c.ground().bite(NORTH));
    let mut c = reload(&c, &eco, meal - 1);
    assert_eq!(c.site(NORTH)["greenUnits"], 2);
    c.event(meal, &mut eco);
    assert_eq!(c.state.ranger.last, Outcome::Ate);
    assert_eq!(c.state.ranger.energy, 1);
    assert_eq!(eco.litter[NORTH], 2);
    assert_eq!(c.site(NORTH)["greenUnits"], 0);
    assert!(c.next_event(meal) < CYCLE);
}

#[test]
fn decisions_require_a_current_option_and_survive_restart() {
    let mut eco = island();
    let mut camp = Camp::new();
    assert_eq!(camp.observe(0, &eco, false), None);
    eco.cells[NORTH][2] = 40;
    eco.cells[HOME][2] = 60;
    assert!(camp.observe(0, &eco, true).is_none());
    assert_eq!(act(&mut camp, &mut eco, 0, "p", HOME, "offer"), "ok");
    let view = camp.observe(0, &eco, true).unwrap();
    assert_eq!(view["cell"], "h528");
    assert_eq!(view["offer"], json!({"target":"h528","previous":null}));
    assert_eq!(view["options"][0]["id"], "h496");
    let proposal = json!({"action":"clear","target":"h496"});
    assert!(!camp.submit(0, &eco, 1, &proposal));
    assert!(!camp.submit(DECIDE, &eco, 0, &proposal));
    assert!(!camp.submit(0, &eco, 0, &json!({"action":"clear","target":"h0496"})));
    assert!(!camp.submit(0, &eco, 0, &json!({"action":"rest","target":"h496"})));
    eco.cells[NORTH][2] = 0;
    assert!(!camp.submit(0, &eco, 0, &proposal));
    eco.cells[NORTH][2] = 40;
    assert!(camp.submit(0, &eco, 0, &proposal));
    let mut resumed = reload(&camp, &eco, 12);
    assert!(resumed.observe(12, &eco, false).is_none());
    assert!(!resumed.submit(12, &eco, 0, &json!({"action":"rest"})));
    resumed.event(DECIDE, &mut eco);
    resumed.event(FINISH, &mut eco);
    assert_eq!(resumed.save().ranger.cell, NORTH);
    assert_eq!(eco.cells[NORTH][2], 0);
    resumed.after_dawn(CYCLE, &eco);
    eco.cells[NORTH][2] = 20;
    assert_eq!(act(&mut resumed, &mut eco, CYCLE, "p", HOME, "offer"), "ok");
    let next = resumed.observe(CYCLE, &eco, true).unwrap();
    assert_eq!(
        next["offer"],
        json!({"target":"h528","previous":"unconfirmed"})
    );
}

fn island() -> EcologySave {
    let mut eco = Ecology::open(42, COLS, 0, None).unwrap().state;
    for i in local(HOME) {
        eco.cells[i] = [50, 20, 0, 0, 0];
        eco.rabbit_energy[i] = 0;
        eco.rabbit_nutrients[i] = 0;
        eco.voles[i] = 0;
        eco.vole_energy[i] = 0;
        eco.vole_nutrients[i] = 0;
        eco.litter[i] = 0;
    }
    eco
}

fn act(
    camp: &mut Camp,
    eco: &mut EcologySave,
    tick: u64,
    id: &str,
    i: usize,
    action: &str,
) -> &'static str {
    let (x, y) = center(i);
    camp.act(tick, eco, id, x, y, action, &format!("h{i}"))
}

fn reload(camp: &Camp, eco: &EcologySave, tick: u64) -> Camp {
    let data = serde_json::to_vec(&camp.save()).unwrap();
    let save = serde_json::from_slice(&data).unwrap();
    let resumed = Camp::restore(save, tick, eco, &["p".into(), "q".into()]).unwrap();
    assert_eq!(camp.save(), resumed.save());
    resumed
}

#[test]
fn local_choices_use_reachable_food_shelter_and_shift_commitments() {
    let mut eco = island();
    eco.cells[HOME][2] = 20;
    eco.cells[NORTH][2] = 22;
    let mut camp = Camp::new();
    camp.state.ranger.energy = 1;
    let choose = |c: &Camp, e: &EcologySave| c.state.choices(e).choose(0, &c.state.cooperation);
    let before = camp.save();
    assert_eq!(choose(&camp, &eco), Plan::ForageAt(HOME));
    assert_eq!(camp.save(), before);
    assert_eq!(eco.cells[HOME][2], 20);

    let mut shift = camp.clone();
    assert_eq!(act(&mut shift, &mut eco, 0, "p", NORTH, "offer"), "ok");
    assert_eq!(choose(&shift, &eco), Plan::Clear(HOME));

    eco.cells[NORTH][2] = 30;
    assert_eq!(choose(&camp, &eco), Plan::Clear(NORTH));
    assert_eq!(act(&mut camp, &mut eco, 0, "p", NORTH, "forage"), "ok");
    assert_eq!(choose(&camp, &eco), Plan::EatAt(NORTH));
    camp.event(DECIDE, &mut eco);
    let mut resumed = reload(&camp, &eco, DECIDE);
    resumed.event(FINISH, &mut eco);
    assert_eq!(resumed.save().ranger.energy, STAMINA);
    assert_eq!(eco.litter[NORTH], 4);
    assert_eq!(eco.cells[HOME][2], 20);
}

#[test]
fn arriving_late_cannot_spend_stamina_or_reserve_grass() {
    for (action, outcome) in [
        ("forage", Outcome::FoodWaiting),
        ("clear", Outcome::ForageDepleted),
    ] {
        let mut eco = island();
        eco.cells[NORTH][2] = 18;
        let mut camp = Camp::new();
        camp.state.ranger.energy = 1;
        camp.event(DECIDE, &mut eco);
        assert_eq!(camp.save().ranger.plan, Some(Plan::ForageAt(NORTH)));
        assert_eq!(camp.ranger(220, &eco)["y"], 1600.0);
        assert_eq!(act(&mut camp, &mut eco, 220, "p", NORTH, action), "ok");
        let stock = camp.site(NORTH);
        let mut resumed = reload(&camp, &eco, 220);
        resumed.event(FINISH, &mut eco);
        resumed.event(FOLLOW_UP, &mut eco);
        assert_eq!(resumed.save().ranger.last, outcome);
        assert_eq!(resumed.save().ranger.energy, 1);
        assert_eq!(resumed.site(NORTH), stock);
        assert_eq!(eco.litter[NORTH], 0);
        let (_, food) = resumed.before_dawn(&mut eco);
        crate::fauna::forage(&mut eco, food);
        assert_eq!(eco.litter[NORTH] + u32::from(eco.cells[NORTH][2]), 18);
        assert_eq!(resumed.site(NORTH)["greens"], 0);
    }
}

#[test]
fn remote_and_local_food_plans_resolve_to_the_same_actions() {
    let mut eco = island();
    eco.cells[NORTH][2] = 8;
    let mut camp = Camp::new();
    camp.state.ranger.energy = 1;
    let view = camp.observe(0, &eco, false).unwrap();
    assert_eq!(view["options"], json!([]));
    assert_eq!(view["forageOptions"], json!(["h496"]));
    assert_eq!(view["eatOptions"], json!([]));
    let forage = json!({"action":"forage","target":"h496"});
    let eat = json!({"action":"eat","target":"h496"});
    assert!(!camp.submit(0, &eco, 0, &eat));
    assert!(!camp.submit(0, &eco, 0, &json!({"action":"forage","target":"h528"})));
    let mut remote = camp.clone();
    let mut copy = eco.clone();
    assert!(remote.submit(0, &copy, 0, &forage));
    let mut remote = reload(&remote, &copy, 10);
    for tick in [DECIDE, FINISH, FOLLOW_UP] {
        remote.event(tick, &mut copy);
        camp.event(tick, &mut eco);
        assert_eq!(remote.save(), camp.save());
        assert!(copy == eco);
    }

    let mut camp = Camp::new();
    camp.state.ranger.energy = 1;
    assert_eq!(act(&mut camp, &mut eco, 0, "p", NORTH, "forage"), "ok");
    assert!(!camp.submit(0, &eco, 0, &forage));
    assert_eq!(
        camp.observe(0, &eco, false).unwrap()["eatOptions"],
        json!(["h496"])
    );
    assert!(camp.submit(0, &eco, 0, &eat));
    let mut camp = reload(&camp, &eco, 10);
    camp.event(DECIDE, &mut eco);
    camp.event(FINISH, &mut eco);
    assert_eq!(camp.save().ranger.last, Outcome::Ate);
    assert_eq!(camp.save().ranger.energy, STAMINA);
}

#[test]
fn impossible_harvest_plans_and_pending_meals_fail_on_load() {
    let eco = island();
    for (phase, energy, plan, last) in [
        (DECIDE, 0, Some(Plan::ForageAt(HOME)), Outcome::None),
        (DECIDE, 1, Some(Plan::ForageAt(HOME + 2)), Outcome::None),
        (FINISH, 1, Some(Plan::ForageAt(HOME)), Outcome::None),
        (0, 1, None, Outcome::Foraged),
        (FINISH, STAMINA, None, Outcome::Foraged),
        (FOLLOW_UP, 0, None, Outcome::Foraged),
    ] {
        let mut save = Camp::new().save();
        save.ranger = Ranger {
            cell: HOME,
            energy,
            plan,
            last,
        };
        assert!(Camp::restore(save, phase, &eco, &[]).is_err());
    }
}

#[test]
fn a_meal_taken_mid_walk_is_not_recreated_on_load() {
    let mut eco = island();
    let mut camp = Camp::new();
    camp.state.ranger.energy = 0;
    eco.cells[NORTH][2] = 14;
    assert_eq!(act(&mut camp, &mut eco, 0, "p", NORTH, "forage"), "ok");
    assert_eq!(
        act(&mut camp, &mut eco, 0, "p", NORTH, "forage"),
        "food_waiting"
    );
    assert_eq!(eco.cells[NORTH][2], 10);
    camp.event(DECIDE, &mut eco);
    assert_eq!(camp.ranger(220, &eco)["y"], 1600.0);
    assert_eq!(camp.save().ranger.plan, Some(Plan::EatAt(NORTH)));
    let mut fed = reload(&camp, &eco, 220);
    let mut untouched = eco.clone();
    fed.event(FINISH, &mut untouched);
    assert_eq!(fed.ranger(FINISH, &untouched)["last"], "ate");
    assert_eq!(fed.save().ranger.energy, 2);
    assert_eq!(untouched.litter[NORTH], 4);

    assert_eq!(act(&mut camp, &mut eco, 220, "p", NORTH, "eat"), "ok");
    let mut resumed = reload(&camp, &eco, 220);
    resumed.event(FINISH, &mut eco);
    assert_eq!(resumed.ranger(FINISH, &eco)["last"], "missed_meal");
    assert_eq!(resumed.save().ranger.energy, 1);
    assert_eq!(eco.litter[NORTH], 4);
    assert_eq!(resumed.site(NORTH)["greens"], 0);
}

#[test]
fn only_the_promising_player_can_confirm_a_shift() {
    let mut eco = island();
    eco.cells[NORTH][2] = 90;
    eco.cells[HOME][2] = 20;
    let mut camp = Camp::new();
    assert_eq!(act(&mut camp, &mut eco, 0, "p", NORTH, "offer"), "ok");
    assert_eq!(act(&mut camp, &mut eco, 0, "q", HOME, "offer"), "busy");
    assert!(camp.personal(0, "q")["cooperation"].is_null());
    camp.event(DECIDE, &mut eco);
    assert_eq!(
        camp.personal(DECIDE, "p")["cooperation"]["rangerTarget"],
        "h528"
    );
    let mut other = reload(&camp, &eco, DECIDE);
    assert_eq!(
        act(&mut other, &mut eco.clone(), DECIDE, "p", NORTH, "clear"),
        "ok"
    );
    assert_eq!(other.personal(DECIDE, "p")["cooperation"]["status"], "kept");

    assert_eq!(act(&mut camp, &mut eco, DECIDE, "q", NORTH, "clear"), "ok");
    camp.event(FINISH, &mut eco);
    assert_eq!(
        camp.personal(FINISH, "p")["cooperation"]["status"],
        "accepted"
    );
    camp.before_dawn(&mut eco);
    eco.day = 1;
    eco.cells[NORTH][2] = 20;
    eco.cells[HOME][2] = 90;
    camp.after_dawn(CYCLE, &eco);
    let mut camp = reload(&camp, &eco, CYCLE);
    assert_eq!(
        camp.personal(CYCLE, "p")["lastCooperation"]["result"],
        "unconfirmed"
    );
    assert_eq!(act(&mut camp, &mut eco, CYCLE, "p", NORTH, "offer"), "ok");
    camp.event(CYCLE + DECIDE, &mut eco);
    assert_eq!(camp.save().ranger.plan, Some(Plan::Clear(NORTH)));
    assert_eq!(
        camp.personal(CYCLE + DECIDE, "p")["cooperation"]["status"],
        "declined"
    );
}

#[test]
fn ground_stocks_weather_once_but_carried_grass_survives() {
    let mut eco = island();
    eco.cells[HOME][2] = 80;
    eco.cells[NORTH][2] = 50;
    let mut camp = Camp::new();
    for action in ["forage", "clear", "build"] {
        assert_eq!(act(&mut camp, &mut eco, 0, "p", HOME, action), "ok");
    }
    for action in ["clear", "take"] {
        assert_eq!(act(&mut camp, &mut eco, 0, "p", NORTH, action), "ok");
    }
    assert_eq!(
        act(&mut camp, &mut eco, 0, "p", NORTH, "clear"),
        "exhausted"
    );
    assert_eq!(act(&mut camp, &mut eco, 0, "p", HOME, "rest"), "ok");
    assert_eq!(
        act(&mut camp, &mut eco, 0, "p", HOME, "rest"),
        "already_rested"
    );
    assert_eq!(camp.personal(0, "p")["stamina"], 3);
    let (fuel, food) = camp.before_dawn(&mut eco);
    crate::fauna::forage(&mut eco, food);
    assert_eq!(fuel[HOME], 29);
    assert_eq!(eco.litter[HOME], 51);
    assert_eq!(eco.litter[NORTH], 0);
    eco.day = 1;
    eco.burn_age[HOME] = 1;
    camp.after_dawn(CYCLE, &eco);
    assert_eq!(
        camp.site(HOME),
        json!({"cutGrass":0,"thatch":0,"greens":0,"greenUnits":0})
    );
    assert_eq!(camp.personal(CYCLE, "p")["carrying"], 50);
    let mut camp = reload(&camp, &eco, CYCLE + 20);
    assert_eq!(camp.ranger(CYCLE + 20, &eco)["activity"], "fleeing");
    assert_eq!(camp.ranger(CYCLE + 40, &eco)["activity"], "safe");
    assert_eq!(
        act(&mut camp, &mut eco, CYCLE + 40, "p", HOME, "drop"),
        "burning"
    );
    assert_eq!(
        act(&mut camp, &mut eco, CYCLE + 40, "p", NORTH, "drop"),
        "ok"
    );
    camp.event(CYCLE + DECIDE, &mut eco);
    camp.event(CYCLE + FINISH, &mut eco);
    assert_eq!(camp.save().ranger.cell, NORTH);
    assert_eq!(camp.save().ranger.last, Outcome::Fled);
    assert_eq!(camp.site(NORTH)["cutGrass"], 50);
    assert_eq!(eco.litter[HOME], 51);
}

#[test]
fn a_full_pile_refuses_delivery_and_a_committed_cut_without_losing_stock() {
    let mut eco = island();
    eco.cells[NORTH][2] = 40;
    let mut data = serde_json::to_value(Camp::new().save()).unwrap();
    data["camp"] = json!({
        "sites": [{"cell": NORTH, "cutGrass": 150, "thatch": 0}],
        "workers": [
            {"playerId":"p", "carrying":100, "stamina":3, "restDay":null},
            {"playerId":"q", "carrying":50, "stamina":3, "restDay":null}
        ]
    });
    let mut camp = Camp::restore(
        serde_json::from_value(data).unwrap(),
        0,
        &eco,
        &["p".into(), "q".into()],
    )
    .unwrap();
    camp.event(DECIDE, &mut eco);
    assert_eq!(camp.save().ranger.plan, Some(Plan::Clear(NORTH)));
    assert_eq!(
        act(&mut camp, &mut eco, 210, "p", NORTH, "drop"),
        "pile_full"
    );
    assert_eq!(act(&mut camp, &mut eco, 211, "q", NORTH, "drop"), "ok");
    let mut camp = reload(&camp, &eco, 220);
    let snapshot = camp.save();
    assert_eq!(
        act(&mut camp, &mut eco, 221, "p", NORTH, "clear"),
        "pile_full"
    );
    assert_eq!(camp.save(), snapshot);
    camp.event(FINISH, &mut eco);
    assert_eq!(camp.save().ranger.last, Outcome::PileFull);
    assert_eq!(camp.save().ranger.energy, STAMINA);
    assert_eq!(camp.personal(FINISH, "p")["carrying"], 100);
    assert_eq!(eco.cells[NORTH][2], 40);
    assert_eq!(camp.site(NORTH)["cutGrass"], 200);
    camp.event(FOLLOW_UP, &mut eco);
    assert_eq!(
        camp.site(NORTH),
        json!({"cutGrass":170,"thatch":30,"greens":0,"greenUnits":0})
    );
}

#[test]
fn shelter_has_priority_over_a_meal_even_after_restart() {
    let mut eco = island();
    eco.cells[HOME][2] = 4;
    eco.cells[NORTH][2] = 30;
    let mut camp = Camp::new();
    camp.state.ranger.energy = 0;
    assert_eq!(act(&mut camp, &mut eco, 0, "p", HOME, "forage"), "ok");
    assert_eq!(act(&mut camp, &mut eco, 0, "p", NORTH, "clear"), "ok");
    assert_eq!(act(&mut camp, &mut eco, 0, "p", NORTH, "build"), "ok");
    camp.event(DECIDE, &mut eco);
    let mut camp = reload(&camp, &eco, 220);
    assert_eq!(camp.save().ranger.plan, Some(Plan::RestAt(NORTH)));
    camp.event(FINISH, &mut eco);
    assert_eq!(camp.save().ranger.energy, STAMINA);
    assert_eq!(camp.site(HOME)["greens"], 1);
    assert_eq!(eco.litter[HOME], 0);
}

#[test]
fn wilds_checks_the_actual_cell_on_a_smaller_grid() {
    let mut eco = Ecology::open(2, 8, 0, None).unwrap().state;
    eco.cells[36] = [50, 20, 15, 0, 0];
    eco.litter[36] = 12;
    assert_eq!(wilds_act(&mut eco, 450., 450., "clear", "h528"), "too_far");
    assert_eq!(wilds_act(&mut eco, 450., 450., "clear", "h36"), "ok");
    assert_eq!(wilds_act(&mut eco, 450., 450., "clear", "h36"), "depleted");
    assert_eq!(eco.cells[36][2], 0);
    assert_eq!(eco.litter[36], 12);
    assert_eq!(wilds_act(&mut eco, 450., 450., "rake", "h36"), "ok");
    assert_eq!(eco.litter[36], 0);
}

#[test]
fn invalid_plans_and_ownership_fail_before_play() {
    let mut eco = island();
    let mut camp = Camp::new();
    eco.cells[HOME][2] = 40;
    assert_eq!(act(&mut camp, &mut eco, 0, "p", HOME, "clear"), "ok");
    let snapshot = serde_json::to_value(camp.save()).unwrap();
    let mut invalid = snapshot.clone();
    invalid["ranger"].as_object_mut().unwrap().remove("plan");
    assert!(serde_json::from_value::<CampSave>(invalid).is_err());
    let mut invalid = snapshot.clone();
    invalid["camp"]["workers"][0]
        .as_object_mut()
        .unwrap()
        .remove("restDay");
    assert!(serde_json::from_value::<CampSave>(invalid).is_err());
    let mut invalid = snapshot.clone();
    invalid["ranger"]["plan"] = json!({"eatAt": NORTH, "restAt": HOME});
    assert!(serde_json::from_value::<CampSave>(invalid).is_err());
    let mut invalid = snapshot;
    invalid["camp"]["sites"][0]["extra"] = json!(1);
    assert!(serde_json::from_value::<CampSave>(invalid).is_err());
    assert!(Camp::restore(camp.save(), 0, &eco, &[]).is_err());
    assert!(Camp::restore(camp.save(), DECIDE, &eco, &["p".into()]).is_err());
    let mut invalid = camp.save();
    invalid.greens = serde_json::from_value(json!([HOME, HOME])).unwrap();
    assert!(Camp::restore(invalid, 0, &eco, &["p".into()]).is_err());
    eco.burn_age[HOME] = 1;
    assert!(Camp::restore(camp.save(), 0, &eco, &["p".into()]).is_err());
}
