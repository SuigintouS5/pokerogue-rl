import type { BattleScene } from "#app/battle-scene";
import { VALUE_REDUCTION_MAX } from "#app/constants";
import { speciesDataRegistry } from "#app/global-species-data-registry";
import { speciesEggMoves } from "#balance/egg-moves";
import { getPassiveCandyCount, getSameSpeciesEggCandyCounts, getValueReductionCandyCounts } from "#balance/starters";
import { allAbilities, allMoves } from "#data/data-lists";
import { Egg, type IEggOptions } from "#data/egg";
import { Gender } from "#data/gender";
import { getNatureStatMultiplier } from "#data/nature";
import { getTypeDamageMultiplier } from "#data/type";
import { AbilityAttr } from "#enums/ability-attr";
import { DexAttr } from "#enums/dex-attr";
import { EggSourceType } from "#enums/egg-source-types";
import { EggTier } from "#enums/egg-type";
import { MoveCategory } from "#enums/move-category";
import type { MoveId } from "#enums/move-id";
import type { Nature } from "#enums/nature";
import { Passive as PassiveAttr } from "#enums/passive";
import { PokemonType } from "#enums/pokemon-type";
import { SpeciesId } from "#enums/species-id";
import { EFFECTIVE_STATS, Stat } from "#enums/stat";
import { VoucherType } from "#enums/voucher-type";
import type { Variant } from "#sprites/variant";
import { EggData } from "#system/egg-data";
import { RibbonData } from "#system/ribbon-data";
import type { Starter, StarterMoveset } from "#types/save-data";
import { scoreMoveForLearnset } from "./tactical-planner";

export type GachaMachineName = "move_up" | "legendary_up" | "shiny_up";

export interface AutoGachaSummary {
  eggsPulled: number;
  passivesUnlocked: number;
  costReductionsBought: number;
  speciesEggsBought: number;
  vouchersRemaining: number;
  eggsInIncubator: number;
  unlockedStarters: number;
  unlockedEggMoves: number;
}

export interface MetaProgressionSnapshot {
  dexData: Record<number, any>;
  starterData: Record<number, any>;
  voucherCounts: Record<number, number>;
  eggs: EggData[];
  eggPity?: number[];
  unlockPity?: number[];
}

const MAX_EGG_STORAGE = 99;

const VOUCHER_PULL_CONFIG: Array<{ type: VoucherType; count: number; guaranteedTier: EggTier }> = [
  { type: VoucherType.GOLDEN, count: 25, guaranteedTier: EggTier.EPIC },
  { type: VoucherType.PREMIUM, count: 10, guaranteedTier: EggTier.EPIC },
  { type: VoucherType.PLUS, count: 5, guaranteedTier: EggTier.RARE },
  { type: VoucherType.REGULAR, count: 1, guaranteedTier: EggTier.COMMON },
];

export function gachaMachineToSourceType(machine: GachaMachineName = "move_up"): EggSourceType {
  switch (machine) {
    case "legendary_up":
      return EggSourceType.GACHA_LEGENDARY;
    case "shiny_up":
      return EggSourceType.GACHA_SHINY;
    case "move_up":
    default:
      return EggSourceType.GACHA_MOVE;
  }
}

export function countMetaStats(scene: BattleScene): {
  vouchersRemaining: number;
  eggsInIncubator: number;
  unlockedStarters: number;
  unlockedEggMoves: number;
} {
  const gd = scene.gameData;
  const vouchersRemaining = Object.values(gd?.voucherCounts ?? {}).reduce((a, b) => a + (Number(b) || 0), 0);
  const eggsInIncubator = gd?.eggs?.length ?? 0;

  let unlockedStarters = 0;
  let unlockedEggMoves = 0;
  const dexData = gd?.dexData ?? {};
  const starterData = gd?.starterData ?? {};

  for (const [idStr, entry] of Object.entries(dexData)) {
    const dex = entry as any;
    if (dex && ((dex.caughtCount ?? 0) > 0 || (dex.hatchedCount ?? 0) > 0 || (dex.caughtAttr ?? 0n) > 0n)) {
      unlockedStarters++;
      const sEntry = (starterData as any)[idStr];
      if (sEntry && typeof sEntry.eggMoves === "number" && sEntry.eggMoves > 0) {
        let mask = sEntry.eggMoves;
        while (mask > 0) {
          unlockedEggMoves += mask & 1;
          mask >>= 1;
        }
      }
    }
  }

  return { vouchersRemaining, eggsInIncubator, unlockedStarters, unlockedEggMoves };
}

/**
 * Automatically spends Candies on unlocked starters in optimal priority order:
 * 1. Unlock Passive Ability (biggest power spike)
 * 2. Reduce Starter Cost (up to VALUE_REDUCTION_MAX = 2)
 * 3. Buy Same-Species Egg (once Passive + Cost Reductions are maxed, if incubator has space)
 */
/**
 * Returns true if a starter is ALREADY 100% maxed out across all 7 progression pillars:
 * 1) Passive unlocked, 2) Max Cost Reduction, 3) All 4 Egg Moves, 4) 6x31 IVs,
 * 5) Full Shiny (T1 + T2 + T3), 6) All Species Abilities, 7) Optimal Nature unlocked!
 * When true, skip buying redundant Same-Species Eggs so candy/incubator slots go to unfinished starters & vouchers.
 */
function isStarterFullyMaxed(scene: BattleScene, speciesId: SpeciesId, dex: any, entry: any): boolean {
  if (!dex || !entry) {
    return false;
  }
  // 1) Passive & 2) Cost Reduction
  if ((entry.passiveAttr & PassiveAttr.UNLOCKED) === 0) {
    return false;
  }
  if ((entry.valueReduction ?? 0) < VALUE_REDUCTION_MAX) {
    return false;
  }
  // 3) All Egg Moves unlocked
  const eggMoveList = (speciesEggMoves as any)?.[speciesId] as MoveId[] | undefined;
  const expectedEggMoves = Array.isArray(eggMoveList) ? eggMoveList.filter(Boolean).length : 4;
  const eggMask = Number(entry.eggMoves) || 0;
  for (let i = 0; i < expectedEggMoves; i++) {
    if ((eggMask & (1 << i)) === 0) {
      return false;
    }
  }
  // 4) All 6 IVs == 31
  const ivs = dex.ivs;
  if (!Array.isArray(ivs) || ivs.length < 6 || ivs.some((v: number) => (v ?? 0) < 31)) {
    return false;
  }
  // 5) Full Shiny (Tier 1 + Tier 2 + Tier 3)
  const caughtAttr = parseMaybeBigInt(dex.caughtAttr);
  if (
    (caughtAttr & DexAttr.SHINY) === 0n
    || (caughtAttr & DexAttr.VARIANT_2) === 0n
    || (caughtAttr & DexAttr.VARIANT_3) === 0n
  ) {
    return false;
  }
  // 6) All Abilities available on the species unlocked
  let species: any;
  try {
    species = speciesDataRegistry.getSpecies(speciesId);
  } catch {
    return false;
  }
  if (!species) {
    return false;
  }
  const abAttr = Number(entry.abilityAttr) || 0;
  if (species.ability1 && (abAttr & AbilityAttr.ABILITY_1) === 0) {
    return false;
  }
  if (species.ability2 && (abAttr & AbilityAttr.ABILITY_2) === 0) {
    return false;
  }
  if (species.abilityHidden && (abAttr & AbilityAttr.ABILITY_HIDDEN) === 0) {
    return false;
  }
  // 7) Optimal Nature for this starter's full evolution/form profile is already unlocked
  const natureAttr = Number(dex.natureAttr) || 0;
  const unlockedNatures: Nature[] = scene.gameData?.getNaturesForAttr?.(natureAttr) ?? [];
  const allNaturesDex = { natureAttr: (1 << 25) - 1 };
  const idealNature = pickBestUnlockedNature(scene, allNaturesDex, species, eggMoveList ?? [], 0 as Nature);
  if (!unlockedNatures.includes(idealNature)) {
    return false;
  }
  return true;
}

