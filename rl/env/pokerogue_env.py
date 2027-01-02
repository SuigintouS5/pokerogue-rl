"""Gymnasium environment for PokéRogue Full Classic Run backed by a headless Node.js worker."""

from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

import gymnasium as gym
import numpy as np
from gymnasium import spaces

ACTION_COUNT = 45

OBS_SHAPES = {
    "phase": 5,
    "player_active": 80,
    "enemy_active": 128,
    "player_moves": 52,
    "party": 156,
    "shop": 144,
    "learn_move": 10,
    "global": 16,
}

# Default starter trio: Bulbasaur (1), Charmander (4), Squirtle (7)
DEFAULT_STARTERS = [1, 4, 7]

# Unified persistent local account file shared across train, benchmark, collect_demos, and browser HUD
DEFAULT_ACCOUNT_PATH = Path(__file__).resolve().parents[1] / "profile" / "account.json"


def _find_pnpm_cmd() -> str:
    """Locate pnpm executable on Windows or Linux/Kaggle."""
    found = shutil.which("pnpm")
    if found:
        return found
    if os.name == "nt":
        local_pnpm = Path.home() / "AppData" / "Local" / "pnpm" / "bin" / "pnpm.cmd"
        if local_pnpm.exists():
            return str(local_pnpm)
    return "pnpm"


