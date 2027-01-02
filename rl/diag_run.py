"""Reusable PokéRogue Classic diagnostic runner for inspecting losing runs cleanly.

Usage examples:
  # Run specific SPECIES:SEED pairs (fresh session per run):
  python rl/diag_run.py RAYQUAZA:2018 GIRATINA:2018 GIRATINA:2020 LANDORUS:2019

  # Load losing runs from a benchmark JSONL file, optionally filtered by species:
  python rl/diag_run.py --from-jsonl <path.jsonl> --species BLACEPHALON,ZERAORA

  # Keep more waves of cash/shop timeline (default 15):
  python rl/diag_run.py RAYQUAZA:2018 --timeline-waves 20 --out diag_report.txt
"""

from __future__ import annotations

import argparse
import concurrent.futures
import json
import os
import re
import sys
import time
from collections import defaultdict
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from rl.env.pokerogue_env import DEFAULT_ACCOUNT_PATH, DEFAULT_STARTERS, PokeRogueEnv  # noqa: E402


def load_species_map() -> dict[str, int]:
    """Parse SpeciesId enum (explicit and auto-incremented entries) from src/enums/species-id.ts."""
    enum_path = REPO_ROOT / "src" / "enums" / "species-id.ts"
    mapping: dict[str, int] = {}
    pat = re.compile(r"^\s*([A-Z0-9_]+)\s*(?:=\s*(\d+))?\s*,")
    in_enum = False
    cur_id = 0
    for line in enum_path.read_text(encoding="utf-8").splitlines():
        if "export enum SpeciesId" in line:
            in_enum = True
            continue
        if not in_enum:
            continue
        if line.strip().startswith("}"):
            break
        m = pat.match(line)
        if m:
            name = m.group(1)
            if m.group(2) is not None:
                cur_id = int(m.group(2))
            mapping[name] = cur_id
            cur_id += 1
    return mapping


def fmt_mon_field(mon: dict[str, Any], is_enemy: bool = False) -> str:
    parts = [f"S{mon['slot']}:{mon['name']}({mon['pct']}%)"]
    if is_enemy and mon.get("bossBars", 0) > 0:
        parts.append(f"bars={mon['bossSegIdx']}/{mon['bossBars']}")
    if mon.get("status"):
        parts.append(str(mon["status"]))
    stages = mon.get("stages")
    if stages:
        st_str = ",".join(f"{k}{v:+d}" for k, v in stages.items())
        parts.append(f"[{st_str}]")
    return " ".join(parts)


