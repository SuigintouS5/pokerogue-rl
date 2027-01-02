import { BattleScene } from "#app/battle-scene";
import { getGameMode } from "#app/game-mode";
import { settings } from "#app/global-settings-manager";
import { BattleStyle } from "#enums/battle-style";
import { Button } from "#enums/buttons";
import { GameModes } from "#enums/game-modes";
import { MysteryEncounterType } from "#enums/mystery-encounter-type";
import { Nature } from "#enums/nature";
import { PartyUiMode } from "#enums/party-ui-mode";
import { SpeciesId } from "#enums/species-id";
import { Stat } from "#enums/stat";
import { StatusEffect } from "#enums/status-effect";
import { UiMode } from "#enums/ui-mode";
import { getPlayerShopModifierTypeOptionsForWave } from "#modifiers/modifier-type";
import { SelectStarterPhase } from "#phases/select-starter-phase";
import { GameManager } from "#test/framework/game-manager";
import { PromptHandler } from "#test/helpers/prompt-handler";
import { PartyOption } from "#ui/party-ui-handler";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import Phaser from "phaser";
import { test, vi } from "vitest";
import { executeAction } from "./action-executor";
import {
  buildStartersFromUnlockedPool,
  countMetaStats,
  type GachaMachineName,
  type MetaProgressionSnapshot,
  mergeMetaProgressionSnapshots,
  restoreMetaProgression,
  runAutoGacha,
  snapshotMetaProgression,
  spendAndHatchAllVouchers,
} from "./auto-gacha";
import { ACTION_COUNT, ACTION_RANGES, type RlRequest, type RlResetRequest, type RlStepResponse } from "./protocol";
import {
  executeSmartShopDecision,
  findBestGtsTrashItem,
  pickBestBiomeOptionIndex,
  pickBestMoveIndexForModifier,
  pickBestMysteryEncounterOptionIndex,
  pickBestPartyTargetForItem,
  pickBestRememberMoveIndex,
  pickSmartShopAction,
  pickWeakestPartySlotToRelease,
  resetSmartShopState,
} from "./smart-shop";
import { type DecisionContext, encodeState } from "./state-encoder";
import { planOptimalAction } from "./tactical-planner";

// v3: PPO focuses 100% on Battle (CommandPhase), Forced Switch (SwitchPhase), and LearnMovePhase.
// CheckSwitchPhase is eliminated via BattleStyle.SET, and SelectModifierPhase is handled by Smart Shop Engine.
const DECISION_PHASES = new Set(["CommandPhase", "SwitchPhase", "LearnMovePhase"]);

const DEFAULT_STARTERS = [SpeciesId.BULBASAUR, SpeciesId.CHARMANDER, SpeciesId.SQUIRTLE];
const ORIGINAL_RAND_BATTLE_SEED_INT = BattleScene.prototype.randBattleSeedInt;
const BOSS_WAVES = new Set([
  8, 10, 20, 25, 30, 40, 50, 55, 60, 70, 80, 90, 95, 100, 110, 120, 130, 140, 145, 150, 160, 170, 180, 190, 195, 200,
]);

interface RewardSnapshot {
  wave: number;
  playerHpSum: number;
  enemyHpSum: number;
  playerAlive: number;
  enemyAlive: number;
  partyCount: number;
  totalLevels: number;
}

class HeadlessPokeRogueSession {
  private phaserGame: Phaser.Game;
  private game!: GameManager;
  private maxWave = 20;
  private maxBattleSteps = 60;
  private maxRetries = 0;
  private retriesUsedOnWave = 0;
  private waveSnapIndex = 0;
  private waveStartSnap: string | null = null;
  private bannedByTurn = new Map<number, Set<number>>();
  private waveTurnActions: Array<{ turn: number; action: number; aliveBefore: number }> = [];
  private waveTurnCounter = 0;
  private bestAttemptScore = Number.POSITIVE_INFINITY; // lower = fewer enemies & HP left
  private bestAttemptTurn1: number | null = null;
  private bestAttemptCrit: { turn: number; action: number } | null = null;
  private forcedTurn1Action: number | null = null;
  private battleSteps = 0;
  private episodeSteps = 0;
  private shopPurchasesThisWave = 0;
  private lastShopWave = -1;
  private lastWave = 1;
  private prevSnap: RewardSnapshot | null = null;
  private episodeDone = false;
  private initialized = false;
  private autoGacha = false;
  private gachaMachine: GachaMachineName = "move_up";
  private metaSavePath: string | null = null;
  private metaSnap: MetaProgressionSnapshot | null = null;
  private debugTrace = false;
  private pendingShopEvents: Array<{ wave: number; money: number; label: string }> = [];

  constructor() {
    this.phaserGame = new Phaser.Game({ type: Phaser.HEADLESS });
  }

  private captureFieldSnapshot(fieldIndex: number, phaseName: string): Record<string, unknown> {
    const scene = this.game.scene;
    const battle = scene.currentBattle;
    const formatStages = (mon: any): Record<string, number> | undefined => {
      const st = mon?.summonData?.stages as number[] | undefined;
      if (!st) {
        return undefined;
      }
      const names = ["Atk", "Def", "SpA", "SpD", "Spe", "Acc", "Eva"];
      const out: Record<string, number> = {};
      for (let i = 0; i < names.length && i < st.length; i++) {
        if (st[i]) {
          out[names[i]] = st[i];
        }
      }
      return Object.keys(out).length > 0 ? out : undefined;
    };
    const pField = (scene.getPlayerField?.() ?? []).map((p: any, idx: number) => {
      if (!p) {
        return null;
      }
      const maxHp = Math.max(1, p.getMaxHp?.() ?? 1);
      const moves = (p.getMoveset?.() ?? []).map((pm: any) => {
        const mv = pm?.getMove?.();
        const maxPp = Math.max(1, pm?.getMovePp?.() ?? mv?.pp ?? 1);
        const pp = Math.max(0, maxPp - (pm?.ppUsed ?? 0));
        return `${mv?.name ?? "?"} (${pp}/${maxPp})`;
      });
      return {
        slot: idx,
        name: p.name ?? "?",
        hp: p.hp ?? 0,
        maxHp,
        pct: Math.round((Math.max(0, p.hp ?? 0) / maxHp) * 100),
        status: p.status?.effect ? (StatusEffect[p.status.effect] ?? String(p.status.effect)) : undefined,
        stages: formatStages(p),
        moves,
      };
    });
    const eField = (scene.getEnemyField?.() ?? []).map((e: any, idx: number) => {
      if (!e) {
        return null;
      }
      const maxHp = Math.max(1, e.getMaxHp?.() ?? 1);
      return {
        slot: idx,
        name: e.name ?? "?",
        hp: e.hp ?? 0,
        maxHp,
        pct: Math.round((Math.max(0, e.hp ?? 0) / maxHp) * 100),
        bossBars: e.bossSegments ?? 0,
        bossSegIdx: e.bossSegmentIndex ?? 0,
        status: e.status?.effect ? (StatusEffect[e.status.effect] ?? String(e.status.effect)) : undefined,
        stages: formatStages(e),
      };
    });
    return {
      wave: battle?.waveIndex ?? 1,
      turn: battle?.turn ?? 0,
      phase: phaseName,
      fieldIndex,
      isDouble: Boolean(battle?.double),
      money: scene.money ?? 0,
      playerField: pField.filter(Boolean),
      enemyField: eField.filter(Boolean),
    };
  }

