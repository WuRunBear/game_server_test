import { addComponent, addEntity, createWorld, query, removeComponent, removeEntity } from "bitecs";
import type { PreyTraits } from "../../game/foraging.js";
import { bounded, fields } from "../../game/survival.js";

export type Backend = "ecs" | "scan";
export interface Diet {
  graze?: number; // Grass units requested per head.
  hunt?: number;  // Hunt below this energy after grazing and upkeep.
}
interface Body {
  id: number;
  label: string;
  cell: number;
  count: number;
  energy: number;
  nutrients: number;
  body: { energy: number; nutrients: number; upkeep: number };
}
export interface Animal extends Body, Diet {
  prey?: PreyTraits;
}

function checkDiet({ count, body }: Body, { graze, hunt }: Diet) {
  if (graze !== undefined && !(Number.isFinite(graze) && graze > 0 && graze <= 100) ||
      hunt !== undefined && (count !== 1 || !bounded(hunt, 1, body.energy))) throw new Error("Invalid diet");
}

// Both implementations use exactly the same component data. Only bitECS
// maintains a membership index. The control scans live IDs on every query.
export function population(animals: Animal[], cells: number, backend: Backend) {
  const world = backend === "ecs" ? createWorld() : undefined;
  const ids = new Map<number, number>();
  const bodies: Body[] = [], grazers: number[] = [], hunters: number[] = [], prey: PreyTraits[] = [];

  function set<T>(eid: number, component: T[], value: T | undefined) {
    if (value !== undefined) {
      if (world && component[eid] === undefined) addComponent(world, eid, component);
      component[eid] = value;
    } else if (component[eid] !== undefined) {
      if (world) removeComponent(world, eid, component);
      delete component[eid];
    }
  }

  for (const saved of animals) {
    const { graze, hunt, prey: target, ...animal } = saved;
    const { id, label, cell, count, energy, nutrients, body } = animal;
    if (!fields(animal, "id", "label", "cell", "count", "energy", "nutrients", "body") ||
        !Number.isSafeInteger(id) || !id || ids.has(id) || typeof label !== "string" || !label ||
        !bounded(cell, 0, cells - 1) || !bounded(count, 1, 100) ||
        !fields(body, "energy", "nutrients", "upkeep") || !bounded(body.energy, 1, 65535) ||
        !bounded(body.nutrients, 1, 65535) || !bounded(body.upkeep, 0, 65535) ||
        !bounded(energy, count, body.energy * count) || !bounded(nutrients, count, body.nutrients * count)) {
      throw new Error("Invalid animal");
    }
    if (target !== undefined && (!fields(target, "catchBase", "catchPerAnimal", "grassDivisor") ||
        !bounded(target.catchBase, 0, 100) || !bounded(target.catchPerAnimal, 0, 100) ||
        !bounded(target.grassDivisor, 1, 65535))) throw new Error("Invalid prey");
    checkDiet(animal, saved);
    const eid = world ? addEntity(world) : ids.size + 1;
    ids.set(id, eid);
    set(eid, bodies, animal);
    set(eid, grazers, graze);
    set(eid, hunters, hunt);
    set(eid, prey, target);
  }

  function select(component?: unknown[]): Iterable<number> {
    if (world) return query(world, component ? [bodies, component] : [bodies]);
    if (!component) return ids.values();
    const matches: number[] = [];
    for (const eid of ids.values()) if (component[eid] !== undefined) matches.push(eid);
    return matches;
  }

  function setDiet(id: number, diet: Diet) {
    const eid = ids.get(id);
    if (eid === undefined) throw new Error("Unknown animal");
    checkDiet(bodies[eid]!, diet);
    set(eid, grazers, diet.graze);
    set(eid, hunters, diet.hunt);
  }

  function remove(eid: number) {
    if (world) removeEntity(world, eid);
    ids.delete(bodies[eid]!.id);
    for (const component of [bodies, grazers, hunters, prey]) delete component[eid];
  }

  function save(): Animal[] {
    const result: Animal[] = [];
    for (const eid of select()) {
      const animal: Animal = { ...bodies[eid]! };
      if (grazers[eid] !== undefined) animal.graze = grazers[eid];
      if (hunters[eid] !== undefined) animal.hunt = hunters[eid];
      if (prey[eid] !== undefined) animal.prey = prey[eid];
      result.push(animal);
    }
    return result.sort((a, b) => a.id - b.id);
  }

  return { bodies, grazers, hunters, prey, select, setDiet, remove, save, runtimeId: (id: number) => ids.get(id) };
}
