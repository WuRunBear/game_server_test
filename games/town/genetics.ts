/**
 * Deterministic heritable genomes (animal diploid 9-locus and resident
 * temperament 5-locus), phenotype expression, founder generation, Mendelian
 * recombination and bounded mutation.
 *
 * All alleles are integers 0..1000; phenotype helpers return 0..1 as the mean
 * of the two alleles. No wall-clock time or Math.random is used.
 */
import type {
  AnimalGenomeComponent,
  AnimalGenomeLoci,
  ResidentGenomeComponent,
  ResidentGenomeLoci,
} from "./components.js";
import {
  ANIMAL_GENE_LOCI,
  RESIDENT_GENE_LOCI,
  SPECIES_LIFECYCLE,
  type AnimalGeneLocus,
  type AnimalSex,
  type AnimalSpecies,
  type DiploidPair,
  type ResidentGeneLocus,
} from "./content.js";
import { clamp, hash32, hashString } from "./random.js";

export const GENE_MIN = 0;
export const GENE_MAX = 1000;
export const MUTATION_MAX_DELTA = 90;

export type AnimalPhenotypes = Record<AnimalGeneLocus, number>;
export type ResidentTemperament = Record<ResidentGeneLocus, number>;

function clampAllele(value: number): number {
  return clamp(Math.round(value), GENE_MIN, GENE_MAX);
}

/** Express a diploid allele pair as a 0..1 phenotype (mean of both alleles). */
export function pairPhenotype(pair: DiploidPair): number {
  return clamp(((pair[0] + pair[1]) / 2) / GENE_MAX, 0, 1);
}

export function expressAnimalGenome(genome: AnimalGenomeComponent): AnimalPhenotypes {
  const out = {} as AnimalPhenotypes;
  for (const locus of ANIMAL_GENE_LOCI) {
    out[locus] = pairPhenotype(genome.loci[locus]);
  }
  return out;
}

export function animalPhenotype(genome: AnimalGenomeComponent, locus: AnimalGeneLocus): number {
  return pairPhenotype(genome.loci[locus]);
}

export function expressResidentGenome(genome: ResidentGenomeComponent): ResidentTemperament {
  const out = {} as ResidentTemperament;
  for (const locus of RESIDENT_GENE_LOCI) {
    out[locus] = pairPhenotype(genome.loci[locus]);
  }
  return out;
}

export function residentPhenotype(
  genome: ResidentGenomeComponent,
  locus: ResidentGeneLocus,
): number {
  return pairPhenotype(genome.loci[locus]);
}

function founderAnimalLoci(
  seed: number,
  speciesCode: number,
  variant: number,
): AnimalGenomeLoci {
  const loci = {} as AnimalGenomeLoci;
  for (let i = 0; i < ANIMAL_GENE_LOCI.length; i += 1) {
    const locus = ANIMAL_GENE_LOCI[i]!;
    const a = hash32(seed, speciesCode, variant, i, 0, 1001) % 1001;
    const b = hash32(seed, speciesCode, variant, i, 1, 1001) % 1001;
    loci[locus] = [clampAllele(a), clampAllele(b)];
  }
  return loci;
}

/** Deterministic founder animal genome (generation 0, no parents). */
export function founderAnimalGenome(
  seed: number,
  species: AnimalSpecies,
  variant: number,
): AnimalGenomeComponent {
  const speciesCode = hashString(species);
  return {
    species,
    generation: 0,
    lineageId: `${species}-L${variant}`,
    parentIds: [null, null],
    birthTick: 0,
    loci: founderAnimalLoci(seed, speciesCode, variant),
  };
}

function founderResidentLoci(
  seed: number,
  index: number,
  idHash: number,
): ResidentGenomeLoci {
  const loci = {} as ResidentGenomeLoci;
  for (let i = 0; i < RESIDENT_GENE_LOCI.length; i += 1) {
    const locus = RESIDENT_GENE_LOCI[i]!;
    const a = hash32(seed, index, idHash, i, 0, 651) % 1001;
    const b = hash32(seed, index, idHash, i, 1, 651) % 1001;
    loci[locus] = [clampAllele(a), clampAllele(b)];
  }
  return loci;
}

