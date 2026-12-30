"""Collect expert (obs, action_mask, action) demonstrations from the Alpha-Beta Tactical Planner.

Usage:
  python rl/collect_demos.py --steps 5000 --max-wave 200 --out rl/demos/planner_demos.npz
"""

from __future__ import annotations

import argparse
import time
from pathlib import Path

import numpy as np

from env import DEFAULT_ACCOUNT_PATH, DEFAULT_STARTERS, OBS_SHAPES, PokeRogueEnv


def main() -> None:
    parser = argparse.ArgumentParser(description="Collect Alpha-Beta Planner expert demonstrations for Behavioral Cloning")
    parser.add_argument("--steps", type=int, default=5000, help="Total expert transitions to collect")
    parser.add_argument("--max-wave", type=int, default=200, help="Target max wave per episode")
    parser.add_argument("--seed-start", type=int, default=2000, help="Starting RNG seed")
    parser.add_argument("--auto-gacha", action="store_true", default=True, help="Enable Auto-Gacha & Auto-Candy progression")
    parser.add_argument("--no-auto-gacha", action="store_false", dest="auto_gacha")
    parser.add_argument("--account-path", type=str, default=str(DEFAULT_ACCOUNT_PATH), help="Shared persistent account JSON")
    parser.add_argument("--no-account", action="store_true", help="Disable persistent account save")
    parser.add_argument("--out", type=str, default="rl/demos/planner_demos.npz", help="Output .npz dataset path")
    args = parser.parse_args()

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    account_path = None if args.no_account else args.account_path

    env = PokeRogueEnv(
        starters=DEFAULT_STARTERS,
        max_wave=args.max_wave,
        max_battle_steps=80,
        auto_gacha=args.auto_gacha,
        meta_save_path=account_path,
    )

    obs_buffers: dict[str, list[np.ndarray]] = {k: [] for k in OBS_SHAPES}
    masks_buf: list[np.ndarray] = []
    actions_buf: list[int] = []
    waves_buf: list[int] = []

    t0 = time.perf_counter()
    ep = 0
    collected = 0
    ep_waves: list[int] = []

    try:
        while collected < args.steps:
            seed = args.seed_start + ep
            obs, info = env.reset(seed=seed)
            mask = env.action_masks().copy()
            best_w = int(info.get("wave", 1))
            ep += 1

            while collected < args.steps:
                res = env._rpc({"cmd": "planner_step"})
                next_info = res.get("info", {})
                chosen_action = next_info.get("chosen_action")

                # Record valid (state, mask -> expert action) transition
                if chosen_action is not None:
                    act_int = int(chosen_action)
                    if 0 <= act_int < len(mask):
                        # Ensure the expert's chosen action is marked legal in the mask
                        if not mask[act_int]:
                            mask[act_int] = True
                        for k in OBS_SHAPES:
                            obs_buffers[k].append(np.asarray(obs[k], dtype=np.float32))
                        masks_buf.append(mask.astype(np.bool_))
                        actions_buf.append(act_int)
                        waves_buf.append(int(info.get("wave", 1)))
                        collected += 1

                w = int(next_info.get("wave", 1))
                if w > best_w:
                    best_w = w

                if res.get("terminated") or res.get("truncated"):
                    ep_waves.append(best_w)
                    dt = time.perf_counter() - t0
                    print(
                        f"  [Ep {ep:3d} Seed {seed}] Wave {best_w:3d} | "
                        f"collected={collected}/{args.steps} ({collected / max(dt, 1e-6):.1f} steps/s)"
                    )
                    break

                obs = {k: np.asarray(res["obs"][k], dtype=np.float32) for k in OBS_SHAPES}
                mask = np.asarray(res["action_mask"], dtype=np.bool_)
                info = next_info
    finally:
        env.close()

    if collected == 0:
        raise RuntimeError("No transitions were collected!")

    arrays: dict[str, np.ndarray] = {f"obs_{k}": np.stack(v, axis=0) for k, v in obs_buffers.items()}
    arrays["action_masks"] = np.stack(masks_buf, axis=0)
    arrays["actions"] = np.asarray(actions_buf, dtype=np.int64)
    arrays["waves"] = np.asarray(waves_buf, dtype=np.int32)

    np.savez_compressed(out_path, **arrays)
    dt = time.perf_counter() - t0
    mean_w = sum(ep_waves) / max(1, len(ep_waves))
    max_w = max(ep_waves) if ep_waves else 1
    print(
        f"\nSaved {collected} expert transitions to {out_path} "
        f"({out_path.stat().st_size / 1024:.1f} KB, {dt:.1f}s | episodes={len(ep_waves)}, mean_wave={mean_w:.1f}, max_wave={max_w})"
    )


if __name__ == "__main__":
    main()
