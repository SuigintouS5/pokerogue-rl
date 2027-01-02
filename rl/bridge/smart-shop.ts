import type { BattleScene } from "#app/battle-scene";
import { speciesDataRegistry } from "#app/global-species-data-registry";
import { EvoCondKey } from "#balance/pokemon-evolutions";
import { allAbilities, allMoves } from "#data/data-lists";
import { SpeciesFormChangeItemTrigger } from "#data/form-change-triggers";
import { getNatureStatMultiplier } from "#data/nature";
import { getTypeDamageMultiplier } from "#data/type";
import { BerryType } from "#enums/berry-type";
import { FormChangeItem } from "#enums/form-change-item";
import { MoveCategory } from "#enums/move-category";
import { MysteryEncounterOptionMode } from "#enums/mystery-encounter-option-mode";
import { MysteryEncounterType } from "#enums/mystery-encounter-type";
import { PokeballType } from "#enums/pokeball";
import { PokemonType } from "#enums/pokemon-type";
import { Stat } from "#enums/stat";
import { StatusEffect } from "#enums/status-effect";
import { UiMode } from "#enums/ui-mode";
import type { PlayerPokemon } from "#field/pokemon";
import {
  AttackTypeBoosterModifier,
  BerryModifier,
  DoubleBattleChanceBoosterModifier,
  HealShopCostModifier,
  PokemonHeldItemModifier,
} from "#modifiers/modifier";
import { getPlayerShopModifierTypeOptionsForWave, type ModifierTypeOption } from "#modifiers/modifier-type";
import { SHOP_OPTIONS_ROW_LIMIT } from "#ui/modifier-select-ui-handler";
import { NumberHolder } from "#utils/common";
import { getPokemonSpecies } from "#utils/pokemon-utils";
import {
  executeAction,
  isRememberDeclinedThisWave,
  isTmDeclinedThisWave,
  markRememberDeclinedThisWave,
  markTmDeclinedThisWave,
  resetDeclinedMoveState,
} from "./action-executor";
import { ACTION_RANGES } from "./protocol";

// X-Items last 5 waves in PokéRogue -> widen pickup window to 4 waves before every Major Boss!
const MID_BOSS_X_WAVES = new Set([111, 112, 113, 114, 141, 142, 143, 144]);
const EVIL_BOSS2_X_WAVES = new Set([161, 162, 163, 164]);
const ENDGAME_X_WAVES = new Set([
  178, 179, 180, 181, 182, 183, 184, 185, 186, 187, 188, 189, 191, 192, 193, 194, 196, 197, 198, 199,
]);
const PRE_BOSS_X_WAVES = new Set([...MID_BOSS_X_WAVES, ...EVIL_BOSS2_X_WAVES, ...ENDGAME_X_WAVES]);
const BOSS_COUNTER_TYPES = new Set<PokemonType>([
  PokemonType.FAIRY,
  PokemonType.STEEL,
  PokemonType.GROUND,
  PokemonType.ICE,
]);

export interface SmartShopDecision {
  action: number;
  label: string;
  /** Exact index in `shopOpts` (supports all 0..13 shop items including Revive, Max Revive & Sacred Ash!) */
  shopIndex?: number;
  /** Language-independent item id/key for targeted held-item assignment in UiMode.PARTY (e.g. "mystical_rock") */
  itemId?: string;
  /** Optional PermanentStat for stat-matched Vitamin assignment in UiMode.PARTY */
  vitaminStat?: Stat;
  /** Optional PokemonType for type-matched AttackTypeBooster assignment in UiMode.PARTY */
  boostMoveType?: PokemonType;
}

const WEATHER_TERRAIN_SETTER_ABILITIES = new Set([
  "drought",
  "orichalcum pulse",
  "drizzle",
  "sand stream",
  "snow warning",
  "electric surge",
  "hadron engine",
  "grassy surge",
  "psychic surge",
  "misty surge",
  "seed sower",
]);

function hasWeatherOrTerrainSetter(mon: PlayerPokemon | undefined): boolean {
  if (!mon) {
    return false;
  }
  const ab1 = String(mon.getAbility?.()?.name ?? "").toLowerCase();
  const ab2 = (mon as any)?.hasPassive?.() ? String((mon as any)?.getPassiveAbility?.()?.name ?? "").toLowerCase() : "";
  if (WEATHER_TERRAIN_SETTER_ABILITIES.has(ab1) || WEATHER_TERRAIN_SETTER_ABILITIES.has(ab2)) {
    return true;
  }
  return (mon.getMoveset?.() ?? []).some(pm => {
    const mn = String(pm?.getMove?.()?.name ?? "").toLowerCase();
    return (
      mn === "sunny day"
      || mn === "rain dance"
      || mn === "sandstorm"
      || mn === "snowscape"
      || mn === "hail"
      || mn.endsWith(" terrain")
    );
  });
}

/**
 * Returns true if `mon` currently has an immediate Friendship-based evolution
 * (e.g. Cosmog -> Cosmoem @ 43, Riolu -> Lucario, Type: Null -> Silvally, Munchlax, Togepi, Buneary, Golbat, Snom...).
 */
function hasPendingFriendshipEvolution(mon: PlayerPokemon | undefined): boolean {
  const spId = mon?.species?.speciesId;
  if (spId === undefined) {
    return false;
  }
  try {
    const evos = speciesDataRegistry.getEvolutions(spId) ?? [];
    return evos.some((e: any) => e?.condition?.key === EvoCondKey.FRIENDSHIP);
  } catch {
    return false;
  }
}

/**
 * Compute a Pokemon's true Carry BST across its FULL evolution tree AND all battle/Mega/Stellar/Complete forms
 * (prevents Cosmog 200->680, Magikarp 200->640, Gible 300->700, Terapagos 450->700, Palafin 457->650, Zygarde 486->708
 * from being demoted below bench mons in Smart Shop item/Rare Candy/PP routing!).
 */
function getEffectiveCarryBst(mon: PlayerPokemon | undefined): number {
  const sp = mon?.species as any;
  if (!sp) {
    return 300;
  }
  let maxBst: number = sp.baseTotal ?? 300;
  let isLegend = Boolean(sp.legendary || sp.subLegendary || sp.mythical);
  const visited = new Set<number>();
  const queue: any[] = [sp];
  if (sp.speciesId !== undefined) {
    visited.add(sp.speciesId);
  }

  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (typeof cur.baseTotal === "number" && cur.baseTotal > maxBst) {
      maxBst = cur.baseTotal;
    }
    if (cur.legendary || cur.subLegendary || cur.mythical) {
      isLegend = true;
    }
    for (const form of cur.forms ?? []) {
      if (typeof form?.baseTotal === "number" && form.baseTotal > maxBst) {
        maxBst = form.baseTotal;
      }
    }
    if (cur.speciesId !== undefined && speciesDataRegistry.hasEvolutions(cur.speciesId)) {
      for (const evo of speciesDataRegistry.getEvolutions(cur.speciesId) ?? []) {
        if (evo?.speciesId !== undefined && !visited.has(evo.speciesId)) {
          visited.add(evo.speciesId);
          const nextSp = speciesDataRegistry.getSpecies(evo.speciesId);
          if (nextSp) {
            queue.push(nextSp);
          }
        }
      }
    }
  }

  if (isLegend) {
    maxBst += 60;
  }
  return maxBst;
}

function findPrimaryCarryIndex(party: PlayerPokemon[]): number {
  let bestIdx = 0;
  let bestScore = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < party.length; i++) {
    const mon = party[i];
    if (!mon) {
      continue;
    }
    const bst = getEffectiveCarryBst(mon);
    const lvl = mon.level ?? 5;
    // True Hyper-Carry by max-form BST & level (never fooled when Terapagos reverts to 450 BST outside battle!)
    const score = bst + lvl * 1.5 + (i === 0 ? 20 : 0);
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  return bestIdx;
}

let lastSelectedRewardItemId = "";
let lastSelectedRewardStat: Stat | undefined;
let lastSelectedRewardMoveType: PokemonType | undefined;
let lastAutoTransferWave = -1;

export function resetSmartShopState(): void {
  lastSelectedRewardItemId = "";
  lastSelectedRewardStat = undefined;
  lastSelectedRewardMoveType = undefined;
  lastAutoTransferWave = -1;
  resetDeclinedMoveState();
}

/**
 * Free Start-of-Shop Item Management (runs once per SelectModifierPhase BEFORE scoring rewards/shop):
 * 1) Discard trap Toxic Orb / Flame Orb if NO party member has Guts/Poison Heal/Magic Guard/etc.
 * 2) Auto-Transfer high-value held items & berries from Pickup/bench mons -> Primary Carry (respecting max stacks).
 */
export function runAutoItemManagement(scene: BattleScene): void {
  const wave = scene.currentBattle?.waveIndex ?? 1;
  if (wave === lastAutoTransferWave) {
    return;
  }
  lastAutoTransferWave = wave;

  const party = scene.getPlayerParty?.() ?? [];
  if (party.length === 0 || !Array.isArray(scene.modifiers)) {
    return;
  }
  const carryIdx = findPrimaryCarryIndex(party);
  const carry = party[carryIdx];
  if (!carry) {
    return;
  }

  // If a party member needs Friendship to evolve (e.g. Cosmog -> Cosmoem, Riolu, Type: Null...) and is buried at Slot 2+,
  // move it to Slot 1 so every Lure Double Battle brings [Slot 0 Sweeper + Slot 1 Friendship Mon] onto the field safely!
  if (party.length >= 2 && wave < 150) {
    const friendIdx = party.findIndex(p => p && !p.isFainted() && hasPendingFriendshipEvolution(p));
    if (friendIdx >= 2) {
      const tmp = party[1];
      party[1] = party[friendIdx];
      party[friendIdx] = tmp;
    }
  }

  const anyOrbSynergy = party.some(p => p && !p.isFainted() && hasStatusOrbSynergy(p));
  const carryIsPhys = isPhysicalCarryBuild(carry);
  const carryNatureGood = evaluateNatureForCarry((carry as any).nature, carry) > 0;

  // Snapshot list because removeModifier / tryTransferHeldItemModifier mutates scene.modifiers
  const heldMods = scene.modifiers.filter((m): m is PokemonHeldItemModifier => m instanceof PokemonHeldItemModifier);

  for (const mod of heldMods) {
    const idLower = `${String((mod.type as any)?.id ?? "")} ${String((mod.type as any)?.name ?? "")}`.toLowerCase();
    const isStatusOrb =
      idLower.includes("toxic_orb")
      || idLower.includes("toxic orb")
      || idLower.includes("flame_orb")
      || idLower.includes("flame orb");

    // 1) Discard useless Toxic Orb / Flame Orb when nobody in party benefits from self-status!
    if (isStatusOrb && !anyOrbSynergy) {
      try {
        scene.removeModifier(mod, false);
      } catch {
        // ignore
      }
      continue;
    }

    // Only transfer items currently held by non-Carry teammates (e.g. Pickup Dedenne!)
    if (!mod.isTransferable || mod.pokemonId === carry.id) {
      continue;
    }
    if (isStatusOrb || idLower.includes("mystical_rock") || idLower.includes("mystical rock")) {
      continue;
    }

    let shouldTransferToCarry = false;
    if (mod instanceof BerryModifier) {
      const bt = mod.berryType;
      shouldTransferToCarry =
        bt === BerryType.LEPPA
        || bt === BerryType.SITRUS
        || bt === BerryType.LUM
        || bt === BerryType.ENIGMA
        || bt === BerryType.SALAC
        || bt === BerryType.LANSAT
        || bt === BerryType.GANLON
        || bt === BerryType.APICOT
        || bt === BerryType.STARF
        || (bt === BerryType.PETAYA && !carryIsPhys)
        || (bt === BerryType.LIECHI && carryIsPhys);
    } else if (mod instanceof AttackTypeBoosterModifier) {
      const mt = (mod as any).moveType as PokemonType | undefined;
      shouldTransferToCarry = mt !== undefined && monHasDamagingMoveOfType(carry, mt);
    } else if (
      idLower.includes("leftovers")
      || idLower.includes("shell_bell")
      || idLower.includes("shell bell")
      || idLower.includes("focus_band")
      || idLower.includes("focus band")
      || idLower.includes("reviver_seed")
      || idLower.includes("reviver seed")
      || idLower.includes("scope_lens")
      || idLower.includes("scope lens")
      || idLower.includes("wide_lens")
      || idLower.includes("wide lens")
      || idLower.includes("king_s_rock")
      || idLower.includes("kings_rock")
      || idLower.includes("king's rock")
      || idLower.includes("quick_claw")
      || idLower.includes("quick claw")
      || idLower.includes("multi_lens")
      || idLower.includes("multi lens")
      || idLower.includes("grip_claw")
      || idLower.includes("grip claw")
      || idLower.includes("golden_punch")
      || idLower.includes("golden punch")
      || ((idLower.includes("lucky_egg") || idLower.includes("golden_egg")) && wave < 195)
      || (idLower.includes("soul_dew") && carryNatureGood)
    ) {
      shouldTransferToCarry = true;
    }

    if (!shouldTransferToCarry) {
      continue;
    }

    const qty = Math.max(1, mod.getStackCount?.() ?? (mod as any).stackCount ?? 1);
    for (let tryQty = qty; tryQty >= 1; tryQty--) {
      try {
        if (scene.canTransferHeldItemModifier?.(mod, carry, tryQty)) {
          scene.tryTransferHeldItemModifier(mod, carry, false, tryQty, undefined, undefined, true);
          break;
        }
      } catch {
        break;
      }
    }
  }
}

function extractModifierItemId(type: any): string {
  return `${String(type?.id ?? "")} ${String(type?.key ?? "")} ${String(type?.localeKey ?? "")} ${String(type?.name ?? "")}`.toLowerCase();
}

const STATUS_ORB_SYNERGY_ABILITIES = new Set([
  "guts",
  "poison heal",
  "toxic boost",
  "flare boost",
  "quick feet",
  "marvel scale",
  "magic guard",
]);

function hasStatusOrbSynergy(mon: PlayerPokemon | undefined): boolean {
  if (!mon) {
    return false;
  }
  const ab1 = String(mon.getAbility?.()?.name ?? "").toLowerCase();
  const ab2 = (mon as any)?.hasPassive?.() ? String((mon as any)?.getPassiveAbility?.()?.name ?? "").toLowerCase() : "";
  return STATUS_ORB_SYNERGY_ABILITIES.has(ab1) || STATUS_ORB_SYNERGY_ABILITIES.has(ab2);
}

