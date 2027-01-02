import type { BattleScene } from "#app/battle-scene";
import { allMoves } from "#data/data-lists";
import { getTypeDamageMultiplier } from "#data/type";
import { BattleType } from "#enums/battle-type";
import { BattlerTagType } from "#enums/battler-tag-type";
import { MoveCategory } from "#enums/move-category";
import { PokeballType } from "#enums/pokeball";
import { PokemonType } from "#enums/pokemon-type";
import { Stat } from "#enums/stat";
import { StatusEffect } from "#enums/status-effect";
import type { EnemyPokemon, PlayerPokemon, Pokemon } from "#field/pokemon";
import { runAlphaBetaSearch, runDoubleAlphaBetaSearch, runSwitchAlphaBetaSearch } from "./alphabeta-search";
import { ACTION_RANGES, type RlInferenceResponse } from "./protocol";
import { computePartyMemberKeepValue } from "./smart-shop";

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
  "recover",
  "roost",
  "synthesis",
  "moonlight",
  "morning sun",
  "slack off",
  "soft-boiled",
  "milk drink",
  "shore up",
  "strength sap",
  "wish",
]);

// True Boss-killer DoTs that work on Wave 200 Eternatus & Steel bosses (Toxic is excluded: Steel/Poison/Eternatus are immune!)
const BOSS_DOT_MOVES = new Set(["leech seed", "salt cure", "curse", "will-o-wisp"]);
const DAMAGING_BOSS_DOT_MOVES = new Set(["sappy seed", "salt cure"]);
const OHKO_MOVES = new Set(["fissure", "sheer cold", "guillotine", "horn drill", "destiny bond"]);

// Track Slot 0's chosen switch target on the current Double Battle turn so Slot 1 never switches to the same bench slot
let lastDoubleField0SwitchKey = "";
let lastDoubleField0SwitchPartyIdx = -1;

const PHYSICAL_SETUP_MOVES = new Set([
  "swords dance",
  "dragon dance",
  "bulk up",
  "coil",
  "shift gear",
  "victory dance",
  "belly drum",
  "hone claws",
  "howl",
  "tidy up",
]);

const SPECIAL_SETUP_MOVES = new Set([
  "nasty plot",
  "calm mind",
  "take heart",
  "quiver dance",
  "tail glow",
  "geomancy",
  "torch song",
]);

const MIXED_SETUP_MOVES = new Set(["shell smash", "work up", "growth", "no retreat", "clangorous soul", "fillet away"]);

const SETUP_MOVES = new Set([...PHYSICAL_SETUP_MOVES, ...SPECIAL_SETUP_MOVES, ...MIXED_SETUP_MOVES]);

/**
 * Returns true only if a setup move matches the Pokemon's attacking stat AND its damaging moveset
 * (prevents Special Latias from learning/using Dragon Dance or Swords Dance, and Physical Aegislash from using Calm Mind!).
 */
function isSetupMoveMatchingMon(mon: PlayerPokemon, lowerName: string, movesToCheck?: any[]): boolean {
  if (MIXED_SETUP_MOVES.has(lowerName)) {
    return true;
  }
  const atk = mon.stats?.[Stat.ATK] ?? 10;
  const spatk = mon.stats?.[Stat.SPATK] ?? 10;
  const moves = movesToCheck ?? (mon.getMoveset?.() ?? []).map(pm => pm?.getMove?.());

  let physCount = 0;
  let specCount = 0;
  for (const mv of moves) {
    if (!mv || mv.category === MoveCategory.STATUS || (mv.power ?? 0) <= 0) {
      continue;
    }
    if (mv.category === MoveCategory.PHYSICAL) {
      physCount++;
    } else if (mv.category === MoveCategory.SPECIAL) {
      specCount++;
    }
  }

  if (PHYSICAL_SETUP_MOVES.has(lowerName)) {
    // Reject Physical setup on a Special attacker or a mon with no Physical damaging moves
    if (spatk > atk * 1.15 && physCount <= specCount) {
      return false;
    }
    if (specCount >= 1 && physCount === 0) {
      return false;
    }
    return true;
  }
  if (SPECIAL_SETUP_MOVES.has(lowerName)) {
    // Reject Special setup on a Physical attacker or a mon with no Special damaging moves
    if (atk > spatk * 1.15 && specCount <= physCount) {
      return false;
    }
    if (physCount >= 1 && specCount === 0) {
      return false;
    }
    return true;
  }
  return false;
}

const SLEEP_MOVES = new Set(["spore", "sleep powder", "hypnosis", "yawn", "dark void", "sing"]);

const ALLY_HITTING_AOE_MOVES = new Set([
  "earthquake",
  "surf",
  "discharge",
  "lava plume",
  "sludge wave",
  "boomburst",
  "bulldoze",
  "magnitude",
  "petal blizzard",
  "brutal swing",
  "explosion",
  "self-destruct",
  "parabolic charge",
  "searing shot",
  "sparkling aria",
  "mind blown",
  "misty explosion",
  "corrosive gas",
  "teeter dance",
]);

const ENEMY_ONLY_AOE_MOVES = new Set([
  "rock slide",
  "heat wave",
  "dazzling gleam",
  "blizzard",
  "hyper voice",
  "muddy water",
  "razor leaf",
  "swift",
  "air cutter",
  "icy wind",
  "snarl",
  "make it rain",
  "astral barrage",
  "bleakwind storm",
  "springtide storm",
  "sandsear storm",
  "wildbolt storm",
  "eruption",
  "water spout",
  "origin pulse",
  "precipice blades",
  "diamond storm",
  "glaciate",
  "electroweb",
  "struggle bug",
  "acid",
  "twister",
  "powder snow",
  "bubble",
  "disarming voice",
  "overdrive",
]);

function isAllyImmuneToMove(ally: PlayerPokemon, move: any): boolean {
  if (getEffectiveness(move.type, ally) <= 0) {
    return true;
  }
  const ab = String(ally.getAbility?.()?.name ?? "").toLowerCase();
  const moveName = String(move.name ?? "").toLowerCase();
  if (ab === "telepathy") {
    return true;
  }
  if (move.type === PokemonType.GROUND && (ab === "levitate" || ab === "earth eater")) {
    return true;
  }
  if (move.type === PokemonType.FIRE && (ab === "flash fire" || ab === "well-baked body")) {
    return true;
  }
  if (move.type === PokemonType.WATER && (ab === "water absorb" || ab === "storm drain" || ab === "dry skin")) {
    return true;
  }
  if (move.type === PokemonType.ELECTRIC && (ab === "volt absorb" || ab === "lightning rod" || ab === "motor drive")) {
    return true;
  }
  if (move.type === PokemonType.GRASS && ab === "sap sipper") {
    return true;
  }
  if (ab === "soundproof" && (moveName === "boomburst" || moveName === "sparkling aria")) {
    return true;
  }
  if (ab === "wonder guard" && getEffectiveness(move.type, ally) < 2) {
    return true;
  }
  return false;
}

const ETERNATUS_RAYQUAZA_COUNTER_TYPES = new Set<PokemonType>([
  PokemonType.FAIRY,
  PokemonType.STEEL,
  PokemonType.GROUND,
  PokemonType.ICE,
]);

/**
 * Evaluate whether catching a wild Pokemon genuinely improves our Classic team
 * (Shiny luck, Legendary/high BST, Pickup utility, Fairy/Steel/Ground/Ice boss counters, or weakness coverage).
 */
