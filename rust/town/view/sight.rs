//! Wildlife can be present without being seen. Players, local planning and
//! delegated choices all use this test, including when contact is attempted.
use super::*;
use std::collections::BTreeSet;

fn horizon(tick: u64) -> f64 {
    let light = f64::from(climate::sunlight(tick)) / 100.;
    (80. + (actions::SIGHT - 80.) * light).round()
}

impl Animal {
    pub(in crate::town) fn visible_to(&self, s: &EcologySave, from: Point, tick: u64) -> bool {
        if !s.pioneer_habitats() || matches!(self.target, Target::Livestock(_)) {
            return true;
        }
        // Close enough to touch: even a motionless animal can be found.
        let near = Action::Hunt.reach();
        let distance = from.distance_squared(self.at);
        if distance <= near * near {
            return true;
        }
        let far = horizon(tick);
        if distance > far * far {
            return false;
        }
        // Movement gives away part of a hiding place. No fresh random roll
        // per frame, connection or decision.
        let cover = f64::from(crate::fauna::cover(s, self.at)) / 100.;
        let concealment = cover * if self.moving { 0.55 } else { 0.95 };
        distance <= (near + (far - near) * (1. - concealment)).powi(2)
    }
}

#[derive(Clone, Copy, Default)]
pub(crate) struct Observed {
    pub rabbits: u8,
    pub rabbit_energy: u16,
    pub rabbit_nutrients: u16,
    pub voles: u8,
    pub vole_energy: u16,
    pub vole_nutrients: u16,
}

pub(crate) struct Sightings {
    pub range: f64,
    visible: BTreeSet<Target>,
    cells: BTreeMap<usize, Observed>,
}

impl EcologySave {
    pub(crate) fn observed_grazers(&self, i: usize, sightings: Option<&Sightings>) -> Observed {
        if let Some(sight) = sightings {
            return sight.cells.get(&i).copied().unwrap_or_default();
        }
        Observed {
            rabbits: self.cells[i][3],
            rabbit_energy: self.rabbit_energy[i],
            rabbit_nutrients: self.rabbit_nutrients[i],
            voles: self.voles[i],
            vole_energy: self.vole_energy[i],
            vole_nutrients: self.vole_nutrients[i],
        }
    }
}

impl Town {
    // The habitat inventory must describe exactly the same individuals as
    // the detailed rows. An observer instead uses the original whole index.
    pub(crate) fn sightings(&self, s: &EcologySave, from: Point, tick: u64) -> Sightings {
        let mut result = Sightings {
            range: horizon(tick),
            visible: BTreeSet::new(),
            cells: BTreeMap::new(),
        };
        for a in self.sight(s, tick, from, result.range) {
            result.visible.insert(a.target);
            let Some(body) = self.wildlife.observed_body(a.target) else {
                continue;
            };
            let cell = result.cells.entry(a.at.cell(s.cols)).or_default();
            if matches!(a.target, Target::Rabbit(_)) {
                cell.rabbits += 1;
                cell.rabbit_energy += body.energy;
                cell.rabbit_nutrients += body.nutrients;
            } else {
                cell.voles += 1;
                cell.vole_energy += body.energy;
                cell.vole_nutrients += body.nutrients;
            }
        }
        result
    }
}

impl Sightings {
    pub(crate) fn sees_fox(&self, id: u64) -> bool {
        self.sees(Target::Fox(id))
    }

    pub(super) fn sees(&self, target: Target) -> bool {
        matches!(target, Target::Livestock(_)) || self.visible.contains(&target)
    }

