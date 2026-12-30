import type { BattleScene } from "#app/battle-scene";
import { VALUE_REDUCTION_MAX } from "#app/constants";
import { speciesDataRegistry } from "#app/global-species-data-registry";
import { speciesEggMoves } from "#balance/egg-moves";
import { getPassiveCandyCount, getSameSpeciesEggCandyCounts, getValueReductionCandyCounts } from "#balance/starters";
import { allAbilities, allMoves } from "#data/data-lists";
import { Egg, type IEggOptions } from "#data/egg";
import { Gender } from "#data/gender";
import { getNatureStatMultiplier } from "#data/nature";
import { AbilityAttr } from "#enums/ability-attr";
import { DexAttr } from "#enums/dex-attr";
import { EggSourceType } from "#enums/egg-source-types";
import { EggTier } from "#enums/egg-type";
import { MoveCategory } from "#enums/move-category";
import type { MoveId } from "#enums/move-id";
import type { Nature } from "#enums/nature";
import { Passive as PassiveAttr } from "#enums/passive";
import type { SpeciesId } from "#enums/species-id";
import { EFFECTIVE_STATS, Stat } from "#enums/stat";
import { VoucherType } from "#enums/voucher-type";
import type { Variant } from "#sprites/variant";
import { EggData } from "#system/egg-data";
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

    // 3. Same-Species Egg (once Passive + Cost Reductions are maxed)
    if (
      (entry.passiveAttr & PassiveAttr.UNLOCKED) !== 0
      && (entry.valueReduction ?? 0) >= VALUE_REDUCTION_MAX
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
    Object.assign(gd.dexData, reviveBigInts(snap.dexData));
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

function pickBestUnlockedAbilityIndex(abilityAttr: number, species: any, moveIds: MoveId[]): number {
  const slots: Array<{ idx: number; bit: number; abilityId: number | undefined }> = [
    { idx: 0, bit: AbilityAttr.ABILITY_1, abilityId: species?.ability1 },
    { idx: 1, bit: AbilityAttr.ABILITY_2, abilityId: species?.ability2 },
    { idx: 2, bit: AbilityAttr.ABILITY_HIDDEN, abilityId: species?.abilityHidden },
  ];

  const baseStats: number[] = species?.baseStats ?? [50, 50, 50, 50, 50, 50];
  const baseAtk = baseStats[Stat.ATK] ?? 50;
  const baseSpAtk = baseStats[Stat.SPATK] ?? 50;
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
 * and select the best unlocked Nature via `getNatureStatMultiplier`:
 * - Fast sweepers prioritize +SPD (Jolly/Timid) to secure 0-damage OHKOs
 * - Slow breakers prioritize +ATK/+SPATK (Adamant/Modest)
 * - Defensive walls prioritize +DEF/+SPDEF (Bold/Impish/Calm/Careful)
 * - Unused offensive stats get ~0 weight so dumping them (-ATK or -SPATK) is free!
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

  const baseStats: number[] = species?.baseStats ?? [50, 50, 50, 50, 50, 50];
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
  const isWall = maxDef >= maxOff + 15 || (physCount === 0 && specCount === 0);
  const isPhysBias = physCount > specCount || (physCount === specCount && baseAtk >= baseSpAtk);
  const isMixed = physCount > 0 && specCount > 0 && Math.abs(baseAtk - baseSpAtk) <= 15;

  // Stat weights reflect marginal battle value of +10% / -10% on each stat
  const weights: Record<number, number> = {
    [Stat.ATK]: isWall ? 0.15 : isMixed ? 0.85 : isPhysBias ? 1.0 : 0.05,
    [Stat.SPATK]: isWall ? 0.15 : isMixed ? 0.85 : isPhysBias ? 0.05 : 1.0,
    [Stat.DEF]: isWall ? (baseDef >= baseSpDef ? 1.15 : 0.85) : 0.45,
    [Stat.SPDEF]: isWall ? (baseSpDef >= baseDef ? 1.15 : 0.85) : 0.45,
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

/**
 * Build a legal Classic team (total starter cost <= maxCost) from the account's unlocked starter pool,
 * prioritizing newly unlocked Egg Moves while keeping exploration diversity.
 */
export function buildStartersFromUnlockedPool(
  scene: BattleScene,
  fallbackSpeciesIds: SpeciesId[],
  maxCost = 10,
): Starter[] {
  const gd = scene.gameData;
  const dexData = gd?.dexData ?? {};
  const starterData = gd?.starterData ?? {};

  const candidates: Array<{ speciesId: SpeciesId; cost: number; unlockedEggMoves: MoveId[]; score: number }> = [];

  for (const [idStr, entry] of Object.entries(dexData)) {
    const dex = entry as any;
    const isUnlocked =
      dex && ((dex.caughtCount ?? 0) > 0 || (dex.hatchedCount ?? 0) > 0 || (dex.caughtAttr ?? 0n) > 0n);
    if (!isUnlocked) {
      continue;
    }

    const speciesId = Number(idStr) as SpeciesId;
    let cost = 3;
    try {
      cost = gd.getSpeciesStarterValue?.(speciesId) ?? speciesDataRegistry.getStarterCost(speciesId);
    } catch {
      continue;
    }
    if (!Number.isFinite(cost) || cost <= 0 || cost > maxCost) {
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

    // Score favors starters with unlocked Passive, Cost Reduction, and Egg Moves + random jitter for pool diversity
    const hasPassive = Boolean((sEntry?.passiveAttr ?? 0) & PassiveAttr.UNLOCKED);
    const vr = sEntry?.valueReduction ?? 0;
    const score = (hasPassive ? 3.0 : 0) + vr * 1.0 + unlockedEggMoves.length * 2.5 + Math.random() * 3.0;
    candidates.push({ speciesId, cost, unlockedEggMoves, score });
  }

  candidates.sort((a, b) => b.score - a.score);

  const chosen: Array<{ speciesId: SpeciesId; unlockedEggMoves: MoveId[] }> = [];
  let remainingCost = maxCost;
  for (const c of candidates) {
    if (chosen.length >= 6) {
      break;
    }
    if (c.cost <= remainingCost) {
      chosen.push({ speciesId: c.speciesId, unlockedEggMoves: c.unlockedEggMoves });
      remainingCost -= c.cost;
    }
  }

  if (chosen.length === 0) {
    for (const sid of fallbackSpeciesIds) {
      chosen.push({ speciesId: sid, unlockedEggMoves: [] });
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

    starters.push({
      speciesId: pick.speciesId,
      shiny: bestShiny.shiny,
      variant: bestShiny.variant,
      formIndex: 0,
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
