// SPDX-License-Identifier: MPL-2.0

use std::collections::VecDeque;

use image::{
    ImageBuffer, Rgba,
    imageops::{FilterType, resize},
};
use windows::Globalization::Language;
use windows::Graphics::Imaging::{BitmapPixelFormat, SoftwareBitmap};
use windows::Media::Ocr::OcrEngine;
use windows::Security::Cryptography::CryptographicBuffer;
use windows::core::HSTRING;

use super::capture::{BgraFrame, crop_bgra_subrect};
use crate::win32::RectPx;

const OCR_TILE_PX: u32 = 64;
const MAX_CACHED_OCR_SURFACES: usize = 4;
const MAX_PARTIAL_OCR_AREA_PCT: u64 = 45;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OcrPhraseItem {
    pub text: String,
    /// Physical rectangle in `R_canvas` pixel space (`[0..canvas_w, 0..canvas_h]` + `canvas_rect` origin).
    pub bounds_abs: RectPx,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct RawOcrWord {
    text: String,
    /// Local pixel rect `[left, top, right, bottom]` inside the `work_frame` buffer.
    rect: RectPx,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum IncrementalOcrPlan {
    ReuseAll,
    PartialCrop(RectPx),
    FullFrame,
}

struct CachedSurfaceOcr {
    key: (isize, bool),
    work_width: u32,
    work_height: u32,
    inv_scale_x: f64,
    inv_scale_y: f64,
    tile_hashes: Vec<u64>,
    phrases: Vec<RawOcrWord>,
}

pub struct OcrWindowCache {
    entries: VecDeque<CachedSurfaceOcr>,
    engine: Option<OcrEngine>,
}

impl OcrWindowCache {
    pub fn new() -> Self {
        Self {
            entries: VecDeque::with_capacity(MAX_CACHED_OCR_SURFACES),
            engine: None,
        }
    }

    fn get_or_init_engine(&mut self) -> Result<&OcrEngine, String> {
        if self.engine.is_none() {
            self.engine = Some(create_ocr_engine()?);
        }
        Ok(self.engine.as_ref().expect("OCR engine initialized"))
    }
}

fn create_ocr_engine() -> Result<OcrEngine, String> {
    OcrEngine::TryCreateFromUserProfileLanguages()
        .or_else(|_| {
            let lang = Language::CreateLanguage(&HSTRING::from("zh-Hans"))?;
            OcrEngine::TryCreateFromLanguage(&lang)
        })
        .or_else(|_| {
            let lang = Language::CreateLanguage(&HSTRING::from("en-US"))?;
            OcrEngine::TryCreateFromLanguage(&lang)
        })
        .map_err(|e| format!("OcrEngine initialization failed: {e}"))
}

fn compute_tile_hashes(frame: &BgraFrame) -> Vec<u64> {
    let cols = frame.width.div_ceil(OCR_TILE_PX);
    let rows = frame.height.div_ceil(OCR_TILE_PX);
    let stride = (frame.width as usize) * 4;
    let mut hashes = Vec::with_capacity((cols * rows) as usize);

    for ty in 0..rows {
        let y0 = (ty * OCR_TILE_PX) as usize;
        let y1 = ((ty + 1) * OCR_TILE_PX).min(frame.height) as usize;
        for tx in 0..cols {
            let x0 = (tx * OCR_TILE_PX) as usize;
            let x1 = ((tx + 1) * OCR_TILE_PX).min(frame.width) as usize;
            let row_bytes = (x1 - x0) * 4;
            let mut h: u64 = 0xcbf29ce484222325;
            for y in y0..y1 {
                let start = y * stride + x0 * 4;
                let slice = &frame.pixels[start..start + row_bytes];
                let mut chunks = slice.chunks_exact(8);
                for ch in &mut chunks {
                    let word = u64::from_le_bytes([
                        ch[0], ch[1], ch[2], ch[3], ch[4], ch[5], ch[6], ch[7],
                    ]);
                    h ^= word;
                    h = h.wrapping_mul(0x100000001b3);
                }
                for &rem in chunks.remainder() {
                    h ^= rem as u64;
                    h = h.wrapping_mul(0x100000001b3);
                }
            }
            hashes.push(h);
        }
    }
    hashes
}

fn inflate_clamped(r: RectPx, pad_x: i32, pad_y: i32, bounds: RectPx) -> RectPx {
    RectPx {
        left: (r.left - pad_x).max(bounds.left),
        top: (r.top - pad_y).max(bounds.top),
        right: (r.right + pad_x).min(bounds.right),
        bottom: (r.bottom + pad_y).min(bounds.bottom),
    }
}

fn ensure_min_crop_size(mut r: RectPx, min_w: i32, min_h: i32, bounds: RectPx) -> RectPx {
    if r.width() < min_w {
        let deficit = min_w - r.width();
        let left_add = deficit / 2;
        let right_add = deficit - left_add;
        r.left = (r.left - left_add).max(bounds.left);
        r.right = (r.right + right_add).min(bounds.right);
        if r.width() < min_w {
            if r.left == bounds.left {
                r.right = (r.left + min_w).min(bounds.right);
            } else {
                r.left = (r.right - min_w).max(bounds.left);
            }
        }
    }
    if r.height() < min_h {
        let deficit = min_h - r.height();
        let top_add = deficit / 2;
        let bot_add = deficit - top_add;
        r.top = (r.top - top_add).max(bounds.top);
        r.bottom = (r.bottom + bot_add).min(bounds.bottom);
        if r.height() < min_h {
            if r.top == bounds.top {
                r.bottom = (r.top + min_h).min(bounds.bottom);
            } else {
                r.top = (r.bottom - min_h).max(bounds.top);
            }
        }
    }
    r
}

fn plan_incremental_ocr(
    work_w: u32,
    work_h: u32,
    prev_hashes: &[u64],
    curr_hashes: &[u64],
    prev_phrases: &[RawOcrWord],
) -> IncrementalOcrPlan {
    let cols = work_w.div_ceil(OCR_TILE_PX);
    let rows = work_h.div_ceil(OCR_TILE_PX);
    let expected_len = (cols * rows) as usize;
    if prev_hashes.len() != expected_len || curr_hashes.len() != expected_len {
        return IncrementalOcrPlan::FullFrame;
    }

    let mut min_tx = u32::MAX;
    let mut min_ty = u32::MAX;
    let mut max_tx = 0u32;
    let mut max_ty = 0u32;
    let mut any_dirty = false;

    for (idx, (&old_h, &new_h)) in prev_hashes.iter().zip(curr_hashes.iter()).enumerate() {
        if old_h != new_h {
            let tx = (idx as u32) % cols;
            let ty = (idx as u32) / cols;
            min_tx = min_tx.min(tx);
            min_ty = min_ty.min(ty);
            max_tx = max_tx.max(tx);
            max_ty = max_ty.max(ty);
            any_dirty = true;
        }
    }

    if !any_dirty {
        return IncrementalOcrPlan::ReuseAll;
    }

    let bounds = RectPx {
        left: 0,
        top: 0,
        right: work_w as i32,
        bottom: work_h as i32,
    };
    let raw_dirty = RectPx {
        left: (min_tx * OCR_TILE_PX) as i32,
        top: (min_ty * OCR_TILE_PX) as i32,
        right: ((max_tx + 1) * OCR_TILE_PX).min(work_w) as i32,
        bottom: ((max_ty + 1) * OCR_TILE_PX).min(work_h) as i32,
    };

    // Pad by 48px horizontally and 24px vertically so glyphs near tile edges are never clipped,
    // then expand up to 2 passes to completely enclose any intersecting cached phrase.
    let mut region = inflate_clamped(raw_dirty, 48, 24, bounds);
    for _ in 0..2 {
        let mut expanded = region;
        for ph in prev_phrases {
            if !ph.rect.intersect(expanded).is_empty() {
                expanded = expanded.union(inflate_clamped(ph.rect, 8, 6, bounds));
            }
        }
        if expanded == region {
            break;
        }
        region = expanded;
    }
    region = ensure_min_crop_size(region, 32, 24, bounds);

    let region_area = (region.width().max(0) as u64) * (region.height().max(0) as u64);
    let frame_area = ((work_w as u64) * (work_h as u64)).max(1);
    if region.width() >= 8
        && region.height() >= 8
        && region_area * 100 <= frame_area * MAX_PARTIAL_OCR_AREA_PCT
    {
        IncrementalOcrPlan::PartialCrop(region)
    } else {
        IncrementalOcrPlan::FullFrame
    }
}

fn merge_partial_ocr_phrases(
    prev_phrases: &[RawOcrWord],
    crop_region: RectPx,
    crop_phrases_local: Vec<RawOcrWord>,
) -> Vec<RawOcrWord> {
    let mut merged: Vec<RawOcrWord> = prev_phrases
        .iter()
        .filter(|p| p.rect.intersect(crop_region).is_empty())
        .cloned()
        .collect();

    for mut cp in crop_phrases_local {
        cp.rect.left += crop_region.left;
        cp.rect.top += crop_region.top;
        cp.rect.right += crop_region.left;
        cp.rect.bottom += crop_region.top;
        merged.push(cp);
    }

    merged.sort_by_key(|p| (p.rect.top / 12, p.rect.left));
    merged
}

fn project_local_phrases_to_abs(
    phrases: &[RawOcrWord],
    inv_scale_x: f64,
    inv_scale_y: f64,
    canvas_origin: (i32, i32),
) -> Vec<OcrPhraseItem> {
    let mut out = Vec::with_capacity(phrases.len());
    for merged in phrases {
        let abs_left = canvas_origin.0 + ((merged.rect.left as f64) * inv_scale_x).round() as i32;
        let abs_top = canvas_origin.1 + ((merged.rect.top as f64) * inv_scale_y).round() as i32;
        let abs_right = canvas_origin.0 + ((merged.rect.right as f64) * inv_scale_x).round() as i32;
        let abs_bottom =
            canvas_origin.1 + ((merged.rect.bottom as f64) * inv_scale_y).round() as i32;
        out.push(OcrPhraseItem {
            text: merged.text.clone(),
            bounds_abs: RectPx {
                left: abs_left,
                top: abs_top,
                right: abs_right.max(abs_left + 1),
                bottom: abs_bottom.max(abs_top + 1),
            },
        });
    }
    out
}

fn recognize_local_phrases_on_frame(
    engine: &OcrEngine,
    frame: &BgraFrame,
) -> Result<Vec<RawOcrWord>, String> {
    if frame.width < 4 || frame.height < 4 {
        return Ok(Vec::new());
    }
    let ibuf = CryptographicBuffer::CreateFromByteArray(&frame.pixels)
        .map_err(|e| format!("CryptographicBuffer::CreateFromByteArray: {e}"))?;
    let bitmap = SoftwareBitmap::CreateCopyFromBuffer(
        &ibuf,
        BitmapPixelFormat::Bgra8,
        frame.width as i32,
        frame.height as i32,
    )
    .map_err(|e| format!("SoftwareBitmap::CreateCopyFromBuffer: {e}"))?;

    let ocr_result = engine
        .RecognizeAsync(&bitmap)
        .map_err(|e| format!("OcrEngine::RecognizeAsync: {e}"))?
        .join()
        .map_err(|e| format!("OcrEngine::RecognizeAsync join: {e}"))?;

    let lines = ocr_result
        .Lines()
        .map_err(|e| format!("OcrResult::Lines: {e}"))?;

    let mut local_phrases = Vec::new();
    let line_count = lines.Size().unwrap_or(0);
    for li in 0..line_count {
        let Ok(line) = lines.GetAt(li) else {
            continue;
        };
        let Ok(words_vec) = line.Words() else {
            continue;
        };
        let word_count = words_vec.Size().unwrap_or(0);
        if word_count == 0 {
            continue;
        }
        let mut raw_words = Vec::with_capacity(word_count as usize);
        for wi in 0..word_count {
            let Ok(w) = words_vec.GetAt(wi) else {
                continue;
            };
            let text = w.Text().map(|s| s.to_string()).unwrap_or_default();
            if text.trim().is_empty() {
                continue;
            }
            let Ok(br) = w.BoundingRect() else {
                continue;
            };
            let left = br.X.floor().max(0.0) as i32;
            let top = br.Y.floor().max(0.0) as i32;
            let right = (br.X + br.Width).ceil().max((left + 1) as f32) as i32;
            let bottom = (br.Y + br.Height).ceil().max((top + 1) as f32) as i32;
            raw_words.push(RawOcrWord {
                text,
                rect: RectPx {
                    left,
                    top,
                    right: right.min(frame.width as i32),
                    bottom: bottom.min(frame.height as i32),
                },
            });
        }
        local_phrases.extend(merge_ocr_line_words(frame, &raw_words));
    }
    Ok(local_phrases)
}

pub fn run_windows_ocr_cached(
    cache: &mut OcrWindowCache,
    root_hwnd: isize,
    is_popup_surface: bool,
    master_bgra: &BgraFrame,
    canvas_origin: (i32, i32),
) -> Result<Vec<OcrPhraseItem>, String> {
    if master_bgra.width < 4 || master_bgra.height < 4 {
        return Ok(Vec::new());
    }

    let max_dim = OcrEngine::MaxImageDimension().unwrap_or(4096).max(512);
    let (work_frame, inv_scale_x, inv_scale_y) =
        if master_bgra.width > max_dim || master_bgra.height > max_dim {
            downscale_bgra_for_ocr(master_bgra, max_dim)?
        } else {
            (master_bgra.clone(), 1.0_f64, 1.0_f64)
        };

    let surface_key = (root_hwnd, is_popup_surface);
    let curr_hashes = compute_tile_hashes(&work_frame);

    let existing_pos = if root_hwnd != 0 {
        cache.entries.iter().position(|e| {
            e.key == surface_key
                && e.work_width == work_frame.width
                && e.work_height == work_frame.height
        })
    } else {
        None
    };

    if let Some(pos) = existing_pos {
        let mut entry = cache.entries.remove(pos).expect("valid index");
        match plan_incremental_ocr(
            work_frame.width,
            work_frame.height,
            &entry.tile_hashes,
            &curr_hashes,
            &entry.phrases,
        ) {
            IncrementalOcrPlan::ReuseAll => {
                entry.inv_scale_x = inv_scale_x;
                entry.inv_scale_y = inv_scale_y;
                let projected = project_local_phrases_to_abs(
                    &entry.phrases,
                    inv_scale_x,
                    inv_scale_y,
                    canvas_origin,
                );
                cache.entries.push_back(entry);
                return Ok(projected);
            }
            IncrementalOcrPlan::PartialCrop(region) => {
                let cropped = crop_bgra_subrect(
                    &work_frame,
                    region.left as u32,
                    region.top as u32,
                    region.width() as u32,
                    region.height() as u32,
                )?;
                let engine = cache.get_or_init_engine()?;
                let crop_phrases = recognize_local_phrases_on_frame(engine, &cropped)?;
                entry.phrases = merge_partial_ocr_phrases(&entry.phrases, region, crop_phrases);
                entry.tile_hashes = curr_hashes;
                entry.inv_scale_x = inv_scale_x;
                entry.inv_scale_y = inv_scale_y;
                let projected = project_local_phrases_to_abs(
                    &entry.phrases,
                    inv_scale_x,
                    inv_scale_y,
                    canvas_origin,
                );
                cache.entries.push_back(entry);
                return Ok(projected);
            }
            IncrementalOcrPlan::FullFrame => {
                // Fall through to full-frame recognition below
            }
        }
    }

    // Remove any stale-dimension entry for the same surface key before inserting refreshed entry
    if root_hwnd != 0 {
        cache.entries.retain(|e| e.key != surface_key);
    }

    let engine = cache.get_or_init_engine()?;
    let phrases = recognize_local_phrases_on_frame(engine, &work_frame)?;
    let projected = project_local_phrases_to_abs(&phrases, inv_scale_x, inv_scale_y, canvas_origin);

    if root_hwnd != 0 {
        if cache.entries.len() >= MAX_CACHED_OCR_SURFACES {
            cache.entries.pop_front();
        }
        cache.entries.push_back(CachedSurfaceOcr {
            key: surface_key,
            work_width: work_frame.width,
            work_height: work_frame.height,
            inv_scale_x,
            inv_scale_y,
            tile_hashes: curr_hashes,
            phrases,
        });
    }

    Ok(projected)
}

fn downscale_bgra_for_ocr(src: &BgraFrame, max_dim: u32) -> Result<(BgraFrame, f64, f64), String> {
    let long = src.width.max(src.height) as f64;
    let scale = (max_dim as f64) / long;
    let dst_w = ((src.width as f64) * scale).round().max(1.0) as u32;
    let dst_h = ((src.height as f64) * scale).round().max(1.0) as u32;

    // Interpret BGRA4 bytes directly through Rgba<u8> for channel-preserving bilinear resize
    let img: ImageBuffer<Rgba<u8>, Vec<u8>> =
        ImageBuffer::from_raw(src.width, src.height, src.pixels.clone())
            .ok_or_else(|| "Failed to wrap BGRA buffer for OCR pre-downscale".to_string())?;
    let resized = resize(&img, dst_w, dst_h, FilterType::Triangle);
    let inv_x = (src.width as f64) / (dst_w as f64);
    let inv_y = (src.height as f64) / (dst_h as f64);
    Ok((
        BgraFrame {
            width: dst_w,
            height: dst_h,
            pixels: resized.into_raw(),
        },
        inv_x,
        inv_y,
    ))
}

fn is_cjk_char(ch: char) -> bool {
    matches!(
        ch as u32,
        0x2E80..=0x9FFF | 0xF900..=0xFAFF | 0xFE30..=0xFE4F | 0xFF00..=0xFFEF | 0x20000..=0x2FA1F
    )
}

fn join_ocr_tokens(left: &str, right: &str) -> String {
    let l_last = left.chars().last();
    let r_first = right.chars().next();
    let omit_space = match (l_last, r_first) {
        (Some(lc), Some(rc)) => is_cjk_char(lc) || is_cjk_char(rc),
        _ => true,
    };
    if omit_space {
        format!("{left}{right}")
    } else {
        format!("{left} {right}")
    }
}

/// Merges words on the same `OcrLine` only when horizontal gap `<= 0.65 * median_height`
/// AND `<0.05ms` BGRA8 pixel sampling finds no button border or fill-color jump in the gap.
fn merge_ocr_line_words(frame: &BgraFrame, words: &[RawOcrWord]) -> Vec<RawOcrWord> {
    if words.is_empty() {
        return Vec::new();
    }
    let mut heights: Vec<i32> = words.iter().map(|w| w.rect.height().max(1)).collect();
    heights.sort_unstable();
    let median_h = heights[heights.len() / 2] as f64;
    let max_gap = (0.65 * median_h).ceil() as i32;
    let min_gap = (-0.30 * median_h).floor() as i32;

    let mut out: Vec<RawOcrWord> = Vec::with_capacity(words.len());
    let mut current = words[0].clone();

    for next in &words[1..] {
        let gap = next.rect.left - current.rect.right;
        let overlap_top = current.rect.top.max(next.rect.top);
        let overlap_bot = current.rect.bottom.min(next.rect.bottom);
        let v_overlap = (overlap_bot - overlap_top).max(0);
        let min_h = current.rect.height().min(next.rect.height()).max(1);

        let close_enough = gap >= min_gap && gap <= max_gap && (v_overlap * 2 >= min_h);
        let no_divider =
            close_enough && !has_inter_word_visual_boundary(frame, current.rect, next.rect);

        if no_divider {
            current.text = join_ocr_tokens(&current.text, &next.text);
            current.rect = current.rect.union(next.rect);
        } else {
            out.push(current);
            current = next.clone();
        }
    }
    out.push(current);
    out
}

fn sample_bg_around_word(frame: &BgraFrame, r: RectPx) -> [i32; 3] {
    let fw = frame.width as i32;
    let fh = frame.height as i32;
    let mut sum = [0i32; 3];
    let mut count = 0i32;

    // Sample 1px above and 1px below the word's horizontal span (captures local button surface fill)
    let y_above = (r.top - 1).clamp(0, fh - 1);
    let y_below = r.bottom.clamp(0, fh - 1);
    let step = ((r.width() / 6).max(1)) as usize;
    let mut x = r.left.clamp(0, fw - 1);
    while x < r.right.clamp(0, fw) {
        for &y in &[y_above, y_below] {
            let idx = ((y as usize) * (fw as usize) + (x as usize)) * 4;
            sum[0] += frame.pixels[idx] as i32;
            sum[1] += frame.pixels[idx + 1] as i32;
            sum[2] += frame.pixels[idx + 2] as i32;
            count += 1;
        }
        x += step as i32;
    }

    if count == 0 {
        [0, 0, 0]
    } else {
        [sum[0] / count, sum[1] / count, sum[2] / count]
    }
}

fn color_l1(a: [i32; 3], b: [i32; 3]) -> i32 {
    (a[0] - b[0]).abs() + (a[1] - b[1]).abs() + (a[2] - b[2]).abs()
}

/// Sub-0.05ms BGRA8 inter-word boundary detector preventing adjacent buttons (e.g. `"保存" | "删除"`)
/// from merging into an unclickable gap.
fn has_inter_word_visual_boundary(frame: &BgraFrame, left: RectPx, right: RectPx) -> bool {
    let bg_left = sample_bg_around_word(frame, left);
    let bg_right = sample_bg_around_word(frame, right);
    // 1. Distinct button fill backgrounds (e.g. primary blue button next to secondary neutral button)
    if color_l1(bg_left, bg_right) > 45 {
        return true;
    }

    let fw = frame.width as i32;
    let fh = frame.height as i32;
    let x_start = left.right.clamp(0, fw);
    let x_end = right.left.clamp(0, fw);
    if x_end <= x_start {
        return false;
    }

    let y_top = left.top.min(right.top).clamp(0, fh - 1);
    let y_bot = left.bottom.max(right.bottom).clamp(0, fh);
    let span_h = y_bot - y_top;
    if span_h < 4 {
        return false;
    }

    let bg_ref = [
        (bg_left[0] + bg_right[0]) / 2,
        (bg_left[1] + bg_right[1]) / 2,
        (bg_left[2] + bg_right[2]) / 2,
    ];

    // 2. Scan vertical columns in the gap for a continuous vertical border/separator line
    for x in x_start..x_end {
        let mut border_pixels = 0i32;
        let mut step_edges = 0i32;
        for y in y_top..y_bot {
            let idx = ((y as usize) * (fw as usize) + (x as usize)) * 4;
            let px = [
                frame.pixels[idx] as i32,
                frame.pixels[idx + 1] as i32,
                frame.pixels[idx + 2] as i32,
            ];
            if color_l1(px, bg_ref) > 28 {
                border_pixels += 1;
            }
            if x > 0 {
                let prev_idx = ((y as usize) * (fw as usize) + ((x - 1) as usize)) * 4;
                let prev_px = [
                    frame.pixels[prev_idx] as i32,
                    frame.pixels[prev_idx + 1] as i32,
                    frame.pixels[prev_idx + 2] as i32,
                ];
                if color_l1(px, prev_px) > 30 {
                    step_edges += 1;
                }
            }
        }
        if border_pixels * 100 >= span_h * 65 || step_edges * 100 >= span_h * 65 {
            return true;
        }
    }

    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn solid_bgra(w: u32, h: u32, bgra: [u8; 4]) -> BgraFrame {
        let mut pixels = vec![0u8; (w as usize) * (h as usize) * 4];
        for px in pixels.chunks_exact_mut(4) {
            px.copy_from_slice(&bgra);
        }
        BgraFrame {
            width: w,
            height: h,
            pixels,
        }
    }

    #[test]
    fn merges_cjk_words_on_uniform_surface_without_extra_space() {
        let frame = solid_bgra(200, 50, [245, 245, 245, 255]);
        let words = vec![
            RawOcrWord {
                text: "保".to_string(),
                rect: RectPx {
                    left: 20,
                    top: 12,
                    right: 36,
                    bottom: 32,
                },
            },
            RawOcrWord {
                text: "存".to_string(),
                rect: RectPx {
                    left: 39,
                    top: 12,
                    right: 55,
                    bottom: 32,
                },
            },
        ];
        let merged = merge_ocr_line_words(&frame, &words);
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].text, "保存");
    }

    #[test]
    fn blocks_merging_adjacent_buttons_with_vertical_border_in_gap() {
        let mut frame = solid_bgra(200, 50, [240, 240, 240, 255]);
        // Draw a 1px vertical button divider at x = 60 from y = 8..38
        for y in 8..38usize {
            let idx = (y * 200 + 60) * 4;
            frame.pixels[idx..idx + 4].copy_from_slice(&[180, 180, 180, 255]);
        }
        let words = vec![
            RawOcrWord {
                text: "保存".to_string(),
                rect: RectPx {
                    left: 24,
                    top: 12,
                    right: 56,
                    bottom: 32,
                },
            },
            RawOcrWord {
                text: "删除".to_string(),
                rect: RectPx {
                    left: 65,
                    top: 12,
                    right: 97,
                    bottom: 32,
                },
            },
        ];
        let merged = merge_ocr_line_words(&frame, &words);
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[0].text, "保存");
        assert_eq!(merged[1].text, "删除");
    }

    #[test]
    fn blocks_merging_adjacent_buttons_with_different_background_fills() {
        let mut frame = solid_bgra(200, 50, [240, 240, 240, 255]);
        // Left button [15..58, 8..36] filled with blue BGRA(215, 120, 20, 255)
        for y in 8..36usize {
            for x in 15..58usize {
                let idx = (y * 200 + x) * 4;
                frame.pixels[idx..idx + 4].copy_from_slice(&[215, 120, 20, 255]);
            }
        }
        let words = vec![
            RawOcrWord {
                text: "确定".to_string(),
                rect: RectPx {
                    left: 22,
                    top: 12,
                    right: 54,
                    bottom: 32,
                },
            },
            RawOcrWord {
                text: "取消".to_string(),
                rect: RectPx {
                    left: 63,
                    top: 12,
                    right: 95,
                    bottom: 32,
                },
            },
        ];
        let merged = merge_ocr_line_words(&frame, &words);
        assert_eq!(merged.len(), 2);
    }

    #[test]
    fn incremental_ocr_reuses_all_when_zero_tiles_changed_and_reanchors_origin() {
        let frame = solid_bgra(640, 480, [36, 36, 40, 255]);
        let hashes = compute_tile_hashes(&frame);
        let prev = vec![RawOcrWord {
            text: "连接成功".to_string(),
            rect: RectPx {
                left: 50,
                top: 80,
                right: 140,
                bottom: 104,
            },
        }];
        assert_eq!(
            plan_incremental_ocr(640, 480, &hashes, &hashes, &prev),
            IncrementalOcrPlan::ReuseAll
        );
        // Moving the window on screen updates canvas_origin without invalidating local phrase rects
        let shifted = project_local_phrases_to_abs(&prev, 1.0, 1.0, (300, 120));
        assert_eq!(shifted.len(), 1);
        assert_eq!(
            shifted[0].bounds_abs,
            RectPx {
                left: 350,
                top: 200,
                right: 440,
                bottom: 224,
            }
        );
    }

    #[test]
    fn incremental_ocr_crops_localized_dirty_tile_and_encloses_straddling_phrase() {
        let frame1 = solid_bgra(1024, 768, [30, 30, 30, 255]);
        let mut frame2 = frame1.clone();
        // Mutate a single pixel in tile (3, 2) -> [192..256, 128..192]
        let dirty_idx = (140usize * 1024 + 200) * 4;
        frame2.pixels[dirty_idx] = 240;

        let h1 = compute_tile_hashes(&frame1);
        let h2 = compute_tile_hashes(&frame2);

        // Cached phrase at [80..210, 134..158] straddles the left boundary of the dirty tile!
        // Unrelated header phrase at [20..120, 16..40] must remain untouched outside the crop.
        let prev = vec![
            RawOcrWord {
                text: "工作台标题".to_string(),
                rect: RectPx {
                    left: 20,
                    top: 16,
                    right: 120,
                    bottom: 40,
                },
            },
            RawOcrWord {
                text: "保存状态：未保存".to_string(),
                rect: RectPx {
                    left: 80,
                    top: 134,
                    right: 210,
                    bottom: 158,
                },
            },
        ];

        let plan = plan_incremental_ocr(1024, 768, &h1, &h2, &prev);
        let IncrementalOcrPlan::PartialCrop(region) = plan else {
            panic!("expected PartialCrop, got {plan:?}");
        };
        // Region must fully enclose the straddling phrase [80..210, 134..158] while leaving [20..120, 16..40] outside
        assert!(region.left <= 80 && region.right >= 210);
        assert!(region.top <= 134 && region.bottom >= 158);
        assert!(prev[0].rect.intersect(region).is_empty());

        let merged = merge_partial_ocr_phrases(
            &prev,
            region,
            vec![RawOcrWord {
                text: "保存状态：已保存".to_string(),
                rect: RectPx {
                    left: 80 - region.left,
                    top: 134 - region.top,
                    right: 215 - region.left,
                    bottom: 158 - region.top,
                },
            }],
        );
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[0].text, "工作台标题");
        assert_eq!(merged[1].text, "保存状态：已保存");
        assert_eq!(merged[1].rect.left, 80);
        assert_eq!(merged[1].rect.right, 215);
    }

    #[test]
    fn incremental_ocr_falls_back_to_full_frame_when_large_area_changes() {
        let frame1 = solid_bgra(512, 512, [20, 20, 20, 255]);
        let mut frame2 = frame1.clone();
        // Dirty top-left and bottom-right corners -> bounding box covers 100% of frame (> 45%)
        frame2.pixels[0] = 250;
        let last = ((511 * 512 + 511) * 4) as usize;
        frame2.pixels[last] = 250;

        let h1 = compute_tile_hashes(&frame1);
        let h2 = compute_tile_hashes(&frame2);
        assert_eq!(
            plan_incremental_ocr(512, 512, &h1, &h2, &[]),
            IncrementalOcrPlan::FullFrame
        );
    }
}
