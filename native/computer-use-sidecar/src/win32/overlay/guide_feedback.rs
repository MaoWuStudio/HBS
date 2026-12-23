// SPDX-License-Identifier: MPL-2.0
use super::*;
use crate::{
    observer::capture::BgraFrame,
    win32::{monitor, parse_hwnd_id},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use image::{
    ImageEncoder,
    codecs::png::{CompressionType, FilterType, PngEncoder},
};

impl CachedDibSurface {
    pub(super) fn pixels(&self) -> &[u8] {
        if self.bits.is_null() {
            return &[];
        }
        // The DIB lives until release/reallocation, both require exclusive access.
        unsafe {
            std::slice::from_raw_parts(self.bits, self.width as usize * self.height as usize * 4)
        }
    }
}

fn blend(dst: &mut [u8], src: &[u8]) {
    let a = 255 - u16::from(src[3]);
    for (d, s) in dst.iter_mut().zip(src) {
        *d = s.saturating_add(((u16::from(*d) * a + 127) / 255) as u8);
    }
}

impl OverlayBorder {
    // Match a window only to that window, even when a different surface overlaps it.
    pub(crate) fn composite(
        &self,
        owner: isize,
        bounds: RectPx,
        frame: &BgraFrame,
    ) -> Option<BgraFrame> {
        if frame.width as i32 != bounds.width() || frame.height as i32 != bounds.height() {
            return None;
        }
        let mut output = None;
        for mark in &self.marks {
            if mark.owner != owner || (owner == 0 && mark.origin.intersect(bounds).is_empty()) {
                continue;
            }
            let Some(area) = mark.area else { continue };
            let visible = area.intersect(bounds);
            if visible.is_empty() {
                continue;
            }
            let image = output.get_or_insert_with(|| frame.clone());
            let pixels = mark.dib.pixels();
            for y in visible.top..visible.bottom {
                let start =
                    (((y - area.top) * area.width() + visible.left - area.left) * 4) as usize;
                let dst =
                    (((y - bounds.top) * bounds.width() + visible.left - bounds.left) * 4) as usize;
                let len = (visible.width() * 4) as usize;
                for (d, s) in image.pixels[dst..dst + len]
                    .chunks_exact_mut(4)
                    .zip(pixels[start..start + len].chunks_exact(4))
                {
                    if s[3] != 0 {
                        blend(d, s);
                    }
                }
            }
        }
        output
    }

    // Private host channel. Encode only the transparent, clipped guide rectangle,
    // never the desktop, another target, the shield or the island.
    pub(crate) fn guide_patch(&mut self, id: &str, previous: Option<u64>) -> serde_json::Value {
        use serde_json::json;
        self.tick_guides();
        if crate::win32::is_secure_desktop_active() {
            return json!({"clear":true});
        }
        if self.guides.is_empty() {
            return json!({"clear":true, "retired":true});
        }
        let revision = self.guide_revision;
        if previous == Some(revision) {
            return json!({"unchanged":true});
        }
        let target = if id.starts_with("monitor:") {
            monitor::displays()
                .into_iter()
                .find(|m| m.id == id)
                .map(|d| (0, d.rect))
        } else {
            parse_hwnd_id(id).and_then(|h| get_extended_frame_bounds(h).map(|r| (h, r)))
        };
        let empty = json!({"revision":revision,"clear":true});
        let Some((owner, bounds)) = target else {
            return empty;
        };
        let Some(area) = self
            .marks
            .iter()
            .filter(|m| m.owner == owner && (owner != 0 || m.origin == bounds))
            .filter_map(|m| m.area)
            .map(|r| r.intersect(bounds))
            .filter(|r| !r.is_empty())
            .reduce(RectPx::union)
        else {
            return empty;
        };
        let width = area.width() as u32;
        let height = area.height() as u32;
        let canvas = BgraFrame {
            width,
            height,
            pixels: vec![0; width as usize * height as usize * 4],
        };
        let Some(mut layer) = self.composite(owner, area, &canvas) else {
            return empty;
        };
        for p in layer.pixels.chunks_exact_mut(4) {
            if p[3] == 0 {
                continue;
            }
            p.swap(0, 2);
            let alpha = p[3] as u32;
            for v in &mut p[..3] {
                *v = ((u32::from(*v) * 255 + alpha / 2) / alpha).min(255) as u8;
            }
        }
        let mut png = vec![];
        if PngEncoder::new_with_quality(&mut png, CompressionType::Fast, FilterType::NoFilter)
            .write_image(
                &layer.pixels,
                width,
                height,
                image::ExtendedColorType::Rgba8,
            )
            .is_err()
        {
            return json!({"clear":true});
        }
        json!({"revision":revision,"png":STANDARD.encode(png),"rect":[area.left-bounds.left,area.top-bounds.top,width,height],"size":[bounds.width(),bounds.height()]})
    }
}
#[test]
fn alpha_over_transparent_and_opaque() {
    let mut dst = [0; 4];
    blend(&mut dst, &[0, 0, 128, 128]);
    assert_eq!(dst, [0, 0, 128, 128]);
    let mut dst = [255; 4];
    blend(&mut dst, &[0, 0, 128, 128]);
    assert_eq!(dst, [127, 127, 255, 255]);
}
