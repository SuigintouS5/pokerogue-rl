"""End-to-end smoke test for PokeRogueEnv + MaskablePPO."""

from __future__ import annotations

import time
import numpy as np
from sb3_contrib import MaskablePPO
from stable_baselines3.common.vec_env import DummyVecEnv

from env import PokeRogueEnv


def main() -> None:
    print("1) Starting PokeRogueEnv headless worker...")
    env = PokeRogueEnv(max_wave=5, max_battle_steps=25)
    try:
        t0 = time.perf_counter()
        obs, info = env.reset(seed=42)
        print(f"   Reset #1 OK in {time.perf_counter() - t0:.2f}s | wave={info.get('wave')} phase={info.get('phase')}")
        mask = env.action_masks()
        print(f"   Obs keys={list(obs.keys())} | valid actions={int(mask.sum())}")

        t_step = time.perf_counter()
        steps = 20
        total_reward = 0.0
        for i in range(steps):
            valid = np.flatnonzero(env.action_masks())
            action = int(np.random.choice(valid))
            obs, reward, terminated, truncated, info = env.step(action)
            total_reward += reward
            if i < 5 or terminated or truncated:
                print(
                    f"   step {i + 1:2d}: action={action:2d} -> wave={info.get('wave')} "
                    f"phase={info.get('phase')} r={reward:+.2f} term={terminated} trunc={truncated}"
                )
            if terminated or truncated:
                break
        dt = time.perf_counter() - t_step
        print(f"   Ran {i + 1} steps in {dt:.2f}s ({(i + 1) / max(dt, 1e-6):.1f} steps/s), total_r={total_reward:+.2f}")

        t1 = time.perf_counter()
        obs2, info2 = env.reset(seed=99)
        print(f"   Reset #2 OK in {time.perf_counter() - t1:.2f}s | wave={info2.get('wave')} phase={info2.get('phase')}")

        print("2) Testing MaskablePPO MultiInputPolicy learn(64)...")
        vec_env = DummyVecEnv([lambda: env])
        model = MaskablePPO(
            "MultiInputPolicy",
            vec_env,
            n_steps=32,
            batch_size=16,
            n_epochs=2,
            device="cpu",
            verbose=1,
        )
        model.learn(total_timesteps=64)
        print("   MaskablePPO learn(64) PASSED!")
    finally:
        env.close()


if __name__ == "__main__":
    main()