export function runAutoCandyUpgrades(scene: BattleScene): {
  passivesUnlocked: number;
  costReductionsBought: number;
  speciesEggsBought: number;
} {
  const gd = scene.gameData;
  const starterData = gd?.starterData ?? {};
  const dexData = gd?.dexData ?? {};
  let passivesUnlocked = 0;
  let costReductionsBought = 0;
  let speciesEggsBought = 0;

  for (const [idStr, rawEntry] of Object.entries(starterData)) {
    const entry = rawEntry as any;
    if (!entry || typeof entry.candyCount !== "number" || entry.candyCount <= 0) {
      continue;
    }

    const dex = (dexData as any)[idStr];
    const isUnlocked =
      dex && ((dex.caughtCount ?? 0) > 0 || (dex.hatchedCount ?? 0) > 0 || (dex.caughtAttr ?? 0n) > 0n);
    if (!isUnlocked) {
      continue;
    }

    const speciesId = Number(idStr) as SpeciesId;
    let baseCost: number;
    try {
      baseCost = speciesDataRegistry.getStarterCost(speciesId);
    } catch {
      continue;
    }
    if (!Number.isFinite(baseCost) || baseCost <= 0) {
      continue;
    }

    // 1. Unlock Passive Ability
    const passiveAttr: number = entry.passiveAttr ?? 0;
    if (!(passiveAttr & PassiveAttr.UNLOCKED)) {
      const passiveCost = getPassiveCandyCount(baseCost as any);
      if (entry.candyCount >= passiveCost) {
        entry.candyCount -= passiveCost;
        entry.passiveAttr = passiveAttr | PassiveAttr.UNLOCKED | PassiveAttr.ENABLED;
        passivesUnlocked++;
      }
    }

    // 2. Cost Reductions (up to VALUE_REDUCTION_MAX)
    while ((entry.valueReduction ?? 0) < VALUE_REDUCTION_MAX) {
      const vr = entry.valueReduction ?? 0;
      const reductionCost = getValueReductionCandyCounts(baseCost as any)[vr];
      if (reductionCost === undefined || entry.candyCount < reductionCost) {
        break;
      }
      entry.candyCount -= reductionCost;
      entry.valueReduction = vr + 1;
      costReductionsBought++;
    }

    // 3. Same-Species Egg (once Passive + Cost Reductions are maxed, SKIP if starter is already 100% maxed!)
    if (
      (entry.passiveAttr & PassiveAttr.UNLOCKED) !== 0
      && (entry.valueReduction ?? 0) >= VALUE_REDUCTION_MAX
      && !isStarterFullyMaxed(scene, speciesId, dex, entry)
      && Array.isArray(gd.eggs)
    ) {
      const eggCost = getSameSpeciesEggCandyCounts(baseCost as any);
      while (entry.candyCount >= eggCost && gd.eggs.length < MAX_EGG_STORAGE) {
        entry.candyCount -= eggCost;
        new Egg({
          pulled: true,
          sourceType: EggSourceType.SAME_SPECIES_EGG,
          species: speciesId,
        });
        speciesEggsBought++;
      }
    }
  }

  return { passivesUnlocked, costReductionsBought, speciesEggsBought };
}

/**
 * Automatically spends available Egg Vouchers on the selected gacha machine
 * AND spends available Candies on Passive / Cost Reduction / Same-Species Eggs.
 */
export function runAutoGacha(scene: BattleScene, machine: GachaMachineName = "move_up"): AutoGachaSummary {
  const gd = scene.gameData;
  const sourceType = gachaMachineToSourceType(machine);
  let eggsPulled = 0;

  // First spend candies (Passive -> Cost Reduction -> Same-Species Eggs)
  const candyReport = runAutoCandyUpgrades(scene);

  if (gd?.voucherCounts && Array.isArray(gd.eggs)) {
    for (const cfg of VOUCHER_PULL_CONFIG) {
      while ((gd.voucherCounts[cfg.type] ?? 0) > 0 && gd.eggs.length + cfg.count <= MAX_EGG_STORAGE) {
        gd.voucherCounts[cfg.type] = Math.max(0, (gd.voucherCounts[cfg.type] ?? 0) - 1);
        const batch: Egg[] = [];
        for (let i = 1; i <= cfg.count; i++) {
          const opts: IEggOptions = { pulled: true, sourceType };
          if (
            i === cfg.count
            && cfg.guaranteedTier !== EggTier.COMMON
            && !batch.some(e => e.tier >= cfg.guaranteedTier)
          ) {
            opts.tier = cfg.guaranteedTier;
          }
          batch.push(new Egg(opts));
        }
        eggsPulled += batch.length;
      }
    }
  }

  const stats = countMetaStats(scene);
  return {
    eggsPulled: eggsPulled + candyReport.speciesEggsBought,
    ...candyReport,
    ...stats,
  };
}

/**
 * Spend ALL available Vouchers & Same-Species Candy Eggs on `machine`, hatch every egg
 * via PokéRogue's real `Egg.generatePlayerPokemon()` + `setPokemonCaught` + `setEggMoveUnlocked`,
 * and auto-unlock Passives & Cost Reductions!
 */
export async function spendAndHatchAllVouchers(
  scene: BattleScene,
  machine: GachaMachineName = "move_up",
): Promise<AutoGachaSummary & { totalHatched: number }> {
  const gd = scene.gameData;
  let totalPulled = 0;
  let totalHatched = 0;
  let totalPassives = 0;
  let totalCostReds = 0;
  let totalSpeciesEggs = 0;

  for (let round = 0; round < 80; round++) {
    const res = runAutoGacha(scene, machine);
    totalPulled += res.eggsPulled;
    totalPassives += res.passivesUnlocked;
    totalCostReds += res.costReductionsBought;
    totalSpeciesEggs += res.speciesEggsBought;

    const eggs = [...(gd.eggs ?? [])];
    if (eggs.length === 0) {
      break;
    }
    gd.eggs = [];

    for (const egg of eggs) {
      try {
        const pokemon = egg.generatePlayerPokemon();
        const eggMoveIndex = egg.eggMoveIndex;
        gd.updateSpeciesDexIvs(pokemon.species.speciesId, pokemon.ivs);
        await gd.setPokemonCaught(pokemon, true, true);
        await gd.setEggMoveUnlocked(pokemon.species, eggMoveIndex);
        totalHatched++;
      } catch {
        // skip any malformed egg safely
      }
    }
  }

  // Final candy sweep after all eggs hatch
  const finalCandy = runAutoCandyUpgrades(scene);
  totalPassives += finalCandy.passivesUnlocked;
  totalCostReds += finalCandy.costReductionsBought;
  totalSpeciesEggs += finalCandy.speciesEggsBought;

  const stats = countMetaStats(scene);
  return {
    eggsPulled: totalPulled,
    totalHatched,
    passivesUnlocked: totalPassives,
    costReductionsBought: totalCostReds,
    speciesEggsBought: totalSpeciesEggs,
    ...stats,
  };
}

/**
 * Snapshot persistent meta-progression (`dexData`, `starterData`, `voucherCounts`, `eggs`)
 * so it survives `GameManager` resets across episodes.
 */
