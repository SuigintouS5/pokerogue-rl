"""Train a MaskablePPO agent on PokéRogue Full Classic Run (CPU local or Kaggle)."""

from __future__ import annotations

import argparse
import time
from collections import deque
from pathlib import Path

import numpy as np
from sb3_contrib import MaskablePPO
from stable_baselines3.common.callbacks import BaseCallback, CheckpointCallback
from stable_baselines3.common.monitor import Monitor
from stable_baselines3.common.vec_env import DummyVecEnv, SubprocVecEnv, VecNormalize

from env import DEFAULT_ACCOUNT_PATH, DEFAULT_STARTERS, PokeRogueEnv

CURRICULUM_STAGES = [20, 50, 100, 200]


class WaveCurriculumCallback(BaseCallback):
    """Logs reached waves to TensorBoard and advances curriculum max_wave when win rate crosses threshold."""

    def __init__(
        self,
        stages: list[int] | None = None,
        promote_win_rate: float = 0.6,
        window: int = 20,
        verbose: int = 1,
    ) -> None:
        super().__init__(verbose)
        self.stages = stages or list(CURRICULUM_STAGES)
        self.stage_idx = 0
        self.promote_win_rate = promote_win_rate
        self.recent_waves: deque[int] = deque(maxlen=window)
        self.recent_wins: deque[float] = deque(maxlen=window)
        self.best_wave_ever = 1

    def _on_step(self) -> bool:
        infos = self.locals.get("infos", [])
        dones = self.locals.get("dones", [])
        for done, info in zip(dones, infos):
            if isinstance(info, dict):
                if "unlocked_starters" in info:
                    self.logger.record("pokerogue/unlocked_starters", float(info["unlocked_starters"]))
                if "unlocked_egg_moves" in info:
                    self.logger.record("pokerogue/unlocked_egg_moves", float(info["unlocked_egg_moves"]))
                if "eggs" in info:
                    self.logger.record("pokerogue/eggs_in_incubator", float(info["eggs"]))
            if done and isinstance(info, dict):
                wave = int(info.get("wave", 1))
                won = 1.0 if info.get("won", False) else 0.0
                self.recent_waves.append(wave)
                self.recent_wins.append(won)
                if wave > self.best_wave_ever:
                    self.best_wave_ever = wave

        if len(self.recent_waves) > 0:
            self.logger.record("pokerogue/mean_wave", float(np.mean(self.recent_waves)))
            self.logger.record("pokerogue/max_wave_reached", float(np.max(self.recent_waves)))
            self.logger.record("pokerogue/best_wave_ever", float(self.best_wave_ever))
            self.logger.record("pokerogue/stage_win_rate", float(np.mean(self.recent_wins)))
            self.logger.record("pokerogue/curriculum_target", float(self.stages[self.stage_idx]))

        if (
            len(self.recent_wins) == self.recent_wins.maxlen
            and float(np.mean(self.recent_wins)) >= self.promote_win_rate
            and self.stage_idx + 1 < len(self.stages)
        ):
            self.stage_idx += 1
            new_target = self.stages[self.stage_idx]
            self.recent_wins.clear()
            self.training_env.env_method("set_max_wave", new_target)
            if self.verbose:
                print(f"[Curriculum] Promoted target wave -> {new_target}!")

        return True


def make_env(
    rank: int,
    max_wave: int,
    starters: list[int],
    max_battle_steps: int,
    auto_gacha: bool,
    gacha_machine: str,
    account_path: Path | None,
):
    def _init():
        if rank > 0:
            time.sleep(rank * 2.0)
        env = PokeRogueEnv(
            starters=starters,
            max_wave=max_wave,
            max_battle_steps=max_battle_steps,
            auto_gacha=auto_gacha,
            gacha_machine=gacha_machine,
            meta_save_path=account_path,
        )
        return Monitor(env)

    return _init


