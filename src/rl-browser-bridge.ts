import { globalScene } from "#app/global-scene";
import { Button } from "#enums/buttons";
import { PartyUiMode } from "#enums/party-ui-mode";
import { UiMode } from "#enums/ui-mode";
import { getPlayerShopModifierTypeOptionsForWave } from "#modifiers/modifier-type";
import { PartyOption } from "#ui/party-ui-handler";
import { executeAction } from "../rl/bridge/action-executor";
import {
  countMetaStats,
  type GachaMachineName,
  type MetaProgressionSnapshot,
  mergeMetaProgressionSnapshots,
  restoreMetaProgression,
  runAutoGacha,
  snapshotMetaProgression,
} from "../rl/bridge/auto-gacha";
import { ACTION_RANGES, type RlInferenceResponse } from "../rl/bridge/protocol";
import {
  executeSmartShopDecision,
  pickBestBiomeOptionIndex,
  pickBestMoveIndexForModifier,
  pickBestPartyTargetForItem,
  pickBestRememberMoveIndex,
  pickSmartShopAction,
  pickWeakestPartySlotToRelease,
} from "../rl/bridge/smart-shop";
import { type DecisionContext, encodeState } from "../rl/bridge/state-encoder";
import { planOptimalAction } from "../rl/bridge/tactical-planner";

const DECISION_PHASES = new Set(["CommandPhase", "SwitchPhase", "LearnMovePhase"]);

/**
 * Browser Playback Bridge & HUD Overlay.
 * Activated only when visiting `http://localhost:8000/?rl=1` in dev mode.
 */
