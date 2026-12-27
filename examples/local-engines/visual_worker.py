# SPDX-License-Identifier: MPL-2.0
"""Host-only stdio protocol shared by the local image, video and mesh adapters."""
import argparse
import json
import os
from pathlib import Path
import struct
import sys


def serve(factory):
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--weights", type=Path, required=True)
    parser.add_argument("--base", type=Path)
    parser.add_argument("--digest")
    parser.add_argument("--sequential", action="store_true")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--check", action="store_true")
    mode.add_argument("--stdio", action="store_true")
    args = parser.parse_args()
    output = sys.stdout.buffer
    sys.stdout = sys.stderr
    os.environ.update(HF_HOME=os.environ.get("HF_HOME", str(args.root / "cache")), HF_HUB_OFFLINE="1",
                      TRANSFORMERS_OFFLINE="1", DO_NOT_TRACK="1", TORCHDYNAMO_DISABLE="1",
                      TORCH_FORCE_WEIGHTS_ONLY_LOAD="1")
    import torch
    torch.set_num_threads(min(8, os.cpu_count() or 4))
    torch.ones(1, dtype=torch.float16, device="cuda").cpu()
    with torch.inference_mode():
        generate = factory(args, torch)
        if args.check:
            return
        for line in sys.stdin.buffer:
            request = json.loads(line)
            if request.get("files") or not request.get("prompt", "").strip():
                raise ValueError("Expected a text prompt without references")
            random = torch.Generator(device="cuda")
            if request.get("seed") is None:
                random.seed()
            else:
                random.manual_seed(request["seed"])
            data = generate(request, random)
            output.write(struct.pack("<I", len(data)))
            output.write(data)
            output.flush()
