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
import { runAlphaBetaSearch } from "./alphabeta-search";
import { ACTION_RANGES, type RlInferenceResponse } from "./protocol";

const NUM_REGULAR_TYPES = 18;
const POKEBALL_TIERS: PokeballType[] = [
  PokeballType.POKEBALL,
  PokeballType.GREAT_BALL,
  PokeballType.ULTRA_BALL,
  PokeballType.ROGUE_BALL,
  PokeballType.MASTER_BALL,
];
const POKEBALL_NAMES = ["Poké Ball", "Great Ball", "Ultra Ball", "Rogue Ball", "Master Ball"];

const HEAL_MOVES = new Set([
  "recover", "roost", "synthesis", "moonlight", "morning sun", "slack off",
  "soft-boiled", "milk drink", "shore up", "rest", "strength sap", "wish",
]);

const BOSS_DOT_MOVES = new Set(["leech seed", "salt cure", "curse", "toxic", "will-o-wisp"]);

const SETUP_MOVES = new Set([
  "swords dance", "dragon dance", "quiver dance", "nasty plot", "calm mind",
  "shell smash", "bulk up", "coil", "shift gear", "tail glow", "victory dance",
  "torch song", "belly drum",
]);

const SLEEP_MOVES = new Set(["spore", "sleep powder", "hypnosis", "yawn", "dark void", "sing"]);

function getStageMultiplier(stage: number): number {
  const s = Math.max(-6, Math.min(6, stage || 0));
  return s >= 0 ? (2 + s) / 2 : 2 / (2 - s);
}

function getEffectiveStatValue(mon: Pokemon, stat: Stat): number {
  const base = Math.max(1, mon.stats?.[stat] ?? 10);
  const stages = (mon as any)?.summonData?.statStages as number[] | undefined;
  let val = base * getStageMultiplier(stages?.[stat] ?? 0);
  if (stat === Stat.SPD && mon.status?.effect === StatusEffect.PARALYSIS) {
    val *= 0.5;
  }
  if (stat === Stat.ATK && mon.status?.effect === StatusEffect.BURN) {
    val *= 0.5;
  }
  return Math.max(1, val);
}