export function snapshotMetaProgression(scene: BattleScene): MetaProgressionSnapshot {
  const gd = scene.gameData;
  const serializeBigInts = (obj: unknown) =>
    JSON.parse(JSON.stringify(obj, (_k, v) => (typeof v === "bigint" ? `${v.toString()}n` : v)));

  return {
    dexData: serializeBigInts(gd.dexData),
    starterData: serializeBigInts(gd.starterData),
    voucherCounts: { ...gd.voucherCounts },
    eggs: (gd.eggs ?? []).map(e => new EggData(e)),
    eggPity: Array.isArray((gd as any).eggPity) ? [...(gd as any).eggPity] : undefined,
    unlockPity: Array.isArray((gd as any).unlockPity) ? [...(gd as any).unlockPity] : undefined,
  };
}

/**
 * Restore a previously captured meta-progression snapshot onto `scene.gameData`.
 */
export function restoreMetaProgression(scene: BattleScene, snap: MetaProgressionSnapshot): void {
  const gd = scene.gameData;
  const reviveBigInts = (obj: unknown) =>
    JSON.parse(JSON.stringify(obj), (_k, v) =>
      typeof v === "string" && /^\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v,
    );

  if (snap.dexData) {
    const revivedDex = reviveBigInts(snap.dexData) as Record<string, any>;
    for (const entry of Object.values(revivedDex)) {
      if (entry && typeof entry === "object") {
        entry.ribbons =
          entry.ribbons instanceof RibbonData
            ? entry.ribbons
            : RibbonData.fromJSON(typeof entry.ribbons === "number" ? entry.ribbons : (entry.ribbons?.value ?? 0));
      }
    }
    Object.assign(gd.dexData, revivedDex);
  }
  if (snap.starterData) {
    Object.assign(gd.starterData, reviveBigInts(snap.starterData));
  }
  if (snap.voucherCounts) {
    Object.assign(gd.voucherCounts, snap.voucherCounts);
  }
  if (Array.isArray(snap.eggs)) {
    gd.eggs = snap.eggs.map(ed => new Egg(ed as any));
  }
  if (snap.eggPity && Array.isArray((gd as any).eggPity)) {
    (gd as any).eggPity = [...snap.eggPity];
  }
  if (snap.unlockPity && Array.isArray((gd as any).unlockPity)) {
    (gd as any).unlockPity = [...snap.unlockPity];
  }
}

function parseMaybeBigInt(v: unknown): bigint {
  if (typeof v === "bigint") {
    return v;
  }
  if (typeof v === "number" && Number.isFinite(v)) {
    return BigInt(Math.trunc(v));
  }
  if (typeof v === "string") {
    const cleaned = v.endsWith("n") ? v.slice(0, -1) : v;
    if (/^\d+$/.test(cleaned)) {
      return BigInt(cleaned);
    }
  }
  return 0n;
}

/**
 * Safely merge two MetaProgressionSnapshots (union of unlocks, Egg Moves, Passives, IVs, Cost Reductions)
 * so multiple parallel RL workers and the browser never overwrite each other's permanent unlocks.
 */
export function mergeMetaProgressionSnapshots(
  base: MetaProgressionSnapshot,
  incoming: MetaProgressionSnapshot,
): MetaProgressionSnapshot {
  const mergedDex: Record<number, any> = { ...(base.dexData ?? {}) };
  for (const [idStr, incRaw] of Object.entries(incoming.dexData ?? {})) {
    const id = Number(idStr);
    const prev = mergedDex[id];
    const inc = incRaw as any;
    if (!prev) {
      mergedDex[id] = inc;
      continue;
    }
    const mergedIvs =
      Array.isArray(prev.ivs) && Array.isArray(inc.ivs)
        ? prev.ivs.map((v: number, idx: number) => Math.max(v ?? 0, inc.ivs[idx] ?? 0))
        : (inc.ivs ?? prev.ivs);
    mergedDex[id] = {
      ...prev,
      ...inc,
      seenCount: Math.max(prev.seenCount ?? 0, inc.seenCount ?? 0),
      caughtCount: Math.max(prev.caughtCount ?? 0, inc.caughtCount ?? 0),
      hatchedCount: Math.max(prev.hatchedCount ?? 0, inc.hatchedCount ?? 0),
      seenAttr: `${(parseMaybeBigInt(prev.seenAttr) | parseMaybeBigInt(inc.seenAttr)).toString()}n`,
      caughtAttr: `${(parseMaybeBigInt(prev.caughtAttr) | parseMaybeBigInt(inc.caughtAttr)).toString()}n`,
      natureAttr: (Number(prev.natureAttr) || 0) | (Number(inc.natureAttr) || 0),
      ivs: mergedIvs,
    };
  }

  const mergedStarter: Record<number, any> = { ...(base.starterData ?? {}) };
  for (const [idStr, incRaw] of Object.entries(incoming.starterData ?? {})) {
    const id = Number(idStr);
    const prev = mergedStarter[id];
    const inc = incRaw as any;
    if (!prev) {
      mergedStarter[id] = inc;
      continue;
    }
    mergedStarter[id] = {
      ...prev,
      ...inc,
      eggMoves: (Number(prev.eggMoves) || 0) | (Number(inc.eggMoves) || 0),
      abilityAttr: (Number(prev.abilityAttr) || 0) | (Number(inc.abilityAttr) || 0),
      passiveAttr: (Number(prev.passiveAttr) || 0) | (Number(inc.passiveAttr) || 0),
      valueReduction: Math.max(Number(prev.valueReduction) || 0, Number(inc.valueReduction) || 0),
      candyCount: Math.max(Number(prev.candyCount) || 0, Number(inc.candyCount) || 0),
      friendship: Math.max(Number(prev.friendship) || 0, Number(inc.friendship) || 0),
    };
  }

  return {
    dexData: mergedDex,
    starterData: mergedStarter,
    voucherCounts: { ...(base.voucherCounts ?? {}), ...(incoming.voucherCounts ?? {}) },
    eggs: Array.isArray(incoming.eggs) ? incoming.eggs : (base.eggs ?? []),
    eggPity: incoming.eggPity ?? base.eggPity,
    unlockPity: incoming.unlockPity ?? base.unlockPity,
  };
}

const S_TIER_ABILITIES = new Set([
  "huge power",
  "pure power",
  "wonder guard",
  "moody",
  "speed boost",
  "protean",
  "libero",
  "beast boost",
  "moxie",
  "soul-heart",
  "grim neigh",
  "chilling neigh",
  "drought",
  "drizzle",
  "sand stream",
  "snow warning",
  "electric surge",
  "grassy surge",
  "psychic surge",
  "misty surge",
  "magic guard",
  "unaware",
  "multiscale",
  "shadow shield",
  "regenerator",
  "intimidate",
  "prankster",
  "adaptability",
  "contrary",
  "simple",
  "fur coat",
  "ice scales",
  "good as gold",
  "disguise",
  "quark drive",
  "protosynthesis",
  "hadron engine",
  "orichalcum pulse",
  "sword of ruin",
  "beads of ruin",
  "tablets of ruin",
  "vessel of ruin",
  "parental bond",
  "gorilla tactics",
  "tough claws",
  "sheer force",
  "magic bounce",
  "sturdy",
  "technician",
  "skill link",
  "serene grace",
  "water bubble",
  "tinted lens",
  "download",
  "merciless",
  "supreme overlord",
  "sharpness",
  "poison heal",
  "guts",
  "unburden",
  "chlorophyll",
  "swift swim",
  "sand rush",
  "slush rush",
]);

