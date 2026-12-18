#!/usr/bin/env python3
# SPDX-License-Identifier: MPL-2.0
"""Generate the development-stage HongBaoShu brand asset family.

The approved image-generation output remains the visual source of truth. This
script only performs deterministic background extraction, cropping, sizing,
and platform packaging so the same assets can be reproduced later.
"""

from __future__ import annotations

from pathlib import Path

from PIL import Image, ImageFilter


ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "assets" / "brand" / "hongbaoshu-product-logo-dev-v1-source.png"
MARK_OUTPUT = ROOT / "src" / "assets" / "brand" / "hongbaoshu-mark.png"
MARK_INVERSE_OUTPUT = ROOT / "src" / "assets" / "brand" / "hongbaoshu-mark-inverse.png"
PUBLIC_BRAND_DIR = ROOT / "public" / "brand"
APP_ICON_OUTPUT = PUBLIC_BRAND_DIR / "hongbaoshu-app-icon.png"
TRAY_ICON_OUTPUT = PUBLIC_BRAND_DIR / "hongbaoshu-tray-icon.png"
ICO_OUTPUT = ROOT / "public" / "icon.ico"

PAPER = (247, 241, 231, 255)
ICO_SIZES = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]


def extract_foreground(source: Image.Image) -> Image.Image:
    """Remove the warm paper background without altering the approved mark."""

    rgb = source.convert("RGB")
    pixels = list(rgb.get_flattened_data())
    alpha_values: list[int] = []
    foreground_values: list[tuple[int, int, int]] = []
    background = PAPER[:3]

    # Every paper-background pixel in the approved master has a minimum RGB
    # channel above ~228. Ink, cinnabar, and gold are all safely below 220.
    # The short ramp preserves antialiased dry-brush edges while suppressing
    # the paper texture and vignette.
    for red, green, blue in pixels:
        signal = 226 - min(red, green, blue)
        raw_alpha = max(0, min(255, round(signal * 2.7)))
        if raw_alpha <= 22:
            alpha = 0
        else:
            alpha = round((raw_alpha - 22) * 255 / 233)
        alpha_values.append(alpha)

        if raw_alpha == 0:
            foreground_values.append((red, green, blue))
            continue

        coverage = raw_alpha / 255
        recovered = tuple(
            max(0, min(255, round((channel - paper * (1 - coverage)) / coverage)))
            for channel, paper in zip((red, green, blue), background, strict=True)
        )
        if raw_alpha < 230:
            if red - green > 28:
                recovered = (194, 137, 67) if green - blue > 28 and red - green < 86 else (183, 72, 45)
            else:
                recovered = (48, 51, 50)
        foreground_values.append(recovered)

    alpha = Image.new("L", rgb.size)
    alpha.putdata(alpha_values)
    alpha = alpha.filter(ImageFilter.GaussianBlur(0.35))

    foreground = Image.new("RGB", rgb.size)
    foreground.putdata(foreground_values)
    rgba = foreground.convert("RGBA")
    rgba.putalpha(alpha)
    return rgba


def crop_and_square(mark: Image.Image, size: int = 1024, occupancy: float = 0.82) -> Image.Image:
    alpha = mark.getchannel("A")
    visible = alpha.point(lambda value: 255 if value >= 72 else 0)
    bbox = visible.getbbox()
    if bbox is None:
        raise RuntimeError("No foreground mark was detected in the source image")

    left, top, right, bottom = bbox
    padding = round(max(right - left, bottom - top) * 0.035)
    bbox = (
        max(0, left - padding),
        max(0, top - padding),
        min(mark.width, right + padding),
        min(mark.height, bottom + padding),
    )
    cropped = mark.crop(bbox)
    target_extent = round(size * occupancy)
    scale = min(target_extent / cropped.width, target_extent / cropped.height)
    resized = cropped.resize(
        (max(1, round(cropped.width * scale)), max(1, round(cropped.height * scale))),
        Image.Resampling.LANCZOS,
    )

    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    position = ((size - resized.width) // 2, (size - resized.height) // 2)
    canvas.alpha_composite(resized, position)
    return canvas


def create_inverse_mark(mark: Image.Image) -> Image.Image:
    """Turn only the neutral charcoal pages white for dark UI surfaces."""

    inverse = mark.copy()
    converted: list[tuple[int, int, int, int]] = []
    for red, green, blue, alpha in inverse.get_flattened_data():
        neutral_ink = max(red, green, blue) - min(red, green, blue) < 48
        if alpha > 0 and neutral_ink and (red + green + blue) / 3 < 170:
            converted.append((247, 241, 231, alpha))
        else:
            converted.append((red, green, blue, alpha))
    inverse.putdata(converted)
    return inverse


def save_assets() -> None:
    if not SOURCE.is_file():
        raise FileNotFoundError(f"Approved brand source not found: {SOURCE}")

    MARK_OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    PUBLIC_BRAND_DIR.mkdir(parents=True, exist_ok=True)
    ICO_OUTPUT.parent.mkdir(parents=True, exist_ok=True)

    source = Image.open(SOURCE)
    extracted = extract_foreground(source)
    mark = crop_and_square(extracted, occupancy=0.9)
    mark.save(MARK_OUTPUT, format="PNG", optimize=True)
    inverse_mark = create_inverse_mark(mark)
    inverse_mark.save(MARK_INVERSE_OUTPUT, format="PNG", optimize=True)

    app_icon = crop_and_square(extracted, size=512, occupancy=0.94)
    app_icon.save(APP_ICON_OUTPUT, format="PNG", optimize=True)

    tray_icon = app_icon.resize((32, 32), Image.Resampling.LANCZOS)
    tray_icon = tray_icon.filter(ImageFilter.UnsharpMask(radius=0.7, percent=135, threshold=2))
    tray_icon.save(TRAY_ICON_OUTPUT, format="PNG", optimize=True)

    app_icon.save(ICO_OUTPUT, format="ICO", sizes=ICO_SIZES)

    # Fail at generation time if an output silently lost its alpha channel.
    for path in (MARK_OUTPUT, MARK_INVERSE_OUTPUT, APP_ICON_OUTPUT, TRAY_ICON_OUTPUT):
        with Image.open(path) as image:
            if "A" not in image.getbands():
                raise RuntimeError(f"Generated asset has no alpha channel: {path}")

    print(f"Generated {MARK_OUTPUT.relative_to(ROOT)} ({mark.width}x{mark.height})")
    print(f"Generated {MARK_INVERSE_OUTPUT.relative_to(ROOT)} ({inverse_mark.width}x{inverse_mark.height})")
    print(f"Generated {APP_ICON_OUTPUT.relative_to(ROOT)} ({app_icon.width}x{app_icon.height})")
    print(f"Generated {TRAY_ICON_OUTPUT.relative_to(ROOT)} ({tray_icon.width}x{tray_icon.height})")
    print(f"Generated {ICO_OUTPUT.relative_to(ROOT)} ({len(ICO_SIZES)} frames requested)")


if __name__ == "__main__":
    save_assets()
