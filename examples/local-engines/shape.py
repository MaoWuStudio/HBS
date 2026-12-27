# SPDX-License-Identifier: MPL-2.0
import sys
from pathlib import Path

# Python isolated mode excludes even the bundled adapter directory.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from visual_worker import serve


def build(args, torch):
    import numpy as np
    import trimesh
    from diffusers import ShapEPipeline
    from diffusers.pipelines.shap_e.renderer import ShapERenderer
    if args.check:
        return
    # The official renderer is a separate, hash-pinned state dict; the prior and CLIP are safetensors.
    renderer = ShapERenderer.from_pretrained(str(args.weights / "shap_e_renderer"),
                                            local_files_only=True, use_safetensors=False)
    pipe = ShapEPipeline.from_pretrained(
        str(args.weights), shap_e_renderer=renderer, variant="fp16", use_safetensors=True,
        local_files_only=True, torch_dtype=torch.float16,
    )
    # The separately loaded renderer is FP32. Use the same precision for the prior's latents.
    pipe.to(device="cuda", dtype=torch.float32)
    pipe.set_progress_bar_config(disable=True)

    def mesh(request, generator):
        result = pipe(prompt=request["prompt"], generator=generator, num_inference_steps=64,
                      guidance_scale=15.0, output_type="mesh").images[0]
        vertices = result.verts.float().cpu().numpy()
        faces = result.faces.cpu().numpy()
        colors = None
        if request.get("mode") != "geometry":
            rgb = torch.stack([result.vertex_channels[c] for c in "RGB"], dim=-1).float().cpu().numpy()
            colors = np.round(rgb.clip(0, 1) * 255).astype(np.uint8)
        model = trimesh.Trimesh(vertices=vertices, faces=faces, vertex_colors=colors, process=False)
        # Shap-E is Z-up. glTF uses a right-handed Y-up coordinate system.
        model.apply_transform(trimesh.transformations.rotation_matrix(-np.pi / 2, [1, 0, 0]))
        if not len(faces) or not np.isfinite(vertices).all():
            raise ValueError("Invalid mesh")
        return trimesh.exchange.gltf.export_glb(model, include_normals=True)

    return mesh


if __name__ == "__main__":
    serve(build)