const A_TIER_ABILITIES = new Set([
  "levitate",
  "earth eater",
  "flash fire",
  "well-baked body",
  "water absorb",
  "storm drain",
  "dry skin",
  "volt absorb",
  "lightning rod",
  "motor drive",
  "sap sipper",
  "thick fat",
  "filter",
  "solid rock",
  "prism armor",
  "bulletproof",
  "soundproof",
  "pickup",
  "honey gather",
  "compound eyes",
  "no guard",
  "mold breaker",
  "teravolt",
  "turboblaze",
  "infiltrator",
  "clear body",
  "white smoke",
  "full metal body",
  "defiant",
  "competitive",
  "justified",
  "harvest",
  "natural cure",
  "shed skin",
  "flame body",
  "static",
  "iron barbs",
  "rough skin",
  "gale wings",
  "triage",
  "reckless",
  "iron fist",
  "strong jaw",
  "mega launcher",
  "sniper",
  "super luck",
  "rock head",
  "stamina",
  "berserk",
  "dauntless shield",
  "intrepid sword",
  "thermal exchange",
  "purifying salt",
  "fluffy",
  "marvel scale",
  "hustle",
  "solar power",
]);

const BAD_ABILITIES = new Set(["truant", "slow start", "defeatist", "klutz", "stall"]);

const PHYS_SYNERGY_ABILITIES = new Set([
  "huge power",
  "pure power",
  "moxie",
  "chilling neigh",
  "tough claws",
  "gorilla tactics",
  "guts",
  "defiant",
  "intrepid sword",
  "sharpness",
  "iron fist",
  "strong jaw",
  "reckless",
  "hustle",
]);

const SPEC_SYNERGY_ABILITIES = new Set([
  "soul-heart",
  "grim neigh",
  "competitive",
  "mega launcher",
  "berserk",
  "solar power",
  "beads of ruin",
]);

function isHugeOrPurePowerAbilityId(abilityId: number | undefined): boolean {
  if (!abilityId) {
    return false;
  }
  const n = String(allAbilities[abilityId]?.name ?? "").toLowerCase();
  return n === "huge power" || n === "pure power";
}

interface FinalFormProfile {
  primaryFinalSpecies: any;
  effectiveStats: number[];
  hasDualOffensiveForms: boolean;
}

/**
 * Universally inspects a starter's full evolution tree (`getEvolutions`) AND all alternate/Mega/Fusion forms
 * (`forms` + `Huge Power`/`Pure Power` 2x effective Atk) so Nature & Ability selection automatically handles:
 * - Stat/Ability flips on evolution (Magikarp -> Gyarados Moxie, Feebas -> Milotic, Trapinch -> Flygon...)
 * - Huge Power / Pure Power 2x Atk (Mega Starmie, Azumarill, Medicham, Mega Mawile, Diggersby...)
 * - Multi-branch / Dual-offensive forms (Starmie, Mega Dragonite, Zygarde, Calyrex, Kyurem, Necrozma, Cosmog, Mewtwo, Charizard...)
 */
function analyzeFinalForms(species: any): FinalFormProfile {
  const defaultStats: number[] = species?.baseStats ?? [50, 50, 50, 50, 50, 50];
  if (!species?.speciesId) {
    return { primaryFinalSpecies: species, effectiveStats: [...defaultStats], hasDualOffensiveForms: false };
  }

  const visited = new Set<number>([species.speciesId]);
  const queue: any[] = [species];
  const terminalSpecies: any[] = [];

  while (queue.length > 0) {
    const cur = queue.shift()!;
    const evos = speciesDataRegistry.hasEvolutions(cur.speciesId)
      ? (speciesDataRegistry.getEvolutions(cur.speciesId) ?? [])
      : [];
    const nextList: any[] = [];
    for (const evo of evos) {
      if (evo?.speciesId !== undefined && !visited.has(evo.speciesId)) {
        visited.add(evo.speciesId);
        const nextSp = speciesDataRegistry.getSpecies(evo.speciesId);
        if (nextSp) {
          nextList.push(nextSp);
          queue.push(nextSp);
        }
      }
    }
    if (nextList.length === 0) {
      terminalSpecies.push(cur);
    }
  }

  if (terminalSpecies.length === 0) {
    terminalSpecies.push(species);
  }

  let primaryFinalSpecies = terminalSpecies[0];
  let bestBst = primaryFinalSpecies?.baseTotal ?? 0;
  let hasPhysBranch = false;
  let hasSpecBranch = false;

  const evalForm = (stats: number[], ab1?: number, ab2?: number, abH?: number) => {
    const hasDoubleAtk =
      isHugeOrPurePowerAbilityId(ab1) || isHugeOrPurePowerAbilityId(ab2) || isHugeOrPurePowerAbilityId(abH);
    const effAtk = (stats[Stat.ATK] ?? 50) * (hasDoubleAtk ? 2 : 1);
    const spAtk = stats[Stat.SPATK] ?? 50;
    if (effAtk > spAtk * 1.15) {
      hasPhysBranch = true;
    } else if (spAtk > effAtk * 1.15) {
      hasSpecBranch = true;
    } else {
      hasPhysBranch = true;
      hasSpecBranch = true;
    }
  };

  for (const sp of terminalSpecies) {
    if ((sp?.baseTotal ?? 0) > bestBst) {
      bestBst = sp.baseTotal ?? 0;
      primaryFinalSpecies = sp;
    }
    const baseStats: number[] = sp?.baseStats ?? defaultStats;
    evalForm(baseStats, sp?.ability1, sp?.ability2, sp?.abilityHidden);
    for (const form of sp?.forms ?? []) {
      const fStats: number[] = form?.baseStats ?? baseStats;
      evalForm(fStats, form?.ability1, form?.ability2, form?.abilityHidden);
    }
  }

  const pStats: number[] = [...(primaryFinalSpecies?.baseStats ?? defaultStats)];
  const primaryHasDoubleAtk =
    isHugeOrPurePowerAbilityId(primaryFinalSpecies?.ability1)
    || isHugeOrPurePowerAbilityId(primaryFinalSpecies?.ability2)
    || isHugeOrPurePowerAbilityId(primaryFinalSpecies?.abilityHidden);
  if (primaryHasDoubleAtk) {
    pStats[Stat.ATK] = (pStats[Stat.ATK] ?? 50) * 2;
  }

  return {
    primaryFinalSpecies,
    effectiveStats: pStats,
    hasDualOffensiveForms: hasPhysBranch && hasSpecBranch,
  };
}