/** Deterministic founder resident temperament genome (generation 0). */
export function founderResidentGenome(
  seed: number,
  index: number,
  info: { id: string },
): ResidentGenomeComponent {
  const idHash = hashString(info.id);
  return {
    generation: 0,
    lineageId: `resident-L${index + 1}`,
    parentIds: [null, null],
    birthTick: 0,
    loci: founderResidentLoci(seed, index, idHash),
  };
}

/**
 * One bounded mutation step: with probability `rate` shifts the allele by a
 * deterministic nonzero delta up to MUTATION_MAX_DELTA, clamped to 0..1000.
 */
export function mutateAllele(
  allele: number,
  rate: number,
  rollUint: number,
  deltaUint: number,
): number {
  if (rate <= 0) return allele;
  const probability = (rollUint >>> 0) / 4294967296;
  if (probability >= rate) return allele;
  const sign = (deltaUint & 1) === 0 ? -1 : 1;
  const magnitude = 1 + (((deltaUint >>> 1) >>> 0) % MUTATION_MAX_DELTA);
  return clampAllele(allele + sign * magnitude);
}

export interface AnimalInheritanceParams {
  seed: number;
  species: AnimalSpecies;
  motherGenome: AnimalGenomeComponent;
  motherId: number;
  /** Persisted paternal loci from the mother's pregnancy (father may be dead). */
  sireLoci: AnimalGenomeLoci;
  sireId: number | null;
  sireGeneration: number;
  birthTick: number;
  litterIndex: number;
  /** Index of this newborn within the litter (0..litterSize-1). */
  offspringIndex: number;
  mutationRate: number;
}

/** Mendelian recombination + per-allele mutation for one newborn animal. */
export function inheritAnimalGenome(params: AnimalInheritanceParams): AnimalGenomeComponent {
  const {
    seed,
    species,
    motherGenome,
    motherId,
    sireLoci,
    sireId,
    sireGeneration,
    birthTick,
    litterIndex,
    offspringIndex,
    mutationRate,
  } = params;
  const sireCode = sireId ?? 0;
  const loci = {} as AnimalGenomeLoci;
  for (let i = 0; i < ANIMAL_GENE_LOCI.length; i += 1) {
    const locus = ANIMAL_GENE_LOCI[i]!;
    const motherPair = motherGenome.loci[locus];
    const sirePair = sireLoci[locus];
    const motherChoice = hash32(seed, birthTick, motherId, sireCode, litterIndex, offspringIndex, i, 0) % 2;
    const fatherChoice = hash32(seed, birthTick, motherId, sireCode, litterIndex, offspringIndex, i, 1) % 2;
    const inheritedMother = motherPair[motherChoice]!;
    const inheritedFather = sirePair[fatherChoice]!;
    const motherMutated = mutateAllele(
      inheritedMother,
      mutationRate,
      hash32(seed, birthTick, motherId, sireCode, locus.length, litterIndex, offspringIndex, i, 10),
      hash32(seed, birthTick, motherId, sireCode, litterIndex, offspringIndex, i, 11),
    );
    const fatherMutated = mutateAllele(
      inheritedFather,
      mutationRate,
      hash32(seed, birthTick, motherId, sireCode, litterIndex, offspringIndex, i, 20),
      hash32(seed, birthTick, motherId, sireCode, litterIndex, offspringIndex, i, 21),
    );
    loci[locus] = [motherMutated, fatherMutated];
  }
  return {
    species,
    generation: Math.max(motherGenome.generation, sireGeneration) + 1,
    lineageId: motherGenome.lineageId,
    parentIds: [motherId, sireId],
    birthTick,
    loci,
  };
}

/** Deterministic sex for a newborn (roughly 50/50). */
export function sexForBirth(
  seed: number,
  birthTick: number,
  motherId: number,
  offspringIndex: number,
): AnimalSex {
  return hash32(seed, birthTick, motherId, offspringIndex, 0x5e7) % 2 === 0 ? "female" : "male";
}

