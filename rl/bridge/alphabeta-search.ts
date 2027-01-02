import type { BattleScene } from "#app/battle-scene";
import { TerrainType } from "#data/terrain";
import { getTypeDamageMultiplier } from "#data/type";
import { BattlerTagType } from "#enums/battler-tag-type";
import { BerryType } from "#enums/berry-type";
import { MoveCategory } from "#enums/move-category";
import { MoveFlags } from "#enums/move-flags";
import { PokemonType } from "#enums/pokemon-type";
import { Stat } from "#enums/stat";
import { StatusEffect } from "#enums/status-effect";
import { WeatherType } from "#enums/weather-type";
import type { Pokemon } from "#field/pokemon";
import {
  AttackTypeBoosterModifier,
  BerryModifier,
  HitHealModifier,
  PokemonHeldItemModifier,
  TurnHealModifier,
} from "#modifiers/modifier";
import { wasPlayerSwitchLastTurn } from "./action-executor";
import { ACTION_RANGES } from "./protocol";

const NUM_REGULAR_TYPES = 18;

interface SimMove {
  index: number;
  name: string;
  lowerName: string;
  type: PokemonType;
  category: MoveCategory;
  power: number;
  accuracy: number;
  priority: number;
  pp: number;
  maxPp: number;
  usable: boolean;
  flags: number;
  hasSecondaryEffect: boolean;
}

interface SimMon {
  partyIndex: number;
  name: string;
  level: number;
  hp: number;
  maxHp: number;
  types: PokemonType[];
  baseTypes: PokemonType[];
  isTerastallized: boolean;
  teraType: PokemonType;
  ability: string;
  passiveAbility: string;
  hasAirBalloon: boolean;
  disguiseIntact: boolean;
  isBladeForme: boolean;
  semiInvulnerable: boolean;
  bossSegments: number;
  bossSegmentIndex: number;
  stats: [number, number, number, number, number, number]; // HP, ATK, DEF, SPATK, SPDEF, SPD
  stages: [number, number, number, number, number, number]; // dummy0, ATK, DEF, SPATK, SPDEF, SPD
  status: StatusEffect;
  sleepTurns: number;
  protectedLastTurn: boolean;
  lockedMoveIdx: number;
  lockTurns: number;
  seeded: boolean;
  leftoversStacks: number;
  shellBellStacks: number;
  multiLensStacks: number;
  wideLensStacks: number;
  reviverSeed: boolean;
  sitrusBerries: number;
  lumBerries: number;
  enigmaBerries: number;
  leppaBerries: number;
  liechiBerries: number;
  ganlonBerries: number;
  petayaBerries: number;
  apicotBerries: number;
  salacBerries: number;
  lansatBerries: number;
  starfBerries: number;
  hasToxicOrb: boolean;
  hasFlameOrb: boolean;
  whiteHerbs: number;
  hasBaton: boolean;
  taunted: boolean;
  confused: boolean;
  cursed: boolean;
  saltCured: boolean;
  encoredMoveIdx: number;
  substituteHp: number;
  perishTurns: number;
  soulDewStacks: number;
  critBoost: number;
  hasItem: boolean;
  turnCount: number;
  supremeOverlordMult: number;
  glaiveVulnerable?: boolean;
  typeBoosts: Record<number, number>;
  moves: SimMove[];
}

interface SimState {
  playerParty: SimMon[];
  enemyParty: SimMon[];
  pActive: number;
  eActive: number;
  weather: WeatherType;
  terrain: TerrainType;
  trickRoom: boolean;
  isEternatusPhase1?: boolean;
  playerReflect: boolean;
  playerLightScreen: boolean;
  playerTailwind: boolean;
  enemyTailwind: boolean;
  playerStickyWeb: boolean;
  enemyStickyWeb: boolean;
  playerToxicSpikes: number;
  enemyToxicSpikes: number;
  enemyReflect: boolean;
  enemyLightScreen: boolean;
  enemyStealthRock: boolean;
  enemySpikes: number;
  turns: number;
  ppSpent: number;
}

export interface AlphaBetaCandidate {
  action: number;
  score: number;
  label: string;
}

export interface AlphaBetaResult {
  bestAction: number;
  bestScore: number;
  depthReached: number;
  nodesSearched: number;
  prunes: number;
  candidates: AlphaBetaCandidate[];
}

const IS_HEADLESS_NODE = typeof process !== "undefined" && Boolean((process as any).versions?.node);

const LOCK_IN_MOVES = new Set(["outrage", "petal dance", "thrash", "raging fury"]);

const PROTECT_MOVES = new Set([
  "protect",
  "detect",
  "king's shield",
  "spiky shield",
  "baneful bunker",
  "silk trap",
  "obstruct",
]);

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
  "rest",
  "strength sap",
]);

const DOUBLE_HIT_MOVES = new Set([
  "double kick",
  "bonemerang",
  "dual wingbeat",
  "dragon darts",
  "double hit",
  "dual chop",
  "gear grind",
  "twineedle",
  "tachyon cutter",
]);

const MULTI_HIT_MOVES = new Set([
  "bullet seed",
  "icicle spear",
  "rock blast",
  "pin missile",
  "water shuriken",
  "bone rush",
  "scale shot",
  "fury swipes",
  "fury attack",
  "arm thrust",
  "tail slap",
  "surging strikes",
  "triple axel",
  "population bomb",
]);

const HP_SCALED_MOVES = new Set(["dragon energy", "eruption", "water spout"]);
const FIRST_TURN_ONLY_MOVES = new Set(["fake out", "first impression"]);
const SELF_KO_MOVES = new Set(["explosion", "self-destruct", "misty explosion", "final gambit", "memento"]);
const PIVOT_MOVES = new Set(["u-turn", "volt switch", "flip turn", "parting shot"]);
const WEIGHT_OR_SPEED_MOVES = new Set([
  "grass knot",
  "low kick",
  "heavy slam",
  "heat crash",
  "gyro ball",
  "electro ball",
]);
const ALWAYS_CRIT_MOVES = new Set([
  "wicked blow",
  "flower trick",
  "surging strikes",
  "storm throw",
  "frost breath",
  "zippy zap",
]);

const HIGH_CRIT_MOVES = new Set([
  "stone edge",
  "leaf blade",
  "night slash",
  "cross chop",
  "psycho cut",
  "shadow claw",
  "crabhammer",
  "aqua cutter",
  "spacial rend",
  "aeroblast",
  "drill run",
  "slash",
  "air cutter",
  "ivy cudgel",
  "triple arrows",
  "dire claw",
  "snipe shot",
  "esper wing",
  "blaze kick",
  "cross poison",
  "karate chop",
  "razor leaf",
  "poison tail",
  "attack order",
  "shadow blast",
]);
const BOUNCEABLE_STATUS_MOVES = new Set([
  "leech seed",
  "will-o-wisp",
  "thunder wave",
  "glare",
  "spore",
  "sleep powder",
  "hypnosis",
  "yawn",
  "dark void",
  "toxic",
]);

function getEffectivePriority(attacker: SimMon, move: SimMove): number {
  let prio = move.priority ?? 0;
  if (hasAbility(attacker, "prankster") && move.category === MoveCategory.STATUS) {
    prio += 1;
  }
  if (hasAbility(attacker, "triage") && (HEAL_MOVES.has(move.lowerName) || DRAIN_MOVES.has(move.lowerName))) {
    prio += 3;
  }
  if (hasAbility(attacker, "gale wings") && move.type === PokemonType.FLYING && attacker.hp >= attacker.maxHp) {
    prio += 1;
  }
  return prio;
}

const DOUBLE_ALLY_AOE_MOVES = new Set([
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
]);