  private capturePartySummary(): Record<string, unknown>[] {
    const scene = this.game.scene;
    const party = scene.getPlayerParty?.() ?? [];
    return party
      .filter((p): p is NonNullable<typeof p> => Boolean(p))
      .map(p => {
        const maxHp = Math.max(1, p.getMaxHp?.() ?? 1);
        const moves = (p.getMoveset?.() ?? []).map((pm: any) => {
          const mv = pm?.getMove?.();
          const maxPp = Math.max(1, pm?.getMovePp?.() ?? mv?.pp ?? 1);
          const pp = Math.max(0, maxPp - (pm?.ppUsed ?? 0));
          return `${mv?.name ?? "?"} (${pp}/${maxPp})`;
        });
        const items = (scene.findModifiers?.((m: any) => m?.pokemonId === p.id) ?? []).map(
          (m: any) => `${m?.type?.name ?? "?"}${m?.stackCount > 1 ? `x${m.stackCount}` : ""}`,
        );
        const abilityName = p.getAbility?.()?.name ?? "?";
        const passiveName = p.hasPassive?.() ? p.getPassiveAbility?.()?.name : undefined;
        const natureId = p.getNature?.();
        const natureName = natureId === undefined ? "?" : (Nature[natureId] ?? String(natureId));
        return {
          name: p.name ?? "?",
          lvl: p.level ?? 0,
          form: p.formIndex ?? 0,
          hp: p.hp ?? 0,
          maxHp,
          ability: passiveName ? `${abilityName} + ${passiveName}` : abilityName,
          nature: natureName,
          atk: p.stats?.[Stat.ATK] ?? 0,
          spa: p.stats?.[Stat.SPATK] ?? 0,
          spe: p.stats?.[Stat.SPD] ?? 0,
          moves,
          items,
        };
      });
  }

  private takeSnapshot(): RewardSnapshot {
    const scene = this.game.scene;
    const party = scene.getPlayerParty?.() ?? [];
    const enemies = scene.getEnemyField?.() ?? [];
    const playerHpSum = party.reduce((acc, p) => {
      if (!p) {
        return acc;
      }
      const maxHp = Math.max(1, p.getMaxHp?.() ?? 1);
      return acc + Math.max(0, p.hp) / maxHp;
    }, 0);
    const enemyHpSum = enemies.reduce((acc, e) => {
      if (!e) {
        return acc;
      }
      const maxHp = Math.max(1, e.getMaxHp?.() ?? 1);
      return acc + Math.max(0, e.hp) / maxHp;
    }, 0);
    const totalLevels = party.reduce((acc, p) => acc + (p?.level ?? 0), 0);
    return {
      wave: scene.currentBattle?.waveIndex ?? 1,
      playerHpSum,
      enemyHpSum,
      playerAlive: party.filter(p => p && !p.isFainted()).length,
      enemyAlive: enemies.filter(e => e && !e.isFainted()).length,
      partyCount: party.length,
      totalLevels,
    };
  }

  private computeStepReward(
    curr: RewardSnapshot,
    _terminated: boolean,
    won: boolean,
    truncated: boolean,
    prevPhaseName: string,
    action: number,
  ): number {
    if (!this.prevSnap) {
      return 0;
    }
    const prev = this.prevSnap;
    let reward = -0.03; // mild step penalty to encourage fast wave clears without pushing V(s) negative

    // Penalize voluntary mid-battle switching in CommandPhase to eliminate aimless switch loops
    // (forced switches in SwitchPhase after a faint are NOT penalized)
    if (
      prevPhaseName === "CommandPhase"
      && action >= ACTION_RANGES.SWITCH_START
      && action < ACTION_RANGES.BALL_T0_START
    ) {
      reward -= 0.12;
    }

    if (curr.wave > prev.wave) {
      const wavesCleared = curr.wave - prev.wave;
      const avgHpRatio = curr.playerHpSum / Math.max(1, curr.partyCount);
      reward += 2.0 * wavesCleared + 0.5 * avgHpRatio;
      if (BOSS_WAVES.has(prev.wave)) {
        reward += 5.0;
      }
      this.battleSteps = 0;
      this.shopPurchasesThisWave = 0;
      this.lastShopWave = -1;
    } else {
      // Within the same wave: sharp dense HP & KO shaping so optimal damaging/OHKO moves dominate
      const enemyHpDelta = Math.max(0, prev.enemyHpSum - curr.enemyHpSum);
      const playerHpDelta = Math.max(0, prev.playerHpSum - curr.playerHpSum);
      reward += 0.8 * enemyHpDelta - 0.3 * playerHpDelta;

      const enemyKos = Math.max(0, prev.enemyAlive - curr.enemyAlive);
      const playerFaints = Math.max(0, prev.playerAlive - curr.playerAlive);
      reward += 1.5 * enemyKos - 0.8 * playerFaints;
    }

    // Reward leveling up (encourages fighting & EXP gain)
    if (curr.totalLevels > prev.totalLevels && curr.partyCount === prev.partyCount) {
      reward += 0.3 * (curr.totalLevels - prev.totalLevels);
    }

    // Bonus for catching a new Pokemon when party was not full
    if (curr.partyCount > prev.partyCount && prev.partyCount < 6) {
      reward += 0.8;
    }

    // Positive-value RL shaping: NO negative Game Over cliff (-5.0 caused V(s) < 0 & Growl stalling!)
    // Dying simply ends future positive wave rewards (0.0 terminal reward).
    if (won) {
      reward += 50.0;
    } else if (truncated) {
      reward -= 0.5;
    }

    return reward;
  }

