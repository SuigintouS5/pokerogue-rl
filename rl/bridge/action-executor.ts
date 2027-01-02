import type { BattleScene } from "#app/battle-scene";
import { MAX_TERAS_PER_ARENA } from "#app/constants";
import { allMoves } from "#data/data-lists";
import { getTypeDamageMultiplier } from "#data/type";
import { BattleType } from "#enums/battle-type";
import { BattlerIndex } from "#enums/battler-index";
import { Command } from "#enums/command";
import { MoveCategory } from "#enums/move-category";
import { MoveUseMode } from "#enums/move-use-mode";
import { PokemonType } from "#enums/pokemon-type";
import { SwitchType } from "#enums/switch-type";
import { UiMode } from "#enums/ui-mode";
import { getMoveTargets } from "#moves/move-utils";
import type { CommandPhase } from "#phases/command-phase";
import type { LearnMovePhase } from "#phases/learn-move-phase";
import type { SelectModifierPhase } from "#phases/select-modifier-phase";
import type { SwitchPhase } from "#phases/switch-phase";
import { SHOP_OPTIONS_ROW_LIMIT } from "#ui/modifier-select-ui-handler";
import { canTerastallize } from "#utils/pokemon-utils";
import { ACTION_RANGES } from "./protocol";

let declinedTmWave = -1;
const declinedTmMoveIds = new Set<number>();
let declinedRememberWave = -1;
let lastPlayerSwitchWave = -1;
let lastPlayerSwitchTurn = -99;

export function wasPlayerSwitchLastTurn(wave: number, turn: number): boolean {
  return lastPlayerSwitchWave === wave && turn - lastPlayerSwitchTurn <= 1 && turn >= lastPlayerSwitchTurn;
}

export function markTmDeclinedThisWave(moveId: number, wave: number): void {
  if (declinedTmWave !== wave) {
    declinedTmMoveIds.clear();
    declinedTmWave = wave;
  }
  if (typeof moveId === "number" && moveId >= 0) {
    declinedTmMoveIds.add(moveId);
  }
}

export function markRememberDeclinedThisWave(wave: number): void {
  declinedRememberWave = wave;
}

export function isTmDeclinedThisWave(moveId: number, wave: number): boolean {
  return declinedTmWave === wave && declinedTmMoveIds.has(moveId);
}

export function isRememberDeclinedThisWave(wave: number): boolean {
  return declinedRememberWave === wave;
}

export function resetDeclinedMoveState(): void {
  declinedTmWave = -1;
  declinedTmMoveIds.clear();
  declinedRememberWave = -1;
  lastPlayerSwitchWave = -1;
  lastPlayerSwitchTurn = -99;
}

/**
 * Decide whether to activate Terastallize (`Command.TERA`) alongside the chosen move in `CommandPhase`:
 * - Checks exact PokéRogue legality (`canTerastallize` + `playerTerasUsed + plannedTera < MAX_TERAS_PER_ARENA`)
 * - Saves limited arena Tera charges for Bosses, Trainers, Rival/Evil/E4/Champion/Eternatus, or low-HP emergencies
 * - Triggers on Stellar Tera (incl. Terapagos 700-BST Stellar Form!), matching offensive STAB (2.0x!), or defensive weakness removal!
 */