function monHasDamagingMoveOfType(mon: PlayerPokemon | undefined, moveType: PokemonType): boolean {
  if (!mon) {
    return false;
  }
  return (mon.getMoveset?.() ?? []).some(pm => {
    const mv = pm?.getMove?.();
    return mv && mv.category !== MoveCategory.STATUS && (mv.power ?? 0) > 0 && mv.type === moveType;
  });
}

/**
 * Evaluate how well a Nature (from a Mint or Carry's own Nature for Soul Dew) fits `carry`:
 * +1 = good (boosts primary Atk/SpAtk or Speed without lowering the other), 0 = neutral/mixed, -1 = harmful!
 */
function evaluateNatureForCarry(nature: number | undefined, carry: PlayerPokemon | undefined): -1 | 0 | 1 {
  if (nature === undefined || !carry) {
    return 0;
  }
  const isPhys = isPhysicalCarryBuild(carry);
  const mainStat = isPhys ? Stat.ATK : Stat.SPATK;
  const mainMult = getNatureStatMultiplier(nature as any, mainStat);
  const spdMult = getNatureStatMultiplier(nature as any, Stat.SPD);
  if (mainMult < 1 || spdMult < 1) {
    return -1;
  }
  if (mainMult > 1 || spdMult > 1) {
    return 1;
  }
  return 0;
}

const PHYSICAL_DUAL_MEGA_STONES = new Set<FormChangeItem>([
  FormChangeItem.MEWTWONITE_X,
  FormChangeItem.CHARIZARDITE_X,
  FormChangeItem.RAICHUNITE_X,
]);
const SPECIAL_DUAL_MEGA_STONES = new Set<FormChangeItem>([
  FormChangeItem.MEWTWONITE_Y,
  FormChangeItem.CHARIZARDITE_Y,
  FormChangeItem.RAICHUNITE_Y,
]);

function canMonGigantamax(mon: PlayerPokemon | undefined): boolean {
  if (!mon?.species) {
    return false;
  }
  try {
    const formKey = mon.getFormKey?.() ?? "";
    const changes = speciesDataRegistry.getFormChanges(mon.species.speciesId) ?? [];
    return changes.some(fc => {
      if (fc.preFormKey !== formKey || !fc.trigger?.hasTriggerType?.(SpeciesFormChangeItemTrigger)) {
        return false;
      }
      const trig = fc.findTrigger(SpeciesFormChangeItemTrigger) as SpeciesFormChangeItemTrigger | null;
      return Boolean(trig && trig.item === FormChangeItem.MAX_MUSHROOM);
    });
  } catch {
    return false;
  }
}

function canMonMegaEvolve(mon: PlayerPokemon | undefined): boolean {
  if (!mon?.species) {
    return false;
  }
  try {
    const formKey = mon.getFormKey?.() ?? "";
    const changes = speciesDataRegistry.getFormChanges(mon.species.speciesId) ?? [];
    return changes.some(fc => {
      if (fc.preFormKey !== formKey || !fc.trigger?.hasTriggerType?.(SpeciesFormChangeItemTrigger)) {
        return false;
      }
      const trig = fc.findTrigger(SpeciesFormChangeItemTrigger) as SpeciesFormChangeItemTrigger | null;
      return Boolean(trig && trig.item > FormChangeItem.NONE && trig.item < FormChangeItem.BLUE_ORB);
    });
  } catch {
    return false;
  }
}

function hasHugeOrPurePower(mon: PlayerPokemon | undefined): boolean {
  if (!mon) {
    return false;
  }
  const ab1 = String(mon.getAbility?.()?.name ?? "").toLowerCase();
  const ab2 = (mon as any)?.hasPassive?.() ? String((mon as any)?.getPassiveAbility?.()?.name ?? "").toLowerCase() : "";
  return ab1 === "huge power" || ab1 === "pure power" || ab2 === "huge power" || ab2 === "pure power";
}

function isPhysicalCarryBuild(mon: PlayerPokemon | undefined): boolean {
  if (!mon) {
    return false;
  }
  const rawAtk = mon.stats?.[Stat.ATK] ?? 10;
  const atk = hasHugeOrPurePower(mon) ? rawAtk * 2 : rawAtk;
  const spatk = mon.stats?.[Stat.SPATK] ?? 10;
  let physScore = atk > spatk * 1.1 ? 2 : 0;
  let specScore = spatk > atk * 1.1 ? 2 : 0;
  for (const pm of mon.getMoveset?.() ?? []) {
    const mv = pm?.getMove?.();
    if (!mv) {
      continue;
    }
    const name = String(mv.name ?? "").toLowerCase();
    if (name === "photon geyser") {
      continue;
    }
    if (mv.category === MoveCategory.PHYSICAL && (mv.power ?? 0) > 0) {
      physScore += 1;
    } else if (mv.category === MoveCategory.SPECIAL && (mv.power ?? 0) > 0) {
      specScore += 1;
    } else if (name === "swords dance" || name === "dragon dance" || name === "bulk up" || name === "coil") {
      physScore += 2;
    } else if (name === "calm mind" || name === "nasty plot" || name === "quiver dance" || name === "tail glow") {
      specScore += 2;
    }
  }
  return physScore > specScore;
}

/**
 * Execute a `SmartShopDecision`, supporting ALL 0..13 shop slots (Row 3 = 0..6, Row 2 = 7..13)
 * so Revive, Max Revive, and Sacred Ash at indices >= 6 are ALWAYS purchasable!
 */
export function executeSmartShopDecision(scene: BattleScene, decision: SmartShopDecision): boolean {
  lastSelectedRewardItemId = (decision.itemId ?? "").toLowerCase();
  lastSelectedRewardStat = decision.vitaminStat;
  lastSelectedRewardMoveType = decision.boostMoveType;
  if (decision.shopIndex !== undefined) {
    const handler = scene.ui?.handlers?.[UiMode.MODIFIER_SELECT] as any;
    const callback: ((rowCursor: number, cursor: number) => boolean) | undefined =
      handler?.onActionInput ?? handler?.modifierSelectCallback;
    if (callback) {
      const idx = decision.shopIndex;
      const rowCursor = idx < SHOP_OPTIONS_ROW_LIMIT ? 3 : 2;
      const cursor = idx < SHOP_OPTIONS_ROW_LIMIT ? idx : idx - SHOP_OPTIONS_ROW_LIMIT;
      // Note: SelectModifierPhase.selectShopModifierOption returns `false` on error OR when opening Party UI (cost !== -1),
      // so check whether UI transitioned or money changed / phase progressed rather than trusting callback's boolean alone.
      const prevMode = scene.ui?.mode;
      const prevMoney = scene.money ?? 0;
      const ret = callback(rowCursor, cursor);
      return Boolean(ret || scene.ui?.mode !== prevMode || (scene.money ?? 0) !== prevMoney);
    }
  }
  executeAction(scene, decision.action);
  return true;
}

/**
 * Compute how valuable it is to KEEP a party member (protecting Slot 0 Carry, Shiny,
 * Legendary, unlocked Passive Ability, Pickup/Honey Gather utility, Boss counters, BST & Level).
 */
export function computePartyMemberKeepValue(mon: PlayerPokemon, slotIndex: number): number {
  const species = mon.species as any;
  const bst: number = species?.baseTotal ?? 300;
  const isShiny = Boolean(mon.shiny);
  const isLegendary = Boolean(species?.legendary || species?.subLegendary || species?.mythical || bst >= 570);
  const hasPassive = Boolean((mon as any).hasPassive?.());
  const ab = String(mon.getAbility?.()?.name ?? "").toLowerCase();
  const isUtility = ab === "pickup" || ab === "honey gather";
  const types = mon.getTypes?.() ?? [];
  const hasBossCounterType = types.some(t => BOSS_COUNTER_TYPES.has(t));

  let keepValue = bst * 0.25 + (mon.level ?? 5) * 1.2;
  if (slotIndex === 0) {
    keepValue += 120; // Protect primary Hyper-Carry in slot 0
  }
  if (isShiny) {
    keepValue += 220;
  }
  if (isLegendary) {
    keepValue += 180;
  }
  if (hasPassive) {
    keepValue += 160; // Strongly protect starters with unlocked Passive Ability!
  }
  if (isUtility) {
    keepValue += 95;
  }
  if (hasBossCounterType) {
    keepValue += 50;
  }
  return keepValue;
}

/**
 * Pick the weakest / lowest-synergy party member (index 0..5) to release
 * when catching a Shiny, Legendary, or strictly stronger counter with a full 6/6 party.
 */
export function pickWeakestPartySlotToRelease(party: PlayerPokemon[]): number {
  if (party.length === 0) {
    return 0;
  }
  let worstIdx = party.length - 1;
  let worstValue = Number.POSITIVE_INFINITY;

  for (let i = 0; i < party.length; i++) {
    const mon = party[i];
    if (!mon) {
      return i;
    }
    const keepValue = computePartyMemberKeepValue(mon, i);
    if (keepValue < worstValue) {
      worstValue = keepValue;
      worstIdx = i;
    }
  }

  return worstIdx;
}

/**
 * Pick the optimal eligible party slot when a Shop/Reward item opens `UiMode.PARTY`:
 * - Revive items -> pick highest-value fainted teammate (Slot 0 Carry first)
 * - Healing items (where full-HP mons are filtered out) -> pick most injured teammate (Carry weighted)
 * - Power-up items (Rare Candy, Vitamins, Held Items, Leftovers, Shell Bell, Multi Lens, Type Boosters, TMs)
 *   -> ALWAYS funnel onto the Hyper-Carry (Slot 0, highest level & BST) instead of random injured bench mons!
 */
export function pickBestPartyTargetForItem(
  party: PlayerPokemon[],
  filter: ((mon: PlayerPokemon) => string | null) | undefined,
): number {
  const eligible: Array<{
    idx: number;
    mon: PlayerPokemon;
    hpRatio: number;
    missingPp: number;
    zeroPpMoves: number;
    lowPpMoves: number;
  }> = [];
  let rejectedFullHpMon = false;
  let rejectedFullPpMon = false;
  let rejectedMissingHpMon = false;
  let hasAliveEligible = false;
  let hasFaintedEligible = false;

  const getMonPpStats = (mon: PlayerPokemon): { missingPp: number; zeroPpMoves: number; lowPpMoves: number } => {
    let missingPp = 0;
    let zeroPpMoves = 0;
    let lowPpMoves = 0;
    for (const pm of mon.getMoveset?.() ?? []) {
      const mv = pm?.getMove?.();
      if (!mv || mv.category === MoveCategory.STATUS || (mv.power ?? 0) <= 0) {
        continue;
      }
      const maxPp = Math.max(1, pm.getMovePp?.() ?? mv.pp ?? 1);
      const used = Math.max(0, pm.ppUsed ?? 0);
      const curPp = Math.max(0, maxPp - used);
      missingPp += used;
      if (used >= maxPp) {
        zeroPpMoves++;
      } else if (used > 0 && (curPp <= 3 || curPp / maxPp <= 0.45)) {
        lowPpMoves++;
      }
    }
    return { missingPp, zeroPpMoves, lowPpMoves };
  };

  for (let i = 0; i < party.length; i++) {
    const mon = party[i];
    if (!mon) {
      continue;
    }
    const maxHp = Math.max(1, mon.getMaxHp?.() ?? 1);
    const hpRatio = Math.max(0, mon.hp) / maxHp;
    const { missingPp, zeroPpMoves, lowPpMoves } = getMonPpStats(mon);
    const isRejected = typeof filter === "function" && filter(mon) !== null;
    if (isRejected) {
      if (!mon.isFainted() && hpRatio >= 0.99) {
        rejectedFullHpMon = true;
      }
      if (!mon.isFainted() && hpRatio < 0.99) {
        rejectedMissingHpMon = true;
      }
      if (!mon.isFainted() && missingPp === 0) {
        rejectedFullPpMon = true;
      }
      continue;
    }
    if (mon.isFainted()) {
      hasFaintedEligible = true;
    } else {
      hasAliveEligible = true;
    }
    eligible.push({ idx: i, mon, hpRatio, missingPp, zeroPpMoves, lowPpMoves });
  }

  if (eligible.length === 0) {
    return -1;
  }

  const idIsRevive = lastSelectedRewardItemId.includes("revive") || lastSelectedRewardItemId.includes("sacred_ash");
  const idIsPp = lastSelectedRewardItemId.includes("ether") || lastSelectedRewardItemId.includes("elixir");
  const idIsHeal =
    !idIsRevive
    && !idIsPp
    && (lastSelectedRewardItemId.includes("potion")
      || lastSelectedRewardItemId.includes("full_restore")
      || lastSelectedRewardItemId.includes("full restore")
      || lastSelectedRewardItemId.includes("full_heal")
      || lastSelectedRewardItemId.includes("full heal"));

  const isReviveItem = idIsRevive || (hasFaintedEligible && !hasAliveEligible);
  const anyEligibleMissingPp = eligible.some(e => e.missingPp > 0);
  const anyEligibleZeroPp = eligible.some(e => e.zeroPpMoves > 0);
  // Distinguish PP restore items (Ether/Elixir) from HP heal items (Potion/Full Restore)!
  // Prefer explicit itemId from Shop/Reward selection first so status-only bench mons NEVER misroute Elixirs!
  const isPpItem =
    !isReviveItem
    && (idIsPp
      || (!idIsHeal
        && anyEligibleMissingPp
        && ((rejectedFullPpMon && (rejectedMissingHpMon || eligible.every(e => e.missingPp > 0)))
          || (!rejectedFullHpMon && anyEligibleZeroPp && eligible.every(e => e.missingPp > 0)))));
  const isHealItem = !isReviveItem && !isPpItem && (idIsHeal || rejectedFullHpMon);

  let bestIdx = eligible[0].idx;
  let bestScore = Number.NEGATIVE_INFINITY;
  const carryIdx = findPrimaryCarryIndex(party);

  for (const { idx, mon, hpRatio, missingPp, zeroPpMoves, lowPpMoves } of eligible) {
    const bst = getEffectiveCarryBst(mon);
    const lvl = mon.level ?? 5;
    const isCarry = idx === carryIdx;
    let score: number;
    if (isReviveItem) {
      // Revive highest-value teammate first (true Hyper-Carry strongly prioritized even if rotated out of Slot 0!)
      score = (isCarry ? 120 : 0) + lvl * 1.5 + bst * 0.25 - idx * 4;
    } else if (isPpItem) {
      // Prioritize mons that ACTUALLY have 0-PP or critically low-PP damaging moves (<=3 PP or <=45%)
      // so a healthy Carry missing 1-2 PP (23/24) never hijacks 6 Ethers bought for a 1/5 teammate!
      const urgentPp = zeroPpMoves > 0 || lowPpMoves > 0;
      score = zeroPpMoves * 260 + lowPpMoves * 150 + missingPp * 6 + (isCarry && urgentPp ? 90 : 0) + bst * 0.1;
    } else if (isHealItem) {
      // Heal most injured mon, with strong priority for keeping true Hyper-Carry healthy
      score = (1 - hpRatio) * 100 + (isCarry ? 35 : 0) + bst * 0.05 - idx * 2;
    } else {
      // Power-up / Held Item / Rare Candy / Vitamin / Type Booster / TM -> funnel onto true Hyper-Carry,
      // EXCEPT items with specific holder synergy (Mystical Rock, Status Orbs, Type Boosters, Atk/SpAtk Vitamins)!
      const isMysticalRock = lastSelectedRewardItemId.includes("mystical_rock");
      const isStatusOrb =
        lastSelectedRewardItemId.includes("toxic_orb") || lastSelectedRewardItemId.includes("flame_orb");
      let synergyBonus = 0;
      if (isMysticalRock && hasWeatherOrTerrainSetter(mon)) {
        synergyBonus += 450;
      }
      if (isStatusOrb && hasStatusOrbSynergy(mon)) {
        synergyBonus += 500;
      }
      if (lastSelectedRewardMoveType !== undefined) {
        synergyBonus += monHasDamagingMoveOfType(mon, lastSelectedRewardMoveType) ? 320 : -220;
      }
      if (lastSelectedRewardStat === Stat.ATK) {
        synergyBonus += isPhysicalCarryBuild(mon) ? 260 : -180;
      } else if (lastSelectedRewardStat === Stat.SPATK) {
        synergyBonus += isPhysicalCarryBuild(mon) ? -180 : 260;
      }
      score = (isCarry ? 180 : 0) + lvl * 1.2 + bst * 0.2 - idx * 8 + synergyBonus;
    }
    if (score > bestScore) {
      bestScore = score;
      bestIdx = idx;
    }
  }

  return bestIdx;
}

