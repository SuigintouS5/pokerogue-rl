import type { BattleScene } from "#app/battle-scene";
import { TerrainType } from "#data/terrain";
import { getTypeDamageMultiplier } from "#data/type";
import { BattlerTagType } from "#enums/battler-tag-type";
import { MoveCategory } from "#enums/move-category";
import { PokemonType } from "#enums/pokemon-type";
import { Stat } from "#enums/stat";
import { StatusEffect } from "#enums/status-effect";
import { WeatherType } from "#enums/weather-type";
import type { Pokemon } from "#field/pokemon";
import {
  AttackTypeBoosterModifier,
  HitHealModifier,
  PokemonHeldItemModifier,
  TurnHealModifier,
} from "#modifiers/modifier";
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
}

interface SimMon {
  partyIndex: number;
  name: string;
  level: number;
  hp: number;
  maxHp: number;
  types: PokemonType[];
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
  seeded: boolean;
  leftoversStacks: number;
  shellBellStacks: number;
  multiLensStacks: number;
  wideLensStacks: number;
  reviverSeed: boolean;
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
  "sappy seed",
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

function effStat(mon: SimMon, stat: Stat, ignoreStages = false): number {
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
  if (stat === Stat.SPD && mon.status === StatusEffect.PARALYSIS) {
    v *= 0.5;
  }
  if (stat === Stat.ATK && mon.status === StatusEffect.BURN && !hasAbility(mon, "guts")) {
    v *= 0.5;
  }
  if (stat === Stat.ATK && mon.status !== StatusEffect.NONE && hasAbility(mon, "guts")) {
    v *= 1.5;
  }
  return Math.max(1, v);
}

function typeEff(atkType: PokemonType, defTypes: PokemonType[]): number {
  if (atkType < 0 || atkType >= NUM_REGULAR_TYPES) {
    return 1;
  }
  let mult = 1;
  for (const t of defTypes) {
    if (t >= 0 && t < NUM_REGULAR_TYPES) {
      mult *= getTypeDamageMultiplier(atkType, t);
    }
  }
  return mult;
}

function getEffectiveAccuracy(attacker: SimMon, move: SimMove, defender: SimMon, weather: WeatherType): number {
  if (move.accuracy >= 1.0) {
    return 1.0;
  }
  if (attacker.ability === "no guard" || defender.ability === "no guard") {
    return 1.0;
  }
  if (weather === WeatherType.RAIN && (move.lowerName === "thunder" || move.lowerName === "hurricane")) {
    return 1.0;
  }
  if (weather === WeatherType.SNOW && move.lowerName === "blizzard") {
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
): number {
  if (move.category === MoveCategory.STATUS || move.power <= 0) {
    return 0;
  }
  const rawEff = typeEff(move.type, defender.types);
  const eff = abilityTypeMultiplier(move.type, defender, rawEff);
  if (eff <= 0) {
    return 0;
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

  const ignoreDefStages = hasAbility(attacker, "unaware");
  const ignoreAtkStages = hasAbility(defender, "unaware");

  const isPhys = move.category === MoveCategory.PHYSICAL;
  let atk: number;
  if (move.lowerName === "body press") {
    atk = effStat(attacker, Stat.DEF, ignoreAtkStages);
  } else if (move.lowerName === "foul play") {
    atk = effStat(defender, Stat.ATK, ignoreDefStages);
  } else {
    atk = effStat(attacker, isPhys ? Stat.ATK : Stat.SPATK, ignoreAtkStages);
    if (isPhys && (hasAbility(attacker, "huge power") || hasAbility(attacker, "pure power"))) {
      atk *= 2.0;
    }
  }
  const def = PSYSHOCK_MOVES.has(move.lowerName)
    ? effStat(defender, Stat.DEF, ignoreDefStages)
    : effStat(defender, isPhys ? Stat.DEF : Stat.SPDEF, ignoreDefStages);

  let power = move.power;
  if (hasAbility(attacker, "technician") && power <= 60) {
    power *= 1.5;
  }
  if (hasAbility(attacker, "water bubble") && move.type === PokemonType.WATER) {
    power *= 2.0;
  }
  // 2-turn charge moves give the opponent a free turn before firing (unless Sun for Solar Beam/Blade or Rain for Electro Shot)
  const isTwoTurn =
    TWO_TURN_CHARGE_MOVES.has(move.lowerName)
    && !(weather === WeatherType.SUNNY && (move.lowerName === "solar beam" || move.lowerName === "solar blade"))
    && !(weather === WeatherType.RAIN && move.lowerName === "electro shot");
  if (isTwoTurn) {
    power *= 0.45;
  }
  if (DOUBLE_HIT_MOVES.has(move.lowerName)) {
    power *= 2;
  } else if (MULTI_HIT_MOVES.has(move.lowerName)) {
    power *= move.lowerName === "population bomb" ? 6 : 3;
  }

  const hasStab = attacker.types.includes(move.type);
  const stab = hasStab ? (hasAbility(attacker, "adaptability") ? 2.0 : 1.5) : 1.0;
  const wtMult = weatherTerrainMultiplier(move.type, weather, terrain, isGrounded(attacker), isGrounded(defender));
  if (wtMult <= 0) {
    return 0;
  }

  let specialMult = 1.0;
  // Tinted Lens doubles resisted moves
  if (hasAbility(attacker, "tinted lens") && eff < 1.0) {
    specialMult *= 2.0;
  }
  // Defensive damage-halving abilities (Multiscale, Shadow Shield, Fur Coat, Ice Scales, Fluffy, Filter, Water Bubble)
  const ignoreDefAb =
    hasAbility(attacker, "mold breaker") || hasAbility(attacker, "teravolt") || hasAbility(attacker, "turboblaze");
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

  const base = (((2 * attacker.level) / 5 + 2) * power * (atk / def)) / 50 + 2;
  const typeBoostStacks = attacker.typeBoosts[move.type] ?? 0;
  const itemMult = typeBoostStacks > 0 ? 1 + 0.2 * typeBoostStacks : 1.0;
  const accMult = includeAccuracy ? getEffectiveAccuracy(attacker, move, defender, weather) : 1.0;
  let dmg = base * stab * eff * wtMult * itemMult * specialMult * 0.92 * accMult;

  // Boss HP Shield Bar capping (Wave 10, 195, 200 Eternatus); Multi Lens breaks through extra bars!
  if (defender.bossSegments > 1 && defender.bossSegmentIndex >= 1 && attacker.multiLensStacks === 0) {
    const segmentSize = defender.maxHp / defender.bossSegments;
    const shieldFloor = segmentSize * defender.bossSegmentIndex;
    const maxAllowedThroughBar = Math.max(segmentSize * 0.25, defender.hp - shieldFloor + segmentSize * 0.15);
    dmg = Math.min(dmg, maxAllowedThroughBar);
  }

  // Sturdy prevents OHKO from full HP (unless multi-hit or Multi Lens)
  if (
    defender.ability === "sturdy"
    && defender.hp >= defender.maxHp
    && attacker.multiLensStacks === 0
    && !DOUBLE_HIT_MOVES.has(move.lowerName)
    && !MULTI_HIT_MOVES.has(move.lowerName)
  ) {
    dmg = Math.min(dmg, Math.max(0, defender.hp - 1));
  }

  return dmg;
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
    turns: s.turns,
    ppSpent: s.ppSpent,
  };
}

function snapshotMon(scene: BattleScene, mon: Pokemon, partyIndex: number, checkUsable: boolean): SimMon {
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
  let hasAirBalloon = false;
  const typeBoosts: Record<number, number> = {};

  const monId = (mon as any).id;
  if (monId !== undefined && Array.isArray(scene.modifiers)) {
    for (const mod of scene.modifiers) {
      if (!(mod instanceof PokemonHeldItemModifier) || mod.pokemonId !== monId) {
        continue;
      }
      const stacks = Math.max(1, mod.getStackCount?.() ?? (mod as any).stackCount ?? 1);
      const idLower = String((mod.type as any)?.id ?? "").toLowerCase();
      if (mod instanceof TurnHealModifier || idLower.includes("leftovers")) {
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
      }
    }
  }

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
      mon.stats?.[Stat.ATK] ?? 10,
      mon.stats?.[Stat.DEF] ?? 10,
      mon.stats?.[Stat.SPATK] ?? 10,
      mon.stats?.[Stat.SPDEF] ?? 10,
      mon.stats?.[Stat.SPD] ?? 10,
    ],
    stages: [
      0,
      stagesRaw?.[Stat.ATK] ?? 0,
      stagesRaw?.[Stat.DEF] ?? 0,
      stagesRaw?.[Stat.SPATK] ?? 0,
      stagesRaw?.[Stat.SPDEF] ?? 0,
      stagesRaw?.[Stat.SPD] ?? 0,
    ],
    status: mon.status?.effect ?? StatusEffect.NONE,
    seeded: false,
    leftoversStacks,
    shellBellStacks,
    multiLensStacks,
    wideLensStacks,
    reviverSeed,
    typeBoosts,
    moves,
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

  const playerParty = playerPartyRaw.slice(0, 6).map((m, idx) => snapshotMon(scene, m, idx, m === pField0));
  const enemyParty = enemyPartyRaw.slice(0, 6).map((m, idx) => snapshotMon(scene, m, idx, false));

  const pActive = Math.max(0, playerPartyRaw.indexOf(pField0));
  const eActive = Math.max(0, enemyPartyRaw.indexOf(eField0));

  const weather: WeatherType = (scene.arena?.weather?.weatherType as WeatherType | undefined) ?? WeatherType.NONE;
  const terrain: TerrainType = (scene.arena?.terrain?.terrainType as TerrainType | undefined) ?? TerrainType.NONE;

  return {
    playerParty,
    enemyParty,
    pActive,
    eActive,
    weather,
    terrain,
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
): void {
  if (move.pp > 0) {
    move.pp--;
  }

  if (move.category !== MoveCategory.STATUS && move.power > 0) {
    if (hasAbility(attacker, "stance change")) {
      attacker.isBladeForme = true;
    }
    const hadDisguise = defender.disguiseIntact;
    const dmg = calcDamage(attacker, move, defender, weather, terrain);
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
      if (n === "torch song") {
        attacker.stages[Stat.SPATK] = clampStage(attacker.stages[Stat.SPATK] + 1 * statSign);
      } else if (n === "power-up punch") {
        attacker.stages[Stat.ATK] = clampStage(attacker.stages[Stat.ATK] + 1 * statSign);
      } else if (n === "flame charge" || n === "trailblaze" || n === "aqua step" || n === "rapid spin") {
        attacker.stages[Stat.SPD] = clampStage(attacker.stages[Stat.SPD] + 1 * statSign);
      } else if (SELF_SPATK_DROP2_MOVES.has(n)) {
        attacker.stages[Stat.SPATK] = clampStage(attacker.stages[Stat.SPATK] - 2 * statSign);
      } else if (SELF_DEF_DROP_MOVES.has(n)) {
        attacker.stages[Stat.DEF] = clampStage(attacker.stages[Stat.DEF] - 1 * statSign);
        attacker.stages[Stat.SPDEF] = clampStage(attacker.stages[Stat.SPDEF] - 1 * statSign);
        if (n === "superpower") {
          attacker.stages[Stat.ATK] = clampStage(attacker.stages[Stat.ATK] - 1 * statSign);
        }
      }
    }
    if (defender.hp <= 0 && defender.reviverSeed) {
      defender.reviverSeed = false;
      defender.hp = defender.maxHp * 0.5;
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
        const bestStat = attacker.stats[Stat.SPATK] > attacker.stats[Stat.ATK] ? Stat.SPATK : Stat.ATK;
        attacker.stages[bestStat] = clampStage(attacker.stages[bestStat] + 1 * statSign);
      }
    }
    return;
  }

