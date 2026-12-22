// SPDX-License-Identifier: MPL-2.0
use super::*;
use crate::protocol::AnnotationStyle;
use crate::win32::{get_window_pid, monitor};

pub(super) struct Mark {
    hwnd: isize,
    owner: isize,
    pid: u32,
    origin: RectPx,
    target: RectPx,
    style: AnnotationStyle,
    text: Option<PillGlyphMask>,
    created: Instant,
    ttl: u64,
    dib: CachedDibSurface,
    last: Option<(i32, i32)>,
}

impl Drop for Mark {
    fn drop(&mut self) {
        unsafe {
            let _ = DestroyWindow(hwnd_from_isize(self.hwnd));
        }
    }
}

impl OverlayBorder {
    pub fn annotate(
        &mut self,
        owner: isize,
        origin: RectPx,
        entries: Vec<(RectPx, AnnotationStyle, Option<String>)>,
        ttl: u64,
    ) -> bool {
        let mut marks = Vec::new();
        for (target, style, label) in entries {
            let hwnd = create_capture_excluded_layered_window();
            if hwnd == 0 {
                return false;
            }
            if unsafe { SetWindowDisplayAffinity(hwnd_from_isize(hwnd), WDA_EXCLUDEFROMCAPTURE) }
                .is_err()
            {
                unsafe {
                    let _ = DestroyWindow(hwnd_from_isize(hwnd));
                }
                return false;
            }
            let mut mark = Mark {
                hwnd,
                owner,
                pid: get_window_pid(owner),
                origin,
                target,
                style,
                text: label.filter(|s| !s.is_empty()).map(|s| glyphs(&s)),
                created: Instant::now(),
                ttl,
                dib: CachedDibSurface::default(),
                last: None,
            };
            if !mark.tick() {
                return false;
            }
            marks.push(mark);
        }
        self.marks = marks;
        true
    }
}

fn label_rect(target: RectPx, screen: RectPx, arrow: bool, w: i32, h: i32) -> RectPx {
    let x = (target.left + target.right) / 2;
    let y = (target.top + target.bottom) / 2;
    let left = if !arrow {
        target.left
    } else if x > screen.left + screen.width() / 2 {
        x - 78 - w
    } else {
        x + 78
    };
    let top = if !arrow {
        target.top - h - 4
    } else if y > screen.top + screen.height() / 2 {
        y - 60 - h
    } else {
        y + 60
    };
    let left = left.clamp(screen.left, (screen.right - w).max(screen.left));
    let top = top.clamp(screen.top, (screen.bottom - h).max(screen.top));
    RectPx {
        left,
        top,
        right: left + w,
        bottom: top + h,
    }
}