/** Deterministic litter size at conception from fertility phenotype and parents. */
export function conceiveLitterSize(
  seed: number,
  species: AnimalSpecies,
  fertilityPhenotype: number,
  tick: number,
  motherId: number,
  sireId: number | null,
): number {
  const def = SPECIES_LIFECYCLE[species];
  const roll = (hash32(seed, tick, motherId, sireId ?? 0, 0x1177) % 1000) / 1000;
  const scaled = clamp(fertilityPhenotype * (0.85 + 0.3 * roll), 0, 1);
  return clamp(1 + Math.floor(scaled * (def.maxLitter - 1)), 1, def.maxLitter);
}

/** Deterministic founder sex (balanced across founder variants). */
export function founderAnimalSex(variant: number): AnimalSex {
  return variant % 2 === 0 ? "female" : "male";
}

/** Expected fraction of alleles changed per generation at a mutation rate. */
export function expectedMutationFraction(mutationRate: number): number {
  return clamp(mutationRate, 0, 1);
}

export interface ResidentInheritanceParams {
  seed: number;
  motherGenome: ResidentGenomeComponent;
  motherId: number;
  fatherGenome: ResidentGenomeComponent;
  fatherId: number | null;
  birthTick: number;
  /** Index of this newborn within the pregnancy (0..litterSize-1). */
  offspringIndex: number;
  mutationRate: number;
}

/** Mendelian recombination + per-allele mutation for one newborn resident. */
export function inheritResidentGenome(
  params: ResidentInheritanceParams,
): ResidentGenomeComponent {
  const {
    seed,
    motherGenome,
    motherId,
    fatherGenome,
    fatherId,
    birthTick,
    offspringIndex,
    mutationRate,
  } = params;
  const fatherCode = fatherId ?? 0;
  const loci = {} as ResidentGenomeLoci;
  for (let i = 0; i < RESIDENT_GENE_LOCI.length; i += 1) {
    const locus = RESIDENT_GENE_LOCI[i]!;
    const motherPair = motherGenome.loci[locus];
    const fatherPair = fatherGenome.loci[locus];
    const motherChoice = hash32(seed, birthTick, motherId, fatherCode, offspringIndex, i, 0) % 2;
    const fatherChoice = hash32(seed, birthTick, motherId, fatherCode, offspringIndex, i, 1) % 2;
    const inheritedMother = motherPair[motherChoice]!;
    const inheritedFather = fatherPair[fatherChoice]!;
    const motherMutated = mutateAllele(
      inheritedMother,
      mutationRate,
      hash32(seed, birthTick, motherId, fatherCode, locus.length, offspringIndex, i, 10),
      hash32(seed, birthTick, motherId, fatherCode, offspringIndex, i, 11),
    );
    const fatherMutated = mutateAllele(
      inheritedFather,
      mutationRate,
      hash32(seed, birthTick, motherId, fatherCode, locus.length, offspringIndex, i, 20),
      hash32(seed, birthTick, motherId, fatherCode, offspringIndex, i, 21),
    );
    loci[locus] = [motherMutated, fatherMutated];
  }
  return {
    generation: Math.max(motherGenome.generation, fatherGenome.generation) + 1,
    lineageId: motherGenome.lineageId,
    parentIds: [motherId, fatherId],
    birthTick,
    loci,
  };
}

/** Deep-copy a resident genome (used when storing paternal material in a pregnancy). */
export function cloneResidentGenome(genome: ResidentGenomeComponent): ResidentGenomeComponent {
  const loci = {} as ResidentGenomeLoci;
  for (const locus of RESIDENT_GENE_LOCI) {
    const pair = genome.loci[locus];
    loci[locus] = [pair[0], pair[1]];
  }
  return {
    generation: genome.generation,
    lineageId: genome.lineageId,
    parentIds: [genome.parentIds[0], genome.parentIds[1]],
    birthTick: genome.birthTick,
    loci,
  };
}

/** Deep-copy a diploid loci record (used when storing paternal material in a pregnancy). */
export function cloneAnimalLoci(loci: AnimalGenomeLoci): AnimalGenomeLoci {
  const out = {} as AnimalGenomeLoci;
  for (const locus of ANIMAL_GENE_LOCI) {
    const pair = loci[locus];
    out[locus] = [pair[0], pair[1]];
  }
  return out;
}
