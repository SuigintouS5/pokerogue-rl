import type { BattleScene } from "#app/battle-scene";
import { allMoves } from "#data/data-lists";
import { BattlerIndex } from "#enums/battler-index";
import { Command } from "#enums/command";
import { MoveUseMode } from "#enums/move-use-mode";
import { SwitchType } from "#enums/switch-type";
import { UiMode } from "#enums/ui-mode";
import { getMoveTargets } from "#moves/move-utils";
import type { CommandPhase } from "#phases/command-phase";
import type { LearnMovePhase } from "#phases/learn-move-phase";
import type { SelectModifierPhase } from "#phases/select-modifier-phase";
import type { SwitchPhase } from "#phases/switch-phase";
import { SHOP_OPTIONS_ROW_LIMIT } from "#ui/modifier-select-ui-handler";
import { ACTION_RANGES } from "./protocol";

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

      if (pm) {
        const moveTargets = getMoveTargets(mon, pm.moveId);
        const field = scene.getField?.() ?? [];
        const liveTargets = moveTargets.targets.filter(t => Boolean(field[t] && !field[t].isFainted?.()));
        // If single-target move in a double battle, pass explicit LIVE target directly
        if (!moveTargets.multiple && liveTargets.includes(preferredTarget)) {
          const ok = cmdPhase.handleCommand(Command.FIGHT, moveIdx, MoveUseMode.NORMAL, {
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
          const ok = cmdPhase.handleCommand(Command.FIGHT, moveIdx, MoveUseMode.NORMAL, {
            move: pm.moveId,
            targets: liveTargets,
            useMode: MoveUseMode.NORMAL,
          });
          if (ok) {
            return { executed: true, preferredTarget };
          }
        }
      }

      const ok = cmdPhase.handleCommand(Command.FIGHT, moveIdx);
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

    // Skip learning move cleanly and synchronously (also remove SelectModifierPhase if triggered by TM/Memory)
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
