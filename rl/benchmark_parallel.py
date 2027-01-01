"""Run N Classic Planner benchmark episodes in parallel across multiple headless workers.

Usage:
  python -u rl/benchmark_parallel.py --episodes 20 --workers 4 --max-wave 200 --retries 5
"""

from __future__ import annotations

import argparse
import multiprocessing as mp
import statistics
import time
from typing import Any

from env import DEFAULT_ACCOUNT_PATH, DEFAULT_STARTERS, PokeRogueEnv


def _worker_run(
    worker_id: int,
    seeds: list[int],
    max_wave: int,
    max_retries: int,
    auto_gacha: bool,
    account_path: str | None,
    result_queue: mp.Queue,
) -> None:
    if worker_id > 0:
        time.sleep(worker_id * 3.0)

    env = PokeRogueEnv(
        starters=DEFAULT_STARTERS,
        max_wave=max_wave,
        max_battle_steps=140,
        max_retries=max_retries,
        auto_gacha=auto_gacha,
        meta_save_path=account_path,
    )
    try:
        for seed in seeds:
            t0 = time.perf_counter()
            obs, info = env.reset(seed=seed)
            steps = 0
            best_w = 1
            while True:
                res = env._rpc({"cmd": "planner_step"})
                steps += 1
                info = res.get("info", {})
                w = int(info.get("wave", 1))
                if w > best_w:
                    best_w = w
                if res.get("terminated") or res.get("truncated"):
                    dt = time.perf_counter() - t0
                    result_queue.put(
                        {
                            "worker": worker_id,
                            "seed": seed,
                            "wave": best_w,
                            "won": bool(info.get("won", False)),
                            "phase": str(info.get("phase", "")),
                            "steps": steps,
                            "dt": dt,
                        }
                    )
                    break
    except Exception as exc:
        result_queue.put({"worker": worker_id, "error": str(exc)})
    finally:
        env.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Parallel 20-run Classic Planner Benchmark")
    parser.add_argument("--episodes", type=int, default=20)
    parser.add_argument("--workers", type=int, default=4)
    parser.add_argument("--seed-start", type=int, default=2000)
    parser.add_argument("--max-wave", type=int, default=200)
    parser.add_argument("--retries", type=int, default=5)
    parser.add_argument("--auto-gacha", action="store_true", default=True)
    parser.add_argument("--no-auto-gacha", action="store_false", dest="auto_gacha")
    parser.add_argument("--account-path", type=str, default=str(DEFAULT_ACCOUNT_PATH))
    parser.add_argument("--no-account", action="store_true")
    args = parser.parse_args()

    account_path = None if args.no_account else args.account_path
    all_seeds = [args.seed_start + i for i in range(args.episodes)]
    n_workers = max(1, min(args.workers, args.episodes))
    shards = [all_seeds[i::n_workers] for i in range(n_workers)]

    ctx = mp.get_context("spawn")
    result_queue: mp.Queue = ctx.Queue()
    procs: list[mp.Process] = []

    t_global = time.perf_counter()
    print(
        f"Launching {args.episodes} runs across {n_workers} parallel workers "
        f"(seeds {all_seeds[0]}..{all_seeds[-1]}, max_wave={args.max_wave}, retries={args.retries}) ...",
        flush=True,
    )

    for wid, shard in enumerate(shards):
        p = ctx.Process(
            target=_worker_run,
            args=(wid, shard, args.max_wave, args.retries, args.auto_gacha, account_path, result_queue),
        )
        p.start()
        procs.append(p)

    results: list[dict[str, Any]] = []
    errors: list[str] = []
    finished = 0

    while finished < args.episodes and any(p.is_alive() for p in procs):
        try:
            item = result_queue.get(timeout=1.0)
        except Exception:
            continue
        if "error" in item:
            errors.append(f"Worker {item['worker']}: {item['error']}")
            print(f"  [ERROR] Worker {item['worker']}: {item['error']}", flush=True)
            continue
        results.append(item)
        finished += 1
        print(
            f"  [{finished:2d}/{args.episodes} | W{item['worker']} Seed {item['seed']}] "
            f"Wave {item['wave']:3d} | won={item['won']} | {item['phase']} | "
            f"steps={item['steps']} ({item['steps'] / max(item['dt'], 1e-6):.1f} steps/s) | {item['dt']:.1f}s",
            flush=True,
        )

    for p in procs:
        p.join(timeout=10.0)
        if p.is_alive():
            p.terminate()

    if not results:
        print("No completed runs!", flush=True)
        return

    results.sort(key=lambda r: r["seed"])
    waves = [r["wave"] for r in results]
    wins = sum(1 for r in results if r["won"])
    n = len(waves)
    pct = lambda thresh: 100.0 * sum(1 for w in waves if w >= thresh) / n
    total_dt = time.perf_counter() - t_global

    print("\n" + "=" * 72, flush=True)
    print(f"PARALLEL BENCHMARK SUMMARY ({n}/{args.episodes} runs, {n_workers} workers, {total_dt:.1f}s wall time)", flush=True)
    print(f"  Waves           : {waves}", flush=True)
    print(
        f"  Min / Med / Mean / Max : {min(waves)} / {statistics.median(waves):.1f} / "
        f"{sum(waves) / n:.1f} / {max(waves)}  |  Wins (W200): {wins}/{n}",
        flush=True,
    )
    print(
        f"  Milestones      : >=W100: {pct(100):.0f}% | >=W120: {pct(120):.0f}% | "
        f">=W145: {pct(145):.0f}% | >=W165: {pct(165):.0f}% | >=W190: {pct(190):.0f}% | W200: {pct(200):.0f}%",
        flush=True,
    )
    if errors:
        print(f"  Worker Errors   : {len(errors)}", flush=True)
    print("=" * 72, flush=True)


if __name__ == "__main__":
    main()