function evaluateWildCatchValue(
  target: EnemyPokemon,
  party: PlayerPokemon[],
  wave: number,
): { shouldCatch: boolean; reason: string; score: number } {
  const species = target.species;
  const bst: number = (species as any)?.baseTotal ?? 300;
  const isShiny = Boolean(target.shiny);
  const isLegendary = Boolean(
    (species as any)?.legendary || (species as any)?.subLegendary || (species as any)?.mythical || bst >= 570,
  );
  const abilityName = String(target.getAbility?.()?.name ?? "").toLowerCase();
  const isUtility = abilityName === "pickup" || abilityName === "honey gather";

  // 1. Always catch Shiny or Legendary/Mythical!
  if (isShiny) {
    return { shouldCatch: true, reason: "Shiny (Luck+)", score: 120 };
  }
  if (isLegendary) {
    return { shouldCatch: true, reason: "Legendary", score: 115 };
  }

  // Don't waste turns catching weak early-route junk before Wave 5 (except Shiny/Pickup)
  const partyHasUtility = party.some(p => {
    const ab = String(p?.getAbility?.()?.name ?? "").toLowerCase();
    return ab === "pickup" || ab === "honey gather";
  });
  if (isUtility && !partyHasUtility && party.length < 6) {
    return { shouldCatch: true, reason: "Pickup/Utility", score: 85 };
  }

  if (wave < 5) {
    return { shouldCatch: false, reason: "", score: 0 };
  }

  // Skip weak early-route rodents/bugs unless they have decent stats or evolve strongly
  const canEvolve = Boolean((species as any)?.evolutions?.length || (species as any)?.hasEvolutions);
  if (bst < 300 && !canEvolve) {
    return { shouldCatch: false, reason: "", score: 0 };
  }

  let score = 0;
  if (bst >= 480) {
    score += 35;
  } else if (bst >= 400) {
    score += 22;
  } else if (bst >= 320 || canEvolve) {
    score += 10;
  }

  // Count types already in our party
  const partyTypeCounts = new Map<PokemonType, number>();
  for (const p of party) {
    for (const t of p?.getTypes?.() ?? []) {
      partyTypeCounts.set(t, (partyTypeCounts.get(t) ?? 0) + 1);
    }
  }

  const targetTypes = target.getTypes?.() ?? [];
  const leadTypes = party[0]?.getTypes?.() ?? [];
  const leadWeakToEternatus = leadTypes.includes(PokemonType.DRAGON) || leadTypes.includes(PokemonType.FIGHTING);
  let synergyTag = "Synergy";
  for (const t of targetTypes) {
    const existing = partyTypeCounts.get(t) ?? 0;
    if (existing === 0) {
      score += 18;
      if (ETERNATUS_RAYQUAZA_COUNTER_TYPES.has(t)) {
        score += leadWeakToEternatus && bst >= 420 ? 36 : 22; // Fairy/Steel/Ground/Ice are S-tier for W195/W200!
        synergyTag = `${PokemonType[t]} Counter`;
      }
    } else if (existing >= 2) {
      score -= 25; // Strongly avoid stacking duplicate types
    } else {
      score -= 8;
    }
  }
  // High-value Eternatus Boss DoT utility moves (Leech Seed, Salt Cure, Sappy Seed)
  const targetHasBossDot = (target.getMoveset?.() ?? []).some(pm => {
    const mn = String(pm?.getMove?.()?.name ?? "").toLowerCase();
    return mn === "leech seed" || mn === "salt cure" || mn === "sappy seed";
  });
  if (targetHasBossDot) {
    score += 32;
    synergyTag = "Boss DoT";
  }

  // Check if this wild mon resists types that 2+ of our current party members are weak to
  let weaknessCoverage = 0;
  for (let atkType = 0; atkType < NUM_REGULAR_TYPES; atkType++) {
    let weakCount = 0;
    for (const p of party) {
      if (p && getEffectiveness(atkType as PokemonType, p) >= 2) {
        weakCount++;
      }
    }
    if (weakCount >= 2 && getEffectiveness(atkType as PokemonType, target) <= 0.5) {
      weaknessCoverage++;
    }
  }
  score += Math.min(30, weaknessCoverage * 12);

  // If party is already 6/6, compare the wild mon's real value directly against our weakest party member
  // (respecting unlocked Passive Abilities, Shiny, Legendary, Pickup, Boss counters, BST & Level!).
  if (party.length >= 6) {
    let weakestKeepValue = Number.POSITIVE_INFINITY;
    for (let i = 0; i < party.length; i++) {
      const p = party[i];
      if (!p) {
        weakestKeepValue = 0;
        break;
      }
      const kv = computePartyMemberKeepValue(p, i);
      if (kv < weakestKeepValue) {
        weakestKeepValue = kv;
      }
    }
    const wildHasBossCounter = targetTypes.some(t => ETERNATUS_RAYQUAZA_COUNTER_TYPES.has(t));
    const wildKeepValue =
      bst * 0.25 + (target.level ?? 5) * 1.2 + (wildHasBossCounter ? 50 : 0) + Math.min(30, weaknessCoverage * 12);
    // Only replace if the wild mon is genuinely a meaningful upgrade (+35 over our weakest member)
    return { shouldCatch: score >= 55 && wildKeepValue > weakestKeepValue + 35, reason: synergyTag, score };
  }
  return { shouldCatch: score >= 45, reason: synergyTag, score };
}

function getStageMultiplier(stage: number): number {
  const s = Math.max(-6, Math.min(6, stage || 0));
  return s >= 0 ? (2 + s) / 2 : 2 / (2 - s);
}