function pickBestUnlockedAbilityIndex(abilityAttr: number, species: any, moveIds: MoveId[]): number {
  const profile = analyzeFinalForms(species);
  const evalSpecies = profile.primaryFinalSpecies ?? species;
  const slots: Array<{ idx: number; bit: number; abilityId: number | undefined }> = [
    { idx: 0, bit: AbilityAttr.ABILITY_1, abilityId: evalSpecies?.ability1 || species?.ability1 },
    { idx: 1, bit: AbilityAttr.ABILITY_2, abilityId: evalSpecies?.ability2 || species?.ability2 },
    { idx: 2, bit: AbilityAttr.ABILITY_HIDDEN, abilityId: evalSpecies?.abilityHidden || species?.abilityHidden },
  ];

  const baseAtk = profile.effectiveStats[Stat.ATK] ?? 50;
  const baseSpAtk = profile.effectiveStats[Stat.SPATK] ?? 50;
  const hasLowPowerMove = moveIds.some(mid => {
    const mv = allMoves[mid];
    return mv && mv.category !== MoveCategory.STATUS && (mv.power ?? 0) > 0 && (mv.power ?? 0) <= 60;
  });

  let bestIdx = 0;
  let bestScore = Number.NEGATIVE_INFINITY;

  for (const slot of slots) {
    if (!slot.abilityId) {
      continue;
    }
    // Always allow slot 0 as fallback if abilityAttr is 0 on fresh unlocks
    const unlocked = (abilityAttr & slot.bit) !== 0 || (abilityAttr === 0 && slot.idx === 0);
    if (!unlocked) {
      continue;
    }
    const abName = String(allAbilities[slot.abilityId]?.name ?? "").toLowerCase();
    let score = 20;
    if (S_TIER_ABILITIES.has(abName)) {
      score = 95;
    } else if (A_TIER_ABILITIES.has(abName)) {
      score = 68;
    } else if (BAD_ABILITIES.has(abName)) {
      score = -50;
    }

    if (PHYS_SYNERGY_ABILITIES.has(abName) && baseAtk >= baseSpAtk) {
      score += 18;
    }
    if (SPEC_SYNERGY_ABILITIES.has(abName) && baseSpAtk >= baseAtk) {
      score += 18;
    }
    if (abName === "technician" && hasLowPowerMove) {
      score += 16;
    }
    if (slot.idx === 2) {
      score += 4; // mild tie-breaker for Hidden Ability
    }

    if (score > bestScore) {
      bestScore = score;
      bestIdx = slot.idx;
    }
  }

  return bestIdx;
}

/**
 * Compute optimal role weights across all 5 battle stats (ATK, DEF, SPATK, SPDEF, SPD)
 * using the species' FULL evolution & form-change profile (Final Evolution stats, Huge Power 2x, dual Mega/Form flips):
 * - Fast sweepers prioritize +SPD (Jolly/Timid) to secure 0-damage OHKOs
 * - Dual-offensive / Mega-flipping mons (Starmie, Dragonite, Zygarde, Calyrex, Kyurem, Necrozma, Cosmog, Mewtwo, Charizard)
 *   protect BOTH Atk and SpAtk -> naturally select Naive/Hasty (+SPD, -DEF/-SPDEF) instead of nerfing -ATK/-SPATK!
 * - Slow breakers prioritize +ATK/+SPATK (Adamant/Modest)
 * - Defensive walls prioritize +DEF/+SPDEF (Bold/Impish/Calm/Careful)
 */
function pickBestUnlockedNature(
  scene: BattleScene,
  dex: any,
  species: any,
  moveIds: MoveId[],
  fallbackNature: Nature,
): Nature {
  const natureAttr: number = Number(dex?.natureAttr) || 0;
  const unlockedNatures: Nature[] = scene.gameData?.getNaturesForAttr?.(natureAttr) ?? [];
  if (unlockedNatures.length === 0) {
    return fallbackNature;
  }

  const profile = analyzeFinalForms(species);
  const baseStats = profile.effectiveStats;
  const baseAtk = baseStats[Stat.ATK] ?? 50;
  const baseDef = baseStats[Stat.DEF] ?? 50;
  const baseSpAtk = baseStats[Stat.SPATK] ?? 50;
  const baseSpDef = baseStats[Stat.SPDEF] ?? 50;
  const baseSpd = baseStats[Stat.SPD] ?? 50;

  let physCount = 0;
  let specCount = 0;
  for (const mid of moveIds) {
    const mv = allMoves[mid];
    if (!mv) {
      continue;
    }
    if (mv.category === MoveCategory.PHYSICAL) {
      physCount++;
    } else if (mv.category === MoveCategory.SPECIAL) {
      specCount++;
    }
  }

  const maxOff = Math.max(baseAtk, baseSpAtk);
  const maxDef = Math.max(baseDef, baseSpDef);
  const isWall = !profile.hasDualOffensiveForms && (maxDef >= maxOff + 15 || (physCount === 0 && specCount === 0));
  const isPhysBias =
    baseAtk > baseSpAtk * 1.15 || (Math.abs(baseAtk - baseSpAtk) <= baseSpAtk * 0.15 && physCount >= specCount);
  const isMixed =
    profile.hasDualOffensiveForms || (physCount > 0 && specCount > 0 && Math.abs(baseAtk - baseSpAtk) <= 15);

  const hasBeastBoost = [
    profile.primaryFinalSpecies?.ability1,
    profile.primaryFinalSpecies?.ability2,
    profile.primaryFinalSpecies?.abilityHidden,
  ].some(id => id && String(allAbilities[id]?.name ?? "").toLowerCase() === "beast boost");

  // Stat weights reflect marginal battle value of +10% / -10% on each stat
  // Beast Boost mons (Pheromosa, Nihilego, Naganadel...) strongly prefer +ATK/+SPATK Nature so Beast Boost snowballs damage instead of SpDef/Speed!
  const offPrimaryWeight = hasBeastBoost ? 1.55 : 1.0;
  const weights: Record<number, number> = {
    [Stat.ATK]: isWall
      ? 0.15
      : isMixed
        ? hasBeastBoost && isPhysBias
          ? 1.45
          : 0.95
        : isPhysBias
          ? offPrimaryWeight
          : 0.05,
    [Stat.SPATK]: isWall
      ? 0.15
      : isMixed
        ? hasBeastBoost && !isPhysBias
          ? 1.45
          : 0.95
        : isPhysBias
          ? 0.05
          : offPrimaryWeight,
    [Stat.DEF]: isWall ? (baseDef >= baseSpDef ? 1.15 : 0.85) : isMixed ? 0.35 : 0.45,
    [Stat.SPDEF]: isWall ? (baseSpDef >= baseDef ? 1.15 : 0.85) : isMixed ? 0.35 : 0.45,
    // Speed is huge for fast/mid-fast sweepers (going first = 0-damage OHKO), low for slow tanks
    [Stat.SPD]: isWall ? 0.25 : baseSpd >= 85 ? 1.25 : baseSpd >= 70 ? 1.08 : baseSpd >= 55 ? 0.72 : 0.25,
  };

  let bestNature = unlockedNatures[0];
  let bestScore = Number.NEGATIVE_INFINITY;
  for (const nature of unlockedNatures) {
    let score = 0;
    for (const stat of EFFECTIVE_STATS) {
      const mult = getNatureStatMultiplier(nature, stat);
      score += (mult - 1.0) * (baseStats[stat] ?? 50) * (weights[stat] ?? 0.5);
    }
    if (score > bestScore) {
      bestScore = score;
      bestNature = nature;
    }
  }

  return bestNature;
}