  const n = move.lowerName;
  if (n === "king's shield" && hasAbility(attacker, "stance change")) {
    attacker.isBladeForme = false;
  } else if (HEAL_MOVES.has(n)) {
    attacker.hp = Math.min(attacker.maxHp, attacker.hp + attacker.maxHp * 0.5);
  } else if (n === "swords dance") {
    attacker.stages[Stat.ATK] = clampStage(attacker.stages[Stat.ATK] + 2);
  } else if (n === "dragon dance" || n === "victory dance") {
    attacker.stages[Stat.ATK] = clampStage(attacker.stages[Stat.ATK] + 1);
    attacker.stages[Stat.SPD] = clampStage(attacker.stages[Stat.SPD] + 1);
  } else if (n === "quiver dance") {
    attacker.stages[Stat.SPATK] = clampStage(attacker.stages[Stat.SPATK] + 1);
    attacker.stages[Stat.SPDEF] = clampStage(attacker.stages[Stat.SPDEF] + 1);
    attacker.stages[Stat.SPD] = clampStage(attacker.stages[Stat.SPD] + 1);
  } else if (n === "nasty plot") {
    attacker.stages[Stat.SPATK] = clampStage(attacker.stages[Stat.SPATK] + 2);
  } else if (n === "calm mind") {
    attacker.stages[Stat.SPATK] = clampStage(attacker.stages[Stat.SPATK] + 1);
    attacker.stages[Stat.SPDEF] = clampStage(attacker.stages[Stat.SPDEF] + 1);
  } else if (n === "bulk up" || n === "coil") {
    attacker.stages[Stat.ATK] = clampStage(attacker.stages[Stat.ATK] + 1);
    attacker.stages[Stat.DEF] = clampStage(attacker.stages[Stat.DEF] + 1);
  } else if (n === "shell smash") {
    attacker.stages[Stat.ATK] = clampStage(attacker.stages[Stat.ATK] + 2);
    attacker.stages[Stat.SPATK] = clampStage(attacker.stages[Stat.SPATK] + 2);
    attacker.stages[Stat.SPD] = clampStage(attacker.stages[Stat.SPD] + 2);
    attacker.stages[Stat.DEF] = clampStage(attacker.stages[Stat.DEF] - 1);
    attacker.stages[Stat.SPDEF] = clampStage(attacker.stages[Stat.SPDEF] - 1);
  } else if (n === "growl") {
    defender.stages[Stat.ATK] = clampStage(defender.stages[Stat.ATK] - 1);
  } else if (n === "tail whip" || n === "leer") {
    defender.stages[Stat.DEF] = clampStage(defender.stages[Stat.DEF] - 1);
  } else if (n === "leech seed") {
    defender.seeded = true;
  } else if (n === "will-o-wisp" && defender.status === StatusEffect.NONE) {
    defender.status = StatusEffect.BURN;
  } else if ((n === "thunder wave" || n === "glare") && defender.status === StatusEffect.NONE) {
    defender.status = StatusEffect.PARALYSIS;
  } else if ((n === "spore" || n === "sleep powder") && defender.status === StatusEffect.NONE) {
    defender.status = StatusEffect.SLEEP;
  } else if (n === "toxic" && defender.status === StatusEffect.NONE) {
    defender.status = StatusEffect.TOXIC;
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
      pMon.stages = [0, 0, 0, 0, 0, 0];
      next.pActive = newSlot;
      pMon = next.playerParty[next.pActive];
      // Intimidate drops opponent's Atk on switch-in!
      if (
        hasAbility(pMon, "intimidate")
        && eMon.hp > 0
        && !hasAbility(eMon, "clear body")
        && !hasAbility(eMon, "inner focus")
      ) {
        eMon.stages[Stat.ATK] = clampStage(eMon.stages[Stat.ATK] - 1);
      }
    }
    // Enemy gets a free hit on the switched-in Pokemon
    if (eMove && eMon.hp > 0 && pMon.hp > 0 && eMon.status !== StatusEffect.SLEEP) {
      applyMoveEffect(eMon, eMove, pMon, next.weather, next.terrain);
    }
  } else {
    const pMove = pMon.moves[pAction];
    if (pMove) {
      next.ppSpent += pMove.maxPp <= 10 ? 1.5 : 1.0; // slight preference to conserve low-PP moves
    }
    const pPrio = pMove?.priority ?? 0;
    const ePrio = eMove?.priority ?? 0;
    const pFirst = pPrio === ePrio ? effStat(pMon, Stat.SPD) >= effStat(eMon, Stat.SPD) : pPrio > ePrio;

    const executePlayerMove = () => {
      if (pMove && pMon.hp > 0 && eMon.hp > 0 && pMon.status !== StatusEffect.SLEEP) {
        if (forcePlayerMiss) {
          if (pMove.pp > 0) {
            pMove.pp--;
          }
        } else {
          applyMoveEffect(pMon, pMove, eMon, next.weather, next.terrain);
        }
      }
    };

    if (pFirst) {
      executePlayerMove();
      if (eMove && eMon.hp > 0 && pMon.hp > 0 && eMon.status !== StatusEffect.SLEEP) {
        applyMoveEffect(eMon, eMove, pMon, next.weather, next.terrain);
      }
    } else {
      if (eMove && eMon.hp > 0 && pMon.hp > 0 && eMon.status !== StatusEffect.SLEEP) {
        applyMoveEffect(eMon, eMove, pMon, next.weather, next.terrain);
      }
      executePlayerMove();
    }

    // Recharge moves (Eternabeam, Hyper Beam, Giga Impact...): if the battle is NOT over after the hit,
    // the player loses the entire next turn recharging and eats a FREE enemy attack!
    if (pMove && !forcePlayerMiss && RECHARGE_MOVES.has(pMove.lowerName) && pMon.hp > 0) {
      const enemyStillHasMons = eMon.hp > 0 || next.enemyParty.some((m, idx) => idx !== next.eActive && m.hp > 0);
      if (enemyStillHasMons) {
        next.turns += 1;
        if (eMove && eMon.hp > 0 && eMon.status !== StatusEffect.SLEEP) {
          applyMoveEffect(eMon, eMove, pMon, next.weather, next.terrain);
        } else {
          // Even if eMon fainted, the next trainer mon comes in and gets a free turn on the recharging Carry
          pMon.hp = Math.max(0, pMon.hp - pMon.maxHp * 0.45);
        }
      }
    }
  }

  // Clear 1-turn semi-invulnerable state after enemy attacks
  if (pMon.hp > 0 && eMon.hp > 0) {
    eMon.semiInvulnerable = false;
    pMon.semiInvulnerable = false;
  }

  // End-of-turn residual damage & healing (Leech Seed, Burn, Poison, Leftovers)
  if (pMon.hp > 0 && pMon.leftoversStacks > 0) {
    pMon.hp = Math.min(pMon.maxHp, pMon.hp + (pMon.maxHp / 16) * pMon.leftoversStacks);
  }
  if (eMon.hp > 0 && eMon.leftoversStacks > 0) {
    eMon.hp = Math.min(eMon.maxHp, eMon.hp + (eMon.maxHp / 16) * eMon.leftoversStacks);
  }
  if (pMon.hp > 0 && eMon.hp > 0) {
    if (eMon.seeded) {
      const drain = eMon.maxHp / 8;
      eMon.hp = Math.max(0, eMon.hp - drain);
      pMon.hp = Math.min(pMon.maxHp, pMon.hp + drain);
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
      pMon.hp = Math.max(0, pMon.hp - pMon.maxHp / 8);
    }
  }

  // Free switch-in on faint (captures tactical sacrifice / free switch!)
  if (eMon.hp <= 0) {
    const nextE = next.enemyParty.findIndex(m => m.hp > 0);
    if (nextE >= 0) {
      next.eActive = nextE;
    }
  }
  if (pMon.hp <= 0) {
    const curE = next.enemyParty[next.eActive];
    const nextP = pickBestAutoReplacement(next.playerParty, next.pActive, curE);
    if (nextP >= 0) {
      next.pActive = nextP;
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
]);