function getEffectiveStatValue(mon: Pokemon, stat: Stat): number {
  const base = Math.max(1, mon.stats?.[stat] ?? 10);
  const stages = (mon as any)?.summonData?.statStages as number[] | undefined;
  const stageVal = (mon as any).getStatStage?.(stat) ?? stages?.[stat - 1] ?? 0;
  let val = base * getStageMultiplier(stageVal);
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
  const ab1 = String(attacker.getAbility?.()?.name ?? "").toLowerCase();
  const ab2 = (attacker as any)?.hasPassive?.()
    ? String((attacker as any)?.getPassiveAbility?.()?.name ?? "").toLowerCase()
    : "";
  const hasAtkAb = (n: string) => ab1 === n || ab2 === n;

  const lowerMv = String(move.name ?? "").toLowerCase();
  let effType: PokemonType = move.type;
  let typeChangeMult = 1.0;
  if (hasAtkAb("normalize")) {
    effType = PokemonType.NORMAL;
    typeChangeMult = 1.2;
  } else if (move.type === PokemonType.NORMAL) {
    if (hasAtkAb("pixilate")) {
      effType = PokemonType.FAIRY;
      typeChangeMult = 1.2;
    } else if (hasAtkAb("aerilate")) {
      effType = PokemonType.FLYING;
      typeChangeMult = 1.2;
    } else if (hasAtkAb("refrigerate")) {
      effType = PokemonType.ICE;
      typeChangeMult = 1.2;
    } else if (hasAtkAb("galvanize")) {
      effType = PokemonType.ELECTRIC;
      typeChangeMult = 1.2;
    }
  } else if (
    hasAtkAb("liquid voice")
    && (lowerMv === "hyper voice"
      || lowerMv === "boomburst"
      || lowerMv === "uproar"
      || lowerMv === "round"
      || lowerMv === "alluring voice"
      || lowerMv === "disarming voice")
  ) {
    effType = PokemonType.WATER;
  }

  let eff = getEffectiveness(effType, defender);
  if (
    eff === 0
    && (effType === PokemonType.NORMAL || effType === PokemonType.FIGHTING)
    && (hasAtkAb("scrappy") || hasAtkAb("mind's eye"))
  ) {
    // Recompute ignoring Ghost immunity
    let m = 1;
    for (const t of defender.getTypes?.() ?? []) {
      if (t !== PokemonType.GHOST) {
        m *= getTypeDamageMultiplier(effType, t);
      }
    }
    eff = m;
  }
  if (eff <= 0) {
    return { dmgRaw: 0, ratioCurrentHp: 0, ratioMaxHp: 0, eff: 0, stab: false, acc: 1 };
  }

  const level = attacker.level ?? 5;
  const isPhys = move.category === MoveCategory.PHYSICAL;
  let atk = getEffectiveStatValue(attacker, isPhys ? Stat.ATK : Stat.SPATK);
  if (isPhys && (hasAtkAb("huge power") || hasAtkAb("pure power"))) {
    atk *= 2.0;
  }
  const atkMaxHp = Math.max(1, attacker.getMaxHp?.() ?? attacker.stats?.[Stat.HP] ?? 1);
  if (hasAtkAb("defeatist") && attacker.hp <= atkMaxHp * 0.5) {
    atk *= 0.5;
  }
  if (isPhys && hasAtkAb("slow start") && Number((attacker as any).summonData?.waveTurnCount ?? 1) <= 5) {
    atk *= 0.5;
  }
  const def = getEffectiveStatValue(defender, isPhys ? Stat.DEF : Stat.SPDEF);
  const atkTypes = attacker.getTypes?.() ?? [];
  const stab = atkTypes.includes(effType);

  // HP-scaled moves (Dragon Energy, Eruption, Water Spout) scale linearly with attacker's remaining HP%
  let effPower = move.power ?? 0;
  if (lowerMv === "dragon energy" || lowerMv === "eruption" || lowerMv === "water spout") {
    effPower = Math.max(1, Math.floor(effPower * (Math.max(0, attacker.hp) / atkMaxHp)));
  }

  // Conservative roll (0.90x average-low roll so OHKO calls are reliable, not 50/50 coinflips!)
  const baseDmg = (((2 * level) / 5 + 2) * effPower * (atk / def)) / 50 + 2;
  const dmgRaw = baseDmg * typeChangeMult * (stab ? 1.5 : 1.0) * eff * 0.9;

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
function estimateEnemyMaxThreat(
  enemy: EnemyPokemon | undefined,
  target: PlayerPokemon,
): {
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
    if (!mv) {
      continue;
    }
    const est = estimateMoveDamage(enemy, mv, target);
    const expectedCur = est.ratioCurrentHp * est.acc;
    const expectedMax = est.ratioMaxHp * est.acc;
    if (expectedCur > maxRatioCurHp) {
      maxRatioCurHp = expectedCur;
    }
    if (expectedMax > maxRatioMaxHp) {
      maxRatioMaxHp = expectedMax;
    }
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
  if (aliveEnemies.length === 0) {
    return 0;
  }

  const myHpRatio = Math.max(0, mon.hp) / Math.max(1, mon.getMaxHp?.() ?? 1);
  const mySpeed = getEffectiveStatValue(mon, Stat.SPD);

  let totalEnemyThreat = 0;
  let bestOffenseScore = Number.NEGATIVE_INFINITY;
  let hasUsableOffense = false;

  for (const enemy of aliveEnemies) {
    const threat = estimateEnemyMaxThreat(enemy, mon);
    totalEnemyThreat += threat.maxRatioCurHp;
  }

  // If switching in, we take 1 free enemy turn; reject switching into a >65% HP nuke
  if (includeSwitchInHit && totalEnemyThreat >= 0.65) {
    return -500;
  }

  const primaryEnemy = aliveEnemies[0];
  const primaryThreat = estimateEnemyMaxThreat(primaryEnemy, mon);

  for (let i = 0; i < (mon.getMoveset?.()?.length ?? 0); i++) {
    const pm = mon.getMoveset()[i];
    const mv = pm?.getMove?.();
    if (!mv || mv.category === MoveCategory.STATUS || (mv.power ?? 0) <= 0) {
      continue;
    }
    const est = estimateMoveDamage(mon, mv, primaryEnemy);
    if (est.dmgRaw <= 0) {
      continue;
    }
    hasUsableOffense = true;

    const goesFirst =
      (mv.priority ?? 0) > 0 || (mySpeed >= primaryThreat.enemySpeed && !primaryThreat.enemyHasPriority);
    // If enemy outspeeds AND OHKOs us before we can even move, we deal 0 damage — never feed our Carry in SwitchPhase!
    if (!goesFirst && totalEnemyThreat >= 0.95) {
      if (bestOffenseScore < -450) {
        bestOffenseScore = -450;
      }
      continue;
    }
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
    if (score > bestOffenseScore) {
      bestOffenseScore = score;
    }
  }

  if (!hasUsableOffense) {
    bestOffenseScore = -400;
  }

  // Prefer healthier mons slightly (do NOT triple-subtract switch-in threat, it's already in hitsTaken!)
  return bestOffenseScore + myHpRatio * 12;
}

const RECHARGE_OR_CHARGE_MOVES = new Set([
  "hyper beam",
  "giga impact",
  "blast burn",
  "frenzy plant",
  "hydro cannon",
  "rock wrecker",
  "roar of time",
  "eternabeam",
  "prismatic laser",
  "meteor assault",
  "solar beam",
  "solar blade",
  "sky attack",
  "skull bash",
  "razor wind",
  "freeze shock",
  "ice burn",
  "fly",
  "dig",
  "dive",
  "bounce",
  "shadow force",
  "phantom force",
  "future sight",
  "doom desire",
]);

const LOCK_IN_MOVES = new Set(["outrage", "petal dance", "thrash", "raging fury"]);

const SELF_KO_MOVES = new Set([
  "explosion",
  "self-destruct",
  "misty explosion",
  "memento",
  "healing wish",
  "lunar dance",
  "final gambit",
]);

const HEAVY_SELF_DROP_MOVES = new Set(["draco meteor", "overheat", "leaf storm", "psycho boost", "fleur cannon"]);

const UTILITY_DAMAGING_MOVES = new Set([
  "sparkly swirl",
  "bitter blade",
  "drain punch",
  "giga drain",
  "draining kiss",
  "oblivion wing",
  "horn leech",
  "parabolic charge",
  "torch song",
  "fiery dance",
  "power-up punch",
  "flame charge",
  "trailblaze",
  "aqua step",
  "mist ball",
  "luster purge",
  "core enforcer",
]);

/**
 * Score a move for `LearnMovePhase` or starter Egg Move selection
 * (deciding which 4 moves best fit a Pokemon's Atk/SpAtk, STAB, coverage, Setup/Heal/DoT).
 */
export function scoreMoveForLearnset(mon: PlayerPokemon, move: any, existingMoves: any[]): number {
  if (!move) {
    return -100;
  }
  const name = String(move.name ?? "").toLowerCase();
  if (
    SELF_KO_MOVES.has(name)
    || OHKO_MOVES.has(name)
    || name === "focus punch"
    || name === "dream eater"
    || name === "last resort"
    || name === "belch"
    || name === "synchronoise"
    || name === "snore"
    || name === "steel roller"
    || name === "spit up"
    || name === "future sight"
    || name === "doom desire"
  ) {
    return -200;
  }

  const monTypes = mon.getTypes?.() ?? [];
  const stab = monTypes.includes(move.type) ? 1.4 : 1.0;
  const acc = move.accuracy > 0 ? Math.min(1, move.accuracy / 100) : 1.0;

  if (move.category === MoveCategory.STATUS) {
    // Only keep 1 setup / 1 heal / 1 DoT move so we don't lose attack coverage
    const alreadyHasSetup = existingMoves.some(
      em => em && em !== move && SETUP_MOVES.has(String(em.name ?? "").toLowerCase()),
    );
    const alreadyHasHeal = existingMoves.some(
      em => em && em !== move && HEAL_MOVES.has(String(em.name ?? "").toLowerCase()),
    );
    if (SETUP_MOVES.has(name)) {
      if (!isSetupMoveMatchingMon(mon, name, existingMoves)) {
        return 10; // Never teach Swords Dance / Dragon Dance to a Special attacker, or Calm Mind to a Physical attacker!
      }
      return alreadyHasSetup ? 40 : 134;
    }
    if (BOSS_DOT_MOVES.has(name)) {
      // Never keep plain Leech Seed if the mon already has Sappy Seed (90 BP STAB + Leech Seed in one move!)
      if (
        name === "leech seed"
        && existingMoves.some(em => em && em !== move && String(em.name ?? "").toLowerCase() === "sappy seed")
      ) {
        return 15;
      }
      return 122;
    }
    if (name === "powder") {
      // Priority +1 anti-Fire bomb: cancels Eternatus Flamethrower & blows up 25% Max HP!
      return 120;
    }
    if (HEAL_MOVES.has(name)) {
      // Allow Calm Mind + Recover / Quiver Dance + Roost on Hyper-Carries (A/B proven +35 Mean waves & +30% W200 WR on Mewtwo!)
      return alreadyHasHeal ? 35 : 115;
    }
    if (SLEEP_MOVES.has(name)) {
      return 105;
    }
    if (
      name === "stealth rock"
      || name === "spikes"
      || name === "thunder wave"
      || name === "glare"
      || name === "toxic"
    ) {
      return 58;
    }
    // Growl, Tail Whip, Leer, Sand Attack, etc. are low value
    return 15;
  }

  // Damaging move: compare against Pokemon's effective Atk (2x with Huge/Pure Power!) vs SpAtk bias!
  const abLower = String(mon.getAbility?.()?.name ?? "").toLowerCase();
  const passiveLower = (mon as any)?.hasPassive?.()
    ? String((mon as any)?.getPassiveAbility?.()?.name ?? "").toLowerCase()
    : "";
  const hasDoubleAtk =
    abLower === "huge power"
    || abLower === "pure power"
    || passiveLower === "huge power"
    || passiveLower === "pure power";
  const atk = (mon.stats?.[Stat.ATK] ?? 10) * (hasDoubleAtk ? 2 : 1);
  const spatk = mon.stats?.[Stat.SPATK] ?? 10;
  const statFit =
    move.category === MoveCategory.PHYSICAL
      ? atk / Math.max(1, (atk + spatk) / 2)
      : spatk / Math.max(1, (atk + spatk) / 2);

  const hasNoRecoil = abLower === "rock head" || abLower === "magic guard";
  const hasSkillLink = abLower === "skill link";

  const MULTI_HIT_2 = new Set([
    "dragon darts",
    "double iron bash",
    "tachyon cutter",
    "dual wingbeat",
    "dual chop",
    "twin beam",
    "gear grind",
    "bonemerang",
    "double hit",
    "double kick",
    "twineedle",
  ]);
  const MULTI_HIT_2_TO_5 = new Set([
    "icicle spear",
    "rock blast",
    "bullet seed",
    "scale shot",
    "pin missile",
    "water shuriken",
    "bone rush",
    "tail slap",
    "arm thrust",
  ]);
  const ALWAYS_CRIT_LEARN = new Set(["flower trick", "wicked blow", "frost breath", "storm throw", "zippy zap"]);
  const DRAIN_LEARN = new Set([
    "bitter blade",
    "drain punch",
    "horn leech",
    "matcha gotcha",
    "giga drain",
    "parabolic charge",
    "bouncy bubble",
    "draining kiss",
    "leech life",
    "mega drain",
    "absorb",
  ]);
  const RECOIL_33_LEARN = new Set([
    "flare blitz",
    "brave bird",
    "wood hammer",
    "double-edge",
    "wave crash",
    "volt tackle",
    "wild charge",
    "take down",
    "submission",
    "head charge",
  ]);
  const RECOIL_50_LEARN = new Set(["head smash", "light of ruin", "chloroblast", "steel beam"]);
  const DEF_DROP_LEARN = new Set([
    "close combat",
    "superpower",
    "headlong rush",
    "dragon ascent",
    "armor cannon",
    "v-create",
    "hyperspace fury",
    "clanging scales",
  ]);

  const getMoveEffPower = (mv: any): number => {
    const mn = String(mv?.name ?? "").toLowerCase();
    let p = mv?.power ?? 0;
    // Multi-hit moves: scale by real total hits + Boss-shield/Sturdy-breaking bonus!
    if (mn === "surging strikes") {
      p *= 4.8; // 25 x 3 hits x 1.5 always-crit + Boss shield break!
    } else if (mn === "triple axel") {
      p *= 5.5; // 20 + 40 + 60 = 120 BP
    } else if (mn === "triple dive") {
      p *= 3.15; // 30 x 3 = 90 BP + shield break
    } else if (mn === "population bomb") {
      p *= 6.5;
    } else if (MULTI_HIT_2.has(mn)) {
      p *= 2.15; // 2 hits (e.g. Dragon Darts 50x2 = 100 BP) + breaks Boss shields/Sturdy!
    } else if (MULTI_HIT_2_TO_5.has(mn)) {
      p *= hasSkillLink ? 5.2 : 3.2; // 3.1 avg hits (5 hits with Skill Link) + shield break
    }
    if (ALWAYS_CRIT_LEARN.has(mn)) {
      p *= 1.45;
    }
    // Signature SE-boost moves (Collision Course, Electro Drift: 1.33x on Super Effective, zero drawbacks!)
    if (mn === "collision course" || mn === "electro drift") {
      p *= 1.15;
    }
    // Signature enemy-only AoE & immunity/boost-bypassing moves (Zygarde's 3 ally-safe Ground moves + Core Enforcer / Nihil Light!)
    if (mn === "thousand arrows" || mn === "nihil light") {
      p *= 1.32; // Thousand Arrows hits Flying/Levitate + grounds + ally-safe AoE; Nihil Light ignores SpDef boosts + hits Fairy + ally-safe AoE!
    } else if (mn === "core enforcer") {
      p *= 1.15; // Ally-safe AoE + suppresses target ability!
    } else if (mn === "thousand waves" || mn === "land's wrath") {
      p *= 1.12; // 90 BP ally-safe Ground AoE (strictly safer than Earthquake in Doubles / W200 2v1!)
    } else if (
      mn === "precipice blades"
      || mn === "origin pulse"
      || mn === "dragon energy"
      || mn === "eruption"
      || mn === "water spout"
      || mn === "astral barrage"
      || mn === "make it rain"
      || mn === "heat wave"
      || mn === "dazzling gleam"
      || mn === "muddy water"
      || mn === "hyper voice"
      || mn === "rock slide"
      || mn === "blizzard"
      || mn === "bleakwind storm"
      || mn === "sandsear storm"
      || mn === "wildbolt storm"
      || mn === "springtide storm"
    ) {
      p *= 1.06; // Enemy-only AoE: sweeps Double Battles without friendly fire
    } else if (ALLY_HITTING_AOE_MOVES.has(mn)) {
      p *= 0.88; // Friendly-fire risk in Doubles & W200 2v1 (prefer Thousand Arrows/Waves/Land's Wrath/High Horsepower/Earth Power over Earthquake!)
    }
    // Drain-healing moves (Bitter Blade, Drain Punch, Oblivion Wing...) sustain Carry across 6v6 Boss gauntlets!
    if (mn === "oblivion wing") {
      p *= 1.38;
    } else if (DRAIN_LEARN.has(mn)) {
      p *= 1.3;
    }
    // Probability-tiered stat-boosting & enemy-debuffing damaging moves:
    // - Tier 1 (100% guaranteed snowball / -2 defense shred): Torch Song, Mystical Power, Lumina Crash, Acid Spray, Esper Wing, Aqua Step...
    // - Tier 2 (40-70% proc, expected-value weighted): Fiery Dance (50%), Charge Beam (70%), Diamond Storm (50%), Seed Flare (40%), Luster Purge/Mist Ball (50%)
    // - Tier 3 (10-20% low proc): tiny 1.04x tie-breaker only so 60-BP Ancient Power never beats 90+ BP STAB!
    if (mn === "torch song" || mn === "mystical power" || mn === "lumina crash" || mn === "acid spray") {
      p *= 1.45;
    } else if (mn === "esper wing") {
      p *= 1.42; // 100% +1 Speed + high-crit
    } else if (mn === "aqua step") {
      p *= 1.35; // 80 BP + 100% +1 Speed
    } else if (mn === "power-up punch") {
      p *= 1.3; // 100% +1 Atk
    } else if (mn === "trailblaze" || mn === "flame charge" || mn === "aura wheel") {
      p *= 1.25; // 100% +1 Speed
    } else if (mn === "fire lash" || mn === "grav apple" || mn === "apple acid" || mn === "thunderous kick") {
      p *= 1.22; // 100% -1 Def/SpDef
    } else if (mn === "fiery dance" || mn === "charge beam" || mn === "diamond storm" || mn === "seed flare") {
      p *= 1.18; // 40-70% high-value stat proc (strictly below 100% tier!)
    } else if (
      mn === "luster purge"
      || mn === "mist ball"
      || mn === "mystical fire"
      || mn === "spirit break"
      || mn === "snarl"
      || mn === "trop kick"
      || mn === "lunge"
      || mn === "breaking swipe"
      || mn === "chilling water"
      || mn === "icy wind"
      || mn === "electroweb"
      || mn === "drum beating"
    ) {
      p *= 1.12; // 50% -1 SpDef/SpAtk or 100% -1 enemy Atk/SpAtk/Speed
    } else if (
      mn === "ancient power"
      || mn === "ominous wind"
      || mn === "silver wind"
      || mn === "meteor mash"
      || mn === "metal claw"
      || mn === "steel wing"
    ) {
      p *= 1.04; // 10-20% low-chance proc: tiny tie-breaker only
    }
    // Recoil moves (Flare Blitz, Brave Bird, Wood Hammer, Head Smash) chip down Carry unless Rock Head / Magic Guard!
    if (!hasNoRecoil) {
      if (RECOIL_50_LEARN.has(mn)) {
        p *= 0.68;
      } else if (RECOIL_33_LEARN.has(mn)) {
        p *= 0.78;
      }
    }
    // Defense-dropping moves (Close Combat, Superpower, Headlong Rush): slightly below clean 100-BP signatures!
    if (DEF_DROP_LEARN.has(mn)) {
      p *= 0.85;
    }
    // Recharge/2-turn moves (Hyper Beam, Giga Impact, Solar Beam) halve DPS and give Trainers a free KO turn!
    if (RECHARGE_OR_CHARGE_MOVES.has(mn)) {
      p *= 0.55;
    }
    // Lock-in + confusion moves (Outrage, Thrash) trap you against Fairy/Steel switch-ins!
    if (LOCK_IN_MOVES.has(mn)) {
      p *= 0.72;
    }
    // Heavy -2 SpAtk drop moves (Fleur Cannon, Leaf Storm, Overheat, Draco Meteor) hurt multi-mon Trainer sweeps
    // and have low PP (5 PP) -> keep 95 BP 100%-acc Moonblast (15 PP) over Fleur Cannon (130 * 0.72 * 0.90 = 84.2)!
    if (HEAVY_SELF_DROP_MOVES.has(mn)) {
      p *= 0.72;
    }
    // Freezy Frost wipes ALL stat boosts on the field (including the user's own Calm Mind / Nasty Plot boosts!):
    // On setup sweepers (e.g. Calm Mind Kyogre), prefer clean 90-BP 100%-acc Ice Beam over Freezy Frost!
    if (
      mn === "freezy frost"
      && existingMoves.some(em => em && em !== move && SETUP_MOVES.has(String(em.name ?? "").toLowerCase()))
    ) {
      p *= 0.85;
    }
    return p;
  };
  const getMoveEffRating = (mv: any): number => {
    const mvAcc = mv?.accuracy > 0 ? Math.min(1, mv.accuracy / 100) : 1.0;
    const mvStatFit =
      mv?.category === MoveCategory.PHYSICAL
        ? atk / Math.max(1, (atk + spatk) / 2)
        : spatk / Math.max(1, (atk + spatk) / 2);
    return getMoveEffPower(mv) * mvAcc * Math.max(0.45, Math.min(1.35, mvStatFit));
  };

  const effectivePower = getMoveEffPower(move);
  const myEffRating = getMoveEffRating(move);

  const priorityBonus = (move.priority ?? 0) > 0 ? 18 : 0;
  const bossDotBonus = DAMAGING_BOSS_DOT_MOVES.has(name) ? 60 : 0;
  const utilityBonus = UTILITY_DAMAGING_MOVES.has(name) ? 20 : 0;

  // General 18-Type Anti-Wall Coverage Bonus (works for ANY Pokemon, not just Steel/Fairy!):
  // Find every defensive type that resists (<=0.5x) or is immune (0x) to ALL of this Pokemon's STABs / other moves,
  // and reward candidate moves that break through those walls!
  let antiWallBonus = 0;
  if (effectivePower >= 60) {
    const existingAttackTypes = new Set<PokemonType>(monTypes);
    for (const em of existingMoves) {
      if (em && em !== move && em.category !== MoveCategory.STATUS && (em.power ?? 0) >= 50) {
        existingAttackTypes.add(em.type as PokemonType);
      }
    }
    if (existingAttackTypes.size > 0) {
      let seWallBreaks = 0;
      let immunityBreaks = 0;
      for (let def = 0; def < NUM_REGULAR_TYPES; def++) {
        const defType = def as PokemonType;
        let bestExistingMult = 0;
        for (const atkType of existingAttackTypes) {
          bestExistingMult = Math.max(bestExistingMult, getTypeDamageMultiplier(atkType, defType));
        }
        const candMult = getTypeDamageMultiplier(move.type, defType);
        if (bestExistingMult === 0 && candMult >= 1) {
          immunityBreaks++;
        } else if (bestExistingMult <= 0.5 && candMult >= 2) {
          seWallBreaks++;
        }
      }
      antiWallBonus = Math.min(34, seWallBreaks * 14 + immunityBreaks * 18);
    }
  }

  // Strongly discourage stacking 2+ damaging moves of the exact same type (e.g. 3 Dragon moves on Eternatus!)
  // Compare EFFECTIVE rating (effectivePower * acc * statFit), NOT raw power, so Fleur Cannon/Solar Beam/Hyper Beam
  // never penalize & overwrite clean 100%-acc moves like Moonblast/Energy Ball/Boomburst!
  let sameTypeBetterOrEqualCount = 0;
  for (const em of existingMoves) {
    if (em && em !== move && em.category !== MoveCategory.STATUS && em.type === move.type) {
      const emRating = getMoveEffRating(em);
      if (
        emRating > myEffRating + 0.01
        || (Math.abs(emRating - myEffRating) <= 0.01 && (em.id ?? 0) > (move.id ?? 0))
      ) {
        sameTypeBetterOrEqualCount++;
      }
    }
  }
  const isPriorityOrDot = (move.priority ?? 0) > 0 || DAMAGING_BOSS_DOT_MOVES.has(name);
  const duplicateTypePenalty =
    sameTypeBetterOrEqualCount >= 2 ? -160 : sameTypeBetterOrEqualCount === 1 ? (isPriorityOrDot ? -25 : -85) : 0;

  return (
    effectivePower * stab * acc * Math.max(0.45, Math.min(1.35, statFit))
    + priorityBonus
    + bossDotBonus
    + utilityBonus
    + antiWallBonus
    + duplicateTypePenalty
  );
}

/**
 * Main Tactical Lookahead Planner:
 * Returns exact optimal action + Top-3 scored candidates (formatted identically to `RlInferenceResponse`
 * so the Browser HUD Overlay renders it seamlessly!).
 */
export function planOptimalAction(
  scene: BattleScene,
  phaseName: string,
  fieldIndex = 0,
  bannedActions?: ReadonlySet<number>,
): RlInferenceResponse {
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

        // Check high-value / team-synergy catch before searching combat
        if (battle?.battleType === BattleType.WILD && fieldIndex === 0 && isCatchable) {
          const wave = battle?.waveIndex ?? 1;
          const catchEval = evaluateWildCatchValue(target, party, wave);
          if ((counts[PokeballType.MASTER_BALL] ?? 0) > 0 && (isBoss || catchEval.score >= 115) && wave >= 100) {
            return {
              action: ACTION_RANGES.BALL_T0_START + 4,
              value: 99.9,
              top_actions: [{ action: ACTION_RANGES.BALL_T0_START + 4, prob: 1, label: "Ném Master Ball [BOSS]" }],
            };
          }
          const pHpRatio = Math.max(0, actingMon.hp) / Math.max(1, actingMon.getMaxHp?.() ?? 1);
          const battleTurn: number = (battle as any)?.turn ?? 1;
          // Guard against Poké Ball suicide loops (especially W191-199 The End Paradox gauntlet!):
          // - In The End (W191-199), NEVER throw non-Master Balls at full-HP Paradox mons (>35% HP);
          //   weaken them to <=35% HP first (while healthy >=65% HP) before throwing!
          const endGauntletBlock = wave >= 191 && (targetHpRatio > 0.35 || pHpRatio < 0.65);
          // For hyper-offensive OHKO Carries (e.g. Groudon) whose attacks 1-shot wild mons before they ever drop
          // to <=35% HP: if party < 6 on W40..W190, allow 1 full-HP Ultra/Rogue Ball on Turn 1 at a strong wild mon!
          const hasGoodBall = (counts[PokeballType.ULTRA_BALL] ?? 0) > 0 || (counts[PokeballType.ROGUE_BALL] ?? 0) > 0;
          const ohkoFillPartyCatch =
            party.length < 6
            && wave >= 40
            && wave < 191
            && battleTurn <= 1
            && pHpRatio >= 0.7
            && hasGoodBall
            && catchEval.score >= 55
            && (actingMon.getMoveset?.() ?? []).some(pm => {
              const mv = pm?.getMove?.();
              const maxPp = Math.max(1, pm?.getMovePp?.() ?? mv?.pp ?? 1);
              const curPp = Math.max(0, maxPp - (pm?.ppUsed ?? 0));
              return (
                mv
                && mv.category !== MoveCategory.STATUS
                && (mv.power ?? 0) > 0
                && curPp > 0
                && estimateMoveDamage(actingMon, mv, target, false) >= target.hp
              );
            });
          const safeToThrowBall =
            !endGauntletBlock && pHpRatio >= 0.45 && (targetHpRatio <= 0.35 ? battleTurn <= 5 : battleTurn <= 3);
          if (
            catchEval.shouldCatch
            && safeToThrowBall
            && (targetHpRatio <= 0.35 || catchEval.score >= 115 || ohkoFillPartyCatch)
            && !isBoss
          ) {
            const minBallTier = ohkoFillPartyCatch && targetHpRatio > 0.35 && catchEval.score < 115 ? 2 : 0;
            for (let b = 3; b >= minBallTier; b--) {
              if ((counts[POKEBALL_TIERS[b]] ?? 0) > 0) {
                return {
                  action: ACTION_RANGES.BALL_T0_START + b,
                  value: 15.0,
                  top_actions: [
                    {
                      action: ACTION_RANGES.BALL_T0_START + b,
                      prob: 1,
                      label: `Ném ${POKEBALL_NAMES[b]} [${catchEval.reason}]`,
                    },
                  ],
                };
              }
            }
          }
        }

        const canSwitch = actingMon.canSwitch?.() ?? true;
        const ab = runAlphaBetaSearch(scene, canSwitch, 5, 35, 8000, bannedActions);
        if (ab && ab.candidates.length > 0) {
          const filtered =
            bannedActions && bannedActions.size > 0
              ? ab.candidates.filter(c => !bannedActions.has(c.action))
              : ab.candidates;
          const pool = filtered.length > 0 ? filtered : ab.candidates;
          const top3 = pool.slice(0, 3);
          const maxS = top3[0].score;
          const exps = top3.map(c => Math.exp(Math.max(-20, (c.score - maxS) / 150)));
          const sumExp = exps.reduce((a, b) => a + b, 0) || 1;
          const retryTag = bannedActions && bannedActions.size > 0 ? ` ↻${bannedActions.size}` : "";
          const statsTag = ` (d${ab.depthReached}·${ab.prunes}✂${retryTag})`;
          return {
            action: top3[0].action,
            value: Math.round(top3[0].score) / 100,
            top_actions: top3.map((c, idx) => ({
              action: c.action,
              prob: Math.round((exps[idx] / sumExp) * 1000) / 1000,
              score: Math.round(c.score * 10) / 10,
              label: idx === 0 ? `${c.label}${statsTag}` : c.label,
            })),
          };
        }
      }

      // Stockfish-style Joint Multi-Turn Alpha-Beta Search for ALL Double Battles (2v2 AND Wave 200 Eternamax 2v1!)
      if (battle?.double && aliveEnemies.length > 0) {
        // Still allow catching a lone high-value wild/Boss mon with Master Ball before combat search
        if (battle.battleType === BattleType.WILD && fieldIndex === 0 && aliveEnemies.length === 1) {
          const target = aliveEnemies[0];
          const isBoss = Boolean((target as any).isBoss?.());
          const isCatchable = (target as any).isCatchable?.() !== false;
          const counts = scene.pokeballCounts ?? {};
          const wave = battle.waveIndex ?? 1;
          const bossLastBar = !isBoss || ((target as any).bossSegmentIndex ?? 0) === 0;
          if (isCatchable && bossLastBar && (counts[PokeballType.MASTER_BALL] ?? 0) > 0 && isBoss && wave >= 100) {
            const targetBase = target === enemy1 ? ACTION_RANGES.BALL_T1_START : ACTION_RANGES.BALL_T0_START;
            return {
              action: targetBase + 4,
              value: 99.9,
              top_actions: [{ action: targetBase + 4, prob: 1, label: "Ném Master Ball [BOSS]" }],
            };
          }
        }

        const dab = runDoubleAlphaBetaSearch(scene, fieldIndex, 3, 25, 3500, bannedActions);
        if (dab && dab.candidates.length > 0) {
          const filtered =
            bannedActions && bannedActions.size > 0
              ? dab.candidates.filter(c => !bannedActions.has(c.action))
              : dab.candidates;
          const pool = filtered.length > 0 ? filtered : dab.candidates;
          const top3 = pool.slice(0, 3);
          const maxS = top3[0].score;
          const exps = top3.map(c => Math.exp(Math.max(-20, (c.score - maxS) / 150)));
          const sumExp = exps.reduce((a, b) => a + b, 0) || 1;
          const retryTag = bannedActions && bannedActions.size > 0 ? ` ↻${bannedActions.size}` : "";
          const statsTag = ` (2v·d${dab.depthReached}·${dab.prunes}✂${retryTag})`;
          return {
            action: top3[0].action,
            value: Math.round(top3[0].score) / 100,
            top_actions: top3.map((c, idx) => ({
              action: c.action,
              prob: Math.round((exps[idx] / sumExp) * 1000) / 1000,
              score: Math.round(c.score * 10) / 10,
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
      if (enemy0Alive) {
        targetsToEval.push({
          target: enemy0!,
          baseOffset: ACTION_RANGES.MOVE_T0_START,
          tag: enemy1Alive ? " → Địch 1" : "",
        });
      }
      if (enemy1Alive) {
        targetsToEval.push({ target: enemy1!, baseOffset: ACTION_RANGES.MOVE_T1_START, tag: " → Địch 2" });
      }

      const ally = battle?.double ? playerField[fieldIndex === 0 ? 1 : 0] : undefined;
      const allyAlive = Boolean(ally && !ally.isFainted());

      // Double Battle: predict ally's best single-turn damage against each enemy so both teammates
      // coordinate Turn-1 KOs (combined dmg >= 100%) and avoid overkill waste when ally already OHKOs enemy 0!
      const allyBestDmgRatio = new Map<EnemyPokemon, number>();
      if (battle?.double && allyAlive && ally) {
        for (const e of aliveEnemies) {
          let bestAllyRatio = 0;
          for (const apm of ally.getMoveset?.() ?? []) {
            const amv = apm?.getMove?.();
            if (!amv || amv.category === MoveCategory.STATUS || (amv.power ?? 0) <= 0) {
              continue;
            }
            const aest = estimateMoveDamage(ally, amv, e);
            const expected = aest.ratioCurrentHp * aest.acc;
            if (expected > bestAllyRatio) {
              bestAllyRatio = expected;
            }
          }
          allyBestDmgRatio.set(e, bestAllyRatio);
        }
      }

      // Focus-fire coordination in Double Battle: pick a shared priority enemy (lower HP% + higher threat)
      let focusTarget: EnemyPokemon | undefined;
      if (aliveEnemies.length > 1) {
        let bestFocusPriority = Number.NEGATIVE_INFINITY;
        for (const e of aliveEnemies) {
          const eHpRatio = Math.max(0, e.hp) / Math.max(1, e.getMaxHp?.() ?? 1);
          const eThreat = estimateEnemyMaxThreat(e, actingMon).maxRatioCurHp;
          const isBossEnemy = Boolean((e as any).isBoss?.());
          // Prioritize enemies close to KO (removes an attacker immediately!) or high-threat bosses
          const prio = (1 - eHpRatio) * 50 + eThreat * 40 + (isBossEnemy ? 15 : 0);
          if (prio > bestFocusPriority) {
            bestFocusPriority = prio;
            focusTarget = e;
          }
        }
      }

      for (let i = 0; i < Math.min(4, actingMoves.length); i++) {
        const pm = actingMoves[i];
        const move = pm?.getMove?.();
        if (!pm || !move) {
          continue;
        }
        let isUsable = false;
        try {
          isUsable = actingMon.trySelectMove(i)[0];
        } catch {
          isUsable = true;
        }
        if (!isUsable) {
          continue;
        }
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
            const alreadySeeded = Boolean((target as any).getTag?.(BattlerTagType.SEEDED));
            const alreadyCursed = Boolean((target as any).getTag?.(BattlerTagType.CURSED));
            const targetIsGrass = (target.getTypes?.() ?? []).includes(PokemonType.GRASS);
            const atkStage = actingMon.getStatStage?.(Stat.ATK) ?? 0;
            const spatkStage = actingMon.getStatStage?.(Stat.SPATK) ?? 0;
            if (lowerName === "destiny bond" && isBoss) {
              statusScore = -200; // Bosses / Eternamax are immune to Destiny Bond!
            } else if (HEAL_MOVES.has(lowerName)) {
              statusScore = myHpRatio < 0.45 && totalThreatCurHp < 0.55 ? 85 : -40;
            } else if (
              BOSS_DOT_MOVES.has(lowerName)
              && (isBoss || target.hp / Math.max(1, target.getMaxHp?.() ?? 1) > 0.6)
            ) {
              const blockedByExisting =
                (lowerName === "leech seed" && (alreadySeeded || targetIsGrass))
                || (lowerName === "curse" && alreadyCursed)
                || ((lowerName === "toxic" || lowerName === "will-o-wisp") && Boolean(target.status?.effect));
              statusScore = blockedByExisting ? -60 : isBoss ? 120 : 15;
            } else if (SLEEP_MOVES.has(lowerName) && !target.status?.effect) {
              statusScore = isBoss ? 82 : 25;
            } else if (
              SETUP_MOVES.has(lowerName)
              && isSetupMoveMatchingMon(actingMon, lowerName)
              && myHpRatio > 0.7
              && totalThreatCurHp < 0.35
              && Math.max(atkStage, spatkStage) < 2
            ) {
              statusScore = isBoss ? 40 : 35;
            }
            candidates.push({
              action: baseOffset + i,
              score: statusScore,
              label: `${moveName}${tag}`,
            });
            continue;
          }

          // Reject conditional-fail moves (Dream Eater on awake target, OHKO moves on Bosses!)
          const isBossTarget = Boolean((target as any).isBoss?.());
          if (
            (lowerName === "dream eater" && target.status?.effect !== StatusEffect.SLEEP)
            || (OHKO_MOVES.has(lowerName) && isBossTarget)
          ) {
            candidates.push({
              action: baseOffset + i,
              score: -200,
              label: `${moveName}${tag} (fail)`,
            });
            continue;
          }

          const est = estimateMoveDamage(actingMon, move, target);
          const isAllyHittingAoe = Boolean(battle?.double && ALLY_HITTING_AOE_MOVES.has(lowerName));
          const isEnemyAoe = Boolean(battle?.double && (ENEMY_ONLY_AOE_MOVES.has(lowerName) || isAllyHittingAoe));
          const spreadMult = isEnemyAoe && aliveEnemies.length > 1 ? 0.75 : 1.0;
          const effectiveRatioCurHp = est.ratioCurrentHp * spreadMult;

          if (est.dmgRaw <= 0 && !isEnemyAoe) {
            // Immune (0x)
            candidates.push({
              action: baseOffset + i,
              score: -150,
              label: `${moveName}${tag} (0x)`,
            });
            continue;
          }

          const isReliableOhko = effectiveRatioCurHp >= 1.0;
          const expectedPct = Math.min(100, Math.round(effectiveRatioCurHp * 100));
          const turnsToKo =
            effectiveRatioCurHp > 0 ? Math.min(10, Math.ceil(1.0 / Math.max(0.05, effectiveRatioCurHp * est.acc))) : 10;
          const hitsTaken = Math.max(0, turnsToKo - (goesFirst ? 1 : 0));
          const expectedHpLoss = hitsTaken * totalThreatCurHp;

          let score: number;
          if (est.dmgRaw <= 0) {
            score = -60;
          } else if (isReliableOhko && goesFirst) {
            // BEST POSSIBLE OUTCOME: 0 HP lost, 1 turn!
            // Tie-break: strongly prefer 100% accuracy AND higher remaining PP (conserve low-PP nukes!)
            score = 200 + est.acc * 30 + ppRatio * 12 + Math.min(curPp, 25) * 0.4;
          } else if (isReliableOhko) {
            // OHKO going second: take 1 hit, finish in 1 turn
            score = 155 - totalThreatCurHp * 45 + est.acc * 25 + ppRatio * 8;
          } else {
            // Multi-turn KO: minimize turns AND expected HP loss, reward higher damage & accuracy.
            // Floor at -10 + damage so real attacks ALWAYS beat useless status moves (Wide Guard / Bulk Up = -35) on Multi-Bar Bosses!
            const rawMultiScore =
              115
              - turnsToKo * 14
              - expectedHpLoss * 65
              + Math.min(effectiveRatioCurHp, 1.0) * 35
              + est.acc * 12
              + ppRatio * 3;
            score = Math.max(-10 + Math.min(effectiveRatioCurHp, 1.0) * 25 + est.acc * 5, rawMultiScore);
          }

          // Double Battle: Spread-move secondary enemy damage bonus
          if (isEnemyAoe && aliveEnemies.length > 1) {
            const otherEnemy = aliveEnemies.find(e => e !== target);
            if (otherEnemy) {
              const otherEst = estimateMoveDamage(actingMon, move, otherEnemy);
              const otherRatio = otherEst.ratioCurrentHp * 0.75 * otherEst.acc;
              score += Math.min(1.0, otherRatio) * 45 + (otherRatio >= 1.0 ? 25 : 0);
            }
          }

          // Double Battle: Friendly-fire prevention for Earthquake/Surf/Discharge/etc.
          let allyWarnTag = "";
          if (isAllyHittingAoe && allyAlive && ally) {
            if (isAllyImmuneToMove(ally, move)) {
              score += 12; // Safe ally-immune AoE combo (e.g. Earthquake + Flying/Levitate)!
            } else {
              const allyEst = estimateMoveDamage(actingMon, move, ally);
              const allyDmgRatio = allyEst.ratioCurrentHp * 0.75;
              score -= allyDmgRatio * 130;
              if (allyDmgRatio >= 0.85) {
                score -= 220; // Never KO your own ally!
              }
              allyWarnTag = " [⚠️Ally]";
            }
          }

          // Double Battle: Focus-fire, Coordinated Turn-1 KO, and Overkill-Avoidance
          if (battle?.double && allyAlive) {
            const allyRatio = allyBestDmgRatio.get(target) ?? 0;
            if (!isReliableOhko && effectiveRatioCurHp + allyRatio >= 1.0 && effectiveRatioCurHp >= 0.25) {
              // Combined 2-mon damage secures a Turn-1 KO (huge in 2v2 and 2v1 Wave 200 Eternatus)!
              score += 48;
            }
            if (aliveEnemies.length > 1) {
              if (isReliableOhko) {
                score += 25;
              }
              if (fieldIndex === 1 && allyRatio >= 1.15 && target === focusTarget && !isEnemyAoe) {
                // Slot 0 ally already guarantees OHKO on focusTarget -> redirect Slot 1 to the other enemy!
                score -= 35;
              } else if (target === focusTarget && !isEnemyAoe) {
                score += 22;
              }
            }
          } else if (aliveEnemies.length > 1) {
            if (isReliableOhko) {
              score += 25;
            }
            if (target === focusTarget && !isEnemyAoe) {
              score += 22;
            }
          }

          // Double Battle: Recharge/2-turn moves (Eternabeam, Hyper Beam, Giga Impact) leave Carry helpless for a free KO!
          if (RECHARGE_OR_CHARGE_MOVES.has(lowerName) && !isReliableOhko) {
            score -= 95;
          }

          // Multi-bar Boss DoT damaging moves (Sappy Seed -> Leech Seed, Salt Cure -> 1/8 or 1/4 max HP per turn!)
          let dotTag = "";
          if (DAMAGING_BOSS_DOT_MOVES.has(lowerName) && (target as any).isBoss?.()) {
            const alreadySeeded = Boolean((target as any).getTag?.(BattlerTagType.SEEDED));
            const alreadySaltCured = Boolean((target as any).getTag?.(BattlerTagType.SALT_CURED));
            const targetIsGrass = (target.getTypes?.() ?? []).includes(PokemonType.GRASS);
            if (
              (lowerName === "sappy seed" && !alreadySeeded && !targetIsGrass)
              || (lowerName === "salt cure" && !alreadySaltCured)
            ) {
              score += 140;
              dotTag = " [Boss DoT]";
            }
          }

          const ohkoTag = isReliableOhko ? (goesFirst ? " [OHKO 0-DMG]" : " [OHKO]") : ` [~${expectedPct}%]`;
          candidates.push({
            action: baseOffset + i,
            score,
            label: `${moveName}${tag}${ohkoTag}${dotTag}${allyWarnTag}`,
          });
        }
      }

      if (!anyMoveUsable) {
        candidates.push({ action: ACTION_RANGES.MOVE_T0_START, score: 0, label: "Struggle" });
      }

      // 2. Score switching to each healthy bench Pokemon using apples-to-apples matchup comparison
      //    (prevents Double-Battle / Wave 200 Eternamax switch ping-pong loops!)
      const canSwitch = actingMon.canSwitch?.() ?? true;
      const battlerCount = battle?.getBattlerCount?.() ?? 1;
      const currentStayBest = candidates.reduce((m, c) => Math.max(m, c.score), -999);
      const stayMatchup = evaluateMonMatchup(actingMon, aliveEnemies, false);
      const isMultiBarBoss = aliveEnemies.some(
        e => Boolean((e as any).isBoss?.()) && ((e as any).bossSegments ?? 1) >= 2,
      );
      const hasPositiveDamageMove = candidates.some(c => c.action < ACTION_RANGES.SWITCH_START && c.score > -15);
      const switchMargin = isMultiBarBoss ? 90 : 40;
      const turnKey = `${battle?.waveIndex ?? 0}:${battle?.turn ?? 0}`;

      // In 2v1 Multi-Bar Boss battles (Wave 200 Eternamax), NEVER voluntarily switch if we have a real damaging move
      // (switching bleeds free hits & creates Slot-1 ping-pong loops instead of breaking Boss shields!)
      const allowDoubleSwitch = canSwitch && currentStayBest < 175 && !(isMultiBarBoss && hasPositiveDamageMove);

      if (allowDoubleSwitch) {
        for (let i = battlerCount; i < party.length && i < 6; i++) {
          const bench = party[i];
          if (!bench || bench.isFainted() || bench.isOnField?.()) {
            continue;
          }
          // In Double Battle, never let Slot 1 switch into the exact same bench slot Slot 0 already chose this turn
          if (fieldIndex === 1 && lastDoubleField0SwitchKey === turnKey && lastDoubleField0SwitchPartyIdx === i) {
            continue;
          }
          const benchMatchup = evaluateMonMatchup(bench, aliveEnemies, true);
          const switchGain = benchMatchup - stayMatchup - switchMargin;
          // Map switchGain relative to currentStayBest so switching ONLY wins when bench is strictly better by switchMargin!
          const switchScore = currentStayBest + switchGain;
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

        // Score catching wild Pokemon (Double-battle fallback path — uses same Team Synergy Evaluator)
        if (isCatchable) {
          const wave = battle?.waveIndex ?? 1;
          const catchEval = evaluateWildCatchValue(target, party, wave);
          for (let b = 0; b < POKEBALL_TIERS.length; b++) {
            const count = counts[POKEBALL_TIERS[b]] ?? 0;
            if (count <= 0) {
              continue;
            }
            const isMaster = POKEBALL_TIERS[b] === PokeballType.MASTER_BALL;
            if (isMaster && isBoss && wave >= 100) {
              candidates.push({ action: targetBase + b, score: 250, label: `Ném ${POKEBALL_NAMES[b]}` });
            } else if (!isMaster && catchEval.shouldCatch && targetHpRatio <= 0.35 && !isBoss) {
              candidates.push({
                action: targetBase + b,
                score: 130 + b * 4,
                label: `Ném ${POKEBALL_NAMES[b]} [${catchEval.reason}]`,
              });
            }
          }
        }
      }
    }
  } else if (phaseName === "SwitchPhase") {
    const battlerCount = battle?.getBattlerCount?.() ?? 1;
    const aliveEnemies = enemyField.filter((e): e is EnemyPokemon => Boolean(e && !e.isFainted()));
    // Upgrade #1: Use 3-turn Stockfish Alpha-Beta Search for 1v1 forced switches (replaces 1-ply heuristic!)
    if (!battle?.double && aliveEnemies.length === 1) {
      const swAb = runSwitchAlphaBetaSearch(scene, 3, 20, 2500);
      if (swAb && swAb.candidates.length > 0) {
        for (const c of swAb.candidates) {
          candidates.push({ action: c.action, score: c.score, label: `${c.label} (sw·d${swAb.depthReached})` });
        }
      }
    }
    if (candidates.length === 0) {
      const isMajorBossSwitch =
        (battle?.waveIndex ?? 0) === 200 || aliveEnemies.some(e => ((e as any).bossSegments ?? 0) >= 4);
      const mainBoss = aliveEnemies[0];
      for (let i = battlerCount; i < party.length && i < 6; i++) {
        const bench = party[i];
        if (!bench || bench.isFainted() || bench.isOnField?.()) {
          continue;
        }
        const benchHasAttackPp = (bench.getMoveset?.() ?? []).some(pm => {
          const mv = pm?.getMove?.();
          const maxPp = Math.max(1, pm?.getMovePp?.() ?? mv?.pp ?? 1);
          const curPp = Math.max(0, maxPp - (pm?.ppUsed ?? 0));
          return mv && mv.category !== MoveCategory.STATUS && (mv.power ?? 0) > 0 && curPp > 0;
        });
        let matchup = evaluateMonMatchup(bench, aliveEnemies, false);
        // Never send out a 0-PP / Curse-only bench mon in Wave 200 Eternamax ahead of live attackers!
        if (!benchHasAttackPp) {
          matchup -= 500;
        }
        // Against Wave 200 Eternamax / multi-bar Raid Bosses, strongly prioritize actual DPS & Boss DoTs
        // over passive resists (prevents sending ~2% dmg Swalot ahead of 2x-SE Great Tusk / Xatu!).
        if (isMajorBossSwitch && mainBoss) {
          const bossMaxHp = Math.max(1, mainBoss.getMaxHp?.() ?? 1);
          let bestBossDmgPct = 0;
          let hasBossUtil = false;
          for (const pm of bench.getMoveset?.() ?? []) {
            const mv = pm?.getMove?.();
            const maxPp = Math.max(1, pm?.getMovePp?.() ?? mv?.pp ?? 1);
            const curPp = Math.max(0, maxPp - (pm?.ppUsed ?? 0));
            if (!mv || curPp <= 0) {
              continue;
            }
            const mn = String(mv.name ?? "").toLowerCase();
            if (
              mn === "sappy seed"
              || mn === "leech seed"
              || mn === "salt cure"
              || mn === "powder"
              || (mn === "curse" && (bench.getTypes?.() ?? []).includes(PokemonType.GHOST))
            ) {
              hasBossUtil = true;
            }
            if (mv.category !== MoveCategory.STATUS && (mv.power ?? 0) > 0) {
              const est = estimateMoveDamage(bench, mv, mainBoss, false);
              const pct = Math.min(0.4, est / bossMaxHp);
              if (pct > bestBossDmgPct) {
                bestBossDmgPct = pct;
              }
            }
          }
          matchup += bestBossDmgPct * 420 + (hasBossUtil ? 95 : 0);
        }
        candidates.push({
          action: ACTION_RANGES.SWITCH_START + i,
          score: matchup,
          label: `Tung ${bench.name ?? `Slot ${i + 1}`}`,
        });
      }
    }
  } else if (phaseName === "LearnMovePhase") {
    const phase = scene.phaseManager.getCurrentPhase() as any;
    const moveId = phase?.moveId as number;
    const mon = phase?.getPokemon?.() as PlayerPokemon | undefined;
    const newMove = allMoves[moveId];

    if (mon && newMove) {
      const existingMoves = (mon.getMoveset?.() ?? []).map(pm => pm?.getMove?.());
      // Include `newMove` when scoring existing moves so a strict same-type upgrade (e.g. Psychic > Mist Ball)
      // properly penalizes the weaker duplicate instead of overwriting vital coverage like Fusion Flare!
      const all5Moves = [...existingMoves, newMove];
      const newScore = scoreMoveForLearnset(mon, newMove, existingMoves);
      let worstIdx = -1;
      let worstScore = Number.POSITIVE_INFINITY;
      for (let i = 0; i < Math.min(4, existingMoves.length); i++) {
        const s = scoreMoveForLearnset(mon, existingMoves[i], all5Moves);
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
  const filteredCandidates =
    bannedActions && bannedActions.size > 0 ? candidates.filter(c => !bannedActions.has(c.action)) : candidates;
  const finalPool = filteredCandidates.length > 0 ? filteredCandidates : candidates;
  const top3 = finalPool.slice(0, 3);
  // Softmax over top3 scores (scaled by temperature 25) for intuitive confidence % display on HUD
  const maxS = top3[0].score;
  const exps = top3.map(c => Math.exp((c.score - maxS) / 25));
  const sumExp = exps.reduce((a, b) => a + b, 0) || 1;

  // Record Slot 0's switch target in Double Battles so Slot 1 won't double-select the same bench Pokemon
  if (phaseName === "CommandPhase" && battle?.double) {
    const fieldIndex = (scene.phaseManager.getCurrentPhase() as any)?.fieldIndex ?? 0;
    const turnKey = `${battle?.waveIndex ?? 0}:${battle?.turn ?? 0}`;
    if (fieldIndex === 0) {
      if (top3[0].action >= ACTION_RANGES.SWITCH_START && top3[0].action < ACTION_RANGES.SWITCH_START + 6) {
        lastDoubleField0SwitchKey = turnKey;
        lastDoubleField0SwitchPartyIdx = top3[0].action - ACTION_RANGES.SWITCH_START;
      } else {
        lastDoubleField0SwitchKey = turnKey;
        lastDoubleField0SwitchPartyIdx = -1;
      }
    }
  }

  return {
    action: top3[0].action,
    value: Math.round(top3[0].score) / 10,
    top_actions: top3.map((c, idx) => ({
      action: c.action,
      prob: Math.round((exps[idx] / sumExp) * 1000) / 1000,
      score: Math.round(c.score * 10) / 10,
      label: c.label,
    })),
  };
}
