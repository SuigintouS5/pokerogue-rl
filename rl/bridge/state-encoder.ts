import type { BattleScene } from "#app/battle-scene";
import { allMoves } from "#data/data-lists";
import { getTypeDamageMultiplier } from "#data/type";
import { BattleType } from "#enums/battle-type";
import { MoveCategory } from "#enums/move-category";
import { PokeballType } from "#enums/pokeball";
import { PokemonType } from "#enums/pokemon-type";
import { Stat } from "#enums/stat";
import { StatusEffect } from "#enums/status-effect";
import type { EnemyPokemon, PlayerPokemon, Pokemon } from "#field/pokemon";
import { getPlayerShopModifierTypeOptionsForWave, type ModifierTypeOption } from "#modifiers/modifier-type";
import { ACTION_COUNT, ACTION_RANGES, OBS_SHAPES, type RlObservation } from "./protocol";

const NUM_REGULAR_TYPES = 18;
const POKEBALL_TIERS: PokeballType[] = [
  PokeballType.POKEBALL,
  PokeballType.GREAT_BALL,
  PokeballType.ULTRA_BALL,
  PokeballType.ROGUE_BALL,
  PokeballType.MASTER_BALL,
];
const POKEBALL_NAMES = ["Poké Ball", "Great Ball", "Ultra Ball", "Rogue Ball", "Master Ball"];

function clamp(v: number, lo = -1, hi = 1): number {
  if (!Number.isFinite(v)) {
    return 0;
  }
  return Math.max(lo, Math.min(hi, v));
}

function computeEffectiveness(attackType: PokemonType, defender: Pokemon | undefined): number {
  if (!defender || defender.isFainted()) {
    return 1;
  }
  if (attackType < 0 || attackType >= NUM_REGULAR_TYPES) {
    return 1;
  }
  const defTypes = defender.getTypes?.() ?? [];
  let mult = 1;
  for (const t of defTypes) {
    if (t >= 0 && t < NUM_REGULAR_TYPES) {
      mult *= getTypeDamageMultiplier(attackType, t);
    }
  }
  return mult;
}

function encodeTypes(mon: Pokemon | undefined): number[] {
  const vec = new Array<number>(NUM_REGULAR_TYPES).fill(0);
  if (!mon) {
    return vec;
  }
  const types = mon.getTypes?.() ?? [];
  for (const t of types) {
    if (t >= 0 && t < NUM_REGULAR_TYPES) {
      vec[t] = 1;
    }
  }
  return vec;
}

function encodeStatus(mon: Pokemon | undefined): number[] {
  // 6 flags: POISON/TOXIC, PARALYSIS, SLEEP, FREEZE, BURN, ANY_STATUS
  const vec = [0, 0, 0, 0, 0, 0];
  const effect = mon?.status?.effect ?? StatusEffect.NONE;
  if (effect === StatusEffect.POISON || effect === StatusEffect.TOXIC) vec[0] = 1;
  else if (effect === StatusEffect.PARALYSIS) vec[1] = 1;
  else if (effect === StatusEffect.SLEEP) vec[2] = 1;
  else if (effect === StatusEffect.FREEZE) vec[3] = 1;
  else if (effect === StatusEffect.BURN) vec[4] = 1;
  if (effect !== StatusEffect.NONE && effect !== StatusEffect.FAINT) vec[5] = 1;
  return vec;
}

function encodeStatStages(mon: Pokemon | undefined): number[] {
  // 7 stages: ATK, DEF, SPATK, SPDEF, SPD, ACC, EVA normalized to [-1, 1]
  const stages = (mon as any)?.summonData?.statStages as number[] | undefined;
  if (!stages) {
    return [0, 0, 0, 0, 0, 0, 0];
  }
  return [
    clamp((stages[Stat.ATK] ?? 0) / 6),
    clamp((stages[Stat.DEF] ?? 0) / 6),
    clamp((stages[Stat.SPATK] ?? 0) / 6),
    clamp((stages[Stat.SPDEF] ?? 0) / 6),
    clamp((stages[Stat.SPD] ?? 0) / 6),
    clamp((stages[Stat.ACC] ?? 0) / 6),
    clamp((stages[Stat.EVA] ?? 0) / 6),
  ];
}

