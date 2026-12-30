"""Benchmark the Tactical Lookahead Planner on Classic Mode (up to Wave 200).

Usage:
  python rl/benchmark_planner.py --episodes 3 --max-wave 200
  python rl/benchmark_planner.py --suite --max-wave 200
"""

from __future__ import annotations

import argparse
import time
from env import DEFAULT_ACCOUNT_PATH, DEFAULT_STARTERS, PokeRogueEnv

SUITE_SEEDS = [1000, 1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009]


def main() -> None:
    parser = argparse.ArgumentParser(description="Benchmark Tactical Lookahead Planner")
    parser.add_argument("--episodes", type=int, default=3)
    parser.add_argument("--suite", action="store_true", help="Run fixed 10-seed Classic benchmark suite (seeds 1000..1009)")
    parser.add_argument("--max-wave", type=int, default=200)
    parser.add_argument("--retries", type=int, default=3, help="Max Smart Wave Retries per wave with Tabu action memory (default: 3)")
    parser.add_argument("--auto-gacha", action="store_true", default=True)
    parser.add_argument("--no-auto-gacha", action="store_false", dest="auto_gacha")
    parser.add_argument("--account-path", type=str, default=str(DEFAULT_ACCOUNT_PATH))
    parser.add_argument("--no-account", action="store_true", help="Disable persistent account save")
    parser.add_argument("--verbose", action="store_true")
    args = parser.parse_args()

    seeds = SUITE_SEEDS if args.suite else [1000 + i for i in range(args.episodes)]
    account_path = None if args.no_account else args.account_path

    env = PokeRogueEnv(
        starters=DEFAULT_STARTERS,
        max_wave=args.max_wave,
        max_battle_steps=80,
        max_retries=args.retries,
        auto_gacha=args.auto_gacha,
        meta_save_path=account_path,
    )
    waves: list[int] = []
    steps_per_wave: list[float] = []
    total_steps = 0
    total_dt = 0.0
    wins = 0

    try:
        for idx, seed in enumerate(seeds):
            t0 = time.perf_counter()
            obs, info = env.reset(seed=seed)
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
                            f"  [Seed {seed}] Reached Wave {best_w:3d} "
                            f"(steps={steps}, alive={info.get('party_alive')}/{info.get('party_count')}, "
                            f"money={info.get('money')}₽, {time.perf_counter() - t0:.1f}s)"
                        )
                if res.get("terminated") or res.get("truncated"):
                    dt = time.perf_counter() - t0
                    waves.append(best_w)
                    steps_per_wave.append(steps / max(1, best_w))
                    total_steps += steps
                    total_dt += dt
                    if info.get("won"):
                        wins += 1
                    print(
                        f"==> [{idx + 1}/{len(seeds)} Seed {seed}] DONE: Wave {best_w:3d} | won={info.get('won')} | "
                        f"phase={info.get('phase')} | steps={steps} ({steps / max(dt, 1e-6):.1f} steps/s) | {dt:.1f}s"
                    )
                    break

        n = len(waves)
        mean_w = sum(waves) / max(1, n)
        avg_spw = sum(steps_per_wave) / max(1, n)
        pct = lambda thresh: 100.0 * sum(1 for w in waves if w >= thresh) / max(1, n)
        print("\n" + "=" * 68)
        print(f"BENCHMARK SUMMARY ({n} seeds, max_wave={args.max_wave}, auto_gacha={args.auto_gacha})")
        print(f"  Waves       : {waves}")
        print(f"  Mean / Best : {mean_w:.1f} / {max(waves)}  |  Wins: {wins}/{n}")
        print(
            f"  Milestones  : >=W10: {pct(10):.0f}% | >=W20: {pct(20):.0f}% | "
            f">=W50: {pct(50):.0f}% | >=W100: {pct(100):.0f}% | W200: {pct(200):.0f}%"
        )
        print(f"  Efficiency  : {avg_spw:.2f} steps/wave | {total_steps / max(total_dt, 1e-6):.1f} steps/s ({total_dt:.1f}s total)")
        print("=" * 68)
    finally:
        env.close()


if __name__ == "__main__":
    main()
