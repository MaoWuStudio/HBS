# SPDX-License-Identifier: MPL-2.0
import sys
from pathlib import Path

# Python isolated mode excludes even the bundled adapter directory.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from visual_worker import serve


def build(args, torch):
    import io
    from diffusers import StableDiffusionPipeline, DPMSolverMultistepScheduler
    if args.check:
        return
    pipe = StableDiffusionPipeline.from_pretrained(
        str(args.weights), variant="fp16", use_safetensors=True,
        local_files_only=True, torch_dtype=torch.float16,
    ).to("cuda")
    pipe.scheduler = DPMSolverMultistepScheduler.from_config(pipe.scheduler.config, use_karras_sigmas=True)
    pipe.set_progress_bar_config(disable=True)

    def image(request, generator):
        width, height = map(int, (request.get("size") or "512x512").split("x"))
        result = pipe(prompt=request["prompt"], width=width, height=height, generator=generator,
                      guidance_scale=7.5, num_inference_steps=28)
        if result.nsfw_content_detected and any(result.nsfw_content_detected):
            raise ValueError("Image rejected by model safety checker")
        output = io.BytesIO()
        fmt = {"png": "PNG", "jpeg": "JPEG", "webp": "WEBP"}[request.get("outputFormat") or "png"]
        result.images[0].save(output, format=fmt, quality=95)
        return output.getvalue()

    return image


if __name__ == "__main__":
    serve(build)