function encodePermanentStats(mon: Pokemon | undefined): number[] {
  const stats = mon?.stats;
  if (!stats || stats.length < 6) {
    return [0, 0, 0, 0, 0, 0];
  }
  return [
    clamp(stats[Stat.HP] / 500, 0, 2),
    clamp(stats[Stat.ATK] / 500, 0, 2),
    clamp(stats[Stat.DEF] / 500, 0, 2),
    clamp(stats[Stat.SPATK] / 500, 0, 2),
    clamp(stats[Stat.SPDEF] / 500, 0, 2),
    clamp(stats[Stat.SPD] / 500, 0, 2),
  ];
}

function encodePlayerActiveSlot(mon: PlayerPokemon | undefined, isActing: boolean): number[] {
  // 40 floats: present(1), hp%(1), level(1), types(18), stages(7), status(6), stats(6) -> wait: 1+1+1+18+7+6+6 = 40!
  if (!mon || mon.isFainted()) {
    return new Array<number>(40).fill(0);
  }
  const maxHp = Math.max(1, mon.getMaxHp?.() ?? mon.stats?.[Stat.HP] ?? 1);
  return [
    isActing ? 1 : 0.5,
    clamp(mon.hp / maxHp, 0, 1),
    clamp((mon.level ?? 1) / 200, 0, 1.5),
    ...encodeTypes(mon),
    ...encodeStatStages(mon),
    ...encodeStatus(mon),
    ...encodePermanentStats(mon),
  ];
}

function encodeEnemyActiveSlot(mon: EnemyPokemon | undefined, player0: PlayerPokemon | undefined): number[] {
  // 64 floats: 40 base (with isBoss in slot 0 as 1.0 or 0.5) + 4 moves * 6 = 64
  if (!mon || mon.isFainted()) {
    return new Array<number>(64).fill(0);
  }
  const maxHp = Math.max(1, mon.getMaxHp?.() ?? mon.stats?.[Stat.HP] ?? 1);
  const isBoss = (mon as any).isBoss?.() ? 1 : 0.5;
  const base = [
    isBoss,
    clamp(mon.hp / maxHp, 0, 1),
    clamp((mon.level ?? 1) / 200, 0, 1.5),
    ...encodeTypes(mon),
    ...encodeStatStages(mon),
    ...encodeStatus(mon),
    ...encodePermanentStats(mon),
  ];

  // Omniscient: encode enemy's actual 4 moves
  const moveFeats: number[] = [];
  const moveset = mon.getMoveset?.() ?? [];
  for (let i = 0; i < 4; i++) {
    const pm = moveset[i];
    const move = pm?.getMove?.();
    if (!pm || !move) {
      moveFeats.push(0, 0, 0, 0, 0, 0);
      continue;
    }
    const eff = move.category === MoveCategory.STATUS ? 0 : computeEffectiveness(move.type, player0);
    moveFeats.push(
      1,
      clamp((move.power ?? 0) / 200, 0, 1.5),
      move.category === MoveCategory.PHYSICAL ? 1 : 0,
      move.category === MoveCategory.SPECIAL ? 1 : 0,
      move.category === MoveCategory.STATUS ? 1 : 0,
      clamp(eff / 4, 0, 1),
    );
  }
  return [...base, ...moveFeats];
}

export interface EncodedStepState {
  obs: RlObservation;
  actionMask: boolean[];
  actionLabels: Record<number, string>;
}

export interface DecisionContext {
  phaseName: string;
  fieldIndex: number;
  battleSteps: number;
  maxWave: number;
  rewardOptions?: ModifierTypeOption[];
  shopOptions?: Array<{ type: any; cost: number }>;
  rerollCost?: number;
  learnMoveId?: number;
  learnMovePokemon?: PlayerPokemon;
  isModalSwitch?: boolean;
}

