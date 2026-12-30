import type { BattleScene } from "#app/battle-scene";
import { MoveCategory } from "#enums/move-category";
import { PokeballType } from "#enums/pokeball";
import { PokemonType } from "#enums/pokemon-type";
import { Stat } from "#enums/stat";
import type { PlayerPokemon } from "#field/pokemon";
import { getPlayerShopModifierTypeOptionsForWave, type ModifierTypeOption } from "#modifiers/modifier-type";
import { ACTION_RANGES } from "./protocol";

const PRE_BOSS_X_WAVES = new Set([94, 99, 114, 144, 164, 189, 194, 199]);
const BOSS_COUNTER_TYPES = new Set<PokemonType>([
  PokemonType.FAIRY,
  PokemonType.STEEL,
  PokemonType.GROUND,
  PokemonType.ICE,
]);

export interface SmartShopDecision {
  action: number;
  label: string;
}

/**
 * Pick the weakest / lowest-synergy party member (index 0..5) to release
 * when catching a Shiny, Legendary, or S-tier counter with a full 6/6 party.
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
    const species = mon.species as any;
    const bst: number = species?.baseTotal ?? 300;
    const isShiny = Boolean(mon.shiny);
    const isLegendary = Boolean(species?.legendary || species?.subLegendary || species?.mythical || bst >= 570);
    const ab = String(mon.getAbility?.()?.name ?? "").toLowerCase();
    const isUtility = ab === "pickup" || ab === "honey gather";
    const types = mon.getTypes?.() ?? [];
    const hasBossCounterType = types.some(t => BOSS_COUNTER_TYPES.has(t));

    let keepValue = bst * 0.25 + (mon.level ?? 5) * 1.5;
    if (i === 0) {
      keepValue += 80; // Protect primary carry in slot 0
    }
    if (isShiny) {
      keepValue += 220;
    }
    if (isLegendary) {
      keepValue += 180;
    }
    if (isUtility) {
      keepValue += 95;
    }
    if (hasBossCounterType) {
      keepValue += 50;
    }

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
  const eligible: Array<{ idx: number; mon: PlayerPokemon; hpRatio: number }> = [];
  let rejectedFullHpMon = false;
  let hasAliveEligible = false;
  let hasFaintedEligible = false;

  for (let i = 0; i < party.length; i++) {
    const mon = party[i];
    if (!mon) {
      continue;
    }
    const maxHp = Math.max(1, mon.getMaxHp?.() ?? 1);
    const hpRatio = Math.max(0, mon.hp) / maxHp;
    const isRejected = typeof filter === "function" && filter(mon) !== null;
    if (isRejected) {
      if (!mon.isFainted() && hpRatio >= 0.99) {
        rejectedFullHpMon = true;
      }
      continue;
    }
    if (mon.isFainted()) {
      hasFaintedEligible = true;
    } else {
      hasAliveEligible = true;
    }
    eligible.push({ idx: i, mon, hpRatio });
  }

  if (eligible.length === 0) {
    return -1;
  }

  const isReviveItem = hasFaintedEligible && !hasAliveEligible;
  const isHealItem = !isReviveItem && rejectedFullHpMon;

  let bestIdx = eligible[0].idx;
  let bestScore = Number.NEGATIVE_INFINITY;

  for (const { idx, mon, hpRatio } of eligible) {
    const bst: number = (mon.species as any)?.baseTotal ?? 300;
    const lvl = mon.level ?? 5;
    let score: number;
    if (isReviveItem) {
      // Revive highest-value teammate first (Slot 0 Carry strongly prioritized)
      score = (idx === 0 ? 120 : 0) + lvl * 1.5 + bst * 0.1 - idx * 10;
    } else if (isHealItem) {
      // Heal most injured mon, with strong priority for keeping Slot 0 Carry healthy
      score = (1 - hpRatio) * 100 + (idx === 0 ? 25 : 0) - idx * 3;
    } else {
      // Power-up / Held Item / Rare Candy / Vitamin / TM -> funnel straight onto Slot 0 Hyper-Carry!
      score = (idx === 0 ? 150 : 0) + lvl * 1.2 + bst * 0.1 - idx * 18;
    }
    if (score > bestScore) {
      bestScore = score;
      bestIdx = idx;
    }
  }

  return bestIdx;
}

function hasLowPpOnCarry(aliveMons: PlayerPokemon[]): boolean {
  for (const mon of aliveMons.slice(0, 2)) {
    for (const pm of mon.getMoveset?.() ?? []) {
      const mv = pm?.getMove?.();
      if (!mv || mv.category === MoveCategory.STATUS || (mv.power ?? 0) <= 0) {
        continue;
      }
      const maxPp = Math.max(1, pm.getMovePp?.() ?? mv.pp ?? 1);
      const curPp = Math.max(0, maxPp - (pm.ppUsed ?? 0));
      if (curPp / maxPp < 0.3) {
        return true;
      }
    }
  }
  return false;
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

function scoreRewardItem(
  opt: ModifierTypeOption,
  anyFainted: boolean,
  avgHpRatio: number,
  leadHpRatio: number,
  minHpRatio: number,
  upcomingMajorFight: boolean,
  totalBalls: number,
  wave: number,
  lowPpNeeded: boolean,
): number {
  const type = opt?.type as any;
  if (!type) {
    return -999;
  }

  // Check BOTH localized name AND language-independent id/localeKey so it works in English & Vietnamese!
  const text = `${String(type.name ?? "")} ${String(type.id ?? "")} ${String(type.localeKey ?? "")}`.toLowerCase();
  const tier: number = typeof type.tier === "number" ? type.tier : 0;
  const pokeballType: PokeballType | undefined = type.pokeballType;
  const isVoucher = type.voucherType !== undefined || text.includes("voucher");

  // Strong rarity priority: Common=0, Great=25, Ultra=50, Rogue=75, Master=100
  let score = tier * 25;

  // Egg Vouchers are permanent account progression (feeds Auto-Gacha!)
  if (isVoucher) {
    score += 55;
  }

  // Direct language-independent Pokeball checks
  if (pokeballType === PokeballType.MASTER_BALL || text.includes("master_ball") || text.includes("master ball")) {
    score += 60;
  } else if (pokeballType === PokeballType.ROGUE_BALL || text.includes("rogue_ball") || text.includes("rogue ball")) {
    score += 25;
  } else if (pokeballType === PokeballType.ULTRA_BALL || text.includes("ultra_ball") || text.includes("ultra ball")) {
    score += totalBalls < 10 ? 18 : 8;
  } else if (pokeballType === PokeballType.GREAT_BALL || pokeballType === PokeballType.POKEBALL) {
    score += totalBalls < 5 ? 12 : 2;
  }

  // S-tier permanent progression / carry multipliers
  if (
    text.includes("exp_share")
    || text.includes("exp. share")
    || text.includes("exp_balance")
    || text.includes("exp. all")
    || text.includes("amulet_coin")
    || text.includes("amulet coin")
    || text.includes("golden_punch")
    || text.includes("golden punch")
    || text.includes("mega_bracelet")
    || text.includes("dynamax_band")
    || text.includes("tera_orb")
    || text.includes("multi_lens")
    || text.includes("multi lens")
    || text.includes("shiny_charm")
    || text.includes("ability_charm")
    || text.includes("healing_charm")
    || text.includes("catching_charm")
    || text.includes("lock_capsule")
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
    score += 35;
  }

  // Level-up candies
  if (text.includes("rarer_candy") || text.includes("rarer candy")) {
    score += 32;
  } else if (text.includes("rare_candy") || text.includes("rare candy")) {
    score += 22;
  }

  // Vitamins & permanent held damage/stat items
  if (
    text.includes("base_stat_booster")
    || text.includes("attack_type_booster")
    || text.includes("protein")
    || text.includes("calcium")
    || text.includes("carbos")
    || text.includes("iron")
    || text.includes("zinc")
    || text.includes("hp up")
    || text.includes("scope_lens")
    || text.includes("wide_lens")
    || text.includes("quick_claw")
  ) {
    score += 14;
  }

  // Situational healing / revive (strongly prioritize survival when Carry or team is low HP, especially before Rival/Boss!)
  if (text.includes("sacred_ash") || text.includes("revive")) {
    score += anyFainted ? 90 : -15;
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
    score += lowPpNeeded ? 55 : 3;
  }

  // X-Items are massive force multipliers right before Rival 145, Mega Rayquaza 195, and Eternatus 200!
  if (PRE_BOSS_X_WAVES.has(wave) && isCombatXItem(text)) {
    score += 48;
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

  const anyFainted = party.some(p => p && p.isFainted());
  const aliveMons = party.filter(p => p && !p.isFainted());
  const avgHpRatio =
    aliveMons.length > 0
      ? aliveMons.reduce(
          (acc, p) => acc + Math.max(0, p.hp) / Math.max(1, p.getMaxHp?.() ?? p.stats?.[Stat.HP] ?? 1),
          0,
        ) / aliveMons.length
      : 0;
  const lead = aliveMons[0];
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
  // EVERY Evil Team Boss (115, 165), and EVERY Elite Four / Champion (182, 184, 186, 188, 190)!
  const upcomingMajorFight =
    wave % 10 === 9 || new Set([7, 24, 54, 94, 114, 144, 164, 181, 183, 185, 187, 194]).has(wave);
  const effectiveMaxPurchases = upcomingMajorFight ? Math.max(maxShopPurchasesPerWave, 3) : maxShopPurchasesPerWave;
  const healThreshold = upcomingMajorFight ? 0.85 : 0.6;
  const leadThreshold = upcomingMajorFight ? 0.92 : 0.7;
  const anyLowHp =
    aliveMons.some(p => p.hp / Math.max(1, p.getMaxHp?.() ?? 1) < healThreshold) || leadHpRatio < leadThreshold;
  const lowPpNeeded = hasLowPpOnCarry(aliveMons);

  // 1 & 2. Buy Revive, Heal, PP Restore, or Pre-Boss X-Items from Shop if needed and affordable
  if (shopPurchasesThisWave < effectiveMaxPurchases) {
    if (anyFainted) {
      for (let i = 0; i < Math.min(6, shopOpts.length); i++) {
        const opt = shopOpts[i];
        const text = `${String(opt?.type?.name ?? "")} ${String((opt?.type as any)?.id ?? "")}`.toLowerCase();
        if (
          opt?.type
          && money >= (opt.cost ?? Number.POSITIVE_INFINITY)
          && (text.includes("revive") || text.includes("sacred_ash") || text.includes("sacred ash"))
        ) {
          return {
            action: ACTION_RANGES.SHOP_START + i,
            label: `Smart Shop: Mua ${opt.type.name} (${opt.cost}₽)`,
          };
        }
      }
    }

    if (anyLowHp) {
      // Pick the best affordable healing potion (prefer stronger potion if affordable)
      let bestShopIdx = -1;
      let bestHealCost = -1;
      for (let i = 0; i < Math.min(6, shopOpts.length); i++) {
        const opt = shopOpts[i];
        const text = `${String(opt?.type?.name ?? "")} ${String((opt?.type as any)?.id ?? "")}`.toLowerCase();
        const isHeal =
          !text.includes("revive")
          && (text.includes("potion") || text.includes("full_restore") || text.includes("full restore"));
        if (opt?.type && isHeal && money >= (opt.cost ?? Number.POSITIVE_INFINITY) && (opt.cost ?? 0) > bestHealCost) {
          bestHealCost = opt.cost ?? 0;
          bestShopIdx = i;
        }
      }
      if (bestShopIdx >= 0) {
        const opt = shopOpts[bestShopIdx];
        return {
          action: ACTION_RANGES.SHOP_START + bestShopIdx,
          label: `Smart Shop: Mua ${opt.type.name} (${opt.cost}₽)`,
        };
      }
    }

    if (lowPpNeeded) {
      for (let i = 0; i < Math.min(6, shopOpts.length); i++) {
        const opt = shopOpts[i];
        const text = `${String(opt?.type?.name ?? "")} ${String((opt?.type as any)?.id ?? "")}`.toLowerCase();
        if (
          opt?.type
          && money >= (opt.cost ?? Number.POSITIVE_INFINITY)
          && (text.includes("ether") || text.includes("elixir"))
        ) {
          return {
            action: ACTION_RANGES.SHOP_START + i,
            label: `Smart Shop: Mua ${opt.type.name} [PP] (${opt.cost}₽)`,
          };
        }
      }
    }

    if (PRE_BOSS_X_WAVES.has(wave)) {
      for (let i = 0; i < Math.min(6, shopOpts.length); i++) {
        const opt = shopOpts[i];
        const text = `${String(opt?.type?.name ?? "")} ${String((opt?.type as any)?.id ?? "")}`.toLowerCase();
        if (opt?.type && money >= (opt.cost ?? Number.POSITIVE_INFINITY) * 1.5 && isCombatXItem(text)) {
          return {
            action: ACTION_RANGES.SHOP_START + i,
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
      anyFainted,
      avgHpRatio,
      leadHpRatio,
      minHpRatio,
      upcomingMajorFight,
      totalBalls,
      wave,
      lowPpNeeded,
    );
    if (score > bestScore) {
      bestScore = score;
      bestRewardIdx = i;
    }
  }

  if (bestRewardIdx >= 0) {
    return {
      action: ACTION_RANGES.REWARD_START + bestRewardIdx,
      label: `Smart Shop: Thưởng ${rewardOptions[bestRewardIdx].type.name}`,
    };
  }

  return { action: ACTION_RANGES.SKIP_SHOP, label: "Smart Shop: Skip" };
}