    // Someone else's plans and encounters must not mark an unseen animal
    // on the player's map. Personal records of past events remain intact.
    pub(super) fn conceal_references(&self, rows: &mut [Value]) {
        let hidden = |id: &Value| {
            id.as_str()
                .and_then(|v| Target::try_from(v.to_owned()).ok())
                .is_some_and(|t| !self.sees(t))
        };
        for row in rows {
            if let Some(e) = row.get("encounter")
                && (hidden(&e["animal"]) || hidden(&e["other"]))
            {
                row.as_object_mut().unwrap().remove("encounter");
            }
            for key in ["working", "outlook"] {
                if hidden(&row[key]["animal"]) {
                    row[key]["animal"] = Value::Null;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{World, world::Scene};

    #[test]
    fn light_cover_movement_and_contact_reach_change_detection() {
        let mut s = Ecology::open(123, 32, 0, None).unwrap().state;
        s.pioneer = true;
        s.rooted = None;
        let at = travel::at(16 * s.cols + 16, s.cols);
        let i = at.cell(s.cols);
        s.cells[i] = [30, 20, 0, 0, 0];
        s.canopy[i] = 0;
        s.burn_age[i] = 0;
        let mut animal = Animal {
            at,
            moving: false,
            target: Target::Rabbit(1),
            hungry: true,
            trust: 0,
            friend: None,
            poultry: false,
        };
        let noon = (0..CYCLE).max_by_key(|&t| climate::sunlight(t)).unwrap();
        let night = (0..CYCLE).min_by_key(|&t| climate::sunlight(t)).unwrap();
        let from = at.steer(1., 0., 100.);
        assert!(animal.visible_to(&s, from, noon));
        assert!(!animal.visible_to(&s, from, night));
        s.canopy[i] = 60;
        s.cells[i][2] = 40;
        assert!(!animal.visible_to(&s, from, noon));
        let mut human = Human::new(8, 0);
        human.stamina = 8;
        let spot = |distance| actions::Access {
            cols: s.cols,
            actor: None,
            home: None,
            position: at.steer(1., 0., distance),
            tick: noon,
        };
        // Guessing the id from a previous frame does not grant a valid action.
        assert_eq!(
            spot(55.).check_contact(&s, &human, Action::Drive, animal),
            Err("too_far")
        );
        assert_eq!(
            spot(32.).check_contact(&s, &human, Action::Drive, animal),
            Ok(())
        );
        animal.moving = true;
        assert!(animal.visible_to(&s, from, noon));
        assert_eq!(
            spot(55.).check_contact(&s, &human, Action::Drive, animal),
            Ok(())
        );
        animal.target = Target::Livestock(1);
        assert!(animal.visible_to(&s, from, night));
    }

    #[test]
    fn player_rows_cells_and_actions_agree_while_observers_keep_full_sight() {
        let mut world = World::open("town-pioneers", "town", 128, None).unwrap();
        let (id, key) = world.connect(None).unwrap();
        let Scene::Landscape(land) = &world.scene else {
            panic!()
        };
        let town = land.town.as_ref().unwrap();
        let (p, _) = town.wildlife.atlas_points().next().unwrap();
        let cell = format!("h{}", p.cell(world.ecology().unwrap().cols));
        let mut view = |from: Point| {
            world.players[0].x = from.x;
            world.players[0].y = from.y;
            // Rebuild camera and spatial indices from the saved position.
            let mut copy = World::open("town-pioneers", "town", 128, Some(world.save())).unwrap();
            copy.connect(Some(&key)).unwrap();
            assert!(copy.town_atlas(false).unwrap().get("dots").is_none());
            let (player, personal) = copy.project(&id).unwrap();
            assert!(player["game"]["state"]["wildlifeSight"].is_number());
            let observer = copy.observe_town(from.x, from.y).unwrap();
            assert!(observer["game"]["state"].get("wildlifeSight").is_none());
            let rows = player["entities"].as_array().unwrap();
            for action in personal["animalActions"].as_array().unwrap() {
                assert!(rows.iter().any(|e| e["id"] == action["target"]));
            }
            let mut protected = BTreeSet::new();
            for r in rows {
                if matches!(r["kind"].as_str(), Some("rabbit" | "vole" | "fox")) {
                    protected.insert(r["id"].as_str().unwrap().to_owned());
                }
            }
            for land in rows.iter().filter(|r| r["kind"] == "habitat") {
                for (kind, count, energy, nutrients) in [
                    ("rabbit", "rabbits", "rabbitEnergy", "rabbitNutrients"),
                    ("vole", "voles", "voleEnergy", "voleNutrients"),
                ] {
                    let animals = rows
                        .iter()
                        .filter(|a| a["kind"] == kind && a["cellId"] == land["id"]);
                    assert_eq!(land[count], animals.clone().count());
                    for (key, total) in [("energy", energy), ("nutrients", nutrients)] {
                        assert_eq!(
                            land[total],
                            animals
                                .clone()
                                .map(|a| a[key].as_u64().unwrap())
                                .sum::<u64>()
                        );
                    }
                }
                if let Some(fox) = land["fox"]["id"].as_u64() {
                    assert!(protected.contains(&format!("fox-{fox}")));
                }
            }
            let count = |frame: &Value| {
                frame["entities"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|e| {
                        e["cellId"] == cell && matches!(e["kind"].as_str(), Some("rabbit" | "vole"))
                    })
                    .count()
            };
            assert!(count(&observer) > 0);
            count(&player)
        };
        assert!(view(p) > 0);
        let away = p.steer(if p.x > 6400. { -1. } else { 1. }, 0., 350.);
        assert_eq!(view(away), 0);
    }
}
