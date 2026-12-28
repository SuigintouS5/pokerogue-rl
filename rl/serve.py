"""WebSocket inference server for live browser playback on http://localhost:8000/?rl=1."""

from __future__ import annotations

import argparse
import asyncio
import json
from pathlib import Path
from typing import Any

import numpy as np
import torch as th
import websockets
from sb3_contrib import MaskablePPO

from env import ACTION_COUNT, OBS_SHAPES


def _parse_obs(obs_dict: dict[str, list[float]]) -> dict[str, np.ndarray]:
    out: dict[str, np.ndarray] = {}
    for key, dim in OBS_SHAPES.items():
        arr = np.asarray(obs_dict.get(key, [0.0] * dim), dtype=np.float32)
        if arr.shape != (dim,):
            arr = np.resize(arr, (dim,)).astype(np.float32)
        out[key] = np.clip(arr, -2.0, 2.0)
    return out


class InferenceEngine:
    def __init__(self, model_path: str | None, deterministic: bool = True) -> None:
        self.deterministic = deterministic
        self.model: MaskablePPO | None = None
        if model_path and Path(model_path).exists():
            print(f"[RL Serve] Loading MaskablePPO model from {model_path} ...")
            self.model = MaskablePPO.load(model_path, device="cpu")
            print("[RL Serve] Model loaded successfully.")
        else:
            print("[RL Serve] No model checkpoint provided/found — running in RANDOM masked policy mode.")

    def predict(
        self,
        obs_raw: dict[str, list[float]],
        mask_raw: list[bool],
        action_labels: dict[str, str],
    ) -> dict[str, Any]:
        mask = np.asarray(mask_raw, dtype=bool)
        if mask.shape != (ACTION_COUNT,) or not mask.any():
            mask = np.zeros(ACTION_COUNT, dtype=bool)
            mask[0] = True

        valid_indices = np.flatnonzero(mask)

        if self.model is None:
            probs = np.zeros(ACTION_COUNT, dtype=np.float32)
            probs[valid_indices] = 1.0 / len(valid_indices)
            chosen = int(np.random.choice(valid_indices))
            value = 0.0
        else:
            obs = _parse_obs(obs_raw)
            obs_tensor, _ = self.model.policy.obs_to_tensor(obs)
            with th.no_grad():
                dist = self.model.policy.get_distribution(obs_tensor, action_masks=mask[None, :])
                probs = dist.distribution.probs.squeeze(0).cpu().numpy()
                value = float(self.model.policy.predict_values(obs_tensor).squeeze().item())
            if self.deterministic:
                chosen = int(np.argmax(probs))
            else:
                chosen = int(np.random.choice(ACTION_COUNT, p=probs / probs.sum()))

        top_k_idx = valid_indices[np.argsort(probs[valid_indices])[::-1][:3]]
        top_actions = [
            {
                "action": int(idx),
                "prob": round(float(probs[idx]), 4),
                "label": action_labels.get(str(int(idx)), f"Action {int(idx)}"),
            }
            for idx in top_k_idx
        ]

        return {
            "action": chosen,
            "value": round(value, 3),
            "top_actions": top_actions,
        }


async def run_server(host: str, port: int, engine: InferenceEngine) -> None:
    async def handler(ws):
        print("[RL Serve] Browser connected.")
        try:
            async for message in ws:
                payload = json.loads(message)
                result = engine.predict(
                    payload.get("obs", {}),
                    payload.get("action_mask", []),
                    payload.get("action_labels", {}),
                )
                await ws.send(json.dumps(result))
        except websockets.ConnectionClosed:
            print("[RL Serve] Browser disconnected.")

    print(f"[RL Serve] Listening on ws://{host}:{port} — open http://localhost:8000/?rl=1 to watch AI play!")
    async with websockets.serve(handler, host, port):
        await asyncio.Future()


def main() -> None:
    parser = argparse.ArgumentParser(description="PokéRogue RL WebSocket inference server")
    parser.add_argument("--model", type=str, default="rl/checkpoints/pokerogue_ppo_latest.zip", help="Path to .zip model")
    parser.add_argument("--host", type=str, default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--stochastic", action="store_true", help="Sample actions stochastically instead of argmax")
    args = parser.parse_args()

    engine = InferenceEngine(args.model, deterministic=not args.stochastic)
    asyncio.run(run_server(args.host, args.port, engine))


if __name__ == "__main__":
    main()
