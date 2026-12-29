"""Pre-train a MaskablePPO policy via Behavioral Cloning (Teacher = Alpha-Beta Planner).

The saved checkpoint (`rl/checkpoints_bc/pokerogue_bc_init.zip`) has the exact same
MultiInputPolicy architecture as `rl/train.py` and can be fine-tuned directly with:
  python rl/train.py --resume rl/checkpoints_bc/pokerogue_bc_init.zip --timesteps 200000

Usage:
  python rl/pretrain_bc.py --demos rl/demos/planner_demos.npz --epochs 20 --out rl/checkpoints_bc/pokerogue_bc_init
"""

from __future__ import annotations

import argparse
from pathlib import Path

import gymnasium as gym
from gymnasium import spaces
import numpy as np
import torch
from sb3_contrib import MaskablePPO
from stable_baselines3.common.vec_env import DummyVecEnv

from env import ACTION_COUNT, OBS_SHAPES


class _SchemaDummyEnv(gym.Env):
    """Lightweight schema-only env matching PokeRogueEnv spaces (no Node.js worker spawned)."""

    def __init__(self) -> None:
        super().__init__()
        self.action_space = spaces.Discrete(ACTION_COUNT)
        self.observation_space = spaces.Dict(
            {
                k: spaces.Box(low=-10.0, high=10.0, shape=(dim,), dtype=np.float32)
                for k, dim in OBS_SHAPES.items()
            }
        )

    def reset(self, *, seed=None, options=None):
        super().reset(seed=seed)
        obs = {k: np.zeros(dim, dtype=np.float32) for k, dim in OBS_SHAPES.items()}
        return obs, {}

    def step(self, action):
        obs = {k: np.zeros(dim, dtype=np.float32) for k, dim in OBS_SHAPES.items()}
        return obs, 0.0, True, False, {}

    def action_masks(self) -> np.ndarray:
        mask = np.zeros(ACTION_COUNT, dtype=np.bool_)
        mask[0] = True
        return mask


def eval_split(
    model: MaskablePPO,
    obs_dict: dict[str, np.ndarray],
    masks: np.ndarray,
    actions: np.ndarray,
    indices: np.ndarray,
    batch_size: int,
    device: torch.device,
) -> tuple[float, float]:
    model.policy.eval()
    total_loss = 0.0
    total_correct = 0
    total_n = 0
    with torch.no_grad():
        for start in range(0, len(indices), batch_size):
            idx = indices[start : start + batch_size]
            obs_t = {k: torch.as_tensor(v[idx], dtype=torch.float32, device=device) for k, v in obs_dict.items()}
            mask_np = masks[idx]
            act_t = torch.as_tensor(actions[idx], dtype=torch.long, device=device)

            dist = model.policy.get_distribution(obs_t, action_masks=mask_np)
            loss = -dist.log_prob(act_t).mean()
            preds = dist.get_actions(deterministic=True)

            bs = len(idx)
            total_loss += float(loss.item()) * bs
            total_correct += int((preds == act_t).sum().item())
            total_n += bs

    return total_loss / max(1, total_n), total_correct / max(1, total_n)


def main() -> None:
    parser = argparse.ArgumentParser(description="Pre-train MaskablePPO via Behavioral Cloning from Planner demos")
    parser.add_argument("--demos", type=str, default="rl/demos/planner_demos.npz", help="Path to planner_demos.npz")
    parser.add_argument("--epochs", type=int, default=20, help="Number of supervised BC epochs")
    parser.add_argument("--batch-size", type=int, default=128, help="Minibatch size")
    parser.add_argument("--lr", type=float, default=1e-3, help="AdamW learning rate")
    parser.add_argument("--weight-decay", type=float, default=1e-4, help="AdamW weight decay")
    parser.add_argument("--device", type=str, default="auto", help="PyTorch device (auto, cpu, cuda)")
    parser.add_argument("--out", type=str, default="rl/checkpoints_bc/pokerogue_bc_init", help="Output model path (without .zip)")
    args = parser.parse_args()

    demo_path = Path(args.demos)
    if not demo_path.exists():
        raise FileNotFoundError(f"Demo file not found: {demo_path}. Run rl/collect_demos.py first.")

    data = np.load(demo_path)
    obs_dict = {k: np.asarray(data[f"obs_{k}"], dtype=np.float32) for k in OBS_SHAPES}
    masks = np.asarray(data["action_masks"], dtype=np.bool_)
    actions = np.asarray(data["actions"], dtype=np.int64)
    n_samples = len(actions)
    print(f"Loaded {n_samples} Planner demonstrations from {demo_path}")

    rng = np.random.default_rng(42)
    perm = rng.permutation(n_samples)
    val_size = max(1, int(n_samples * 0.1)) if n_samples >= 20 else 0
    val_idx = perm[:val_size]
    train_idx = perm[val_size:] if val_size > 0 else perm

    dummy_vec_env = DummyVecEnv([_SchemaDummyEnv])
    model = MaskablePPO(
        "MultiInputPolicy",
        dummy_vec_env,
        policy_kwargs={"net_arch": {"pi": [256, 256], "vf": [256, 256]}},
        device=args.device,
        verbose=0,
    )
    device = model.device
    optimizer = torch.optim.AdamW(model.policy.parameters(), lr=args.lr, weight_decay=args.weight_decay)

    print(f"Training BC policy on {device} (train={len(train_idx)}, val={len(val_idx)}, epochs={args.epochs}) ...")
    for epoch in range(1, args.epochs + 1):
        model.policy.train()
        epoch_perm = rng.permutation(train_idx)
        running_loss = 0.0
        running_correct = 0
        running_n = 0

        for start in range(0, len(epoch_perm), args.batch_size):
            idx = epoch_perm[start : start + args.batch_size]
            obs_t = {k: torch.as_tensor(v[idx], dtype=torch.float32, device=device) for k, v in obs_dict.items()}
            mask_np = masks[idx]
            act_t = torch.as_tensor(actions[idx], dtype=torch.long, device=device)

            optimizer.zero_grad()
            dist = model.policy.get_distribution(obs_t, action_masks=mask_np)
            loss = -dist.log_prob(act_t).mean()
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.policy.parameters(), 1.0)
            optimizer.step()

            with torch.no_grad():
                preds = dist.get_actions(deterministic=True)
                running_correct += int((preds == act_t).sum().item())
            bs = len(idx)
            running_loss += float(loss.item()) * bs
            running_n += bs

        train_loss = running_loss / max(1, running_n)
        train_acc = 100.0 * running_correct / max(1, running_n)
        if len(val_idx) > 0:
            val_loss, val_acc = eval_split(model, obs_dict, masks, actions, val_idx, args.batch_size, device)
            print(
                f"  Epoch {epoch:2d}/{args.epochs} | train_loss={train_loss:.4f} acc={train_acc:5.1f}% | "
                f"val_loss={val_loss:.4f} acc={val_acc * 100:5.1f}%"
            )
        else:
            print(f"  Epoch {epoch:2d}/{args.epochs} | train_loss={train_loss:.4f} acc={train_acc:5.1f}%")

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    model.save(str(out_path))
    print(f"\nSaved BC-initialized MaskablePPO checkpoint to {out_path}.zip")
    print(f"Next step: rl\\.venv\\Scripts\\python.exe rl\\train.py --resume {out_path}.zip --timesteps 200000")


if __name__ == "__main__":
    main()