  /**
   * Auto-resolve non-RL UI prompts (messages, item target selection, mystery encounters, evolution, biome select).
   */
  private handleAuxiliaryUi(): boolean {
    const scene = this.game.scene;
    const ui = scene.ui;
    const phase = scene.phaseManager.getCurrentPhase();
    if (!ui || !phase) {
      return false;
    }

    const mode = ui.mode;
    const phaseName = phase.phaseName;

    // If a shop/reward item opened the PARTY selector (e.g. Potion, Revive, Rare Candy, Held Item),
    // automatically pick the best eligible party member so the episode never stalls.
    if (mode === UiMode.PARTY && phaseName === "SelectModifierPhase") {
      const partyHandler = ui.handlers[UiMode.PARTY] as any;
      const party = scene.getPlayerParty();
      const filter = partyHandler?.selectFilter ?? partyHandler?.pokemonFilter;
      const partyUiMode = partyHandler?.partyUiMode;
      const bestIdx = pickBestPartyTargetForItem(party, filter);

      if (bestIdx >= 0 && typeof partyHandler?.selectCallback === "function") {
        const cb = partyHandler.selectCallback;
        partyHandler.selectCallback = null;
        let opt = PartyOption.APPLY;
        if (partyUiMode === PartyUiMode.TM_MODIFIER) {
          opt = PartyOption.TEACH;
        } else if (partyUiMode === PartyUiMode.REMEMBER_MOVE_MODIFIER) {
          const remIdx = pickBestRememberMoveIndex(party[bestIdx]);
          opt = (remIdx >= 0 ? remIdx : 0) as PartyOption;
        } else if (partyUiMode === PartyUiMode.MOVE_MODIFIER) {
          const moveIdx = pickBestMoveIndexForModifier(party[bestIdx], partyHandler?.moveSelectFilter);
          opt = PartyOption.MOVE_1 + moveIdx;
        } else if (party[bestIdx]?.isFainted?.()) {
          opt = PartyOption.REVIVE;
        }
        cb(bestIdx, opt);
        return true;
      }
      if (typeof partyHandler?.selectCallback === "function") {
        const cb = partyHandler.selectCallback;
        partyHandler.selectCallback = null;
        cb(6, PartyOption.CANCEL);
        return true;
      }
      if (partyUiMode !== PartyUiMode.FAINT_SWITCH) {
        ui.processInput(Button.CANCEL);
        return true;
      }
    }

    // Full 6/6 party capture replacement in AttemptCapturePhase: release weakest/lowest-synergy slot
    if (phaseName === "AttemptCapturePhase") {
      if (mode === UiMode.PARTY) {
        const partyHandler = ui.handlers[UiMode.PARTY] as any;
        const party = scene.getPlayerParty?.() ?? [];
        const releaseIdx = pickWeakestPartySlotToRelease(party);
        if (typeof partyHandler?.selectCallback === "function") {
          const cb = partyHandler.selectCallback;
          partyHandler.selectCallback = null;
          cb(releaseIdx, PartyOption.RELEASE);
          return true;
        }
      }
      if (mode === UiMode.OPTION_SELECT || mode === UiMode.CONFIRM) {
        const party = scene.getPlayerParty?.() ?? [];
        ui.processInput(party.length >= 6 ? Button.ACTION : Button.CANCEL);
        return false;
      }
    }

    // Target select phase fallback (if a move still triggered SelectTargetPhase)
    if (mode === UiMode.TARGET_SELECT || phaseName === "SelectTargetPhase") {
      ui.processInput(Button.ACTION);
      return true;
    }

    // Smart Mystery Encounter option selection (avoids trap Option 0s like Weird Dream / Dark Deal / GTS / An Offer You Can't Refuse / Black Sludge!)
    if (phaseName === "MysteryEncounterPhase" && mode === UiMode.MYSTERY_ENCOUNTER) {
      const meHandler = ui.handlers[UiMode.MYSTERY_ENCOUNTER] as any;
      const options = meHandler?.encounterOptions ?? scene.currentBattle?.mysteryEncounter?.options ?? [];
      const meetsReqs = meHandler?.optionsMeetsReqs as boolean[] | undefined;
      if (Array.isArray(options) && options.length > 0 && typeof (phase as any).handleOptionSelect === "function") {
        const bestIdx = pickBestMysteryEncounterOptionIndex(scene, options, meetsReqs);
        (phase as any).handleOptionSelect(options[bestIdx], bestIdx);
        return true;
      }
    }

    // Mystery Encounter secondary PARTY / OPTION_SELECT (e.g. GTS Option 2 trash-item trade, Vitamin Dealer, Training Session)
    if (phaseName === "MysteryEncounterPhase" && mode === UiMode.PARTY) {
      const partyHandler = ui.handlers[UiMode.PARTY] as any;
      if (typeof partyHandler?.selectCallback === "function") {
        const encType = scene.currentBattle?.mysteryEncounter?.encounterType;
        const cb = partyHandler.selectCallback;
        partyHandler.selectCallback = null;
        if (encType === MysteryEncounterType.GLOBAL_TRADE_SYSTEM) {
          const trash = findBestGtsTrashItem(scene);
          if (trash) {
            cb(trash.partyIndex, PartyOption.APPLY);
            return true;
          }
          cb(6, PartyOption.CANCEL);
          return true;
        }
        const party = scene.getPlayerParty();
        const filter = partyHandler?.selectFilter ?? partyHandler?.pokemonFilter;
        const bestIdx = pickBestPartyTargetForItem(party, filter);
        cb(bestIdx >= 0 ? bestIdx : 6, bestIdx >= 0 ? PartyOption.APPLY : PartyOption.CANCEL);
        return true;
      }
    }

    if (
      phaseName === "MysteryEncounterPhase"
      && mode === UiMode.OPTION_SELECT
      && scene.currentBattle?.mysteryEncounter?.encounterType === MysteryEncounterType.GLOBAL_TRADE_SYSTEM
    ) {
      const optHandler = ui.handlers[UiMode.OPTION_SELECT] as any;
      const options = optHandler?.config?.options as Array<{ label?: string; handler?: () => boolean }> | undefined;
      const trash = findBestGtsTrashItem(scene);
      if (Array.isArray(options) && options.length > 0 && trash) {
        const targetLower = trash.itemName.toLowerCase();
        const matched = options.find(o => String(o?.label ?? "").toLowerCase() === targetLower);
        if (typeof matched?.handler === "function") {
          matched.handler();
          return true;
        }
      }
    }

    // Smart Biome Routing when Map opens SelectBiomePhase OPTION_SELECT
    if (phaseName === "SelectBiomePhase" && mode === UiMode.OPTION_SELECT) {
      const optHandler = ui.handlers[UiMode.OPTION_SELECT] as any;
      const options = optHandler?.config?.options as Array<{ label?: string; handler?: () => boolean }> | undefined;
      if (Array.isArray(options) && options.length > 0) {
        const bestBiomeIdx = pickBestBiomeOptionIndex(scene, options);
        const chosen = options[bestBiomeIdx];
        if (typeof chosen?.handler === "function") {
          chosen.handler();
          return true;
        }
      }
    }

    // Evolution / Egg hatching phases -> advance automatically and yield a tick for async hatch promises
    if (
      phaseName === "EvolutionPhase"
      || phaseName === "EndEvolutionPhase"
      || phaseName === "EggHatchPhase"
      || phaseName === "EggLapsePhase"
      || phaseName === "EggSummaryPhase"
    ) {
      ui.processInput(Button.ACTION);
      return false;
    }

    // Mystery encounter / option select / biome select -> pick safe option 0 and yield a tick
    if ((mode === UiMode.OPTION_SELECT || mode === UiMode.CONFIRM) && !DECISION_PHASES.has(phaseName)) {
      ui.processInput(Button.ACTION);
      return false;
    }

    // Plain message prompt waiting for user press on non-decision phases (e.g. EncounterPhase)
    if (mode === UiMode.MESSAGE && !DECISION_PHASES.has(phaseName)) {
      ui.processInput(Button.ACTION);
      return false; // yield 1 microtask/tick after pressing so guard doesn't spin synchronously
    }

    return false;
  }

