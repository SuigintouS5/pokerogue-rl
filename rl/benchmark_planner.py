"""Benchmark the Tactical Lookahead Planner on Classic Mode (up to Wave 200)."""

from __future__ import annotations

import argparse
import time
from env import DEFAULT_STARTERS, PokeRogueEnv


def main() -> None:
    parser = argparse.ArgumentParser(description="Benchmark Tactical Lookahead Planner")
    parser.add_argument("--episodes", type=int, default=3)
    parser.add_argument("--max-wave", type=int, default=200)
    parser.add_argument("--auto-gacha", action="store_true")
    parser.add_argument("--verbose", action="store_true")
    args = parser.parse_args()

    env = PokeRogueEnv(
        starters=DEFAULT_STARTERS,
        max_wave=args.max_wave,
        max_battle_steps=80,
        auto_gacha=args.auto_gacha,
    )
    waves: list[int] = []
    try:
        for ep in range(args.episodes):
            t0 = time.perf_counter()
            obs, info = env.reset(seed=1000 + ep)
            steps = 0
            best_w = 1
            while True:
                res = env._rpc({"cmd": "planner_step"})
                steps += 1
                info = res.get("info", {})
                w = int(info.get("wave", 1))
                if args.verbose and (w >= 4 or steps <= 5):
                    p0 = res["obs"]["player_active"][1]
                    e0 = res["obs"]["enemy_active"][1]
                    print(
                        f"    s={steps:3d} W{w:2d} {str(info.get('phase')):18s} "
                        f"p0={p0:.2f} e0={e0:.2f} alive={info.get('party_alive')}/{info.get('party_count')} "
                        f"labels={list((info.get('action_labels') or {}).values())[:4]}"
                    )
                if w > best_w:
                    best_w = w
                    if best_w % 10 == 0 or best_w in (8, 25, 55, 95, 145, 195, 200):
                        print(
                            f"  [Ep {ep + 1}] Reached Wave {best_w:3d} "
                            f"(steps={steps}, alive={info.get('party_alive')}/{info.get('party_count')}, "
                            f"money={info.get('money')}₽, {time.perf_counter() - t0:.1f}s)"
                        )
                if res.get("terminated") or res.get("truncated"):
                    dt = time.perf_counter() - t0
                    waves.append(best_w)
                    print(
                        f"==> Ep {ep + 1} DONE: Wave {best_w} | won={info.get('won')} | "
                        f"phase={info.get('phase')} | steps={steps} ({steps / max(dt, 1e-6):.1f} steps/s) | {dt:.1f}s"
                    )
                    break
        print(f"\nSUMMARY ({args.episodes} eps): waves={waves} | mean={sum(waves)/len(waves):.1f} | best={max(waves)}")
    finally:
        env.close()


if __name__ == "__main__":
    main()