export function installRlBrowserBridge(): void {
  const params = new URLSearchParams(window.location.search);
  const wsUrl = params.get("rl_ws") ?? "ws://127.0.0.1:8765";
  const autoGachaEnabled = params.get("auto_gacha") !== "0";
  const accountSyncEnabled = params.get("account") !== "0";
  const gachaMachine = (params.get("gacha_machine") as GachaMachineName | null) ?? "move_up";
  let usePlannerMode = params.get("mode") !== "ppo";
  let accountSyncedOnBoot = false;
  let accountSyncInFlight = false;

  let ws: WebSocket | null = null;
  let connected = false;
  let paused = false;
  let delayMs = 450;
  let inFlight = false;
  let lastDecisionKey = "";
  let battleSteps = 0;
  let shopPurchasesThisWave = 0;
  let lastWave = 1;
  const bannedTurn1Actions = new Set<number>();
  let turn1ActionTaken: number | null = null;

  // --- Build lightweight HUD Overlay ---
  const hud = document.createElement("div");
  hud.id = "rl-hud-overlay";
  Object.assign(hud.style, {
    position: "fixed",
    top: "12px",
    right: "12px",
    width: "280px",
    background: "rgba(15, 23, 42, 0.88)",
    color: "#f8fafc",
    fontFamily: "system-ui, -apple-system, sans-serif",
    fontSize: "12px",
    lineHeight: "1.45",
    padding: "12px",
    borderRadius: "10px",
    border: "1px solid rgba(148, 163, 184, 0.35)",
    boxShadow: "0 8px 24px rgba(0,0,0,0.45)",
    zIndex: "99999",
    backdropFilter: "blur(6px)",
  });

  hud.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
      <strong style="font-size:13px;color:#38bdf8;">PokéRogue RL Agent</strong>
      <span id="rl-status" style="font-size:11px;padding:2px 6px;border-radius:4px;background:#7f1d1d;color:#fecaca;">Disconnected</span>
    </div>
    <div id="rl-meta" style="color:#cbd5e1;margin-bottom:4px;">Wave: - | Phase: - | Value: -</div>
    <div id="rl-gacha-meta" style="color:#a5b4fc;font-size:11px;margin-bottom:4px;">${autoGachaEnabled ? `Auto-Gacha: ON (${gachaMachine})` : "Auto-Gacha: OFF"}</div>
    <div id="rl-account-meta" style="color:#86efac;font-size:11px;margin-bottom:8px;">${accountSyncEnabled ? "Account: Đang đồng bộ rl/profile/account.json..." : "Account Sync: OFF"}</div>
    <div style="font-weight:600;color:#94a3b8;margin-bottom:4px;">Top-3 Actions</div>
    <div id="rl-top3" style="margin-bottom:10px;min-height:54px;color:#e2e8f0;">Waiting for decision...</div>
    <div style="display:flex;gap:6px;align-items:center;margin-bottom:6px;">
      <button id="rl-pause-btn" style="flex:1;padding:5px 8px;border:none;border-radius:6px;background:#0284c7;color:#fff;cursor:pointer;font-weight:600;">Pause</button>
      <button id="rl-mode-btn" style="flex:1;padding:5px 8px;border:none;border-radius:6px;background:#7c3aed;color:#fff;cursor:pointer;font-weight:600;">${usePlannerMode ? "Planner" : "PPO"}</button>
    </div>
    <label style="display:flex;justify-content:space-between;align-items:center;color:#94a3b8;font-size:11px;">
      <span>Delay: <strong id="rl-delay-val">${delayMs}ms</strong></span>
      <input id="rl-delay-slider" type="range" min="100" max="2000" step="50" value="${delayMs}" style="width:140px;" />
    </label>
  `;
  document.body.appendChild(hud);

  const statusEl = hud.querySelector("#rl-status") as HTMLSpanElement;
  const metaEl = hud.querySelector("#rl-meta") as HTMLDivElement;
  const gachaMetaEl = hud.querySelector("#rl-gacha-meta") as HTMLDivElement;
  const accountMetaEl = hud.querySelector("#rl-account-meta") as HTMLDivElement;
  const top3El = hud.querySelector("#rl-top3") as HTMLDivElement;

  async function syncAccountWithDisk(scene: typeof globalScene, pullFirst: boolean): Promise<void> {
    if (!accountSyncEnabled || !scene?.gameData || accountSyncInFlight) {
      return;
    }
    accountSyncInFlight = true;
    try {
      let merged = snapshotMetaProgression(scene);
      if (pullFirst) {
        const res = await fetch("/__rl_account");
        if (res.ok) {
          const diskSnap = (await res.json()) as MetaProgressionSnapshot;
          merged = mergeMetaProgressionSnapshots(diskSnap, merged);
          restoreMetaProgression(scene, merged);
          scene.gameData.saveSystem?.().catch?.(() => {});
        }
      }
      await fetch("/__rl_account", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(merged),
      });
      const stats = countMetaStats(scene);
      accountMetaEl.textContent = `Account: rl/profile/account.json (Pool ${stats.unlockedStarters} · EM ${stats.unlockedEggMoves})`;
    } catch {
      accountMetaEl.textContent = "Account: local browser save";
    } finally {
      accountSyncInFlight = false;
    }
  }
  const pauseBtn = hud.querySelector("#rl-pause-btn") as HTMLButtonElement;
  const modeBtn = hud.querySelector("#rl-mode-btn") as HTMLButtonElement;
  const delaySlider = hud.querySelector("#rl-delay-slider") as HTMLInputElement;
  const delayVal = hud.querySelector("#rl-delay-val") as HTMLElement;

  pauseBtn.addEventListener("click", () => {
    paused = !paused;
    pauseBtn.textContent = paused ? "Resume" : "Pause";
    pauseBtn.style.background = paused ? "#16a34a" : "#0284c7";
  });

  modeBtn.addEventListener("click", () => {
    usePlannerMode = !usePlannerMode;
    modeBtn.textContent = usePlannerMode ? "Planner" : "PPO";
    modeBtn.style.background = usePlannerMode ? "#7c3aed" : "#0f766e";
    if (usePlannerMode) {
      setStatus(true, "Planner Ready");
    } else if (!connected) {
      connect();
    }
  });

  delaySlider.addEventListener("input", () => {
    delayMs = Number(delaySlider.value);
    delayVal.textContent = `${delayMs}ms`;
  });

  function setStatus(ok: boolean, text: string): void {
    connected = ok;
    statusEl.textContent = text;
    statusEl.style.background = ok ? "#14532d" : "#7f1d1d";
    statusEl.style.color = ok ? "#bbf7d0" : "#fecaca";
  }

  function renderPrediction(wave: number, phaseName: string, pred: RlInferenceResponse): void {
    metaEl.textContent = `Wave: ${wave} | ${phaseName} | V=${pred.value.toFixed(2)}`;
    top3El.innerHTML = pred.top_actions
      .map((item, idx) => {
        const pct = (item.prob * 100).toFixed(1);
        const barColor = idx === 0 ? "#38bdf8" : "#64748b";
        return `
          <div style="margin-bottom:4px;">
            <div style="display:flex;justify-content:space-between;">
              <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:190px;">${item.label}</span>
              <span>${pct}%</span>
            </div>
            <div style="height:4px;background:rgba(255,255,255,0.1);border-radius:2px;overflow:hidden;">
              <div style="width:${pct}%;height:100%;background:${barColor};"></div>
            </div>
          </div>
        `;
      })
      .join("");
  }

  function connect(): void {
    try {
      ws = new WebSocket(wsUrl);
      ws.onopen = () => setStatus(true, "Connected");
      ws.onclose = () => {
        setStatus(false, "Reconnecting...");
        inFlight = false;
        setTimeout(connect, 2000);
      };
      ws.onerror = () => {
        setStatus(false, "Error");
      };
      ws.onmessage = evt => {
        inFlight = false;
        try {
          const pred = JSON.parse(String(evt.data)) as RlInferenceResponse;
          const scene = globalScene;
          if (!scene || paused) {
            return;
          }
          const phase = scene.phaseManager?.getCurrentPhase();
          const wave = scene.currentBattle?.waveIndex ?? 1;
          renderPrediction(wave, phase?.phaseName ?? "-", pred);

          setTimeout(() => {
            if (!paused && globalScene) {
              executeAction(globalScene, pred.action);
              lastDecisionKey = "";
            }
          }, delayMs);
        } catch (err) {
          console.error("[RL Bridge] Inference parse error:", err);
        }
      };
    } catch {
      setTimeout(connect, 2000);
    }
  }

  if (usePlannerMode) {
    setStatus(true, "Planner Ready");
  } else {
    connect();
  }

  // Poll BattleScene at 200ms intervals for decision phases
  window.setInterval(() => {
    const scene = globalScene;
    if (!scene || !scene.phaseManager || paused || inFlight) {
      return;
    }
    if (!usePlannerMode && !connected) {
      return;
    }

    const phase = scene.phaseManager.getCurrentPhase();
    if (!phase) {
      return;
    }

    const wave = scene.currentBattle?.waveIndex ?? 1;
    let waveChanged = false;
    if (wave !== lastWave) {
      lastWave = wave;
      battleSteps = 0;
      shopPurchasesThisWave = 0;
      bannedTurn1Actions.clear();
      turn1ActionTaken = null;
      waveChanged = true;
    }

    if (accountSyncEnabled && scene.gameData && !accountSyncedOnBoot) {
      accountSyncedOnBoot = true;
      void syncAccountWithDisk(scene, true);
    }

    // Optional Auto-Gacha & Auto-Candy in browser mode: spend vouchers + candies automatically & display meta stats
    if (autoGachaEnabled && scene.gameData) {
      const report = runAutoGacha(scene, gachaMachine);
      gachaMetaEl.textContent = `Gacha (${gachaMachine}): Eggs ${report.eggsInIncubator} | Vouchers ${report.vouchersRemaining} | Pool ${report.unlockedStarters} (${report.unlockedEggMoves} EM)`;
      if (report.eggsPulled > 0 || report.passivesUnlocked > 0 || report.costReductionsBought > 0 || waveChanged) {
        scene.gameData.saveSystem?.().catch?.(() => {});
        void syncAccountWithDisk(scene, false);
      }
    } else if (scene.gameData) {
      const stats = countMetaStats(scene);
      gachaMetaEl.textContent = `Eggs: ${stats.eggsInIncubator} | Vouchers: ${stats.vouchersRemaining} | Pool: ${stats.unlockedStarters}`;
      if (waveChanged) {
        void syncAccountWithDisk(scene, false);
      }
    }

    const phaseName = phase.phaseName;
    const uiMode = scene.ui?.mode;

    // Auto-pick best eligible Pokemon when a shop/reward item opens the PARTY menu (Potion/Revive/Candy/Held Item)
    if (phaseName === "SelectModifierPhase" && uiMode === UiMode.PARTY) {
      const partyHandler = scene.ui.handlers[UiMode.PARTY] as any;
      const party = scene.getPlayerParty?.() ?? [];
      const filter = partyHandler?.selectFilter ?? partyHandler?.pokemonFilter;
      const bestIdx = pickBestPartyTargetForItem(party, filter);
      if (bestIdx >= 0 && typeof partyHandler?.selectCallback === "function") {
        const cb = partyHandler.selectCallback;
        partyHandler.selectCallback = null;
        const partyUiMode = partyHandler?.partyUiMode;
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
        return;
      }
      if (typeof partyHandler?.selectCallback === "function") {
        const cb = partyHandler.selectCallback;
        partyHandler.selectCallback = null;
        cb(6, PartyOption.CANCEL);
        return;
      }
      if (partyHandler?.partyUiMode !== PartyUiMode.FAINT_SWITCH) {
        scene.ui?.processInput(Button.CANCEL);
        return;
      }
    }

    // Advance confirmation / option / message popups inside SelectModifierPhase (e.g. item applied / Rare Candy / Voucher)
    if (
      phaseName === "SelectModifierPhase"
      && (uiMode === UiMode.CONFIRM || uiMode === UiMode.OPTION_SELECT || uiMode === UiMode.MESSAGE)
    ) {
      scene.ui?.processInput(Button.ACTION);
      return;
    }

    // v3: Smart Shop Engine handles SelectModifierPhase directly in browser too!
    if (phaseName === "SelectModifierPhase" && uiMode === UiMode.MODIFIER_SELECT) {
      const rewardOptions = (phase as any).typeOptions ?? [];
      const modHandler = scene.ui?.handlers?.[UiMode.MODIFIER_SELECT] as any;
      const hasCallback =
        typeof modHandler?.onActionInput === "function" || typeof modHandler?.modifierSelectCallback === "function";
      if (!hasCallback || rewardOptions.length === 0) {
        return;
      }
      const key = `${wave}:SelectModifierPhase:${shopPurchasesThisWave}:${scene.money ?? 0}`;
      if (key !== lastDecisionKey) {
        lastDecisionKey = key;
        const pick = pickSmartShopAction(scene, rewardOptions, shopPurchasesThisWave, 2);
        if (
          pick.shopIndex !== undefined
          || (pick.action >= ACTION_RANGES.SHOP_START && pick.action < ACTION_RANGES.REROLL)
        ) {
          shopPurchasesThisWave++;
        }
        metaEl.textContent = `Wave: ${wave} | ${pick.label}`;
        setTimeout(() => {
          if (!paused && globalScene) {
            executeSmartShopDecision(globalScene, pick);
            lastDecisionKey = "";
          }
        }, delayMs);
      }
      return;
    }

    // v3: Auto-decline CheckSwitchPhase in browser (matches BattleStyle.SET training)
    if (phaseName === "CheckSwitchPhase" && uiMode === UiMode.CONFIRM) {
      executeAction(scene, ACTION_RANGES.NO_SWITCH);
      return;
    }

    // Auto-handle post-capture prompts (full party 6/6 release replacement, nickname confirm, IVs / Pokedex messages)
    if (phaseName === "AttemptCapturePhase") {
      if (uiMode === UiMode.PARTY) {
        const partyHandler = scene.ui.handlers[UiMode.PARTY] as any;
        const party = scene.getPlayerParty?.() ?? [];
        const releaseIdx = pickWeakestPartySlotToRelease(party);
        if (typeof partyHandler?.selectCallback === "function") {
          const cb = partyHandler.selectCallback;
          partyHandler.selectCallback = null;
          cb(releaseIdx, PartyOption.RELEASE);
          return;
        }
      }
      if (uiMode === UiMode.OPTION_SELECT || uiMode === UiMode.CONFIRM) {
        const party = scene.getPlayerParty?.() ?? [];
        // If party is full (6/6), accept replacing the weakest member; otherwise skip nickname
        scene.ui?.processInput(party.length >= 6 ? Button.ACTION : Button.CANCEL);
        return;
      }
      if (uiMode === UiMode.MESSAGE) {
        scene.ui?.processInput(Button.ACTION);
        return;
      }
    }

    // Smart Wave Retry in Browser when Enable Retries opens GameOverPhase CONFIRM:
    // Ban the Turn-1 action that led to the wipe so the retry explores a different seeded RNG line!
    if (phaseName === "GameOverPhase" && uiMode === UiMode.CONFIRM) {
      if (turn1ActionTaken !== null) {
        bannedTurn1Actions.add(turn1ActionTaken);
        turn1ActionTaken = null;
      }
      scene.ui?.processInput(Button.ACTION);
      return;
    }

    if (phaseName === "SelectBiomePhase" && uiMode === UiMode.OPTION_SELECT) {
      const optHandler = scene.ui.handlers[UiMode.OPTION_SELECT] as any;
      const options = optHandler?.config?.options as Array<{ label?: string; handler?: () => boolean }> | undefined;
      if (Array.isArray(options) && options.length > 0) {
        const bestBiomeIdx = pickBestBiomeOptionIndex(scene, options);
        const chosen = options[bestBiomeIdx];
        if (typeof chosen?.handler === "function") {
          chosen.handler();
          return;
        }
      }
    }

    // Auto-advance egg hatching / evolution / biome / mystery encounter prompts when RL is active
    if (
      phaseName === "EggHatchPhase"
      || phaseName === "EggLapsePhase"
      || phaseName === "EggSummaryPhase"
      || phaseName === "EvolutionPhase"
      || phaseName === "EndEvolutionPhase"
      || phaseName === "SelectBiomePhase"
    ) {
      scene.ui?.processInput(Button.ACTION);
      return;
    }

    if (!DECISION_PHASES.has(phaseName) && (uiMode === UiMode.OPTION_SELECT || uiMode === UiMode.CONFIRM)) {
      scene.ui?.processInput(Button.ACTION);
      return;
    }

    // Auto-confirm TARGET_SELECT in Double Battles (e.g. spread moves like Bulldoze / Earthquake / Astral Barrage)
    if (uiMode === UiMode.TARGET_SELECT) {
      scene.ui?.processInput(Button.ACTION);
      return;
    }

    // Auto-advance simple message prompts when RL is active
    if (uiMode === UiMode.MESSAGE) {
      const msgHandler = scene.ui.handlers[UiMode.MESSAGE] as any;
      if (msgHandler?.pendingPrompt || msgHandler?.awaitingActionInput || msgHandler?.prompt?.visible) {
        scene.ui.processInput(Button.ACTION);
        return;
      }
    }

    if (!DECISION_PHASES.has(phaseName)) {
      return;
    }

    // Wait until UI actually entered the interactive mode for this phase
    if (phaseName === "CommandPhase" && uiMode !== UiMode.COMMAND && uiMode !== UiMode.FIGHT) {
      return;
    }
    if (phaseName === "SwitchPhase" && uiMode !== UiMode.PARTY) {
      return;
    }
    if (phaseName === "CheckSwitchPhase" && uiMode !== UiMode.CONFIRM) {
      return;
    }
    if (phaseName === "SelectModifierPhase" && uiMode !== UiMode.MODIFIER_SELECT) {
      return;
    }
    if (phaseName === "LearnMovePhase" && uiMode !== UiMode.CONFIRM && uiMode !== UiMode.SUMMARY) {
      return;
    }

    const fieldIndex = (phase as any).getFieldIndex?.() ?? (phase as any).fieldIndex ?? 0;
    const key = `${wave}:${phaseName}:${fieldIndex}:${scene.currentBattle?.turn ?? 0}:${uiMode}`;
    if (key === lastDecisionKey) {
      return;
    }
    lastDecisionKey = key;

    if (phaseName === "CommandPhase") {
      battleSteps++;
    }

    const ctx: DecisionContext = {
      phaseName,
      fieldIndex,
      battleSteps,
      maxWave: 200,
    };

    if (phaseName === "SelectModifierPhase") {
      ctx.rewardOptions = (phase as any).typeOptions ?? [];
      ctx.shopOptions = scene.currentBattle
        ? getPlayerShopModifierTypeOptionsForWave(scene.currentBattle.waveIndex, scene.getWaveMoneyAmount?.(1) ?? 0)
        : [];
      ctx.rerollCost =
        typeof (phase as any).getRerollCost === "function" ? (phase as any).getRerollCost(scene.lockModifierTiers) : -1;
    } else if (phaseName === "LearnMovePhase") {
      ctx.learnMoveId = (phase as any).moveId;
      ctx.learnMovePokemon = (phase as any).getPokemon?.();
    } else if (phaseName === "SwitchPhase") {
      ctx.isModalSwitch = Boolean((phase as any).isModal);
    }

    if (usePlannerMode) {
      const isTurn1 = phaseName === "CommandPhase" && fieldIndex === 0 && turn1ActionTaken === null;
      const pred = planOptimalAction(
        scene,
        phaseName,
        fieldIndex,
        isTurn1 && bannedTurn1Actions.size > 0 ? bannedTurn1Actions : undefined,
      );
      if (isTurn1) {
        turn1ActionTaken = pred.action;
      }
      renderPrediction(wave, phaseName, pred);
      inFlight = true;
      setTimeout(() => {
        inFlight = false;
        if (!paused && globalScene) {
          executeAction(globalScene, pred.action);
          lastDecisionKey = "";
        }
      }, delayMs);
      return;
    }

    const encoded = encodeState(scene, ctx);
    if (ws && ws.readyState === WebSocket.OPEN) {
      inFlight = true;
      ws.send(
        JSON.stringify({
          obs: encoded.obs,
          action_mask: encoded.actionMask,
          action_labels: encoded.actionLabels,
        }),
      );
    }
  }, 200);
}