  /**
   * Advance Phaser/PhaseManager synchronously until we hit a Decision Phase, Game Over, or Wave target.
   */
  private async advanceToDecision(): Promise<{
    terminated: boolean;
    truncated: boolean;
    won: boolean;
    ctx: DecisionContext;
  }> {
    const scene = this.game.scene;
    const pm = scene.phaseManager;
    let guard = 0;
    let samePhaseTicks = 0;
    let modPhaseAttempts = 0;
    let lastPhaseObj: any = null;
    const recentPhases: string[] = [];
    const MAX_PHASE_TICKS = 2000;

    while (guard < MAX_PHASE_TICKS) {
      guard++;

      const wave = scene.currentBattle?.waveIndex ?? 1;
      if (wave > this.maxWave) {
        return {
          terminated: true,
          truncated: false,
          won: true,
          ctx: { phaseName: "Victory", fieldIndex: 0, battleSteps: this.battleSteps, maxWave: this.maxWave },
        };
      }

      const phase = pm.getCurrentPhase();
      if (!phase) {
        pm.shiftPhase();
        continue;
      }

      if (phase === lastPhaseObj) {
        samePhaseTicks++;
      } else {
        lastPhaseObj = phase;
        samePhaseTicks = 0;
        modPhaseAttempts = 0;
        recentPhases.push(
          `${phase.phaseName}(e${(scene.getEnemyField?.() ?? []).filter(e => e && !e.isFainted()).length})`,
        );
        if (recentPhases.length > 12) {
          recentPhases.shift();
        }
      }

      const phaseName = phase.phaseName;

      if (phaseName === "ScanIvsPhase") {
        try {
          phase.end();
        } catch {
          pm.shiftPhase();
        }
        continue;
      }

      if (phaseName === "GameOverPhase" || phaseName === "TitlePhase" || phaseName === "EndCardPhase") {
        const won = phaseName === "EndCardPhase" || wave > this.maxWave || Boolean((phase as any)?.isVictory);
        // Hybrid 2-Stage Best-Branch Retry:
        // - Retries 1..3: ban Turn-1 action to explore 3 completely different openings & seeded RNG trajectories.
        // - Retries 4..5: lock in the closest-to-winning Turn-1 opening and ban its critical mid-fight turning point!
        if (!won && phaseName === "GameOverPhase" && this.retriesUsedOnWave < this.maxRetries && this.waveStartSnap) {
          if (this.waveTurnActions.length > 0) {
            const enemyParty = scene.getEnemyParty?.() ?? [];
            const enemyAlive = enemyParty.filter(e => e && !e.isFainted()).length;
            const enemyHpSum = enemyParty.reduce(
              (acc, e) => acc + (e && !e.isFainted() ? Math.max(0, e.hp) / Math.max(1, e.getMaxHp?.() ?? 1) : 0),
              0,
            );
            const attemptLossMetric = enemyAlive * 10 + enemyHpSum;

            // Find critical turning-point turn (earliest turn where our party lost a member)
            let critIdx = 0;
            const initialAlive = this.waveTurnActions[0].aliveBefore;
            for (let k = 1; k < this.waveTurnActions.length; k++) {
              if (this.waveTurnActions[k].aliveBefore < initialAlive) {
                critIdx = Math.max(0, k - 1);
                break;
              }
            }
            const crit = this.waveTurnActions[critIdx];
            if (attemptLossMetric < this.bestAttemptScore) {
              this.bestAttemptScore = attemptLossMetric;
              this.bestAttemptTurn1 = this.waveTurnActions[0].action;
              this.bestAttemptCrit = { turn: crit.turn, action: crit.action };
            }

            if (this.retriesUsedOnWave < 3 || !this.bestAttemptCrit || this.bestAttemptCrit.turn === 0) {
              // Stage 1 (or if best attempt already lost a mon on Turn 0):
              // ban Turn-0 action to explore genuinely distinct openings & RNG trajectories!
              const t0Set = this.bannedByTurn.get(0) ?? new Set<number>();
              t0Set.add(this.waveTurnActions[0].action);
              this.bannedByTurn.set(0, t0Set);
              this.forcedTurn1Action = null;
            } else {
              // Stage 2: replay best Turn-1 opening (only when its turning point is at turn >= 1!)
              // and branch right at the critical mid-fight turning point!
              this.bannedByTurn.delete(0);
              this.forcedTurn1Action = this.bestAttemptTurn1;
              const targetCrit =
                this.retriesUsedOnWave === 3 && this.bestAttemptCrit
                  ? this.bestAttemptCrit
                  : crit.turn > 0
                    ? crit
                    : this.bestAttemptCrit;
              const critSet = this.bannedByTurn.get(targetCrit.turn) ?? new Set<number>();
              critSet.add(targetCrit.action);
              this.bannedByTurn.set(targetCrit.turn, critSet);
            }
          }
          this.retriesUsedOnWave++;
          this.waveTurnActions = [];
          this.waveTurnCounter = 0;
          this.battleSteps = 0;
          try {
            const parsedSnap = (scene.gameData as any).parseSessionData(this.waveStartSnap);
            scene.reset();
            pm.clearPhaseQueue();
            await (scene.gameData as any).initSessionFromData(parsedSnap);
            pm.pushNew("EncounterPhase", true);
            const avail = scene.getPokemonAllowedInBattle().length;
            pm.pushNew("SummonPhase", 0, true, true);
            if (scene.currentBattle?.double && avail > 1) {
              pm.pushNew("SummonPhase", 1, true, true);
            }
            pm.shiftPhase();
            samePhaseTicks = 0;
            lastPhaseObj = null;
            await new Promise(r => setImmediate(r));
            continue;
          } catch {
            // If session reload fails, fall through to normal Game Over
          }
        }
        return {
          terminated: true,
          truncated: false,
          won,
          ctx: {
            phaseName: won ? "Victory" : phaseName,
            fieldIndex: 0,
            battleSteps: this.battleSteps,
            maxWave: this.maxWave,
          },
        };
      }

      // Check if all player pokemon fainted and we're stuck
      const party = scene.getPlayerParty?.() ?? [];
      if (party.length > 0 && party.every(p => p.isFainted()) && phaseName === "CommandPhase") {
        return {
          terminated: true,
          truncated: false,
          won: false,
          ctx: { phaseName: "GameOverPhase", fieldIndex: 0, battleSteps: this.battleSteps, maxWave: this.maxWave },
        };
      }

      // Check if interceptor is idling (phase hasn't started yet)
      const interceptorState = (this.game.phaseInterceptor as any).state as string;
      if (interceptorState === "idling") {
        // Start the current phase!
        (this.game.phaseInterceptor as any).state = "running";
        try {
          phase.start();
        } catch (err) {
          console.error(`[RL Worker] Phase ${phaseName} error:`, err);
          return {
            terminated: true,
            truncated: true,
            won: false,
            ctx: {
              phaseName: `${phaseName}(ERR:${String(err).slice(0, 120)})`,
              fieldIndex: 0,
              battleSteps: this.battleSteps,
              maxWave: this.maxWave,
            },
          };
        }
        // Wait for any async ui.setMode(UiMode.MESSAGE).then(() => super.end()) callbacks to complete
        await new Promise(r => setImmediate(r));
      }

      // Re-check current phase after starting
      const activePhase = pm.getCurrentPhase();
      const activeState = (this.game.phaseInterceptor as any).state as string;
      if (!activePhase || activeState === "idling") {
        continue;
      }

      const activeName = activePhase.phaseName;

      // Auto-handle SelectModifierPhase with Smart Shop Engine (keeps PPO 100% focused on combat!)
      if (activeName === "SelectModifierPhase") {
        if (modPhaseAttempts >= 40) {
          try {
            scene.ui.clearText();
            scene.ui.setMode(UiMode.MESSAGE);
            activePhase.end();
          } catch {
            // ignore
          }
          modPhaseAttempts = 0;
          await new Promise(r => setImmediate(r));
          continue;
        }
        if (
          scene.ui?.mode === UiMode.PARTY
          || scene.ui?.mode === UiMode.CONFIRM
          || scene.ui?.mode === UiMode.OPTION_SELECT
        ) {
          this.handleAuxiliaryUi();
          await new Promise(r => setImmediate(r));
          continue;
        }
        const modHandler = scene.ui?.handlers?.[UiMode.MODIFIER_SELECT] as any;
        const rewardOptions = (activePhase as any).typeOptions ?? [];
        const hasCallback = Boolean(modHandler?.onActionInput ?? modHandler?.modifierSelectCallback);
        if (scene.ui?.mode !== UiMode.MODIFIER_SELECT || !hasCallback || rewardOptions.length === 0) {
          if (samePhaseTicks >= 10) {
            await new Promise(r => setTimeout(r, 2));
          } else {
            await new Promise(r => setImmediate(r));
          }
          if (samePhaseTicks >= 150) {
            try {
              activePhase.end();
            } catch {
              // ignore
            }
            samePhaseTicks = 0;
          }
          continue;
        }
        if (wave !== this.lastShopWave) {
          this.shopPurchasesThisWave = 0;
          this.lastShopWave = wave;
        }
        modPhaseAttempts++;
        const pick =
          modPhaseAttempts >= 34
            ? {
                action:
                  ACTION_RANGES.REWARD_START + Math.min(modPhaseAttempts - 34, Math.max(0, rewardOptions.length - 1)),
                label: "Fallback reward",
              }
            : pickSmartShopAction(scene, rewardOptions, this.shopPurchasesThisWave, 2);
        const isShopPurchase =
          pick.shopIndex !== undefined
          || (pick.action >= ACTION_RANGES.SHOP_START && pick.action < ACTION_RANGES.REROLL);
        if (isShopPurchase) {
          this.shopPurchasesThisWave++;
        }
        if (this.debugTrace) {
          this.pendingShopEvents.push({
            wave: scene.currentBattle?.waveIndex ?? 1,
            money: scene.money ?? 0,
            label: pick.label ?? `action=${pick.action}`,
          });
        }
        try {
          executeSmartShopDecision(scene, pick);
        } catch {
          activePhase.end();
        }
        await new Promise(r => setImmediate(r));
        continue;
      }

      // Auto-decline CheckSwitchPhase if it ever triggers
      if (activeName === "CheckSwitchPhase") {
        executeAction(scene, ACTION_RANGES.NO_SWITCH);
        await new Promise(r => setImmediate(r));
        continue;
      }

      if (DECISION_PHASES.has(activeName)) {
        if (activeName === "CommandPhase") {
          const aliveEnemies = (scene.getEnemyField?.() ?? []).filter(e => e && !e.isFainted());
          if (aliveEnemies.length === 0) {
            const enemyParty = scene.getEnemyParty?.() ?? [];
            const nextEnemySlot = enemyParty.findIndex(e => e && !e.isFainted() && !e.isOnField?.());
            if (nextEnemySlot >= 0) {
              pm.unshiftNew("SummonPhase", nextEnemySlot, false);
              pm.shiftPhase();
            } else {
              // All enemies in this wave are already fainted — advance cleanly to the next wave!
              pm.clearPhaseQueue();
              pm.pushNew("BattleEndPhase", true);
              pm.pushNew("EggLapsePhase");
              if ((scene.currentBattle?.waveIndex ?? 1) % 10 !== 0) {
                pm.pushNew("SelectModifierPhase");
              }
              pm.pushNew("NewBattlePhase");
              pm.shiftPhase();
            }
            await new Promise(r => setImmediate(r));
            continue;
          }
          const fieldIndex = (activePhase as any).getFieldIndex?.() ?? 0;
          // Snapshot wave start state on Turn 1 of every new wave for Smart Wave Retry
          const curWave = scene.currentBattle?.waveIndex ?? 1;
          if (this.maxRetries > 0 && curWave !== this.waveSnapIndex && fieldIndex === 0) {
            this.waveSnapIndex = curWave;
            this.retriesUsedOnWave = 0;
            this.bannedByTurn.clear();
            this.waveTurnActions = [];
            this.waveTurnCounter = 0;
            this.bestAttemptScore = Number.POSITIVE_INFINITY;
            this.bestAttemptTurn1 = null;
            this.bestAttemptCrit = null;
            this.forcedTurn1Action = null;
            try {
              const rawSnap = scene.gameData?.getSessionSaveData?.();
              this.waveStartSnap = rawSnap
                ? JSON.stringify(rawSnap, (_, v: any) => (typeof v === "bigint" ? v.toString() : v))
                : null;
            } catch {
              this.waveStartSnap = null;
            }
          }
          return {
            terminated: false,
            truncated: this.battleSteps >= this.maxBattleSteps,
            won: false,
            ctx: { phaseName: activeName, fieldIndex, battleSteps: this.battleSteps, maxWave: this.maxWave },
          };
        }

        if (activeName === "SwitchPhase") {
          const fieldIndex = (activePhase as any).fieldIndex ?? 0;
          const isModalSwitch = Boolean((activePhase as any).isModal);
          return {
            terminated: false,
            truncated: this.battleSteps >= this.maxBattleSteps,
            won: false,
            ctx: {
              phaseName: activeName,
              fieldIndex,
              battleSteps: this.battleSteps,
              maxWave: this.maxWave,
              isModalSwitch,
            },
          };
        }

        if (activeName === "CheckSwitchPhase") {
          const fieldIndex = (activePhase as any).fieldIndex ?? 0;
          return {
            terminated: false,
            truncated: false,
            won: false,
            ctx: { phaseName: activeName, fieldIndex, battleSteps: this.battleSteps, maxWave: this.maxWave },
          };
        }

        if (activeName === "SelectModifierPhase") {
          if (scene.ui?.mode === UiMode.PARTY) {
            this.handleAuxiliaryUi();
            // Wait for any async ui.setMode(UiMode.MESSAGE).then(() => super.end()) callbacks to complete
            await new Promise(r => setImmediate(r));
            continue;
          }
          const rewardOptions = (activePhase as any).typeOptions ?? [];
          const shopOptions = scene.currentBattle
            ? getPlayerShopModifierTypeOptionsForWave(scene.currentBattle.waveIndex, scene.getWaveMoneyAmount?.(1) ?? 0)
            : [];
          const rerollCost =
            typeof (activePhase as any).getRerollCost === "function"
              ? (activePhase as any).getRerollCost(scene.lockModifierTiers)
              : -1;
          return {
            terminated: false,
            truncated: false,
            won: false,
            ctx: {
              phaseName: activeName,
              fieldIndex: 0,
              battleSteps: this.battleSteps,
              maxWave: this.maxWave,
              rewardOptions,
              shopOptions,
              rerollCost,
            },
          };
        }

        if (activeName === "LearnMovePhase") {
          const moveId = (activePhase as any).moveId as number;
          const pokemon = (activePhase as any).getPokemon?.();
          return {
            terminated: false,
            truncated: this.battleSteps >= this.maxBattleSteps,
            won: false,
            ctx: {
              phaseName: activeName,
              fieldIndex: 0,
              battleSteps: this.battleSteps,
              maxWave: this.maxWave,
              learnMoveId: moveId,
              learnMovePokemon: pokemon,
            },
          };
        }
      }

      // Otherwise, try resolving any auxiliary UI prompt holding up a non-decision phase
      let handled = false;
      try {
        handled = this.handleAuxiliaryUi();
      } catch {
        handled = false;
      }
      if (!handled) {
        if (samePhaseTicks >= 10) {
          // Dismiss any message/prompt waiting on user input
          try {
            if (
              scene.ui?.mode === UiMode.MESSAGE
              || scene.ui?.mode === UiMode.CONFIRM
              || scene.ui?.mode === UiMode.OPTION_SELECT
            ) {
              scene.ui.processInput(Button.ACTION);
            }
          } catch {
            // ignore UI mode mismatch
          }
          // Yield a real timer tick so async animations/promises (VictoryPhase/ExpPhase/LevelUp) can finish
          await new Promise(r => setTimeout(r, 2));
          if (samePhaseTicks >= 150) {
            try {
              activePhase.end();
            } catch {
              return {
                terminated: false,
                truncated: true,
                won: false,
                ctx: { phaseName: activeName, fieldIndex: 0, battleSteps: this.battleSteps, maxWave: this.maxWave },
              };
            }
            samePhaseTicks = 0;
          }
        } else {
          await new Promise(r => setImmediate(r));
        }
      }
    }

    // Guard exceeded -> truncate episode cleanly with diagnostic phase:uiMode + recent phase ring
    const stuckPhase = pm.getCurrentPhase()?.phaseName ?? "None";
    const stuckUi = UiMode[scene.ui?.mode as number] ?? String(scene.ui?.mode);
    return {
      terminated: false,
      truncated: true,
      won: false,
      ctx: {
        phaseName: `Timeout(${stuckPhase}:${stuckUi} | ${recentPhases.join("->")})`,
        fieldIndex: 0,
        battleSteps: this.battleSteps,
        maxWave: this.maxWave,
      },
    };
  }