def linear_schedule(initial_lr: float, min_lr_ratio: float = 0.15):
    def _schedule(progress_remaining: float) -> float:
        return initial_lr * (min_lr_ratio + (1.0 - min_lr_ratio) * progress_remaining)

    return _schedule


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Train MaskablePPO on PokéRogue")
    parser.add_argument("--timesteps", type=int, default=100_000, help="Total training timesteps")
    parser.add_argument("--n-envs", type=int, default=2, help="Number of parallel Node.js workers")
    parser.add_argument("--max-wave", type=int, default=20, help="Initial curriculum target wave")
    parser.add_argument("--max-battle-steps", type=int, default=60, help="Max turns per battle before truncation")
    parser.add_argument(
        "--starters",
        type=int,
        nargs="+",
        default=DEFAULT_STARTERS,
        help="Starter SpeciesIds (default: 1 4 7 = Bulbasaur, Charmander, Squirtle)",
    )
    parser.add_argument("--n-steps", type=int, default=512, help="Rollout steps per env per update")
    parser.add_argument("--batch-size", type=int, default=128, help="Minibatch size")
    parser.add_argument("--lr", type=float, default=3e-4, help="Initial learning rate (decays linearly to 15%%)")
    parser.add_argument("--ent-coef", type=float, default=0.015, help="Entropy coefficient for exploration")
    parser.add_argument("--device", type=str, default="auto", help="PyTorch device (auto, cpu, cuda)")
    parser.add_argument("--save-dir", type=str, default="rl/checkpoints", help="Checkpoint output directory")
    parser.add_argument("--log-dir", type=str, default="rl/logs", help="TensorBoard log directory")
    parser.add_argument("--resume", type=str, default=None, help="Path to existing .zip checkpoint to resume")
    parser.add_argument("--save-freq", type=int, default=10_000, help="Save checkpoint every N total steps")
    parser.add_argument(
        "--auto-gacha",
        action="store_true",
        default=True,
        help="Auto-pull Egg Gacha & spend Candies on the shared account (default: enabled)",
    )
    parser.add_argument(
        "--no-auto-gacha",
        action="store_false",
        dest="auto_gacha",
        help="Disable Auto-Gacha & Auto-Candy",
    )
    parser.add_argument(
        "--account-path",
        type=str,
        default=str(DEFAULT_ACCOUNT_PATH),
        help="Shared persistent account JSON file (default: rl/profile/account.json)",
    )
    parser.add_argument(
        "--no-account",
        action="store_true",
        help="Run with a fresh temporary account instead of saving to rl/profile/account.json",
    )
    parser.add_argument(
        "--gacha-machine",
        type=str,
        choices=["move_up", "legendary_up", "shiny_up"],
        default="move_up",
        help="Target gacha machine when --auto-gacha is enabled (default: move_up)",
    )
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    save_dir = Path(args.save_dir)
    save_dir.mkdir(parents=True, exist_ok=True)
    log_dir = Path(args.log_dir)
    log_dir.mkdir(parents=True, exist_ok=True)

    account_path = None if args.no_account else Path(args.account_path)
    if account_path is not None:
        print(f"Using shared persistent account: {account_path} (auto_gacha={args.auto_gacha})")

    env_fns = [
        make_env(
            i,
            args.max_wave,
            args.starters,
            args.max_battle_steps,
            args.auto_gacha,
            args.gacha_machine,
            account_path,
        )
        for i in range(args.n_envs)
    ]
    base_vec_env = SubprocVecEnv(env_fns) if args.n_envs > 1 else DummyVecEnv(env_fns)
    # Normalize rewards (keeps observations raw so serve.py needs no VecNormalize wrapper)
    vec_env = VecNormalize(base_vec_env, norm_obs=False, norm_reward=True, clip_reward=10.0)
    lr_sched = linear_schedule(args.lr)

    try:
        if args.resume:
            print(f"Resuming MaskablePPO from {args.resume} (ent_coef={args.ent_coef}, lr={args.lr}) ...")
            model = MaskablePPO.load(
                args.resume,
                env=vec_env,
                device=args.device,
                tensorboard_log=str(log_dir),
                custom_objects={"ent_coef": args.ent_coef, "learning_rate": lr_sched},
            )
            model.ent_coef = args.ent_coef
        else:
            model = MaskablePPO(
                "MultiInputPolicy",
                vec_env,
                learning_rate=lr_sched,
                n_steps=args.n_steps,
                batch_size=args.batch_size,
                gamma=0.99,
                gae_lambda=0.95,
                ent_coef=args.ent_coef,
                policy_kwargs={"net_arch": {"pi": [256, 256], "vf": [256, 256]}},
                tensorboard_log=str(log_dir),
                device=args.device,
                verbose=1,
            )

        stages = [w for w in CURRICULUM_STAGES if w >= args.max_wave] or [args.max_wave]
        callbacks = [
            CheckpointCallback(
                save_freq=max(1, args.save_freq // args.n_envs),
                save_path=str(save_dir),
                name_prefix="pokerogue_ppo",
            ),
            WaveCurriculumCallback(stages=stages),
        ]

        model.learn(total_timesteps=args.timesteps, callback=callbacks, progress_bar=False)
        final_path = save_dir / "pokerogue_ppo_latest"
        model.save(str(final_path))
        print(f"Saved final model to {final_path}.zip")
    finally:
        vec_env.close()


if __name__ == "__main__":
    main()