function pickBestUnlockedFormIndex(scene: BattleScene, dex: any, species: any): number {
  const forms: any[] = species?.forms ?? [];
  if (forms.length <= 1) {
    return 0;
  }
  const caughtAttr = parseMaybeBigInt(dex?.caughtAttr);
  let bestIdx = 0;
  let bestScore = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < forms.length; i++) {
    const f = forms[i];
    if (!f || !f.isStarterSelectable) {
      continue;
    }
    const formBit = scene.gameData?.getFormAttr?.(i) ?? 0n;
    const unlocked = i === 0 || (formBit !== 0n && (caughtAttr & formBit) !== 0n);
    if (!unlocked) {
      continue;
    }
    const ab1 = String(allAbilities[f.ability1]?.name ?? "").toLowerCase();
    const ab2 = String(allAbilities[f.ability2]?.name ?? "").toLowerCase();
    const abH = String(allAbilities[f.abilityHidden]?.name ?? "").toLowerCase();
    const hasPowerConstruct = ab1 === "power construct" || ab2 === "power construct" || abH === "power construct";
    let score = (f.baseTotal ?? species?.baseTotal ?? 300) * 1.0;
    if (hasPowerConstruct) {
      score += 250; // Zygarde 50-pc / 10-pc unlocks Complete (708 BST) + Mega Zygarde!
    }
    for (const ab of [ab1, ab2, abH]) {
      if (S_TIER_ABILITIES.has(ab)) {
        score += 45;
        break;
      }
      if (A_TIER_ABILITIES.has(ab)) {
        score += 20;
        break;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function pickBestUnlockedShiny(dex: any): { shiny: boolean; variant: Variant } {
  const caughtAttr = parseMaybeBigInt(dex?.caughtAttr);
  if ((caughtAttr & DexAttr.SHINY) === 0n) {
    return { shiny: false, variant: 0 };
  }
  if ((caughtAttr & DexAttr.VARIANT_3) !== 0n) {
    return { shiny: true, variant: 2 };
  }
  if ((caughtAttr & DexAttr.VARIANT_2) !== 0n) {
    return { shiny: true, variant: 1 };
  }
  return { shiny: true, variant: 0 };
}

const NUM_REGULAR_TYPES = 18;
const BOSS_COUNTER_TYPES = new Set<PokemonType>([
  PokemonType.FAIRY,
  PokemonType.STEEL,
  PokemonType.GROUND,
  PokemonType.ICE,
]);

function getSpeciesTypeMultiplier(atkType: PokemonType, defTypes: PokemonType[]): number {
  let mult = 1;
  for (const dt of defTypes) {
    if (dt >= 0 && dt < NUM_REGULAR_TYPES) {
      mult *= getTypeDamageMultiplier(atkType, dt);
    }
  }
  return mult;
}

/**
 * Compute the TRUE maximum final-evolution Base Stat Total (BST) for a starter species
 * by traversing `speciesDataRegistry.getEvolutions(...)`, so stage-1 starters like Gible (300 -> 600 Garchomp)
 * and Honedge (325 -> 500 Aegislash) are NEVER undervalued against single-stage mons like Durant (484)!
 */
function getFinalEvolutionBst(speciesId: SpeciesId): number {
  let maxBst = speciesDataRegistry.getSpecies(speciesId)?.baseTotal ?? 300;
  const visited = new Set<number>([speciesId]);
  const queue: SpeciesId[] = [speciesId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (!speciesDataRegistry.hasEvolutions(cur)) {
      continue;
    }
    for (const evo of speciesDataRegistry.getEvolutions(cur) ?? []) {
      const nextId = evo.speciesId;
      if (nextId === undefined || visited.has(nextId)) {
        continue;
      }
      visited.add(nextId);
      const nextSp = speciesDataRegistry.getSpecies(nextId);
      if (nextSp?.baseTotal && nextSp.baseTotal > maxBst) {
        maxBst = nextSp.baseTotal;
      }
      queue.push(nextId);
    }
  }
  return maxBst;
}

interface StarterCandidate {
  speciesId: SpeciesId;
  species: any;
  finalBst: number;
  types: PokemonType[];
  cost: number;
  baseCost: number;
  unlockedEggMoves: MoveId[];
  shinyLuck: number;
  isUtility: boolean;
  hasPokerus: boolean;
  carryScore: number;
}

/**
 * Smart 10-Cost Classic Team Builder:
 * 1) Picks the strongest unlocked Carry for Slot 0 (final-evo tier, BST, Passive, Egg Moves, S-tier Ability, IVs).
 * 2) Greedily fills remaining cost budget to maximize team synergy:
 *    - Avoids duplicate types & covers weaknesses of the Carry / team
 *    - Prioritizes Fairy/Steel/Ground/Ice counters for Wave 195 Mega Rayquaza & Wave 200 Eternatus
 *    - Values PokéRus (1.5x EXP), cheap Shiny Luck boosters, and 1 Pickup/Honey Gather utility slot.
 */
export function buildStartersFromUnlockedPool(
  scene: BattleScene,
  fallbackSpeciesIds: SpeciesId[],
  maxCost = 10,
): Starter[] {
  const gd = scene.gameData;
  const dexData = gd?.dexData ?? {};
  const starterData = gd?.starterData ?? {};

  const candidates: StarterCandidate[] = [];

  for (const [idStr, entry] of Object.entries(dexData)) {
    const dex = entry as any;
    const isUnlocked =
      dex && ((dex.caughtCount ?? 0) > 0 || (dex.hatchedCount ?? 0) > 0 || (dex.caughtAttr ?? 0n) > 0n);
    if (!isUnlocked) {
      continue;
    }

    const speciesId = Number(idStr) as SpeciesId;
    let cost = 3;
    let baseCost = 3;
    let species: any;
    try {
      species = speciesDataRegistry.getSpecies(speciesId);
      baseCost = speciesDataRegistry.getStarterCost(speciesId);
      cost = gd.getSpeciesStarterValue?.(speciesId) ?? baseCost;
    } catch {
      continue;
    }
    if (!species || !Number.isFinite(cost) || cost <= 0 || cost > maxCost) {
      continue;
    }

    const sEntry = (starterData as any)[speciesId];
    const eggMoveMask: number = typeof sEntry?.eggMoves === "number" ? sEntry.eggMoves : 0;
    const speciesAllEggMoves: MoveId[] = (speciesEggMoves as any)[speciesId] ?? [];
    const unlockedEggMoves: MoveId[] = [];
    for (let bit = 0; bit < 4; bit++) {
      if ((eggMoveMask & (1 << bit)) !== 0 && speciesAllEggMoves[bit]) {
        unlockedEggMoves.push(speciesAllEggMoves[bit]);
      }
    }

    const types: PokemonType[] = [];
    if (typeof species.type1 === "number") {
      types.push(species.type1);
    }
    if (typeof species.type2 === "number" && species.type2 !== species.type1) {
      types.push(species.type2);
    }

    const hasPassive = Boolean((sEntry?.passiveAttr ?? 0) & PassiveAttr.UNLOCKED);
    const vr = Number(sEntry?.valueReduction) || 0;
    const shinyInfo = pickBestUnlockedShiny(dex);
    const shinyLuck = shinyInfo.shiny ? shinyInfo.variant + 1 : 0;
    const ivs: number[] = Array.isArray(dex?.ivs) && dex.ivs.length === 6 ? dex.ivs : [15, 15, 15, 15, 15, 15];
    const avgIv = ivs.reduce((a, b) => a + (Number(b) || 0), 0) / 6;

    const bestAbIdx = pickBestUnlockedAbilityIndex(Number(sEntry?.abilityAttr) || 0, species, unlockedEggMoves);
    const bestAbId = bestAbIdx === 2 ? species.abilityHidden : bestAbIdx === 1 ? species.ability2 : species.ability1;
    const bestAbName = String(allAbilities[bestAbId]?.name ?? "").toLowerCase();
    const abilityBonus = S_TIER_ABILITIES.has(bestAbName)
      ? 20
      : A_TIER_ABILITIES.has(bestAbName)
        ? 10
        : BAD_ABILITIES.has(bestAbName)
          ? -30
          : 0;
    const isUtility = bestAbName === "pickup" || bestAbName === "honey gather";
    const hasPokerus = Boolean((gd as any)?.isSpeciesPokerus?.(speciesId));

    const hasSetupOrSpreadEggMove = unlockedEggMoves.some(mid => {
      const n = String(allMoves[mid]?.name ?? "").toLowerCase();
      return (
        n === "quiver dance"
        || n === "dragon dance"
        || n === "swords dance"
        || n === "nasty plot"
        || n === "calm mind"
        || n === "shell smash"
        || n === "victory dance"
        || n === "torch song"
        || n === "shift gear"
        || n === "tail glow"
        || n === "core enforcer"
        || n === "astral barrage"
        || n === "make it rain"
        || n === "eruption"
        || n === "water spout"
        || n === "origin pulse"
        || n === "precipice blades"
        || n === "diamond storm"
        || n === "glaciate"
        || n === "bleakwind storm"
        || n === "springtide storm"
      );
    });

    const finalBst = getFinalEvolutionBst(speciesId);
    const hyperCarryBstBonus = finalBst >= 670 ? 45 : finalBst >= 600 && baseCost >= 7 ? 20 : 0;
    const carryScore =
      baseCost * 16
      + finalBst * 0.22
      + hyperCarryBstBonus
      + (hasPassive ? 32 : 0)
      + unlockedEggMoves.length * 16
      + (hasSetupOrSpreadEggMove ? 24 : 0)
      + vr * 6
      + abilityBonus
      + (avgIv / 31) * 12
      + shinyLuck * 5;

    candidates.push({
      speciesId,
      species,
      finalBst,
      types,
      cost,
      baseCost,
      unlockedEggMoves,
      shinyLuck,
      isUtility,
      hasPokerus,
      carryScore,
    });
  }

  const chosen: StarterCandidate[] = [];
  const remainingPool = [...candidates];
  let remainingCost = maxCost;

  // 1. Slot 0: Pick the strongest Primary Carry (or honor RL_LEAD_SPECIES for controlled A/B Carry benchmarks)
  if (remainingPool.length > 0) {
    remainingPool.sort((a, b) => b.carryScore - a.carryScore);
    const rawForcedLead = String(globalThis?.process?.env?.RL_LEAD_SPECIES ?? "").trim();
    const forcedLeadNum = Number(rawForcedLead);
    const forcedLeadId =
      Number.isFinite(forcedLeadNum) && forcedLeadNum > 0
        ? forcedLeadNum
        : rawForcedLead
          ? Number((SpeciesId as unknown as Record<string, number>)[rawForcedLead.toUpperCase()] ?? 0)
          : 0;
    const forcedIdx =
      forcedLeadId > 0 ? remainingPool.findIndex(c => c.speciesId === forcedLeadId && c.cost <= remainingCost) : -1;
    const leadIdx = forcedIdx >= 0 ? forcedIdx : remainingPool.findIndex(c => c.cost <= remainingCost);
    if (leadIdx >= 0) {
      const lead = remainingPool.splice(leadIdx, 1)[0];
      chosen.push(lead);
      remainingCost -= lead.cost;
    }
  }

  // 2. Greedily add teammates that maximize synergy, weakness coverage, Boss counters, PokéRus, Shiny Luck & Utility
  while (chosen.length < 6 && remainingCost > 0) {
    const teamTypeCounts = new Map<PokemonType, number>();
    let teamHasUtility = false;
    let teamHasPokerus = false;
    for (const member of chosen) {
      if (member.isUtility) {
        teamHasUtility = true;
      }
      if (member.hasPokerus) {
        teamHasPokerus = true;
      }
      for (const t of member.types) {
        teamTypeCounts.set(t, (teamTypeCounts.get(t) ?? 0) + 1);
      }
    }

    const carry = chosen[0];
    const lowBstCount = chosen.filter(m => m.finalBst < 490 && m.baseCost < 4).length;
    let bestIdx = -1;
    let bestSynergyScore = Number.NEGATIVE_INFINITY;

    for (let i = 0; i < remainingPool.length; i++) {
      const c = remainingPool[i];
      if (c.cost > remainingCost) {
        continue;
      }

      const isLowBstSupport = c.finalBst < 490 && c.baseCost < 4;
      // Cap low-BST support/shiny filler slots to at most 2 so late-game team has strong high-BST Co-Carries!
      if (isLowBstSupport && lowBstCount >= 2 && remainingCost >= 3) {
        continue;
      }

      let score = c.carryScore * 0.55;
      const hasPassiveCoCarry = Boolean(((starterData as any)[c.speciesId]?.passiveAttr ?? 0) & PassiveAttr.UNLOCKED);
      // Budget-efficiency guard: never let Slot 1 hog 100% of remaining budget (e.g. 5+5 = only 2 starters,
      // leaving 0 budget for 3rd Co-Carry, Pickup, and Shiny Luck!). Reserve >=2 cost at Slot 1 and >=0.5 at Slot 2.
      if (chosen.length === 1 && remainingCost >= 4 && c.cost > remainingCost - 2) {
        score -= 150;
      } else if (chosen.length === 2 && remainingCost >= 2 && c.cost > remainingCost - 0.5) {
        score -= 90;
      }
      // Slot 1 & Slot 2: lock in 2 cost-efficient Passive Co-Carries (cost 1-3 pseudo-legendaries like Garchomp/Aegislash,
      // or Passive+Egg starters like Cinderace/Skeledirge/Blaziken) BEFORE spending slots on Pickup/Shiny!
      // Exception: if an 8-cost Hyper-Carry leaves <= 2.5 budget, pack cheap 0.25-1.0 cost Shiny/Utility supports.
      if (remainingCost <= 2.5 && chosen.length <= 2) {
        if (c.cost <= 0.5) {
          score += 55;
        } else if (c.cost <= 1) {
          score += 25;
        }
      } else if (chosen.length <= 2) {
        const costEffBonus = c.cost <= 2 ? 25 : c.cost <= 3 ? 10 : 0;
        if (c.baseCost >= 4) {
          score += (hasPassiveCoCarry ? 125 : 80) + costEffBonus;
        } else if (c.baseCost === 3 && hasPassiveCoCarry && c.unlockedEggMoves.length >= 3) {
          score += 95 + costEffBonus;
        }
      }
      if (c.hasPokerus && !teamHasPokerus) {
        // Scale PokéRus bonus inversely with starter cost so cheap 1-3 cost carriers are valued
        // without wasting half our 10-cost budget on an expensive awkward PokéRus mon.
        score += c.cost <= 2 ? 50 : c.cost === 3 ? 35 : c.cost === 4 ? 18 : 8;
      }
      if (c.isUtility && !teamHasUtility && c.cost <= 3) {
        // Pickup / Honey Gather shines in Slots 3..5 (or when budget <= 2.5) without crowding out Slots 1-2 Co-Carries!
        const utilBonus = chosen.length >= 3 || remainingCost <= 2.5 ? (c.cost <= 2 ? 85 : 55) : 15;
        score += utilBonus;
      }
      if (c.shinyLuck > 0) {
        // Maximize Shiny Luck in Slots 3..5 (after locking Carry + 2 Co-Carries) to upgrade Shop item rarity!
        const luckWeight = chosen.length >= 3 || remainingCost <= 2.5 ? 24 : 6;
        score += c.shinyLuck * (luckWeight / Math.max(0.5, c.cost));
      }

      // Type diversity + Wave 195 Rayquaza / Wave 200 Eternatus counter coverage
      for (const t of c.types) {
        const count = teamTypeCounts.get(t) ?? 0;
        if (count === 0) {
          score += 16;
          if (BOSS_COUNTER_TYPES.has(t)) {
            score += 20;
          }
        } else if (count === 1) {
          score -= 14;
        } else {
          score -= 35;
        }
      }

      // Defensive synergy: reward resisting (<=0.5x) or being IMMUNE (0x) to types our Carry or 2+ teammates are weak to!
      let defensiveBonus = 0;
      for (let atk = 0; atk < NUM_REGULAR_TYPES; atk++) {
        const atkType = atk as PokemonType;
        const carryWeak = carry ? getSpeciesTypeMultiplier(atkType, carry.types) >= 2 : false;
        let teamWeakCount = 0;
        for (const m of chosen) {
          if (getSpeciesTypeMultiplier(atkType, m.types) >= 2) {
            teamWeakCount++;
          }
        }
        const candMult = getSpeciesTypeMultiplier(atkType, c.types);
        if ((carryWeak || teamWeakCount >= 2) && candMult === 0) {
          defensiveBonus += 18;
        } else if ((carryWeak || teamWeakCount >= 2) && candMult <= 0.5) {
          defensiveBonus += 10;
        }
      }
      score += Math.min(42, defensiveBonus);

      // Weather-Conflict Guard: prevent stacking conflicting auto-weather setters (e.g. Tyranitar Sand Stream + Abomasnow Snow Warning)
      // or picking Sand Stream / Drizzle / Drought that actively hurts our Primary Carry!
      const getAutoWeather = (sp: any, sId: SpeciesId): string | null => {
        const sEnt = (starterData as any)[sId];
        const abAttr = Number(sEnt?.abilityAttr) || 0;
        const hasPas = Boolean((sEnt?.passiveAttr ?? 0) & PassiveAttr.UNLOCKED);
        const abIds: number[] = [];
        if (sp?.ability1 && (abAttr & AbilityAttr.ABILITY_1 || abAttr === 0)) {
          abIds.push(sp.ability1);
        }
        if (sp?.ability2 && abAttr & AbilityAttr.ABILITY_2) {
          abIds.push(sp.ability2);
        }
        if (sp?.abilityHidden && abAttr & AbilityAttr.ABILITY_HIDDEN) {
          abIds.push(sp.abilityHidden);
        }
        if (hasPas && sp?.passiveAbility) {
          abIds.push(sp.passiveAbility);
        }
        for (const aid of abIds) {
          const n = String((allAbilities as any)[aid]?.name ?? "").toLowerCase();
          if (n === "drought" || n === "orichalcum pulse" || n === "desolate land") {
            return "sun";
          }
          if (n === "drizzle" || n === "primordial sea") {
            return "rain";
          }
          if (n === "sand stream") {
            return "sand";
          }
          if (n === "snow warning") {
            return "snow";
          }
        }
        return null;
      };
      const candWeather = getAutoWeather(c.species, c.speciesId);
      if (candWeather) {
        const existingWeathers = chosen
          .map(m => getAutoWeather(m.species, m.speciesId))
          .filter((w): w is string => w !== null);
        if (existingWeathers.some(w => w !== candWeather)) {
          score -= 55; // Never stack two conflicting weather setters (e.g. Sand Stream + Snow Warning)!
        }
        if (
          candWeather === "sand"
          && carry
          && !carry.types.includes(PokemonType.ROCK)
          && !carry.types.includes(PokemonType.GROUND)
          && !carry.types.includes(PokemonType.STEEL)
        ) {
          score -= 35; // Avoid Sand Stream chipping our non-Rock/Ground/Steel Primary Carry every turn!
        } else if (candWeather === "rain" && carry && carry.types.includes(PokemonType.FIRE)) {
          score -= 35;
        } else if (candWeather === "sun" && carry && carry.types.includes(PokemonType.WATER)) {
          score -= 35;
        }
      }

      if (score > bestSynergyScore) {
        bestSynergyScore = score;
        bestIdx = i;
      }
    }

    if (bestIdx < 0) {
      break;
    }
    const picked = remainingPool.splice(bestIdx, 1)[0];
    chosen.push(picked);
    remainingCost -= picked.cost;
  }

  if (chosen.length === 0) {
    for (const sid of fallbackSpeciesIds) {
      chosen.push({
        speciesId: sid,
        species: speciesDataRegistry.getSpecies(sid),
        types: [],
        cost: 3,
        baseCost: 3,
        unlockedEggMoves: [],
        shinyLuck: 0,
        isUtility: false,
        hasPokerus: false,
        carryScore: 0,
      });
    }
  }

  const startingLevel = scene.gameMode.getStartingLevel();
  const starters: Starter[] = [];

  for (const pick of chosen) {
    const species = speciesDataRegistry.getSpecies(pick.speciesId);
    const dex = (dexData as any)[pick.speciesId];
    const ivs: number[] = Array.isArray(dex?.ivs) && dex.ivs.length === 6 ? [...dex.ivs] : [15, 15, 15, 15, 15, 15];
    const starterPokemon = scene.addPlayerPokemon(species, startingLevel, 0, 0, Gender.MALE, false, 0, ivs);
    // In Classic mode, PlayerPokemon constructor leaves moveset = [] until generateAndPopulateMoveset() is called!
    starterPokemon.generateAndPopulateMoveset();
    const baseMoves = (starterPokemon.getMoveset?.() ?? starterPokemon.moveset ?? [])
      .map(m => m?.moveId ?? m?.getMove?.()?.id)
      .filter((m): m is MoveId => m !== undefined && m > 0);

    // Smartly select the optimal 4 moves from unlocked Egg Moves + base moves
    // (matching Atk/SpAtk bias, STAB, type coverage, Setup/Heal/Boss DoT, and dropping weak filler).
    const eggMoveSet = new Set<MoveId>(pick.unlockedEggMoves);
    const candidateIds: MoveId[] = [];
    for (const m of [...pick.unlockedEggMoves, ...baseMoves]) {
      if (!candidateIds.includes(m)) {
        candidateIds.push(m);
      }
    }

    const mergedMoves: MoveId[] = [];
    const pickedMoveObjs: any[] = [];
    const remainingIds = [...candidateIds];

    while (mergedMoves.length < 4 && remainingIds.length > 0) {
      let bestIdx = 0;
      let bestScore = Number.NEGATIVE_INFINITY;
      for (let i = 0; i < remainingIds.length; i++) {
        const mid = remainingIds[i];
        const mv = allMoves[mid];
        const eggBonus = eggMoveSet.has(mid) ? 8 : 0;
        const score = scoreMoveForLearnset(starterPokemon, mv, pickedMoveObjs) + eggBonus;
        if (score > bestScore) {
          bestScore = score;
          bestIdx = i;
        }
      }
      const chosenId = remainingIds.splice(bestIdx, 1)[0];
      mergedMoves.push(chosenId);
      if (allMoves[chosenId]) {
        pickedMoveObjs.push(allMoves[chosenId]);
      }
    }

    const sEntry = (starterData as any)[pick.speciesId];
    const bestAbilityIndex = pickBestUnlockedAbilityIndex(Number(sEntry?.abilityAttr) || 0, species, mergedMoves);
    const bestNature = pickBestUnlockedNature(scene, dex, species, mergedMoves, starterPokemon.nature);
    const bestShiny = pickBestUnlockedShiny(dex);
    const bestFormIndex = pickBestUnlockedFormIndex(scene, dex, species);

    starters.push({
      speciesId: pick.speciesId,
      shiny: bestShiny.shiny,
      variant: bestShiny.variant,
      formIndex: bestFormIndex,
      abilityIndex: bestAbilityIndex,
      nature: bestNature,
      ivs,
      female: false,
      // Only pass moveset if non-empty; passing [] wipes out the Pokemon's default moveset!
      moveset: mergedMoves.length > 0 ? (mergedMoves as StarterMoveset) : undefined,
      passive: Boolean((sEntry?.passiveAttr ?? 0) & PassiveAttr.ENABLED),
      pokerus: false,
      nickname: undefined,
      favorite: false,
    } as Starter);
  }

  return starters;
}
