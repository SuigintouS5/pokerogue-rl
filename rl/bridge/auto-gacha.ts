import type { BattleScene } from "#app/battle-scene";
import { VALUE_REDUCTION_MAX } from "#app/constants";
import { speciesDataRegistry } from "#app/global-species-data-registry";
import { speciesEggMoves } from "#balance/egg-moves";
import { getPassiveCandyCount, getSameSpeciesEggCandyCounts, getValueReductionCandyCounts } from "#balance/starters";
import { allMoves } from "#data/data-lists";
import { Egg, type IEggOptions } from "#data/egg";
import { Gender } from "#data/gender";
import { EggSourceType } from "#enums/egg-source-types";
import { EggTier } from "#enums/egg-type";
import type { MoveId } from "#enums/move-id";
import { Passive as PassiveAttr } from "#enums/passive";
import type { SpeciesId } from "#enums/species-id";
import { VoucherType } from "#enums/voucher-type";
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

    starters.push({
      speciesId: pick.speciesId,
      shiny: false,
      variant: 0,
      formIndex: 0,
      abilityIndex: 0,
      nature: starterPokemon.nature,
      ivs,
      female: false,
      // Only pass moveset if non-empty; passing [] wipes out the Pokemon's default moveset!
      moveset: mergedMoves.length > 0 ? (mergedMoves as StarterMoveset) : undefined,
      passive: Boolean(((starterData as any)[pick.speciesId]?.passiveAttr ?? 0) & PassiveAttr.ENABLED),
      pokerus: false,
      nickname: undefined,
      favorite: false,
    } as Starter);
  }

  return starters;
}