impl Mark {
    pub(super) fn tick(&mut self) -> bool {
        let remaining = self
            .ttl
            .saturating_sub(self.created.elapsed().as_millis() as u64);
        if remaining == 0 {
            return false;
        }
        let rect = if self.owner == 0 {
            self.origin
        } else {
            if !window_exists(self.owner) || get_window_pid(self.owner) != self.pid {
                return false;
            }
            if is_window_minimized(self.owner) {
                unsafe {
                    let _ = ShowWindow(hwnd_from_isize(self.hwnd), SW_HIDE);
                }
                self.last = None;
                return true;
            }
            let Some(rect) = get_extended_frame_bounds(self.owner) else {
                return false;
            };
            rect
        };
        let dx = rect.left - self.origin.left;
        let dy = rect.top - self.origin.top;
        if self.last == Some((dx, dy)) && remaining >= 600 {
            return true;
        }
        self.last = Some((dx, dy));
        let t = RectPx {
            left: self.target.left + dx,
            right: self.target.right + dx,
            top: self.target.top + dy,
            bottom: self.target.bottom + dy,
        };
        let Some(screen) = monitor::displays()
            .into_iter()
            .map(|d| d.rect)
            .max_by_key(|r| {
                let i = r.intersect(t);
                i.width() * i.height()
            })
        else {
            return false;
        };
        let arrow = matches!(self.style, AnnotationStyle::Arrow);
        let (w, h) = self
            .text
            .as_ref()
            .map_or((8, 8), |m| (m.width as i32 + 20, m.height as i32 + 8));
        let badge = label_rect(t, screen, arrow, w, h);
        let r = t.union(badge);
        let area = RectPx {
            left: r.left - 10,
            top: r.top - 10,
            right: r.right + 10,
            bottom: r.bottom + 10,
        }
        .intersect(screen);
        if area.is_empty() {
            return false;
        }
        let cx = (t.left + t.right) as f32 * 0.5;
        let cy = (t.top + t.bottom) as f32 * 0.5;
        let rx = (t.width() as f32 * 0.5).max(1.0);
        let ry = (t.height() as f32 * 0.5).max(1.0);
        let ax = if cx < badge.left as f32 {
            badge.left
        } else {
            badge.right
        } as f32;
        let ay = (badge.top + badge.bottom) as f32 * 0.5;
        let len = (ax - cx).hypot(ay - cy).max(1.0);
        let (ux, uy) = ((ax - cx) / len, (ay - cy) / len);
        let alpha = smoothstep(0.0, 600.0, remaining as f32);
        let width = area.width().min(8192);
        let ok = self.dib.blit(
            self.hwnd,
            area.left,
            area.top,
            width,
            area.height(),
            |pixels| {
                for (i, pixel) in pixels.chunks_exact_mut(4).enumerate() {
                    let x = area.left + i as i32 % width;
                    let y = area.top + i as i32 / width;
                    let (px, py) = (x as f32, y as f32);
                    let (dx, dy) = (px - cx, py - cy);
                    let d = match self.style {
                        AnnotationStyle::Arrow => {
                            let mut line = point_segment_distance_and_t(px, py, ax, ay, cx, cy).0;
                            for side in [-5.0, 5.0] {
                                line = line.min(
                                    point_segment_distance_and_t(
                                        px,
                                        py,
                                        cx,
                                        cy,
                                        cx + 12.0 * ux + side * uy,
                                        cy + 12.0 * uy - side * ux,
                                    )
                                    .0,
                                );
                            }
                            line.min((px - ax).hypot(py - ay) - 3.0)
                        }
                        AnnotationStyle::Circle => {
                            (((dx / rx).hypot(dy / ry) - 1.0) * rx.min(ry)).abs()
                        }
                        AnnotationStyle::Box => {
                            let corner = 7.0f32.min(rx.min(ry));
                            let (a, b) = (dx.abs() - rx + corner, dy.abs() - ry + corner);
                            (a.max(0.0).hypot(b.max(0.0)) + a.max(b).min(0.0) - corner).abs()
                        }
                    };
                    let strength = 1.0 - smoothstep(0.9, 2.0, d);
                    let mut color = [0.04, 0.15 + strength * 0.70, 0.25 + strength * 0.75];
                    let mut opacity = 1.0 - smoothstep(2.0, 4.5, d);
                    if arrow {
                        opacity = opacity
                            .max(0.4 * (1.0 - smoothstep(4.0, 10.0, (px - ax).hypot(py - ay))));
                    }
                    if let Some(mask) = &self.text {
                        let (u, v) = (x - badge.left, y - badge.top);
                        if u >= 0 && v >= 0 && u < w && v < h {
                            let g = if u >= 8
                                && v >= 4
                                && u < 8 + mask.width as i32
                                && v < 4 + mask.height as i32
                            {
                                mask.alpha[(v - 4) as usize * mask.width + (u - 8) as usize] as f32
                                    / 255.0
                            } else {
                                0.0
                            };
                            color = [0.02 + g, 0.2 + g, 0.33 + g];
                            opacity = 0.96;
                        }
                    }
                    pixel.copy_from_slice(
                        &pack_premultiplied_bgra_u32(color, opacity * alpha).to_le_bytes(),
                    );
                }
            },
        );
        if ok {
            unsafe {
                let _ = SetWindowPos(
                    hwnd_from_isize(self.hwnd),
                    Some(HWND_TOPMOST),
                    0,
                    0,
                    0,
                    0,
                    SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE,
                );
                let _ = ShowWindow(hwnd_from_isize(self.hwnd), SW_SHOWNOACTIVATE);
            }
        }
        ok
    }
}

#[test]
fn arrow_labels_stay_inside_negative_origin_display() {
    let bounds = RectPx {
        left: -1920,
        top: 0,
        right: 0,
        bottom: 1080,
    };
    for x in [-1919, -1] {
        for y in [1, 1079] {
            let r = label_rect(
                RectPx {
                    left: x,
                    top: y,
                    right: x + 1,
                    bottom: y + 1,
                },
                bounds,
                true,
                180,
                32,
            );
            assert_eq!(r.intersect(bounds).to_xywh(), r.to_xywh());
        }
    }
}
