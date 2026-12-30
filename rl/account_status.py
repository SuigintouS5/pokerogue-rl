"""Inspect or reset the unified local PokéRogue RL account (`rl/profile/account.json`).

Usage:
  python rl/account_status.py
  python rl/account_status.py --reset
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from env import DEFAULT_ACCOUNT_PATH


def main() -> None:
    parser = argparse.ArgumentParser(description="Inspect or reset the local RL account save")
    parser.add_argument("--path", type=str, default=str(DEFAULT_ACCOUNT_PATH), help="Path to account JSON")
    parser.add_argument("--reset", action="store_true", help="Delete the local account save to start fresh")
    args = parser.parse_args()

    account_path = Path(args.path)
    if args.reset:
        if account_path.exists():
            account_path.unlink()
            print(f"Reset account: deleted {account_path}")
        else:
            print(f"Account file does not exist yet: {account_path}")
        return

    if not account_path.exists():
        print(f"Account chưa khởi tạo ({account_path}). Chạy 1 ván benchmark/train hoặc mở trình duyệt để tự tạo!")
        return

    data = json.loads(account_path.read_text(encoding="utf-8"))
    dex = data.get("dexData", {})
    starters = data.get("starterData", {})
    vouchers = data.get("voucherCounts", {})
    eggs = data.get("eggs", [])

    unlocked = 0
    egg_moves = 0
    passives = 0
    cost_reds = 0
    total_candies = 0

    for sid, entry in dex.items():
        caught = (entry.get("caughtCount") or 0) + (entry.get("hatchedCount") or 0)
        caught_attr = str(entry.get("caughtAttr", "0")).rstrip("n")
        if caught > 0 or (caught_attr.isdigit() and int(caught_attr) > 0):
            unlocked += 1
            s = starters.get(sid, {})
            em = int(s.get("eggMoves") or 0)
            egg_moves += em.bit_count()
            if int(s.get("passiveAttr") or 0) & 1:
                passives += 1
            cost_reds += int(s.get("valueReduction") or 0)
            total_candies += int(s.get("candyCount") or 0)

    total_vouchers = sum(int(v or 0) for v in vouchers.values())
    print("=" * 58)
    print(f"RL LOCAL ACCOUNT: {account_path}")
    print(f"  Unlocked Starters : {unlocked}")
    print(f"  Unlocked EggMoves : {egg_moves}")
    print(f"  Unlocked Passives : {passives}")
    print(f"  Cost Reductions   : {cost_reds}")
    print(f"  Total Candies     : {total_candies}")
    print(f"  Vouchers          : {total_vouchers} ({vouchers})")
    print(f"  Eggs in Incubator : {len(eggs)}")
    print("=" * 58)


if __name__ == "__main__":
    main()