const SPECIAL_SETUP_MOVES = new Set(["nasty plot", "calm mind", "quiver dance", "tail glow", "geomancy"]);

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
  "shell smash",
  "bulk up",
  "coil",
  "shift gear",
  "tail glow",
  "victory dance",
  "belly drum",
  "leech seed",
  "salt cure",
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
    eActive && eActive.hp > 0 && eActive.bossSegments > 1
      ? (eActive.seeded ? 360 : 0)
        + (eActive.status === StatusEffect.BURN || eActive.status === StatusEffect.TOXIC ? 220 : 0)
        + (eActive.status === StatusEffect.SLEEP ? 180 : 0)
      : 0;

  // Strongly value killing enemies (-eAlive*520, -eHpSum*520), Boss DoT, and tempo (-turns*40)
  // so Alpha-Beta never stalls with status moves to push Enemy #2 behind the depth-3 horizon!
  return (
    pHpSum * 420
    + pAlive * 240
    - eHpSum * 520
    - eAlive * 520
    + setupBonus
    + bossDotBonus
    - state.turns * 40
    - state.ppSpent * 4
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
      // Never spam Recover/Shore Up/Roost above 65% HP when a damaging move exists (prevents Horizon-Effect heal stalling!)
      if (pMon.hp / pMon.maxHp >= 0.65 && hasDamagingOption) {
        continue;
      }
      hint = pMon.hp / pMon.maxHp < 0.5 ? 90 : -30;
    } else if (USEFUL_STATUS_MOVES.has(mv.lowerName)) {
      const isSetup =
        PHYSICAL_SETUP_MOVES.has(mv.lowerName)
        || SPECIAL_SETUP_MOVES.has(mv.lowerName)
        || mv.lowerName === "shell smash";
      // Never suicide-setup when walled (0 damage to enemy) or at low HP (<45%)!
      if (isSetup && (!hasDamagingOption || pMon.hp / pMon.maxHp < 0.45)) {
        continue;
      }
      // Never use a Physical setup move if we have no usable Physical damaging moves (or vice versa for Special setup!)
      if (PHYSICAL_SETUP_MOVES.has(mv.lowerName)) {
        const hasPhysMove = pMon.moves.some(
          m => m.usable && m.pp > 0 && m.category === MoveCategory.PHYSICAL && m.power > 0,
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
          && (USEFUL_STATUS_MOVES.has(mv.lowerName)
            || (mv.category !== MoveCategory.STATUS
              && mv.power > 0
              && calcDamage(bench, mv, eMon, state.weather, state.terrain) > 0)),
      );
      if (!benchHasUsableMove) {
        continue;
      }
      // Never voluntarily switch into a bench mon that gets OHKO'd on switch-in for 0 damage!
      let worstSwitchInDmg = 0;
      for (const emv of eMon.moves) {
        if (emv.power > 0) {
          const d = calcDamage(eMon, emv, bench, state.weather, state.terrain);
          if (d > worstSwitchInDmg) {
            worstSwitchInDmg = d;
          }
        }
      }
      if (worstSwitchInDmg >= bench.hp * 0.95) {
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
 * Order enemy moves by highest expected damage first (tightens Beta bound immediately!).
 */
function getOrderedEnemyMoves(state: SimState): number[] {
  const pMon = state.playerParty[state.pActive];
  const eMon = state.enemyParty[state.eActive];
  const scored = eMon.moves.map((mv, idx) => ({
    idx,
    dmg: mv.power > 0 ? calcDamage(eMon, mv, pMon, state.weather, state.terrain) : 1,
  }));
  scored.sort((a, b) => b.dmg - a.dmg);
  // Keep top 2–3 most threatening enemy moves to keep branching tight while remaining defensively sound
  return scored.slice(0, 3).map(s => s.idx);
}

interface TtEntry {
  depth: number;
  value: number;
  flag: 0 | 1 | 2; // 0 = EXACT, 1 = LOWERBOUND (alpha), 2 = UPPERBOUND (beta)
}

function makeStateKey(s: SimState): string {
  const p = s.playerParty[s.pActive];
  const e = s.enemyParty[s.eActive];
  const pHps = s.playerParty.map(m => Math.round((m.hp / m.maxHp) * 20)).join(",");
  const eHps = s.enemyParty.map(m => Math.round((m.hp / m.maxHp) * 20)).join(",");
  return `${s.pActive}|${s.eActive}|${pHps}|${eHps}|${p.stages[1]},${p.stages[3]},${p.stages[5]},${p.status}|${e.stages[1]},${e.stages[3]},${e.stages[5]},${e.status},${e.seeded ? 1 : 0}|${s.turns}`;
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
): AlphaBetaResult | null {
  const rootState = buildInitialState(scene);
  if (!rootState) {
    return null;
  }

  const rootActions = getOrderedPlayerActions(rootState, canSwitch);
  if (rootActions.length === 0) {
    return null;
  }

  const startTime = Date.now();
  let nodesSearched = 0;
  let prunes = 0;
  let timedOut = false;
  const tt = new Map<string, TtEntry>();

  function searchMax(state: SimState, depth: number, alpha: number, beta: number): number {
    nodesSearched++;
    if (nodesSearched >= maxNodes || (nodesSearched % 64 === 0 && Date.now() - startTime >= timeBudgetMs)) {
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

    const pActions = getOrderedPlayerActions(state, depth >= 2);
    const eMoves = getOrderedEnemyMoves(state);
    if (pActions.length === 0) {
      return evaluateState(state);
    }

    let bestVal = Number.NEGATIVE_INFINITY;
    for (const pa of pActions) {
      // Min node: enemy picks worst-case counter move against our chosen action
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
      }
      if (bestVal > alpha) {
        alpha = bestVal;
      }
      if (alpha >= beta) {
        prunes++;
        break; // Beta cutoff!
      }
      if (timedOut) {
        break;
      }
    }

    if (!timedOut && tt.size < 6000) {
      const flag: 0 | 1 | 2 = bestVal <= origAlpha ? 2 : bestVal >= beta ? 1 : 0;
      tt.set(key, { depth, value: bestVal, flag });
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
  for (let depth = 1; depth <= maxDepth; depth++) {
    const iterCandidates: AlphaBetaCandidate[] = [];
    let alpha = Number.NEGATIVE_INFINITY;
    const eMoves = getOrderedEnemyMoves(rootState);

    for (const cand of bestCandidates) {
      const isMove = cand.action >= ACTION_RANGES.MOVE_T0_START && cand.action < ACTION_RANGES.SWITCH_START;
      const pMove = isMove ? rootPMon.moves[cand.action] : undefined;
      const effAcc = pMove ? getEffectiveAccuracy(rootPMon, pMove, rootEMon, rootState.weather) : 1.0;

      // Branch 1: HIT (or Switch)
      let worstHit = Number.POSITIVE_INFINITY;
      for (const emIdx of eMoves.length > 0 ? eMoves : [-1]) {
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
      let finalScore = worstHit;
      if (effAcc < 0.999) {
        let worstMiss = Number.POSITIVE_INFINITY;
        for (const emIdx of eMoves.length > 0 ? eMoves : [-1]) {
          const missState = simulateTurn(rootState, cand.action, emIdx, true);
          const val = searchMax(missState, Math.max(0, depth - 2), Number.NEGATIVE_INFINITY, worstMiss);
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
        // Risk-averse expected value: missing a move that causes a wipe heavily penalizes gambling!
        finalScore = effAcc * worstHit + (1 - effAcc) * worstMiss;
      }

      iterCandidates.push({ action: cand.action, score: finalScore, label: cand.label });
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
