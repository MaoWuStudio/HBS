# SPDX-License-Identifier: MPL-2.0
import sys
from pathlib import Path

# Python isolated mode excludes even the bundled adapter directory.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from visual_worker import serve


def build(args, torch):
    from diffusers import AnimateDiffPipeline, MotionAdapter, EulerDiscreteScheduler
    from safetensors.torch import load_file
    import imageio_ffmpeg
    import tempfile
    import subprocess
    import os
    ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
    if args.check:
        return
    motion = MotionAdapter().to(dtype=torch.float16)
    checkpoint = args.weights / "animatediff_lightning_8step_diffusers.safetensors"
    motion.load_state_dict(load_file(str(checkpoint), device="cpu"), strict=True)
    pipe = AnimateDiffPipeline.from_pretrained(
        str(args.base), motion_adapter=motion, variant="fp16", use_safetensors=True,
        local_files_only=True, torch_dtype=torch.float16,
    ).to("cuda")
    pipe.scheduler = EulerDiscreteScheduler.from_config(
        pipe.scheduler.config, timestep_spacing="trailing", beta_schedule="linear"
    )
    pipe.enable_vae_slicing()
    pipe.set_progress_bar_config(disable=True)

    def video(request, generator):
        fps = request["fps"]
        count = round(fps * request["durationSec"])
        width, height = {"16:9": (512, 288), "1:1": (288, 288), "9:16": (288, 512)}[request["aspectRatio"]]
        frames = pipe(prompt=request["prompt"], generator=generator, width=width, height=height,
                      num_frames=count, num_inference_steps=8, guidance_scale=1.0).frames[0]
        with tempfile.TemporaryDirectory(dir=args.root) as folder:
            output = Path(folder) / "clip.mp4"
            subprocess.run([ffmpeg, "-v", "error", "-f", "rawvideo", "-pix_fmt", "rgb24",
                            "-s", f"{width}x{height}", "-r", str(fps), "-i", "pipe:0", "-an",
                            "-vcodec", "libx264", "-pix_fmt", "yuv420p", "-crf", "17",
                            "-movflags", "+faststart", str(output)],
                           input=b"".join(frame.convert("RGB").tobytes() for frame in frames), check=True,
                           creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
            return output.read_bytes()

    return video


if __name__ == "__main__":
    serve(build)