function getEffectiveness(attackType: PokemonType, defender: Pokemon | undefined): number {
  if (!defender || defender.isFainted() || attackType < 0 || attackType >= NUM_REGULAR_TYPES) {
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

/**
 * Estimate damage as a fraction of defender's CURRENT HP (1.0+ = OHKO on remaining HP)
 * and as a fraction of defender's MAX HP.
 */
function estimateMoveDamage(
  attacker: Pokemon,
  move: any,
  defender: Pokemon,
): { dmgRaw: number; ratioCurrentHp: number; ratioMaxHp: number; eff: number; stab: boolean; acc: number } {
  if (!move || move.category === MoveCategory.STATUS || (move.power ?? 0) <= 0) {
    return { dmgRaw: 0, ratioCurrentHp: 0, ratioMaxHp: 0, eff: 1, stab: false, acc: 1 };
  }
  const eff = getEffectiveness(move.type, defender);
  if (eff <= 0) {
    return { dmgRaw: 0, ratioCurrentHp: 0, ratioMaxHp: 0, eff: 0, stab: false, acc: 1 };
  }

  const level = attacker.level ?? 5;
  const isPhys = move.category === MoveCategory.PHYSICAL;
  const atk = getEffectiveStatValue(attacker, isPhys ? Stat.ATK : Stat.SPATK);
  const def = getEffectiveStatValue(defender, isPhys ? Stat.DEF : Stat.SPDEF);
  const atkTypes = attacker.getTypes?.() ?? [];
  const stab = atkTypes.includes(move.type);

  // Conservative roll (0.90x average-low roll so OHKO calls are reliable, not 50/50 coinflips!)
  const baseDmg = (((2 * level) / 5 + 2) * (move.power ?? 0) * (atk / def)) / 50 + 2;
  const dmgRaw = baseDmg * (stab ? 1.5 : 1.0) * eff * 0.9;

  const curHp = Math.max(1, defender.hp);
  const maxHp = Math.max(1, defender.getMaxHp?.() ?? defender.stats?.[Stat.HP] ?? 1);
  const acc = move.accuracy > 0 ? Math.min(1, move.accuracy / 100) : 1.0;

  return {
    dmgRaw,
    ratioCurrentHp: dmgRaw / curHp,
    ratioMaxHp: dmgRaw / maxHp,
    eff,
    stab,
    acc,
  };
}

/**
 * Estimate the worst single-turn damage ratio (of player's CURRENT HP) the enemy can deal to `target`.
 */
function estimateEnemyMaxThreat(enemy: EnemyPokemon | undefined, target: PlayerPokemon): {
  maxRatioCurHp: number;
  maxRatioMaxHp: number;
  enemySpeed: number;
  enemyHasPriority: boolean;
} {
  if (!enemy || enemy.isFainted()) {
    return { maxRatioCurHp: 0, maxRatioMaxHp: 0, enemySpeed: 0, enemyHasPriority: false };
  }
  let maxRatioCurHp = 0;
  let maxRatioMaxHp = 0;
  let enemyHasPriority = false;

  for (const pm of enemy.getMoveset?.() ?? []) {
    const mv = pm?.getMove?.();
    if (!mv) continue;
    const est = estimateMoveDamage(enemy, mv, target);
    const expectedCur = est.ratioCurrentHp * est.acc;
    const expectedMax = est.ratioMaxHp * est.acc;
    if (expectedCur > maxRatioCurHp) maxRatioCurHp = expectedCur;
    if (expectedMax > maxRatioMaxHp) maxRatioMaxHp = expectedMax;
    if ((mv.priority ?? 0) > 0 && est.ratioCurrentHp > 0.2) {
      enemyHasPriority = true;
    }
  }

  return {
    maxRatioCurHp,
    maxRatioMaxHp,
    enemySpeed: getEffectiveStatValue(enemy, Stat.SPD),
    enemyHasPriority,
  };
}

/**
 * Score how well a PlayerPokemon matches up against the active enemies (used for both switching and SwitchPhase).
 */
function evaluateMonMatchup(mon: PlayerPokemon, enemies: EnemyPokemon[], includeSwitchInHit: boolean): number {
  const aliveEnemies = enemies.filter(e => e && !e.isFainted());
  if (aliveEnemies.length === 0) return 0;

  const myHpRatio = Math.max(0, mon.hp) / Math.max(1, mon.getMaxHp?.() ?? 1);
  const mySpeed = getEffectiveStatValue(mon, Stat.SPD);

  let totalEnemyThreat = 0;
  let bestOffenseScore = -50;

  for (const enemy of aliveEnemies) {
    const threat = estimateEnemyMaxThreat(enemy, mon);
    totalEnemyThreat += threat.maxRatioCurHp;
  }

  // If switching in, we take 1 free enemy turn; reject switching into a >65% HP nuke
  if (includeSwitchInHit && totalEnemyThreat >= 0.65) {
    return -180;
  }

  const primaryEnemy = aliveEnemies[0];
  const primaryThreat = estimateEnemyMaxThreat(primaryEnemy, mon);

  for (let i = 0; i < (mon.getMoveset?.()?.length ?? 0); i++) {
    const pm = mon.getMoveset()[i];
    const mv = pm?.getMove?.();
    if (!mv || mv.category === MoveCategory.STATUS || (mv.power ?? 0) <= 0) continue;
    const est = estimateMoveDamage(mon, mv, primaryEnemy);
    if (est.dmgRaw <= 0) continue;

    const goesFirst = (mv.priority ?? 0) > 0 || (mySpeed >= primaryThreat.enemySpeed && !primaryThreat.enemyHasPriority);
    const turnsToKo = Math.min(8, Math.ceil(1.0 / Math.max(0.05, est.ratioCurrentHp * est.acc)));
    const hitsTaken = Math.max(0, turnsToKo - (goesFirst ? 1 : 0)) + (includeSwitchInHit ? 1 : 0);
    const hpLost = hitsTaken * totalEnemyThreat;

    let score = 0;
    if (est.ratioCurrentHp >= 1.0 && goesFirst && !includeSwitchInHit) {
      score = 195 + est.acc * 15;
    } else if (est.ratioCurrentHp >= 1.0) {
      score = 155 - hpLost * 55 + est.acc * 10;
    } else {
      score = 120 - turnsToKo * 13 - hpLost * 60 + est.eff * 12;
    }
    if (score > bestOffenseScore) bestOffenseScore = score;
  }

  // Prefer healthier mons slightly (do NOT triple-subtract switch-in threat, it's already in hitsTaken!)
  return bestOffenseScore + myHpRatio * 12;
}

/**
 * Score a move for `LearnMovePhase` (deciding whether to learn a new move and which old move to replace).
 */
function scoreMoveForLearnset(mon: PlayerPokemon, move: any, existingMoves: any[]): number {
  if (!move) return -100;
  const name = String(move.name ?? "").toLowerCase();
  const monTypes = mon.getTypes?.() ?? [];
  const stab = monTypes.includes(move.type) ? 1.45 : 1.0;
  const acc = move.accuracy > 0 ? Math.min(1, move.accuracy / 100) : 1.0;

  if (move.category === MoveCategory.STATUS) {
    if (SETUP_MOVES.has(name)) return 95;
    if (BOSS_DOT_MOVES.has(name)) return 90;
    if (HEAL_MOVES.has(name)) return 88;
    if (SLEEP_MOVES.has(name)) return 85;
    if (name === "stealth rock" || name === "spikes" || name === "thunder wave" || name === "glare") return 65;
    // Growl, Tail Whip, Leer, Sand Attack, etc. are low value
    return 15;
  }

  // Damaging move: compare against Pokemon's Atk vs SpAtk bias!
  const atk = mon.stats?.[Stat.ATK] ?? 10;
  const spatk = mon.stats?.[Stat.SPATK] ?? 10;
  const statFit =
    move.category === MoveCategory.PHYSICAL
      ? atk / Math.max(1, (atk + spatk) / 2)
      : spatk / Math.max(1, (atk + spatk) / 2);

  const power = move.power ?? 0;
  const priorityBonus = (move.priority ?? 0) > 0 ? 18 : 0;
  // Reward type coverage (slight penalty if another move already has the exact same type & higher power)
  const duplicateTypePenalty = existingMoves.some(
    em => em && em !== move && em.category !== MoveCategory.STATUS && em.type === move.type && (em.power ?? 0) >= power,
  )
    ? -15
    : 0;

  return power * stab * acc * Math.max(0.65, Math.min(1.35, statFit)) + priorityBonus + duplicateTypePenalty;
}

/**
 * Main Tactical Lookahead Planner:
 * Returns exact optimal action + Top-3 scored candidates (formatted identically to `RlInferenceResponse`
 * so the Browser HUD Overlay renders it seamlessly!).
 */
export function planOptimalAction(scene: BattleScene, phaseName: string, fieldIndex = 0): RlInferenceResponse {
  const party = scene.getPlayerParty?.() ?? [];
  const playerField = scene.getPlayerField?.() ?? [];
  const enemyField = scene.getEnemyField?.() ?? [];
  const battle = scene.currentBattle;
  const candidates: Array<{ action: number; score: number; label: string }> = [];

  if (phaseName === "CommandPhase") {
    const actingMon = playerField[fieldIndex] ?? playerField[0];
    const enemy0 = enemyField[0];
    const enemy1 = enemyField[1];
    const enemy0Alive = Boolean(enemy0 && !enemy0.isFainted());
    const enemy1Alive = Boolean(battle?.double && enemy1 && !enemy1.isFainted());
    const aliveEnemies = [enemy0, enemy1].filter((e): e is EnemyPokemon => Boolean(e && !e.isFainted()));

    if (actingMon && aliveEnemies.length > 0) {
      // Stockfish-style Multi-Turn Alpha-Beta Pruning Search for all 1v1 Single Battles (Wild, Trainer, Rival, Boss)
      if (!battle?.double && aliveEnemies.length === 1) {
        const target = aliveEnemies[0];
        const targetHpRatio = Math.max(0, target.hp) / Math.max(1, target.getMaxHp?.() ?? 1);
        const isBoss = Boolean((target as any).isBoss?.());
        const isCatchable = (target as any).isCatchable?.() !== false;
        const counts = scene.pokeballCounts ?? {};

        // Check immediate high-value catch before searching combat
        if (battle?.battleType === BattleType.WILD && fieldIndex === 0 && isCatchable) {
          if ((counts[PokeballType.MASTER_BALL] ?? 0) > 0 && isBoss && (battle?.waveIndex ?? 1) >= 100) {
            return {
              action: ACTION_RANGES.BALL_T0_START + 4,
              value: 99.9,
              top_actions: [{ action: ACTION_RANGES.BALL_T0_START + 4, prob: 1, label: "Ném Master Ball [BOSS]" }],
            };
          }
          if (party.length < 6 && targetHpRatio <= 0.35 && !isBoss) {
            for (let b = 3; b >= 0; b--) {
              if ((counts[POKEBALL_TIERS[b]] ?? 0) > 0) {
                return {
                  action: ACTION_RANGES.BALL_T0_START + b,
                  value: 15.0,
                  top_actions: [
                    { action: ACTION_RANGES.BALL_T0_START + b, prob: 1, label: `Ném ${POKEBALL_NAMES[b]} [Catch]` },
                  ],
                };
              }
            }
          }
        }

        const canSwitch = actingMon.canSwitch?.() ?? true;
        const ab = runAlphaBetaSearch(scene, canSwitch, 3, 20, 3500);
        if (ab && ab.candidates.length > 0) {
          const top3 = ab.candidates.slice(0, 3);
          const maxS = top3[0].score;
          const exps = top3.map(c => Math.exp(Math.max(-20, (c.score - maxS) / 150)));
          const sumExp = exps.reduce((a, b) => a + b, 0) || 1;
          const statsTag = ` (d${ab.depthReached}·${ab.prunes}✂)`;
          return {
            action: ab.bestAction,
            value: Math.round(ab.bestScore) / 100,
            top_actions: top3.map((c, idx) => ({
              action: c.action,
              prob: Math.round((exps[idx] / sumExp) * 1000) / 1000,
              label: idx === 0 ? `${c.label}${statsTag}` : c.label,
            })),
          };
        }
      }

      const mySpeed = getEffectiveStatValue(actingMon, Stat.SPD);
      const myHpRatio = Math.max(0, actingMon.hp) / Math.max(1, actingMon.getMaxHp?.() ?? 1);
      const actingMoves = actingMon.getMoveset?.() ?? [];

      // Total incoming threat from all alive enemies
      let totalThreatCurHp = 0;
      for (const e of aliveEnemies) {
        totalThreatCurHp += estimateEnemyMaxThreat(e, actingMon).maxRatioCurHp;
      }

      // 1. Score all usable moves against each alive target
      let anyMoveUsable = false;
      const targetsToEval: Array<{ target: EnemyPokemon; baseOffset: number; tag: string }> = [];
      if (enemy0Alive) targetsToEval.push({ target: enemy0!, baseOffset: ACTION_RANGES.MOVE_T0_START, tag: enemy1Alive ? " → Địch 1" : "" });
      if (enemy1Alive) targetsToEval.push({ target: enemy1!, baseOffset: ACTION_RANGES.MOVE_T1_START, tag: " → Địch 2" });

      for (let i = 0; i < Math.min(4, actingMoves.length); i++) {
        const pm = actingMoves[i];
        const move = pm?.getMove?.();
        if (!pm || !move) continue;
        let isUsable = false;
        try {
          isUsable = actingMon.trySelectMove(i)[0];
        } catch {
          isUsable = true;
        }
        if (!isUsable) continue;
        anyMoveUsable = true;

        const maxPp = Math.max(1, pm.getMovePp?.() ?? move.pp ?? 1);
        const curPp = Math.max(0, maxPp - (pm.ppUsed ?? 0));
        const ppRatio = curPp / maxPp;
        const moveName = String(move.name ?? `Move ${i + 1}`);
        const lowerName = moveName.toLowerCase();

        for (const { target, baseOffset, tag } of targetsToEval) {
          const threat = estimateEnemyMaxThreat(target, actingMon);
          const goesFirst = (move.priority ?? 0) > 0 || (mySpeed >= threat.enemySpeed && !threat.enemyHasPriority);

          if (move.category === MoveCategory.STATUS) {
            let statusScore = -35; // default discourage useless status spam (Growl/Tail Whip)
            const isBoss = Boolean((target as any).isBoss?.());
            if (HEAL_MOVES.has(lowerName)) {
              statusScore = myHpRatio < 0.45 && totalThreatCurHp < 0.55 ? 85 : -40;
            } else if (BOSS_DOT_MOVES.has(lowerName) && (isBoss || target.hp / Math.max(1, target.getMaxHp?.() ?? 1) > 0.6)) {
              statusScore = isBoss ? 88 : 15;
            } else if (SLEEP_MOVES.has(lowerName) && !target.status?.effect) {
              statusScore = isBoss ? 82 : 25;
            } else if (SETUP_MOVES.has(lowerName) && myHpRatio > 0.7 && totalThreatCurHp < 0.35) {
              statusScore = isBoss ? 80 : 35;
            }
            candidates.push({
              action: baseOffset + i,
              score: statusScore,
              label: `${moveName}${tag}`,
            });
            continue;
          }

          const est = estimateMoveDamage(actingMon, move, target);
          if (est.dmgRaw <= 0) {
            // Immune (0x)
            candidates.push({
              action: baseOffset + i,
              score: -150,
              label: `${moveName}${tag} (0x)`,
            });
            continue;
          }

          const isReliableOhko = est.ratioCurrentHp >= 1.0;
          const expectedPct = Math.min(100, Math.round(est.ratioCurrentHp * 100));
          const turnsToKo = Math.min(10, Math.ceil(1.0 / Math.max(0.05, est.ratioCurrentHp * est.acc)));
          const hitsTaken = Math.max(0, turnsToKo - (goesFirst ? 1 : 0));
          const expectedHpLoss = hitsTaken * totalThreatCurHp;

          let score: number;
          if (isReliableOhko && goesFirst) {
            // BEST POSSIBLE OUTCOME: 0 HP lost, 1 turn!
            // Tie-break: strongly prefer 100% accuracy AND higher remaining PP (conserve low-PP nukes!)
            score = 200 + est.acc * 30 + ppRatio * 12 + Math.min(curPp, 25) * 0.4;
          } else if (isReliableOhko) {
            // OHKO going second: take 1 hit, finish in 1 turn
            score = 155 - totalThreatCurHp * 45 + est.acc * 25 + ppRatio * 8;
          } else {
            // Multi-turn KO: minimize turns AND expected HP loss, reward higher damage & accuracy
            score = 115 - turnsToKo * 14 - expectedHpLoss * 65 + Math.min(est.ratioCurrentHp, 1.0) * 35 + est.acc * 12 + ppRatio * 3;
          }

          // Bonus for finishing off an enemy in Double Battle to immediately cut incoming damage in half
          if (aliveEnemies.length > 1 && isReliableOhko) {
            score += 20;
          }

          const ohkoTag = isReliableOhko ? (goesFirst ? " [OHKO 0-DMG]" : " [OHKO]") : ` [~${expectedPct}%]`;
          candidates.push({
            action: baseOffset + i,
            score,
            label: `${moveName}${tag}${ohkoTag}`,
          });
        }
      }

      if (!anyMoveUsable) {
        candidates.push({ action: ACTION_RANGES.MOVE_T0_START, score: 0, label: "Struggle" });
      }

      // 2. Score switching to each healthy bench Pokemon (only worth it if significantly better than staying in!)
      const canSwitch = actingMon.canSwitch?.() ?? true;
      const battlerCount = battle?.getBattlerCount?.() ?? 1;
      const currentStayBest = candidates.reduce((m, c) => Math.max(m, c.score), -999);

      if (canSwitch && currentStayBest < 175) {
        for (let i = battlerCount; i < party.length && i < 6; i++) {
          const bench = party[i];
          if (!bench || bench.isFainted() || bench.isOnField?.()) continue;
          const switchScore = evaluateMonMatchup(bench, aliveEnemies, true) - 18; // switching costs momentum
          candidates.push({
            action: ACTION_RANGES.SWITCH_START + i,
            score: switchScore,
            label: `Đổi → ${bench.name ?? `Slot ${i + 1}`}`,
          });
        }
      }

      // 3. Score catching wild Pokemon (Master Ball on Boss/Legendary, or regular ball only if party < 6 & HP <= 35%)
      const canThrowBall = battle?.battleType === BattleType.WILD && fieldIndex === 0 && aliveEnemies.length === 1;
      if (canThrowBall) {
        const target = aliveEnemies[0];
        const targetHpRatio = Math.max(0, target.hp) / Math.max(1, target.getMaxHp?.() ?? 1);
        const isBoss = Boolean((target as any).isBoss?.());
        const isCatchable = (target as any).isCatchable?.() !== false;
        const counts = scene.pokeballCounts ?? {};
        const targetBase = target === enemy1 ? ACTION_RANGES.BALL_T1_START : ACTION_RANGES.BALL_T0_START;

        if (isCatchable) {
          for (let b = 0; b < POKEBALL_TIERS.length; b++) {
            const count = counts[POKEBALL_TIERS[b]] ?? 0;
            if (count <= 0) continue;
            const isMaster = POKEBALL_TIERS[b] === PokeballType.MASTER_BALL;
            if (isMaster && isBoss && (battle?.waveIndex ?? 1) >= 100) {
              candidates.push({ action: targetBase + b, score: 250, label: `Ném ${POKEBALL_NAMES[b]}` });
            } else if (!isMaster && party.length < 6 && targetHpRatio <= 0.35 && !isBoss) {
              // Catching a weakened wild mon when we still have empty team slots
              candidates.push({ action: targetBase + b, score: 130 + b * 4, label: `Ném ${POKEBALL_NAMES[b]}` });
            }
          }
        }
      }
    }
  } else if (phaseName === "SwitchPhase") {
    const battlerCount = battle?.getBattlerCount?.() ?? 1;
    const aliveEnemies = enemyField.filter((e): e is EnemyPokemon => Boolean(e && !e.isFainted()));
    for (let i = battlerCount; i < party.length && i < 6; i++) {
      const bench = party[i];
      if (!bench || bench.isFainted() || bench.isOnField?.()) continue;
      const matchup = evaluateMonMatchup(bench, aliveEnemies, false);
      candidates.push({
        action: ACTION_RANGES.SWITCH_START + i,
        score: matchup,
        label: `Tung ${bench.name ?? `Slot ${i + 1}`}`,
      });
    }
  } else if (phaseName === "LearnMovePhase") {
    const phase = scene.phaseManager.getCurrentPhase() as any;
    const moveId = phase?.moveId as number;
    const mon = phase?.getPokemon?.() as PlayerPokemon | undefined;
    const newMove = allMoves[moveId];

    if (mon && newMove) {
      const existingMoves = (mon.getMoveset?.() ?? []).map(pm => pm?.getMove?.());
      const newScore = scoreMoveForLearnset(mon, newMove, existingMoves);
      let worstIdx = -1;
      let worstScore = Infinity;
      for (let i = 0; i < Math.min(4, existingMoves.length); i++) {
        const s = scoreMoveForLearnset(mon, existingMoves[i], existingMoves);
        if (s < worstScore) {
          worstScore = s;
          worstIdx = i;
        }
      }
      if (worstIdx >= 0 && newScore > worstScore + 5) {
        const oldName = existingMoves[worstIdx]?.name ?? `Move ${worstIdx + 1}`;
        candidates.push({
          action: ACTION_RANGES.LEARN_REPLACE_START + worstIdx,
          score: newScore,
          label: `Học ${newMove.name} (quên ${oldName})`,
        });
      }
      candidates.push({
        action: ACTION_RANGES.LEARN_SKIP,
        score: worstScore + 5,
        label: `Không học ${newMove.name}`,
      });
    }
  }

  if (candidates.length === 0) {
    return {
      action: 0,
      value: 0,
      top_actions: [{ action: 0, prob: 1, label: "Fallback" }],
    };
  }

  candidates.sort((a, b) => b.score - a.score);
  const top3 = candidates.slice(0, 3);
  // Softmax over top3 scores (scaled by temperature 25) for intuitive confidence % display on HUD
  const maxS = top3[0].score;
  const exps = top3.map(c => Math.exp((c.score - maxS) / 25));
  const sumExp = exps.reduce((a, b) => a + b, 0) || 1;

  return {
    action: top3[0].action,
    value: Math.round(top3[0].score) / 10,
    top_actions: top3.map((c, idx) => ({
      action: c.action,
      prob: Math.round((exps[idx] / sumExp) * 1000) / 1000,
      label: c.label,
    })),
  };
}