const DOUBLE_ENEMY_AOE_MOVES = new Set([
  "dragon energy",
  "eruption",
  "water spout",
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
  "origin pulse",
  "precipice blades",
  "thousand arrows",
  "thousand waves",
  "land's wrath",
  "core enforcer",
  "nihil light",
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

const DOUBLE_OHKO_MOVES = new Set(["fissure", "sheer cold", "guillotine", "horn drill", "destiny bond"]);

const RECHARGE_MOVES = new Set([
  "eternabeam",
  "hyper beam",
  "giga impact",
  "blast burn",
  "frenzy plant",
  "hydro cannon",
  "rock wrecker",
  "roar of time",
  "prismatic laser",
  "meteor assault",
]);

const TWO_TURN_CHARGE_MOVES = new Set([
  "future sight",
  "doom desire",
  "sky attack",
  "razor wind",
  "solar beam",
  "solar blade",
  "skull bash",
  "meteor beam",
  "electro shot",
  "fly",
  "dig",
  "dive",
  "bounce",
  "phantom force",
  "shadow force",
  "freeze shock",
  "ice burn",
  "sky drop",
]);

const PSYSHOCK_MOVES = new Set(["psyshock", "psystrike", "secret sword"]);

const DRAIN_MOVES = new Set([
  "giga drain",
  "drain punch",
  "bitter blade",
  "horn leech",
  "parabolic charge",
  "draining kiss",
  "oblivion wing",
  "matcha gotcha",
  "leech life",
  "mega drain",
  "absorb",
  "bouncy bubble",
]);

const SELF_SPATK_DROP2_MOVES = new Set(["draco meteor", "overheat", "leaf storm", "psycho boost", "fleur cannon"]);
const SELF_DEF_DROP_MOVES = new Set(["close combat", "dragon ascent", "headlong rush", "armor cannon", "superpower"]);

const RECOIL_MOVES = new Set([
  "flare blitz",
  "brave bird",
  "double-edge",
  "wild charge",
  "head smash",
  "wood hammer",
  "take down",
  "wave crash",
  "volt tackle",
  "head charge",
  "submission",
]);

function hasAbility(mon: SimMon, name: string): boolean {
  return mon.ability === name || mon.passiveAbility === name;
}

function abilityTypeMultiplier(moveType: PokemonType, defender: SimMon, baseTypeEff: number): number {
  if (hasAbility(defender, "wonder guard") && baseTypeEff < 2) {
    return 0;
  }
  if (
    moveType === PokemonType.GROUND
    && (hasAbility(defender, "levitate") || hasAbility(defender, "earth eater") || defender.hasAirBalloon)
  ) {
    return 0;
  }
  if (
    moveType === PokemonType.FIRE
    && (hasAbility(defender, "flash fire") || hasAbility(defender, "well-baked body"))
  ) {
    return 0;
  }
  if (
    moveType === PokemonType.WATER
    && (hasAbility(defender, "water absorb") || hasAbility(defender, "storm drain") || hasAbility(defender, "dry skin"))
  ) {
    return 0;
  }
  if (
    moveType === PokemonType.ELECTRIC
    && (hasAbility(defender, "volt absorb")
      || hasAbility(defender, "lightning rod")
      || hasAbility(defender, "motor drive"))
  ) {
    return 0;
  }
  if (moveType === PokemonType.GRASS && hasAbility(defender, "sap sipper")) {
    return 0;
  }
  if ((moveType === PokemonType.FIRE || moveType === PokemonType.ICE) && hasAbility(defender, "thick fat")) {
    return baseTypeEff * 0.5;
  }
  if (moveType === PokemonType.GHOST && hasAbility(defender, "purifying salt")) {
    return baseTypeEff * 0.5;
  }
  if (moveType === PokemonType.FIRE && hasAbility(defender, "heatproof")) {
    return baseTypeEff * 0.5;
  }
  if (moveType === PokemonType.FIRE && hasAbility(defender, "dry skin")) {
    return baseTypeEff * 1.25;
  }
  return baseTypeEff;
}

function weatherTerrainMultiplier(
  moveType: PokemonType,
  weather: WeatherType,
  terrain: TerrainType,
  attackerGrounded: boolean,
  defenderGrounded: boolean,
): number {
  let mult = 1.0;
  if (weather === WeatherType.SUNNY || weather === WeatherType.HARSH_SUN) {
    if (moveType === PokemonType.FIRE) {
      mult *= 1.5;
    }
    if (moveType === PokemonType.WATER) {
      mult *= weather === WeatherType.HARSH_SUN ? 0 : 0.5;
    }
  } else if (weather === WeatherType.RAIN || weather === WeatherType.HEAVY_RAIN) {
    if (moveType === PokemonType.WATER) {
      mult *= 1.5;
    }
    if (moveType === PokemonType.FIRE) {
      mult *= weather === WeatherType.HEAVY_RAIN ? 0 : 0.5;
    }
  }
  if (attackerGrounded) {
    if (terrain === TerrainType.ELECTRIC && moveType === PokemonType.ELECTRIC) {
      mult *= 1.3;
    }
    if (terrain === TerrainType.GRASSY && moveType === PokemonType.GRASS) {
      mult *= 1.3;
    }
    if (terrain === TerrainType.PSYCHIC && moveType === PokemonType.PSYCHIC) {
      mult *= 1.3;
    }
  }
  if (defenderGrounded && terrain === TerrainType.MISTY && moveType === PokemonType.DRAGON) {
    mult *= 0.5;
  }
  return mult;
}

function isGrounded(mon: SimMon): boolean {
  return !mon.types.includes(PokemonType.FLYING) && !hasAbility(mon, "levitate") && !mon.hasAirBalloon;
}

function stageMult(stage: number): number {
  const s = Math.max(-6, Math.min(6, stage));
  return s >= 0 ? (2 + s) / 2 : 2 / (2 - s);
}

function effStat(mon: SimMon, stat: Stat, ignoreStages = false, weather: WeatherType = WeatherType.NONE): number {
  let base = mon.stats[stat];
  // Aegislash Stance Change: Shield Forme (high Def/SpDef, low Atk/SpAtk) vs Blade Forme (swapped!)
  if (hasAbility(mon, "stance change")) {
    const hi = Math.max(mon.stats[Stat.ATK], mon.stats[Stat.DEF]);
    const lo = Math.min(mon.stats[Stat.ATK], mon.stats[Stat.DEF]);
    if (mon.isBladeForme) {
      if (stat === Stat.ATK || stat === Stat.SPATK) {
        base = hi;
      } else if (stat === Stat.DEF || stat === Stat.SPDEF) {
        base = lo;
      }
    } else if (stat === Stat.ATK || stat === Stat.SPATK) {
      base = lo;
    } else if (stat === Stat.DEF || stat === Stat.SPDEF) {
      base = hi;
    }
  }
  let v = base * (ignoreStages ? 1.0 : stageMult(mon.stages[stat] ?? 0));
  if (stat === Stat.SPD) {
    if (mon.status === StatusEffect.PARALYSIS) {
      v *= 0.5;
    }
    if (
      ((weather === WeatherType.RAIN || weather === WeatherType.HEAVY_RAIN) && hasAbility(mon, "swift swim"))
      || ((weather === WeatherType.SUNNY || weather === WeatherType.HARSH_SUN) && hasAbility(mon, "chlorophyll"))
      || (weather === WeatherType.SANDSTORM && hasAbility(mon, "sand rush"))
      || (weather === WeatherType.SNOW && hasAbility(mon, "slush rush"))
    ) {
      v *= 2.0;
    }
  }
  if (stat === Stat.ATK && mon.status === StatusEffect.BURN && !hasAbility(mon, "guts")) {
    v *= 0.5;
  }
  if (stat === Stat.ATK && mon.status !== StatusEffect.NONE && hasAbility(mon, "guts")) {
    v *= 1.5;
  }
  if ((stat === Stat.ATK || stat === Stat.SPD) && mon.turnCount <= 5 && hasAbility(mon, "slow start")) {
    v *= 0.5;
  }
  if ((stat === Stat.ATK || stat === Stat.SPATK) && mon.hp <= mon.maxHp * 0.5 && hasAbility(mon, "defeatist")) {
    v *= 0.5;
  }
  return Math.max(1, v);
}

const LIQUID_VOICE_SOUND_MOVES = new Set([
  "hyper voice",
  "boomburst",
  "uproar",
  "round",
  "echoed voice",
  "snore",
  "alluring voice",
  "disarming voice",
  "relic song",
  "sparkling aria",
  "snarl",
  "bug buzz",
  "overdrive",
  "clanging scales",
  "torch song",
  "psychic noise",
]);

function resolveEffectiveMoveType(attacker: SimMon, move: SimMove): { effType: PokemonType; typeChangeMult: number } {
  if (hasAbility(attacker, "normalize")) {
    return { effType: PokemonType.NORMAL, typeChangeMult: 1.2 };
  }
  if (move.type === PokemonType.NORMAL) {
    if (hasAbility(attacker, "pixilate")) {
      return { effType: PokemonType.FAIRY, typeChangeMult: 1.2 };
    }
    if (hasAbility(attacker, "aerilate")) {
      return { effType: PokemonType.FLYING, typeChangeMult: 1.2 };
    }
    if (hasAbility(attacker, "refrigerate")) {
      return { effType: PokemonType.ICE, typeChangeMult: 1.2 };
    }
    if (hasAbility(attacker, "galvanize")) {
      return { effType: PokemonType.ELECTRIC, typeChangeMult: 1.2 };
    }
  }
  if (hasAbility(attacker, "liquid voice") && LIQUID_VOICE_SOUND_MOVES.has(move.lowerName)) {
    return { effType: PokemonType.WATER, typeChangeMult: 1.0 };
  }
  return { effType: move.type, typeChangeMult: 1.0 };
}

function typeEff(atkType: PokemonType, defTypes: PokemonType[], bypassGhostImmunity = false): number {
  if (atkType < 0 || atkType >= NUM_REGULAR_TYPES) {
    return 1;
  }
  let mult = 1;
  for (const t of defTypes) {
    if (t >= 0 && t < NUM_REGULAR_TYPES) {
      if (
        bypassGhostImmunity
        && t === PokemonType.GHOST
        && (atkType === PokemonType.NORMAL || atkType === PokemonType.FIGHTING)
      ) {
        continue;
      }
      mult *= getTypeDamageMultiplier(atkType, t);
    }
  }
  return mult;
}

function isPrimalWeather(w: WeatherType): boolean {
  return w === WeatherType.HARSH_SUN || w === WeatherType.HEAVY_RAIN || w === WeatherType.STRONG_WINDS;
}

/**
 * Cloud Nine / Air Lock (e.g. Rayquaza, Golduck, Altaria) suppresses ALL active weather effects while on field!
 */
function getEffectiveWeather(weather: WeatherType, ...activeMons: Array<SimMon | undefined>): WeatherType {
  if (weather === WeatherType.NONE) {
    return WeatherType.NONE;
  }
  for (const m of activeMons) {
    if (m && m.hp > 0 && (hasAbility(m, "cloud nine") || hasAbility(m, "air lock"))) {
      return WeatherType.NONE;
    }
  }
  return weather;
}

function trySetWeather(state: { weather: WeatherType }, newWeather: WeatherType): void {
  // Normal weather CANNOT overwrite Primal/Mega weather (Harsh Sun, Heavy Rain, Strong Winds)!
  if (isPrimalWeather(state.weather) && !isPrimalWeather(newWeather)) {
    return;
  }
  state.weather = newWeather;
}

/**
 * Simulate Weather & Terrain overwrite when a Pokemon enters the battlefield.
 */
function applyEntryWeatherTerrain(
  mon: SimMon | undefined,
  state: { weather: WeatherType; terrain: TerrainType },
): void {
  if (!mon || mon.hp <= 0) {
    return;
  }
  if (hasAbility(mon, "desolate land")) {
    trySetWeather(state, WeatherType.HARSH_SUN);
  } else if (hasAbility(mon, "primordial sea")) {
    trySetWeather(state, WeatherType.HEAVY_RAIN);
  } else if (hasAbility(mon, "delta stream")) {
    trySetWeather(state, WeatherType.STRONG_WINDS);
  } else if (hasAbility(mon, "drought") || hasAbility(mon, "orichalcum pulse")) {
    trySetWeather(state, WeatherType.SUNNY);
  } else if (hasAbility(mon, "drizzle")) {
    trySetWeather(state, WeatherType.RAIN);
  } else if (hasAbility(mon, "sand stream")) {
    trySetWeather(state, WeatherType.SANDSTORM);
  } else if (hasAbility(mon, "snow warning")) {
    trySetWeather(state, WeatherType.SNOW);
  }

  if (hasAbility(mon, "electric surge") || hasAbility(mon, "hadron engine")) {
    state.terrain = TerrainType.ELECTRIC;
  } else if (hasAbility(mon, "grassy surge")) {
    state.terrain = TerrainType.GRASSY;
  } else if (hasAbility(mon, "psychic surge")) {
    state.terrain = TerrainType.PSYCHIC;
  } else if (hasAbility(mon, "misty surge")) {
    state.terrain = TerrainType.MISTY;
  }
}

/**
 * Simulate Weather & Terrain overwrite from field-changing moves (Rain Dance, Sunny Day, Ice Spinner, etc.).
 */
function applyMoveWeatherTerrain(
  move: SimMove | undefined,
  state: { weather: WeatherType; terrain: TerrainType },
): void {
  if (!move) {
    return;
  }
  const n = move.lowerName;
  if (n === "sunny day") {
    trySetWeather(state, WeatherType.SUNNY);
  } else if (n === "rain dance") {
    trySetWeather(state, WeatherType.RAIN);
  } else if (n === "sandstorm") {
    trySetWeather(state, WeatherType.SANDSTORM);
  } else if (n === "snowscape" || n === "hail" || n === "chilly reception") {
    trySetWeather(state, WeatherType.SNOW);
  } else if (n === "electric terrain") {
    state.terrain = TerrainType.ELECTRIC;
  } else if (n === "grassy terrain") {
    state.terrain = TerrainType.GRASSY;
  } else if (n === "psychic terrain") {
    state.terrain = TerrainType.PSYCHIC;
  } else if (n === "misty terrain") {
    state.terrain = TerrainType.MISTY;
  } else if (n === "ice spinner" || n === "steel roller") {
    state.terrain = TerrainType.NONE;
  }
}

function getEffectiveAccuracy(attacker: SimMon, move: SimMove, defender: SimMon, weather: WeatherType): number {
  const effWeather = getEffectiveWeather(weather, attacker, defender);
  if (move.accuracy >= 1.0) {
    return 1.0;
  }
  if (attacker.ability === "no guard" || defender.ability === "no guard") {
    return 1.0;
  }
  if (
    (effWeather === WeatherType.RAIN || effWeather === WeatherType.HEAVY_RAIN)
    && (move.lowerName === "thunder" || move.lowerName === "hurricane")
  ) {
    return 1.0;
  }
  if (effWeather === WeatherType.SNOW && move.lowerName === "blizzard") {
    return 1.0;
  }
  let acc = move.accuracy;
  if (attacker.ability === "compound eyes") {
    acc *= 1.3;
  } else if (attacker.ability === "victory star") {
    acc *= 1.1;
  } else if (attacker.ability === "hustle" && move.category === MoveCategory.PHYSICAL) {
    acc *= 0.8;
  }
  if (attacker.wideLensStacks > 0) {
    acc += 0.05 * attacker.wideLensStacks;
  }
  return Math.max(0.1, Math.min(1.0, acc));
}

function calcDamage(
  attacker: SimMon,
  move: SimMove,
  defender: SimMon,
  weather: WeatherType = WeatherType.NONE,
  terrain: TerrainType = TerrainType.NONE,
  includeAccuracy = false,
  enemyReflect = false,
  enemyLightScreen = false,
  isEnemyAttack = false,
): number {
  if (move.category === MoveCategory.STATUS) {
    return 0;
  }
  const basePower = WEIGHT_OR_SPEED_MOVES.has(move.lowerName) ? 80 : move.power;
  if (basePower <= 0) {
    return 0;
  }
  // Group 1: Conditional-fail moves (Fake Out / First Impression on turn 2+, Dream Eater on awake target,
  // Poltergeist on itemless target, Last Resort before all other moves used)
  if (FIRST_TURN_ONLY_MOVES.has(move.lowerName) && attacker.turnCount > 1) {
    return 0;
  }
  if (move.lowerName === "dream eater" && defender.status !== StatusEffect.SLEEP) {
    return 0;
  }
  if (move.lowerName === "poltergeist" && !defender.hasItem) {
    return 0;
  }
  if (move.lowerName === "last resort") {
    return 0;
  }
  const effWeather = getEffectiveWeather(weather, attacker, defender);
  const { effType, typeChangeMult } = resolveEffectiveMoveType(attacker, move);
  const bypassGhostImmunity = hasAbility(attacker, "scrappy") || hasAbility(attacker, "mind's eye");
  let rawEff = typeEff(effType, defender.types, bypassGhostImmunity);
  // Nihil Light hits Fairy types neutrally (1x instead of 0x immunity, src/data/moves/move.ts:6260)
  if (
    move.lowerName === "nihil light"
    && effType === PokemonType.DRAGON
    && defender.types.includes(PokemonType.FAIRY)
  ) {
    rawEff = 1;
    for (const dt of defender.types) {
      if (dt !== PokemonType.FAIRY) {
        rawEff *= getTypeDamageMultiplier(effType, dt);
      }
    }
  }
  // Thousand Arrows hits Flying types & Levitate neutrally (ignores Ground immunity and grounds target!)
  let eff: number;
  if (move.lowerName === "thousand arrows" && effType === PokemonType.GROUND) {
    if (defender.types.includes(PokemonType.FLYING)) {
      rawEff = 1;
      for (const dt of defender.types) {
        if (dt !== PokemonType.FLYING) {
          rawEff *= getTypeDamageMultiplier(effType, dt);
        }
      }
    }
    eff = rawEff; // Also bypasses Levitate & Air Balloon!
  } else {
    eff = abilityTypeMultiplier(effType, defender, rawEff);
  }
  // Delta Stream (STRONG_WINDS — Wave 195 Mega Rayquaza!): removes Flying-type weaknesses (Ice/Electric/Rock),
  // unless suppressed by Cloud Nine / Air Lock!
  if (
    effWeather === WeatherType.STRONG_WINDS
    && defender.types.includes(PokemonType.FLYING)
    && getTypeDamageMultiplier(effType, PokemonType.FLYING) > 1
  ) {
    eff /= 2;
  }
  if (eff <= 0) {
    return 0;
  }

  const ignoreDefAb =
    hasAbility(attacker, "mold breaker") || hasAbility(attacker, "teravolt") || hasAbility(attacker, "turboblaze");

  // Group 4: Wonder Guard (Shedinja) blocks everything except Super Effective (>=2x)!
  if (!ignoreDefAb && hasAbility(defender, "wonder guard") && eff < 2.0) {
    return 0;
  }

  // Group 5: Priority-blocking Terrain (Psychic Terrain) & Abilities (Queenly Majesty / Dazzling / Armor Tail)
  const effPrio = getEffectivePriority(attacker, move);
  if (effPrio > 0) {
    if (terrain === TerrainType.PSYCHIC && isGrounded(defender)) {
      return 0;
    }
    if (
      !ignoreDefAb
      && (hasAbility(defender, "queenly majesty")
        || hasAbility(defender, "dazzling")
        || hasAbility(defender, "armor tail"))
    ) {
      return 0;
    }
  }

  // Semi-invulnerable target (Fly, Bounce, Dig, Dive, Phantom Force) dodges normal moves this turn!
  if (defender.semiInvulnerable && !hasAbility(attacker, "no guard")) {
    return 0;
  }

  // Disguise / Ice Face blocks the first hit!
  if (
    defender.disguiseIntact
    && !hasAbility(attacker, "mold breaker")
    && !hasAbility(attacker, "teravolt")
    && !hasAbility(attacker, "turboblaze")
    && (hasAbility(defender, "disguise")
      || (hasAbility(defender, "ice face") && move.category === MoveCategory.PHYSICAL))
  ) {
    return 0;
  }

  const ignoreDefStages =
    hasAbility(attacker, "unaware")
    || move.lowerName === "nihil light"
    || move.lowerName === "sacred sword"
    || move.lowerName === "chip away"
    || move.lowerName === "darkest lariat";
  const ignoreAtkStages = hasAbility(defender, "unaware");

  const isPhys = move.category === MoveCategory.PHYSICAL;
  let atk: number;
  if (move.lowerName === "body press") {
    atk = effStat(attacker, Stat.DEF, ignoreAtkStages);
  } else if (move.lowerName === "foul play") {
    atk = effStat(defender, Stat.ATK, ignoreDefStages);
  } else {
    atk = effStat(attacker, isPhys ? Stat.ATK : Stat.SPATK, ignoreAtkStages);
    // Audit Fix: Facade ignores Burn's 0.5x Atk penalty!
    if (move.lowerName === "facade" && attacker.status === StatusEffect.BURN && !hasAbility(attacker, "guts")) {
      atk *= 2.0;
    }
    if (isPhys && (hasAbility(attacker, "huge power") || hasAbility(attacker, "pure power"))) {
      atk *= 2.0;
    }
    if (isPhys && hasAbility(attacker, "gorilla tactics")) {
      atk *= 1.5;
    }
    // Paradox signature offensive boosts: Orichalcum Pulse (+33% Atk in Sun), Hadron Engine (+33% SpAtk in Electric Terrain)
    if (
      isPhys
      && hasAbility(attacker, "orichalcum pulse")
      && (effWeather === WeatherType.SUNNY || effWeather === WeatherType.HARSH_SUN)
    ) {
      atk *= 1.3333;
    } else if (!isPhys && hasAbility(attacker, "hadron engine") && terrain === TerrainType.ELECTRIC) {
      atk *= 1.3333;
    }
    // Treasures of Ruin defensive auras: Tablets of Ruin (-25% foe Atk), Vessel of Ruin (-25% foe SpAtk)
    if (isPhys && hasAbility(defender, "tablets of ruin") && !hasAbility(attacker, "tablets of ruin")) {
      atk *= 0.75;
    } else if (!isPhys && hasAbility(defender, "vessel of ruin") && !hasAbility(attacker, "vessel of ruin")) {
      atk *= 0.75;
    }
  }
  const defenderBlocksCrit =
    !ignoreDefAb && (hasAbility(defender, "battle armor") || hasAbility(defender, "shell armor"));
  const critStage =
    (attacker.critBoost ?? 0)
    + (hasAbility(attacker, "super luck") ? 1 : 0)
    + (HIGH_CRIT_MOVES.has(move.lowerName) ? 1 : 0);
  const isAlwaysCrit = !defenderBlocksCrit && (ALWAYS_CRIT_MOVES.has(move.lowerName) || critStage >= 3);
  const defStatIdx = PSYSHOCK_MOVES.has(move.lowerName) ? Stat.DEF : isPhys ? Stat.DEF : Stat.SPDEF;
  // Always-Crit moves (Wicked Blow, Flower Trick, Surging Strikes, or Stage 3+ Focus Energy + High-Crit!) ignore positive Def/SpDef boosts!
  const ignorePosDef = isAlwaysCrit && (defender.stages[defStatIdx] ?? 0) > 0;
  let def = effStat(defender, defStatIdx, ignoreDefStages || ignorePosDef);
  // Treasures of Ruin offensive auras: Sword of Ruin (-25% foe Def), Beads of Ruin (-25% foe SpDef)
  if (defStatIdx === Stat.DEF && hasAbility(attacker, "sword of ruin") && !hasAbility(defender, "sword of ruin")) {
    def *= 0.75;
  } else if (
    defStatIdx === Stat.SPDEF
    && hasAbility(attacker, "beads of ruin")
    && !hasAbility(defender, "beads of ruin")
  ) {
    def *= 0.75;
  }
  // Audit Fix: Gen 9 Weather defense boosts (Snow +50% Ice Def, Sandstorm +50% Rock SpDef, suppressed by Cloud Nine/Air Lock!)
  if (effWeather === WeatherType.SNOW && defStatIdx === Stat.DEF && defender.types.includes(PokemonType.ICE)) {
    def *= 1.5;
  } else if (
    effWeather === WeatherType.SANDSTORM
    && defStatIdx === Stat.SPDEF
    && defender.types.includes(PokemonType.ROCK)
  ) {
    def *= 1.5;
  }

  let power = basePower;
  // Group 3: Dynamic-power moves (Stored Power / Power Trip, Facade, Hex, Venoshock, Knock Off, Acrobatics)
  if (move.lowerName === "stored power" || move.lowerName === "power trip") {
    let posStages = 0;
    for (let s = 1; s <= 5; s++) {
      if ((attacker.stages[s] ?? 0) > 0) {
        posStages += attacker.stages[s];
      }
    }
    power = 20 + 20 * posStages;
  } else if (move.lowerName === "facade" && attacker.status !== StatusEffect.NONE) {
    power *= 2.0;
  } else if (move.lowerName === "hex" && defender.status !== StatusEffect.NONE) {
    power *= 2.0;
  } else if (
    move.lowerName === "venoshock"
    && (defender.status === StatusEffect.POISON || defender.status === StatusEffect.TOXIC)
  ) {
    power *= 2.0;
  } else if (move.lowerName === "knock off" && defender.hasItem) {
    power *= 1.5;
  } else if (move.lowerName === "acrobatics" && !attacker.hasItem) {
    power *= 2.0;
  }
  if (HP_SCALED_MOVES.has(move.lowerName)) {
    power = Math.max(1, Math.floor(power * (Math.max(0, attacker.hp) / Math.max(1, attacker.maxHp))));
  }
  if (hasAbility(attacker, "technician") && power <= 60) {
    power *= 1.5;
  }
  if (hasAbility(attacker, "water bubble") && move.type === PokemonType.WATER) {
    power *= 2.0;
  }
  // High-impact offensive ability multipliers (using real MoveFlags bitmask!)
  if (hasAbility(attacker, "sharpness") && (move.flags & MoveFlags.SLICING_MOVE) !== 0) {
    power *= 1.5;
  }
  if (hasAbility(attacker, "strong jaw") && (move.flags & MoveFlags.BITING_MOVE) !== 0) {
    power *= 1.5;
  }
  if (hasAbility(attacker, "mega launcher") && (move.flags & MoveFlags.PULSE_MOVE) !== 0) {
    power *= 1.5;
  }
  if (hasAbility(attacker, "tough claws") && (move.flags & MoveFlags.MAKES_CONTACT) !== 0) {
    power *= 1.3;
  }
  if (hasAbility(attacker, "sheer force") && move.hasSecondaryEffect) {
    power *= 1.3;
  }
  if (hasAbility(attacker, "punk rock") && (move.flags & MoveFlags.SOUND_BASED) !== 0) {
    power *= 1.3;
  }
  if (hasAbility(attacker, "iron fist") && (move.flags & MoveFlags.PUNCHING_MOVE) !== 0) {
    power *= 1.2;
  }
  if (hasAbility(attacker, "reckless") && (move.flags & MoveFlags.RECKLESS_MOVE) !== 0) {
    power *= 1.2;
  }
  if (hasAbility(attacker, "transistor") && effType === PokemonType.ELECTRIC) {
    power *= 1.5;
  }
  if (hasAbility(attacker, "dragon's maw") && effType === PokemonType.DRAGON) {
    power *= 1.5;
  }
  if (hasAbility(attacker, "supreme overlord") && attacker.supremeOverlordMult > 1) {
    power *= attacker.supremeOverlordMult;
  }
  // 2-turn charge moves give the opponent a free turn before firing (unless Sun for Solar Beam/Blade or Rain for Electro Shot)
  const isTwoTurn =
    TWO_TURN_CHARGE_MOVES.has(move.lowerName)
    && !(
      (effWeather === WeatherType.SUNNY || effWeather === WeatherType.HARSH_SUN)
      && (move.lowerName === "solar beam" || move.lowerName === "solar blade")
    )
    && !(
      (effWeather === WeatherType.RAIN || effWeather === WeatherType.HEAVY_RAIN)
      && move.lowerName === "electro shot"
    );
  if (isTwoTurn) {
    power *= 0.45;
  }
  if (DOUBLE_HIT_MOVES.has(move.lowerName)) {
    power *= 2;
  } else if (MULTI_HIT_MOVES.has(move.lowerName)) {
    power *= move.lowerName === "population bomb" ? 6 : 3;
  }

  let stab = 1.0;
  if (attacker.isTerastallized) {
    const isBaseStab = attacker.baseTypes.includes(effType);
    if (attacker.teraType === PokemonType.STELLAR) {
      stab = isBaseStab ? 2.0 : 1.2;
    } else if (effType === attacker.teraType && isBaseStab) {
      stab = hasAbility(attacker, "adaptability") ? 2.25 : 2.0;
    } else if (effType === attacker.teraType || isBaseStab) {
      stab = hasAbility(attacker, "adaptability") ? 2.0 : 1.5;
    }
  } else if (attacker.types.includes(effType)) {
    stab = hasAbility(attacker, "adaptability") ? 2.0 : 1.5;
  }
  const wtMult = weatherTerrainMultiplier(effType, effWeather, terrain, isGrounded(attacker), isGrounded(defender));
  if (wtMult <= 0) {
    return 0;
  }

  let specialMult = typeChangeMult;
  // Tinted Lens doubles resisted moves
  if (hasAbility(attacker, "tinted lens") && eff < 1.0) {
    specialMult *= 2.0;
  }
  // Punk Rock halves incoming sound-based damage
  if (!ignoreDefAb && hasAbility(defender, "punk rock") && (move.flags & MoveFlags.SOUND_BASED) !== 0) {
    specialMult *= 0.5;
  }
  // Defensive damage-halving abilities (Multiscale, Shadow Shield, Fur Coat, Ice Scales, Fluffy, Filter, Water Bubble)
  if (!ignoreDefAb) {
    if (
      (hasAbility(defender, "multiscale") || hasAbility(defender, "shadow shield"))
      && defender.hp >= defender.maxHp
    ) {
      specialMult *= 0.5;
    }
    if (hasAbility(defender, "fur coat") && isPhys) {
      specialMult *= 0.5;
    }
    if (hasAbility(defender, "ice scales") && !isPhys) {
      specialMult *= 0.5;
    }
    if (hasAbility(defender, "fluffy")) {
      if (isPhys) {
        specialMult *= 0.5;
      }
      if (move.type === PokemonType.FIRE) {
        specialMult *= 2.0;
      }
    }
    if (hasAbility(defender, "water bubble") && move.type === PokemonType.FIRE) {
      specialMult *= 0.5;
    }
    if (
      (hasAbility(defender, "filter") || hasAbility(defender, "solid rock") || hasAbility(defender, "prism armor"))
      && eff >= 2.0
    ) {
      specialMult *= 0.75;
    }
  }

  // Group 6: Reflect / Light Screen / Aurora Veil halve damage (bypassed by Infiltrator or Always-Crit moves!)
  if (!hasAbility(attacker, "infiltrator") && !isAlwaysCrit) {
    if (isPhys && enemyReflect) {
      specialMult *= 0.5;
    } else if (!isPhys && enemyLightScreen) {
      specialMult *= 0.5;
    }
  }
  // Upgrade #4: Always-Crit moves deal 1.5x, Multi Lens adds extra hits (+25% per stack!)
  // Crit stage expected multiplier (Gen 6+: Stage 0=1/24, 1=1/8, 2=1/2, 3+=100%; Sniper boosts crit to 2.25x!)
  if (!defenderBlocksCrit) {
    const critMult = hasAbility(attacker, "sniper") ? 2.25 : 1.5;
    if (isAlwaysCrit) {
      specialMult *= critMult;
    } else if (critStage === 2) {
      specialMult *= 1 + 0.5 * (critMult - 1);
    } else if (critStage === 1) {
      specialMult *= 1 + 0.125 * (critMult - 1);
    }
  }
  if (attacker.multiLensStacks > 0) {
    specialMult *= 1 + 0.25 * attacker.multiLensStacks;
  }
  // Parental Bond (Mega Kangaskhan): second hit deals +25% damage (1.25x total)!
  if (hasAbility(attacker, "parental bond")) {
    specialMult *= 1.25;
  }
  // Glaive Rush drawback: user takes 2.0x damage from incoming attacks until its next action!
  if (defender.glaiveVulnerable) {
    specialMult *= 2.0;
  }

  const base = (((2 * attacker.level) / 5 + 2) * power * (atk / def)) / 50 + 2;
  const typeBoostStacks = attacker.typeBoosts[effType] ?? 0;
  const itemMult = typeBoostStacks > 0 ? 1 + 0.2 * typeBoostStacks : 1.0;
  const accMult = includeAccuracy ? getEffectiveAccuracy(attacker, move, defender, weather) : 1.0;
  // Asymmetric Minimax roll: conservative 0.90x for player attacks, worst-case 1.00x max roll for enemy attacks!
  const rollFactor = isEnemyAttack ? 1.0 : 0.9;
  let dmg = base * stab * eff * wtMult * itemMult * specialMult * rollFactor * accMult;

  // Hybrid Boss HP Shield Bar capping:
  // - Below 2x leftover (< 3x total): keep proven conservative 1.15x cap (zero over-optimism!)
  // - At >= 2x leftover (>= 3x total): unlock real PokéRogue floor(log2) multi-bar breaks (2-3 bars in 1 hit!)
  if (defender.bossSegments > 1 && defender.bossSegmentIndex >= 1 && attacker.multiLensStacks === 0 && dmg > 0) {
    const segmentSize = defender.maxHp / defender.bossSegments;
    const shieldFloor = segmentSize * defender.bossSegmentIndex;
    const remSegHp = Math.max(0, defender.hp - shieldFloor);
    const leftover = dmg - remSegHp;
    if (leftover >= segmentSize * 2) {
      const extraBars = Math.min(defender.bossSegmentIndex, Math.floor(Math.log2(leftover / segmentSize)));
      dmg = remSegHp + segmentSize * Math.min(defender.bossSegmentIndex, extraBars + 0.15);
    } else {
      const maxAllowedThroughBar = Math.max(segmentSize * 0.25, remSegHp + segmentSize * 0.15);
      dmg = Math.min(dmg, maxAllowedThroughBar);
    }
  }

  // Sturdy (ability OR passive) prevents OHKO from full HP (unless multi-hit, Multi Lens, or Mold Breaker)
  if (
    !ignoreDefAb
    && hasAbility(defender, "sturdy")
    && defender.hp >= defender.maxHp
    && attacker.multiLensStacks === 0
    && !DOUBLE_HIT_MOVES.has(move.lowerName)
    && !MULTI_HIT_MOVES.has(move.lowerName)
  ) {
    dmg = Math.min(dmg, Math.max(0, defender.hp - 1));
  }

  return dmg;
}

/** Restore any negative stat stages if holding White Herb (100% deterministic!). */
function tryTriggerWhiteHerb(mon: SimMon): void {
  if (mon.hp <= 0 || mon.whiteHerbs <= 0) {
    return;
  }
  let hadNegative = false;
  for (let s = 1; s <= 5; s++) {
    if (mon.stages[s] < 0) {
      mon.stages[s] = 0;
      hadNegative = true;
    }
  }
  if (hadNegative) {
    mon.whiteHerbs--;
  }
}

function cloneMon(m: SimMon): SimMon {
  return {
    ...m,
    types: m.types, // immutable
    stats: m.stats, // immutable
    stages: [...m.stages] as [number, number, number, number, number, number],
    moves: m.moves.map(mv => ({ ...mv })),
  };
}

function cloneState(s: SimState): SimState {
  return {
    playerParty: s.playerParty.map(cloneMon),
    enemyParty: s.enemyParty.map(cloneMon),
    pActive: s.pActive,
    eActive: s.eActive,
    weather: s.weather,
    terrain: s.terrain,
    trickRoom: s.trickRoom,
    isEternatusPhase1: s.isEternatusPhase1,
    playerReflect: s.playerReflect,
    playerLightScreen: s.playerLightScreen,
    playerTailwind: s.playerTailwind,
    enemyTailwind: s.enemyTailwind,
    playerStickyWeb: s.playerStickyWeb,
    enemyStickyWeb: s.enemyStickyWeb,
    playerToxicSpikes: s.playerToxicSpikes,
    enemyToxicSpikes: s.enemyToxicSpikes,
    enemyReflect: s.enemyReflect,
    enemyLightScreen: s.enemyLightScreen,
    enemyStealthRock: s.enemyStealthRock,
    enemySpikes: s.enemySpikes,
    turns: s.turns,
    ppSpent: s.ppSpent,
  };
}

function groupHeldModifiersByPokemonId(scene: BattleScene): Map<number, PokemonHeldItemModifier[]> {
  const map = new Map<number, PokemonHeldItemModifier[]>();
  if (!Array.isArray(scene.modifiers)) {
    return map;
  }
  for (const mod of scene.modifiers) {
    if (mod instanceof PokemonHeldItemModifier && mod.pokemonId !== undefined) {
      let arr = map.get(mod.pokemonId);
      if (!arr) {
        arr = [];
        map.set(mod.pokemonId, arr);
      }
      arr.push(mod);
    }
  }
  return map;
}

function snapshotMon(
  scene: BattleScene,
  mon: Pokemon,
  partyIndex: number,
  checkUsable: boolean,
  modsByMon?: Map<number, PokemonHeldItemModifier[]>,
): SimMon {
  const maxHp = Math.max(1, mon.getMaxHp?.() ?? mon.stats?.[Stat.HP] ?? 1);
  const stagesRaw = (mon as any)?.summonData?.statStages as number[] | undefined;
  const moves: SimMove[] = [];
  const rawMoves = mon.getMoveset?.() ?? [];

  for (let i = 0; i < Math.min(4, rawMoves.length); i++) {
    const pm = rawMoves[i];
    const mv = pm?.getMove?.();
    if (!pm || !mv) {
      continue;
    }
    let usable = true;
    if (checkUsable) {
      try {
        usable = (mon as any).trySelectMove(i)[0];
      } catch {
        usable = true;
      }
    }
    const maxPp = Math.max(1, pm.getMovePp?.() ?? mv.pp ?? 1);
    const curPp = Math.max(0, maxPp - (pm.ppUsed ?? 0));
    moves.push({
      index: i,
      name: String(mv.name ?? `Move ${i + 1}`),
      lowerName: String(mv.name ?? "").toLowerCase(),
      type: mv.type,
      category: mv.category,
      power: mv.power ?? 0,
      accuracy: mv.accuracy > 0 ? Math.min(1, mv.accuracy / 100) : 1.0,
      priority: mv.priority ?? 0,
      pp: curPp,
      maxPp,
      usable,
      flags: Number((mv as any).flags ?? 0),
      hasSecondaryEffect: (mv.chance ?? 0) > 0,
    });
  }

  const ability = String(mon.getAbility?.()?.name ?? "").toLowerCase();
  const passiveAbility = (mon as any).hasPassive?.()
    ? String((mon as any).getPassiveAbility?.()?.name ?? "").toLowerCase()
    : "";
  const bossSegments: number = (mon as any).isBoss?.() ? ((mon as any).bossSegments ?? 2) : 1;
  const bossSegmentIndex: number = (mon as any).isBoss?.() ? ((mon as any).bossSegmentIndex ?? 0) : 0;

  // Read real held items from scene.modifiers (Leftovers, Shell Bell, Type Boosters, Multi Lens, Wide Lens, Air Balloon, Reviver Seed)
  let leftoversStacks = 0;
  let shellBellStacks = 0;
  let multiLensStacks = 0;
  let wideLensStacks = 0;
  let reviverSeed = false;
  let sitrusBerries = 0;
  let lumBerries = 0;
  let enigmaBerries = 0;
  let leppaBerries = 0;
  let liechiBerries = 0;
  let ganlonBerries = 0;
  let petayaBerries = 0;
  let apicotBerries = 0;
  let salacBerries = 0;
  let lansatBerries = 0;
  let starfBerries = 0;
  let hasToxicOrb = false;
  let hasFlameOrb = false;
  let whiteHerbs = 0;
  let hasBaton = false;
  let evioliteMult = 1;
  let speciesAtkMult = 1;
  let speciesSpAtkMult = 1;
  let speciesSpDefMult = 1;
  let soulDewStacks = 0;
  let scopeLensStacks = 0;
  let hasAirBalloon = false;
  let hasItem = false;
  const typeBoosts: Record<number, number> = {};

  const monId = (mon as any).id;
  const monMods =
    monId === undefined
      ? []
      : (modsByMon?.get(monId)
        ?? (Array.isArray(scene.modifiers)
          ? scene.modifiers.filter(
              (m): m is PokemonHeldItemModifier => m instanceof PokemonHeldItemModifier && m.pokemonId === monId,
            )
          : []));
  for (const mod of monMods) {
    hasItem = true;
    const stacks = Math.max(1, mod.getStackCount?.() ?? (mod as any).stackCount ?? 1);
    const idLower = String((mod.type as any)?.id ?? "").toLowerCase();
    if (mod instanceof BerryModifier) {
      switch (mod.berryType) {
        case BerryType.SITRUS:
          sitrusBerries += stacks;
          break;
        case BerryType.LUM:
          lumBerries += stacks;
          break;
        case BerryType.ENIGMA:
          enigmaBerries += stacks;
          break;
        case BerryType.LEPPA:
          leppaBerries += stacks;
          break;
        case BerryType.LIECHI:
          liechiBerries += stacks;
          break;
        case BerryType.GANLON:
          ganlonBerries += stacks;
          break;
        case BerryType.PETAYA:
          petayaBerries += stacks;
          break;
        case BerryType.APICOT:
          apicotBerries += stacks;
          break;
        case BerryType.SALAC:
          salacBerries += stacks;
          break;
        case BerryType.LANSAT:
          lansatBerries += stacks;
          break;
        case BerryType.STARF:
          starfBerries += stacks;
          break;
      }
    } else if (mod instanceof TurnHealModifier || idLower.includes("leftovers")) {
      leftoversStacks += stacks;
    } else if (mod instanceof HitHealModifier || idLower.includes("shell_bell")) {
      shellBellStacks += stacks;
    } else if (mod instanceof AttackTypeBoosterModifier) {
      const mt = (mod as any).moveType as number | undefined;
      if (mt !== undefined) {
        typeBoosts[mt] = (typeBoosts[mt] ?? 0) + stacks;
      }
    } else if (idLower.includes("multi_lens")) {
      multiLensStacks += stacks;
    } else if (idLower.includes("wide_lens")) {
      wideLensStacks += stacks;
    } else if (idLower.includes("air_balloon") || idLower.includes("air balloon")) {
      hasAirBalloon = true;
    } else if (idLower.includes("reviver_seed")) {
      reviverSeed = true;
    } else if (idLower.includes("soul_dew")) {
      soulDewStacks += stacks;
    } else if (idLower.includes("scope_lens") || idLower.includes("razor_claw")) {
      scopeLensStacks += stacks;
    } else if (idLower.includes("leek") || idLower.includes("lucky_punch")) {
      scopeLensStacks += 2;
    } else if (idLower.includes("white_herb") || idLower.includes("white herb")) {
      whiteHerbs += stacks;
    } else if (idLower === "baton") {
      hasBaton = true;
    } else if (idLower.includes("toxic_orb")) {
      hasToxicOrb = true;
    } else if (idLower.includes("flame_orb")) {
      hasFlameOrb = true;
    } else if (idLower.includes("eviolite")) {
      evioliteMult = 1.5;
    } else if (idLower.includes("light_ball")) {
      speciesAtkMult = 2;
      speciesSpAtkMult = 2;
    } else if (idLower.includes("thick_club")) {
      speciesAtkMult = 2;
    } else if (idLower.includes("deep_sea_tooth")) {
      speciesSpAtkMult = 2;
    } else if (idLower.includes("deep_sea_scale")) {
      speciesSpDefMult = 2;
    }
  }

  const taunted = Boolean((mon as any).getTag?.(BattlerTagType.TAUNT));
  const confused = Boolean((mon as any).getTag?.(BattlerTagType.CONFUSED));
  const cursed = Boolean((mon as any).getTag?.(BattlerTagType.CURSED));
  const saltCured = Boolean((mon as any).getTag?.(BattlerTagType.SALT_CURED));
  const encoreTag = (mon as any).getTag?.(BattlerTagType.ENCORE) as any;
  const gorillaTag = (mon as any).getTag?.(BattlerTagType.GORILLA_TACTICS) as any;
  let encoredMoveIdx = -1;
  const lockedTagMoveId =
    typeof encoreTag?.moveId === "number"
      ? encoreTag.moveId
      : typeof gorillaTag?.moveId === "number"
        ? gorillaTag.moveId
        : -1;
  if (lockedTagMoveId >= 0) {
    const rawMoves = mon.getMoveset?.() ?? [];
    for (let mi = 0; mi < rawMoves.length; mi++) {
      if (rawMoves[mi]?.moveId === lockedTagMoveId) {
        encoredMoveIdx = mi;
        break;
      }
    }
  }
  const ownParty = mon.isPlayer?.() ? (scene.getPlayerParty?.() ?? []) : (scene.getEnemyParty?.() ?? []);
  const faintedAllies = Math.min(5, ownParty.filter(p => p && p !== mon && p.isFainted?.()).length);
  const supremeOverlordMult = 1 + 0.1 * faintedAllies;
  const subTag = (mon as any).getTag?.(BattlerTagType.SUBSTITUTE) as any;
  const substituteHp = subTag ? Math.max(1, Number(subTag.hp ?? Math.floor(maxHp * 0.25))) : 0;
  const perishTag = (mon as any).getTag?.(BattlerTagType.PERISH_SONG) as any;
  const perishTurns = perishTag ? Math.max(1, Number(perishTag.turnCount ?? 3)) : 0;

  const disguiseIntact =
    (ability === "disguise" || passiveAbility === "disguise" || ability === "ice face" || passiveAbility === "ice face")
    && ((mon as any).formIndex ?? 0) === 0;
  const isBladeForme =
    (ability === "stance change" || passiveAbility === "stance change") && ((mon as any).formIndex ?? 0) === 1;
  const semiInvulnerable = Boolean(
    (mon as any).getTag?.(BattlerTagType.FLYING)
      || (mon as any).getTag?.(BattlerTagType.UNDERGROUND)
      || (mon as any).getTag?.(BattlerTagType.UNDERWATER)
      || (mon as any).getTag?.(BattlerTagType.HIDDEN),
  );

  return {
    partyIndex,
    name: mon.name ?? `Mon ${partyIndex + 1}`,
    level: mon.level ?? 5,
    hp: Math.max(0, mon.hp ?? 0),
    maxHp,
    types: [...(mon.getTypes?.() ?? [])],
    baseTypes: [...((mon as any).getTypes?.({ includeTeraType: false }) ?? mon.getTypes?.() ?? [])],
    isTerastallized: Boolean((mon as any).isTerastallized),
    teraType: ((mon as any).getTeraType?.() ?? PokemonType.UNKNOWN) as PokemonType,
    ability,
    passiveAbility,
    hasAirBalloon,
    disguiseIntact,
    isBladeForme,
    semiInvulnerable,
    bossSegments,
    bossSegmentIndex,
    stats: [
      mon.stats?.[Stat.HP] ?? maxHp,
      Math.floor((mon.stats?.[Stat.ATK] ?? 10) * speciesAtkMult),
      Math.floor((mon.stats?.[Stat.DEF] ?? 10) * evioliteMult),
      Math.floor((mon.stats?.[Stat.SPATK] ?? 10) * speciesSpAtkMult),
      Math.floor((mon.stats?.[Stat.SPDEF] ?? 10) * evioliteMult * speciesSpDefMult),
      mon.stats?.[Stat.SPD] ?? 10,
    ],
    stages: [
      0,
      // PokéRogue `summonData.statStages` is 0-indexed by `stat - 1` (src/field/pokemon.ts:1444)!
      (mon as any).getStatStage?.(Stat.ATK) ?? stagesRaw?.[Stat.ATK - 1] ?? 0,
      (mon as any).getStatStage?.(Stat.DEF) ?? stagesRaw?.[Stat.DEF - 1] ?? 0,
      (mon as any).getStatStage?.(Stat.SPATK) ?? stagesRaw?.[Stat.SPATK - 1] ?? 0,
      (mon as any).getStatStage?.(Stat.SPDEF) ?? stagesRaw?.[Stat.SPDEF - 1] ?? 0,
      (mon as any).getStatStage?.(Stat.SPD) ?? stagesRaw?.[Stat.SPD - 1] ?? 0,
    ],
    status: mon.status?.effect ?? StatusEffect.NONE,
    sleepTurns: mon.status?.effect === StatusEffect.SLEEP ? 2 : 0,
    protectedLastTurn: false,
    lockedMoveIdx: -1,
    lockTurns: 0,
    seeded: Boolean((mon as any).getTag?.(BattlerTagType.SEEDED)),
    leftoversStacks,
    shellBellStacks,
    multiLensStacks,
    wideLensStacks,
    reviverSeed,
    sitrusBerries,
    lumBerries,
    enigmaBerries,
    leppaBerries,
    liechiBerries,
    ganlonBerries,
    petayaBerries,
    apicotBerries,
    salacBerries,
    lansatBerries,
    starfBerries,
    hasToxicOrb,
    hasFlameOrb,
    whiteHerbs,
    hasBaton,
    taunted,
    confused,
    cursed,
    saltCured,
    encoredMoveIdx,
    substituteHp,
    perishTurns,
    soulDewStacks,
    critBoost: scopeLensStacks + ((mon as any).getTag?.(BattlerTagType.CRIT_BOOST) ? 2 : 0),
    hasItem,
    turnCount: Math.max(1, Number((mon as any).summonData?.waveTurnCount ?? (mon as any).turnCount ?? 1)),
    supremeOverlordMult,
    typeBoosts,
    moves,
  };
}

function readArenaFlags(scene: BattleScene): {
  trickRoom: boolean;
  playerReflect: boolean;
  playerLightScreen: boolean;
  playerTailwind: boolean;
  enemyTailwind: boolean;
  playerStickyWeb: boolean;
  enemyStickyWeb: boolean;
  playerToxicSpikes: number;
  enemyToxicSpikes: number;
  enemyReflect: boolean;
  enemyLightScreen: boolean;
  enemyStealthRock: boolean;
  enemySpikes: number;
} {
  let trickRoom = false;
  let playerReflect = false;
  let playerLightScreen = false;
  let playerTailwind = false;
  let enemyTailwind = false;
  let playerStickyWeb = false;
  let enemyStickyWeb = false;
  let playerToxicSpikes = 0;
  let enemyToxicSpikes = 0;
  let enemyReflect = false;
  let enemyLightScreen = false;
  let enemyStealthRock = false;
  let enemySpikes = 0;
  const tags: any[] = (scene.arena as any)?.tags ?? [];
  for (const tag of tags) {
    const tName = String(tag?.tagType ?? tag?.constructor?.name ?? "").toLowerCase();
    const isPlayerSide = tag?.side === 0 || tag?.side === "player";
    const isEnemySide = tag?.side === 1 || tag?.side === "enemy" || tag?.side === undefined;
    if (tName.includes("trick_room") || tName.includes("trickroom")) {
      trickRoom = true;
    } else if (tName.includes("tailwind")) {
      if (isPlayerSide) {
        playerTailwind = true;
      } else {
        enemyTailwind = true;
      }
    } else if (tName.includes("aurora_veil") || tName.includes("auroraveil")) {
      if (isPlayerSide) {
        playerReflect = true;
        playerLightScreen = true;
      } else {
        enemyReflect = true;
        enemyLightScreen = true;
      }
    } else if (tName.includes("reflect")) {
      if (isPlayerSide) {
        playerReflect = true;
      } else {
        enemyReflect = true;
      }
    } else if (tName.includes("light_screen") || tName.includes("lightscreen")) {
      if (isPlayerSide) {
        playerLightScreen = true;
      } else {
        enemyLightScreen = true;
      }
    } else if (tName.includes("sticky_web") || tName.includes("stickyweb")) {
      if (isPlayerSide) {
        playerStickyWeb = true;
      } else {
        enemyStickyWeb = true;
      }
    } else if (tName.includes("toxic_spikes") || tName.includes("toxicspikes")) {
      const layers = Math.min(2, Math.max(1, Number(tag?.layers ?? 1)));
      if (isPlayerSide) {
        playerToxicSpikes = Math.max(playerToxicSpikes, layers);
      } else {
        enemyToxicSpikes = Math.max(enemyToxicSpikes, layers);
      }
    } else if (isEnemySide && (tName.includes("stealth_rock") || tName.includes("stealthrock"))) {
      enemyStealthRock = true;
    } else if (isEnemySide && tName.includes("spikes") && !tName.includes("toxic")) {
      enemySpikes = Math.min(3, Math.max(enemySpikes, Number(tag?.layers ?? 1)));
    }
  }
  return {
    trickRoom,
    playerReflect,
    playerLightScreen,
    playerTailwind,
    enemyTailwind,
    playerStickyWeb,
    enemyStickyWeb,
    playerToxicSpikes,
    enemyToxicSpikes,
    enemyReflect,
    enemyLightScreen,
    enemyStealthRock,
    enemySpikes,
  };
}

function buildInitialState(scene: BattleScene): SimState | null {
  const playerPartyRaw = scene.getPlayerParty?.() ?? [];
  const enemyPartyRaw = scene.getEnemyParty?.() ?? scene.getEnemyField?.() ?? [];
  const pField0 = scene.getPlayerField?.()?.[0];
  const eField0 = scene.getEnemyField?.()?.[0];

  if (!pField0 || !eField0 || pField0.isFainted() || eField0.isFainted()) {
    return null;
  }

  const modsByMon = groupHeldModifiersByPokemonId(scene);
  const playerParty = playerPartyRaw.slice(0, 6).map((m, idx) => snapshotMon(scene, m, idx, m === pField0, modsByMon));
  const enemyParty = enemyPartyRaw.slice(0, 6).map((m, idx) => snapshotMon(scene, m, idx, false, modsByMon));

  const pActive = Math.max(0, playerPartyRaw.indexOf(pField0));
  const eActive = Math.max(0, enemyPartyRaw.indexOf(eField0));

  const weather: WeatherType = (scene.arena?.weather?.weatherType as WeatherType | undefined) ?? WeatherType.NONE;
  const terrain: TerrainType = (scene.arena?.terrain?.terrainType as TerrainType | undefined) ?? TerrainType.NONE;
  const arenaFlags = readArenaFlags(scene);

  const isEternatusPhase1 = (scene.currentBattle?.waveIndex ?? 0) === 200 && !scene.currentBattle?.double;

  return {
    playerParty,
    enemyParty,
    pActive,
    eActive,
    weather,
    terrain,
    trickRoom: arenaFlags.trickRoom,
    isEternatusPhase1,
    playerReflect: arenaFlags.playerReflect,
    playerLightScreen: arenaFlags.playerLightScreen,
    playerTailwind: arenaFlags.playerTailwind,
    enemyTailwind: arenaFlags.enemyTailwind,
    playerStickyWeb: arenaFlags.playerStickyWeb,
    enemyStickyWeb: arenaFlags.enemyStickyWeb,
    playerToxicSpikes: arenaFlags.playerToxicSpikes,
    enemyToxicSpikes: arenaFlags.enemyToxicSpikes,
    enemyReflect: arenaFlags.enemyReflect,
    enemyLightScreen: arenaFlags.enemyLightScreen,
    enemyStealthRock: arenaFlags.enemyStealthRock,
    enemySpikes: arenaFlags.enemySpikes,
    turns: 0,
    ppSpent: 0,
  };
}

function clampStage(v: number): number {
  return Math.max(-6, Math.min(6, v));
}

function applyMoveEffect(
  attacker: SimMon,
  move: SimMove,
  defender: SimMon,
  weather: WeatherType,
  terrain: TerrainType,
  enemyReflect = false,
  enemyLightScreen = false,
  isEnemyAttack = false,
): void {
  if (move.pp > 0) {
    move.pp--;
    // Leppa Berry: immediately restores +10 PP when a move drops to 0 PP!
    if (move.pp === 0 && attacker.leppaBerries > 0) {
      attacker.leppaBerries--;
      move.pp = Math.min(move.maxPp, 10);
    }
  }
  // Gorilla Tactics Choice-locks the user into the first move used until switch-out!
  if (hasAbility(attacker, "gorilla tactics") && attacker.encoredMoveIdx < 0) {
    attacker.encoredMoveIdx = move.index;
  }
  // Clear prior-turn Glaive Rush 2x vulnerability once the user acts again; re-arm if using Glaive Rush now!
  attacker.glaiveVulnerable = move.lowerName === "glaive rush";

  // Group 2: Self-KO moves (Explosion, Self-Destruct, Misty Explosion, Final Gambit, Memento) KO the user!
  if (SELF_KO_MOVES.has(move.lowerName)) {
    const dmg = calcDamage(
      attacker,
      move,
      defender,
      weather,
      terrain,
      false,
      enemyReflect,
      enemyLightScreen,
      isEnemyAttack,
    );
    defender.hp = Math.max(0, defender.hp - dmg);
    attacker.hp = 0;
    return;
  }

  if (move.category !== MoveCategory.STATUS && (move.power > 0 || WEIGHT_OR_SPEED_MOVES.has(move.lowerName))) {
    if (hasAbility(attacker, "stance change")) {
      attacker.isBladeForme = true;
    }
    const hadDisguise = defender.disguiseIntact;
    const dmg = calcDamage(
      attacker,
      move,
      defender,
      weather,
      terrain,
      false,
      enemyReflect,
      enemyLightScreen,
      isEnemyAttack,
    );
    if (
      hadDisguise
      && dmg === 0
      && (hasAbility(defender, "disguise")
        || (hasAbility(defender, "ice face") && move.category === MoveCategory.PHYSICAL))
    ) {
      defender.disguiseIntact = false;
      if (hasAbility(defender, "disguise")) {
        defender.hp = Math.max(0, defender.hp - defender.maxHp * 0.125);
      }
      return;
    }
    // Substitute absorbs the hit (unless attacker has Infiltrator)
    if (defender.substituteHp > 0 && !hasAbility(attacker, "infiltrator") && dmg > 0) {
      defender.substituteHp = Math.max(0, defender.substituteHp - dmg);
      return;
    }
    const actualDealt = Math.min(defender.hp, dmg);
    defender.hp = Math.max(0, defender.hp - dmg);
    if (defender.bossSegments > 1 && defender.hp > 0) {
      const segSize = defender.maxHp / defender.bossSegments;
      defender.bossSegmentIndex = Math.min(defender.bossSegmentIndex, Math.floor((defender.hp - 0.01) / segSize));
    }
    if (
      RECOIL_MOVES.has(move.lowerName)
      && actualDealt > 0
      && !hasAbility(attacker, "rock head")
      && !hasAbility(attacker, "magic guard")
    ) {
      attacker.hp = Math.max(0, attacker.hp - actualDealt * 0.33);
    }
    // Drain moves (Bitter Blade, Drain Punch, Giga Drain, Draining Kiss, Oblivion Wing...)
    if (DRAIN_MOVES.has(move.lowerName) && actualDealt > 0 && attacker.hp > 0) {
      const drainFrac = move.lowerName === "oblivion wing" || move.lowerName === "draining kiss" ? 0.75 : 0.5;
      attacker.hp = Math.min(attacker.maxHp, attacker.hp + actualDealt * drainFrac);
    }
    if (attacker.shellBellStacks > 0 && actualDealt > 0 && attacker.hp > 0) {
      attacker.hp = Math.min(attacker.maxHp, attacker.hp + actualDealt * 0.125 * attacker.shellBellStacks);
    }
    // Damaging tempo-boosting & self-debuffing moves (reversed if Contrary!)
    const statSign = hasAbility(attacker, "contrary") ? -1 : 1;
    if (attacker.hp > 0 && actualDealt > 0) {
      const n = move.lowerName;
      if (n === "sappy seed" && defender.hp > 0 && !defender.types.includes(PokemonType.GRASS)) {
        defender.seeded = true;
      } else if (n === "salt cure" && defender.hp > 0) {
        defender.seeded = true;
      }
      if (n === "torch song" || n === "mystical power") {
        attacker.stages[Stat.SPATK] = clampStage(attacker.stages[Stat.SPATK] + 1 * statSign);
      } else if (n === "power-up punch") {
        attacker.stages[Stat.ATK] = clampStage(attacker.stages[Stat.ATK] + 1 * statSign);
      } else if (
        n === "flame charge"
        || n === "trailblaze"
        || n === "aqua step"
        || n === "rapid spin"
        || n === "esper wing"
        || n === "aura wheel"
      ) {
        attacker.stages[Stat.SPD] = clampStage(attacker.stages[Stat.SPD] + 1 * statSign);
      } else if (SELF_SPATK_DROP2_MOVES.has(n)) {
        attacker.stages[Stat.SPATK] = clampStage(attacker.stages[Stat.SPATK] - 2 * statSign);
      } else if (n === "make it rain") {
        attacker.stages[Stat.SPATK] = clampStage(attacker.stages[Stat.SPATK] - 1 * statSign);
      } else if (n === "v-create") {
        attacker.stages[Stat.DEF] = clampStage(attacker.stages[Stat.DEF] - 1 * statSign);
        attacker.stages[Stat.SPDEF] = clampStage(attacker.stages[Stat.SPDEF] - 1 * statSign);
        attacker.stages[Stat.SPD] = clampStage(attacker.stages[Stat.SPD] - 1 * statSign);
      } else if (n === "hammer arm" || n === "ice hammer") {
        attacker.stages[Stat.SPD] = clampStage(attacker.stages[Stat.SPD] - 1 * statSign);
      } else if (n === "spin out") {
        attacker.stages[Stat.SPD] = clampStage(attacker.stages[Stat.SPD] - 2 * statSign);
      } else if (n === "clanging scales") {
        attacker.stages[Stat.DEF] = clampStage(attacker.stages[Stat.DEF] - 1 * statSign);
      } else if (SELF_DEF_DROP_MOVES.has(n)) {
        attacker.stages[Stat.DEF] = clampStage(attacker.stages[Stat.DEF] - 1 * statSign);
        attacker.stages[Stat.SPDEF] = clampStage(attacker.stages[Stat.SPDEF] - 1 * statSign);
        if (n === "superpower") {
          attacker.stages[Stat.ATK] = clampStage(attacker.stages[Stat.ATK] - 1 * statSign);
        }
      }
      // 100%-guaranteed enemy stat-drop damaging moves (only deterministic 100% procs — never assume 10-50% RNG procs!)
      if (
        defender.hp > 0
        && !hasAbility(defender, "clear body")
        && !hasAbility(defender, "white smoke")
        && !hasAbility(defender, "full metal body")
      ) {
        const defSign = hasAbility(defender, "contrary") ? 1 : -1;
        if (n === "lumina crash" || n === "acid spray") {
          defender.stages[Stat.SPDEF] = clampStage(defender.stages[Stat.SPDEF] + 2 * defSign);
        } else if (n === "apple acid") {
          defender.stages[Stat.SPDEF] = clampStage(defender.stages[Stat.SPDEF] + 1 * defSign);
        } else if (n === "fire lash" || n === "grav apple" || n === "thunderous kick") {
          defender.stages[Stat.DEF] = clampStage(defender.stages[Stat.DEF] + 1 * defSign);
        } else if (
          n === "snarl"
          || n === "spirit break"
          || n === "mystical fire"
          || n === "struggle bug"
          || n === "skitter smack"
        ) {
          defender.stages[Stat.SPATK] = clampStage(defender.stages[Stat.SPATK] + 1 * defSign);
        } else if (n === "trop kick" || n === "lunge" || n === "breaking swipe" || n === "chilling water") {
          defender.stages[Stat.ATK] = clampStage(defender.stages[Stat.ATK] + 1 * defSign);
        } else if (
          n === "icy wind"
          || n === "electroweb"
          || n === "bulldoze"
          || n === "rock tomb"
          || n === "mud shot"
          || n === "drum beating"
          || n === "low sweep"
        ) {
          defender.stages[Stat.SPD] = clampStage(defender.stages[Stat.SPD] + 1 * defSign);
        }
        tryTriggerWhiteHerb(defender);
      }
      tryTriggerWhiteHerb(attacker);
      if (LOCK_IN_MOVES.has(n)) {
        if (attacker.lockTurns > 0) {
          attacker.lockTurns--;
          if (attacker.lockTurns <= 0) {
            attacker.lockedMoveIdx = -1;
            // Self-confusion end-of-rampage risk (cured by Own Tempo or Lum Berry)
            if (!hasAbility(attacker, "own tempo")) {
              if (attacker.lumBerries > 0) {
                attacker.lumBerries--;
              } else {
                attacker.hp = Math.max(1, attacker.hp - Math.floor(attacker.maxHp * 0.12));
              }
            }
          }
        } else {
          // Locks user into this exact move for the next turn (cannot switch or change move!)
          attacker.lockedMoveIdx = move.index;
          attacker.lockTurns = 1;
        }
      }
    } else if (LOCK_IN_MOVES.has(move.lowerName)) {
      // Lock breaks if move dealt 0 damage (e.g. Fairy immune to Outrage)
      attacker.lockedMoveIdx = -1;
      attacker.lockTurns = 0;
    }
    if (defender.hp <= 0 && defender.reviverSeed) {
      defender.reviverSeed = false;
      defender.hp = defender.maxHp * 0.5;
    } else if (defender.hp > 0) {
      // Enigma Berry: restores +25% Max HP when surviving a Super Effective (>= 2x) hit!
      if (defender.enigmaBerries > 0 && dmg > 0 && typeEff(move.type, defender.types) >= 2) {
        defender.enigmaBerries--;
        defender.hp = Math.min(defender.maxHp, defender.hp + defender.maxHp * 0.25);
      }
      // Sitrus Berry: restores +25% Max HP immediately when dropping <= 50% HP!
      if (defender.hp <= defender.maxHp * 0.5 && defender.sitrusBerries > 0) {
        defender.sitrusBerries--;
        defender.hp = Math.min(defender.maxHp, defender.hp + defender.maxHp * 0.25);
      }
      // Pinch Berries (<= 25% HP, or <= 50% HP with Gluttony): Liechi/Ganlon/Petaya/Apicot/Salac/Lansat/Starf!
      const pinchThresh = hasAbility(defender, "gluttony") ? 0.5 : 0.25;
      if (defender.hp <= defender.maxHp * pinchThresh) {
        const defSign = hasAbility(defender, "contrary") ? -1 : 1;
        if (defender.liechiBerries > 0) {
          defender.liechiBerries--;
          defender.stages[Stat.ATK] = clampStage(defender.stages[Stat.ATK] + 1 * defSign);
        }
        if (defender.ganlonBerries > 0) {
          defender.ganlonBerries--;
          defender.stages[Stat.DEF] = clampStage(defender.stages[Stat.DEF] + 1 * defSign);
        }
        if (defender.petayaBerries > 0) {
          defender.petayaBerries--;
          defender.stages[Stat.SPATK] = clampStage(defender.stages[Stat.SPATK] + 1 * defSign);
        }
        if (defender.apicotBerries > 0) {
          defender.apicotBerries--;
          defender.stages[Stat.SPDEF] = clampStage(defender.stages[Stat.SPDEF] + 1 * defSign);
        }
        if (defender.salacBerries > 0) {
          defender.salacBerries--;
          defender.stages[Stat.SPD] = clampStage(defender.stages[Stat.SPD] + 1 * defSign);
        }
        if (defender.lansatBerries > 0) {
          defender.lansatBerries--;
          defender.critBoost = Math.max(defender.critBoost ?? 0, 2);
        }
        if (defender.starfBerries > 0) {
          defender.starfBerries--;
          const mainStat = defender.stats[Stat.SPATK] >= defender.stats[Stat.ATK] ? Stat.SPATK : Stat.ATK;
          defender.stages[mainStat] = clampStage(defender.stages[mainStat] + 2 * defSign);
        }
      }
    }
    // Freezy Frost (ResetStatsAttr(true)): eliminates ALL stat stage changes on both attacker and defender (like Haze)!
    if (move.lowerName === "freezy frost") {
      attacker.stages = [0, 0, 0, 0, 0, 0];
      defender.stages = [0, 0, 0, 0, 0, 0];
    }
    // On-KO snowball abilities (Moxie, Soul-Heart, Grim/Chilling Neigh, Beast Boost)
    if (defender.hp <= 0 && attacker.hp > 0) {
      if (hasAbility(attacker, "moxie") || hasAbility(attacker, "chilling neigh")) {
        attacker.stages[Stat.ATK] = clampStage(attacker.stages[Stat.ATK] + 1 * statSign);
      }
      if (hasAbility(attacker, "soul-heart") || hasAbility(attacker, "grim neigh")) {
        attacker.stages[Stat.SPATK] = clampStage(attacker.stages[Stat.SPATK] + 1 * statSign);
      }
      if (hasAbility(attacker, "beast boost")) {
        // Exact PokéRogue/mainline Beast Boost: highest of all 5 battle stats (tie-break order: Atk > Def > SpAtk > SpDef > Spd)
        const order = [Stat.ATK, Stat.DEF, Stat.SPATK, Stat.SPDEF, Stat.SPD];
        let bestStat = Stat.ATK;
        let bestVal = -1;
        for (const st of order) {
          const val = attacker.stats[st] ?? 0;
          if (val > bestVal) {
            bestVal = val;
            bestStat = st;
          }
        }
        attacker.stages[bestStat] = clampStage(attacker.stages[bestStat] + 1 * statSign);
      }
    }
    return;
  }

  const n = move.lowerName;
  if (n === "king's shield" && hasAbility(attacker, "stance change")) {
    attacker.isBladeForme = false;
  } else if (n === "rest") {
    attacker.hp = attacker.maxHp;
    attacker.status = StatusEffect.SLEEP;
    attacker.sleepTurns = 2;
  } else if (n === "pain split") {
    const avg = Math.floor((attacker.hp + defender.hp) / 2);
    attacker.hp = Math.min(attacker.maxHp, Math.max(1, avg));
    defender.hp = Math.min(defender.maxHp, Math.max(1, avg));
  } else if (HEAL_MOVES.has(n)) {
    attacker.hp = Math.min(attacker.maxHp, attacker.hp + attacker.maxHp * 0.5);
  } else if (n === "swords dance") {
    attacker.stages[Stat.ATK] = clampStage(attacker.stages[Stat.ATK] + 2);
  } else if (n === "dragon dance") {
    attacker.stages[Stat.ATK] = clampStage(attacker.stages[Stat.ATK] + 1);
    attacker.stages[Stat.SPD] = clampStage(attacker.stages[Stat.SPD] + 1);
  } else if (n === "victory dance") {
    attacker.stages[Stat.ATK] = clampStage(attacker.stages[Stat.ATK] + 1);
    attacker.stages[Stat.DEF] = clampStage(attacker.stages[Stat.DEF] + 1);
    attacker.stages[Stat.SPD] = clampStage(attacker.stages[Stat.SPD] + 1);
  } else if (n === "shift gear") {
    attacker.stages[Stat.ATK] = clampStage(attacker.stages[Stat.ATK] + 1);
    attacker.stages[Stat.SPD] = clampStage(attacker.stages[Stat.SPD] + 2);
  } else if (n === "no retreat") {
    attacker.stages[Stat.ATK] = clampStage(attacker.stages[Stat.ATK] + 1);
    attacker.stages[Stat.DEF] = clampStage(attacker.stages[Stat.DEF] + 1);
    attacker.stages[Stat.SPATK] = clampStage(attacker.stages[Stat.SPATK] + 1);
    attacker.stages[Stat.SPDEF] = clampStage(attacker.stages[Stat.SPDEF] + 1);
    attacker.stages[Stat.SPD] = clampStage(attacker.stages[Stat.SPD] + 1);
  } else if (n === "quiver dance") {
    attacker.stages[Stat.SPATK] = clampStage(attacker.stages[Stat.SPATK] + 1);
    attacker.stages[Stat.SPDEF] = clampStage(attacker.stages[Stat.SPDEF] + 1);
    attacker.stages[Stat.SPD] = clampStage(attacker.stages[Stat.SPD] + 1);
  } else if (n === "geomancy") {
    // 2-turn charge handled in simulateTurn (enemy gets 2nd free hit before boost applies!)
    attacker.stages[Stat.SPATK] = clampStage(attacker.stages[Stat.SPATK] + 2);
    attacker.stages[Stat.SPDEF] = clampStage(attacker.stages[Stat.SPDEF] + 2);
    attacker.stages[Stat.SPD] = clampStage(attacker.stages[Stat.SPD] + 2);
  } else if (n === "tail glow") {
    attacker.stages[Stat.SPATK] = clampStage(attacker.stages[Stat.SPATK] + 3);
  } else if (n === "nasty plot") {
    attacker.stages[Stat.SPATK] = clampStage(attacker.stages[Stat.SPATK] + 2);
  } else if (n === "calm mind") {
    attacker.stages[Stat.SPATK] = clampStage(attacker.stages[Stat.SPATK] + 1);
    attacker.stages[Stat.SPDEF] = clampStage(attacker.stages[Stat.SPDEF] + 1);
  } else if (n === "take heart") {
    attacker.stages[Stat.SPATK] = clampStage(attacker.stages[Stat.SPATK] + 1);
    attacker.stages[Stat.SPDEF] = clampStage(attacker.stages[Stat.SPDEF] + 1);
    attacker.status = StatusEffect.NONE;
    attacker.sleepTurns = 0;
  } else if (n === "tidy up") {
    attacker.stages[Stat.ATK] = clampStage(attacker.stages[Stat.ATK] + 1);
    attacker.stages[Stat.SPD] = clampStage(attacker.stages[Stat.SPD] + 1);
  } else if (n === "clangorous soul") {
    if (attacker.hp > attacker.maxHp / 3) {
      attacker.hp = Math.max(1, attacker.hp - Math.floor(attacker.maxHp / 3));
      attacker.stages[Stat.ATK] = clampStage(attacker.stages[Stat.ATK] + 1);
      attacker.stages[Stat.DEF] = clampStage(attacker.stages[Stat.DEF] + 1);
      attacker.stages[Stat.SPATK] = clampStage(attacker.stages[Stat.SPATK] + 1);
      attacker.stages[Stat.SPDEF] = clampStage(attacker.stages[Stat.SPDEF] + 1);
      attacker.stages[Stat.SPD] = clampStage(attacker.stages[Stat.SPD] + 1);
    }
  } else if (n === "fillet away") {
    if (attacker.hp > attacker.maxHp * 0.5) {
      attacker.hp = Math.max(1, attacker.hp - Math.floor(attacker.maxHp * 0.5));
      attacker.stages[Stat.ATK] = clampStage(attacker.stages[Stat.ATK] + 2);
      attacker.stages[Stat.SPATK] = clampStage(attacker.stages[Stat.SPATK] + 2);
      attacker.stages[Stat.SPD] = clampStage(attacker.stages[Stat.SPD] + 2);
    }
  } else if (n === "growth") {
    const boost = weather === WeatherType.SUNNY || weather === WeatherType.HARSH_SUN ? 2 : 1;
    attacker.stages[Stat.ATK] = clampStage(attacker.stages[Stat.ATK] + boost);
    attacker.stages[Stat.SPATK] = clampStage(attacker.stages[Stat.SPATK] + boost);
  } else if (n === "bulk up" || n === "coil") {
    attacker.stages[Stat.ATK] = clampStage(attacker.stages[Stat.ATK] + 1);
    attacker.stages[Stat.DEF] = clampStage(attacker.stages[Stat.DEF] + 1);
  } else if (n === "hone claws" || n === "howl") {
    attacker.stages[Stat.ATK] = clampStage(attacker.stages[Stat.ATK] + 1);
  } else if (n === "iron defense" || n === "acid armor" || n === "barrier") {
    attacker.stages[Stat.DEF] = clampStage(attacker.stages[Stat.DEF] + 2);
  } else if (n === "cotton guard") {
    attacker.stages[Stat.DEF] = clampStage(attacker.stages[Stat.DEF] + 3);
  } else if (n === "amnesia") {
    attacker.stages[Stat.SPDEF] = clampStage(attacker.stages[Stat.SPDEF] + 2);
  } else if (n === "cosmic power" || n === "defend order") {
    attacker.stages[Stat.DEF] = clampStage(attacker.stages[Stat.DEF] + 1);
    attacker.stages[Stat.SPDEF] = clampStage(attacker.stages[Stat.SPDEF] + 1);
  } else if (n === "agility" || n === "rock polish" || n === "autotomize") {
    attacker.stages[Stat.SPD] = clampStage(attacker.stages[Stat.SPD] + 2);
  } else if (n === "focus energy" || n === "dragon cheer") {
    attacker.critBoost = Math.max(attacker.critBoost ?? 0, 2);
  } else if (n === "shell smash") {
    attacker.stages[Stat.ATK] = clampStage(attacker.stages[Stat.ATK] + 2);
    attacker.stages[Stat.SPATK] = clampStage(attacker.stages[Stat.SPATK] + 2);
    attacker.stages[Stat.SPD] = clampStage(attacker.stages[Stat.SPD] + 2);
    attacker.stages[Stat.DEF] = clampStage(attacker.stages[Stat.DEF] - 1);
    attacker.stages[Stat.SPDEF] = clampStage(attacker.stages[Stat.SPDEF] - 1);
    tryTriggerWhiteHerb(attacker);
  } else if (n === "belly drum") {
    // Group 2: Belly Drum costs 50% Max HP to reach +6 Atk (fails if <= 50% HP!)
    if (attacker.hp > attacker.maxHp * 0.5) {
      attacker.hp = Math.max(1, attacker.hp - attacker.maxHp * 0.5);
      attacker.stages[Stat.ATK] = 6;
    }
  } else if (n === "curse") {
    if (attacker.types.includes(PokemonType.GHOST)) {
      attacker.hp = Math.max(0, attacker.hp - attacker.maxHp * 0.5);
      defender.seeded = true;
    } else {
      attacker.stages[Stat.ATK] = clampStage(attacker.stages[Stat.ATK] + 1);
      attacker.stages[Stat.DEF] = clampStage(attacker.stages[Stat.DEF] + 1);
      attacker.stages[Stat.SPD] = clampStage(attacker.stages[Stat.SPD] - 1);
    }
  } else if (n === "growl") {
    defender.stages[Stat.ATK] = clampStage(defender.stages[Stat.ATK] - 1);
  } else if (n === "tail whip" || n === "leer") {
    defender.stages[Stat.DEF] = clampStage(defender.stages[Stat.DEF] - 1);
  } else if (BOUNCEABLE_STATUS_MOVES.has(n)) {
    // Group 5: Prankster status moves fail against Dark-type targets!
    if (hasAbility(attacker, "prankster") && defender.types.includes(PokemonType.DARK)) {
      return;
    }
    // Group 4: Magic Bounce reflects status moves back onto the attacker!
    const bounced =
      hasAbility(defender, "magic bounce")
      && !hasAbility(attacker, "mold breaker")
      && !hasAbility(attacker, "teravolt")
      && !hasAbility(attacker, "turboblaze");
    const target = bounced ? attacker : defender;
    if (n === "leech seed" && !target.types.includes(PokemonType.GRASS)) {
      target.seeded = true;
    } else if (n === "will-o-wisp" && target.status === StatusEffect.NONE && !target.types.includes(PokemonType.FIRE)) {
      target.status = StatusEffect.BURN;
    } else if ((n === "thunder wave" || n === "glare") && target.status === StatusEffect.NONE) {
      target.status = StatusEffect.PARALYSIS;
    } else if (
      (n === "spore" || n === "sleep powder" || n === "hypnosis" || n === "yawn" || n === "dark void")
      && target.status === StatusEffect.NONE
    ) {
      target.status = StatusEffect.SLEEP;
    } else if (
      n === "toxic"
      && target.status === StatusEffect.NONE
      && !target.types.includes(PokemonType.POISON)
      && !target.types.includes(PokemonType.STEEL)
    ) {
      target.status = StatusEffect.TOXIC;
    }
    // Upgrade #2: Lum Berry immediately cures newly inflicted status!
    if (target.status !== StatusEffect.NONE && target.lumBerries > 0) {
      target.lumBerries--;
      target.status = StatusEffect.NONE;
    }
  }
}

function pickBestAutoReplacement(party: SimMon[], activeIdx: number, opponent: SimMon): number {
  let bestIdx = -1;
  let bestScore = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < party.length; i++) {
    if (i === activeIdx || party[i].hp <= 0) {
      continue;
    }
    const m = party[i];
    let bestDmgRatio = 0;
    for (const mv of m.moves) {
      if (mv.power > 0 && mv.pp > 0) {
        bestDmgRatio = Math.max(bestDmgRatio, calcDamage(m, mv, opponent) / Math.max(1, opponent.hp));
      }
    }
    let worstEnemyRatio = 0;
    for (const emv of opponent.moves) {
      if (emv.power > 0) {
        worstEnemyRatio = Math.max(worstEnemyRatio, calcDamage(opponent, emv, m) / Math.max(1, m.hp));
      }
    }
    const score = Math.min(2, bestDmgRatio) * 100 - Math.min(2, worstEnemyRatio) * 80 + (m.hp / m.maxHp) * 20;
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  return bestIdx;
}

/**
 * Simulate one full simultaneous turn in the Mini Battle Simulator.
 * `pAction`: 0..3 = move index, 8..13 = switch to party slot `pAction - 8`.
 * `eMoveIdx`: 0..3 = enemy move index.
 */
function simulateTurn(state: SimState, pAction: number, eMoveIdx: number, forcePlayerMiss = false): SimState {
  const next = cloneState(state);
  next.turns++;

  let pMon = next.playerParty[next.pActive];
  const eMon = next.enemyParty[next.eActive];
  const eMove = eMon.moves[eMoveIdx];

  const isPlayerSwitch = pAction >= ACTION_RANGES.SWITCH_START && pAction < ACTION_RANGES.BALL_T0_START;
  if (isPlayerSwitch) {
    const newSlot = pAction - ACTION_RANGES.SWITCH_START;
    if (newSlot >= 0 && newSlot < next.playerParty.length && next.playerParty[newSlot].hp > 0) {
      // Regenerator heals +33% HP on switch-out!
      if (hasAbility(pMon, "regenerator") && pMon.hp > 0) {
        pMon.hp = Math.min(pMon.maxHp, pMon.hp + pMon.maxHp * 0.33);
      }
      const passedBatonStages = pMon.hasBaton
        ? ([...pMon.stages] as [number, number, number, number, number, number])
        : null;
      pMon.stages = [0, 0, 0, 0, 0, 0];
      pMon.confused = false;
      pMon.cursed = false;
      pMon.saltCured = false;
      pMon.encoredMoveIdx = -1;
      pMon.glaiveVulnerable = false;
      pMon.taunted = false;
      pMon.seeded = false;
      pMon.perishTurns = 0;
      pMon.substituteHp = 0;
      next.pActive = newSlot;
      pMon = next.playerParty[next.pActive];
      if (passedBatonStages) {
        pMon.stages = passedBatonStages;
      }
      pMon.turnCount = 1;
      applyEntryWeatherTerrain(pMon, next);
      // Intimidate drops opponent's Atk on switch-in!
      if (
        hasAbility(pMon, "intimidate")
        && eMon.hp > 0
        && !hasAbility(eMon, "clear body")
        && !hasAbility(eMon, "inner focus")
      ) {
        eMon.stages[Stat.ATK] = clampStage(eMon.stages[Stat.ATK] - 1);
        tryTriggerWhiteHerb(eMon);
      }
    }
    // Enemy gets a free hit on the switched-in Pokemon (worst-case 1.0x max roll!)
    if (eMove && eMon.hp > 0 && pMon.hp > 0 && eMon.status !== StatusEffect.SLEEP) {
      applyMoveEffect(eMon, eMove, pMon, next.weather, next.terrain, false, false, true);
    }
  } else {
    const pMove = pMon.moves[pAction];
    if (pMove) {
      next.ppSpent += pMove.maxPp <= 10 ? 1.5 : 1.0; // slight preference to conserve low-PP moves
    }
    const pPrio = pMove ? getEffectivePriority(pMon, pMove) : 0;
    const ePrio = eMove ? getEffectivePriority(eMon, eMove) : 0;
    const turnWeather = getEffectiveWeather(next.weather, pMon, eMon);
    const pSpd = effStat(pMon, Stat.SPD, false, turnWeather) * (next.playerTailwind ? 2 : 1);
    const eSpd = effStat(eMon, Stat.SPD, false, turnWeather) * (next.enemyTailwind ? 2 : 1);
    const pFirst = pPrio === ePrio ? (next.trickRoom ? pSpd <= eSpd : pSpd >= eSpd) : pPrio > ePrio;

    const executePlayerMove = () => {
      if (pMove && pMon.hp > 0 && eMon.hp > 0 && pMon.status !== StatusEffect.SLEEP) {
        if (forcePlayerMiss) {
          if (pMove.pp > 0) {
            pMove.pp--;
          }
        } else if (
          (pMove.lowerName === "sucker punch" || pMove.lowerName === "thunderclap")
          && (!eMove || eMove.category === MoveCategory.STATUS)
        ) {
          // Group 1: Sucker Punch / Thunderclap fail if target uses a Status move!
          if (pMove.pp > 0) {
            pMove.pp--;
          }
        } else if (pMove.lowerName === "baton pass") {
          // Group 6: Baton Pass transfers all stat stages to the best healthy bench teammate!
          if (pMove.pp > 0) {
            pMove.pp--;
          }
          const rep = pickBestAutoReplacement(next.playerParty, next.pActive, eMon);
          if (rep >= 0) {
            const passedStages = [...pMon.stages] as [number, number, number, number, number, number];
            pMon.stages = [0, 0, 0, 0, 0, 0];
            next.pActive = rep;
            pMon = next.playerParty[next.pActive];
            pMon.stages = passedStages;
            pMon.turnCount = 1;
          }
        } else {
          applyMoveEffect(pMon, pMove, eMon, next.weather, next.terrain, next.enemyReflect, next.enemyLightScreen);
          applyMoveWeatherTerrain(pMove, next);
          // Group 6: Pivot moves (U-turn, Volt Switch, Flip Turn, Parting Shot) switch out after hitting!
          if (PIVOT_MOVES.has(pMove.lowerName) && pMon.hp > 0) {
            const rep = pickBestAutoReplacement(next.playerParty, next.pActive, eMon);
            if (rep >= 0) {
              if (hasAbility(pMon, "regenerator")) {
                pMon.hp = Math.min(pMon.maxHp, pMon.hp + pMon.maxHp * 0.33);
              }
              const passedBatonStages = pMon.hasBaton
                ? ([...pMon.stages] as [number, number, number, number, number, number])
                : null;
              pMon.stages = [0, 0, 0, 0, 0, 0];
              pMon.confused = false;
              pMon.cursed = false;
              pMon.saltCured = false;
              pMon.encoredMoveIdx = -1;
              pMon.taunted = false;
              pMon.seeded = false;
              pMon.perishTurns = 0;
              pMon.substituteHp = 0;
              next.pActive = rep;
              pMon = next.playerParty[next.pActive];
              if (passedBatonStages) {
                pMon.stages = passedBatonStages;
              }
              pMon.turnCount = 1;
              applyEntryWeatherTerrain(pMon, next);
            }
          }
        }
      }
    };

    if (pFirst) {
      const pIsProtect = Boolean(
        pMove && !forcePlayerMiss && PROTECT_MOVES.has(pMove.lowerName) && !pMon.protectedLastTurn,
      );
      if (pIsProtect && pMove) {
        if (pMove.pp > 0) {
          pMove.pp--;
        }
        if (pMove.lowerName === "king's shield" && hasAbility(pMon, "stance change")) {
          pMon.isBladeForme = false;
        }
        pMon.protectedLastTurn = true;
        // Enemy attack is blocked by Protect / King's Shield / Spiky Shield!
        if (eMove && eMon.hp > 0 && eMon.status !== StatusEffect.SLEEP) {
          if (eMove.pp > 0) {
            eMove.pp--;
          }
          if (eMove.category === MoveCategory.PHYSICAL && eMove.power > 0) {
            if (pMove.lowerName === "spiky shield" && !hasAbility(eMon, "magic guard")) {
              eMon.hp = Math.max(0, eMon.hp - Math.floor(eMon.maxHp / 8));
            } else if (pMove.lowerName === "king's shield" && !hasAbility(eMon, "clear body")) {
              eMon.stages[Stat.ATK] = clampStage(eMon.stages[Stat.ATK] - 1);
            }
          }
        }
      } else {
        pMon.protectedLastTurn = false;
        const eHpBeforePlayer = eMon.hp;
        executePlayerMove();
        // Stealth Rock / Spikes setup on opponent side
        if (pMove && !forcePlayerMiss && pMon.hp > 0) {
          if (pMove.lowerName === "stealth rock") {
            next.enemyStealthRock = true;
          } else if (pMove.lowerName === "spikes") {
            next.enemySpikes = Math.min(3, next.enemySpikes + 1);
          }
        }
        // Fake Out (+3 prio, Turn 1): flinches opponent and cancels their turn if it dealt damage!
        const fakeOutFlinch =
          pMove?.lowerName === "fake out"
          && !forcePlayerMiss
          && pMon.turnCount === 1
          && eMon.hp < eHpBeforePlayer
          && !hasAbility(eMon, "inner focus")
          && !hasAbility(eMon, "shield dust");
        const powderTriggered =
          pMove?.lowerName === "powder"
          && !forcePlayerMiss
          && pMon.hp > 0
          && eMon.hp > 0
          && eMove?.type === PokemonType.FIRE
          && getEffectiveWeather(next.weather, pMon, eMon) !== WeatherType.HEAVY_RAIN;
        if (powderTriggered) {
          if (!hasAbility(eMon, "magic guard")) {
            eMon.hp = Math.max(0, eMon.hp - Math.floor(eMon.maxHp / 4));
          }
        } else if (!fakeOutFlinch && eMove && eMon.hp > 0 && pMon.hp > 0 && eMon.status !== StatusEffect.SLEEP) {
          applyMoveEffect(
            eMon,
            eMove,
            pMon,
            next.weather,
            next.terrain,
            next.playerReflect,
            next.playerLightScreen,
            true,
          );
          applyMoveWeatherTerrain(eMove, next);
          if (eMove.lowerName === "rapid spin" || eMove.lowerName === "defog") {
            next.enemyStealthRock = false;
            next.enemySpikes = 0;
          }
        }
      }
    } else {
      pMon.protectedLastTurn = false;
      const pHpBeforeEnemy = pMon.hp;
      if (eMove && eMon.hp > 0 && pMon.hp > 0 && eMon.status !== StatusEffect.SLEEP) {
        applyMoveEffect(
          eMon,
          eMove,
          pMon,
          next.weather,
          next.terrain,
          next.playerReflect,
          next.playerLightScreen,
          true,
        );
        applyMoveWeatherTerrain(eMove, next);
      }
      // Focus Punch (-3 priority) loses focus and deals 0 damage if the user took any direct damage this turn!
      const lostFocus = pMove?.lowerName === "focus punch" && pMon.hp < pHpBeforeEnemy;
      if (!lostFocus) {
        executePlayerMove();
        if (pMove && !forcePlayerMiss && pMon.hp > 0) {
          if (pMove.lowerName === "stealth rock") {
            next.enemyStealthRock = true;
          } else if (pMove.lowerName === "spikes") {
            next.enemySpikes = Math.min(3, next.enemySpikes + 1);
          }
        }
      }
    }

    // Geomancy 2-turn charge: opponent gets a 2nd free attack on the charge turn before +2 SpAtk/+2 SpDef/+2 Spd completes!
    if (pMove && !forcePlayerMiss && pMove.lowerName === "geomancy" && pMon.hp > 0 && eMon.hp > 0) {
      next.turns += 1;
      if (eMove && eMon.status !== StatusEffect.SLEEP) {
        applyMoveEffect(eMon, eMove, pMon, next.weather, next.terrain, false, false, true);
      }
    }

    // Recharge moves (Eternabeam, Hyper Beam, Giga Impact...): if the battle is NOT over after the hit,
    // the player loses the entire next turn recharging and eats a FREE enemy attack!
    if (pMove && !forcePlayerMiss && RECHARGE_MOVES.has(pMove.lowerName) && pMon.hp > 0) {
      const enemyStillHasMons = eMon.hp > 0 || next.enemyParty.some((m, idx) => idx !== next.eActive && m.hp > 0);
      if (enemyStillHasMons) {
        next.turns += 1;
        if (eMove && eMon.hp > 0 && eMon.status !== StatusEffect.SLEEP) {
          applyMoveEffect(eMon, eMove, pMon, next.weather, next.terrain, false, false, true);
        } else {
          // Even if eMon fainted, the next trainer mon comes in and gets a free turn on the recharging Carry
          pMon.hp = Math.max(0, pMon.hp - pMon.maxHp * 0.45);
        }
      }
    }
  }

  // Clear 1-turn semi-invulnerable state, increment field turnCount, tick Sleep wake-up, and trigger Speed Boost!
  if (pMon.hp > 0 && eMon.hp > 0) {
    eMon.semiInvulnerable = false;
    pMon.semiInvulnerable = false;
    pMon.turnCount++;
    eMon.turnCount++;
    if (pMon.status === StatusEffect.SLEEP) {
      pMon.sleepTurns = Math.max(0, pMon.sleepTurns - 1);
      if (pMon.sleepTurns === 0) {
        pMon.status = StatusEffect.NONE;
      }
    }
    if (eMon.status === StatusEffect.SLEEP) {
      eMon.sleepTurns = Math.max(0, eMon.sleepTurns - 1);
      if (eMon.sleepTurns === 0) {
        eMon.status = StatusEffect.NONE;
      }
    }
    if (hasAbility(pMon, "speed boost")) {
      pMon.stages[Stat.SPD] = clampStage(pMon.stages[Stat.SPD] + 1);
    }
    if (hasAbility(eMon, "speed boost")) {
      eMon.stages[Stat.SPD] = clampStage(eMon.stages[Stat.SPD] + 1);
    }
  }

  // End-of-turn residual damage & healing (Leech Seed, Burn, Poison, Leftovers, Sandstorm, Grassy Terrain)
  const eotWeather = getEffectiveWeather(next.weather, pMon, eMon);
  if (pMon.hp > 0 && pMon.leftoversStacks > 0) {
    pMon.hp = Math.min(pMon.maxHp, pMon.hp + (pMon.maxHp / 16) * pMon.leftoversStacks);
  }
  if (eMon.hp > 0 && eMon.leftoversStacks > 0) {
    eMon.hp = Math.min(eMon.maxHp, eMon.hp + (eMon.maxHp / 16) * eMon.leftoversStacks);
  }
  if (next.terrain === TerrainType.GRASSY) {
    if (pMon.hp > 0 && isGrounded(pMon)) {
      pMon.hp = Math.min(pMon.maxHp, pMon.hp + pMon.maxHp / 16);
    }
    if (eMon.hp > 0 && isGrounded(eMon)) {
      eMon.hp = Math.min(eMon.maxHp, eMon.hp + eMon.maxHp / 16);
    }
  }
  if (eotWeather === WeatherType.SANDSTORM) {
    const isSandImmune = (m: SimMon) =>
      m.types.includes(PokemonType.ROCK)
      || m.types.includes(PokemonType.GROUND)
      || m.types.includes(PokemonType.STEEL)
      || hasAbility(m, "magic guard")
      || hasAbility(m, "overcoat")
      || hasAbility(m, "sand veil")
      || hasAbility(m, "sand rush")
      || hasAbility(m, "sand force");
    if (pMon.hp > 0 && !isSandImmune(pMon)) {
      pMon.hp = Math.max(0, pMon.hp - pMon.maxHp / 16);
    }
    if (eMon.hp > 0 && !isSandImmune(eMon)) {
      eMon.hp = Math.max(0, eMon.hp - eMon.maxHp / 16);
    }
  }
  if (pMon.hp > 0 && eMon.hp > 0) {
    if (eMon.seeded) {
      const drain = eMon.maxHp / 8;
      eMon.hp = Math.max(0, eMon.hp - drain);
      pMon.hp = Math.min(pMon.maxHp, pMon.hp + drain);
    }
    if (pMon.seeded && !hasAbility(pMon, "magic guard")) {
      const drain = pMon.maxHp / 8;
      pMon.hp = Math.max(0, pMon.hp - drain);
      eMon.hp = Math.min(eMon.maxHp, eMon.hp + drain);
    }
    if (pMon.cursed && !hasAbility(pMon, "magic guard")) {
      pMon.hp = Math.max(0, pMon.hp - pMon.maxHp / 4);
    }
    if (eMon.cursed && !hasAbility(eMon, "magic guard")) {
      eMon.hp = Math.max(0, eMon.hp - eMon.maxHp / 4);
    }
    if (pMon.saltCured && !hasAbility(pMon, "magic guard")) {
      const saltFrac = pMon.types.includes(PokemonType.WATER) || pMon.types.includes(PokemonType.STEEL) ? 0.25 : 0.125;
      pMon.hp = Math.max(0, pMon.hp - pMon.maxHp * saltFrac);
    }
    if (eMon.saltCured && !hasAbility(eMon, "magic guard")) {
      const saltFrac = eMon.types.includes(PokemonType.WATER) || eMon.types.includes(PokemonType.STEEL) ? 0.25 : 0.125;
      eMon.hp = Math.max(0, eMon.hp - eMon.maxHp * saltFrac);
    }
    // Confused player mon faces 33% self-hit risk each turn (encourages switching out to cure when chipped/stalled!)
    if (pMon.confused && pMon.hp > 0) {
      pMon.hp = Math.max(0, pMon.hp - pMon.maxHp * 0.08);
    }
    if (
      eMon.status === StatusEffect.BURN
      || eMon.status === StatusEffect.POISON
      || eMon.status === StatusEffect.TOXIC
    ) {
      eMon.hp = Math.max(0, eMon.hp - eMon.maxHp / 8);
    }
    if (
      pMon.status === StatusEffect.BURN
      || pMon.status === StatusEffect.POISON
      || pMon.status === StatusEffect.TOXIC
    ) {
      if (
        hasAbility(pMon, "poison heal")
        && (pMon.status === StatusEffect.POISON || pMon.status === StatusEffect.TOXIC)
      ) {
        pMon.hp = Math.min(pMon.maxHp, pMon.hp + pMon.maxHp / 8);
      } else if (!hasAbility(pMon, "magic guard")) {
        pMon.hp = Math.max(0, pMon.hp - pMon.maxHp / 8);
      }
    }
    // Toxic Orb / Flame Orb end-of-turn activation
    if (pMon.hp > 0 && pMon.status === StatusEffect.NONE) {
      if (pMon.hasToxicOrb && !pMon.types.includes(PokemonType.POISON) && !pMon.types.includes(PokemonType.STEEL)) {
        pMon.status = StatusEffect.TOXIC;
      } else if (pMon.hasFlameOrb && !pMon.types.includes(PokemonType.FIRE)) {
        pMon.status = StatusEffect.BURN;
      }
    }
  }

  // Free switch-in on faint: predict real Trainer AI sending out the strongest counter against pMon!
  if (eMon.hp <= 0) {
    let nextE = -1;
    let bestThreat = -1;
    for (let i = 0; i < next.enemyParty.length; i++) {
      const cand = next.enemyParty[i];
      if (!cand || cand.hp <= 0) {
        continue;
      }
      if (nextE < 0) {
        nextE = i;
      }
      if (pMon.hp > 0) {
        let candThreat = 0;
        for (const emv of cand.moves) {
          if (emv.pp > 0 && emv.category !== MoveCategory.STATUS && emv.power > 0) {
            const d = calcDamage(cand, emv, pMon, next.weather, next.terrain, false, false, false, true);
            candThreat = Math.max(candThreat, d / Math.max(1, pMon.hp));
          }
        }
        if (candThreat > bestThreat) {
          bestThreat = candThreat;
          nextE = i;
        }
      }
    }
    if (nextE >= 0) {
      next.eActive = nextE;
      const newE = next.enemyParty[nextE];
      if (!hasAbility(newE, "magic guard")) {
        if (next.enemyStealthRock) {
          const rockEff = typeEff(PokemonType.ROCK, newE.types);
          newE.hp = Math.max(0, newE.hp - Math.floor(newE.maxHp * 0.125 * rockEff));
        }
        if (next.enemySpikes > 0 && isGrounded(newE) && newE.hp > 0) {
          const spikeFrac = next.enemySpikes === 1 ? 1 / 8 : next.enemySpikes === 2 ? 1 / 6 : 1 / 4;
          newE.hp = Math.max(0, newE.hp - Math.floor(newE.maxHp * spikeFrac));
        }
        if (next.enemyStickyWeb && isGrounded(newE) && newE.hp > 0) {
          newE.stages[Stat.SPD] = clampStage(newE.stages[Stat.SPD] - 1);
        }
        if (
          next.enemyToxicSpikes > 0
          && isGrounded(newE)
          && newE.hp > 0
          && newE.status === StatusEffect.NONE
          && !newE.types.includes(PokemonType.POISON)
          && !newE.types.includes(PokemonType.STEEL)
        ) {
          newE.status = next.enemyToxicSpikes >= 2 ? StatusEffect.TOXIC : StatusEffect.POISON;
        }
      }
      applyEntryWeatherTerrain(newE, next);
    }
  }
  if (pMon.hp <= 0) {
    const curE = next.enemyParty[next.eActive];
    const nextP = pickBestAutoReplacement(next.playerParty, next.pActive, curE);
    if (nextP >= 0) {
      next.pActive = nextP;
      const newP = next.playerParty[nextP];
      if (next.playerStickyWeb && isGrounded(newP) && newP.hp > 0) {
        newP.stages[Stat.SPD] = clampStage(newP.stages[Stat.SPD] - 1);
      }
      if (
        next.playerToxicSpikes > 0
        && isGrounded(newP)
        && newP.hp > 0
        && newP.status === StatusEffect.NONE
        && !newP.types.includes(PokemonType.POISON)
        && !newP.types.includes(PokemonType.STEEL)
      ) {
        newP.status = next.playerToxicSpikes >= 2 ? StatusEffect.TOXIC : StatusEffect.POISON;
      }
      applyEntryWeatherTerrain(newP, next);
    }
  }

  return next;
}

function isTerminal(state: SimState): { done: boolean; playerWon: boolean } {
  const pAlive = state.playerParty.some(m => m.hp > 0);
  const eAlive = state.enemyParty.some(m => m.hp > 0);
  if (!eAlive) {
    return { done: true, playerWon: true };
  }
  if (!pAlive) {
    return { done: true, playerWon: false };
  }
  return { done: false, playerWon: false };
}

/**
 * Static state evaluation:
 * Maximizes winning, remaining player HP%, alive teammates, speed (fewest turns), and PP conservation.
 */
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

const SPECIAL_SETUP_MOVES = new Set(["nasty plot", "calm mind", "take heart", "quiver dance", "tail glow", "geomancy"]);

const USEFUL_STATUS_MOVES = new Set([
  "recover",
  "roost",
  "synthesis",
  "moonlight",
  "morning sun",
  "slack off",
  "soft-boiled",
  "milk drink",
  "shore up",
  "rest",
  "strength sap",
  "wish",
  "swords dance",
  "dragon dance",
  "quiver dance",
  "nasty plot",
  "calm mind",
  "take heart",
  "tidy up",
  "clangorous soul",
  "fillet away",
  "growth",
  "shell smash",
  "bulk up",
  "coil",
  "shift gear",
  "tail glow",
  "victory dance",
  "geomancy",
  "no retreat",
  "focus energy",
  "dragon cheer",
  "belly drum",
  "leech seed",
  "salt cure",
  "powder",
  "stealth rock",
  "spikes",
  "king's shield",
  "curse",
  "toxic",
  "will-o-wisp",
  "spore",
  "sleep powder",
  "hypnosis",
  "yawn",
  "dark void",
  "thunder wave",
  "glare",
]);

function evaluateState(state: SimState): number {
  let pHpSum = 0;
  let pAlive = 0;
  for (const m of state.playerParty) {
    if (m.hp > 0) {
      pAlive++;
      pHpSum += m.hp / m.maxHp;
    }
  }
  let eHpSum = 0;
  let eAlive = 0;
  for (const m of state.enemyParty) {
    if (m.hp > 0) {
      eAlive++;
      eHpSum += m.hp / m.maxHp;
    }
  }

  if (eAlive === 0) {
    // W200 Eternatus Phase 1 is immediately followed by 2v1 Eternamax Phase 2 — heavily value keeping HP/alive/PP!
    if (state.isEternatusPhase1) {
      return 10000 + pHpSum * 900 + pAlive * 520 - state.turns * 35 - state.ppSpent * 12;
    }
    // Victory: heavily reward remaining HP, alive count, fewest turns, and least PP spent!
    return 10000 + pHpSum * 450 + pAlive * 220 - state.turns * 40 - state.ppSpent * 6;
  }
  if (pAlive === 0) {
    // Defeat: prefer having dealt more damage & taken down more enemies
    return -10000 - eHpSum * 250 - eAlive * 300;
  }

  const pActive = state.playerParty[state.pActive];
  const eActive = state.enemyParty[state.eActive];
  const pCanDamageEnemy = Boolean(
    pActive
      && eActive
      && pActive.hp > 0
      && eActive.hp > 0
      && pActive.moves.some(
        mv =>
          mv.pp > 0
          && mv.category !== MoveCategory.STATUS
          && mv.power > 0
          && calcDamage(pActive, mv, eActive, state.weather, state.terrain) > 0,
      ),
  );
  // Scale setup value by remaining enemy party size — ONLY when we can actually damage the active enemy!
  // (Prevents Eternatus from suiciding with Nasty Plot against a Steel-type when out of Dragon Energy PP!)
  const sweepMult = eAlive >= 4 ? 3.0 : eAlive === 3 ? 2.1 : eAlive === 2 ? 1.35 : 0.85;
  const setupBonus =
    pActive && pCanDamageEnemy && pActive.hp / pActive.maxHp > 0.55
      ? (Math.min(3, Math.max(0, pActive.stages[Stat.ATK])) * 32
          + Math.min(3, Math.max(0, pActive.stages[Stat.SPATK])) * 32
          + Math.min(2, Math.max(0, pActive.stages[Stat.SPD])) * 28
          + Math.min(2, Math.max(0, pActive.stages[Stat.DEF])) * 14
          + Math.min(2, Math.max(0, pActive.stages[Stat.SPDEF])) * 14)
        * sweepMult
      : 0;

  const bossDotBonus =
    eActive && eActive.hp > 0 && eActive.bossSegments > 1 && eActive.hp / eActive.maxHp > 0.45
      ? (eActive.seeded ? 360 : 0)
        + (eActive.status === StatusEffect.BURN || eActive.status === StatusEffect.TOXIC ? 220 : 0)
        + (eActive.status === StatusEffect.SLEEP ? 180 : 0)
      : 0;

  const hazardBonus =
    eAlive >= 3 ? (state.enemyStealthRock ? 28 * (eAlive - 1) : 0) + state.enemySpikes * 14 * (eAlive - 1) : 0;

  // Strongly value killing enemies (-eAlive*520, -eHpSum*520), Boss DoT, Hazards, and tempo (-turns*40)
  // so Alpha-Beta never stalls with status moves to push Enemy #2 behind the depth-3 horizon!
  return (
    pHpSum * 420
    + pAlive * 240
    - eHpSum * 520
    - eAlive * 520
    + setupBonus
    + bossDotBonus
    + hazardBonus
    - state.turns * 40
    - state.ppSpent * 4
    - (state.playerParty[state.pActive]?.perishTurns === 1 ? 450 : 0)
  );
}

/**
 * Generate and order candidate player actions (Move Ordering: best moves first for maximum Alpha-Beta cutoffs!).
 */
function getOrderedPlayerActions(
  state: SimState,
  allowSwitch: boolean,
): Array<{ action: number; label: string; hint: number }> {
  const pMon = state.playerParty[state.pActive];
  const eMon = state.enemyParty[state.eActive];
  const actions: Array<{ action: number; label: string; hint: number }> = [];

  // Lock-in moves (Outrage, Thrash, Petal Dance, Raging Fury): forced to repeat the exact locked move (cannot switch or change move!)
  if (pMon.lockedMoveIdx >= 0 && pMon.lockTurns > 0) {
    const lockedMv = pMon.moves[pMon.lockedMoveIdx];
    if (lockedMv && lockedMv.usable && lockedMv.pp > 0) {
      return [{ action: ACTION_RANGES.MOVE_T0_START + lockedMv.index, label: `${lockedMv.name} [Locked]`, hint: 100 }];
    }
  }

  const hasDamagingOption = pMon.moves.some(
    mv =>
      mv.usable
      && mv.pp > 0
      && mv.category !== MoveCategory.STATUS
      && mv.power > 0
      && calcDamage(pMon, mv, eMon, state.weather, state.terrain) > 0,
  );

  for (const mv of pMon.moves) {
    if (!mv.usable || mv.pp <= 0) {
      continue;
    }
    if (pMon.taunted && mv.category === MoveCategory.STATUS) {
      continue;
    }
    if (pMon.encoredMoveIdx >= 0 && mv.index !== pMon.encoredMoveIdx) {
      continue;
    }
    let hint = 0;
    let tag = "";
    if (mv.category !== MoveCategory.STATUS && mv.power > 0) {
      const effAcc = getEffectiveAccuracy(pMon, mv, eMon, state.weather);
      const dmg = calcDamage(pMon, mv, eMon, state.weather, state.terrain, true);
      const ratio = dmg / Math.max(1, eMon.hp);
      const accTag = effAcc < 0.999 ? ` ${Math.round(effAcc * 100)}%` : "";
      if (ratio >= 1.0) {
        hint = 200 + effAcc * 30 + (mv.pp / mv.maxPp) * 10;
        tag = ` [OHKO${accTag}]`;
      } else {
        hint = ratio * 150;
        tag = ` [~${Math.min(100, Math.round(ratio * 100))}%${accTag}]`;
      }
    } else if (HEAL_MOVES.has(mv.lowerName)) {
      // Never spam Recover/Shore Up/Roost above 65% HP OR when enemy out-damages the +50% heal (>=48% Max HP/turn)!
      // For Rest (2-turn self-sleep): NEVER click Rest when above 45% HP or when we can OHKO the active enemy!
      if (hasDamagingOption) {
        if (pMon.hp / pMon.maxHp >= 0.65) {
          continue;
        }
        if (mv.lowerName === "rest") {
          const canOhkoNow = pMon.moves.some(
            m =>
              m.usable
              && m.pp > 0
              && m.category !== MoveCategory.STATUS
              && m.power > 0
              && calcDamage(pMon, m, eMon, state.weather, state.terrain, false, false, false, true) >= eMon.hp,
          );
          if (pMon.hp / pMon.maxHp >= 0.45 || canOhkoNow) {
            continue;
          }
        }
        let maxEnemyDmgRatio = 0;
        for (const emv of eMon.moves) {
          if (emv.pp > 0 && emv.power > 0) {
            const d = calcDamage(eMon, emv, pMon, state.weather, state.terrain, false, false, false, true);
            maxEnemyDmgRatio = Math.max(maxEnemyDmgRatio, d / Math.max(1, pMon.maxHp));
          }
        }
        if (maxEnemyDmgRatio >= 0.48) {
          continue;
        }
      }
      hint = pMon.hp / pMon.maxHp < 0.5 ? 90 : -30;
    } else if (USEFUL_STATUS_MOVES.has(mv.lowerName)) {
      const isNonGhostCurse = mv.lowerName === "curse" && !pMon.types.includes(PokemonType.GHOST);
      const isSetup =
        PHYSICAL_SETUP_MOVES.has(mv.lowerName)
        || SPECIAL_SETUP_MOVES.has(mv.lowerName)
        || mv.lowerName === "shell smash"
        || isNonGhostCurse;
      // Never suicide-setup when walled (0 damage to enemy), at low HP (<45%), or Choice-locked by Gorilla Tactics!
      if (isSetup && (!hasDamagingOption || pMon.hp / pMon.maxHp < 0.45 || hasAbility(pMon, "gorilla tactics"))) {
        continue;
      }
      // Never spam Will-O-Wisp on an already-statused or Fire-type target!
      if (
        mv.lowerName === "will-o-wisp"
        && (eMon.status !== StatusEffect.NONE || eMon.types.includes(PokemonType.FIRE))
      ) {
        continue;
      }
      // Never spam Sleep moves (Spore, Sleep Powder, Dark Void, Hypnosis, Yawn) on an already-statused target
      // (or powder sleep moves on Grass-types, which are immune)!
      const isPowderSleep = mv.lowerName === "spore" || mv.lowerName === "sleep powder";
      if (
        (isPowderSleep || mv.lowerName === "dark void" || mv.lowerName === "hypnosis" || mv.lowerName === "yawn")
        && (eMon.status !== StatusEffect.NONE || (isPowderSleep && eMon.types.includes(PokemonType.GRASS)))
      ) {
        continue;
      }
      // Never use a Physical setup move if we have no usable Atk-scaling Physical damaging moves (exclude Foul Play / Body Press!)
      if (PHYSICAL_SETUP_MOVES.has(mv.lowerName) || isNonGhostCurse) {
        const hasPhysMove = pMon.moves.some(
          m =>
            m.usable
            && m.pp > 0
            && m.category === MoveCategory.PHYSICAL
            && m.power > 0
            && m.lowerName !== "foul play"
            && m.lowerName !== "body press",
        );
        if (!hasPhysMove || pMon.stats[Stat.SPATK] > pMon.stats[Stat.ATK] * 1.2 || pMon.stages[Stat.ATK] >= 2) {
          continue;
        }
      } else if (SPECIAL_SETUP_MOVES.has(mv.lowerName)) {
        const hasSpecMove = pMon.moves.some(
          m => m.usable && m.pp > 0 && m.category === MoveCategory.SPECIAL && m.power > 0,
        );
        if (!hasSpecMove || pMon.stats[Stat.ATK] > pMon.stats[Stat.SPATK] * 1.2 || pMon.stages[Stat.SPATK] >= 2) {
          continue;
        }
      }
      // Only allow King's Shield on Aegislash (Stance Change) in 1v1; avoid generic Protect horizon-stalling!
      if (
        PROTECT_MOVES.has(mv.lowerName)
        && (pMon.protectedLastTurn
          || !hasAbility(pMon, "stance change")
          || (eMon.hp / eMon.maxHp < 0.35 && hasDamagingOption))
      ) {
        continue;
      }
      if (
        mv.lowerName === "stealth rock"
        && (state.enemyStealthRock || state.enemyParty.filter(m => m.hp > 0).length <= 1)
      ) {
        continue;
      }
      if (mv.lowerName === "spikes" && (state.enemySpikes >= 3 || state.enemyParty.filter(m => m.hp > 0).length <= 1)) {
        continue;
      }
      // Never waste a turn re-casting Leech Seed on a target that is already seeded, or Focus Energy when already boosted!
      if (mv.lowerName === "leech seed" && eMon.seeded && hasDamagingOption) {
        continue;
      }
      if (
        (mv.lowerName === "focus energy" || mv.lowerName === "dragon cheer")
        && (pMon.critBoost >= 2 || pMon.hp / pMon.maxHp < 0.45 || !hasDamagingOption)
      ) {
        continue;
      }
      // Only consider setup/DoT/sleep when enemy is not already almost dead
      if (eMon.hp / eMon.maxHp < 0.35 && hasDamagingOption) {
        continue;
      }
      hint = 40;
    } else {
      // Prune filler status moves (Growl, Tail Whip, Leer, Sand Attack, etc.) when a damaging move exists
      // to completely eliminate Horizon-Effect stalling!
      if (hasDamagingOption) {
        continue;
      }
      hint = -20;
    }
    actions.push({ action: mv.index, label: `${mv.name}${tag}`, hint });
  }

  if (allowSwitch) {
    for (let i = 0; i < state.playerParty.length; i++) {
      if (i === state.pActive || state.playerParty[i].hp <= 0) {
        continue;
      }
      const bench = state.playerParty[i];
      // Avoid switching into a critically injured mon (<35% HP) or a 0-PP Struggle-only mon!
      if (bench.hp / bench.maxHp < 0.35) {
        continue;
      }
      const benchHasUsableMove = bench.moves.some(
        mv =>
          mv.pp > 0
          && (mv.lowerName === "leech seed"
            || mv.lowerName === "salt cure"
            || mv.lowerName === "powder"
            || mv.lowerName === "spore"
            || mv.lowerName === "sleep powder"
            || (mv.lowerName === "curse" && bench.types.includes(PokemonType.GHOST))
            || (mv.category !== MoveCategory.STATUS
              && mv.power > 0
              && calcDamage(bench, mv, eMon, state.weather, state.terrain) > 0)),
      );
      if (!benchHasUsableMove) {
        continue;
      }
      // Check switch-in survival against the enemy's actual #1 threat vs CURRENT active mon `pMon`
      // (enemies lock their move BEFORE seeing our switch — allows Tinkaton to bait-switch into Eternabeam!)
      let bestEnemyMoveVsCurrent: SimMove | null = null;
      let bestThreatVsCurrent = -1;
      for (const emv of eMon.moves) {
        if (emv.pp > 0 && emv.power > 0) {
          const d = calcDamage(eMon, emv, pMon, state.weather, state.terrain, false, false, false, true);
          if (d > bestThreatVsCurrent) {
            bestThreatVsCurrent = d;
            bestEnemyMoveVsCurrent = emv;
          }
        }
      }
      const switchInDmg = bestEnemyMoveVsCurrent
        ? calcDamage(eMon, bestEnemyMoveVsCurrent, bench, state.weather, state.terrain, false, false, false, true)
        : 0;
      if (switchInDmg >= bench.hp * 0.9) {
        continue;
      }
      actions.push({
        action: ACTION_RANGES.SWITCH_START + i,
        label: `Đổi → ${bench.name}`,
        hint: 10,
      });
    }
  }

  actions.sort((a, b) => b.hint - a.hint);
  return actions;
}

/**
 * Order enemy moves by highest expected threat first (tightens Beta bound immediately!).
 * Audit Fix: checks mv.pp > 0, uses isEnemyAttack=true (1.0x max roll), and includes enemy Recover/Setup/Sleep!
 */
function getOrderedEnemyMoves(state: SimState): number[] {
  const pMon = state.playerParty[state.pActive];
  const eMon = state.enemyParty[state.eActive];
  const scored: Array<{ idx: number; threat: number }> = [];
  for (let idx = 0; idx < eMon.moves.length; idx++) {
    const mv = eMon.moves[idx];
    if (mv.pp <= 0) {
      continue;
    }
    let threat = 1;
    if (mv.category !== MoveCategory.STATUS && (mv.power > 0 || WEIGHT_OR_SPEED_MOVES.has(mv.lowerName))) {
      threat = calcDamage(eMon, mv, pMon, state.weather, state.terrain, false, false, false, true);
    } else if (HEAL_MOVES.has(mv.lowerName) && eMon.hp / eMon.maxHp < 0.55) {
      threat = pMon.maxHp * 0.9;
    } else if (
      (mv.lowerName === "spore" || mv.lowerName === "sleep powder" || mv.lowerName === "dark void")
      && pMon.status === StatusEffect.NONE
    ) {
      threat = pMon.maxHp * 0.75;
    } else if (USEFUL_STATUS_MOVES.has(mv.lowerName) && eMon.hp / eMon.maxHp > 0.6) {
      threat = pMon.maxHp * 0.35;
    }
    scored.push({ idx, threat });
  }
  scored.sort((a, b) => b.threat - a.threat);
  // Keep top 2–3 most threatening enemy moves to keep branching tight while remaining defensively sound
  return scored.slice(0, 3).map(s => s.idx);
}

interface TtEntry {
  depth: number;
  value: number;
  flag: 0 | 1 | 2; // 0 = EXACT, 1 = LOWERBOUND (alpha), 2 = UPPERBOUND (beta)
  bestAction?: number;
}

function makeStateKey(s: SimState): string {
  const p = s.playerParty[s.pActive];
  const e = s.enemyParty[s.eActive];
  const pHps = s.playerParty.map(m => Math.round((m.hp / m.maxHp) * 20)).join(",");
  const eHps = s.enemyParty.map(m => Math.round((m.hp / m.maxHp) * 20)).join(",");
  return `${s.pActive}|${s.eActive}|${pHps}|${eHps}|${p.stages[1]},${p.stages[2]},${p.stages[3]},${p.stages[4]},${p.stages[5]},${p.status},${p.critBoost},${p.sitrusBerries},${p.reviverSeed ? 1 : 0}|${e.stages[1]},${e.stages[2]},${e.stages[3]},${e.stages[4]},${e.stages[5]},${e.status},${e.seeded ? 1 : 0},${e.sitrusBerries},${e.reviverSeed ? 1 : 0},${e.bossSegmentIndex}|${s.weather},${s.terrain}|${s.turns}`;
}

/**
 * Stockfish-style Iterative Deepening Minimax with Alpha-Beta Pruning, Transposition Table & Move Ordering.
 * Runs in <= `timeBudgetMs` (default 35ms) up to `maxDepth` (default 5 full turns = 10 plies).
 */
export function runAlphaBetaSearch(
  scene: BattleScene,
  canSwitch: boolean,
  maxDepth = 5,
  timeBudgetMs = 35,
  maxNodes = 8000,
  bannedActions?: ReadonlySet<number>,
): AlphaBetaResult | null {
  const rootState = buildInitialState(scene);
  if (!rootState) {
    return null;
  }

  let rootActions = getOrderedPlayerActions(rootState, canSwitch);
  if (bannedActions && bannedActions.size > 0) {
    rootActions = rootActions.filter(a => !bannedActions.has(a.action));
    // Smart Retry Tree Search: if standard root pruning left <2 unbanned choices,
    // unlock all legal non-banned moves & alive switches so retries explore genuinely new lines!
    if (rootActions.length < 2) {
      const seen = new Set(rootActions.map(a => a.action));
      const pMon = rootState.playerParty[rootState.pActive];
      for (const mv of pMon.moves) {
        if (mv.usable && mv.pp > 0 && !bannedActions.has(mv.index) && !seen.has(mv.index)) {
          rootActions.push({ action: mv.index, label: `${mv.name} [Retry]`, hint: -10 });
          seen.add(mv.index);
        }
      }
      if (canSwitch) {
        for (let i = 0; i < rootState.playerParty.length; i++) {
          const swAct = ACTION_RANGES.SWITCH_START + i;
          if (
            i !== rootState.pActive
            && rootState.playerParty[i].hp > 0
            && !bannedActions.has(swAct)
            && !seen.has(swAct)
          ) {
            rootActions.push({ action: swAct, label: `Đổi → ${rootState.playerParty[i].name} [Retry]`, hint: -15 });
            seen.add(swAct);
          }
        }
      }
    }
  }
  if (rootActions.length === 0) {
    return null;
  }

  const startTime = Date.now();
  const effectiveTimeBudgetMs = IS_HEADLESS_NODE ? Number.POSITIVE_INFINITY : timeBudgetMs;
  let nodesSearched = 0;
  let prunes = 0;
  let timedOut = false;
  const tt = new Map<string, TtEntry>();
  // Stockfish Killer Moves table (2 killer actions per depth that recently caused beta-cutoffs)
  const killers: [number, number][] = Array.from({ length: maxDepth + 4 }, () => [-1, -1]);

  function searchMax(state: SimState, depth: number, alpha: number, beta: number, qDepth = 0): number {
    nodesSearched++;
    if (
      nodesSearched >= maxNodes
      || (!IS_HEADLESS_NODE && nodesSearched % 64 === 0 && Date.now() - startTime >= effectiveTimeBudgetMs)
    ) {
      timedOut = true;
      return evaluateState(state);
    }

    const term = isTerminal(state);
    if (term.done) {
      return evaluateState(state);
    }
    if (depth <= 0) {
      // Upgrade #3: Quiescence Search (+2 ply) when either active mon is low HP (<35%) to resolve pending KOs!
      const pAct = state.playerParty[state.pActive];
      const eAct = state.enemyParty[state.eActive];
      const isVolatile = pAct.hp / pAct.maxHp < 0.35 || eAct.hp / eAct.maxHp < 0.35;
      if (!isVolatile || qDepth >= 2) {
        return evaluateState(state);
      }
      const qActs = getOrderedPlayerActions(state, false).slice(0, 2);
      const qEMoves = getOrderedEnemyMoves(state).slice(0, 1);
      let qBest = evaluateState(state); // stand-pat baseline
      if (qBest > alpha) {
        alpha = qBest;
      }
      if (alpha >= beta) {
        return qBest;
      }
      for (const qa of qActs) {
        const next = simulateTurn(state, qa.action, qEMoves[0] ?? -1, false);
        const val = searchMax(next, 0, alpha, beta, qDepth + 1);
        if (val > qBest) {
          qBest = val;
        }
        if (qBest > alpha) {
          alpha = qBest;
        }
        if (alpha >= beta || timedOut) {
          prunes++;
          break;
        }
      }
      return qBest;
    }

    const origAlpha = alpha;
    const key = makeStateKey(state);
    const cached = tt.get(key);
    if (cached && cached.depth >= depth) {
      if (cached.flag === 0) {
        prunes++;
        return cached.value;
      }
      if (cached.flag === 1 && cached.value > alpha) {
        alpha = cached.value;
      } else if (cached.flag === 2 && cached.value < beta) {
        beta = cached.value;
      }
      if (alpha >= beta) {
        prunes++;
        return cached.value;
      }
    }

    const pActions = getOrderedPlayerActions(state, depth >= 2);
    // Stockfish Move Ordering: TT PV action FIRST, then Killer Moves at this depth, to maximize Alpha-Beta cutoffs!
    if (pActions.length > 1) {
      let insertAt = 0;
      if (cached && cached.bestAction !== undefined && cached.bestAction >= 0) {
        const pvIdx = pActions.findIndex(a => a.action === cached.bestAction);
        if (pvIdx > insertAt) {
          const [pvAct] = pActions.splice(pvIdx, 1);
          pActions.splice(insertAt, 0, pvAct);
          insertAt++;
        } else if (pvIdx === insertAt) {
          insertAt++;
        }
      }
      const depthKillers = killers[depth];
      if (depthKillers) {
        for (const kAct of depthKillers) {
          if (kAct < 0) {
            continue;
          }
          const kIdx = pActions.findIndex((a, idx) => idx >= insertAt && a.action === kAct);
          if (kIdx > insertAt) {
            const [kItem] = pActions.splice(kIdx, 1);
            pActions.splice(insertAt, 0, kItem);
            insertAt++;
          } else if (kIdx === insertAt) {
            insertAt++;
          }
        }
      }
    }
    const eMoves = getOrderedEnemyMoves(state);
    if (pActions.length === 0) {
      return evaluateState(state);
    }

    let bestVal = Number.NEGATIVE_INFINITY;
    let bestAct = pActions[0].action;
    for (const pa of pActions) {
      // Min node: enemy picks worst-case counter move (prevents infinite 0-damage Bait/Pivot switch loops!)
      let worstForPlayer = Number.POSITIVE_INFINITY;
      for (const emIdx of eMoves.length > 0 ? eMoves : [-1]) {
        const nextState = simulateTurn(state, pa.action, emIdx);
        const val = searchMax(nextState, depth - 1, alpha, Math.min(beta, worstForPlayer));
        if (val < worstForPlayer) {
          worstForPlayer = val;
        }
        if (worstForPlayer <= alpha) {
          prunes++;
          break; // Alpha cutoff!
        }
        if (timedOut) {
          break;
        }
      }
      if (worstForPlayer > bestVal) {
        bestVal = worstForPlayer;
        bestAct = pa.action;
      }
      if (bestVal > alpha) {
        alpha = bestVal;
      }
      if (alpha >= beta) {
        prunes++;
        const dk = killers[depth];
        if (dk && dk[0] !== pa.action) {
          dk[1] = dk[0];
          dk[0] = pa.action;
        }
        break; // Beta cutoff!
      }
      if (timedOut) {
        break;
      }
    }

    if (!timedOut && tt.size < 6000) {
      const flag: 0 | 1 | 2 = bestVal <= origAlpha ? 2 : bestVal >= beta ? 1 : 0;
      tt.set(key, { depth, value: bestVal, flag, bestAction: bestAct });
    }

    return bestVal;
  }

  let bestDepthReached = 0;
  let bestCandidates: AlphaBetaCandidate[] = rootActions.map(a => ({
    action: a.action,
    score: a.hint,
    label: a.label,
  }));

  // Iterative Deepening with Expectiminimax Hit/Miss Chance Nodes at Root!
  const rootPMon = rootState.playerParty[rootState.pActive];
  const rootEMon = rootState.enemyParty[rootState.eActive];
  const justSwitchedLastTurn = wasPlayerSwitchLastTurn(
    scene.currentBattle?.waveIndex ?? -1,
    scene.currentBattle?.turn ?? 0,
  );
  const rootHasDamagingMove = rootPMon.moves.some(
    mv =>
      mv.usable
      && mv.pp > 0
      && mv.category !== MoveCategory.STATUS
      && mv.power > 0
      && calcDamage(rootPMon, mv, rootEMon, rootState.weather, rootState.terrain, true) > 0,
  );
  for (let depth = 1; depth <= maxDepth; depth++) {
    const iterCandidates: AlphaBetaCandidate[] = [];
    let alpha = Number.NEGATIVE_INFINITY;
    const eMoves = getOrderedEnemyMoves(rootState);

    for (const cand of bestCandidates) {
      const isMove = cand.action >= ACTION_RANGES.MOVE_T0_START && cand.action < ACTION_RANGES.SWITCH_START;
      const pMove = isMove ? rootPMon.moves[cand.action] : undefined;
      const effAcc = pMove ? getEffectiveAccuracy(rootPMon, pMove, rootEMon, rootState.weather) : 1.0;

      // Branch 1: HIT (or Switch)
      // For a root Switch into an immunity/4x-resist against the enemy's locked #1 threat (e.g. Tinkaton into Eternabeam!),
      // evaluate Turn 1 against `eMoves[0]` (real Simultaneous-Turn law), while deeper plies stay pure worst-case (no switch loops!).
      let rootEnemyMoves = eMoves.length > 0 ? eMoves : [-1];
      // Allow 1-turn simultaneous immunity pivot, but block consecutive switch ping-pong when we JUST switched last turn!
      if (!isMove && eMoves.length > 0 && !justSwitchedLastTurn) {
        const swIdx = cand.action - ACTION_RANGES.SWITCH_START;
        const swMon = rootState.playerParty[swIdx];
        const eTopMove = rootEMon.moves[eMoves[0]];
        if (swMon && eTopMove && eTopMove.power > 0 && typeEff(eTopMove.type, swMon.types) <= 0.25) {
          rootEnemyMoves = [eMoves[0]];
        }
      } else if (
        pMove?.lowerName === "powder"
        && eMoves.length > 0
        && rootEMon.moves[eMoves[0]]?.type === PokemonType.FIRE
      ) {
        // Real Simultaneous-Turn law: when enemy's #1 threat is a Fire move (e.g. Flamethrower vs 4x-weak Abomasnow),
        // enemy cannot "peek" at our Powder and dodge it — Powder cancels Flamethrower & blows up 25% Max HP!
        rootEnemyMoves = [eMoves[0]];
      }
      let worstHit = Number.POSITIVE_INFINITY;
      for (const emIdx of rootEnemyMoves) {
        const nextState = simulateTurn(rootState, cand.action, emIdx, false);
        const val = searchMax(nextState, depth - 1, effAcc < 0.999 ? Number.NEGATIVE_INFINITY : alpha, worstHit);
        if (val < worstHit) {
          worstHit = val;
        }
        if (effAcc >= 0.999 && worstHit <= alpha) {
          prunes++;
          break; // Exact Alpha cutoff for 100%-acc moves & switches!
        }
        if (timedOut) {
          break;
        }
      }
      if (timedOut) {
        break;
      }

      // Branch 2: MISS (Expectiminimax chance node for <100% accuracy moves!)
      // CRITICAL: MUST search at the exact same depth (depth - 1) and clamp worstMiss <= worstHit!
      // Searching miss at depth - 2 caused a severe horizon effect where stopping 1 turn earlier made missing look
      // +500 pts better than hitting, causing resisted 80%-acc Hydro Pump / 70%-acc Thunder to beat 100%-acc STAB nukes!
      let finalScore = worstHit;
      if (effAcc < 0.999) {
        let worstMiss = Number.POSITIVE_INFINITY;
        for (const emIdx of eMoves.length > 0 ? eMoves : [-1]) {
          const missState = simulateTurn(rootState, cand.action, emIdx, true);
          const val = searchMax(missState, Math.max(0, depth - 1), Number.NEGATIVE_INFINITY, worstMiss);
          if (val < worstMiss) {
            worstMiss = val;
          }
          if (timedOut) {
            break;
          }
        }
        if (timedOut) {
          break;
        }
        worstMiss = Math.min(worstMiss, worstHit);
        // Risk-averse expected value: missing a move that causes a wipe heavily penalizes gambling!
        finalScore = effAcc * worstHit + (1 - effAcc) * worstMiss;
      }

      // Anti-ping-pong penalty: if we JUST switched on the previous turn and can still deal damage, penalize
      // switching again immediately so 2 mons never bleed out cycling back and forth (e.g. Minior <-> Tinkaton)!
      if (!isMove && justSwitchedLastTurn && rootHasDamagingMove) {
        finalScore -= 180;
      }

      // Tie-breaker + anti-horizon bonus for root 1v1 damaging moves:
      // 1) In equal-value losing branches (-12200), prefer immediate damaging / OHKO moves over 0-damage setup moves.
      // 2) Anti-horizon OHKO bonus (+60): when we have a clean 100%-acc OHKO that takes the KO without dying
      //    (either we outspeed the enemy or survive its best hit), reward taking the immediate KO so Alpha-Beta
      //    doesn't switch/stall just to push the Trainer's next counter outside the depth=5 search horizon!
      let tieBreak = 0;
      if (isMove) {
        const mv = rootPMon.moves.find(m => m.index === cand.action);
        if (mv && mv.category !== MoveCategory.STATUS && mv.power > 0) {
          const dmg = calcDamage(
            rootPMon,
            mv,
            rootEMon,
            rootState.weather,
            rootState.terrain,
            false,
            false,
            false,
            true,
          );
          const dmgRatio = Math.min(1.5, dmg / Math.max(1, rootEMon.hp));
          tieBreak = 0.05 + dmgRatio * 0.25 * effAcc;
          if (dmg >= rootEMon.hp && effAcc >= 0.999) {
            const pSpe = effStat(rootPMon, Stat.SPD, false, rootState.weather);
            const eSpe = effStat(rootEMon, Stat.SPD, false, rootState.weather);
            const pPrio = getEffectivePriority(rootPMon, mv);
            const enemyMaxDmg = rootEMon.moves.reduce(
              (mx, em) =>
                em.pp > 0 && em.power > 0
                  ? Math.max(
                      mx,
                      calcDamage(
                        rootEMon,
                        em,
                        rootPMon,
                        rootState.weather,
                        rootState.terrain,
                        false,
                        false,
                        false,
                        true,
                      ),
                    )
                  : mx,
              0,
            );
            const weActFirst = pPrio > 0 || (pPrio === 0 && pSpe > eSpe);
            if (weActFirst || enemyMaxDmg < rootPMon.hp) {
              tieBreak += 60;
            }
          }
        }
      }
      iterCandidates.push({ action: cand.action, score: finalScore + tieBreak, label: cand.label });
      if (finalScore > alpha) {
        alpha = finalScore;
      }
    }

    if (!timedOut && iterCandidates.length === bestCandidates.length) {
      iterCandidates.sort((a, b) => b.score - a.score);
      bestCandidates = iterCandidates;
      bestDepthReached = depth;
    } else {
      break;
    }
  }

  return {
    bestAction: bestCandidates[0].action,
    bestScore: bestCandidates[0].score,
    depthReached: bestDepthReached,
    nodesSearched,
    prunes,
    candidates: bestCandidates,
  };
}

/**
 * Stockfish Alpha-Beta Search for `SwitchPhase` (forced switch after KO in 1v1 Single Battles).
 * Evaluates each healthy bench replacement by running 3-turn Alpha-Beta from that switch-in state
 * (with NO free enemy hit on entry, full Berry/Sturdy/Speed/Minimax 1.0x simulation!).
 */
export function runSwitchAlphaBetaSearch(
  scene: BattleScene,
  maxDepth = 3,
  timeBudgetMs = 20,
  maxNodes = 2500,
): AlphaBetaResult | null {
  const baseState = buildInitialState(scene);
  if (!baseState) {
    return null;
  }
  const battle = scene.currentBattle;
  const battlerCount = battle?.getBattlerCount?.() ?? 1;
  if (battlerCount > 1) {
    return null;
  }

  const eligibleIndices: number[] = [];
  for (let i = battlerCount; i < baseState.playerParty.length && i < 6; i++) {
    const m = baseState.playerParty[i];
    if (m && m.hp > 0) {
      eligibleIndices.push(i);
    }
  }
  if (eligibleIndices.length === 0) {
    return null;
  }

  const startTime = Date.now();
  const effectiveTimeBudgetMs = IS_HEADLESS_NODE ? Number.POSITIVE_INFINITY : timeBudgetMs;
  let nodesSearched = 0;
  let prunes = 0;
  let timedOut = false;
  const tt = new Map<string, TtEntry>();

  function searchSwMax(state: SimState, depth: number, alpha: number, beta: number): number {
    nodesSearched++;
    if (
      nodesSearched >= maxNodes
      || (!IS_HEADLESS_NODE && nodesSearched % 64 === 0 && Date.now() - startTime >= effectiveTimeBudgetMs)
    ) {
      timedOut = true;
      return evaluateState(state);
    }
    const term = isTerminal(state);
    if (term.done || depth <= 0) {
      return evaluateState(state);
    }
    const origAlpha = alpha;
    const key = makeStateKey(state);
    const cached = tt.get(key);
    if (cached && cached.depth >= depth) {
      if (cached.flag === 0) {
        prunes++;
        return cached.value;
      }
      if (cached.flag === 1 && cached.value > alpha) {
        alpha = cached.value;
      } else if (cached.flag === 2 && cached.value < beta) {
        beta = cached.value;
      }
      if (alpha >= beta) {
        prunes++;
        return cached.value;
      }
    }

    const pActions = getOrderedPlayerActions(state, false);
    const eMoves = getOrderedEnemyMoves(state);
    if (pActions.length === 0) {
      return evaluateState(state);
    }

    let bestVal = Number.NEGATIVE_INFINITY;
    for (const pa of pActions.slice(0, 4)) {
      let worstForPlayer = Number.POSITIVE_INFINITY;
      for (const emIdx of eMoves.length > 0 ? eMoves : [-1]) {
        const nextState = simulateTurn(state, pa.action, emIdx);
        const val = searchSwMax(nextState, depth - 1, alpha, Math.min(beta, worstForPlayer));
        if (val < worstForPlayer) {
          worstForPlayer = val;
        }
        if (worstForPlayer <= alpha) {
          prunes++;
          break;
        }
        if (timedOut) {
          break;
        }
      }
      if (worstForPlayer > bestVal) {
        bestVal = worstForPlayer;
      }
      if (bestVal > alpha) {
        alpha = bestVal;
      }
      if (alpha >= beta) {
        prunes++;
        break;
      }
      if (timedOut) {
        break;
      }
    }
    if (!timedOut && tt.size < 3000) {
      const flag: 0 | 1 | 2 = bestVal <= origAlpha ? 2 : bestVal >= beta ? 1 : 0;
      tt.set(key, { depth, value: bestVal, flag });
    }
    return bestVal;
  }

  const candidates: AlphaBetaCandidate[] = [];
  const eMonRoot = baseState.enemyParty[baseState.eActive];
  const anyEligibleCanDamage = eligibleIndices.some(idx =>
    baseState.playerParty[idx].moves.some(
      mv =>
        mv.pp > 0
        && mv.category !== MoveCategory.STATUS
        && mv.power > 0
        && calcDamage(baseState.playerParty[idx], mv, eMonRoot, baseState.weather, baseState.terrain) > 0,
    ),
  );
  for (const slotIdx of eligibleIndices) {
    const swState = cloneState(baseState);
    swState.pActive = slotIdx;
    const swMon = swState.playerParty[slotIdx];
    swMon.turnCount = 1;
    // Apply Intimidate & entry Weather/Terrain on free switch-in!
    const eMon = swState.enemyParty[swState.eActive];
    applyEntryWeatherTerrain(swMon, swState);
    if (
      hasAbility(swMon, "intimidate")
      && eMon.hp > 0
      && !hasAbility(eMon, "clear body")
      && !hasAbility(eMon, "inner focus")
    ) {
      eMon.stages[Stat.ATK] = clampStage(eMon.stages[Stat.ATK] - 1);
    }
    const swCanDamage = swMon.moves.some(
      mv =>
        mv.pp > 0
        && mv.category !== MoveCategory.STATUS
        && mv.power > 0
        && calcDamage(swMon, mv, eMon, swState.weather, swState.terrain) > 0,
    );
    let score = searchSwMax(swState, maxDepth, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY);
    // Never send out a 0-PP / status-only mon (e.g. Calm Mind / Curse only) when a live attacker is available!
    if (anyEligibleCanDamage && !swCanDamage) {
      score -= 4000;
    }
    candidates.push({
      action: ACTION_RANGES.SWITCH_START + slotIdx,
      score,
      label: `Tung ${swMon.name}`,
    });
  }

  candidates.sort((a, b) => b.score - a.score);
  return {
    bestAction: candidates[0].action,
    bestScore: candidates[0].score,
    depthReached: maxDepth,
    nodesSearched,
    prunes,
    candidates,
  };
}

// ============================================================================
// DOUBLE BATTLE (2v2 & WAVE 200 ETERNAMAX 2v1) JOINT ALPHA-BETA SEARCH
// ============================================================================

interface DoubleSimState {
  playerParty: SimMon[];
  enemyParty: SimMon[];
  pSlots: [number, number]; // indices into playerParty (-1 if empty)
  eSlots: [number, number]; // indices into enemyParty (-1 if empty)
  weather: WeatherType;
  terrain: TerrainType;
  trickRoom: boolean;
  turns: number;
  ppSpent: number;
}

interface DoubleSlotAction {
  action: number; // MOVE_T0 (0..3), MOVE_T1 (4..7), or SWITCH_START+slot (8..13)
  label: string;
  hint: number;
}

interface CachedDoublePartnerPlan {
  turnKey: string;
  slot1Action: number;
  slot1Label: string;
  score: number;
  depthReached: number;
  prunes: number;
}

let cachedDoublePartnerPlan: CachedDoublePartnerPlan | null = null;

function cloneDoubleState(s: DoubleSimState): DoubleSimState {
  return {
    playerParty: s.playerParty.map(cloneMon),
    enemyParty: s.enemyParty.map(cloneMon),
    pSlots: [s.pSlots[0], s.pSlots[1]],
    eSlots: [s.eSlots[0], s.eSlots[1]],
    weather: s.weather,
    terrain: s.terrain,
    trickRoom: s.trickRoom,
    turns: s.turns,
    ppSpent: s.ppSpent,
  };
}

function getDoubleSlotActions(
  state: DoubleSimState,
  slotIdx: 0 | 1,
  allowSwitch: boolean,
  maxMoves = 4,
): DoubleSlotAction[] {
  const pIdx = state.pSlots[slotIdx];
  if (pIdx < 0) {
    return [];
  }
  const pMon = state.playerParty[pIdx];
  if (!pMon || pMon.hp <= 0) {
    return [];
  }
  const allyIdx = state.pSlots[slotIdx === 0 ? 1 : 0];
  const ally = allyIdx >= 0 && state.playerParty[allyIdx]?.hp > 0 ? state.playerParty[allyIdx] : null;
  const e0 =
    state.eSlots[0] >= 0 && state.enemyParty[state.eSlots[0]]?.hp > 0 ? state.enemyParty[state.eSlots[0]] : null;
  const e1 =
    state.eSlots[1] >= 0 && state.enemyParty[state.eSlots[1]]?.hp > 0 ? state.enemyParty[state.eSlots[1]] : null;
  const aliveEnemies: Array<{ mon: SimMon; base: number; tag: string }> = [];
  if (e0) {
    aliveEnemies.push({ mon: e0, base: ACTION_RANGES.MOVE_T0_START, tag: e1 ? " → Địch 1" : "" });
  }
  if (e1) {
    aliveEnemies.push({ mon: e1, base: ACTION_RANGES.MOVE_T1_START, tag: " → Địch 2" });
  }
  if (aliveEnemies.length === 0) {
    return [];
  }

  const isMultiBarBoss = aliveEnemies.some(e => e.mon.bossSegments > 1);
  const actions: DoubleSlotAction[] = [];
  let hasPositiveDamage = false;

  for (const mv of pMon.moves) {
    if (!mv.usable || mv.pp <= 0) {
      continue;
    }
    if (pMon.taunted && mv.category === MoveCategory.STATUS) {
      continue;
    }
    if (pMon.encoredMoveIdx >= 0 && mv.index !== pMon.encoredMoveIdx) {
      continue;
    }
    const isAllyAoe = DOUBLE_ALLY_AOE_MOVES.has(mv.lowerName);
    const isEnemyAoe = isAllyAoe || DOUBLE_ENEMY_AOE_MOVES.has(mv.lowerName);

    // For AoE moves, only emit once (targeting first alive enemy) since it hits all enemies anyway
    const targetsForMove = isEnemyAoe ? [aliveEnemies[0]] : aliveEnemies;
    for (const { mon: target, base, tag } of targetsForMove) {
      if (mv.category === MoveCategory.STATUS) {
        if (pMon.taunted) {
          continue;
        }
        if (HEAL_MOVES.has(mv.lowerName)) {
          // Never spam Shore Up / Slack Off / Recover / Wish when a lone Boss is in kill range (<=25% HP)
          // OR when an alive enemy out-damages the +50% heal (>=48% Max HP/turn)!
          const bossInKillRange =
            aliveEnemies.length === 1 && aliveEnemies[0].mon.hp / aliveEnemies[0].mon.maxHp <= 0.25;
          let maxEnemyDmgRatio = 0;
          for (const { mon: em } of aliveEnemies) {
            for (const emv of em.moves) {
              if (emv.pp > 0 && emv.power > 0) {
                const d = calcDamage(em, emv, pMon, state.weather, state.terrain, false, false, false, true);
                maxEnemyDmgRatio = Math.max(maxEnemyDmgRatio, d / Math.max(1, pMon.maxHp));
              }
            }
          }
          if (!bossInKillRange && pMon.hp / pMon.maxHp < 0.55 && maxEnemyDmgRatio < 0.48) {
            actions.push({ action: base + mv.index, label: `${mv.name}${tag}`, hint: 22 });
          }
          continue;
        }
        if (mv.lowerName === "pain split" && target.bossSegments > 1 && target.hp > pMon.hp * 1.35) {
          actions.push({
            action: base + mv.index,
            label: `${mv.name}${tag} [Boss Chunk]`,
            hint: 120,
          });
          continue;
        }
        if (mv.lowerName === "leech seed" && !target.seeded && !target.types.includes(PokemonType.GRASS)) {
          actions.push({
            action: base + mv.index,
            label: `${mv.name}${tag}`,
            hint: target.bossSegments > 1 ? 160 : 40,
          });
          continue;
        }
        if (
          (mv.lowerName === "will-o-wisp"
            || mv.lowerName === "spore"
            || mv.lowerName === "sleep powder"
            || mv.lowerName === "dark void")
          && target.status === StatusEffect.NONE
        ) {
          actions.push({
            action: base + mv.index,
            label: `${mv.name}${tag}`,
            hint: target.bossSegments > 1 ? 110 : 50,
          });
          continue;
        }
        const isPhysSetup = PHYSICAL_SETUP_MOVES.has(mv.lowerName);
        const isSpecSetup = SPECIAL_SETUP_MOVES.has(mv.lowerName);
        if (PROTECT_MOVES.has(mv.lowerName) && !pMon.protectedLastTurn) {
          actions.push({
            action: base + mv.index,
            label: `${mv.name}${tag} [Block]`,
            hint: isMultiBarBoss ? 70 : 45,
          });
          continue;
        }
        if (mv.lowerName === "powder") {
          const enemyHasFire = target.moves.some(em => em.pp > 0 && em.type === PokemonType.FIRE);
          if (enemyHasFire) {
            actions.push({
              action: base + mv.index,
              label: `${mv.name}${tag} [Anti-Fire]`,
              hint: target.bossSegments > 1 ? 145 : 65,
            });
          }
          continue;
        }
        if (mv.lowerName === "perish song" && isMultiBarBoss) {
          continue; // Perish Song has failOnBossCondition in PokéRogue (src/data/moves/move.ts:10032)
        }
        if (isPhysSetup || isSpecSetup || mv.lowerName === "shell smash") {
          // Never Choice-lock a Gorilla Tactics user into a Setup move!
          if (hasAbility(pMon, "gorilla tactics")) {
            continue;
          }
          // Never setup when a lone Boss is already in kill range (<=25% HP) so we don't let Eternamax Recover!
          if (aliveEnemies.length === 1 && aliveEnemies[0].mon.hp / aliveEnemies[0].mon.maxHp <= 0.25) {
            continue;
          }
          // Never suicide-setup if an alive faster enemy can OHKO us before we even move!
          const mySpd = effStat(pMon, Stat.SPD, false, state.weather);
          const ohkoByFasterEnemy = aliveEnemies.some(({ mon: em }) => {
            const eSpd = effStat(em, Stat.SPD, false, state.weather);
            if (state.trickRoom ? eSpd >= mySpd : eSpd <= mySpd) {
              return false;
            }
            return em.moves.some(
              emv =>
                emv.pp > 0
                && emv.category !== MoveCategory.STATUS
                && calcDamage(em, emv, pMon, state.weather, state.terrain, false, false, false, true) >= pMon.hp,
            );
          });
          if (ohkoByFasterEnemy) {
            continue;
          }
          const hasPhysPp = pMon.moves.some(
            m =>
              m.usable
              && m.pp > 0
              && m.category === MoveCategory.PHYSICAL
              && m.power > 0
              && m.lowerName !== "foul play"
              && m.lowerName !== "body press"
              && (!DOUBLE_ALLY_AOE_MOVES.has(m.lowerName)
                || !ally
                || calcDamage(pMon, m, ally, state.weather, state.terrain, false) * 0.75 < ally.hp * 0.25),
          );
          const hasSpecPp = pMon.moves.some(
            m => m.usable && m.pp > 0 && m.category === MoveCategory.SPECIAL && m.power > 0,
          );
          if ((!hasPhysPp && !hasSpecPp) || pMon.hp / pMon.maxHp < 0.55) {
            continue;
          }
          if (
            isPhysSetup
            && (!hasPhysPp || pMon.stats[Stat.SPATK] > pMon.stats[Stat.ATK] * 1.2 || pMon.stages[Stat.ATK] >= 2)
          ) {
            continue;
          }
          if (
            isSpecSetup
            && (!hasSpecPp || pMon.stats[Stat.ATK] > pMon.stats[Stat.SPATK] * 1.2 || pMon.stages[Stat.SPATK] >= 2)
          ) {
            continue;
          }
          actions.push({ action: base + mv.index, label: `${mv.name}${tag}`, hint: 18 });
        }
        continue;
      }

      if (
        (mv.lowerName === "dream eater" && target.status !== StatusEffect.SLEEP)
        || (DOUBLE_OHKO_MOVES.has(mv.lowerName) && target.bossSegments > 1)
        || SELF_KO_MOVES.has(mv.lowerName)
      ) {
        continue;
      }

      const effAcc = getEffectiveAccuracy(pMon, mv, target, state.weather);
      const spreadMult = isEnemyAoe && aliveEnemies.length > 1 ? 0.75 : 1.0;
      const dmg = calcDamage(pMon, mv, target, state.weather, state.terrain, true) * spreadMult;
      if (dmg <= 0 && !isEnemyAoe) {
        continue;
      }
      hasPositiveDamage = true;

      let hint = (dmg / Math.max(1, target.hp)) * 160;
      if (isEnemyAoe && aliveEnemies.length > 1) {
        const other = aliveEnemies[1].mon;
        hint +=
          ((calcDamage(pMon, mv, other, state.weather, state.terrain, true) * 0.75) / Math.max(1, other.hp)) * 120;
      }
      if (isAllyAoe && ally) {
        const allyImmune =
          hasAbility(ally, "telepathy") || (hasAbility(ally, "soundproof") && (mv.flags & MoveFlags.SOUND_BASED) !== 0);
        const allyDmg = allyImmune ? 0 : calcDamage(pMon, mv, ally, state.weather, state.terrain, false) * 0.75;
        hint -= (allyDmg / Math.max(1, ally.hp)) * 190;
      }
      if (RECHARGE_MOVES.has(mv.lowerName) && dmg < target.hp) {
        hint -= 110;
      }
      if (
        (mv.lowerName === "sappy seed" && !target.seeded && !target.types.includes(PokemonType.GRASS))
        || (mv.lowerName === "salt cure" && !target.seeded)
      ) {
        hint += target.bossSegments > 1 ? 150 : 35;
      }
      const accTag = effAcc < 0.999 ? ` ${Math.round(effAcc * 100)}%` : "";
      const pct = Math.min(100, Math.round((dmg / Math.max(1, target.hp)) * 100));
      actions.push({
        action: base + mv.index,
        label: `${mv.name}${tag} [~${pct}%${accTag}]`,
        hint,
      });
    }
  }

  actions.sort((a, b) => b.hint - a.hint);
  const trimmed = actions.slice(0, maxMoves);

  // Allow 1 best switch ONLY if walled / 0-PP (no positive damage) OR in non-Boss 2v2 when matchup is bad.
  // When completely out of damaging moves (!hasPositiveDamage), accept ANY alive bench attacker (even <40% HP)
  // instead of spamming Calm Mind/Curse until death!
  if (allowSwitch && (!hasPositiveDamage || !isMultiBarBoss)) {
    const minBenchHpRatio = hasPositiveDamage ? 0.4 : 0.01;
    let bestSwitch: DoubleSlotAction | null = null;
    for (let i = 0; i < state.playerParty.length; i++) {
      if (i === state.pSlots[0] || i === state.pSlots[1]) {
        continue;
      }
      const bench = state.playerParty[i];
      if (!bench || bench.hp <= 0 || bench.hp / bench.maxHp < minBenchHpRatio) {
        continue;
      }
      let bestBenchDmg = 0;
      for (const mv of bench.moves) {
        if (mv.pp > 0 && mv.category !== MoveCategory.STATUS && mv.power > 0) {
          for (const { mon: e } of aliveEnemies) {
            bestBenchDmg = Math.max(
              bestBenchDmg,
              calcDamage(bench, mv, e, state.weather, state.terrain, true) / Math.max(1, e.hp),
            );
          }
        }
      }
      if (bestBenchDmg <= 0) {
        continue;
      }
      const swHint = bestBenchDmg * 100 - 30;
      if (!bestSwitch || swHint > bestSwitch.hint) {
        bestSwitch = { action: ACTION_RANGES.SWITCH_START + i, label: `Đổi → ${bench.name}`, hint: swHint };
      }
    }
    if (bestSwitch && (!hasPositiveDamage || bestSwitch.hint > (trimmed[0]?.hint ?? -999) + 35)) {
      if (!hasPositiveDamage) {
        // 0 damaging moves left (e.g. only Curse / Recover / Struggle) -> MUST switch to healthy attacker!
        return [bestSwitch];
      }
      trimmed.push(bestSwitch);
    }
  }

  if (trimmed.length === 0) {
    trimmed.push({ action: ACTION_RANGES.MOVE_T0_START, label: "Struggle", hint: -50 });
  }
  return trimmed;
}

function applyDoubleMove(
  attacker: SimMon,
  move: SimMove,
  primaryTarget: SimMon | null,
  allOpponents: SimMon[],
  ally: SimMon | null,
  weather: WeatherType,
  terrain: TerrainType,
  isEnemyAttack = false,
): void {
  if (attacker.hp <= 0 || attacker.status === StatusEffect.SLEEP) {
    return;
  }
  if (move.category === MoveCategory.STATUS) {
    if (primaryTarget && primaryTarget.hp > 0) {
      applyMoveEffect(attacker, move, primaryTarget, weather, terrain, false, false, isEnemyAttack);
    } else if (
      HEAL_MOVES.has(move.lowerName)
      || PHYSICAL_SETUP_MOVES.has(move.lowerName)
      || SPECIAL_SETUP_MOVES.has(move.lowerName)
      || move.lowerName === "shell smash"
    ) {
      applyMoveEffect(attacker, move, attacker, weather, terrain, false, false, isEnemyAttack);
    }
    return;
  }

  const isAllyAoe = DOUBLE_ALLY_AOE_MOVES.has(move.lowerName);
  const isEnemyAoe = isAllyAoe || DOUBLE_ENEMY_AOE_MOVES.has(move.lowerName);

  if (isEnemyAoe) {
    if (hasAbility(attacker, "gorilla tactics") && attacker.encoredMoveIdx < 0) {
      attacker.encoredMoveIdx = move.index;
    }
    const aliveOpps = allOpponents.filter(m => m.hp > 0);
    const totalTargets = aliveOpps.length + (isAllyAoe && ally && ally.hp > 0 ? 1 : 0);
    const spreadMult = totalTargets > 1 ? 0.75 : 1.0;
    if (move.pp > 0) {
      move.pp--;
    }
    for (const opp of aliveOpps) {
      const dmg =
        calcDamage(attacker, move, opp, weather, terrain, !isEnemyAttack, false, false, isEnemyAttack) * spreadMult;
      if (dmg > 0) {
        opp.hp = Math.max(0, opp.hp - dmg);
        if (opp.bossSegments > 1 && opp.hp > 0) {
          const segSize = opp.maxHp / opp.bossSegments;
          opp.bossSegmentIndex = Math.max(0, Math.ceil(opp.hp / segSize) - 1);
        }
        if (opp.hp <= 0 && opp.reviverSeed) {
          opp.reviverSeed = false;
          opp.hp = opp.maxHp * 0.5;
        }
      }
    }
    if (isAllyAoe && ally && ally.hp > 0) {
      const allyImmune =
        hasAbility(ally, "telepathy") || (hasAbility(ally, "soundproof") && (move.flags & MoveFlags.SOUND_BASED) !== 0);
      const allyDmg = allyImmune ? 0 : calcDamage(attacker, move, ally, weather, terrain, false) * spreadMult;
      if (allyDmg > 0) {
        ally.hp = Math.max(0, ally.hp - allyDmg);
        if (ally.hp <= 0 && ally.reviverSeed) {
          ally.reviverSeed = false;
          ally.hp = ally.maxHp * 0.5;
        }
      }
    }
    // Apply self-stat drops for spread moves in Double Battles (Make It Rain, Clanging Scales, etc.)
    if (attacker.hp > 0) {
      const statSign = hasAbility(attacker, "contrary") ? -1 : 1;
      const n = move.lowerName;
      if (n === "make it rain") {
        attacker.stages[Stat.SPATK] = clampStage(attacker.stages[Stat.SPATK] - 1 * statSign);
      } else if (n === "clanging scales") {
        attacker.stages[Stat.DEF] = clampStage(attacker.stages[Stat.DEF] - 1 * statSign);
      } else if (SELF_SPATK_DROP2_MOVES.has(n)) {
        attacker.stages[Stat.SPATK] = clampStage(attacker.stages[Stat.SPATK] - 2 * statSign);
      }
    }
    return;
  }

  const target = primaryTarget && primaryTarget.hp > 0 ? primaryTarget : (allOpponents.find(m => m.hp > 0) ?? null);
  if (target) {
    applyMoveEffect(attacker, move, target, weather, terrain, false, false, isEnemyAttack);
  }
}

function pickBestDoubleAutoReplacement(state: DoubleSimState, isPlayer: boolean): number {
  const party = isPlayer ? state.playerParty : state.enemyParty;
  const activeSlots = isPlayer ? state.pSlots : state.eSlots;
  const oppParty = isPlayer ? state.enemyParty : state.playerParty;
  const oppSlots = isPlayer ? state.eSlots : state.pSlots;
  const opp = oppSlots.map(i => (i >= 0 ? oppParty[i] : null)).find(m => m && m.hp > 0) ?? null;

  let bestIdx = -1;
  let bestScore = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < party.length; i++) {
    if (i === activeSlots[0] || i === activeSlots[1] || party[i].hp <= 0) {
      continue;
    }
    const m = party[i];
    let dmgScore = 0;
    if (opp) {
      for (const mv of m.moves) {
        if (mv.pp > 0 && mv.power > 0) {
          dmgScore = Math.max(
            dmgScore,
            calcDamage(m, mv, opp, state.weather, state.terrain, true) / Math.max(1, opp.hp),
          );
        }
      }
    }
    const score = dmgScore * 100 + (m.hp / m.maxHp) * 30;
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function simulateDoubleTurn(
  state: DoubleSimState,
  pAct0: number,
  pAct1: number,
  eChoice0: { moveIdx: number; targetSlot: 0 | 1 } | null,
  eChoice1: { moveIdx: number; targetSlot: 0 | 1 } | null,
): DoubleSimState {
  const next = cloneDoubleState(state);
  next.turns += 1;

  // 1. Execute player switches first (standard Pokémon turn order)
  const pActs = [pAct0, pAct1];
  for (let s = 0; s < 2; s++) {
    const act = pActs[s];
    if (act >= ACTION_RANGES.SWITCH_START && act < ACTION_RANGES.BALL_T0_START) {
      const targetPartyIdx = act - ACTION_RANGES.SWITCH_START;
      if (
        targetPartyIdx >= 0
        && targetPartyIdx < next.playerParty.length
        && next.playerParty[targetPartyIdx].hp > 0
        && targetPartyIdx !== next.pSlots[0]
        && targetPartyIdx !== next.pSlots[1]
      ) {
        const oldIdx = next.pSlots[s];
        if (oldIdx >= 0) {
          const oldMon = next.playerParty[oldIdx];
          if (hasAbility(oldMon, "regenerator") && oldMon.hp > 0) {
            oldMon.hp = Math.min(oldMon.maxHp, oldMon.hp + oldMon.maxHp * 0.33);
          }
          oldMon.stages = [0, 0, 0, 0, 0, 0];
        }
        next.pSlots[s] = targetPartyIdx;
        const entered = next.playerParty[targetPartyIdx];
        entered.turnCount = 1;
        applyEntryWeatherTerrain(entered, next);
        if (hasAbility(entered, "intimidate")) {
          for (const eSlotIdx of next.eSlots) {
            if (eSlotIdx >= 0) {
              const em = next.enemyParty[eSlotIdx];
              if (em.hp > 0 && !hasAbility(em, "clear body") && !hasAbility(em, "inner focus")) {
                em.stages[Stat.ATK] = clampStage(em.stages[Stat.ATK] - 1);
              }
            }
          }
        }
      }
    }
  }

  // 2. Collect all attacking actions and sort by (priority, effectiveSpeed)
  type TurnActor = {
    isPlayer: boolean;
    slot: 0 | 1;
    move: SimMove;
    targetSlot: 0 | 1;
    prio: number;
    spd: number;
  };
  const queue: TurnActor[] = [];

  const activeFieldMons: Array<SimMon | undefined> = [
    next.pSlots[0] >= 0 ? next.playerParty[next.pSlots[0]] : undefined,
    next.pSlots[1] >= 0 ? next.playerParty[next.pSlots[1]] : undefined,
    next.eSlots[0] >= 0 ? next.enemyParty[next.eSlots[0]] : undefined,
    next.eSlots[1] >= 0 ? next.enemyParty[next.eSlots[1]] : undefined,
  ];
  const turnWeather = getEffectiveWeather(next.weather, ...activeFieldMons);

  for (let s = 0 as 0 | 1; s < 2; s = (s + 1) as 0 | 1) {
    const act = pActs[s];
    const pIdx = next.pSlots[s];
    if (act < 0 || act >= ACTION_RANGES.SWITCH_START || pIdx < 0) {
      continue;
    }
    const mon = next.playerParty[pIdx];
    if (!mon || mon.hp <= 0) {
      continue;
    }
    const isT1 = act >= ACTION_RANGES.MOVE_T1_START;
    const moveIdx = isT1 ? act - ACTION_RANGES.MOVE_T1_START : act - ACTION_RANGES.MOVE_T0_START;
    const mv = mon.moves[moveIdx];
    if (!mv) {
      continue;
    }
    next.ppSpent += mv.maxPp <= 10 ? 1.5 : 1.0;
    queue.push({
      isPlayer: true,
      slot: s,
      move: mv,
      targetSlot: isT1 ? 1 : 0,
      prio: getEffectivePriority(mon, mv),
      spd: effStat(mon, Stat.SPD, false, turnWeather),
    });
  }

  const eChoices = [eChoice0, eChoice1];
  for (let s = 0 as 0 | 1; s < 2; s = (s + 1) as 0 | 1) {
    const ch = eChoices[s];
    const eIdx = next.eSlots[s];
    if (!ch || ch.moveIdx < 0 || eIdx < 0) {
      continue;
    }
    const mon = next.enemyParty[eIdx];
    if (!mon || mon.hp <= 0) {
      continue;
    }
    const mv = mon.moves[ch.moveIdx];
    if (!mv) {
      continue;
    }
    queue.push({
      isPlayer: false,
      slot: s,
      move: mv,
      targetSlot: ch.targetSlot,
      prio: getEffectivePriority(mon, mv),
      spd: effStat(mon, Stat.SPD, false, turnWeather),
    });
  }

  queue.sort((a, b) => (b.prio === a.prio ? (next.trickRoom ? a.spd - b.spd : b.spd - a.spd) : b.prio - a.prio));

  const powderedEnemies = new Set<SimMon>();
  const protectedMons = new Set<SimMon>();
  const flinchedMons = new Set<SimMon>();
  for (const actor of queue) {
    if (actor.isPlayer) {
      const pIdx = next.pSlots[actor.slot];
      if (pIdx < 0) {
        continue;
      }
      const pMon = next.playerParty[pIdx];
      if (!pMon || pMon.hp <= 0 || flinchedMons.has(pMon)) {
        continue;
      }
      const allyIdx = next.pSlots[actor.slot === 0 ? 1 : 0];
      const ally = allyIdx >= 0 ? next.playerParty[allyIdx] : null;
      const eOpps = next.eSlots.map(i => (i >= 0 ? next.enemyParty[i] : null)).filter((m): m is SimMon => Boolean(m));
      const primary = next.eSlots[actor.targetSlot] >= 0 ? next.enemyParty[next.eSlots[actor.targetSlot]] : null;
      if (PROTECT_MOVES.has(actor.move.lowerName) && !pMon.protectedLastTurn) {
        if (actor.move.pp > 0) {
          actor.move.pp--;
        }
        if (actor.move.lowerName === "king's shield" && hasAbility(pMon, "stance change")) {
          pMon.isBladeForme = false;
        }
        pMon.protectedLastTurn = true;
        protectedMons.add(pMon);
        continue;
      }
      pMon.protectedLastTurn = false;
      if (actor.move.lowerName === "powder" && primary && primary.hp > 0) {
        if (actor.move.pp > 0) {
          actor.move.pp--;
        }
        powderedEnemies.add(primary);
        continue;
      }
      const primHpBefore = primary?.hp ?? 0;
      applyDoubleMove(pMon, actor.move, primary, eOpps, ally, next.weather, next.terrain, false);
      if (actor.move.lowerName === "howl" && ally && ally.hp > 0) {
        ally.stages[Stat.ATK] = clampStage(ally.stages[Stat.ATK] + 1);
      }
      applyMoveWeatherTerrain(actor.move, next);
      if (
        actor.move.lowerName === "fake out"
        && pMon.turnCount === 1
        && primary
        && primary.hp < primHpBefore
        && !hasAbility(primary, "inner focus")
        && !hasAbility(primary, "shield dust")
      ) {
        flinchedMons.add(primary);
      }

      // Recharge move penalty if any enemy survives!
      if (RECHARGE_MOVES.has(actor.move.lowerName) && pMon.hp > 0 && next.enemyParty.some(m => m.hp > 0)) {
        pMon.hp = Math.max(0, pMon.hp - pMon.maxHp * 0.55);
      }
    } else {
      const eIdx = next.eSlots[actor.slot];
      if (eIdx < 0) {
        continue;
      }
      const eMon = next.enemyParty[eIdx];
      if (!eMon || eMon.hp <= 0 || flinchedMons.has(eMon)) {
        continue;
      }
      if (powderedEnemies.has(eMon) && actor.move.type === PokemonType.FIRE && turnWeather !== WeatherType.HEAVY_RAIN) {
        if (actor.move.pp > 0) {
          actor.move.pp--;
        }
        if (!hasAbility(eMon, "magic guard")) {
          eMon.hp = Math.max(0, eMon.hp - Math.floor(eMon.maxHp / 4));
          if (eMon.bossSegments > 1 && eMon.hp > 0) {
            const segSize = eMon.maxHp / eMon.bossSegments;
            eMon.bossSegmentIndex = Math.max(0, Math.ceil(eMon.hp / segSize) - 1);
          }
        }
        continue;
      }
      const allyIdx = next.eSlots[actor.slot === 0 ? 1 : 0];
      const ally = allyIdx >= 0 ? next.enemyParty[allyIdx] : null;
      const pOpps = next.pSlots
        .map(i => (i >= 0 ? next.playerParty[i] : null))
        .filter((m): m is SimMon => Boolean(m && !protectedMons.has(m)));
      const rawPrimary = next.pSlots[actor.targetSlot] >= 0 ? next.playerParty[next.pSlots[actor.targetSlot]] : null;
      if (rawPrimary && protectedMons.has(rawPrimary) && !DOUBLE_ENEMY_AOE_MOVES.has(actor.move.lowerName)) {
        if (actor.move.pp > 0) {
          actor.move.pp--;
        }
        continue;
      }
      const primary = rawPrimary && !protectedMons.has(rawPrimary) ? rawPrimary : null;
      applyDoubleMove(eMon, actor.move, primary, pOpps, ally, next.weather, next.terrain, true);
      applyMoveWeatherTerrain(actor.move, next);
    }
  }

  // 3. End-of-turn residuals (Leftovers, Leech Seed, Burn, Toxic)
  for (const s of next.pSlots) {
    if (s >= 0 && next.playerParty[s].hp > 0 && next.playerParty[s].leftoversStacks > 0) {
      const m = next.playerParty[s];
      m.hp = Math.min(m.maxHp, m.hp + (m.maxHp / 16) * m.leftoversStacks);
    }
  }
  for (const s of next.eSlots) {
    if (s >= 0 && next.enemyParty[s].hp > 0) {
      const e = next.enemyParty[s];
      if (e.leftoversStacks > 0) {
        e.hp = Math.min(e.maxHp, e.hp + (e.maxHp / 16) * e.leftoversStacks);
      }
      if (e.seeded) {
        const drain = e.maxHp / 8;
        e.hp = Math.max(0, e.hp - drain);
        const healerIdx = next.pSlots.find(idx => idx >= 0 && next.playerParty[idx].hp > 0);
        if (healerIdx !== undefined) {
          const h = next.playerParty[healerIdx];
          h.hp = Math.min(h.maxHp, h.hp + drain);
        }
      }
      if (e.status === StatusEffect.BURN || e.status === StatusEffect.POISON || e.status === StatusEffect.TOXIC) {
        e.hp = Math.max(0, e.hp - e.maxHp / 12);
      }
    }
  }

  // 4. Auto-replace fainted active mons from bench (with entry Weather/Terrain overwrite!)
  for (let s = 0; s < 2; s++) {
    if (next.pSlots[s] >= 0 && next.playerParty[next.pSlots[s]].hp <= 0) {
      next.pSlots[s] = pickBestDoubleAutoReplacement(next, true);
      if (next.pSlots[s] >= 0) {
        applyEntryWeatherTerrain(next.playerParty[next.pSlots[s]], next);
      }
    }
    if (next.eSlots[s] >= 0 && next.enemyParty[next.eSlots[s]].hp <= 0) {
      next.eSlots[s] = pickBestDoubleAutoReplacement(next, false);
      if (next.eSlots[s] >= 0) {
        applyEntryWeatherTerrain(next.enemyParty[next.eSlots[s]], next);
      }
    }
  }

  return next;
}

function evaluateDoubleState(state: DoubleSimState): number {
  let pHpSum = 0;
  let pAlive = 0;
  for (const m of state.playerParty) {
    if (m.hp > 0) {
      pAlive++;
      pHpSum += m.hp / m.maxHp;
    }
  }
  let eHpSum = 0;
  let eAlive = 0;
  for (const m of state.enemyParty) {
    if (m.hp > 0) {
      eAlive++;
      eHpSum += m.hp / m.maxHp;
    }
  }

  if (eAlive === 0) {
    return 10000 + pHpSum * 450 + pAlive * 240 - state.turns * 40 - state.ppSpent * 5;
  }
  if (pAlive === 0) {
    return -10000 - eHpSum * 300 - eAlive * 300;
  }

  let bossDotBonus = 0;
  let hasMultiBarBoss = false;
  for (const s of state.eSlots) {
    if (s >= 0 && state.enemyParty[s].hp > 0 && state.enemyParty[s].bossSegments > 1) {
      hasMultiBarBoss = true;
      const e = state.enemyParty[s];
      const eRatio = e.hp / e.maxHp;
      // Scale DoT bonus by remaining Boss HP so we NEVER click Will-O-Wisp / Leech Seed at <=22% HP instead of finishing Eternamax!
      const dotScale = Math.min(1, Math.max(0, (eRatio - 0.22) / 0.45));
      bossDotBonus +=
        ((e.seeded ? 420 : 0)
          + (e.status === StatusEffect.BURN ? 200 : 0)
          + (e.status === StatusEffect.SLEEP ? 180 : 0))
        * dotScale;
    }
  }

  // Value offensive setup stages (Nasty Plot / Calm Mind / Swords Dance) in Double Battles, especially vs 250-Def Eternamax!
  // Only count setupBonus if the mon actually has a usable damaging move with PP left, AND taper to 0 when a lone Boss
  // is in kill range (<=25% HP) so we NEVER setup Calm Mind/Nasty Plot and let Eternamax Recover back to 75% HP!
  let setupBonus = 0;
  const finishBossScale = hasMultiBarBoss && eAlive === 1 ? Math.min(1, Math.max(0, (eHpSum - 0.25) / 0.4)) : 1;
  for (const s of state.pSlots) {
    if (s >= 0) {
      const m = state.playerParty[s];
      const hasPhysPp = m.moves.some(
        mv =>
          mv.pp > 0
          && mv.category === MoveCategory.PHYSICAL
          && mv.power > 0
          && mv.lowerName !== "foul play"
          && mv.lowerName !== "body press",
      );
      const hasSpecPp = m.moves.some(mv => mv.pp > 0 && mv.category === MoveCategory.SPECIAL && mv.power > 0);
      if (m.hp > 0 && (hasPhysPp || hasSpecPp) && m.hp / m.maxHp > 0.5) {
        const mult = (hasMultiBarBoss ? 2.4 : 1.4) * finishBossScale;
        setupBonus +=
          ((hasPhysPp ? Math.min(4, Math.max(0, m.stages[Stat.ATK])) * 38 : 0)
            + (hasSpecPp ? Math.min(4, Math.max(0, m.stages[Stat.SPATK])) * 38 : 0)
            + Math.min(2, Math.max(0, m.stages[Stat.SPD])) * 24)
          * mult;
      }
    }
  }

  return (
    pHpSum * 420
    + pAlive * 260
    - eHpSum * 620
    - eAlive * 540
    + setupBonus
    + bossDotBonus
    - state.turns * 40
    - state.ppSpent * 4
    - (state.pSlots.some(s => s >= 0 && state.playerParty[s]?.perishTurns === 1) ? 450 : 0)
  );
}

function getDoubleEnemyResponses(
  state: DoubleSimState,
): [{ moveIdx: number; targetSlot: 0 | 1 } | null, { moveIdx: number; targetSlot: 0 | 1 } | null][] {
  const pickTopForEnemy = (eSlot: 0 | 1, maxK: number): Array<{ moveIdx: number; targetSlot: 0 | 1 }> => {
    const eIdx = state.eSlots[eSlot];
    if (eIdx < 0 || state.enemyParty[eIdx].hp <= 0) {
      return [];
    }
    const eMon = state.enemyParty[eIdx];
    const opts: Array<{ moveIdx: number; targetSlot: 0 | 1; score: number }> = [];
    for (let mi = 0; mi < eMon.moves.length; mi++) {
      const mv = eMon.moves[mi];
      if (mv.pp <= 0) {
        continue;
      }
      if (HEAL_MOVES.has(mv.lowerName) && eMon.hp / eMon.maxHp < 0.55) {
        opts.push({ moveIdx: mi, targetSlot: 0, score: 110 });
        continue;
      }
      if (mv.power <= 0) {
        continue;
      }
      for (const ts of [0, 1] as const) {
        const pIdx = state.pSlots[ts];
        if (pIdx < 0 || state.playerParty[pIdx].hp <= 0) {
          continue;
        }
        const pMon = state.playerParty[pIdx];
        const dmg = calcDamage(eMon, mv, pMon, state.weather, state.terrain, false, false, false, true);
        opts.push({ moveIdx: mi, targetSlot: ts, score: dmg / Math.max(1, pMon.hp) });
      }
    }
    opts.sort((a, b) => b.score - a.score);
    return opts.slice(0, maxK).map(o => ({ moveIdx: o.moveIdx, targetSlot: o.targetSlot }));
  };

  const e1Alive = state.eSlots[1] >= 0 && state.enemyParty[state.eSlots[1]].hp > 0;
  // In 2v1 Wave 200 Eternamax, check top 3 Eternamax actions (e.g. Dynamax Cannon on Slot 0, Cross Poison on Slot 1, Recover)
  // In 2v2, check top 2 for E0 × top 1 for E1 to keep branching fast!
  const e0Opts = pickTopForEnemy(0, e1Alive ? 2 : 3);
  const e1Opts = e1Alive ? pickTopForEnemy(1, 1) : [];

  const pairs: [{ moveIdx: number; targetSlot: 0 | 1 } | null, { moveIdx: number; targetSlot: 0 | 1 } | null][] = [];
  if (e0Opts.length === 0 && e1Opts.length === 0) {
    pairs.push([null, null]);
  } else if (e0Opts.length > 0 && e1Opts.length === 0) {
    for (const a of e0Opts) {
      pairs.push([a, null]);
    }
  } else if (e0Opts.length === 0 && e1Opts.length > 0) {
    for (const b of e1Opts) {
      pairs.push([null, b]);
    }
  } else {
    for (const a of e0Opts) {
      for (const b of e1Opts) {
        pairs.push([a, b]);
      }
    }
  }
  return pairs;
}

/**
 * Joint Alpha-Beta Pruning Search for Double Battles (2v2 and Wave 200 2v1 Eternamax Eternatus).
 * Solves Slot 0 + Slot 1 actions simultaneously up to 3 full turns ahead (6 plies),
 * accurately simulating spread moves, ally friendly fire, Boss shields, Boss DoT, and Recharge turns!
 */
export function runDoubleAlphaBetaSearch(
  scene: BattleScene,
  fieldIndex: number,
  maxDepth = 3,
  timeBudgetMs = 25,
  maxNodes = 3500,
  bannedActions?: ReadonlySet<number>,
): AlphaBetaResult | null {
  const battle = scene.currentBattle;
  if (!battle?.double) {
    return null;
  }
  const pField = scene.getPlayerField?.() ?? [];
  const eField = scene.getEnemyField?.() ?? [];
  const pPartyRaw = scene.getPlayerParty?.() ?? [];
  const ePartyRaw = (battle.enemyParty ?? eField).filter(Boolean) as Pokemon[];

  const turnKey = `${battle.waveIndex ?? 0}:${battle.turn ?? 0}`;

  // If Slot 0 already solved the optimal Joint Plan for this exact turn, Slot 1 executes its coordinated partner move!
  if (
    fieldIndex === 1
    && cachedDoublePartnerPlan
    && cachedDoublePartnerPlan.turnKey === turnKey
    && cachedDoublePartnerPlan.slot1Action >= 0
    && !(bannedActions && bannedActions.has(cachedDoublePartnerPlan.slot1Action))
  ) {
    const plan = cachedDoublePartnerPlan;
    cachedDoublePartnerPlan = null;
    return {
      bestAction: plan.slot1Action,
      bestScore: plan.score,
      depthReached: plan.depthReached,
      nodesSearched: 1,
      prunes: plan.prunes,
      candidates: [{ action: plan.slot1Action, score: plan.score, label: plan.slot1Label }],
    };
  }

  const p0 = pField[0];
  const p1 = pField[1];
  const e0 = eField[0];
  const e1 = eField[1];

  const pSlots: [number, number] = [
    p0 && !p0.isFainted() ? Math.max(0, pPartyRaw.indexOf(p0)) : -1,
    p1 && !p1.isFainted() ? pPartyRaw.indexOf(p1) : -1,
  ];
  const eSlots: [number, number] = [
    e0 && !e0.isFainted() ? Math.max(0, ePartyRaw.indexOf(e0)) : -1,
    e1 && !e1.isFainted() ? ePartyRaw.indexOf(e1) : -1,
  ];

  if (pSlots[0] < 0 && pSlots[1] < 0) {
    return null;
  }
  if (eSlots[0] < 0 && eSlots[1] < 0) {
    return null;
  }

  const weather: WeatherType = (scene.arena as any)?.weather?.weatherType ?? WeatherType.NONE;
  const terrain: TerrainType = (scene.arena as any)?.terrain?.terrainType ?? TerrainType.NONE;
  const arenaFlags = readArenaFlags(scene);
  const modsByMon = groupHeldModifiersByPokemonId(scene);

  const rootState: DoubleSimState = {
    playerParty: pPartyRaw
      .slice(0, 6)
      .map((m, idx) => snapshotMon(scene, m, idx, idx === pSlots[0] || idx === pSlots[1], modsByMon)),
    enemyParty: ePartyRaw.slice(0, 6).map((m, idx) => snapshotMon(scene, m, idx, false, modsByMon)),
    pSlots,
    eSlots,
    weather,
    terrain,
    trickRoom: arenaFlags.trickRoom,
    turns: 0,
    ppSpent: 0,
  };

  const p0Acts = pSlots[0] >= 0 ? getDoubleSlotActions(rootState, 0, true, 4) : [{ action: -1, label: "-", hint: 0 }];
  const p1Acts = pSlots[1] >= 0 ? getDoubleSlotActions(rootState, 1, true, 4) : [{ action: -1, label: "-", hint: 0 }];

  const jointPairs: Array<{ a0: DoubleSlotAction; a1: DoubleSlotAction; hint: number }> = [];
  for (const a0 of p0Acts) {
    for (const a1 of p1Acts) {
      // Never let both slots switch to the exact same bench Pokemon
      if (a0.action >= ACTION_RANGES.SWITCH_START && a0.action === a1.action) {
        continue;
      }
      jointPairs.push({ a0, a1, hint: a0.hint + a1.hint });
    }
  }
  if (jointPairs.length === 0) {
    return null;
  }
  jointPairs.sort((x, y) => y.hint - x.hint);
  const topPairs = jointPairs.slice(0, 14);

  const deadline = IS_HEADLESS_NODE ? Number.POSITIVE_INFINITY : Date.now() + timeBudgetMs;
  let nodesSearched = 0;
  let prunes = 0;
  let timedOut = false;
  // Upgrade #5: Transposition Table for Double Battle Joint Alpha-Beta Search!
  const doubleTt = new Map<string, TtEntry>();
  const makeDoubleStateKey = (st: DoubleSimState): string => {
    const pHps = st.playerParty.map(m => Math.round((m.hp / m.maxHp) * 16)).join(",");
    const eHps = st.enemyParty.map(m => Math.round((m.hp / m.maxHp) * 16)).join(",");
    const pTags = st.pSlots
      .map(s => {
        if (s < 0) {
          return "-";
        }
        const m = st.playerParty[s];
        return `${m.stages[1]},${m.stages[3]},${m.stages[5]},${m.status},${m.encoredMoveIdx}`;
      })
      .join(";");
    const eTags = st.eSlots
      .map(s => {
        if (s < 0) {
          return "-";
        }
        const m = st.enemyParty[s];
        return `${m.stages[1]},${m.stages[2]},${m.stages[3]},${m.stages[4]},${m.status},${m.seeded ? 1 : 0},${m.bossSegmentIndex}`;
      })
      .join(";");
    return `${st.pSlots[0]},${st.pSlots[1]}|${st.eSlots[0]},${st.eSlots[1]}|${pHps}|${eHps}|${pTags}|${eTags}|${st.weather},${st.terrain}|${st.turns}`;
  };

  const searchDoubleMax = (state: DoubleSimState, depth: number, alpha: number, beta: number): number => {
    nodesSearched++;
    if (nodesSearched >= maxNodes || (!IS_HEADLESS_NODE && nodesSearched % 64 === 0 && Date.now() >= deadline)) {
      timedOut = true;
      return evaluateDoubleState(state);
    }
    const pAlive = state.playerParty.some(m => m.hp > 0);
    const eAlive = state.enemyParty.some(m => m.hp > 0);
    if (depth <= 0 || !pAlive || !eAlive) {
      return evaluateDoubleState(state);
    }

    const origAlpha = alpha;
    const dKey = makeDoubleStateKey(state);
    const dCached = doubleTt.get(dKey);
    if (dCached && dCached.depth >= depth) {
      if (dCached.flag === 0) {
        prunes++;
        return dCached.value;
      }
      if (dCached.flag === 1 && dCached.value > alpha) {
        alpha = dCached.value;
      } else if (dCached.flag === 2 && dCached.value < beta) {
        beta = dCached.value;
      }
      if (alpha >= beta) {
        prunes++;
        return dCached.value;
      }
    }

    const s0Acts =
      state.pSlots[0] >= 0 ? getDoubleSlotActions(state, 0, false, 3) : [{ action: -1, label: "-", hint: 0 }];
    const s1Acts =
      state.pSlots[1] >= 0 ? getDoubleSlotActions(state, 1, false, 3) : [{ action: -1, label: "-", hint: 0 }];
    const eResps = getDoubleEnemyResponses(state);

    // Double-Battle TT PV-first ordering: try previously-best (a0, a1) pair FIRST to maximize beta-cutoffs!
    const pairs: [DoubleSlotAction, DoubleSlotAction][] = [];
    for (const a0 of s0Acts) {
      for (const a1 of s1Acts) {
        pairs.push([a0, a1]);
      }
    }
    if (dCached && dCached.bestAction !== undefined && pairs.length > 1) {
      const pvA0 = Math.floor(dCached.bestAction / 100) - 1;
      const pvA1 = (dCached.bestAction % 100) - 1;
      const pvIdx = pairs.findIndex(([a0, a1]) => a0.action === pvA0 && a1.action === pvA1);
      if (pvIdx > 0) {
        const [pvPair] = pairs.splice(pvIdx, 1);
        pairs.unshift(pvPair);
      }
    }

    let best = Number.NEGATIVE_INFINITY;
    let bestEncoded = pairs.length > 0 ? (pairs[0][0].action + 1) * 100 + (pairs[0][1].action + 1) : undefined;
    for (const [a0, a1] of pairs) {
      let worst = Number.POSITIVE_INFINITY;
      for (const [e0c, e1c] of eResps) {
        const next = simulateDoubleTurn(state, a0.action, a1.action, e0c, e1c);
        const val = searchDoubleMax(next, depth - 1, alpha, Math.min(beta, worst));
        if (val < worst) {
          worst = val;
        }
        if (worst <= alpha) {
          prunes++;
          break;
        }
        if (timedOut) {
          break;
        }
      }
      if (worst > best) {
        best = worst;
        bestEncoded = (a0.action + 1) * 100 + (a1.action + 1);
      }
      if (best > alpha) {
        alpha = best;
      }
      if (alpha >= beta) {
        prunes++;
        if (!timedOut && doubleTt.size < 4000) {
          doubleTt.set(dKey, { depth, value: best, flag: 1, bestAction: bestEncoded });
        }
        return best;
      }
      if (timedOut) {
        return best;
      }
    }
    if (!timedOut && doubleTt.size < 4000) {
      const flag: 0 | 1 | 2 = best <= origAlpha ? 2 : best >= beta ? 1 : 0;
      doubleTt.set(dKey, { depth, value: best, flag, bestAction: bestEncoded });
    }
    return best;
  };

  const getSlotActionAcc = (slot: 0 | 1, action: number): number => {
    const pIdx = rootState.pSlots[slot];
    if (pIdx < 0 || action < 0 || action >= ACTION_RANGES.SWITCH_START) {
      return 1.0;
    }
    const isT1 = action >= ACTION_RANGES.MOVE_T1_START;
    const mvIdx = isT1 ? action - ACTION_RANGES.MOVE_T1_START : action - ACTION_RANGES.MOVE_T0_START;
    const mv = rootState.playerParty[pIdx]?.moves[mvIdx];
    const eIdx = rootState.eSlots[isT1 ? 1 : 0] >= 0 ? rootState.eSlots[isT1 ? 1 : 0] : rootState.eSlots[0];
    const target = eIdx >= 0 ? rootState.enemyParty[eIdx] : undefined;
    if (!mv || !target) {
      return 1.0;
    }
    return getEffectiveAccuracy(rootState.playerParty[pIdx], mv, target, rootState.weather);
  };

  let bestPairs = topPairs.map(p => ({ ...p, score: p.hint }));
  let bestDepthReached = 1;
  const rootEResps = getDoubleEnemyResponses(rootState);

  for (let depth = 1; depth <= maxDepth; depth++) {
    let alpha = Number.NEGATIVE_INFINITY;
    const iterPairs: Array<{ a0: DoubleSlotAction; a1: DoubleSlotAction; hint: number; score: number }> = [];

    for (const pair of bestPairs) {
      const acc0 = getSlotActionAcc(0, pair.a0.action);
      const acc1 = getSlotActionAcc(1, pair.a1.action);
      const combinedAcc = Math.min(acc0, acc1);

      // Real Simultaneous-Turn law for Powder in Double Battles (e.g. Abomasnow/Magearna baiting Eternamax Flamethrower!):
      // If either slot clicks Powder on an enemy whose #1 highest-scoring move is Fire, evaluate Turn 1 against rootEResps[0]
      // instead of letting minimax "peek" at Powder and swap to Cross Poison!
      const isPowderBaitingFire = (slot: 0 | 1, action: number): boolean => {
        const pIdx = rootState.pSlots[slot];
        if (pIdx < 0 || action < 0 || action >= ACTION_RANGES.SWITCH_START || rootEResps.length === 0) {
          return false;
        }
        const isT1 = action >= ACTION_RANGES.MOVE_T1_START;
        const mvIdx = isT1 ? action - ACTION_RANGES.MOVE_T1_START : action;
        const mv = rootState.playerParty[pIdx]?.moves[mvIdx];
        if (mv?.lowerName !== "powder") {
          return false;
        }
        const eSlot: 0 | 1 = isT1 && rootState.eSlots[1] >= 0 ? 1 : 0;
        const eIdx = rootState.eSlots[eSlot];
        const topChoice = rootEResps[0][eSlot];
        if (eIdx < 0 || !topChoice) {
          return false;
        }
        return rootState.enemyParty[eIdx]?.moves[topChoice.moveIdx]?.type === PokemonType.FIRE;
      };
      const pairEResps =
        isPowderBaitingFire(0, pair.a0.action) || isPowderBaitingFire(1, pair.a1.action) ? [rootEResps[0]] : rootEResps;

      let worstHit = Number.POSITIVE_INFINITY;
      for (const [e0c, e1c] of pairEResps) {
        const next = simulateDoubleTurn(rootState, pair.a0.action, pair.a1.action, e0c, e1c);
        const val = searchDoubleMax(next, depth - 1, combinedAcc < 0.999 ? Number.NEGATIVE_INFINITY : alpha, worstHit);
        if (val < worstHit) {
          worstHit = val;
        }
        if (combinedAcc >= 0.999 && worstHit <= alpha) {
          prunes++;
          break;
        }
        if (timedOut) {
          break;
        }
      }
      if (timedOut) {
        break;
      }

      // Upgrade #5: Expectiminimax Hit/Miss chance node for imperfect-accuracy moves in Double Battle!
      // CRITICAL: MUST search miss at the exact same depth (depth - 1) and clamp worstMiss <= worstHit
      // so imperfect-accuracy resisted moves (Hydro Pump 80%, Thunder 70%) NEVER get a fake horizon bonus over 100%-acc STAB!
      let finalScore = worstHit;
      if (combinedAcc < 0.999) {
        const missAct0 = acc0 < 0.999 ? -1 : pair.a0.action;
        const missAct1 = acc1 < 0.999 ? -1 : pair.a1.action;
        let worstMiss = Number.POSITIVE_INFINITY;
        for (const [e0c, e1c] of rootEResps) {
          const missNext = simulateDoubleTurn(rootState, missAct0, missAct1, e0c, e1c);
          const val = searchDoubleMax(missNext, Math.max(0, depth - 1), Number.NEGATIVE_INFINITY, worstMiss);
          if (val < worstMiss) {
            worstMiss = val;
          }
          if (timedOut) {
            break;
          }
        }
        if (timedOut) {
          break;
        }
        worstMiss = Math.min(worstMiss, worstHit);
        finalScore = combinedAcc * worstHit + (1 - combinedAcc) * worstMiss;
      }

      // Direct root-state friendly-fire risk penalty: prevents minimax from gambling
      // "maybe the enemy kills my ally first, so I can freely Earthquake my own Tinkaton/Dragalge!"
      const calcRootFriendlyFirePenalty = (slot: 0 | 1, action: number): number => {
        const pIdx = rootState.pSlots[slot];
        const allyIdx = rootState.pSlots[slot === 0 ? 1 : 0];
        if (pIdx < 0 || allyIdx < 0 || action < 0 || action >= ACTION_RANGES.SWITCH_START) {
          return 0;
        }
        const attacker = rootState.playerParty[pIdx];
        const ally = rootState.playerParty[allyIdx];
        if (!attacker || !ally || attacker.hp <= 0 || ally.hp <= 0) {
          return 0;
        }
        const mvIdx = action >= ACTION_RANGES.MOVE_T1_START ? action - ACTION_RANGES.MOVE_T1_START : action;
        const mv = attacker.moves[mvIdx];
        if (!mv || !DOUBLE_ALLY_AOE_MOVES.has(mv.lowerName)) {
          return 0;
        }
        const allyImmune =
          hasAbility(ally, "telepathy") || (hasAbility(ally, "soundproof") && (mv.flags & MoveFlags.SOUND_BASED) !== 0);
        const allyDmg = allyImmune
          ? 0
          : calcDamage(attacker, mv, ally, rootState.weather, rootState.terrain, false) * 0.75;
        const ratio = allyDmg / Math.max(1, ally.hp);
        if (ratio < 0.2) {
          return 0;
        }
        return ratio * 220 + (ratio >= 0.85 ? 360 : 0);
      };
      finalScore -= calcRootFriendlyFirePenalty(0, pair.a0.action) + calcRootFriendlyFirePenalty(1, pair.a1.action);

      iterPairs.push({ ...pair, score: finalScore });
      if (finalScore > alpha) {
        alpha = finalScore;
      }
    }

    if (!timedOut && iterPairs.length === bestPairs.length) {
      iterPairs.sort((a, b) => (Math.abs(b.score - a.score) < 1e-6 ? b.hint - a.hint : b.score - a.score));
      bestPairs = iterPairs;
      bestDepthReached = depth;
    } else {
      break;
    }
  }

  const winningPair = bestPairs[0];
  if (fieldIndex === 0 && winningPair.a1.action >= 0) {
    cachedDoublePartnerPlan = {
      turnKey,
      slot1Action: winningPair.a1.action,
      slot1Label: winningPair.a1.label,
      score: winningPair.score,
      depthReached: bestDepthReached,
      prunes,
    };
  }

  // Deduplicate top candidates for the requested fieldIndex
  const seen = new Set<number>();
  const slotCandidates: AlphaBetaCandidate[] = [];
  for (const p of bestPairs) {
    const actObj = fieldIndex === 1 ? p.a1 : p.a0;
    if (actObj.action < 0 || seen.has(actObj.action)) {
      continue;
    }
    seen.add(actObj.action);
    slotCandidates.push({ action: actObj.action, score: p.score, label: actObj.label });
  }
  if (slotCandidates.length === 0) {
    return null;
  }

  return {
    bestAction: slotCandidates[0].action,
    bestScore: slotCandidates[0].score,
    depthReached: bestDepthReached,
    nodesSearched,
    prunes,
    candidates: slotCandidates,
  };
}