export function encodeState(scene: BattleScene, ctx: DecisionContext): EncodedStepState {
  const playerField = scene.getPlayerField?.() ?? [];
  const enemyField = scene.getEnemyField?.() ?? [];
  const party = scene.getPlayerParty?.() ?? [];
  const battle = scene.currentBattle;

  const actingMon = playerField[ctx.fieldIndex] ?? playerField[0];
  const enemy0 = enemyField[0];
  const enemy1 = enemyField[1];

  // 1. Phase one-hot (5)
  const phaseVec = [
    ctx.phaseName === "CommandPhase" ? 1 : 0,
    ctx.phaseName === "SwitchPhase" ? 1 : 0,
    ctx.phaseName === "CheckSwitchPhase" ? 1 : 0,
    ctx.phaseName === "SelectModifierPhase" ? 1 : 0,
    ctx.phaseName === "LearnMovePhase" ? 1 : 0,
  ];

  // 2. Active player (2 * 40 = 80) & active enemy (2 * 64 = 128)
  const playerActiveVec = [
    ...encodePlayerActiveSlot(playerField[0], ctx.fieldIndex === 0),
    ...encodePlayerActiveSlot(playerField[1], ctx.fieldIndex === 1),
  ];
  const enemyActiveVec = [
    ...encodeEnemyActiveSlot(enemy0, actingMon),
    ...encodeEnemyActiveSlot(enemy1, actingMon),
  ];

  // 3. Player moves (4 * 11 = 44)
  const movesVec: number[] = [];
  const actingMoves = actingMon?.getMoveset?.() ?? [];
  const actingTypes = actingMon?.getTypes?.() ?? [];
  const usableFlags: boolean[] = [false, false, false, false];
  for (let i = 0; i < 4; i++) {
    const pm = actingMoves[i];
    const move = pm?.getMove?.();
    if (!pm || !move) {
      movesVec.push(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
      continue;
    }
    let isUsable = false;
    try {
      isUsable = actingMon.trySelectMove(i)[0];
    } catch {
      isUsable = true;
    }
    usableFlags[i] = isUsable;
    const maxPp = Math.max(1, pm.getMovePp?.() ?? move.pp ?? 1);
    const curPp = Math.max(0, maxPp - (pm.ppUsed ?? 0));
    const stab = actingTypes.includes(move.type) ? 1 : 0;
    const eff0 = move.category === MoveCategory.STATUS ? 0 : computeEffectiveness(move.type, enemy0);
    const eff1 = move.category === MoveCategory.STATUS ? 0 : computeEffectiveness(move.type, enemy1);
    movesVec.push(
      1,
      isUsable ? 1 : 0,
      clamp((move.power ?? 0) / 200, 0, 1.5),
      clamp((move.accuracy > 0 ? move.accuracy : 100) / 100, 0, 1),
      clamp(curPp / maxPp, 0, 1),
      move.category === MoveCategory.PHYSICAL ? 1 : 0,
      move.category === MoveCategory.SPECIAL ? 1 : 0,
      move.category === MoveCategory.STATUS ? 1 : 0,
      stab,
      clamp(eff0 / 4, 0, 1),
      clamp(eff1 / 4, 0, 1),
    );
  }

  // 4. Party (6 * 23 = 138)
  const partyVec: number[] = [];
  for (let i = 0; i < 6; i++) {
    const mon = party[i];
    if (!mon) {
      partyVec.push(...new Array<number>(23).fill(0));
      continue;
    }
    const maxHp = Math.max(1, mon.getMaxHp?.() ?? mon.stats?.[Stat.HP] ?? 1);
    const alive = !mon.isFainted();
    const onField = mon.isOnField?.() ? 1 : 0;
    partyVec.push(
      1,
      alive ? 1 : 0,
      onField,
      clamp(mon.hp / maxHp, 0, 1),
      clamp((mon.level ?? 1) / 200, 0, 1.5),
      ...encodeTypes(mon),
    );
  }

  // 5. Shop & reward items (12 * 5 = 60)
  const shopVec: number[] = [];
  const rewards = ctx.rewardOptions ?? [];
  const shopOpts =
    ctx.shopOptions ??
    (ctx.phaseName === "SelectModifierPhase" && battle
      ? getPlayerShopModifierTypeOptionsForWave(battle.waveIndex, scene.getWaveMoneyAmount?.(1) ?? 0)
      : []);
  const money = scene.money ?? 0;

  for (let i = 0; i < 6; i++) {
    const opt = rewards[i];
    if (!opt?.type) {
      shopVec.push(0, 0, 0, 0, 0);
    } else {
      const name = String(opt.type.name ?? "").toLowerCase();
      const isHeal = name.includes("potion") || name.includes("revive") || name.includes("ether") ? 1 : 0;
      shopVec.push(1, 1, 1, 0, isHeal);
    }
  }
  for (let i = 0; i < 6; i++) {
    const opt = shopOpts[i];
    if (!opt?.type) {
      shopVec.push(0, 0, 0, 0, 0);
    } else {
      const cost = opt.cost ?? 0;
      const affordable = money >= cost ? 1 : 0;
      const name = String(opt.type.name ?? "").toLowerCase();
      const isHeal = name.includes("potion") || name.includes("revive") || name.includes("ether") ? 1 : 0;
      shopVec.push(1, 0, affordable, clamp(Math.log1p(Math.max(0, cost)) / 15, 0, 1), isHeal);
    }
  }

  // 6. Learn move (10)
  const learnVec = new Array<number>(OBS_SHAPES.learn_move).fill(0);
  if (ctx.phaseName === "LearnMovePhase" && ctx.learnMoveId !== undefined) {
    const lm = allMoves[ctx.learnMoveId];
    if (lm) {
      const learnerTypes = ctx.learnMovePokemon?.getTypes?.() ?? [];
      learnVec[0] = 1;
      learnVec[1] = clamp((lm.power ?? 0) / 200, 0, 1.5);
      learnVec[2] = clamp((lm.accuracy > 0 ? lm.accuracy : 100) / 100, 0, 1);
      learnVec[3] = lm.category === MoveCategory.PHYSICAL ? 1 : 0;
      learnVec[4] = lm.category === MoveCategory.SPECIAL ? 1 : 0;
      learnVec[5] = lm.category === MoveCategory.STATUS ? 1 : 0;
      learnVec[6] = clamp((lm.priority ?? 0) / 5, -1, 1);
      learnVec[7] = learnerTypes.includes(lm.type) ? 1 : 0;
      learnVec[8] = lm.category === MoveCategory.STATUS ? 0 : clamp(computeEffectiveness(lm.type, enemy0) / 4, 0, 1);
      learnVec[9] = lm.type >= 0 ? clamp(lm.type / NUM_REGULAR_TYPES, 0, 1) : 0;
    }
  }

  // 7. Global features (16)
  const pokeballCounts = scene.pokeballCounts ?? {};
  const aliveCount = party.filter(p => p && !p.isFainted()).length;
  const wave = battle?.waveIndex ?? 1;
  const isTrainer = battle?.battleType === BattleType.TRAINER ? 1 : 0;
  const isDouble = battle?.double ? 1 : 0;
  const isBoss = enemyField.some(e => e && !e.isFainted() && (e as any).isBoss?.()) ? 1 : 0;
  const weatherType = (scene.arena?.weather?.weatherType as number | undefined) ?? 0;
  const terrainType = (scene.arena?.terrain?.terrainType as number | undefined) ?? 0;

  const globalVec = [
    clamp(wave / 200, 0, 1.5),
    clamp(Math.log1p(Math.max(0, money)) / 15, 0, 1.5),
    isTrainer,
    isDouble,
    isBoss,
    clamp(weatherType / 10, 0, 1),
    clamp(terrainType / 5, 0, 1),
    clamp((pokeballCounts[PokeballType.POKEBALL] ?? 0) / 20, 0, 1),
    clamp((pokeballCounts[PokeballType.GREAT_BALL] ?? 0) / 20, 0, 1),
    clamp((pokeballCounts[PokeballType.ULTRA_BALL] ?? 0) / 20, 0, 1),
    clamp((pokeballCounts[PokeballType.ROGUE_BALL] ?? 0) / 20, 0, 1),
    clamp((pokeballCounts[PokeballType.MASTER_BALL] ?? 0) / 5, 0, 1),
    clamp(party.length / 6, 0, 1),
    clamp(aliveCount / 6, 0, 1),
    clamp(ctx.battleSteps / 60, 0, 2),
    clamp(ctx.maxWave / 200, 0, 1),
  ];

  // 8. Action Mask (45) + Labels
  const actionMask = new Array<boolean>(ACTION_COUNT).fill(false);
  const actionLabels: Record<number, string> = {};

  if (ctx.phaseName === "CommandPhase") {
    const enemy0Alive = Boolean(enemy0 && !enemy0.isFainted());
    const enemy1Alive = Boolean(battle?.double && enemy1 && !enemy1.isFainted());
    let anyMoveUsable = false;

    for (let i = 0; i < 4; i++) {
      const moveName = actingMoves[i]?.getMove?.()?.name ?? `Move ${i + 1}`;
      if (usableFlags[i]) {
        anyMoveUsable = true;
        if (enemy0Alive || !enemy1Alive) {
          actionMask[ACTION_RANGES.MOVE_T0_START + i] = true;
          actionLabels[ACTION_RANGES.MOVE_T0_START + i] = enemy1Alive ? `${moveName} → Địch 1` : moveName;
        }
        if (enemy1Alive) {
          actionMask[ACTION_RANGES.MOVE_T1_START + i] = true;
          actionLabels[ACTION_RANGES.MOVE_T1_START + i] = `${moveName} → Địch 2`;
        }
      }
    }
    // Struggle fallback if all 4 moves are unusable
    if (!anyMoveUsable) {
      actionMask[ACTION_RANGES.MOVE_T0_START] = true;
      actionLabels[ACTION_RANGES.MOVE_T0_START] = "Struggle";
    }

    // Switching
    const canSwitch = actingMon?.canSwitch?.() ?? true;
    const battlerCount = battle?.getBattlerCount?.() ?? 1;
    if (canSwitch) {
      for (let i = battlerCount; i < party.length && i < 6; i++) {
        const mon = party[i];
        if (mon && !mon.isFainted() && !mon.isOnField?.()) {
          actionMask[ACTION_RANGES.SWITCH_START + i] = true;
          actionLabels[ACTION_RANGES.SWITCH_START + i] = `Đổi → ${mon.name ?? `Slot ${i + 1}`}`;
        }
      }
    }

    // Pokeballs (wild battles only, single alive enemy — PokéRogue disallows balls when 2 enemies are active)
    const aliveEnemyCount = (enemy0Alive ? 1 : 0) + (enemy1Alive ? 1 : 0);
    const canThrowBall = battle?.battleType === BattleType.WILD && ctx.fieldIndex === 0 && aliveEnemyCount === 1;
    if (canThrowBall) {
      for (let b = 0; b < POKEBALL_TIERS.length; b++) {
        const count = pokeballCounts[POKEBALL_TIERS[b]] ?? 0;
        if (count > 0) {
          if (enemy0Alive && (enemy0 as any).isCatchable?.() !== false) {
            actionMask[ACTION_RANGES.BALL_T0_START + b] = true;
            actionLabels[ACTION_RANGES.BALL_T0_START + b] = `Ném ${POKEBALL_NAMES[b]} → Địch 1`;
          }
          if (enemy1Alive && (enemy1 as any).isCatchable?.() !== false) {
            actionMask[ACTION_RANGES.BALL_T1_START + b] = true;
            actionLabels[ACTION_RANGES.BALL_T1_START + b] = `Ném ${POKEBALL_NAMES[b]} → Địch 2`;
          }
        }
      }
    }

    // Run is intentionally masked out in Classic mode: fleeing wild battles skips EXP, money, and shop rewards.
  } else if (ctx.phaseName === "SwitchPhase") {
    const battlerCount = battle?.getBattlerCount?.() ?? 1;
    for (let i = battlerCount; i < party.length && i < 6; i++) {
      const mon = party[i];
      if (mon && !mon.isFainted() && !mon.isOnField?.()) {
        actionMask[ACTION_RANGES.SWITCH_START + i] = true;
        actionLabels[ACTION_RANGES.SWITCH_START + i] = `Tung ${mon.name ?? `Slot ${i + 1}`}`;
      }
    }
    if (!ctx.isModalSwitch) {
      actionMask[ACTION_RANGES.NO_SWITCH] = true;
      actionLabels[ACTION_RANGES.NO_SWITCH] = "Giữ nguyên";
    }
  } else if (ctx.phaseName === "CheckSwitchPhase") {
    const battlerCount = battle?.getBattlerCount?.() ?? 1;
    for (let i = battlerCount; i < party.length && i < 6; i++) {
      const mon = party[i];
      if (mon && !mon.isFainted() && !mon.isOnField?.()) {
        actionMask[ACTION_RANGES.SWITCH_START + i] = true;
        actionLabels[ACTION_RANGES.SWITCH_START + i] = `Đổi → ${mon.name ?? `Slot ${i + 1}`}`;
      }
    }
    actionMask[ACTION_RANGES.NO_SWITCH] = true;
    actionLabels[ACTION_RANGES.NO_SWITCH] = "Giữ nguyên";
  } else if (ctx.phaseName === "SelectModifierPhase") {
    let hasFreeReward = false;
    for (let i = 0; i < Math.min(6, rewards.length); i++) {
      if (rewards[i]?.type) {
        hasFreeReward = true;
        actionMask[ACTION_RANGES.REWARD_START + i] = true;
        actionLabels[ACTION_RANGES.REWARD_START + i] = `Thưởng: ${rewards[i].type.name}`;
      }
    }
    for (let i = 0; i < Math.min(6, shopOpts.length); i++) {
      const opt = shopOpts[i];
      if (opt?.type && money >= (opt.cost ?? 0)) {
        actionMask[ACTION_RANGES.SHOP_START + i] = true;
        actionLabels[ACTION_RANGES.SHOP_START + i] = `Mua: ${opt.type.name} (${opt.cost}₽)`;
      }
    }
    if (ctx.rerollCost !== undefined && ctx.rerollCost >= 0 && money >= ctx.rerollCost) {
      actionMask[ACTION_RANGES.REROLL] = true;
      actionLabels[ACTION_RANGES.REROLL] = `Reroll (${ctx.rerollCost}₽)`;
    }
    // Never skip free post-wave rewards; only allow SKIP_SHOP if no free reward is available
    if (!hasFreeReward) {
      actionMask[ACTION_RANGES.SKIP_SHOP] = true;
      actionLabels[ACTION_RANGES.SKIP_SHOP] = "Bỏ qua Shop";
    }
  } else if (ctx.phaseName === "LearnMovePhase") {
    const learnerMoves = ctx.learnMovePokemon?.getMoveset?.() ?? [];
    const newMoveName = ctx.learnMoveId !== undefined ? (allMoves[ctx.learnMoveId]?.name ?? "Chiêu mới") : "Chiêu mới";
    for (let i = 0; i < Math.min(4, learnerMoves.length); i++) {
      actionMask[ACTION_RANGES.LEARN_REPLACE_START + i] = true;
      const oldName = learnerMoves[i]?.getMove?.()?.name ?? `Move ${i + 1}`;
      actionLabels[ACTION_RANGES.LEARN_REPLACE_START + i] = `Học ${newMoveName} (quên ${oldName})`;
    }
    actionMask[ACTION_RANGES.LEARN_SKIP] = true;
    actionLabels[ACTION_RANGES.LEARN_SKIP] = `Không học ${newMoveName}`;
  }

  // Safety guarantee: at least one action must always be valid
  if (!actionMask.some(Boolean)) {
    actionMask[0] = true;
    actionLabels[0] = "Fallback";
  }

  return {
    obs: {
      phase: phaseVec,
      player_active: playerActiveVec,
      enemy_active: enemyActiveVec,
      player_moves: movesVec,
      party: partyVec,
      shop: shopVec,
      learn_move: learnVec,
      global: globalVec,
    },
    actionMask,
    actionLabels,
  };
}
