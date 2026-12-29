import type { BattleScene } from "#app/battle-scene";
import { PokeballType } from "#enums/pokeball";
import { Stat } from "#enums/stat";
import { getPlayerShopModifierTypeOptionsForWave, type ModifierTypeOption } from "#modifiers/modifier-type";
import { ACTION_RANGES } from "./protocol";

export interface SmartShopDecision {
  action: number;
  label: string;
}

function scoreRewardItem(
  opt: ModifierTypeOption,
  anyFainted: boolean,
  avgHpRatio: number,
  totalBalls: number,
): number {
  const type = opt?.type as any;
  if (!type) return -999;

  const name = String(type.name ?? "").toLowerCase();
  const tier: number = typeof type.tier === "number" ? type.tier : 0;

  // Base score strongly respects item rarity (Common=0 .. Master=4)
  let score = tier * 14;

  // S-tier permanent progression / carry multipliers
  if (
    name.includes("exp. all") ||
    name.includes("exp. share") ||
    name.includes("amulet coin") ||
    name.includes("golden punch") ||
    name.includes("mega bracelet") ||
    name.includes("dynamax band") ||
    name.includes("tera orb") ||
    name.includes("multi lens") ||
    name.includes("shiny charm") ||
    name.includes("ability charm") ||
    name.includes("healing charm") ||
    name.includes("catching charm") ||
    name.includes("lock capsule") ||
    name.includes("leftovers") ||
    name.includes("shell bell") ||
    name.includes("reviver seed") ||
    name.includes("focus band") ||
    name.includes("king's rock") ||
    name.includes("soul dew") ||
    name.includes("lucky egg") ||
    name.includes("golden egg")
  ) {
    score += 35;
  }

  // Level-up candies are consistently strong throughout Classic
  if (name.includes("rarer candy")) score += 32;
  else if (name.includes("rare candy")) score += 26;

  // Vitamins & permanent held damage/stat items
  if (
    name.includes("protein") ||
    name.includes("calcium") ||
    name.includes("carbos") ||
    name.includes("iron") ||
    name.includes("zinc") ||
    name.includes("hp up") ||
    name.includes("scope lens") ||
    name.includes("wide lens") ||
    name.includes("quick claw") ||
    name.includes("silk scarf") ||
    name.includes("charcoal") ||
    name.includes("mystic water") ||
    name.includes("miracle seed") ||
    name.includes("magnet") ||
    name.includes("black belt") ||
    name.includes("sharp beak") ||
    name.includes("twisted spoon")
  ) {
    score += 16;
  }

  // Situational healing / revive
  if (name.includes("sacred ash") || name.includes("revive")) {
    score += anyFainted ? 40 : -15;
  } else if (name.includes("full restore") || name.includes("max potion") || name.includes("hyper potion") || name.includes("super potion") || name.includes("potion")) {
    score += avgHpRatio < 0.72 ? 28 : -8;
  } else if (name.includes("elixir") || name.includes("ether")) {
    score += 4;
  }

  // Pokeballs: helpful when stock is low, less urgent when already stocked
  if (name.includes("master ball")) {
    score += 45;
  } else if (name.includes("rogue ball") || name.includes("ultra ball")) {
    score += totalBalls < 10 ? 18 : 8;
  } else if (name.includes("great ball") || name.includes("poké ball") || name.includes("poke ball")) {
    score += totalBalls < 5 ? 14 : 2;
  }

  // Temporary X-items / lures / TMs are usually lower priority than permanent upgrades early on
  if (name.includes("dire hit") || name.includes("guard spec") || name.includes("x accuracy")) {
    score -= 10;
  } else if (name.includes("lure")) {
    score -= 12;
  } else if (name.startsWith("tm")) {
    score += 4;
  } else if (name.includes("berry")) {
    score += 7;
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
      ? aliveMons.reduce((acc, p) => acc + Math.max(0, p.hp) / Math.max(1, p.getMaxHp?.() ?? p.stats?.[Stat.HP] ?? 1), 0) /
        aliveMons.length
      : 0;
  const lead = aliveMons[0];
  const leadHpRatio = lead ? Math.max(0, lead.hp) / Math.max(1, lead.getMaxHp?.() ?? 1) : 0;
  const wave = battle?.waveIndex ?? 1;
  const upcomingMajorFight = new Set([7, 9, 19, 24, 29, 39, 49, 54, 94, 144, 179, 181, 183, 185, 187, 189, 194, 199]).has(wave);
  const healThreshold = upcomingMajorFight ? 0.85 : 0.6;
  const leadThreshold = upcomingMajorFight ? 0.9 : 0.7;
  const anyLowHp = aliveMons.some(p => p.hp / Math.max(1, p.getMaxHp?.() ?? 1) < healThreshold) || leadHpRatio < leadThreshold;

  // 1 & 2. Buy Revive or Heal from Shop if needed and affordable
  if (shopPurchasesThisWave < maxShopPurchasesPerWave) {
    if (anyFainted) {
      for (let i = 0; i < Math.min(6, shopOpts.length); i++) {
        const opt = shopOpts[i];
        const name = String(opt?.type?.name ?? "").toLowerCase();
        if (opt?.type && money >= (opt.cost ?? Infinity) && (name.includes("revive") || name.includes("sacred ash"))) {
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
        const name = String(opt?.type?.name ?? "").toLowerCase();
        const isHeal =
          !name.includes("revive") &&
          (name.includes("potion") || name.includes("full restore"));
        if (opt?.type && isHeal && money >= (opt.cost ?? Infinity) && (opt.cost ?? 0) > bestHealCost) {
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
  }

  // 3. Pick the highest-scoring Free Reward
  const counts = scene.pokeballCounts ?? {};
  const totalBalls =
    (counts[PokeballType.POKEBALL] ?? 0) +
    (counts[PokeballType.GREAT_BALL] ?? 0) +
    (counts[PokeballType.ULTRA_BALL] ?? 0) +
    (counts[PokeballType.ROGUE_BALL] ?? 0);

  let bestRewardIdx = -1;
  let bestScore = -Infinity;
  for (let i = 0; i < Math.min(6, rewardOptions.length); i++) {
    const opt = rewardOptions[i];
    if (!opt?.type) continue;
    const score = scoreRewardItem(opt, anyFainted, avgHpRatio, totalBalls);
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
