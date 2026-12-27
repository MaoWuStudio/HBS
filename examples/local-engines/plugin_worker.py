# SPDX-License-Identifier: MPL-2.0
"""An approved, content-addressed package never imports code from the weights tree."""
import __future__
import ast
import builtins
import hashlib
import inspect
import io
import json
import math
from pathlib import Path
import re
import sys
import symtable
import wave
import traceback

sys.path.insert(0, str(Path(__file__).resolve().parent))
from visual_worker import serve


def framework(spec, args, torch):
    import diffusers
    pipeline = getattr(diffusers, spec["pipeline"])
    if not issubclass(pipeline, diffusers.DiffusionPipeline):
        raise TypeError("Unsupported pipeline")
    if args.check:
        return
    index = json.loads((args.weights / "model_index.json").read_bytes())
    if index.get("_class_name") != spec["pipeline"]:
        raise ValueError("Pipeline mismatch")
    for name, component in index.items():
        if name.startswith("_") or component == [None, None]:
            continue
        if isinstance(component, list) and (not name.isidentifier() or len(component) != 2
                                           or component[0] not in ("diffusers", "transformers")
                                           or not component[1].isidentifier()):
            raise ValueError("External pipeline component")
    dtype = {"fp16": torch.float16, "fp32": torch.float32, "bf16": torch.bfloat16}[spec["precision"]]
    variant = next((v for v in ("fp16", "bf16") if any("." + v in f["file"] for f in spec["files"])), None)
    pipe = pipeline.from_pretrained(str(args.weights), torch_dtype=dtype, variant=variant,
                                    local_files_only=True, use_safetensors=True, trust_remote_code=False)
    if args.sequential or spec["offload"] == "sequential":
        pipe.enable_sequential_cpu_offload()
        if hasattr(pipe, "enable_vae_slicing"):
            pipe.enable_vae_slicing()
    elif spec["offload"]:
        pipe.enable_model_cpu_offload()
    else:
        pipe.to("cuda")
    pipe.set_progress_bar_config(disable=True)
    params = inspect.signature(pipe.__call__).parameters

    def generate(request, generator):
        w, h = map(int, (request.get("size") or spec["size"]).split("x"))
        values = dict(prompt=request["prompt"], width=w, height=h, generator=generator,
                      num_inference_steps=spec["steps"], guidance_scale=spec["guidance"], clean_caption=False)
        result = pipe(**{k: v for k, v in values.items() if k in params})
        if any(getattr(result, "nsfw_content_detected", None) or []):
            raise ValueError("Image rejected by model safety checker")
        return result.images[0]

    return generate


class AdapterContractError(TypeError):
    pass


class AudioSamplesError(ValueError):
    pass


def check_sources(sources, scope):
    """Resolve lexical globals across selected declarations without importing upstream packages."""
    provided = set(vars(builtins)) | set(scope)
    uses = []
    for filename, tree in sources:
        table = symtable.symtable("from __future__ import annotations\n" + ast.unparse(tree), filename, "exec")
        provided.update(s.get_name() for s in table.get_symbols() if s.is_assigned() or s.is_imported())
        pending = [table]
        while pending:
            block = pending.pop()
            uses.extend((filename, s.get_name()) for s in block.get_symbols() if s.is_referenced() and s.is_global())
            pending.extend(block.get_children())
    for filename, name in uses:
        if name not in provided:
            # Report identifiers only. Never send exception text, file contents or paths back to a model.
            raise NameError("Unresolved global in " + filename, name=name)


def encode_samples(result, request, spec):
    import numpy as np
    if hasattr(result, "detach"):
        result = result.detach().float().cpu().numpy()
    samples = np.asarray(result)
    rate = spec["sampleRate"]
    expected = round(rate * (request.get("seconds") or spec["seconds"]))
    if (samples.ndim not in (1, 2) or samples.shape[0] != expected
            or samples.ndim == 2 and samples.shape[1] not in (1, 2)
            or samples.dtype.kind != "f" or not np.isfinite(samples).all()):
        raise AudioSamplesError("Expected finite float samples, time first")
    pcm = np.rint(np.clip(samples, -1, 1) * 32767).astype("<i2")
    if not np.any(pcm[1:] != pcm[:-1]):
        raise AudioSamplesError("Silent or constant audio")
    out = io.BytesIO()
    with wave.open(out, "wb") as stream:
        stream.setparams((1 if pcm.ndim == 1 else pcm.shape[1], 2, rate, 0, "NONE", "NONE"))
        stream.writeframes(pcm.tobytes())
    return out.getvalue()


