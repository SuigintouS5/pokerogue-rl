export const ACTION_COUNT = 45;

export const ACTION_RANGES = {
  MOVE_T0_START: 0, // 0..3: move 0..3 targeting enemy 0 (or single/AOE/self)
  MOVE_T1_START: 4, // 4..7: move 0..3 targeting enemy 1 (double battle)
  SWITCH_START: 8, // 8..13: switch to party slot 0..5
  BALL_T0_START: 14, // 14..18: throw pokeball tier 0..4 at enemy 0
  BALL_T1_START: 19, // 19..23: throw pokeball tier 0..4 at enemy 1
  RUN: 24, // 24: run from wild battle
  NO_SWITCH: 25, // 25: decline CheckSwitchPhase
  REWARD_START: 26, // 26..31: pick free reward slot 0..5
  SHOP_START: 32, // 32..37: buy shop item slot 0..5
  REROLL: 38, // 38: reroll rewards
  SKIP_SHOP: 39, // 39: skip modifier/shop phase
  LEARN_REPLACE_START: 40, // 40..43: forget move 0..3 to learn new move
  LEARN_SKIP: 44, // 44: decline learning new move
} as const;

export const OBS_SHAPES = {
  phase: 5,
  player_active: 2 * 40, // 80
  enemy_active: 2 * 64, // 128
  player_moves: 4 * 13, // 52 (v2: +est_dmg_e0, +est_dmg_e1)
  party: 6 * 26, // 156 (v2: +best_off_eff, +worst_def_eff, +needs_revive)
  shop: 12 * 12, // 144 (v2: rich 12-feature item categorization)
  learn_move: 10,
  global: 16,
} as const;

export interface RlObservation {
  phase: number[];
  player_active: number[];
  enemy_active: number[];
  player_moves: number[];
  party: number[];
  shop: number[];
  learn_move: number[];
  global: number[];
}

export interface RlResetRequest {
  cmd: "reset";
  seed?: string;
  starters?: number[];
  max_wave?: number;
  max_battle_steps?: number;
  max_retries?: number;
  auto_gacha?: boolean;
  gacha_machine?: "move_up" | "legendary_up" | "shiny_up";
  meta_save_path?: string;
  debug_trace?: boolean;
}

export interface RlStepRequest {
  cmd: "step";
  action: number;
}

export interface RlPlannerStepRequest {
  cmd: "planner_step";
}

export interface RlCloseRequest {
  cmd: "close";
}

export type RlRequest = RlResetRequest | RlStepRequest | RlPlannerStepRequest | RlCloseRequest;

export interface RlStepResponse {
  obs: RlObservation;
  action_mask: boolean[];
  reward: number;
  terminated: boolean;
  truncated: boolean;
  info: {
    wave: number;
    phase: string;
    money: number;
    party_alive: number;
    party_count: number;
    battle_steps: number;
    episode_steps: number;
    won?: boolean;
    error?: string;
    action_labels?: Record<number, string>;
    vouchers?: number;
    eggs?: number;
    unlocked_starters?: number;
    unlocked_egg_moves?: number;
    eggs_pulled?: number;
    chosen_action?: number;
    debug?: Record<string, unknown>;
  };
}

export interface RlInferenceResponse {
  action: number;
  value: number;
  top_actions: Array<{
    action: number;
    prob: number;
    score?: number;
    label: string;
  }>;
}
