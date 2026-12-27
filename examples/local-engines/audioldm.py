# SPDX-License-Identifier: MPL-2.0
"""Offline AudioLDM adapter. Only bundled Python and local safetensors are loaded."""
import argparse
import io
import json
import os
from pathlib import Path
import struct
import sys


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--weights", type=Path, required=True)
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--stdio", action="store_true")
    args = parser.parse_args()
    out = sys.stdout.buffer
    sys.stdout = sys.stderr
    os.environ.update(HF_HOME=str(args.root / "cache"), HF_HUB_OFFLINE="1",
                      TRANSFORMERS_OFFLINE="1", DO_NOT_TRACK="1",
                      TORCH_FORCE_WEIGHTS_ONLY_LOAD="1", TORCHDYNAMO_DISABLE="1")
    import numpy as np
    import soundfile
    import torch
    from diffusers import AudioLDMPipeline
    torch.set_num_threads(min(8, os.cpu_count() or 4))
    torch.ones(1, device="cuda").cpu()
    if args.check:
        return
    if not args.stdio:
        parser.error("Missing --stdio")
    pipe = AudioLDMPipeline.from_pretrained(
        str(args.weights), local_files_only=True, use_safetensors=True,
        low_cpu_mem_usage=False, torch_dtype=torch.float32,
    ).to("cuda")
    pipe.set_progress_bar_config(disable=True)
    for line in sys.stdin.buffer:
        request = json.loads(line)
        rate = pipe.vocoder.config.sampling_rate
        with torch.inference_mode():
            samples = pipe(prompt=request["prompt"], audio_length_in_s=request["seconds"],
                           num_inference_steps=request["steps"],
                           generator=torch.Generator("cuda").manual_seed(request["seed"])).audios[0]
        peak = float(np.abs(samples).max())
        if not np.isfinite(peak) or peak == 0:
            raise ValueError("Invalid output")
        result = io.BytesIO()
        soundfile.write(result, samples / max(1, peak / 0.98), rate, format="WAV", subtype="PCM_16")
        data = result.getvalue()
        out.write(struct.pack("<I", len(data)))
        out.write(data)
        out.flush()


if __name__ == "__main__":
    main()
