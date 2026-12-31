import type { BattleScene } from "#app/battle-scene";
import { speciesDataRegistry } from "#app/global-species-data-registry";
import { SpeciesFormChangeItemTrigger } from "#data/form-change-triggers";
import { getTypeDamageMultiplier } from "#data/type";
import { FormChangeItem } from "#enums/form-change-item";
import { MoveCategory } from "#enums/move-category";
import { PokeballType } from "#enums/pokeball";
import { PokemonType } from "#enums/pokemon-type";
import { Stat } from "#enums/stat";
import { UiMode } from "#enums/ui-mode";
import type { PlayerPokemon } from "#field/pokemon";
import { getPlayerShopModifierTypeOptionsForWave, type ModifierTypeOption } from "#modifiers/modifier-type";
import { SHOP_OPTIONS_ROW_LIMIT } from "#ui/modifier-select-ui-handler";
import { executeAction } from "./action-executor";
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

function findPrimaryCarryIndex(party: PlayerPokemon[]): number {
  let bestIdx = 0;
  let bestScore = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < party.length; i++) {
    const mon = party[i];
    if (!mon) {
      continue;
    }
    const bst: number = (mon.species as any)?.baseTotal ?? 300;
    const lvl = mon.level ?? 5;
    // True Hyper-Carry by BST & level (never fooled when a bench mon like Camerupt temporarily rotates into Slot 0!)
    const score = bst + lvl * 1.5 + (i === 0 ? 20 : 0);
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  return bestIdx;
}

let lastSelectedRewardItemId = "";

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