def diagnose_one(
    species_name: str,
    species_id: int,
    seed: int,
    timeline_waves: int = 15,
    max_wave: int = 200,
    max_steps: int = 6000,
    max_retries: int = 5,
    include_wins: bool = False,
) -> tuple[dict[str, Any], str]:
    t0 = time.monotonic()
    # Match benchmark_parallel.py: RL_LEAD_SPECIES tells buildStartersFromUnlockedPool which carry to lead with
    os.environ["RL_LEAD_SPECIES"] = species_name
    env = PokeRogueEnv(
        starters=DEFAULT_STARTERS,
        max_wave=max_wave,
        max_battle_steps=140,
        max_retries=max_retries,
        auto_gacha=False,
        meta_save_path=DEFAULT_ACCOUNT_PATH,
    )

    wave_timeline: dict[int, dict[str, Any]] = {}
    wave_turns: dict[int, list[str]] = defaultdict(list)
    party_summary: list[dict[str, Any]] = []
    final_info: dict[str, Any] = {}
    won = False
    truncated = False

    try:
        _, info = env.reset(seed=seed, options={"debug_trace": True})
        final_info = info
        for step_idx in range(max_steps):
            res = env._rpc({"cmd": "planner_step"})
            info = res.get("info", {})
            final_info = info
            dbg = info.get("debug") or {}
            pre_wave = int(dbg.get("wave", info.get("wave", 1)))
            post_wave = int(info.get("wave", pre_wave))
            pre_money = int(dbg.get("money", info.get("money", 0)))
            post_money = int(info.get("money", pre_money))
            chosen = int(info.get("chosen_action", -1))

            # Track per-wave cash, shop events, balls, alive count
            wt = wave_timeline.setdefault(
                pre_wave,
                {
                    "wave": pre_wave,
                    "money_start": pre_money,
                    "money_end": post_money,
                    "alive_end": info.get("party_alive", 0),
                    "party_count": info.get("party_count", 0),
                    "shops": [],
                    "balls": 0,
                    "turns": 0,
                },
            )
            wt["money_end"] = post_money
            wt["alive_end"] = info.get("party_alive", wt["alive_end"])
            wt["party_count"] = info.get("party_count", wt["party_count"])
            wt["turns"] += 1
            if 14 <= chosen <= 23:
                wt["balls"] += 1

            for ev in dbg.get("shopEvents") or []:
                ev_wave = int(ev.get("wave", pre_wave))
                ewt = wave_timeline.setdefault(
                    ev_wave,
                    {
                        "wave": ev_wave,
                        "money_start": int(ev.get("money", pre_money)),
                        "money_end": post_money,
                        "alive_end": info.get("party_alive", 0),
                        "party_count": info.get("party_count", 0),
                        "shops": [],
                        "balls": 0,
                        "turns": 0,
                    },
                )
                ewt["shops"].append(str(ev.get("label", "?")))

            # Record detailed turn line for this wave
            p_str = " | ".join(fmt_mon_field(m, False) for m in (dbg.get("playerField") or []))
            e_str = " | ".join(fmt_mon_field(m, True) for m in (dbg.get("enemyField") or []))
            top_actions = dbg.get("topActions") or []
            top_str = " ; ".join(
                f"#{i + 1} {a.get('label', '?')} ({a.get('score', '?')})"
                for i, a in enumerate(top_actions[:3])
            )
            phase = dbg.get("phase", "?")
            fidx = dbg.get("fieldIndex", 0)
            turn = dbg.get("turn", 0)
            line = (
                f"  s={step_idx:<4d} T{turn:<2d} {phase}[slot={fidx}] "
                f"P=[{p_str}] vs E=[{e_str}]\n"
                f"         -> act={chosen} | {top_str}"
            )
            wave_turns[pre_wave].append(line)

            # Prune old detailed turn logs to keep memory tiny (keep last 3 waves)
            if len(wave_turns) > 4:
                oldest = min(wave_turns.keys())
                if oldest < post_wave - 2:
                    del wave_turns[oldest]

            if dbg.get("partySummary"):
                party_summary = dbg["partySummary"]

            if res.get("terminated") or res.get("truncated"):
                won = bool(info.get("won", False))
                truncated = bool(res.get("truncated", False))
                break
    finally:
        env.close()

    elapsed = time.monotonic() - t0
    final_wave = int(final_info.get("wave", 0))
    status = "WIN" if won else ("TRUNC" if truncated else "LOSS")
    summary = {
        "species": species_name,
        "species_id": species_id,
        "seed": seed,
        "wave": final_wave,
        "won": won,
        "truncated": truncated,
        "money": int(final_info.get("money", 0)),
        "alive": int(final_info.get("party_alive", 0)),
        "party_count": int(final_info.get("party_count", 0)),
        "elapsed_s": round(elapsed, 1),
    }

    lines: list[str] = []
    lines.append("=" * 90)
    lines.append(
        f"[{status}] {species_name} (id={species_id}) seed={seed} -> W{final_wave} | "
        f"$={summary['money']} | alive={summary['alive']}/{summary['party_count']} | {elapsed:.1f}s"
    )
    if not won or include_wins:
        # 1. Cash & Shop timeline for last N waves
        sorted_waves = sorted(wave_timeline.keys())
        tail_waves = sorted_waves[-timeline_waves:]
        lines.append(f"\n--- Timeline (last {len(tail_waves)} waves) ---")
        for w in tail_waves:
            wt = wave_timeline[w]
            delta = wt["money_end"] - wt["money_start"]
            shop_txt = ", ".join(wt["shops"][:8])
            if len(wt["shops"]) > 8:
                shop_txt += f" (+{len(wt['shops']) - 8} more)"
            ball_txt = f" balls={wt['balls']}" if wt["balls"] else ""
            lines.append(
                f"  W{w:<3d} | ${wt['money_start']:<6d}->${wt['money_end']:<6d} ({delta:+7d}) | "
                f"alive={wt['alive_end']}/{wt['party_count']} turns={wt['turns']:<2d}{ball_txt} | {shop_txt}"
            )

        # 2. Party Build Snapshot at Loss
        if party_summary:
            lines.append("\n--- Party Snapshot at Loss ---")
            for idx, m in enumerate(party_summary):
                moves_txt = ", ".join(m.get("moves") or [])
                items_txt = ", ".join(m.get("items") or [])
                lines.append(
                    f"  [{idx}] {m['name']} Lv.{m['lvl']} (form={m['form']}) "
                    f"HP={m['hp']}/{m['maxHp']} | {m['nature']} | {m['ability']} | "
                    f"Atk={m['atk']} SpA={m['spa']} Spe={m['spe']}"
                )
                lines.append(f"      Moves: {moves_txt}")
                if items_txt:
                    lines.append(f"      Items: {items_txt}")

        # 3. Detailed Turn Log for Final Wave (and previous wave if final wave had <= 2 turns)
        target_waves = [final_wave]
        if len(wave_turns.get(final_wave, [])) <= 2 and (final_wave - 1) in wave_turns:
            target_waves = [final_wave - 1, final_wave]
        for tw in target_waves:
            t_lines = wave_turns.get(tw, [])
            if t_lines:
                lines.append(f"\n--- Battle Log W{tw} ({len(t_lines)} decisions) ---")
                lines.extend(t_lines[-60:])

    return summary, "\n".join(lines)