def custom(spec, args, torch):
    # Offline source snapshots. Definition selection skips upstream training scripts and their imports.
    # The OS sandbox is established before this interpreter starts.
    import numpy as np
    from PIL import Image
    from safetensors.torch import load_file
    scope = dict(torch=torch, nn=torch.nn, F=torch.nn.functional, np=np, math=math, json=json,
                 Image=Image, load_file=load_file, __name__="hbs_adapter")
    sources = []
    for item in spec["modules"]:
        tree = ast.parse(item["source"])
        symbols = set(item["symbols"])
        tree.body = [n for n in tree.body if isinstance(n, (ast.ClassDef, ast.FunctionDef)) and n.name in symbols]
        if {n.name for n in tree.body} != symbols:
            raise ValueError("Unknown upstream symbol")
        sources.append((item["name"] + ".py", tree))
    sources.append(("adapter.py", ast.parse(spec["adapter"], filename="adapter.py")))
    if args.check and spec.get("checkGlobals"):
        check_sources(sources, scope)
    for filename, tree in sources:
        flags = __future__.annotations.compiler_flag if spec.get("checkGlobals") else 0
        exec(compile(tree, filename, "exec", flags=flags), scope)
    factory = scope.get("build")
    if not callable(factory):
        raise TypeError("Expected build(weights, torch)")
    try:
        inspect.signature(factory).bind(args.weights, torch)
    except TypeError as exc:
        raise AdapterContractError("Expected build(weights, torch)") from exc
    if not args.check:
        generate = factory(args.weights, torch)
        if not callable(generate):
            raise AdapterContractError("Expected a generation function")
        try:
            inspect.signature(generate).bind({}, None)
        except TypeError as exc:
            raise AdapterContractError("Expected generate(request, generator)") from exc
        return generate


def encode_video(frames, request, spec):
    """Encode in-process. The sandbox never grants the adapter a child process."""
    import av
    import numpy as np
    width, height = map(int, spec["size"].split("x"))
    fps = request.get("fps") or spec["fps"]
    seconds = request.get("durationSec") or spec["seconds"]
    data = np.asarray(frames)
    if data.dtype != np.uint8 or data.shape != (fps * seconds, height, width, 3):
        raise VideoFrameShapeError("Expected uint8 RGB frames matching the requested time and declared size")
    if not np.any(data[1:] != data[0]):
        raise StaticVideoError("No temporal change")
    out = io.BytesIO()
    with av.open(out, mode="w", format="mp4") as container:
        stream = container.add_stream("libx264", rate=fps)
        stream.width, stream.height, stream.pix_fmt = width, height, "yuv420p"
        for pixels in data:
            frame = av.VideoFrame.from_ndarray(np.ascontiguousarray(pixels), format="rgb24")
            for packet in stream.encode(frame):
                container.mux(packet)
        for packet in stream.encode():
            container.mux(packet)
    return out.getvalue()


class VideoFrameShapeError(ValueError):
    pass


class StaticVideoError(ValueError):
    pass


def build(args, torch):
    raw = (args.root / "engine.json").read_bytes()
    if hashlib.sha256(raw).hexdigest() != args.digest:
        raise ValueError("Engine content changed")
    spec = json.loads(raw)
    if spec.get("videoOutput") == "frames":
        import av
        av.codec.Codec("libx264", "w")
    if not args.check:
        expected = {entry["file"] for entry in spec["files"]}
        actual = {p.relative_to(args.weights).as_posix() for p in args.weights.rglob("*") if p.is_file()}
        if actual != expected:
            raise ValueError("Unexpected model files")
        for entry in spec["files"]:
            file = args.weights / entry["file"]
            if not file.resolve().is_relative_to(args.weights.resolve()):
                raise ValueError("Unexpected link")
            if file.suffix != ".safetensors" and hashlib.sha256(file.read_bytes()).hexdigest() != entry["sha256"]:
                raise ValueError("Modified configuration")
            if ".index" in file.name and file.suffix == ".json":
                for shard in json.loads(file.read_bytes()).get("weight_map", {}).values():
                    if not re.fullmatch(r"[\w.-]+\.safetensors", shard):
                        raise ValueError("Invalid shard")
    generate = (framework if spec.get("pipeline") else custom)(spec, args, torch)

    def encode(request, generator):
        torch.manual_seed(generator.initial_seed())
        result = generate(request, generator)
        if spec.get("audioOutput") == "samples":
            return encode_samples(result, request, spec)
        if spec.get("videoOutput") == "frames":
            return encode_video(result, request, spec)
        if spec["kind"] != "image":
            if not isinstance(result, bytes):
                raise TypeError("Expected encoded bytes")
            return result
        from PIL import Image
        if not isinstance(result, Image.Image):
            raise TypeError("Expected PIL image")
        output = io.BytesIO()
        fmt = {"png": "PNG", "jpeg": "JPEG", "webp": "WEBP"}[request.get("outputFormat") or "png"]
        result.save(output, format=fmt, quality=95)
        return output.getvalue()

    return encode


if __name__ == "__main__":
    try:
        serve(build)
    except Exception as exc:
        frames = traceback.extract_tb(exc.__traceback__)
        where = next((f for f in reversed(frames) if f.filename == "adapter.py"
                      or re.fullmatch(r"source\d+\.py", f.filename)), frames[-1])
        label = type(exc).__name__
        if isinstance(exc, (NameError, AttributeError, ImportError)) and re.fullmatch(r"[A-Za-z_]\w*", exc.name or ""):
            label += "_" + exc.name
        line = exc.lineno if isinstance(exc, SyntaxError) and exc.lineno else where.lineno
        filename = exc.filename if isinstance(exc, SyntaxError) and exc.filename else where.filename
        print("HBS_ENGINE_ERROR", label, Path(filename).name, line, file=sys.stderr)
        raise