function shouldUseTeraCommand(scene: BattleScene, cmdPhase: CommandPhase, mon: any, moveIdx: number): boolean {
  try {
    if (!mon?.isPlayer?.() || !canTerastallize(mon)) {
      return false;
    }
    const fieldIndex = (cmdPhase as any).getFieldIndex?.() ?? 0;
    const currentTeras = scene.arena?.playerTerasUsed ?? 0;
    const plannedTera = +(scene.currentBattle?.preTurnCommands?.[0]?.command === Command.TERA && fieldIndex > 0);
    if (currentTeras + plannedTera >= MAX_TERAS_PER_ARENA) {
      return false;
    }

    const battle = scene.currentBattle;
    const wave = battle?.waveIndex ?? 1;
    const enemies = (scene.getEnemyField?.() ?? []).filter((e: any) => e && !e.isFainted?.());
    const hasBossEnemy = enemies.some((e: any) => Boolean(e.isBoss?.()));
    const isImportantFight =
      battle?.battleType === BattleType.TRAINER
      || hasBossEnemy
      || wave % 10 === 0
      || wave >= 181
      || mon.hp / Math.max(1, mon.getMaxHp?.() ?? 1) < 0.5;
    if (!isImportantFight) {
      return false;
    }

    const teraType = mon.getTeraType?.() as PokemonType | undefined;
    if (teraType === undefined) {
      return false;
    }
    // Stellar Tera (incl. Terapagos Stellar Form 700 BST!) is always worth activating in important fights
    if (teraType === PokemonType.STELLAR) {
      return true;
    }

    const pm = mon.getMoveset?.()?.[moveIdx];
    const mv = pm?.getMove?.();
    if (mv && mv.category !== MoveCategory.STATUS && (mv.power ?? 0) > 0 && mv.type === teraType) {
      return true; // 2.0x Tera STAB or new 1.5x STAB!
    }

    // Defensive Tera: activate if Tera removes a 2x+ weakness to an active enemy's STAB types!
    const curTypes: PokemonType[] = mon.getTypes?.() ?? [];
    for (const e of enemies) {
      for (const eType of e.getTypes?.() ?? []) {
        let curMult = 1;
        for (const pt of curTypes) {
          curMult *= getTypeDamageMultiplier(eType, pt);
        }
        const teraMult = getTypeDamageMultiplier(eType, teraType);
        if (curMult >= 2 && teraMult <= 1) {
          return true;
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}

export interface ActionExecutionResult {
  executed: boolean;
  /** If CommandPhase chose a move targeting a specific enemy in double battle, store preferred target for SelectTargetPhase */
  preferredTarget?: BattlerIndex;
}

/**
 * Execute an RL action ID (0..44) on the currently active decision phase of `BattleScene`.
 * Shared by both the Headless Node.js Worker and the Browser Playback Bridge.
 */
export function executeAction(scene: BattleScene, actionId: number): ActionExecutionResult {
  const phase = scene.phaseManager.getCurrentPhase();
  if (!phase) {
    return { executed: false };
  }

  const phaseName = phase.phaseName;

  if (phaseName === "CommandPhase") {
    const cmdPhase = phase as CommandPhase;
    const mon = cmdPhase.getPokemon();

    // 0..3: move 0..3 targeting enemy 0 (or single/AOE)
    // 4..7: move 0..3 targeting enemy 1 (double battle)
    if (actionId >= ACTION_RANGES.MOVE_T0_START && actionId < ACTION_RANGES.SWITCH_START) {
      const isTarget1 = actionId >= ACTION_RANGES.MOVE_T1_START;
      const moveIdx = isTarget1 ? actionId - ACTION_RANGES.MOVE_T1_START : actionId - ACTION_RANGES.MOVE_T0_START;
      const preferredTarget = isTarget1 ? BattlerIndex.ENEMY_2 : BattlerIndex.ENEMY;
      const pm = mon?.getMoveset?.()?.[moveIdx];
      const fightCmd = shouldUseTeraCommand(scene, cmdPhase, mon, moveIdx) ? Command.TERA : Command.FIGHT;

      if (pm) {
        const moveTargets = getMoveTargets(mon, pm.moveId);
        const field = scene.getField?.() ?? [];
        const liveTargets = moveTargets.targets.filter(t => Boolean(field[t] && !field[t].isFainted?.()));
        // If single-target move in a double battle, pass explicit LIVE target directly
        if (!moveTargets.multiple && liveTargets.includes(preferredTarget)) {
          const ok = cmdPhase.handleCommand(fightCmd, moveIdx, MoveUseMode.NORMAL, {
            move: pm.moveId,
            targets: [preferredTarget],
            useMode: MoveUseMode.NORMAL,
          });
          if (ok) {
            return { executed: true, preferredTarget };
          }
        }
        // If spread/multi-target move in a double battle (e.g. Bulldoze, Earthquake, Astral Barrage),
        // pass ONLY live/non-empty targets so 2v1 Eternamax never passes an undefined ENEMY_2 slot to MovePhase!
        if (moveTargets.multiple && liveTargets.length > 0) {
          const ok = cmdPhase.handleCommand(fightCmd, moveIdx, MoveUseMode.NORMAL, {
            move: pm.moveId,
            targets: liveTargets,
            useMode: MoveUseMode.NORMAL,
          });
          if (ok) {
            return { executed: true, preferredTarget };
          }
        }
      }

      const ok = cmdPhase.handleCommand(fightCmd, moveIdx);
      if (ok) {
        return { executed: true, preferredTarget };
      }
      // Fallback: try any usable move
      for (let i = 0; i < 4; i++) {
        if (cmdPhase.handleCommand(Command.FIGHT, i)) {
          return { executed: true };
        }
      }
      // Struggle fallback
      cmdPhase.handleCommand(Command.FIGHT, 0);
      return { executed: true };
    }

    // 8..13: switch to party slot 0..5
    if (actionId >= ACTION_RANGES.SWITCH_START && actionId < ACTION_RANGES.BALL_T0_START) {
      const slot = actionId - ACTION_RANGES.SWITCH_START;
      const ok = cmdPhase.handleCommand(Command.POKEMON, slot, false);
      if (ok) {
        lastPlayerSwitchWave = scene.currentBattle?.waveIndex ?? -1;
        lastPlayerSwitchTurn = scene.currentBattle?.turn ?? -99;
        return { executed: true };
      }
      // Fallback to first usable move if trapped
      for (let i = 0; i < 4; i++) {
        if (cmdPhase.handleCommand(Command.FIGHT, i)) {
          return { executed: true };
        }
      }
      return { executed: false };
    }

    // 14..23: throw Pokeball (tiers 0..4)
    if (actionId >= ACTION_RANGES.BALL_T0_START && actionId < ACTION_RANGES.RUN) {
      const ballCursor =
        actionId >= ACTION_RANGES.BALL_T1_START
          ? actionId - ACTION_RANGES.BALL_T1_START
          : actionId - ACTION_RANGES.BALL_T0_START;
      const ok = cmdPhase.handleCommand(Command.BALL, ballCursor);
      if (ok) {
        return { executed: true };
      }
      // Fallback to first usable move if ball was rejected
      for (let i = 0; i < 4; i++) {
        if (cmdPhase.handleCommand(Command.FIGHT, i)) {
          return { executed: true };
        }
      }
      return { executed: false };
    }

    // 24: Run
    if (actionId === ACTION_RANGES.RUN) {
      const ok = cmdPhase.handleCommand(Command.RUN, 0);
      if (ok) {
        return { executed: true };
      }
      for (let i = 0; i < 4; i++) {
        if (cmdPhase.handleCommand(Command.FIGHT, i)) {
          return { executed: true };
        }
      }
      return { executed: false };
    }

    // Any invalid action for CommandPhase -> fallback to move 0
    cmdPhase.handleCommand(Command.FIGHT, 0);
    return { executed: true };
  }

  if (phaseName === "SwitchPhase") {
    const switchPhase = phase as SwitchPhase;
    const fieldIndex = (switchPhase as any).fieldIndex ?? 0;
    const switchType = (switchPhase as any).switchType ?? SwitchType.SWITCH;
    const doReturn = (switchPhase as any).doReturn ?? false;
    const isModal = (switchPhase as any).isModal ?? true;
    const party = scene.getPlayerParty();
    const battlerCount = scene.currentBattle?.getBattlerCount?.() ?? 1;

    let slot =
      actionId >= ACTION_RANGES.SWITCH_START && actionId < ACTION_RANGES.BALL_T0_START
        ? actionId - ACTION_RANGES.SWITCH_START
        : -1;

    if (actionId === ACTION_RANGES.NO_SWITCH && !isModal) {
      scene.ui.setMode(UiMode.MESSAGE);
      switchPhase.end();
      return { executed: true };
    }

    // Validate chosen slot; fallback to first alive bench pokemon
    if (
      slot < battlerCount
      || slot >= party.length
      || !party[slot]
      || party[slot].isFainted()
      || party[slot].isOnField?.()
    ) {
      slot = party.findIndex((p, idx) => idx >= battlerCount && p && !p.isFainted() && !p.isOnField?.());
    }

    if (slot >= battlerCount && slot < 6) {
      scene.phaseManager.unshiftNew("SwitchSummonPhase", switchType, fieldIndex, slot, doReturn);
    }
    scene.ui.setMode(UiMode.MESSAGE);
    switchPhase.end();
    return { executed: true };
  }

  if (phaseName === "CheckSwitchPhase") {
    const fieldIndex = (phase as any).fieldIndex ?? 0;
    const party = scene.getPlayerParty();
    const battlerCount = scene.currentBattle?.getBattlerCount?.() ?? 1;

    if (actionId >= ACTION_RANGES.SWITCH_START && actionId < ACTION_RANGES.BALL_T0_START) {
      const slot = actionId - ACTION_RANGES.SWITCH_START;
      if (
        slot >= battlerCount
        && slot < party.length
        && party[slot]
        && !party[slot].isFainted()
        && !party[slot].isOnField?.()
      ) {
        scene.ui.setMode(UiMode.MESSAGE);
        scene.phaseManager.unshiftNew("SwitchSummonPhase", SwitchType.INITIAL_SWITCH, fieldIndex, slot, true);
        phase.end();
        return { executed: true };
      }
    }

    // Decline switch (NO_SWITCH or fallback)
    scene.ui.setMode(UiMode.MESSAGE);
    phase.end();
    return { executed: true };
  }

  if (phaseName === "SelectModifierPhase") {
    const modPhase = phase as SelectModifierPhase;
    const handler = scene.ui.handlers[UiMode.MODIFIER_SELECT] as any;
    const callback: ((rowCursor: number, cursor: number) => boolean) | undefined =
      handler?.onActionInput ?? handler?.modifierSelectCallback;

    if (actionId === ACTION_RANGES.SKIP_SHOP) {
      scene.ui.clearText();
      scene.ui.setMode(UiMode.MESSAGE);
      modPhase.end();
      return { executed: true };
    }

    if (actionId === ACTION_RANGES.REROLL && callback) {
      const ok = callback(0, 0);
      if (ok) {
        return { executed: true };
      }
    }

    if (actionId >= ACTION_RANGES.REWARD_START && actionId < ACTION_RANGES.SHOP_START && callback) {
      const cursor = actionId - ACTION_RANGES.REWARD_START;
      const typeOptions = (modPhase as any).typeOptions as any[] | undefined;
      if (typeOptions && cursor < typeOptions.length) {
        callback(1, cursor);
        return { executed: true };
      }
    }

    if (actionId >= ACTION_RANGES.SHOP_START && actionId < ACTION_RANGES.REROLL && callback) {
      const shopIdx = actionId - ACTION_RANGES.SHOP_START;
      const rowCursor = shopIdx < SHOP_OPTIONS_ROW_LIMIT ? 3 : 2;
      const cursor = shopIdx < SHOP_OPTIONS_ROW_LIMIT ? shopIdx : shopIdx - SHOP_OPTIONS_ROW_LIMIT;
      callback(rowCursor, cursor);
      return { executed: true };
    }

    // Fallback: pick reward 0 or end phase
    const typeOptions = (modPhase as any).typeOptions as any[] | undefined;
    if (callback && typeOptions && typeOptions.length > 0) {
      callback(1, 0);
    } else {
      scene.ui.clearText();
      scene.ui.setMode(UiMode.MESSAGE);
      modPhase.end();
    }
    return { executed: true };
  }

  if (phaseName === "LearnMovePhase") {
    const learnPhase = phase as LearnMovePhase;
    const moveId = (learnPhase as any).moveId as number;
    const pokemon = (learnPhase as any).getPokemon?.();
    const move = allMoves[moveId];
    const learnMoveType = (learnPhase as any).learnMoveType as number | undefined;

    if (actionId >= ACTION_RANGES.LEARN_REPLACE_START && actionId < ACTION_RANGES.LEARN_SKIP && pokemon && move) {
      const replaceIdx = actionId - ACTION_RANGES.LEARN_REPLACE_START;
      if (replaceIdx < pokemon.getMoveset().length) {
        pokemon.setMove(replaceIdx, move.id);
        if (learnMoveType === 1 && Array.isArray(pokemon.usedTMs) && !pokemon.usedTMs.includes(moveId)) {
          pokemon.usedTMs.push(moveId);
        }
        if (learnMoveType === 1 || learnMoveType === 2) {
          scene.phaseManager.tryRemovePhase("SelectModifierPhase");
        }
        scene.ui.clearText();
        scene.ui.setMode(UiMode.MESSAGE);
        learnPhase.end();
        return { executed: true };
      }
    }

    // Skip learning move cleanly and synchronously (record declined TM/Memory Mushroom so Smart Shop never re-picks it in a loop!)
    const wave = scene.currentBattle?.waveIndex ?? 0;
    if (learnMoveType === 2) {
      declinedRememberWave = wave;
    } else if (typeof moveId === "number" && moveId >= 0) {
      if (declinedTmWave !== wave) {
        declinedTmMoveIds.clear();
        declinedTmWave = wave;
      }
      declinedTmMoveIds.add(moveId);
    }
    if (learnMoveType === 1 || learnMoveType === 2) {
      scene.phaseManager.tryRemovePhase("SelectModifierPhase");
    }
    scene.ui.clearText();
    scene.ui.setMode(UiMode.MESSAGE);
    learnPhase.end();
    return { executed: true };
  }

  return { executed: false };
}