def parse_targets(args: argparse.Namespace, species_map: dict[str, int]) -> list[tuple[str, int, int]]:
    targets: list[tuple[str, int, int]] = []
    if args.from_jsonl:
        allowed_species = (
            {s.strip().upper() for s in args.species.split(",") if s.strip()} if args.species else None
        )
        for line in Path(args.from_jsonl).read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            row = json.loads(line)
            if row.get("won"):
                continue
            sp = str(row["species"]).upper()
            if allowed_species and sp not in allowed_species:
                continue
            sp_id = int(row.get("species_id") or species_map[sp])
            targets.append((sp, sp_id, int(row["seed"])))

    for spec in args.runs:
        if ":" not in spec:
            raise ValueError(f"Expected SPECIES:SEED, got: {spec}")
        sp_raw, seed_raw = spec.split(":", 1)
        sp = sp_raw.strip().upper()
        if sp not in species_map:
            raise ValueError(f"Unknown species: {sp}")
        targets.append((sp, species_map[sp], int(seed_raw.strip())))
    return targets


def _run_worker(job: tuple[str, int, int, int, int, bool]) -> tuple[dict[str, Any], str]:
    sp, sp_id, seed, timeline_waves, max_retries, include_wins = job
    return diagnose_one(
        sp, sp_id, seed, timeline_waves=timeline_waves, max_retries=max_retries, include_wins=include_wins
    )


def main() -> None:
    parser = argparse.ArgumentParser(description="Diagnose losing PokéRogue Classic runs.")
    parser.add_argument("runs", nargs="*", help="SPECIES:SEED pairs (e.g. RAYQUAZA:2018 GIRATINA:2018)")
    parser.add_argument("--from-jsonl", help="Load losing runs from a benchmark JSONL file")
    parser.add_argument("--species", help="Comma-separated species filter when using --from-jsonl")
    parser.add_argument("--timeline-waves", type=int, default=15, help="Number of pre-loss waves to show")
    parser.add_argument("--max-retries", type=int, default=5, help="Smart Wave Retries (default 5 to match benchmark)")
    parser.add_argument("--include-wins", action="store_true", help="Also print timeline/party/final-wave log for WINs")
    default_workers = max(4, min(8, (os.cpu_count() or 8) // 2))
    parser.add_argument(
        "-j",
        "--workers",
        type=int,
        default=default_workers,
        help=f"Parallel worker processes (default {default_workers}; increase e.g. -j 8 for large batches)",
    )
    parser.add_argument("--out", help="Optional output file path to save the full report")
    args = parser.parse_args()

    species_map = load_species_map()
    targets = parse_targets(args, species_map)
    if not targets:
        parser.error("Provide at least one SPECIES:SEED or --from-jsonl")

    jobs = [(sp, sp_id, seed, args.timeline_waves, args.max_retries, args.include_wins) for sp, sp_id, seed in targets]
    all_reports: list[str] = []
    wins = 0
    num_workers = max(1, min(args.workers, len(jobs)))
    if num_workers == 1:
        for j in jobs:
            summary, report = _run_worker(j)
            if summary["won"]:
                wins += 1
            print(report, flush=True)
            all_reports.append(report)
    else:
        with concurrent.futures.ProcessPoolExecutor(max_workers=num_workers) as pool:
            futs = [pool.submit(_run_worker, j) for j in jobs]
            for fut in concurrent.futures.as_completed(futs):
                summary, report = fut.result()
                if summary["won"]:
                    wins += 1
                print(report, flush=True)
                all_reports.append(report)

    footer = f"\nSUMMARY: {wins}/{len(targets)} WIN, {len(targets) - wins}/{len(targets)} LOSS"
    print(footer, flush=True)
    all_reports.append(footer)

    if args.out:
        Path(args.out).write_text("\n".join(all_reports) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
