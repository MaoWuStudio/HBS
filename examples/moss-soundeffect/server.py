# SPDX-License-Identifier: MPL-2.0
"""Managed stdio worker and optional loopback adapter for OpenMOSS SoundEffect v2."""
import argparse
import io
import json
import os
import sys
import struct
import traceback
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

MODEL = "MOSS-SoundEffect-v2.0"
lock = threading.Lock()
pipe = None


def render(request):
    global pipe
    import numpy as np
    import soundfile
    import torch
    from moss_soundeffect_v2 import MossSoundEffectPipeline

    if pipe is None:
        if not torch.cuda.is_available() or not torch.cuda.is_bf16_supported():
            raise RuntimeError("MOSS requires a BF16-capable CUDA GPU")
        torch.set_num_threads(min(8, os.cpu_count() or 4))
        pipeline = MossSoundEffectPipeline.from_pretrained(
            str(weights), device="cpu", torch_dtype=torch.bfloat16
        )
        pipeline.engine.eval()
        pipeline.engine.dit.bfloat16()
        pipeline.engine.device = torch.device("cuda")
        pipeline.engine.vram_management_enabled = True
        pipe = pipeline
    try:
        with torch.no_grad():
            audio = pipe(prompt=request["prompt"], seconds=request["seconds"],
                         num_inference_steps=request["steps"], seed=request["seed"])
        samples = audio[0].detach().cpu().float().numpy().T
        peak = float(np.abs(samples).max())
        if not np.isfinite(samples).all() or peak == 0:
            raise ValueError("Invalid output")
        if peak > 0.98:
            samples = samples * (0.98 / peak)
        result = io.BytesIO()
        soundfile.write(result, samples, pipe.sample_rate, format="WAV", subtype="PCM_16")
        return result.getvalue()
    finally:
        pipe.engine.load_models_to_device([])
        torch.cuda.empty_cache()


class Handler(BaseHTTPRequestHandler):
    def allowed(self):
        return self.headers.get("Host") == "127.0.0.1:" + str(self.server.server_port) and not self.headers.get("Origin")

    def reply(self, data, mime):
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if not self.allowed() or self.path != "/v1/models":
            return self.send_error(404)
        catalog = {"data": [{"id": MODEL, "object": "model", "output_modalities": ["audio"]}]}
        self.reply(json.dumps(catalog).encode(), "application/json")

    def do_POST(self):
        if not self.allowed() or self.path != "/v1/audio/generations":
            return self.send_error(404)
        try:
            size = int(self.headers["Content-Length"])
            if not 0 < size <= 1024 * 1024 or self.headers.get_content_type() != "application/json":
                return self.send_error(400)
            request = json.loads(self.rfile.read(size))
            if not isinstance(request, dict):
                return self.send_error(400)
            # This adapter owns the sampler defaults. Other endpoints may reuse the model ID.
            request.setdefault("seconds", 6)
            request.setdefault("steps", 60)
            if (request["model"] != MODEL
                    or not isinstance(request["prompt"], str) or not request["prompt"].strip()
                    or type(request["seconds"]) not in (int, float)
                    or not 0.1 <= request["seconds"] <= 30
                    or round(request["seconds"], 1) != request["seconds"]
                    or request["steps"] not in (45, 60, 100)
                    or type(request["seed"]) is not int or not 0 <= request["seed"] < 2**31):
                return self.send_error(400)
        except (KeyError, TypeError, ValueError):
            return self.send_error(400)
        if not lock.acquire(blocking=False):
            return self.send_error(409)
        try:
            data = render(request)
        except Exception:
            traceback.print_exc()
            return self.send_error(500)
        finally:
            lock.release()
        self.reply(data, "audio/wav")


def serve_stdio():
    # Keep library logs separate from the length-prefixed binary result.
    out = sys.stdout.buffer
    sys.stdout = sys.stderr
    for line in sys.stdin.buffer:
        data = render(json.loads(line))
        out.write(struct.pack("<I", len(data)))
        out.write(data)
        out.flush()


if __name__ == "__main__":
    args = argparse.ArgumentParser()
    args.add_argument("--root", type=Path, default=Path(__file__).resolve().parent)
    args.add_argument("--port", type=int, default=17865)
    args.add_argument("--check", action="store_true")
    args.add_argument("--stdio", action="store_true")
    args.add_argument("--weights", type=Path)
    opts = args.parse_args()
    root = opts.root.resolve()
    weights = opts.weights or root / "models" / MODEL
    if not opts.check and not (weights / "model_index.json").is_file():
        args.error("Missing local model in " + str(weights))
    sys.path.insert(0, str(root / "OpenMOSS"))
    os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", DO_NOT_TRACK="1",
                      TORCHDYNAMO_DISABLE="1", TORCH_FORCE_WEIGHTS_ONLY_LOAD="1",
                      HF_HOME=str(root / "cache" / "hf"), NUMBA_CACHE_DIR=str(root / "cache" / "numba"))
    if opts.check:
        import torch
        import soundfile
        from moss_soundeffect_v2 import MossSoundEffectPipeline
        if not torch.cuda.is_available() or not torch.cuda.is_bf16_supported():
            args.error("CUDA with BF16 is required")
        torch.ones(1, device="cuda", dtype=torch.bfloat16).cpu()
        sys.exit(0)
    if opts.stdio:
        serve_stdio()
        sys.exit(0)
    with ThreadingHTTPServer(("127.0.0.1", opts.port), Handler) as server:
        print("MOSS ready at http://127.0.0.1:%s/v1" % server.server_port, flush=True)
        server.serve_forever()