  private persistMetaProgression(): void {
    const usePersistentAccount = Boolean(this.metaSavePath || this.autoGacha);
    if (!usePersistentAccount || !this.initialized || !this.game?.scene?.gameData) {
      return;
    }
    let currentSnap = snapshotMetaProgression(this.game.scene);
    if (this.metaSavePath) {
      try {
        if (fs.existsSync(this.metaSavePath)) {
          const diskSnap = JSON.parse(fs.readFileSync(this.metaSavePath, "utf8")) as MetaProgressionSnapshot;
          currentSnap = mergeMetaProgressionSnapshots(diskSnap, currentSnap);
        }
        fs.mkdirSync(path.dirname(this.metaSavePath), { recursive: true });
        const tmpPath = `${this.metaSavePath}.${process.pid}.tmp`;
        fs.writeFileSync(tmpPath, JSON.stringify(currentSnap), "utf8");
        fs.renameSync(tmpPath, this.metaSavePath);
      } catch {
        // ignore disk write issues
      }
    }
    this.metaSnap = currentSnap;
  }

  public async reset(req: RlResetRequest): Promise<RlStepResponse> {
    this.maxWave = req.max_wave ?? 20;
    this.maxBattleSteps = req.max_battle_steps ?? 60;
    this.maxRetries = req.max_retries ?? 0;
    this.retriesUsedOnWave = 0;
    this.waveSnapIndex = 0;
    this.waveStartSnap = null;
    this.bannedByTurn.clear();
    this.waveTurnActions = [];
    this.waveTurnCounter = 0;
    this.bestAttemptScore = Number.POSITIVE_INFINITY;
    this.bestAttemptTurn1 = null;
    this.bestAttemptCrit = null;
    this.forcedTurn1Action = null;
    this.autoGacha = Boolean(req.auto_gacha);
    this.gachaMachine = req.gacha_machine ?? "move_up";
    this.metaSavePath = req.meta_save_path ?? null;
    this.debugTrace = Boolean(req.debug_trace);
    this.pendingShopEvents = [];
    this.battleSteps = 0;
    this.episodeSteps = 0;
    this.lastWave = 1;
    this.episodeDone = false;

    // Persist meta-progression from previous episode before GameManager clears localStorage
    if (this.initialized) {
      this.persistMetaProgression();
    } else if (this.metaSavePath && fs.existsSync(this.metaSavePath)) {
      try {
        this.metaSnap = JSON.parse(fs.readFileSync(this.metaSavePath, "utf8")) as MetaProgressionSnapshot;
      } catch {
        // ignore corrupt meta save
      }
    }

    // Clean up mocks & PromptHandler interval exactly like vitest.setup.ts afterEach()
    if (PromptHandler.runInterval !== undefined) {
      clearInterval(PromptHandler.runInterval);
      PromptHandler.runInterval = undefined;
    }
    vi.restoreAllMocks();

    const seedStr = req.seed ?? `${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
    const startersIds = (req.starters?.length ? req.starters : DEFAULT_STARTERS) as [SpeciesId, ...SpeciesId[]];

    this.game = new GameManager(this.phaserGame, true);
    // Restore real seeded battle RNG (GameManager stubs randBattleSeedInt to always return max roll)
    BattleScene.prototype.randBattleSeedInt = ORIGINAL_RAND_BATTLE_SEED_INT;
    // IMPORTANT: set scene.seed BEFORE creating starters so generateAndPopulateMoveset() populates all moves!
    Phaser.Math.RND.sow([seedStr]);
    this.game.scene.seed = seedStr;
    // v3: BattleStyle.SET eliminates pointless CheckSwitchPhase prompts between waves
    settings.general.battleStyle = BattleStyle.SET;
    settings.general.hideIvScanner = true;
    this.shopPurchasesThisWave = 0;
    this.lastShopWave = -1;
    resetSmartShopState();

    let eggsPulled = 0;
    if (this.autoGacha || this.metaSnap) {
      if (this.metaSnap) {
        restoreMetaProgression(this.game.scene, this.metaSnap);
      }
      if (this.autoGacha) {
        const gachaReport = runAutoGacha(this.game.scene, this.gachaMachine);
        eggsPulled = gachaReport.eggsPulled;
      }

      // Launch Classic using unlocked starters + unlocked Egg Moves (10-cost budget)
      await this.game.runToTitle();
      this.game.promptHandler.addToNextPrompt("TitlePhase", UiMode.TITLE, () => {
        this.game.scene.gameMode = getGameMode(GameModes.CLASSIC);
        this.game.scene.seed = seedStr;
        const starters = buildStartersFromUnlockedPool(this.game.scene, startersIds, 10);
        const selectStarterPhase = new SelectStarterPhase();
        this.game.scene.phaseManager.pushNew("EncounterPhase", false);
        selectStarterPhase.initBattle(starters);
      });
      await this.game.phaseInterceptor.to("CommandPhase");
    } else {
      await this.game.classicMode.startBattle(...(startersIds as any));
      // Ensure non-gacha starters also have full movesets populated (Classic PlayerPokemon constructor starts empty)
      for (const mon of this.game.scene.getPlayerParty?.() ?? []) {
        if (mon && (mon.getMoveset?.()?.length ?? 0) === 0) {
          mon.generateAndPopulateMoveset?.();
        }
      }
    }
    this.initialized = true;

    // Re-apply requested seed for battle RNG
    Phaser.Math.RND.sow([seedStr]);
    this.game.scene.seed = seedStr;

    const currentPhase = this.game.scene.phaseManager.getCurrentPhase();
    const { terminated, truncated, won, ctx } =
      currentPhase && DECISION_PHASES.has(currentPhase.phaseName)
        ? {
            terminated: false,
            truncated: false,
            won: false,
            ctx: {
              phaseName: currentPhase.phaseName,
              fieldIndex: (currentPhase as any).getFieldIndex?.() ?? 0,
              battleSteps: this.battleSteps,
              maxWave: this.maxWave,
            },
          }
        : await this.advanceToDecision();
    this.episodeDone = terminated || truncated;
    this.prevSnap = this.takeSnapshot();

    const metaStats = countMetaStats(this.game.scene);
    const encoded = encodeState(this.game.scene, ctx);
    return {
      obs: encoded.obs,
      action_mask: encoded.actionMask,
      reward: 0,
      terminated,
      truncated,
      info: {
        wave: this.prevSnap.wave,
        phase: ctx.phaseName,
        money: this.game.scene.money ?? 0,
        party_alive: this.prevSnap.playerAlive,
        party_count: this.prevSnap.partyCount,
        battle_steps: this.battleSteps,
        episode_steps: this.episodeSteps,
        won,
        action_labels: encoded.actionLabels,
        vouchers: metaStats.vouchersRemaining,
        eggs: metaStats.eggsInIncubator,
        unlocked_starters: metaStats.unlockedStarters,
        unlocked_egg_moves: metaStats.unlockedEggMoves,
        eggs_pulled: eggsPulled,
      },
    };
  }

  public async plannerStep(): Promise<RlStepResponse> {
    const phase = this.game.scene.phaseManager.getCurrentPhase();
    const phaseName = phase?.phaseName ?? "";
    const fieldIndex = (phase as any)?.getFieldIndex?.() ?? (phase as any)?.fieldIndex ?? 0;
    const isMainTurn = phaseName === "CommandPhase" && fieldIndex === 0;
    const turnIdx = this.waveTurnCounter;
    const bannedForTurn = isMainTurn ? this.bannedByTurn.get(turnIdx) : undefined;
    let chosenAction: number;
    let topActions: Array<{ action: number; prob: number; score?: number; label: string }> | undefined;
    const preSnap = this.debugTrace ? this.captureFieldSnapshot(fieldIndex, phaseName) : undefined;
    if (isMainTurn && turnIdx === 0 && this.forcedTurn1Action !== null) {
      chosenAction = this.forcedTurn1Action;
    } else {
      const plan = planOptimalAction(
        this.game.scene,
        phaseName,
        fieldIndex,
        bannedForTurn && bannedForTurn.size > 0 ? bannedForTurn : undefined,
      );
      chosenAction = plan.action;
      if (this.debugTrace) {
        topActions = plan.top_actions;
      }
    }
    if (isMainTurn) {
      const aliveBefore = (this.game.scene.getPlayerParty?.() ?? []).filter(p => p && !p.isFainted()).length;
      this.waveTurnActions.push({ turn: turnIdx, action: chosenAction, aliveBefore });
      this.waveTurnCounter++;
    }
    const res = await this.step(chosenAction);
    res.info.chosen_action = chosenAction;
    if (this.debugTrace) {
      const shopEvents = this.pendingShopEvents.splice(0);
      res.info.debug = {
        ...preSnap,
        topActions,
        shopEvents: shopEvents.length > 0 ? shopEvents : undefined,
        partySummary: res.terminated || res.truncated ? this.capturePartySummary() : undefined,
      };
    }
    return res;
  }

  public async step(action: number): Promise<RlStepResponse> {
    if (this.episodeDone) {
      return {
        obs: encodeState(this.game.scene, {
          phaseName: "Done",
          fieldIndex: 0,
          battleSteps: this.battleSteps,
          maxWave: this.maxWave,
        }).obs,
        action_mask: [true, ...new Array<boolean>(ACTION_COUNT - 1).fill(false)],
        reward: 0,
        terminated: true,
        truncated: false,
        info: {
          wave: this.lastWave,
          phase: "Done",
          money: this.game.scene.money ?? 0,
          party_alive: 0,
          party_count: 0,
          battle_steps: this.battleSteps,
          episode_steps: this.episodeSteps,
        },
      };
    }

    this.episodeSteps++;
    const currentPhaseName = this.game.scene.phaseManager.getCurrentPhase()?.phaseName ?? "";
    // Count every decision step within the current wave so no SwitchPhase/LearnMovePhase edge-case can spin indefinitely
    this.battleSteps++;

    try {
      executeAction(this.game.scene, action);
    } catch (err) {
      console.error("[RL Worker] executeAction error:", err);
      try {
        this.game.scene.phaseManager.getCurrentPhase()?.end();
      } catch {
        // ignore
      }
    }
    // Wait for any async ui.setMode(UiMode.MESSAGE).then(() => super.end()) callbacks to complete
    await new Promise(r => setImmediate(r));

    const { terminated, truncated, won, ctx } = await this.advanceToDecision();
    this.episodeDone = terminated || truncated;
    if (this.episodeDone) {
      this.persistMetaProgression();
    }

    const currSnap = this.takeSnapshot();
    const reward = this.computeStepReward(currSnap, terminated, won, truncated, currentPhaseName, action);
    this.prevSnap = currSnap;
    this.lastWave = currSnap.wave;

    const encoded = encodeState(this.game.scene, ctx);
    return {
      obs: encoded.obs,
      action_mask: encoded.actionMask,
      reward,
      terminated,
      truncated,
      info: {
        wave: currSnap.wave,
        phase: ctx.phaseName,
        money: this.game.scene.money ?? 0,
        party_alive: currSnap.playerAlive,
        party_count: currSnap.partyCount,
        battle_steps: this.battleSteps,
        episode_steps: this.episodeSteps,
        won,
        action_labels: encoded.actionLabels,
      },
    };
  }
  public async gachaAll(metaSavePath?: string): Promise<any> {
    if (!this.initialized) {
      await this.init();
    }
    const p = metaSavePath || this.metaSavePath;
    if (p && fs.existsSync(p)) {
      const loaded = JSON.parse(fs.readFileSync(p, "utf8")) as MetaProgressionSnapshot;
      restoreMetaProgression(this.game.scene, loaded);
    }
    const summary = await spendAndHatchAllVouchers(this.game.scene, "move_up");
    this.metaSnap = snapshotMetaProgression(this.game.scene);
    if (p) {
      fs.writeFileSync(p, JSON.stringify(this.metaSnap));
    }
    return { ok: true, summary };
  }
}

test("rl-headless-worker", async () => {
  const session = new HeadlessPokeRogueSession();

  await new Promise<void>(resolveDone => {
    const server = net.createServer(socket => {
      socket.setNoDelay(true);
      let buffer = "";

      socket.on("data", async chunk => {
        buffer += chunk.toString("utf8");
        let newlineIdx: number;
        while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newlineIdx).trim();
          buffer = buffer.slice(newlineIdx + 1);
          if (!line) {
            continue;
          }

          try {
            const req = JSON.parse(line) as RlRequest;
            if (req.cmd === "close") {
              socket.end();
              server.close();
              resolveDone();
              return;
            }
            const res =
              req.cmd === "reset"
                ? await session.reset(req)
                : req.cmd === "planner_step"
                  ? await session.plannerStep()
                  : (req as any).cmd === "gacha_all"
                    ? await session.gachaAll((req as any).meta_save_path)
                    : await session.step(req.action);
            socket.write(`${JSON.stringify(res)}\n`);
          } catch (err) {
            const errRes = { error: String(err) };
            socket.write(`${JSON.stringify(errRes)}\n`);
          }
        }
      });

      socket.on("close", () => {
        server.close();
        resolveDone();
      });
    });

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      process.stdout.write(`RL_WORKER_READY:${port}\n`);
    });
  });
});
