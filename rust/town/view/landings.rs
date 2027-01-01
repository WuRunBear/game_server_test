//! Group founders by where they arrived, even after moving or dying.
use super::*;
use crate::environment::{DEEP, sample};

impl crate::World {
    /// One row per initial landing, excluding descendants. Only computed for
    /// explicit surveys, never supplied to the residents or a live frame.
    pub fn town_landing_census(&self) -> Option<Vec<Value>> {
        let crate::world::Scene::Landscape(l) = &self.scene else {
            return None;
        };
        let town = l.town.as_ref()?;
        let sites = town.stores.landings?;
        let founders = town.residents.get(..town.stores.founders())?;
        let size = founders.len() / sites.len();
        let s = &l.eco.state;
        Some(
            sites.into_iter()
                .zip(founders.chunks_exact(size))
                .enumerate()
                .map(|(group, (site, people))| {
                    let center = travel::at(site, s.cols);
                    let mut survey = behavior::HousingSurvey::default();
                    let mut scouts = 0u64;
                    let mut alive = 0_u32;
                    let mut housed = 0_u32;
                    let (mut ill, mut drowned, mut away, mut home_away) = (0, 0, 0, 0);
                    let (mut submerged, mut wet_homes, mut deep_homes) = (0, 0, 0);
                    let (mut distance, mut home_distance) = (0., 0.);
                    let (mut floods, mut evacuations, mut moves, mut carried) = (0, 0, 0, 0);
                    for (slot, r) in people.iter().enumerate() {
                        // Count every event in a person's life. Death must
                        // not make past moves or immersions disappear.
                        floods += r.body.climate_log.floods;
                        if let Some(o) = &r.outlook {
                            let view = o.view(s.seed, group * size + slot,r);
                            let total = |key: &str| view["housing"][key].as_u64().unwrap_or(0);
                            evacuations += total("evacuations");
                            scouts += o.scouting_legs();
                            moves += total("moves");
                            carried += total("carried");
                        }
                        if !r.body.alive() {
                            drowned += u32::from(r.body.vital.death == Some(life::Death::Drowned));
                            continue;
                        }
                        alive += 1;
                        ill += u32::from(r.body.vital.sick > 0);
                        let p = r.motion.position;
                        let gap = center.distance_squared(p).sqrt();
                        distance += gap;
                        away += u32::from(gap > actions::SIGHT);
                        submerged += u32::from(sample(s, p).depth > DEEP);
                        if let Some(home) = r.house() {
                            housed += 1;
                            let house = travel::at(home, s.cols);
                            let gap = center.distance_squared(house).sqrt();
                            home_distance += gap;
                            home_away += u32::from(gap > actions::SIGHT);
                            let depth = sample(s, house).depth;
                            wet_homes += u32::from(depth > 0);
                            if depth > DEEP {
                                deep_homes += 1;
                                survey.count(town, s, self.tick(), group * size + slot);
                            }
                        }
                    }
                    json!({
                        "day":s.day, "group":group+1, "site":site, "founders":people.len(),
                        "originDepth":sample(s, center).depth,
                        "alive":alive, "ill":ill, "housed":housed, "away":away, "homeAway":home_away,
                        "meanDistance":(distance / f64::from(alive.max(1))).round() as u64,
                        "meanHomeDistance":(home_distance / f64::from(housed.max(1))).round() as u64,
                        "submerged":submerged, "wetHomes":wet_homes, "deepHomes":deep_homes,
                        "drowned":drowned, "floods":floods, "evacuations":evacuations,
                        "moves":moves, "carried":carried,
                        "deepInSight":survey.in_sight, "deepWarned":survey.warned,
                        "deepSeeking":survey.seeking, "deepMaterials":survey.materials,
                        "deepPlots":survey.plots, "deepStart":survey.start,
                        "deepContribute":survey.contribute, "deepSettle":survey.settle,
                        "deepBuilding":survey.building, "deepSettling":survey.settling, "scouts":scouts,
                    })
                })
                .collect(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{World, world::Scene};

    #[test]
    fn an_address_a_trip_and_a_founding_site_are_distinct() {
        let mut w = World::open("town-pioneers", "town", 128, None).unwrap();
        let Scene::Landscape(l) = &mut w.scene else {
            panic!();
        };
        let town = l.town.as_mut().unwrap();
        let s = &mut l.eco.state;
        let [origin, far, ..] = town.stores.landings.unwrap();
        let distance = travel::at(far, s.cols)
            .distance_squared(travel::at(origin, s.cols))
            .sqrt();
        // Synthetic households keep a member at the old landing after
        // changing address and another away on a trip from their old home.
        town.residents[0].kin.house = Some(far);
        town.residents[1].kin.house = Some(origin);
        town.residents[1].motion.position = travel::at(far, s.cols);
        town.residents[1].cell = far;
        // As with a birth, an appended resident is outside every cohort.
        let child = town.residents[0].clone();
        town.residents.push(child);
        for r in &mut town.residents[30..60] {
            r.body.climate_log.floods = 2;
            r.body.exposure.air = 0;
            r.body.die(s, r.motion.position, 1, life::Death::Drowned);
            r.stop(s, 1);
        }
        let before = w.save();
        let rows = w.town_landing_census().unwrap();
        assert!(w.save() == before);
        assert_eq!(rows.len(), 10);
        let first = &rows[0];
        assert_eq!(first["alive"], 30);
        assert_eq!(first["housed"], 2);
        assert_eq!(first["away"], 1);
        assert_eq!(first["homeAway"], 1);
        assert_eq!(first["meanHomeDistance"], (distance / 2.).round() as u64);
        assert_eq!(rows[1]["drowned"], 30);
        assert_eq!(rows[1]["floods"], 60);
        for key in [
            "alive",
            "housed",
            "ill",
            "away",
            "meanDistance",
            "meanHomeDistance",
        ] {
            assert_eq!(rows[1][key], 0, "{key}");
        }
        assert_eq!(
            rows.iter()
                .map(|g| g["alive"].as_u64().unwrap())
                .sum::<u64>(),
            270
        );
    }
}