function isPhysicalCarryBuild(mon: PlayerPokemon | undefined): boolean {
  if (!mon) {
    return false;
  }
  const atk = mon.stats?.[Stat.ATK] ?? 10;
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
export function executeSmartShopDecision(scene: BattleScene, decision: SmartShopDecision): void {
  lastSelectedRewardItemId = (decision.itemId ?? "").toLowerCase();
  if (decision.shopIndex !== undefined) {
    const handler = scene.ui?.handlers?.[UiMode.MODIFIER_SELECT] as any;
    const callback: ((rowCursor: number, cursor: number) => boolean) | undefined =
      handler?.onActionInput ?? handler?.modifierSelectCallback;
    if (callback) {
      const idx = decision.shopIndex;
      const rowCursor = idx < SHOP_OPTIONS_ROW_LIMIT ? 3 : 2;
      const cursor = idx < SHOP_OPTIONS_ROW_LIMIT ? idx : idx - SHOP_OPTIONS_ROW_LIMIT;
      callback(rowCursor, cursor);
      return;
    }
  }
  executeAction(scene, decision.action);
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
  const eligible: Array<{ idx: number; mon: PlayerPokemon; hpRatio: number; missingPp: number; zeroPpMoves: number }> =
    [];
  let rejectedFullHpMon = false;
  let rejectedFullPpMon = false;
  let rejectedMissingHpMon = false;
  let hasAliveEligible = false;
  let hasFaintedEligible = false;

  const getMonPpStats = (mon: PlayerPokemon): { missingPp: number; zeroPpMoves: number } => {
    let missingPp = 0;
    let zeroPpMoves = 0;
    for (const pm of mon.getMoveset?.() ?? []) {
      const mv = pm?.getMove?.();
      if (!mv || mv.category === MoveCategory.STATUS || (mv.power ?? 0) <= 0) {
        continue;
      }
      const maxPp = Math.max(1, pm.getMovePp?.() ?? mv.pp ?? 1);
      const used = Math.max(0, pm.ppUsed ?? 0);
      missingPp += used;
      if (used >= maxPp) {
        zeroPpMoves++;
      }
    }
    return { missingPp, zeroPpMoves };
  };

  for (let i = 0; i < party.length; i++) {
    const mon = party[i];
    if (!mon) {
      continue;
    }
    const maxHp = Math.max(1, mon.getMaxHp?.() ?? 1);
    const hpRatio = Math.max(0, mon.hp) / maxHp;
    const { missingPp, zeroPpMoves } = getMonPpStats(mon);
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
    eligible.push({ idx: i, mon, hpRatio, missingPp, zeroPpMoves });
  }

  if (eligible.length === 0) {
    return -1;
  }

  const isReviveItem = hasFaintedEligible && !hasAliveEligible;
  const anyEligibleMissingPp = eligible.some(e => e.missingPp > 0);
  const anyEligibleZeroPp = eligible.some(e => e.zeroPpMoves > 0);
  // Distinguish PP restore items (Ether/Elixir) from HP heal items (Potion/Full Restore)!
  // Note: late-game (W180-199), ALL 6 mons often have missingPp > 0 so `rejectedFullPpMon` can be false!
  const isPpItem =
    !isReviveItem
    && anyEligibleMissingPp
    && ((rejectedFullPpMon && (rejectedMissingHpMon || eligible.every(e => e.missingPp > 0)))
      || (!rejectedFullHpMon && anyEligibleZeroPp && eligible.every(e => e.missingPp > 0)));
  const isHealItem = !isReviveItem && !isPpItem && rejectedFullHpMon;

  let bestIdx = eligible[0].idx;
  let bestScore = Number.NEGATIVE_INFINITY;
  const carryIdx = findPrimaryCarryIndex(party);

  for (const { idx, mon, hpRatio, missingPp, zeroPpMoves } of eligible) {
    const bst: number = (mon.species as any)?.baseTotal ?? 300;
    const lvl = mon.level ?? 5;
    const isCarry = idx === carryIdx;
    let score: number;
    if (isReviveItem) {
      // Revive highest-value teammate first (true Hyper-Carry strongly prioritized even if rotated out of Slot 0!)
      score = (isCarry ? 120 : 0) + lvl * 1.5 + bst * 0.25 - idx * 4;
    } else if (isPpItem) {
      // Give Ether/Elixir to the true Hyper-Carry / mon with the most 0-PP moves & missing PP!
      score = zeroPpMoves * 120 + missingPp * 6 + bst * 0.2 + (isCarry ? 60 : 0);
    } else if (isHealItem) {
      // Heal most injured mon, with strong priority for keeping true Hyper-Carry healthy
      score = (1 - hpRatio) * 100 + (isCarry ? 35 : 0) + bst * 0.05 - idx * 2;
    } else {
      // Power-up / Held Item / Rare Candy / Vitamin / TM -> funnel straight onto true Hyper-Carry,
      // EXCEPT Mystical Rock which ONLY extends weather/terrain caused by its actual holder!
      const isMysticalRock = lastSelectedRewardItemId.includes("mystical_rock");
      const weatherSetterBonus = isMysticalRock && hasWeatherOrTerrainSetter(mon) ? 450 : 0;
      score = (isCarry ? 180 : 0) + lvl * 1.2 + bst * 0.2 - idx * 8 + weatherSetterBonus;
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
    // Prioritize low-PP high-power nukes (5 PP -> +150, 10 PP -> +100, 15 PP -> +50), plus missing PP for Ethers
    const score = (isDamaging ? 100 + power * 0.5 : 10) + Math.max(0, 20 - maxPp) * 10 + ppUsed * 8;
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
  const party = scene.getPlayerParty?.() ?? [];
  const carry = party.find(p => p && !p.isFainted()) ?? party[0];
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
): { needed: boolean; multiMoveLow: boolean; hasEmptyEmergency: boolean } {
  const isEndgamePreBoss = wave === 194 || wave === 199;
  const isPreBossPpWindow =
    isEndgamePreBoss
    || wave === 112
    || wave === 113
    || wave === 114
    || wave === 162
    || wave === 163
    || wave === 164
    || (wave >= 181 && wave <= 189);
  // Sort by BST desc so our true Hyper-Carry (e.g. Mewtwo / Magearna / Mega Latias) is ALWAYS checked even if rotated to Slot 2..5!
  const sorted = [...aliveMons].sort(
    (a, b) => ((b.species as any)?.baseTotal ?? 300) - ((a.species as any)?.baseTotal ?? 300),
  );
  let needed = false;
  let maxLowMovesOnOneMon = 0;
  let hasEmptyEmergency = false;

  for (let rank = 0; rank < sorted.length; rank++) {
    const mon = sorted[rank];
    const isTopCarry = rank < 2;
    let lowMoves = 0;
    let emptyMoves = 0;
    let totalDamaging = 0;

    const moveset = mon.getMoveset?.() ?? [];
    for (const pm of moveset) {
      const mv = pm?.getMove?.();
      if (mv && mv.category !== MoveCategory.STATUS && (mv.power ?? 0) > 0) {
        totalDamaging++;
      }
    }
    // A 2-attack Carry (e.g. Calm Mind + Recover Mewtwo) has far smaller total PP pool -> refill proactively at <50%!
    const lowThreshold = isTopCarry && totalDamaging <= 2 ? 0.5 : 0.35;

    for (const pm of moveset) {
      const mv = pm?.getMove?.();
      if (!mv || mv.category === MoveCategory.STATUS || (mv.power ?? 0) <= 0) {
        continue;
      }
      const maxPp = Math.max(1, pm.getMovePp?.() ?? mv.pp ?? 1);
      const curPp = Math.max(0, maxPp - (pm.ppUsed ?? 0));
      if (curPp === 0) {
        emptyMoves++;
        lowMoves++;
      } else if (
        curPp / maxPp < lowThreshold
        || (isPreBossPpWindow && isTopCarry && (curPp / maxPp < 0.65 || (maxPp <= 10 && curPp < maxPp)))
        || (wave === 199 && curPp / maxPp < 0.5)
      ) {
        lowMoves++;
      }
    }

    // Trigger PP refill if:
    // - Any top-2 Carry has ANY low/empty damaging move, OR
    // - ANY alive teammate is completely out of PP (Struggle), has >=2 empty damaging moves, or is <50% PP on W199!
    if (
      (isTopCarry && lowMoves > 0)
      || (totalDamaging > 0 && emptyMoves >= totalDamaging)
      || emptyMoves >= 2
      || (wave === 199 && lowMoves >= 2)
    ) {
      needed = true;
      if (lowMoves > maxLowMovesOnOneMon) {
        maxLowMovesOnOneMon = lowMoves;
      }
      if (isTopCarry && (emptyMoves >= 2 || (totalDamaging > 0 && emptyMoves >= totalDamaging))) {
        hasEmptyEmergency = true;
      }
    }
  }
  return { needed, multiMoveLow: maxLowMovesOnOneMon >= 2, hasEmptyEmergency };
}

function isCombatXItem(text: string): boolean {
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
function isXItemMatchingCarry(text: string, carry: PlayerPokemon | undefined): boolean {
  if (!carry) {
    return true;
  }
  const atk = carry.stats?.[Stat.ATK] ?? 10;
  const spatk = carry.stats?.[Stat.SPATK] ?? 10;
  const isXAtk = (text.includes("x_attack") || text.includes("x attack")) && !text.includes("sp");
  const isXSpAtk = text.includes("x_sp_atk") || text.includes("x sp. atk");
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

  // Mega Evolution / Primal Orbs / Gigantamax / Form Change Items (huge Wave 100-200 power spikes!)
  // Note: Mega Stones & Primal Orbs are FormChangeItemModifierType (`type.formChangeItem`, constructor "FormChangeItemModifierType")!
  const fcItem: FormChangeItem | undefined =
    typeof type.formChangeItem === "number" && type.formChangeItem !== FormChangeItem.NONE
      ? (type.formChangeItem as FormChangeItem)
      : undefined;

  if (fcItem !== undefined) {
    const isCarryCompat = Boolean(carry && !carry.isFainted() && carry.isFormChangeItemCompatible?.(fcItem));
    if (isCarryCompat) {
      const carryIsPhys = isPhysicalCarryBuild(carry);
      if (PHYSICAL_DUAL_MEGA_STONES.has(fcItem) && !carryIsPhys) {
        // Skip wrong Mega X (e.g. Mewtwonite X / Charizardite X on Special Carry) -> wait for Mega Y!
        score -= 30;
      } else if (SPECIAL_DUAL_MEGA_STONES.has(fcItem) && carryIsPhys) {
        // Skip wrong Mega Y on Physical Carry -> wait for Mega X!
        score -= 30;
      } else {
        // S++ Carry Mega Stone / Primal Orb / Rusted Sword / Ultra Necrozium Z!
        score += 120;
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
  } else if (
    text.includes("dynamax_band")
    || text.includes("tera_orb")
    || text.includes("mega_stone")
    || text.includes("max_mushroom")
    || text.includes("form_change")
    || text.includes("formchangeitem")
    || text.includes("evolution_item")
  ) {
    score += 65;
  }

  // S-tier permanent progression / carry multipliers (validated across 21/23 human Wave 200 Classic wins!)
  if (
    text.includes("exp_charm")
    || text.includes("exp. charm")
    || text.includes("super_exp_charm")
    || text.includes("super exp. charm")
    || text.includes("exp_share")
    || text.includes("exp. share")
    || text.includes("exp_balance")
    || text.includes("exp. all")
    || text.includes("amulet_coin")
    || text.includes("amulet coin")
    || text.includes("golden_punch")
    || text.includes("golden punch")
    || text.includes("multi_lens")
    || text.includes("multi lens")
    || text.includes("shiny_charm")
    || text.includes("ability_charm")
    || text.includes("healing_charm")
    || text.includes("catching_charm")
    || text.includes("lock_capsule")
    || text.includes("berry_pouch")
    || text.includes("berry pouch")
    || text.includes("leftovers")
    || text.includes("shell_bell")
    || text.includes("shell bell")
    || text.includes("reviver_seed")
    || text.includes("reviver seed")
    || text.includes("focus_band")
    || text.includes("kings_rock")
    || text.includes("soul_dew")
    || text.includes("lucky_egg")
    || text.includes("golden_egg")
    || text.includes("relic_gold")
    || text.includes("big_nugget")
  ) {
    score += 58;
  }

  // Map enables Smart Biome Routing (avoiding Carry-counter Biomes), Grip Claw steals Boss items/Berries!
  if (typeIdLower === "map" || text.includes("biome_map")) {
    score += 52;
  } else if (text.includes("grip_claw") || text.includes("grip claw")) {
    score += 42;
  } else if (text.includes("soothe_bell") || text.includes("soothe bell")) {
    score += 28;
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

  // Level-up candies (critical to stay at Level Cap for Wave 60-200!)
  if (text.includes("rarer_candy") || text.includes("rarer candy")) {
    score += 52;
  } else if (text.includes("rare_candy") || text.includes("rare candy")) {
    score += 42;
  }

  // Stat-Matched Setup TM Bonus: if our Carry lacks a Setup move, strongly prioritize TMs like Calm Mind / Nasty Plot / Swords Dance / Dragon Dance!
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
      }
    }
  }

  // PP Up & PP Max: huge permanent value for low-PP Carry nukes & 2-attack Setup/Recover Carries vs Wave 200 Pressure!
  const isPpMax = text.includes("pp_max") || text.includes("pp max");
  const isPpUp = !isPpMax && (text.includes("pp_up") || text.includes("pp up"));
  if (isPpMax || isPpUp) {
    const carryMoves = carry?.getMoveset?.() ?? [];
    const carryAttackCount = carryMoves.filter(pm => {
      const mv = pm?.getMove?.();
      return mv && mv.category !== MoveCategory.STATUS && (mv.power ?? 0) > 0;
    }).length;
    const carryNeedsPpUpgrade = carryMoves.some(pm => {
      const mv = pm?.getMove?.();
      const basePp = mv?.pp ?? 15;
      const ppUpCount = (pm as any)?.ppUp ?? 0;
      return (
        mv
        && mv.category !== MoveCategory.STATUS
        && (mv.power ?? 0) > 0
        && (basePp <= 10 || (carryAttackCount <= 2 && basePp <= 15))
        && ppUpCount < 3
      );
    });
    if (isPpMax) {
      score += carryNeedsPpUpgrade ? 85 : 36;
    } else {
      score += carryNeedsPpUpgrade ? 62 : 24;
    }
  }

  // Vitamins & permanent held damage/stat items (stacking Type Boosters & Vitamins carries Wave 100-200!)
  if (
    text.includes("base_stat_booster")
    || text.includes("basestatboostermodifiertype")
    || text.includes("attack_type_booster")
    || text.includes("attacktypeboostermodifiertype")
    || text.includes("protein")
    || text.includes("calcium")
    || text.includes("carbos")
    || text.includes("iron")
    || text.includes("zinc")
    || text.includes("hp_up")
    || text.includes("hp up")
    || text.includes("scope_lens")
    || text.includes("wide_lens")
    || text.includes("quick_claw")
  ) {
    score += 38;
  }

  // Situational healing / revive (strongly prioritize survival when Carry or team is low HP, especially before Rival/Boss!)
  if (text.includes("sacred_ash") || text.includes("revive")) {
    score += faintedCount >= 2 ? 130 : faintedCount === 1 ? 95 : -15;
  } else if (
    text.includes("full_restore")
    || text.includes("full restore")
    || text.includes("potion")
    || text.includes("heal")
  ) {
    const criticalHeal = leadHpRatio < 0.5 || minHpRatio < 0.35 || (upcomingMajorFight && leadHpRatio < 0.8);
    const moderateHeal = avgHpRatio < 0.65 || leadHpRatio < 0.7 || (upcomingMajorFight && avgHpRatio < 0.85);
    if (criticalHeal) {
      score += 75;
    } else if (moderateHeal) {
      score += 48;
    } else {
      score -= 10;
    }
  } else if (text.includes("elixir") || text.includes("ether")) {
    const isElixir = text.includes("elixir");
    if (multiMoveLowPp) {
      // Carry has >= 2 moves at 0/low PP: Elixir/Ether in Free Rewards MUST beat regular Ultra/Rogue/Master items!
      score += isElixir ? 350 : 260;
    } else if (lowPpNeeded) {
      score += isElixir ? 140 : 115;
    } else {
      score += 3;
    }
  }

  // X-Items: stat-matched to our Carry's Atk vs SpAtk, over the full 4-wave pre-Boss window (X-Items last 5 waves!)
  // Strong (+72) before Evil Admin/Boss 1 (W114-115), (+82) before Evil Boss 2 (W165), and (+92) on E4 -> Rayquaza 195 -> Eternatus 200!
  if (isCombatXItem(text)) {
    if (!isXItemMatchingCarry(text, carry)) {
      score -= 15;
    } else if (ENDGAME_X_WAVES.has(wave)) {
      score += 92;
    } else if (EVIL_BOSS2_X_WAVES.has(wave)) {
      score += 82;
    } else if (MID_BOSS_X_WAVES.has(wave)) {
      score += 72;
    }
  }

  // Low-priority temporary filler
  if (
    text.includes("dire_hit")
    || text.includes("guard_spec")
    || text.includes("x_accuracy")
    || text.includes("lure")
  ) {
    score -= 12;
  } else if (text.includes("berry")) {
    score += 5;
  }

  return score;
}

/**
 * Smart Shop Engine for `SelectModifierPhase`:
 * 1) Buy Revive / Sacred Ash in Shop if any teammate is fainted and affordable (capped per wave).
 * 2) Buy Potion / Full Restore in Shop if any alive teammate is injured (<60% HP) or lead <70% HP.
 * 3) Otherwise pick the highest-value Free Reward (respecting rarity, permanent items, Rare Candy, heals).
 */
export function pickSmartShopAction(
  scene: BattleScene,
  rewardOptions: ModifierTypeOption[],
  shopPurchasesThisWave: number,
  maxShopPurchasesPerWave = 2,
): SmartShopDecision {
  const party = scene.getPlayerParty?.() ?? [];
  const money = scene.money ?? 0;
  const battle = scene.currentBattle;
  const shopOpts = battle
    ? getPlayerShopModifierTypeOptionsForWave(battle.waveIndex, scene.getWaveMoneyAmount?.(1) ?? 0)
    : [];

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
  // Cover EVERY Gym/Boss wave (10, 20, ..., 200), EVERY Rival (8, 25, 55, 95, 145, 195),
  // EVERY Evil Team Admin/Boss (114, 115, 164, 165), and EVERY Elite Four / Champion (182, 184, 186, 188, 190)!
  const upcomingMajorFight =
    wave % 10 === 9 || new Set([7, 24, 54, 94, 113, 114, 144, 163, 164, 181, 183, 185, 187, 194]).has(wave);
  // Before major Boss/Evil/Rival/E4 waves, allow buying up to 8 revives/heals so a rich team enters at full 6/6 HP!
  const effectiveMaxPurchases = upcomingMajorFight ? 8 : Math.max(maxShopPurchasesPerWave, slot0Fainted ? 3 : 2);
  const healThreshold = upcomingMajorFight ? 0.85 : 0.55;
  const leadThreshold = upcomingMajorFight ? 0.92 : 0.55;

  // Economy discipline: on regular waves, only spend money to revive Carry or when >=2 mons fainted,
  // and only heal Carry (<55% HP) instead of burning 6,000₽ Full Restores on healthy bench mons!
  const needRevive = upcomingMajorFight ? faintedCount > 0 : slot0Fainted || faintedCount >= 2;
  const needHeal = upcomingMajorFight
    ? aliveMons.some(p => p.hp / Math.max(1, p.getMaxHp?.() ?? 1) < healThreshold) || leadHpRatio < leadThreshold
    : leadHpRatio < leadThreshold || (aliveMons.length <= 2 && minHpRatio < 0.5);
  const ppNeed = getCarryPpNeed(aliveMons, wave);
  const lowPpNeeded = ppNeed.needed;

  // 1 & 2. Buy Cost-Efficient Revive, Heal, PP Restore, or Pre-Boss X-Items from Shop
  // Scan ALL shopOpts (0..shopOpts.length-1) so Revive, Max Revive, and Sacred Ash at slots 6+ are NEVER missed!
  if (shopPurchasesThisWave < effectiveMaxPurchases) {
    // Emergency 0-PP Carry Refill BEFORE regular potions: a 100% HP Carry stuck on Struggle is dead weight!
    if (lowPpNeeded && ppNeed.multiMoveLow) {
      let bestPpIdx = -1;
      let bestPpScore = -1;
      for (let i = 0; i < shopOpts.length; i++) {
        const opt = shopOpts[i];
        const cost = opt?.cost ?? Number.POSITIVE_INFINITY;
        const text = `${String(opt?.type?.name ?? "")} ${String((opt?.type as any)?.id ?? "")}`.toLowerCase();
        if (!opt?.type || money < cost) {
          continue;
        }
        const isMaxElixir = text.includes("max_elixir") || text.includes("max elixir");
        const isElixir = !isMaxElixir && text.includes("elixir");
        const isMaxEther = text.includes("max_ether") || text.includes("max ether");
        const isEther = !isMaxEther && text.includes("ether");
        if (!isMaxElixir && !isElixir && !isMaxEther && !isEther) {
          continue;
        }
        const ppScore = isMaxElixir ? 220 : isElixir ? 190 : isMaxEther ? 120 : 100;
        if (ppScore > bestPpScore) {
          bestPpScore = ppScore;
          bestPpIdx = i;
        }
      }
      if (bestPpIdx >= 0) {
        const opt = shopOpts[bestPpIdx];
        return {
          action: ACTION_RANGES.SHOP_START + Math.min(5, bestPpIdx),
          shopIndex: bestPpIdx,
          label: `Smart Shop: Mua ${opt.type.name} [0-PP Emergency] (${opt.cost}₽)`,
        };
      }
    }

    if (needRevive) {
      // Cost-efficient revive choice:
      // - Sacred Ash ONLY when >= 3 mons are fainted (otherwise huge waste of money!)
      // - Max Revive when Carry/major fight AND we have comfortable money (>= 2.5x cost)
      // - Regular Revive otherwise!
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
          revScore = faintedCount >= 3 ? 300 : 10; // Never buy Sacred Ash for 1-2 fainted mons
        } else if (isMaxRev) {
          revScore = (upcomingMajorFight || slot0Fainted) && money >= cost * 2.5 ? 200 : 90;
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
          label: `Smart Shop: Mua ${opt.type.name} (${opt.cost}₽)`,
        };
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
                ? Math.max(60, tMaxHp * 0.25)
                : Math.max(20, tMaxHp * 0.15);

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
          label: `Smart Shop: Mua ${opt.type.name} (${opt.cost}₽)`,
        };
      }
    }

    if (lowPpNeeded) {
      // Prefer Elixir / Max Elixir when >= 2 moves are low/empty (restores ALL 4 moves at once!),
      // otherwise prefer Ether / Max Ether for a single low-PP move!
      let bestPpIdx = -1;
      let bestPpScore = -1;
      for (let i = 0; i < shopOpts.length; i++) {
        const opt = shopOpts[i];
        const cost = opt?.cost ?? Number.POSITIVE_INFINITY;
        const text = `${String(opt?.type?.name ?? "")} ${String((opt?.type as any)?.id ?? "")}`.toLowerCase();
        if (!opt?.type || money < cost) {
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
        if (ppNeed.multiMoveLow) {
          ppScore = isMaxElixir ? 220 : isElixir ? 190 : isMaxEther ? 120 : 100;
        } else {
          ppScore = isEther ? 180 : isMaxEther ? 165 : isElixir ? 140 : 120;
        }
        if (ppScore > bestPpScore) {
          bestPpScore = ppScore;
          bestPpIdx = i;
        }
      }
      if (bestPpIdx >= 0) {
        const opt = shopOpts[bestPpIdx];
        return {
          action: ACTION_RANGES.SHOP_START + Math.min(5, bestPpIdx),
          shopIndex: bestPpIdx,
          label: `Smart Shop: Mua ${opt.type.name} [PP] (${opt.cost}₽)`,
        };
      }
    }

    if (PRE_BOSS_X_WAVES.has(wave)) {
      for (let i = 0; i < shopOpts.length; i++) {
        const opt = shopOpts[i];
        const text = `${String(opt?.type?.name ?? "")} ${String((opt?.type as any)?.id ?? "")}`.toLowerCase();
        if (
          opt?.type
          && money >= (opt.cost ?? Number.POSITIVE_INFINITY) * 1.2
          && isCombatXItem(text)
          && isXItemMatchingCarry(text, slot0 ?? lead)
        ) {
          return {
            action: ACTION_RANGES.SHOP_START + Math.min(5, i),
            shopIndex: i,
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
    wave >= 196 && wave <= 199 && !needHeal && !needRevive && bestScore < 130 && (wave === 199 || money >= 35000);
  const allowW164Reroll = wave === 164 && bestScore < 115 && money >= 50000;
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
    const maxEndgameRerolls =
      wave === 199 ? 5 : ppNeed.hasEmptyEmergency ? 4 : allowW164Reroll || allowEmergencyPpReroll ? 2 : 3;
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
    const itemId =
      `${String(chosenType?.id ?? "")} ${String(chosenType?.key ?? "")} ${String(chosenType?.localeKey ?? "")}`.toLowerCase();
    return {
      action: ACTION_RANGES.REWARD_START + bestRewardIdx,
      label: `Smart Shop: Thưởng ${rewardOptions[bestRewardIdx].type.name}`,
      itemId,
    };
  }

  return { action: ACTION_RANGES.SKIP_SHOP, label: "Smart Shop: Skip" };
}