/**
 * Pick the best move index on `mon` for `PartyUiMode.MOVE_MODIFIER` (PP Up / PP Max / Ether / Max Ether):
 * Strongly prioritizes high-power damaging nukes with the LOWEST max PP (e.g., 5-PP Dragon Energy / Fusion Flare / Mist Ball)
 * instead of blindly clicking Move 1!
 */
/**
 * Pick the best index into `mon.getLearnableLevelMoves()` for `PartyUiMode.REMEMBER_MOVE_MODIFIER` (Memory Mushroom),
 * strongly prioritizing STAB/high-BP moves matching `mon`'s CURRENT dominant offensive stat (e.g. Core Enforcer / Earth Power
 * after Zygarde Mega-evolves from 100 Atk -> 216 SpAtk, or Physical Water moves on Huge Power Mega Starmie!).
 */
export function pickBestRememberMoveIndex(mon: PlayerPokemon | undefined): number {
  if (!mon) {
    return -1;
  }
  const learnable: [number, number, any][] = (mon as any).getLearnableLevelMoves?.() ?? [];
  if (learnable.length === 0) {
    return -1;
  }
  const currentMoveIds = new Set((mon.getMoveset?.() ?? []).map(pm => pm?.moveId));
  const rawAtk = mon.stats?.[Stat.ATK] ?? 10;
  const effAtk = hasHugeOrPurePower(mon) ? rawAtk * 2 : rawAtk;
  const spatk = mon.stats?.[Stat.SPATK] ?? 10;
  const wantSpec = spatk > effAtk * 1.15;
  const wantPhys = effAtk > spatk * 1.15;
  const monTypes = mon.getTypes?.() ?? [];

  let bestIdx = -1;
  let bestScore = -1;
  for (let i = 0; i < learnable.length; i++) {
    const moveId = learnable[i]?.[1];
    if (moveId === undefined || currentMoveIds.has(moveId)) {
      continue;
    }
    const mv = allMoves[moveId];
    if (!mv || mv.category === MoveCategory.STATUS || (mv.power ?? 0) < 60) {
      continue;
    }
    const mn = String(mv.name ?? "").toLowerCase();
    if (
      mn === "hyper beam"
      || mn === "giga impact"
      || mn === "solar beam"
      || mn === "focus punch"
      || mn === "explosion"
      || mn === "self-destruct"
      || mn === "fissure"
      || mn === "sheer cold"
      || mn === "guillotine"
      || mn === "horn drill"
    ) {
      continue;
    }
    const matchesStat =
      (wantSpec && mv.category === MoveCategory.SPECIAL)
      || (wantPhys && mv.category === MoveCategory.PHYSICAL)
      || (!wantSpec && !wantPhys);
    if (!matchesStat) {
      continue;
    }
    const acc = mv.accuracy > 0 ? Math.min(1, mv.accuracy / 100) : 1.0;
    const stab = monTypes.includes(mv.type) ? 1.45 : 1.0;
    const sigBonus =
      mn === "core enforcer" || mn === "nihil light" || mn === "thousand arrows"
        ? 45
        : mn === "earth power" || mn === "thousand waves" || mn === "land's wrath"
          ? 25
          : mn === "earthquake" || mn === "surf" || mn === "discharge" || mn === "boomburst"
            ? -12
            : 0;
    const score = (mv.power ?? 0) * acc * stab + sigBonus;
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function carryNeedsMemoryMushroomStatFlip(carry: PlayerPokemon | undefined): boolean {
  if (!carry || carry.isFainted()) {
    return false;
  }
  const rawAtk = carry.stats?.[Stat.ATK] ?? 10;
  const effAtk = hasHugeOrPurePower(carry) ? rawAtk * 2 : rawAtk;
  const spatk = carry.stats?.[Stat.SPATK] ?? 10;
  const strongSpec = spatk > effAtk * 1.35;
  const strongPhys = effAtk > spatk * 1.35;
  if (!strongSpec && !strongPhys) {
    return false;
  }
  const remIdx = pickBestRememberMoveIndex(carry);
  if (remIdx < 0) {
    return false;
  }
  const moveset = carry.getMoveset?.() ?? [];
  const matchingMoves = moveset.filter(pm => {
    const mv = pm?.getMove?.();
    if (!mv || mv.category === MoveCategory.STATUS || (mv.power ?? 0) < 60) {
      return false;
    }
    return strongSpec ? mv.category === MoveCategory.SPECIAL : mv.category === MoveCategory.PHYSICAL;
  }).length;
  if (matchingMoves < 2) {
    return true;
  }
  // Also replace a mismatched-category STAB move (e.g. Physical Earthquake on 216-SpAtk Mega Zygarde!)
  // when a matching-category STAB move of that same type (e.g. Earth Power) is available to remember!
  const learnable: [number, number, any][] = (carry as any).getLearnableLevelMoves?.() ?? [];
  const remMove = allMoves[learnable[remIdx]?.[1]];
  const monTypes = carry.getTypes?.() ?? [];
  if (remMove && monTypes.includes(remMove.type)) {
    const hasWrongCatSameStab = moveset.some(pm => {
      const mv = pm?.getMove?.();
      return mv && mv.type === remMove.type && mv.category !== MoveCategory.STATUS && mv.category !== remMove.category;
    });
    if (hasWrongCatSameStab) {
      return true;
    }
  }
  return false;
}

export function pickBestMoveIndexForModifier(
  mon: PlayerPokemon | undefined,
  moveFilter?: (move: any) => string | null,
): number {
  const moves = mon?.getMoveset?.() ?? [];
  let bestIdx = 0;
  let bestScore = Number.NEGATIVE_INFINITY;
  for (let m = 0; m < moves.length; m++) {
    const pm = moves[m];
    if (!pm) {
      continue;
    }
    if (typeof moveFilter === "function" && moveFilter(pm) !== null) {
      continue;
    }
    const mv = pm.getMove?.();
    const maxPp = Math.max(1, pm.getMovePp?.() ?? mv?.pp ?? 15);
    const ppUsed = pm.ppUsed ?? 0;
    const isDamaging = Boolean(mv && mv.category !== MoveCategory.STATUS && (mv.power ?? 0) > 0);
    const power = mv?.power ?? 0;
    const isEmptyDamaging = isDamaging && ppUsed >= maxPp;
    // Prioritize empty 0-PP damaging moves (+120 for Ether), then low-PP high-power nukes (5 PP -> +150, 10 PP -> +100)
    const score =
      (isDamaging ? 100 + power * 0.5 : 10) + (isEmptyDamaging ? 120 : 0) + Math.max(0, 20 - maxPp) * 10 + ppUsed * 8;
    if (score > bestScore) {
      bestScore = score;
      bestIdx = m;
    }
  }
  return bestIdx;
}

const BIOME_DOMINANT_TYPES: Array<{ keywords: string[]; types: PokemonType[] }> = [
  { keywords: ["fairy", "tiên"], types: [PokemonType.FAIRY] },
  { keywords: ["snow", "ice", "tuyết", "băng"], types: [PokemonType.ICE] },
  { keywords: ["volcano", "núi lửa"], types: [PokemonType.FIRE] },
  { keywords: ["sea", "ocean", "lake", "beach", "seabed", "biển", "hồ", "bãi"], types: [PokemonType.WATER] },
  { keywords: ["abyss", "vực"], types: [PokemonType.DARK, PokemonType.GHOST] },
  { keywords: ["graveyard", "nghĩa địa"], types: [PokemonType.GHOST] },
  { keywords: ["swamp", "đầm lầy"], types: [PokemonType.POISON, PokemonType.WATER] },
  { keywords: ["dojo", "võ đường"], types: [PokemonType.FIGHTING] },
  { keywords: ["factory", "nhà máy"], types: [PokemonType.STEEL] },
  { keywords: ["power plant", "nhà máy điện"], types: [PokemonType.ELECTRIC] },
  {
    keywords: ["forest", "jungle", "meadow", "tall grass", "rừng", "đồng cỏ"],
    types: [PokemonType.GRASS, PokemonType.BUG],
  },
  { keywords: ["desert", "badlands", "sa mạc"], types: [PokemonType.GROUND, PokemonType.ROCK] },
  { keywords: ["mountain", "cave", "núi", "hang"], types: [PokemonType.ROCK, PokemonType.GROUND] },
  { keywords: ["temple", "space", "đền", "vũ trụ"], types: [PokemonType.PSYCHIC] },
  { keywords: ["wasteland", "hoang mạc"], types: [PokemonType.DRAGON] },
  { keywords: ["slum", "metropolis", "thành phố"], types: [PokemonType.NORMAL, PokemonType.POISON] },
  { keywords: ["island", "đảo"], types: [PokemonType.WATER, PokemonType.GRASS] },
];

/**
 * Pick the safest / most favorable Biome option in `SelectBiomePhase` for our Slot 0 Carry
 * (favoring biomes whose dominant types are weak to our Carry's moves, avoiding lethal counter biomes).
 */
export function pickBestBiomeOptionIndex(scene: BattleScene, options: Array<{ label?: string }>): number {
  if (options.length <= 1) {
    return 0;
  }
  // Run free Start-of-Shop Auto-Transfer (Pickup/bench -> Carry) & Trap Orb Discard BEFORE scoring!
  runAutoItemManagement(scene);

  const party = scene.getPlayerParty?.() ?? [];
  const carry = party[findPrimaryCarryIndex(party)] ?? party.find(p => p && !p.isFainted()) ?? party[0];
  if (!carry) {
    return 0;
  }
  const carryTypes = carry.getTypes?.() ?? [];
  const carryAtkTypes = (carry.getMoveset?.() ?? [])
    .map(pm => pm?.getMove?.())
    .filter(mv => mv && mv.category !== MoveCategory.STATUS && (mv.power ?? 0) > 0)
    .map(mv => mv.type as PokemonType);

  let bestIdx = 0;
  let bestScore = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < options.length; i++) {
    const label = String(options[i]?.label ?? "").toLowerCase();
    const matched = BIOME_DOMINANT_TYPES.find(b => b.keywords.some(kw => label.includes(kw)));
    let score = 0;
    if (matched) {
      for (const bType of matched.types) {
        // Defensive risk: avoid biomes whose dominant type hits our Carry super-effectively!
        let incomingMult = 1;
        for (const ct of carryTypes) {
          incomingMult *= getTypeDamageMultiplier(bType, ct);
        }
        if (incomingMult >= 4) {
          score -= 90;
        } else if (incomingMult >= 2) {
          score -= 45;
        } else if (incomingMult <= 0.5) {
          score += 20;
        }

        // Offensive reward: favor biomes where our Carry's moves hit super-effectively!
        let bestOutMult = 0;
        for (const at of carryAtkTypes) {
          bestOutMult = Math.max(bestOutMult, getTypeDamageMultiplier(at, bType));
        }
        if (bestOutMult >= 2) {
          score += 35;
        } else if (bestOutMult <= 0.5) {
          score -= 25;
        }
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }

  return bestIdx;
}

function getCarryPpNeed(
  aliveMons: PlayerPokemon[],
  wave = 1,
): {
  needed: boolean;
  multiMoveLow: boolean;
  hasEmptyEmergency: boolean;
  preBossTopUp: boolean;
  maxMissingSingleMove: number;
  movesMissingPp: number;
} {
  const isEndgamePreBoss = wave === 113 || wave === 163 || wave === 188 || wave === 189 || wave === 194 || wave === 199;
  const isPreBossTopUpWave =
    isEndgamePreBoss || wave === 113 || wave === 114 || wave === 163 || wave === 164 || (wave >= 181 && wave <= 189);
  // Sort by max-form BST desc so our true Hyper-Carry (incl. Terapagos/Palafin/Zygarde!) is ALWAYS checked even if rotated!
  const sorted = [...aliveMons].sort((a, b) => getEffectiveCarryBst(b) - getEffectiveCarryBst(a));
  let needed = false;
  let maxLowMovesOnOneMon = 0;
  let hasEmptyEmergency = false;
  let preBossTopUp = false;
  let maxMissingSingleMove = 0;
  let movesMissingPp = 0;

  for (let rank = 0; rank < sorted.length; rank++) {
    const mon = sorted[rank];
    const isPrimaryCarry = rank < 2;
    // On E4 gauntlet (W182-189) & endgame prep (W194-199), also check support teammates when truly depleted
    // (0 PP or <=2 PP / <=35%), WITHOUT over-buying Ethers for 8/10 or 9/10 moves!
    const isEndgameSupport = !isPrimaryCarry && ((wave >= 182 && wave <= 189) || wave >= 194);
    const isCheckedMon = isPrimaryCarry || isEndgameSupport;
    let lowMoves = 0;
    let emptyMoves = 0;
    let totalDamaging = 0;
    let monMaxMiss = 0;
    let monMissCount = 0;

    for (const pm of mon.getMoveset?.() ?? []) {
      const mv = pm?.getMove?.();
      if (!mv || mv.category === MoveCategory.STATUS || (mv.power ?? 0) <= 0) {
        continue;
      }
      totalDamaging++;
      const maxPp = Math.max(1, pm.getMovePp?.() ?? mv.pp ?? 1);
      const used = Math.max(0, pm.ppUsed ?? 0);
      const curPp = Math.max(0, maxPp - used);
      if (used > 0) {
        monMissCount++;
        if (used > monMaxMiss) {
          monMaxMiss = used;
        }
      }
      if (curPp === 0) {
        emptyMoves++;
        lowMoves++;
      } else if (isPrimaryCarry) {
        if (
          curPp / maxPp < 0.35
          || (wave === 199 && curPp / maxPp < 0.65)
          || (isEndgamePreBoss && maxPp <= 10 && curPp <= Math.floor(maxPp * 0.5))
        ) {
          lowMoves++;
        }
      } else if (isEndgameSupport && curPp <= 2 && curPp / maxPp <= 0.35) {
        lowMoves++;
      }
      if (isPreBossTopUpWave && rank === 0 && curPp / maxPp < 0.65) {
        preBossTopUp = true;
      }
      // On W199 right before Pressure Eternatus, a strong low-PP nuke (e.g. 5-PP Gigaton Hammer / Dragon Energy)
      // at <=40% PP is a PP emergency so Shop will spend spare cash to reroll for Ether/Elixir!
      if (wave === 199 && (mv.power ?? 0) >= 80 && maxPp <= 10 && curPp / maxPp <= 0.4) {
        hasEmptyEmergency = true;
      }
    }

    if (rank === 0) {
      maxMissingSingleMove = monMaxMiss;
      movesMissingPp = monMissCount;
    }

    // Trigger PP refill if:
    // - Any primary Carry or depleted E4/Endgame teammate has a low/empty damaging move, OR
    // - ANY alive teammate is completely out of PP (Struggle) or has >=2 empty damaging moves!
    if ((isCheckedMon && lowMoves > 0) || (totalDamaging > 0 && emptyMoves >= totalDamaging) || emptyMoves >= 2) {
      needed = true;
      if (lowMoves > maxLowMovesOnOneMon) {
        maxLowMovesOnOneMon = lowMoves;
      }
      if (isCheckedMon && (emptyMoves >= 2 || (totalDamaging > 0 && emptyMoves >= totalDamaging))) {
        hasEmptyEmergency = true;
      }
    }
  }
  return {
    needed,
    multiMoveLow: maxLowMovesOnOneMon >= 2,
    hasEmptyEmergency,
    preBossTopUp,
    maxMissingSingleMove,
    movesMissingPp,
  };
}

function isCombatXItem(text: string, type?: any): boolean {
  if (
    typeof type?.stat === "number"
    && (text.includes("tempstatstagebooster") || text.includes("temp_stat_stage_booster"))
  ) {
    return (
      type.stat === Stat.ATK
      || type.stat === Stat.DEF
      || type.stat === Stat.SPATK
      || type.stat === Stat.SPDEF
      || type.stat === Stat.SPD
    );
  }
  return (
    text.includes("x_attack")
    || text.includes("x attack")
    || text.includes("x_sp_atk")
    || text.includes("x sp. atk")
    || text.includes("x_speed")
    || text.includes("x speed")
    || text.includes("x_defense")
    || text.includes("x defense")
    || text.includes("x_sp_def")
    || text.includes("x sp. def")
    || text.includes("temp_stat_stage_booster")
  );
}

/**
 * Returns true if the X-Item matches our Carry's offensive stat (never buy/pick X Attack for Special Latias,
 * or X Sp. Atk for a Physical Carry!). Speed / Defense / Sp. Def match everyone.
 */
function isXItemMatchingCarry(text: string, carry: PlayerPokemon | undefined, type?: any): boolean {
  if (!carry) {
    return true;
  }
  const atk = carry.stats?.[Stat.ATK] ?? 10;
  const spatk = carry.stats?.[Stat.SPATK] ?? 10;
  const isXAtk =
    type?.stat === Stat.ATK || ((text.includes("x_attack") || text.includes("x attack")) && !text.includes("sp"));
  const isXSpAtk = type?.stat === Stat.SPATK || text.includes("x_sp_atk") || text.includes("x sp. atk");
  if (isXAtk && spatk > atk * 1.15) {
    return false;
  }
  if (isXSpAtk && atk > spatk * 1.15) {
    return false;
  }
  return true;
}

function scoreRewardItem(
  opt: ModifierTypeOption,
  faintedCount: number,
  avgHpRatio: number,
  leadHpRatio: number,
  minHpRatio: number,
  upcomingMajorFight: boolean,
  totalBalls: number,
  partyCount: number,
  wave: number,
  lowPpNeeded: boolean,
  carry?: PlayerPokemon,
  multiMoveLowPp = false,
  party: PlayerPokemon[] = [],
  preBossTopUp = false,
  activeLureWaves = 0,
): number {
  const type = opt?.type as any;
  if (!type) {
    return -999;
  }

  // Check localized name + language-independent id / localeKey / key / constructor name so it works in English & Vietnamese!
  const typeIdLower = String(type.id ?? "").toLowerCase();
  const text =
    `${String(type.name ?? "")} ${typeIdLower} ${String(type.localeKey ?? "")} ${String(type.key ?? "")} ${String(type.constructor?.name ?? "")}`.toLowerCase();
  const tier: number = typeof type.tier === "number" ? type.tier : 0;
  const pokeballType: PokeballType | undefined = type.pokeballType;
  const isVoucher = type.voucherType !== undefined || text.includes("voucher");
  const hasEnoughBalls = totalBalls >= 12 || (partyCount >= 6 && totalBalls >= 8);

  // Strong rarity priority: Common=0, Great=25, Ultra=50, Rogue=75, Master=100
  let score = tier * 25;

  // Egg Vouchers are permanent account progression (feeds Auto-Gacha!)
  if (isVoucher) {
    score += 70;
  }

  // Direct language-independent Pokeball checks (avoid hoarding Rogue/Ultra Balls over Carry power spikes!)
  if (pokeballType === PokeballType.MASTER_BALL || text.includes("master_ball") || text.includes("master ball")) {
    score += 85;
  } else if (pokeballType === PokeballType.ROGUE_BALL || text.includes("rogue_ball") || text.includes("rogue ball")) {
    score += hasEnoughBalls ? -40 : 12;
  } else if (pokeballType === PokeballType.ULTRA_BALL || text.includes("ultra_ball") || text.includes("ultra ball")) {
    score += hasEnoughBalls ? -30 : totalBalls < 8 ? 14 : 0;
  } else if (pokeballType === PokeballType.GREAT_BALL || pokeballType === PokeballType.POKEBALL) {
    score += hasEnoughBalls ? -25 : totalBalls < 5 ? 4 : -5;
  }

  // Never pick DNA Splicer blindly: random fusion destroys Mega Evolution, Passive Ability, and optimal Carry movesets!
  if (text.includes("dna_splicer") || text.includes("dna splicer")) {
    return -180;
  }

  // Toxic Orb / Flame Orb: lethal suicide trap on non-synergy Carries! Only pick if a teammate has Guts/Poison Heal/Magic Guard/etc.
  if (
    text.includes("toxic_orb")
    || text.includes("toxic orb")
    || text.includes("flame_orb")
    || text.includes("flame orb")
  ) {
    const anySynergy = party.some(p => p && !p.isFainted() && hasStatusOrbSynergy(p));
    return anySynergy ? score + 45 : -150;
  }

  // Mini Black Hole (Master Tier): #1 strongest item in Classic (steals 1 item from Eternamax/Bosses every turn!)
  if (text.includes("mini_black_hole") || text.includes("mini black hole")) {
    score += 120;
  }

  // IV Scanner has 0% combat value in planner/headless runs -> never beat Vitamins/Type Boosters/Rare Candies!
  if (text.includes("iv_scanner") || text.includes("iv scanner")) {
    score -= 35;
  }

  // Mints (PokemonNatureChangeModifierType): S-tier (+55) when boosting Carry's main Atk/SpAtk or Speed,
  // strictly rejected (-80) when lowering Carry's main Atk/SpAtk or Speed!
  if (typeof type.nature === "number" && text.includes("naturechange")) {
    const fit = evaluateNatureForCarry(type.nature, carry);
    score += fit > 0 ? 55 : fit < 0 ? -80 : -15;
  }

  // Tera Shards (TerastallizeModifierType): Stellar Tera is S-tier (especially Terapagos 700 BST Stellar Form!),
  // otherwise reward STAB Tera or defensive Fairy/Steel Tera; penalize off-type Tera!
  if (typeof type.teraType === "number" && text.includes("terastallize")) {
    const tt = type.teraType as PokemonType;
    if (tt === PokemonType.STELLAR) {
      const isTerapagos = String(carry?.species?.name ?? carry?.name ?? "")
        .toLowerCase()
        .includes("terapagos");
      score += isTerapagos ? 85 : 48;
    } else {
      const isGoodTera = monHasDamagingMoveOfType(carry, tt) || tt === PokemonType.FAIRY || tt === PokemonType.STEEL;
      score += isGoodTera ? 32 : -30;
    }
  }

  // Evolution Items (EvolutionItemModifierType): compare target evolved species' Atk vs SpAtk against mon's build
  // so multi-branch item evolutions (Charcadet, Kirlia, Scyther, Eevee, Slowpoke, Applin, Snorunt) never pick the wrong form!
  if (type.evolutionItem !== undefined) {
    const evoItem = type.evolutionItem;
    let evoBonus = 65;
    try {
      const compatMon = party.find(p => p && !p.isFainted() && (p as any).isEvolutionItemCompatible?.(evoItem));
      if (compatMon?.species) {
        const allEvos = speciesDataRegistry.getEvolutions(compatMon.species.speciesId) ?? [];
        if (allEvos.length >= 2) {
          const matchedEvo = allEvos.find((e: any) => e.item === evoItem);
          const targetSp = matchedEvo ? getPokemonSpecies(matchedEvo.speciesId) : undefined;
          if (targetSp?.baseStats) {
            const tAtk = targetSp.baseStats[Stat.ATK] ?? 50;
            const tSpAtk = targetSp.baseStats[Stat.SPATK] ?? 50;
            const monIsPhys = isPhysicalCarryBuild(compatMon);
            const targetIsPhys = tAtk > tSpAtk * 1.15;
            const targetIsSpec = tSpAtk > tAtk * 1.15;
            if ((monIsPhys && targetIsSpec) || (!monIsPhys && targetIsPhys)) {
              evoBonus = -40; // Wrong offensive branch — skip and wait for matching evolution item!
            } else {
              evoBonus = compatMon === carry ? 75 : 65;
            }
          }
        } else if (compatMon === carry) {
          evoBonus = 75;
        }
      }
    } catch {
      // keep default +65
    }
    score += evoBonus;
  }

  // Mega Evolution / Primal Orbs / Gigantamax / Form Change Items (huge Wave 100-200 power spikes!)
  // Note: Mega Stones & Primal Orbs are FormChangeItemModifierType (`type.formChangeItem`, constructor "FormChangeItemModifierType")!
  const fcItem: FormChangeItem | undefined =
    typeof type.formChangeItem === "number" && type.formChangeItem !== FormChangeItem.NONE
      ? (type.formChangeItem as FormChangeItem)
      : undefined;

  if (fcItem !== undefined) {
    const isCarryCompat = Boolean(carry && !carry.isFainted() && carry.isFormChangeItemCompatible?.(fcItem));
    if (isCarryCompat && carry) {
      const carryIsPhys = isPhysicalCarryBuild(carry);
      const isAdaptiveDualForm =
        fcItem === FormChangeItem.MEWTWONITE_X
        || fcItem === FormChangeItem.MEWTWONITE_Y
        || fcItem === FormChangeItem.N_SOLARIZER
        || fcItem === FormChangeItem.N_LUNARIZER;
      let mismatchDualForm =
        (PHYSICAL_DUAL_MEGA_STONES.has(fcItem) && !carryIsPhys)
        || (SPECIAL_DUAL_MEGA_STONES.has(fcItem) && carryIsPhys);

      let sidegradeScoreOverride: number | null = null;

      // Universal Form-Change evaluator:
      // 1) Multi-branch upgrades (Calyrex Ice/Shadow, Kyurem Black/White, Charizard X/Y, etc.)
      // 2) Same-BST sidegrades (Reveal Glass for Thundurus/Landorus/Tornadus/Enamorus, Origin Orbs, Deoxys, Rotom...)
      if (!mismatchDualForm && carry.species) {
        try {
          const curKey = carry.getFormKey?.() ?? "";
          const changes = (speciesDataRegistry.getFormChanges(carry.species.speciesId) ?? []).filter(
            fc => fc.preFormKey === curKey && fc.trigger?.hasTriggerType?.(SpeciesFormChangeItemTrigger),
          );
          const matchedFc = changes.find(fc => {
            const trig = fc.findTrigger(SpeciesFormChangeItemTrigger) as SpeciesFormChangeItemTrigger | null;
            return trig?.item === fcItem;
          });
          if (matchedFc) {
            const forms: any[] = carry.species.forms ?? [];
            const curForm = forms.find((fm: any) => fm?.formKey === curKey);
            const targetForm = forms.find((fm: any) => fm?.formKey === matchedFc.evoFormKey);
            const curStats: number[] = curForm?.baseStats ?? carry.species.baseStats ?? [50, 50, 50, 50, 50, 50];
            const targetStats: number[] = targetForm?.baseStats ?? carry.species.baseStats ?? [50, 50, 50, 50, 50, 50];
            const curBst: number = curForm?.baseTotal ?? carry.species.baseTotal ?? 500;
            const targetBst: number = targetForm?.baseTotal ?? carry.species.baseTotal ?? 500;

            if (!isAdaptiveDualForm && changes.length >= 2 && targetBst > curBst + 10) {
              const getFormOffense = (evoKey: string): "phys" | "spec" | "mixed" => {
                const f = forms.find((fm: any) => fm?.formKey === evoKey);
                const stats: number[] = f?.baseStats ?? carry.species.baseStats ?? [50, 50, 50, 50, 50, 50];
                const fAtk = stats[Stat.ATK] ?? 50;
                const fSpAtk = stats[Stat.SPATK] ?? 50;
                if (fAtk > fSpAtk * 1.15) {
                  return "phys";
                }
                if (fSpAtk > fAtk * 1.15) {
                  return "spec";
                }
                return "mixed";
              };
              const targetOff = getFormOffense(matchedFc.evoFormKey);
              const wantedOff = carryIsPhys ? "phys" : "spec";
              const hasBetterBranch = changes.some(
                fc => fc !== matchedFc && getFormOffense(fc.evoFormKey) === wantedOff,
              );
              if (targetOff !== "mixed" && targetOff !== wantedOff && hasBetterBranch) {
                mismatchDualForm = true;
              }
            } else if (targetBst <= curBst + 10) {
              // Same-BST sidegrade (e.g. Reveal Glass: Thundurus/Landorus/Tornadus/Enamorus):
              // Compare main offensive stat + Speed + Ability value instead of blindly giving +120!
              const offStat = carryIsPhys ? Stat.ATK : Stat.SPATK;
              const curAbName = String(carry.getAbility?.()?.name ?? "").toLowerCase();
              const targetAbId = targetForm?.ability1 ?? targetForm?.ability2 ?? targetForm?.abilityHidden;
              const targetAbName = targetAbId ? String(allAbilities[targetAbId]?.name ?? "").toLowerCase() : "";

              const abValue = (ab: string): number => {
                if (ab === "sheer force" || ab === "contrary" || ab === "huge power" || ab === "pure power") {
                  return 38;
                }
                if (
                  ab === "intimidate"
                  || ab === "volt absorb"
                  || ab === "regenerator"
                  || ab === "adaptability"
                  || ab === "mold breaker"
                ) {
                  return 22;
                }
                if (ab === "defiant" && carryIsPhys) {
                  return 20;
                }
                return 0;
              };

              const curEffOff = (curStats[offStat] ?? 50) * (curAbName === "sheer force" ? 1.25 : 1.0);
              const targetEffOff = (targetStats[offStat] ?? 50) * (targetAbName === "sheer force" ? 1.25 : 1.0);
              const curScore = curEffOff * 1.3 + (curStats[Stat.SPD] ?? 50) * 0.9 + abValue(curAbName);
              const targetScore = targetEffOff * 1.3 + (targetStats[Stat.SPD] ?? 50) * 0.9 + abValue(targetAbName);
              const delta = targetScore - curScore;

              if (delta >= 8) {
                sidegradeScoreOverride = 55; // Genuine sidegrade upgrade (e.g. Thundurus Special -> Therian, Landorus Phys -> Therian)
              } else if (delta <= -8) {
                sidegradeScoreOverride = -50; // Downgrade (e.g. Enamorus -60 Spd / Landorus Special losing Sheer Force)
              } else {
                sidegradeScoreOverride = 5; // Neutral sidegrade
              }
            }
          }
        } catch {
          // keep default
        }
      }

      if (mismatchDualForm) {
        // Mewtwo & Necrozma have adaptive Photon Geyser (+80/+90 BST) -> still take (+85), prefer matching (+120)!
        // Other dual-branch forms (Charizard X/Y, Calyrex Ice/Shadow, Kyurem Black/White) -> wait for matching branch!
        score += isAdaptiveDualForm ? 85 : -120;
      } else if (sidegradeScoreOverride === null) {
        // S++ Carry Mega Stone / Primal Orb / Max Mushroom / Rusted Sword / Ultra Necrozium Z / Matching Fusion Item!
        score += 120;
      } else {
        score += sidegradeScoreOverride;
      }
    } else if (party.some(p => p && !p.isFainted() && p.isFormChangeItemCompatible?.(fcItem))) {
      score += 65;
    } else {
      score += 20;
    }
  } else if (text.includes("mega_bracelet")) {
    if (canMonMegaEvolve(carry)) {
      score += 105;
    } else if (party.some(p => p && !p.isFainted() && canMonMegaEvolve(p))) {
      score += 65;
    } else {
      score += 15;
    }
  } else if (text.includes("dynamax_band")) {
    if (canMonGigantamax(carry)) {
      score += 105;
    } else if (party.some(p => p && !p.isFainted() && canMonGigantamax(p))) {
      score += 65;
    } else {
      score += 15;
    }
  } else if (
    text.includes("tera_orb")
    || text.includes("mega_stone")
    || text.includes("max_mushroom")
    || text.includes("form_change")
    || text.includes("formchangeitem")
    || text.includes("evolution_item")
  ) {
    score += 65;
  }

  // Soul Dew (Rogue Tier): amplifies Carry's Nature (+10% boosted stat, -10% lowered stat)!
  // Good Nature -> +78 (153 total!), Neutral -> -10 (useless), Bad Nature -> -80 (actively nerfs Carry!).
  if (text.includes("soul_dew") || text.includes("soul dew")) {
    const fit = evaluateNatureForCarry((carry as any)?.nature, carry);
    score += fit > 0 ? 78 : fit < 0 ? -80 : -10;
  }

  // Pure combat S-tier permanent multipliers (always valuable through Wave 200!)
  if (
    text.includes("multi_lens")
    || text.includes("multi lens")
    || text.includes("healing_charm")
    || text.includes("berry_pouch")
    || text.includes("berry pouch")
    || text.includes("leftovers")
    || text.includes("shell_bell")
    || text.includes("shell bell")
    || text.includes("reviver_seed")
    || text.includes("reviver seed")
    || text.includes("focus_band")
    || text.includes("kings_rock")
  ) {
    score += 58;
  }

  // EXP / Progression items: S-tier (+58) before Wave 191, worthless (0) at Wave 191+ (already at Level Cap 200!)
  if (
    (text.includes("exp_charm")
      || text.includes("exp. charm")
      || text.includes("super_exp_charm")
      || text.includes("super exp. charm")
      || text.includes("exp_share")
      || text.includes("exp. share")
      || text.includes("exp_balance")
      || text.includes("exp. all")
      || text.includes("shiny_charm")
      || text.includes("ability_charm")
      || text.includes("catching_charm")
      || text.includes("lock_capsule")
      || text.includes("lucky_egg")
      || text.includes("golden_egg"))
    && wave < 191
  ) {
    score += 58;
  }

  // Economy items: S-tier (+58) before Wave 198, zero at W198-199 (only Eternatus remains!)
  if (
    (text.includes("amulet_coin")
      || text.includes("amulet coin")
      || text.includes("golden_punch")
      || text.includes("golden punch")
      || text.includes("relic_gold")
      || text.includes("big_nugget"))
    && wave < 198
  ) {
    score += 58;
  }

  // Species-specific stat boosters (Light Ball, Thick Club, Deep Sea Tooth, Leek...) -> huge 2x stat spikes!
  if (
    text.includes("species_stat_booster")
    || text.includes("pokemonbasestattotalmodifiertype")
    || text.includes("leek")
  ) {
    score += 65;
  }

  // Baton (passes setup boosts on switch) & Candy Jar (early level boost, useless after W160)
  if (typeIdLower === "baton" || text.includes("baton ")) {
    const carryHasSetup = (carry?.getMoveset?.() ?? []).some(pm => {
      const n = String(pm?.getMove?.()?.name ?? "").toLowerCase();
      return (
        n === "calm mind"
        || n === "take heart"
        || n === "nasty plot"
        || n === "quiver dance"
        || n === "swords dance"
        || n === "dragon dance"
        || n === "bulk up"
        || n === "shell smash"
      );
    });
    score += carryHasSetup ? 45 : 10;
  } else if (text.includes("candy_jar") || text.includes("candy jar")) {
    score += wave >= 160 ? -20 : 20;
  }

  const needsFriendshipEvo = wave < 150 && party.some(p => p && !p.isFainted() && hasPendingFriendshipEvolution(p));

  // Map enables Smart Biome Routing (useless at Wave 191+!), Grip Claw steals Boss items/Berries!
  if (typeIdLower === "map" || text.includes("biome_map")) {
    if (wave < 191) {
      score += 52;
    }
  } else if (text.includes("grip_claw") || text.includes("grip claw")) {
    score += 42;
  } else if ((text.includes("soothe_bell") || text.includes("soothe bell")) && wave < 191) {
    score += needsFriendshipEvo ? 65 : 28;
  }

  // Mystical Rock (extends Weather & Terrain duration by +2 turns/stack for its actual holder):
  // - +46 when Carry sets weather/terrain (Groudon, Koraidon, Kyogre, Miraidon...)
  // - +34 when a Support teammate sets weather/terrain (Abomasnow, Torkoal, Pelipper...) -> attached directly to that Support!
  // - -15 when NOBODY in the party sets weather/terrain (completely useless!)
  if (text.includes("mystical_rock") || text.includes("mystical rock") || text.includes("fieldeffect")) {
    if (hasWeatherOrTerrainSetter(carry)) {
      score += 46;
    } else if (party.some(p => p && !p.isFainted() && hasWeatherOrTerrainSetter(p))) {
      score += 34;
    } else {
      score -= 15;
    }
  }

  // Wide Lens is S-tier when Carry relies on <100% accuracy moves (Blizzard, Dark Void, Hydro Pump, Stone Edge...)
  if (text.includes("wide_lens") || text.includes("wide lens")) {
    const carryHasImperfectAcc = (carry?.getMoveset?.() ?? []).some(pm => {
      const mv = pm?.getMove?.();
      return mv && mv.category !== MoveCategory.STATUS && (mv.power ?? 0) > 0 && mv.accuracy > 0 && mv.accuracy < 100;
    });
    score += carryHasImperfectAcc ? 48 : 28;
  }

  // Level-up candies (critical to stay at Level Cap for Wave 60-200, AND +5 Friendship each for Cosmog/Riolu/Type:Null!)
  if (text.includes("rarer_candy") || text.includes("rarer candy")) {
    score += needsFriendshipEvo ? 68 : 52;
  } else if (text.includes("rare_candy") || text.includes("rare candy")) {
    score += needsFriendshipEvo ? 62 : 42;
  }

  // Stat-Matched Setup & Strong Offensive TM Scoring (penalize useless/filler Ultra TMs so they never beat Vitamins/Candies!)
  if (carry && (text.includes("tm_") || text.includes("tm ") || type.moveId !== undefined)) {
    const isSpecSetupTm =
      text.includes("calm_mind")
      || text.includes("calm mind")
      || text.includes("nasty_plot")
      || text.includes("nasty plot")
      || text.includes("quiver_dance")
      || text.includes("quiver dance");
    const isPhysSetupTm =
      text.includes("swords_dance")
      || text.includes("swords dance")
      || text.includes("dragon_dance")
      || text.includes("dragon dance")
      || text.includes("bulk_up")
      || text.includes("bulk up")
      || text.includes("coil")
      || text.includes("shift_gear")
      || text.includes("shift gear");
    if (isSpecSetupTm || isPhysSetupTm) {
      const atk = carry.stats?.[Stat.ATK] ?? 10;
      const spatk = carry.stats?.[Stat.SPATK] ?? 10;
      const matchesCarry = (isSpecSetupTm && spatk >= atk) || (isPhysSetupTm && atk >= spatk);
      const carryAlreadyHasSetup = (carry.getMoveset?.() ?? []).some(pm => {
        const n = String(pm?.getMove?.()?.name ?? "").toLowerCase();
        return (
          n === "calm mind"
          || n === "take heart"
          || n === "nasty plot"
          || n === "quiver dance"
          || n === "swords dance"
          || n === "dragon dance"
          || n === "shell smash"
          || n === "bulk up"
          || n === "coil"
        );
      });
      if (matchesCarry && !carryAlreadyHasSetup) {
        score += 75;
      } else {
        score -= 20;
      }
    } else if (typeof type.moveId === "number") {
      const mv = allMoves[type.moveId];
      const carryIsPhys = isPhysicalCarryBuild(carry);
      const catMatches =
        (carryIsPhys && mv?.category === MoveCategory.PHYSICAL)
        || (!carryIsPhys && mv?.category === MoveCategory.SPECIAL);
      const power = mv?.power ?? 0;
      const mn = String(mv?.name ?? "").toLowerCase();
      const isTrap =
        mn === "hyper beam"
        || mn === "giga impact"
        || mn === "solar beam"
        || mn === "focus punch"
        || mn === "explosion"
        || mn === "self-destruct"
        || mn === "last resort";
      if (catMatches && power >= 80 && !isTrap) {
        score += 20;
      } else {
        score -= 25;
      }
    }
  }

  // PP Up & PP Max: huge permanent value for low-PP Carry nukes (Dragon Energy 5->8 PP, Fusion Flare 5->8 PP, Core Enforcer 10->16 PP!)
  const isPpMax = text.includes("pp_max") || text.includes("pp max");
  const isPpUp = !isPpMax && (text.includes("pp_up") || text.includes("pp up"));
  if (isPpMax || isPpUp) {
    const carryNeedsPpUpgrade = (carry?.getMoveset?.() ?? []).some(pm => {
      const mv = pm?.getMove?.();
      const basePp = mv?.pp ?? 15;
      const ppUpCount = (pm as any)?.ppUp ?? 0;
      return mv && mv.category !== MoveCategory.STATUS && (mv.power ?? 0) > 0 && basePp <= 10 && ppUpCount < 3;
    });
    if (isPpMax) {
      score += carryNeedsPpUpgrade ? 60 : 34;
    } else {
      score += carryNeedsPpUpgrade ? 44 : 22;
    }
  }

  // Stat-matched Vitamins (BaseStatBoosterModifierType) & Type-matched Type Boosters (AttackTypeBoosterModifierType):
  const isVitamin =
    text.includes("base_stat_booster")
    || text.includes("basestatboostermodifiertype")
    || text.includes("protein")
    || text.includes("calcium")
    || text.includes("carbos")
    || text.includes("iron")
    || text.includes("zinc")
    || text.includes("hp_up")
    || text.includes("hp up");
  const isTypeBooster = text.includes("attack_type_booster") || text.includes("attacktypeboostermodifiertype");

  if (isVitamin) {
    const vStat: Stat | undefined = typeof type.stat === "number" ? (type.stat as Stat) : undefined;
    const carryIsPhys = isPhysicalCarryBuild(carry);
    const carryAb1 = String(carry?.getAbility?.()?.name ?? "").toLowerCase();
    const carryAb2 = (carry as any)?.hasPassive?.()
      ? String((carry as any)?.getPassiveAbility?.()?.name ?? "").toLowerCase()
      : "";
    const carryHasBeastBoost = carryAb1 === "beast boost" || carryAb2 === "beast boost";
    const mainOffStat = carryIsPhys ? Stat.ATK : Stat.SPATK;
    const mainOffVal = carry?.stats?.[mainOffStat] ?? 10;

    if ((vStat === Stat.ATK && !carryIsPhys) || (vStat === Stat.SPATK && carryIsPhys)) {
      score += 14; // Wrong offensive Vitamin for Carry (routed to matching teammate)
    } else if (carryHasBeastBoost && vStat === mainOffStat) {
      // Push Pheromosa/Nihilego/Naganadel's offensive stat to #1 so Beast Boost always snowballs +1 Atk/SpAtk!
      score += 62;
    } else if (
      carryHasBeastBoost
      && vStat !== undefined
      && vStat !== Stat.HP
      && vStat !== mainOffStat
      && (carry?.stats?.[vStat] ?? 0) >= mainOffVal * 0.88
    ) {
      // Avoid pushing Speed/SpDef/Def above Atk/SpAtk on a Beast Boost Carry!
      score += 5;
    } else {
      score += 44; // Matches Carry's offensive stat or HP/Def/SpDef/Spd!
    }
  } else if (isTypeBooster) {
    const mType: PokemonType | undefined =
      typeof type.moveType === "number" ? (type.moveType as PokemonType) : undefined;
    if (mType === undefined) {
      score += 38;
    } else if (monHasDamagingMoveOfType(carry, mType)) {
      score += 48; // +20% permanent Carry damage multiplier!
    } else if (party.some(p => p && !p.isFainted() && monHasDamagingMoveOfType(p, mType))) {
      score += 22; // Matches a teammate's attack (routed directly to that teammate!)
    } else {
      score -= 10; // Nobody in party uses this attack type!
    }
  } else if (text.includes("scope_lens") || text.includes("wide_lens") || text.includes("quick_claw")) {
    score += 38;
  }

  // Situational healing / revive (strongly prioritize survival when Carry or team is low HP, especially before Rival/Boss!)
  if (text.includes("sacred_ash") || text.includes("revive")) {
    score += faintedCount >= 2 ? 130 : faintedCount === 1 ? 95 : -500;
  } else if (
    text.includes("full_restore")
    || text.includes("full restore")
    || text.includes("potion")
    || text.includes("heal")
  ) {
    const isStatusCure =
      text.includes("full_restore")
      || text.includes("full restore")
      || text.includes("full_heal")
      || text.includes("full heal");
    const anyStatus = party.some(p => p && !p.isFainted() && p.status && p.status.effect !== StatusEffect.NONE);
    if (minHpRatio >= 0.999 && (!isStatusCure || !anyStatus)) {
      // Never pick an unusable HP-only Potion reward when everyone is already 100% HP (prevents 32x CANCEL loop!)
      score -= 500;
    } else {
      const criticalHeal = leadHpRatio < 0.5 || minHpRatio < 0.35 || (upcomingMajorFight && leadHpRatio < 0.8);
      const moderateHeal = avgHpRatio < 0.65 || leadHpRatio < 0.7 || (upcomingMajorFight && avgHpRatio < 0.85);
      if (criticalHeal) {
        score += 75;
      } else if (moderateHeal) {
        score += 48;
      } else {
        score -= 10;
      }
    }
  } else if (text.includes("elixir") || text.includes("ether")) {
    const isElixir = text.includes("elixir");
    if (multiMoveLowPp) {
      // Carry has >= 2 moves at 0/low PP: Elixir/Ether in Free Rewards MUST beat regular Ultra/Rogue/Master items!
      score += isElixir ? 350 : 260;
    } else if (lowPpNeeded) {
      score += isElixir ? 140 : 115;
    } else if (preBossTopUp) {
      // Gentle pre-Boss top-up when Carry is <65% PP (beats filler items, never beats X-Items/Mega/S-tier or triggers rerolls!)
      score += isElixir ? 45 : 35;
    } else {
      score += 3;
    }
  }

  // X-Items: stat-matched to our Carry's Atk vs SpAtk, over the full 4-wave pre-Boss window (X-Items last 5 waves!)
  // Strong (+72) before Evil Admin/Boss 1 (W114-115), (+82) before Evil Boss 2 (W165), and (+92) on E4 -> Rayquaza 195 -> Eternatus 200!
  if (isCombatXItem(text, type)) {
    if (!isXItemMatchingCarry(text, carry, type)) {
      score -= 15;
    } else if (ENDGAME_X_WAVES.has(wave)) {
      score += 92;
    } else if (EVIL_BOSS2_X_WAVES.has(wave)) {
      score += 82;
    } else if (MID_BOSS_X_WAVES.has(wave)) {
      score += 72;
    }
  }

  // PP Up / PP Max: huge value for Carries with low-PP nukes (<= 8 maxPP like 5-PP Photon Geyser / Fire Blast / Eruption vs Pressure Eternatus!)
  const carryHasLowMaxPpNuke = (carry?.getMoveset?.() ?? []).some(pm => {
    const mv = pm?.getMove?.();
    if (!mv || mv.category === MoveCategory.STATUS || (mv.power ?? 0) <= 0) {
      return false;
    }
    const maxPp = pm.getMovePp?.() ?? mv.pp ?? 15;
    return maxPp <= 8;
  });
  if (text.includes("pp_max") || text.includes("pp max")) {
    score += carryHasLowMaxPpNuke ? 95 : 42;
  } else if (text.includes("pp_up") || text.includes("pp up")) {
    score += carryHasLowMaxPpNuke ? 65 : 26;
  }

  // Duration- & active-aware Lure scoring:
  // - Lure (10w), Super Lure (15w), Max Lure (30w) are great early/mid (<W165) when NO Lure is active for extra EXP & catches,
  // - Penalize stacking when an active Lure still has >=5 waves left, or when duration spills into E4/Boss waves (W181+)!
  if (text.includes("lure")) {
    const lureDuration =
      text.includes("max_lure") || text.includes("max lure")
        ? 30
        : text.includes("super_lure") || text.includes("super lure")
          ? 15
          : 10;
    const usefulWildWaves = Math.max(0, 180 - wave);
    const effectiveCoverage = Math.min(lureDuration, usefulWildWaves) / lureDuration;
    if (wave >= 175) {
      score -= 45;
    } else if (activeLureWaves >= 5) {
      score -= 28;
    } else if (needsFriendshipEvo && wave < 150) {
      // Fragile Friendship mons (e.g. Cosmog 200 BST) risk fainting (-10 Friendship!) in early Double Battles -> gentler +12 vs +28
      const friendMon = party.find(p => p && !p.isFainted() && hasPendingFriendshipEvolution(p));
      const fragileFriend = ((friendMon?.species as any)?.baseTotal ?? 300) <= 250;
      score += fragileFriend ? 12 : 28;
    } else if (wave >= 165) {
      score -= 35;
    } else if (effectiveCoverage >= 0.7) {
      score -= 6;
    } else {
      score -= 20;
    }
  } else if (text.includes("dire_hit") || text.includes("guard_spec") || text.includes("x_accuracy")) {
    score -= 12;
  } else if (text.includes("berry")) {
    const isLeppa = text.includes("leppa") || type.berryType === BerryType.LEPPA;
    score += isLeppa && carryHasLowMaxPpNuke ? 38 : 5;
  }

  return score;
}

/**
 * Smart Shop Engine for `SelectModifierPhase`:
 * 1) Buy Revive / Sacred Ash in Shop if any teammate is fainted and affordable (capped per wave).
 * 2) Buy Potion / Full Restore in Shop if any alive teammate is injured (<60% HP) or lead <70% HP.
 * 3) Otherwise pick the highest-value Free Reward (respecting rarity, permanent items, Rare Candy, heals).
 */
export interface GtsTrashItemCandidate {
  partyIndex: number;
  itemName: string;
  score: number;
}

/**
 * Find the best strictly-unneeded transferable held item to trade in Global Trade System Option 2 (+1 Tier upgrade!).
 * Returns `null` if every held item is valuable (never risks trading away Carry's Leftovers/Multi Lens/good Soul Dew/etc.).
 */
export function findBestGtsTrashItem(scene: BattleScene): GtsTrashItemCandidate | null {
  const party = scene.getPlayerParty?.() ?? [];
  if (party.length === 0) {
    return null;
  }
  const wave = scene.currentBattle?.waveIndex ?? 1;
  const carryIdx = findPrimaryCarryIndex(party);
  const carry = party[carryIdx] ?? party[0];
  const anyOrbSynergy = party.some(p => p && !p.isFainted() && hasStatusOrbSynergy(p));
  const anyWeatherTerrain = party.some(p => p && !p.isFainted() && hasWeatherOrTerrainSetter(p));

  let best: GtsTrashItemCandidate | null = null;
  for (let i = 0; i < party.length; i++) {
    const mon = party[i];
    if (!mon) {
      continue;
    }
    const isCarry = i === carryIdx;
    const heldItems = (mon.getHeldItems?.() ?? []).filter((m: any) => m?.isTransferable);
    for (const mod of heldItems) {
      const idLower = `${String((mod.type as any)?.id ?? "")} ${String(mod.type?.name ?? "")}`.toLowerCase();
      let trashScore = -1;

      // Rogue -> Master Tier upgrades!
      if (idLower.includes("golden_egg") || idLower.includes("golden egg")) {
        if (wave >= 165) {
          trashScore = 120; // Late-game EXP irrelevant -> free Master Tier item!
        }
      } else if (idLower.includes("soul_dew") || idLower.includes("soul dew")) {
        if (
          evaluateNatureForCarry((mon as any).nature, mon) <= 0
          && (!isCarry || evaluateNatureForCarry((carry as any).nature, carry) <= 0)
        ) {
          trashScore = 110; // Bad/neutral Nature Soul Dew -> free Master Tier item!
        }
      } else if (idLower.includes("lucky_egg") || idLower.includes("lucky egg")) {
        if (wave >= 175) {
          trashScore = 95; // Ultra -> Rogue Tier!
        }
      } else if (
        (idLower.includes("toxic_orb")
          || idLower.includes("toxic orb")
          || idLower.includes("flame_orb")
          || idLower.includes("flame orb"))
        && !anyOrbSynergy
      ) {
        trashScore = 90; // Useless status orb -> Rogue Tier!
      } else if ((idLower.includes("mystical_rock") || idLower.includes("mystical rock")) && !anyWeatherTerrain) {
        trashScore = 80;
      } else if ((idLower.includes("soothe_bell") || idLower.includes("soothe bell")) && wave >= 140) {
        trashScore = 70;
      } else if (mod instanceof AttackTypeBoosterModifier) {
        const mt = (mod as any).moveType as PokemonType | undefined;
        if (
          mt !== undefined
          && !monHasDamagingMoveOfType(carry, mt)
          && (!monHasDamagingMoveOfType(mon, mt) || !isCarry)
        ) {
          trashScore = 65; // Off-type booster -> +1 Tier upgrade!
        }
      } else if (mod instanceof BerryModifier && !isCarry) {
        // Bench berries (non-Sitrus/Lum/Leppa, or any bench berry after W140) -> Great -> Ultra upgrade!
        const isCoreBerry =
          mod.berryType === BerryType.SITRUS || mod.berryType === BerryType.LUM || mod.berryType === BerryType.LEPPA;
        if (!isCoreBerry || wave >= 140) {
          trashScore = 40;
        }
      }

      if (trashScore > 0 && (!best || trashScore > best.score)) {
        best = {
          partyIndex: i,
          itemName: String(mod.type?.name ?? ""),
          score: trashScore,
        };
      }
    }
  }
  return best;
}

export function pickBestMysteryEncounterOptionIndex(scene: BattleScene, options: any[], meetsReqs?: boolean[]): number {
  if (!Array.isArray(options) || options.length === 0) {
    return 0;
  }
  const isEnabled = (idx: number): boolean => {
    if (idx < 0 || idx >= options.length) {
      return false;
    }
    const opt = options[idx];
    const reqOk = meetsReqs ? Boolean(meetsReqs[idx]) : true;
    const isDisabledMode =
      opt?.optionMode === MysteryEncounterOptionMode.DISABLED_OR_DEFAULT
      || opt?.optionMode === MysteryEncounterOptionMode.DISABLED_OR_SPECIAL;
    return reqOk || !isDisabledMode;
  };
  const pickFirstEnabled = (preferred: number[]): number => {
    for (const idx of preferred) {
      if (isEnabled(idx)) {
        return idx;
      }
    }
    for (let i = 0; i < options.length; i++) {
      if (isEnabled(i)) {
        return i;
      }
    }
    return 0;
  };

  const encounterType = scene.currentBattle?.mysteryEncounter?.encounterType as MysteryEncounterType | undefined;
  const party = scene.getPlayerParty?.() ?? [];
  const aliveMons = party.filter(p => p && !p.isFainted());
  const carryIdx = findPrimaryCarryIndex(party);
  const carry = party[carryIdx] ?? aliveMons[0];
  const carryHpRatio = carry && !carry.isFainted() ? Math.max(0, carry.hp) / Math.max(1, carry.getMaxHp?.() ?? 1) : 0;
  const avgHpRatio =
    aliveMons.length > 0
      ? aliveMons.reduce(
          (acc, p) => acc + Math.max(0, p.hp) / Math.max(1, p.getMaxHp?.() ?? p.stats?.[Stat.HP] ?? 1),
          0,
        ) / aliveMons.length
      : 0;
  const teamHealthy = aliveMons.length >= Math.min(3, party.length) && carryHpRatio >= 0.7 && avgHpRatio >= 0.65;
  const wave = scene.currentBattle?.waveIndex ?? 1;
  const money = scene.money ?? 0;

  switch (encounterType) {
    // NEVER Option 0 (loses strongest Carry!): Extort if eligible, else Leave!
    case MysteryEncounterType.AN_OFFER_YOU_CANT_REFUSE:
      return pickFirstEnabled([1, 2]);
    // NEVER Option 0 (transforms entire team into random mons!): Battle (1) if healthy, else Leave (2)!
    case MysteryEncounterType.WEIRD_DREAM:
      return pickFirstEnabled(teamHealthy ? [1, 2] : [2, 1]);
    // NEVER Option 0 (sacrifices random party member!): ALWAYS Refuse (1)!
    case MysteryEncounterType.DARK_DEAL:
      return pickFirstEnabled([1]);
    // Trade a strictly-unneeded held item (Option 2 -> +1 Tier upgrade!) if we have one, else Leave (3)!
    case MysteryEncounterType.GLOBAL_TRADE_SYSTEM:
      return pickFirstEnabled(findBestGtsTrashItem(scene) ? [2, 3] : [3]);
    // NEVER Option 1 (2.5x Black Sludge shop cost!): Battle Garbodor (0) for Leftovers/Shell Bell!
    case MysteryEncounterType.TRASH_TO_TREASURE:
      return pickFirstEnabled([0, 1]);
    // Free Full Heal + Egg (1) beats Brutal Battle (0) with zero wipe risk!
    case MysteryEncounterType.A_TRAINERS_TEST:
      return pickFirstEnabled([1, 0]);
    // Free Full Heal + Rarer Candy (1) beats 5-Trainer Brutal Gauntlet (0)!
    case MysteryEncounterType.THE_WINSTRATE_CHALLENGE:
      return pickFirstEnabled([1, 0]);
    // NEVER Cheap Deal (0) with side effects: Pricey 2x Vitamins (1) if eligible, else Leave (2)!
    case MysteryEncounterType.SHADY_VITAMIN_DEALER:
      return pickFirstEnabled([1, 2]);
    // Late game (>=W140): X-Item Counter (2); early/mid: Vitamin Counter (1)!
    case MysteryEncounterType.DEPARTMENT_STORE_SALE:
      return pickFirstEnabled(wave >= 140 ? [2, 1, 0, 3] : [1, 2, 0, 3]);
    // Match Carry's Physical (0) vs Special (1) build!
    case MysteryEncounterType.FIELD_TRIP:
      return pickFirstEnabled(isPhysicalCarryBuild(carry) ? [0, 1, 2] : [1, 0, 2]);
    // Avoid ruining Carry's Ability (0) or Typing (2) -> Remain Unprovoked (1)!
    case MysteryEncounterType.CLOWNING_AROUND:
      return pickFirstEnabled([1, 0, 2]);
    // Free Held Item via Fire-resistant teammate (2) if eligible, else Battle (0) if healthy!
    case MysteryEncounterType.FIERY_FALLOUT:
      return pickFirstEnabled(teamHealthy ? [2, 0, 1] : [2, 1, 0]);
    // Full Party Recover (1) if injured, else Steal Item (2) or Battle (0)!
    case MysteryEncounterType.SLUMBERING_SNORLAX:
      return pickFirstEnabled(teamHealthy ? [2, 0, 1] : [1, 2, 0]);
    // Open Chest (0) only when healthy enough to survive trap battle, else Leave (1)!
    case MysteryEncounterType.MYSTERIOUS_CHEST:
      return pickFirstEnabled(teamHealthy ? [0, 1] : [1, 0]);
    // Predictable Battle + Special Rewards (1) beats chaotic RNG Approach (0)!
    case MysteryEncounterType.THE_STRONG_STUFF:
      return pickFirstEnabled(teamHealthy ? [1, 0] : [0, 1]);
    // Light Training (0) for +2 permanent IVs when healthy, else Leave (3)!
    case MysteryEncounterType.TRAINING_SESSION:
      return pickFirstEnabled(teamHealthy ? [0, 3] : [3, 0]);
    // Save cash in late game (>=W150) or when low on cash
    case MysteryEncounterType.FUN_AND_GAMES:
    case MysteryEncounterType.SAFARI_ZONE:
    case MysteryEncounterType.THE_POKEMON_SALESMAN:
      return pickFirstEnabled(wave >= 150 || money < 15000 ? [1, 0] : [0, 1]);
    // Pick the offered mon matching our Primary Carry (or highest-BST/level offered option)
    case MysteryEncounterType.THE_EXPERT_POKEMON_BREEDER: {
      const carryName = String(carry?.name ?? "").toLowerCase();
      if (carryName) {
        for (let i = 0; i < options.length; i++) {
          const lbl = String(options[i]?.dialogue?.buttonLabel ?? "").toLowerCase();
          if (isEnabled(i) && lbl.includes(carryName)) {
            return i;
          }
        }
      }
      return pickFirstEnabled([0, 1, 2]);
    }
    default:
      return pickFirstEnabled([0, 1, 2, 3]);
  }
}

export function pickSmartShopAction(
  scene: BattleScene,
  rewardOptions: ModifierTypeOption[],
  shopPurchasesThisWave: number,
  maxShopPurchasesPerWave = 2,
): SmartShopDecision {
  // Run free Start-of-Shop Auto-Transfer (Pickup/bench -> Carry) & Trap Orb Discard BEFORE scoring!
  runAutoItemManagement(scene);

  const party = scene.getPlayerParty?.() ?? [];
  const money = scene.money ?? 0;
  const battle = scene.currentBattle;
  const rawShopOpts = battle
    ? getPlayerShopModifierTypeOptionsForWave(battle.waveIndex, scene.getWaveMoneyAmount?.(1) ?? 0)
    : [];
  // Apply HealShopCostModifier (e.g. 2.5x Black Sludge from Trash to Treasure) so affordability matches SelectModifierPhase!
  const shopOpts = rawShopOpts.map(opt => {
    if (!opt || typeof opt.cost !== "number") {
      return opt;
    }
    const costHolder = new NumberHolder(opt.cost);
    scene.applyModifier?.(HealShopCostModifier, true, costHolder);
    return { ...opt, cost: costHolder.value } as ModifierTypeOption;
  });
  const activeLures = (scene.getModifiers?.(DoubleBattleChanceBoosterModifier)
    ?? []) as DoubleBattleChanceBoosterModifier[];
  const activeLureWaves = activeLures.reduce((mx, m) => Math.max(mx, m.getBattleCount?.() ?? 0), 0);

  const faintedCount = party.filter(p => p && p.isFainted()).length;
  const aliveMons = party.filter(p => p && !p.isFainted());
  const avgHpRatio =
    aliveMons.length > 0
      ? aliveMons.reduce(
          (acc, p) => acc + Math.max(0, p.hp) / Math.max(1, p.getMaxHp?.() ?? p.stats?.[Stat.HP] ?? 1),
          0,
        ) / aliveMons.length
      : 0;
  const carryIdx = findPrimaryCarryIndex(party);
  const slot0 = party[carryIdx] ?? party[0];
  const slot0Fainted = Boolean(slot0?.isFainted());
  const lead = slot0 && !slot0.isFainted() ? slot0 : aliveMons[0];
  const leadHpRatio = lead ? Math.max(0, lead.hp) / Math.max(1, lead.getMaxHp?.() ?? 1) : 0;
  const minHpRatio =
    aliveMons.length > 0
      ? aliveMons.reduce(
          (mn, p) => Math.min(mn, Math.max(0, p.hp) / Math.max(1, p.getMaxHp?.() ?? p.stats?.[Stat.HP] ?? 1)),
          1,
        )
      : 0;
  const wave = battle?.waveIndex ?? 1;
  // Full-team prep before major Boss/Evil/Rival/Champion/Eternatus; on mid-E4 waves (181..188), preserve cash for Champion W190
  // by keeping Carry at >=92% HP & full PP while only healing injured bench mons (<55% HP) and using cheaper Revives!
  const isMidE4Wave = wave >= 181 && wave <= 188;
  const fullTeamMajorFight = wave % 10 === 9 || new Set([7, 24, 54, 65, 94, 113, 114, 144, 163, 164, 194]).has(wave);
  const upcomingMajorFight = fullTeamMajorFight || isMidE4Wave;
  // Before major Boss/Evil/Rival/E4 waves, allow buying up to 8 revives/heals (20 on final W199 before Eternatus so all 6 mons enter full HP!)
  const effectiveMaxPurchases =
    wave === 199
      ? 20
      : fullTeamMajorFight
        ? 8
        : isMidE4Wave
          ? 5
          : Math.max(maxShopPurchasesPerWave, slot0Fainted ? 3 : 2);
  const healThreshold = wave === 199 ? 0.98 : fullTeamMajorFight ? 0.85 : 0.55;
  const leadThreshold = wave === 199 ? 0.98 : upcomingMajorFight ? 0.92 : 0.55;

  // Economy discipline: on regular waves, only spend money to revive Carry or when >=2 mons fainted,
  // and only heal Carry (<55% HP) instead of burning 6,000₽ Full Restores on healthy bench mons!
  const needRevive = upcomingMajorFight ? faintedCount > 0 : slot0Fainted || faintedCount >= 2;
  const needHeal = upcomingMajorFight
    ? aliveMons.some(p => p.hp / Math.max(1, p.getMaxHp?.() ?? 1) < healThreshold) || leadHpRatio < leadThreshold
    : leadHpRatio < leadThreshold || (aliveMons.length <= 2 && minHpRatio < 0.5);
  const ppNeed = getCarryPpNeed(aliveMons, wave);
  const lowPpNeeded = ppNeed.needed;

  const pickCostMatchedPpShopIdx = (requireComfortableCash = false): number => {
    let bestPpIdx = -1;
    let bestPpScore = -1;
    const multiMovesNeed = ppNeed.multiMoveLow || ppNeed.movesMissingPp >= 2;
    const needMax = ppNeed.maxMissingSingleMove > 12;
    for (let i = 0; i < shopOpts.length; i++) {
      const opt = shopOpts[i];
      const cost = opt?.cost ?? Number.POSITIVE_INFINITY;
      const text = `${String(opt?.type?.name ?? "")} ${String((opt?.type as any)?.id ?? "")}`.toLowerCase();
      if (!opt?.type || money < cost || (requireComfortableCash && money < cost * 2.5)) {
        continue;
      }
      const isMaxElixir = text.includes("max_elixir") || text.includes("max elixir");
      const isElixir = !isMaxElixir && text.includes("elixir");
      const isMaxEther = text.includes("max_ether") || text.includes("max ether");
      const isEther = !isMaxEther && text.includes("ether");
      if (!isMaxElixir && !isElixir && !isMaxEther && !isEther) {
        continue;
      }
      let ppScore = 0;
      if (multiMovesNeed) {
        // Elixir (1.0x cost, +10 PP all 4 moves) saves 60% cash vs Max Elixir (2.5x) on 10-15 PP Carries!
        const preferMaxElixir = needMax && money >= cost * 2.5;
        ppScore = isElixir
          ? preferMaxElixir
            ? 195
            : 230
          : isMaxElixir
            ? preferMaxElixir
              ? 225
              : 175
            : isMaxEther
              ? 120
              : 105;
      } else {
        // Single move missing <=10 PP: Ether (0.4x cost) restores 100% PP for 2.5x less money than Max Ether (1.0x)!
        const needMaxSingle = ppNeed.maxMissingSingleMove > 10;
        ppScore = isEther
          ? needMaxSingle
            ? 150
            : 210
          : isMaxEther
            ? needMaxSingle
              ? 195
              : 160
            : isElixir
              ? 140
              : 110;
      }
      if (ppScore > bestPpScore) {
        bestPpScore = ppScore;
        bestPpIdx = i;
      }
    }
    return bestPpIdx;
  };

  // 1 & 2. Buy Cost-Efficient Revive, Heal, Status Cure, PP Restore, or Pre-Boss X-Items from Shop
  // Scan ALL shopOpts (0..shopOpts.length-1) so Revive, Max Revive, and Sacred Ash at slots 6+ are NEVER missed!
  if (shopPurchasesThisWave < effectiveMaxPurchases) {
    // Emergency 0-PP Carry Refill BEFORE regular potions: a 100% HP Carry stuck on Struggle is dead weight!
    if (lowPpNeeded && ppNeed.hasEmptyEmergency) {
      const bestPpIdx = pickCostMatchedPpShopIdx(false);
      if (bestPpIdx >= 0) {
        const opt = shopOpts[bestPpIdx];
        return {
          action: ACTION_RANGES.SHOP_START + Math.min(5, bestPpIdx),
          shopIndex: bestPpIdx,
          itemId: extractModifierItemId(opt.type),
          label: `Smart Shop: Mua ${opt.type.name} [0-PP Emergency] (${opt.cost}₽)`,
        };
      }
    }

    if (needRevive) {
      // Cost-efficient revive choice:
      // - Sacred Ash (10.0x) ONLY when >= 4 mons are fainted (4 x 2.75 = 11.0x > 10.0x; for 3 mons, 3x Max Revive = 8.25x is cheaper!)
      // - Max Revive (2.75x, 100% HP) is cheaper than Revive (2.0x) + Max Potion (1.5x) = 3.5x before Bosses / for Carry!
      // - Regular Revive (2.0x) otherwise!
      let bestRevIdx = -1;
      let bestRevScore = -1;
      for (let i = 0; i < shopOpts.length; i++) {
        const opt = shopOpts[i];
        const cost = opt?.cost ?? Number.POSITIVE_INFINITY;
        const text = `${String(opt?.type?.name ?? "")} ${String((opt?.type as any)?.id ?? "")}`.toLowerCase();
        if (!opt?.type || money < cost) {
          continue;
        }
        const isSacred = text.includes("sacred_ash") || text.includes("sacred ash");
        const isMaxRev = !isSacred && text.includes("max") && text.includes("revive");
        const isRegRev = !isSacred && !isMaxRev && text.includes("revive");
        if (!isSacred && !isMaxRev && !isRegRev) {
          continue;
        }

        let revScore = 0;
        if (isSacred) {
          revScore = faintedCount >= 4 ? 300 : 10; // Strictly cheaper than Max Revive only at >= 4 fainted!
        } else if (isMaxRev) {
          revScore = (fullTeamMajorFight || slot0Fainted) && money >= cost * 1.5 ? 210 : 110;
        } else {
          revScore = 150;
        }
        if (revScore > bestRevScore) {
          bestRevScore = revScore;
          bestRevIdx = i;
        }
      }
      if (bestRevIdx >= 0) {
        const opt = shopOpts[bestRevIdx];
        return {
          action: ACTION_RANGES.SHOP_START + Math.min(5, bestRevIdx),
          shopIndex: bestRevIdx,
          itemId: extractModifierItemId(opt.type),
          label: `Smart Shop: Mua ${opt.type.name} (${opt.cost}₽)`,
        };
      }
    }

    // Cure crippling status (Paralysis/Burn/Freeze/Poison/Sleep) on healthy Carry with cheap Full Heal (1.0x vs Full Restore 2.25x!)
    const leadStatus = lead?.status?.effect;
    const leadHasCripplingStatus = Boolean(
      leadStatus && leadStatus !== StatusEffect.NONE && leadStatus !== StatusEffect.FAINT,
    );
    if (leadHasCripplingStatus && leadHpRatio >= 0.7) {
      for (let i = 0; i < shopOpts.length; i++) {
        const opt = shopOpts[i];
        const cost = opt?.cost ?? Number.POSITIVE_INFINITY;
        const text = `${String(opt?.type?.name ?? "")} ${String((opt?.type as any)?.id ?? "")}`.toLowerCase();
        if (opt?.type && money >= cost && (text.includes("full_heal") || text.includes("full heal"))) {
          return {
            action: ACTION_RANGES.SHOP_START + Math.min(5, i),
            shopIndex: i,
            itemId: extractModifierItemId(opt.type),
            label: `Smart Shop: Mua ${opt.type.name} [Status] (${opt.cost}₽)`,
          };
        }
      }
    }

    if (needHeal && aliveMons.length > 0) {
      // Match potion size to actual missing HP of the target mon (never buy a 6,000₽ Full Restore for 20% missing HP!)
      const targetMon =
        lead && leadHpRatio < leadThreshold
          ? lead
          : aliveMons.reduce((worst, p) => {
              const rW = Math.max(0, worst.hp) / Math.max(1, worst.getMaxHp?.() ?? 1);
              const rP = Math.max(0, p.hp) / Math.max(1, p.getMaxHp?.() ?? 1);
              return rP < rW ? p : worst;
            }, aliveMons[0]);
      const tMaxHp = Math.max(1, targetMon.getMaxHp?.() ?? targetMon.stats?.[Stat.HP] ?? 1);
      const missingHp = Math.max(0, tMaxHp - Math.max(0, targetMon.hp));
      const missingPct = missingHp / tMaxHp;
      const hasStatus = Boolean(targetMon.status?.effect);

      let cheapestSufficientIdx = -1;
      let cheapestSufficientCost = Number.POSITIVE_INFINITY;
      let strongestFallbackIdx = -1;
      let strongestFallbackHeal = -1;

      for (let i = 0; i < shopOpts.length; i++) {
        const opt = shopOpts[i];
        const cost = opt?.cost ?? Number.POSITIVE_INFINITY;
        const text = `${String(opt?.type?.name ?? "")} ${String((opt?.type as any)?.id ?? "")}`.toLowerCase();
        const isHeal =
          !text.includes("revive")
          && (text.includes("potion") || text.includes("full_restore") || text.includes("full restore"));
        if (!opt?.type || !isHeal || money < cost) {
          continue;
        }

        const isFullRestore = text.includes("full_restore") || text.includes("full restore");
        const isMaxPotion = text.includes("max_potion") || text.includes("max potion");
        const isHyper = text.includes("hyper_potion") || text.includes("hyper potion");
        const isSuper = text.includes("super_potion") || text.includes("super potion");

        // Skip Full Restore if target has no status and Max Potion is cheaper/available, or if missingPct < 0.55
        if (isFullRestore && !hasStatus && missingPct < 0.55) {
          continue;
        }

        const estHeal =
          isFullRestore || isMaxPotion
            ? tMaxHp
            : isHyper
              ? Math.max(200, tMaxHp * 0.5)
              : isSuper
                ? Math.max(50, tMaxHp * 0.25)
                : Math.max(20, tMaxHp * 0.1);

        const coversNeed = estHeal >= missingHp * 0.75 && (!hasStatus || isFullRestore || missingPct < 0.35);
        if (coversNeed && cost < cheapestSufficientCost) {
          cheapestSufficientCost = cost;
          cheapestSufficientIdx = i;
        }
        if (estHeal > strongestFallbackHeal) {
          strongestFallbackHeal = estHeal;
          strongestFallbackIdx = i;
        }
      }

      const bestShopIdx = cheapestSufficientIdx >= 0 ? cheapestSufficientIdx : strongestFallbackIdx;
      if (bestShopIdx >= 0) {
        const opt = shopOpts[bestShopIdx];
        return {
          action: ACTION_RANGES.SHOP_START + Math.min(5, bestShopIdx),
          shopIndex: bestShopIdx,
          itemId: extractModifierItemId(opt.type),
          label: `Smart Shop: Mua ${opt.type.name} (${opt.cost}₽)`,
        };
      }
    }

    if (lowPpNeeded || (upcomingMajorFight && ppNeed.preBossTopUp)) {
      const bestPpIdx = pickCostMatchedPpShopIdx(!lowPpNeeded);
      if (bestPpIdx >= 0) {
        const opt = shopOpts[bestPpIdx];
        return {
          action: ACTION_RANGES.SHOP_START + Math.min(5, bestPpIdx),
          shopIndex: bestPpIdx,
          itemId: extractModifierItemId(opt.type),
          label: `Smart Shop: Mua ${opt.type.name} [PP] (${opt.cost}₽)`,
        };
      }
    }

    // Stat-flip Mega recovery (e.g. Mega Zygarde 216 SpAtk with 0 Special moves, or Huge Power Mega Starmie with 0 Physical moves):
    // Buy Memory Mushroom from Shop to immediately relearn matching STAB moves (Core Enforcer / Earth Power / Liquidation)!
    if (!isRememberDeclinedThisWave(wave) && carryNeedsMemoryMushroomStatFlip(slot0)) {
      for (let i = 0; i < shopOpts.length; i++) {
        const opt = shopOpts[i];
        const text = `${String(opt?.type?.name ?? "")} ${String((opt?.type as any)?.id ?? "")}`.toLowerCase();
        if (
          opt?.type
          && money >= (opt.cost ?? Number.POSITIVE_INFINITY) * 1.25
          && (text.includes("memory_mushroom") || text.includes("memory mushroom"))
        ) {
          markRememberDeclinedThisWave(wave);
          return {
            action: ACTION_RANGES.SHOP_START + Math.min(5, i),
            shopIndex: i,
            itemId: extractModifierItemId(opt.type),
            label: `Smart Shop: Mua ${opt.type.name} [Stat-Flip Fix] (${opt.cost}₽)`,
          };
        }
      }
    }

    if (PRE_BOSS_X_WAVES.has(wave)) {
      for (let i = 0; i < shopOpts.length; i++) {
        const opt = shopOpts[i];
        const text = `${String(opt?.type?.name ?? "")} ${String((opt?.type as any)?.id ?? "")}`.toLowerCase();
        if (
          opt?.type
          && money >= (opt.cost ?? Number.POSITIVE_INFINITY) * 1.2
          && isCombatXItem(text, opt.type)
          && isXItemMatchingCarry(text, slot0 ?? lead, opt.type)
        ) {
          return {
            action: ACTION_RANGES.SHOP_START + Math.min(5, i),
            shopIndex: i,
            itemId: extractModifierItemId(opt.type),
            label: `Smart Shop: Mua ${opt.type.name} [Boss Prep] (${opt.cost}₽)`,
          };
        }
      }
    }
  }

  // 3. Pick the highest-scoring Free Reward
  const counts = scene.pokeballCounts ?? {};
  const totalBalls =
    (counts[PokeballType.POKEBALL] ?? 0)
    + (counts[PokeballType.GREAT_BALL] ?? 0)
    + (counts[PokeballType.ULTRA_BALL] ?? 0)
    + (counts[PokeballType.ROGUE_BALL] ?? 0);

  let bestRewardIdx = -1;
  let bestScore = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < Math.min(6, rewardOptions.length); i++) {
    const opt = rewardOptions[i];
    if (!opt?.type) {
      continue;
    }
    const optMoveId = (opt.type as any)?.moveId;
    const optText = `${String(opt.type.name ?? "")} ${String((opt.type as any).id ?? "")}`.toLowerCase();
    // Never re-pick a TM or Memory Mushroom that LearnMovePhase already declined on this wave (prevents SelectModifierPhase <-> LearnMovePhase infinite loop!)
    if (
      (typeof optMoveId === "number" && isTmDeclinedThisWave(optMoveId, wave))
      || (isRememberDeclinedThisWave(wave)
        && (optText.includes("memory_mushroom") || optText.includes("memory mushroom")))
    ) {
      continue;
    }
    const score = scoreRewardItem(
      opt,
      faintedCount,
      avgHpRatio,
      leadHpRatio,
      minHpRatio,
      upcomingMajorFight,
      totalBalls,
      party.length,
      wave,
      lowPpNeeded,
      slot0 ?? lead,
      ppNeed.multiMoveLow,
      party,
      ppNeed.preBossTopUp,
      activeLureWaves,
    );
    if (score > bestScore) {
      bestScore = score;
      bestRewardIdx = i;
    }
  }

  // Endgame & Emergency 0-PP Reroll:
  // - Strictly AFTER Wave 195 (Waves 196..199): fish for X-Items / Master Ball / Reviver Seed / Multi Lens!
  // - Emergency Wave 164 Reroll (max 2): ONLY when sitting on >= 50,000₽ cash and no X-Item/S-tier reward before Evil Boss 2!
  // - Emergency 0-PP Reroll: when Carry has >=2 completely empty attacks and NO Elixir/Ether is currently offered!
  const hasPpRewardOffered = rewardOptions.slice(0, 6).some(opt => {
    const t = `${String(opt?.type?.name ?? "")} ${String((opt?.type as any)?.id ?? "")}`.toLowerCase();
    return t.includes("elixir") || t.includes("ether");
  });
  const allowEndgameReroll =
    wave >= 196
    && wave <= 199
    && !needHeal
    && !needRevive
    && ((wave === 199 && bestScore < 165) || (wave < 199 && faintedCount === 0 && bestScore < 130 && money >= 45000));
  const allowW164Reroll = wave === 164 && faintedCount === 0 && bestScore < 115 && money >= 50000;
  const allowEmergencyPpReroll =
    !hasPpRewardOffered
    && ((ppNeed.hasEmptyEmergency && wave >= 80 && money >= 4000)
      || (ppNeed.multiMoveLow && wave >= 110 && bestScore < 180 && money >= 20000));
  if (allowEndgameReroll || allowW164Reroll || allowEmergencyPpReroll) {
    const modPhase = scene.phaseManager?.getCurrentPhase?.() as any;
    const rerollCount: number = modPhase?.rerollCount ?? 0;
    const rerollCost: number =
      typeof modPhase?.getRerollCost === "function"
        ? modPhase.getRerollCost(Boolean((scene as any).lockModifierTiers))
        : -1;
    // Reroll cost doubles exponentially per wave (1x -> 2x -> 4x) and resets next wave:
    // Cap W196-198 at 1 cheap roll/wave (3x total across 3 waves instead of 7x on W196 alone!) to preserve cash for W199!
    const maxEndgameRerolls =
      wave === 199 ? 10 : ppNeed.hasEmptyEmergency ? 4 : allowW164Reroll || allowEmergencyPpReroll ? 2 : 1;
    const minCashNeeded =
      wave === 199
        ? rerollCost
        : ppNeed.hasEmptyEmergency
          ? rerollCost * 2
          : allowW164Reroll
            ? Math.max(40000, rerollCost * 4)
            : allowEmergencyPpReroll
              ? Math.max(15000, rerollCost * 3)
              : rerollCost * 2.5;
    if (rerollCost >= 0 && rerollCount < maxEndgameRerolls && money >= minCashNeeded) {
      return {
        action: ACTION_RANGES.REROLL,
        label: `Smart Shop: Reroll W${wave} (${rerollCost}₽)`,
      };
    }
  }

  if (bestRewardIdx >= 0) {
    const chosenType = rewardOptions[bestRewardIdx].type as any;
    const chosenMoveId = chosenType?.moveId;
    const chosenText = `${String(chosenType?.name ?? "")} ${String(chosenType?.id ?? "")}`.toLowerCase();
    // Mark TM / Memory Mushroom as attempted on this wave immediately so if LearnMovePhase declines OR auto-aborts
    // and returns to SelectModifierPhase, Smart Shop will NEVER pick the exact same TM/Mushroom again!
    if (typeof chosenMoveId === "number" && chosenMoveId >= 0) {
      markTmDeclinedThisWave(chosenMoveId, wave);
    } else if (chosenText.includes("memory_mushroom") || chosenText.includes("memory mushroom")) {
      markRememberDeclinedThisWave(wave);
    }
    const itemId = extractModifierItemId(chosenType);
    const ctorLower = String(chosenType?.constructor?.name ?? "").toLowerCase();
    const vitaminStat =
      typeof chosenType?.stat === "number" && ctorLower.includes("basestatbooster")
        ? (chosenType.stat as Stat)
        : undefined;
    const boostMoveType =
      typeof chosenType?.moveType === "number" && ctorLower.includes("attacktypebooster")
        ? (chosenType.moveType as PokemonType)
        : undefined;
    return {
      action: ACTION_RANGES.REWARD_START + bestRewardIdx,
      label: `Smart Shop: Thưởng ${rewardOptions[bestRewardIdx].type.name}`,
      itemId,
      vitaminStat,
      boostMoveType,
    };
  }

  return { action: ACTION_RANGES.SKIP_SHOP, label: "Smart Shop: Skip" };
}