class PokeRogueEnv(gym.Env):
    """Headless PokéRogue Classic RL environment with native MaskablePPO action_masks()."""

    metadata = {"render_modes": []}

    def __init__(
        self,
        repo_root: str | Path | None = None,
        starters: list[int] | None = None,
        max_wave: int = 20,
        max_battle_steps: int = 60,
        max_retries: int = 0,
        auto_gacha: bool = False,
        gacha_machine: str = "move_up",
        meta_save_path: str | Path | None = None,
        startup_timeout: float = 90.0,
    ) -> None:
        super().__init__()
        self.repo_root = Path(repo_root) if repo_root else Path(__file__).resolve().parents[2]
        self.starters = starters if starters is not None else list(DEFAULT_STARTERS)
        self.max_wave = max_wave
        self.max_battle_steps = max_battle_steps
        self.max_retries = max_retries
        self.auto_gacha = auto_gacha
        self.gacha_machine = gacha_machine
        self.meta_save_path = str(Path(meta_save_path).resolve()) if meta_save_path else None
        self.startup_timeout = startup_timeout

        self.observation_space = spaces.Dict(
            {
                key: spaces.Box(low=-2.0, high=2.0, shape=(dim,), dtype=np.float32)
                for key, dim in OBS_SHAPES.items()
            }
        )
        self.action_space = spaces.Discrete(ACTION_COUNT)

        self._proc: subprocess.Popen[str] | None = None
        self._sock: socket.socket | None = None
        self._sock_file = None
        self._current_mask = np.ones(ACTION_COUNT, dtype=bool)
        self._last_info: dict[str, Any] = {}

    def _ensure_worker(self) -> None:
        if self._proc is not None and self._proc.poll() is None and self._sock is not None:
            return
        self._close_worker()

        pnpm_cmd = _find_pnpm_cmd()
        cmd = [
            pnpm_cmd,
            "exec",
            "vitest",
            "run",
            "--config",
            "rl/bridge/rl-worker.config.ts",
            "rl/bridge/worker.runner.test.ts",
        ]

        self._proc = subprocess.Popen(
            cmd,
            cwd=str(self.repo_root),
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
        )

        port: int | None = None
        deadline = time.monotonic() + self.startup_timeout
        startup_logs: list[str] = []

        assert self._proc.stdout is not None
        while time.monotonic() < deadline:
            if self._proc.poll() is not None:
                tail = "\n".join(startup_logs[-25:])
                raise RuntimeError(f"PokéRogue worker exited early (code {self._proc.returncode}):\n{tail}")
            line = self._proc.stdout.readline()
            if not line:
                time.sleep(0.05)
                continue
            stripped = line.strip()
            startup_logs.append(stripped)
            if "RL_WORKER_READY:" in stripped:
                port_str = stripped.split("RL_WORKER_READY:", 1)[1].strip()
                port = int(port_str)
                break

        if port is None:
            self._close_worker()
            tail = "\n".join(startup_logs[-25:])
            raise TimeoutError(f"Timed out waiting for PokéRogue worker to start:\n{tail}")

        # Continuously drain worker stdout in a daemon thread so the OS pipe buffer never deadlocks
        def _drain_stdout(pipe) -> None:
            try:
                for _ in pipe:
                    pass
            except Exception:
                pass

        threading.Thread(target=_drain_stdout, args=(self._proc.stdout,), daemon=True).start()

        sock = socket.create_connection(("127.0.0.1", port), timeout=120.0)
        sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        self._sock = sock
        self._sock_file = sock.makefile("r", encoding="utf-8", newline="\n")

    def _rpc(self, payload: dict[str, Any]) -> dict[str, Any]:
        self._ensure_worker()
        assert self._sock is not None and self._sock_file is not None
        raw = (json.dumps(payload) + "\n").encode("utf-8")
        self._sock.sendall(raw)
        line = self._sock_file.readline()
        if not line:
            raise ConnectionError("PokéRogue worker closed connection unexpectedly.")
        data = json.loads(line)
        if "error" in data and "obs" not in data:
            raise RuntimeError(f"Worker error: {data['error']}")
        return data

    def _parse_obs(self, obs_dict: dict[str, list[float]]) -> dict[str, np.ndarray]:
        out: dict[str, np.ndarray] = {}
        for key, dim in OBS_SHAPES.items():
            arr = np.asarray(obs_dict.get(key, [0.0] * dim), dtype=np.float32)
            if arr.shape != (dim,):
                arr = np.resize(arr, (dim,)).astype(np.float32)
            out[key] = np.clip(arr, -2.0, 2.0)
        return out

    def action_masks(self) -> np.ndarray:
        """Return valid action mask for MaskablePPO (compatible with SubprocVecEnv)."""
        return self._current_mask.copy()

    def set_max_wave(self, max_wave: int) -> None:
        """Update curriculum wave target for subsequent episodes."""
        self.max_wave = int(max_wave)

    def reset(
        self,
        *,
        seed: int | None = None,
        options: dict[str, Any] | None = None,
    ) -> tuple[dict[str, np.ndarray], dict[str, Any]]:
        super().reset(seed=seed)
        if options and "max_wave" in options:
            self.max_wave = int(options["max_wave"])
        starters = options.get("starters", self.starters) if options else self.starters

        seed_str = str(seed) if seed is not None else str(int(self.np_random.integers(0, 2**31 - 1)))
        payload: dict[str, Any] = {
            "cmd": "reset",
            "seed": seed_str,
            "starters": list(starters),
            "max_wave": self.max_wave,
            "max_battle_steps": self.max_battle_steps,
            "max_retries": self.max_retries,
            "auto_gacha": self.auto_gacha,
            "gacha_machine": self.gacha_machine,
        }
        if self.meta_save_path:
            payload["meta_save_path"] = self.meta_save_path
        if options and options.get("debug_trace"):
            payload["debug_trace"] = True

        # Auto-recover from occasional headless worker timeouts/crashes without killing long training runs
        last_err: Exception | None = None
        res: dict[str, Any] | None = None
        for attempt in range(3):
            try:
                res = self._rpc(payload)
                break
            except Exception as err:
                last_err = err
                self._close_worker()
                payload["seed"] = str(int(self.np_random.integers(0, 2**31 - 1)))
                time.sleep(1.0)
        if res is None:
            raise RuntimeError(f"PokéRogue worker failed reset after 3 attempts: {last_err}")

        obs = self._parse_obs(res["obs"])
        mask = np.asarray(res["action_mask"], dtype=bool)
        if mask.shape != (ACTION_COUNT,) or not mask.any():
            mask = np.zeros(ACTION_COUNT, dtype=bool)
            mask[0] = True
        self._current_mask = mask
        self._last_info = res.get("info", {})
        return obs, self._last_info

    def step(self, action: int | np.integer) -> tuple[dict[str, np.ndarray], float, bool, bool, dict[str, Any]]:
        try:
            res = self._rpc({"cmd": "step", "action": int(action)})
        except Exception as err:
            # Recover gracefully by closing broken worker and truncating current episode
            self._close_worker()
            zero_obs = {key: np.zeros(dim, dtype=np.float32) for key, dim in OBS_SHAPES.items()}
            self._current_mask = np.zeros(ACTION_COUNT, dtype=bool)
            self._current_mask[0] = True
            return zero_obs, 0.0, False, True, {"wave": self._last_info.get("wave", 1), "error": str(err)}
        obs = self._parse_obs(res["obs"])
        mask = np.asarray(res["action_mask"], dtype=bool)
        if mask.shape != (ACTION_COUNT,) or not mask.any():
            mask = np.zeros(ACTION_COUNT, dtype=bool)
            mask[0] = True
        self._current_mask = mask
        reward = float(res.get("reward", 0.0))
        terminated = bool(res.get("terminated", False))
        truncated = bool(res.get("truncated", False))
        self._last_info = res.get("info", {})
        return obs, reward, terminated, truncated, self._last_info

    def _close_worker(self) -> None:
        if self._sock is not None:
            try:
                self._sock.sendall(b'{"cmd":"close"}\n')
            except OSError:
                pass
            try:
                if self._sock_file is not None:
                    self._sock_file.close()
                self._sock.close()
            except OSError:
                pass
        self._sock = None
        self._sock_file = None

        if self._proc is not None:
            try:
                self._proc.terminate()
                self._proc.wait(timeout=5)
            except Exception:
                try:
                    self._proc.kill()
                except Exception:
                    pass
        self._proc = None

    def close(self) -> None:
        self._close_worker()
        super().close()
