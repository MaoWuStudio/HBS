// SPDX-License-Identifier: MPL-2.0
use super::*;
use crate::protocol::AnnotationStyle;
use crate::win32::{get_window_pid, monitor};

#[derive(Clone)]
pub(crate) struct Drawing {
    pub rendered: Option<RectPx>,
    pub font: Option<f32>,
    pub background: bool,
    pub alpha: f32,
    pub erasers: Vec<(Vec<(i32, i32)>, f32)>,
    pub target: RectPx,
    pub style: AnnotationStyle,
    pub label: Option<String>,
    pub color: Option<[f32; 3]>,
    pub stroke_px: Option<u16>,
    pub path: Vec<(i32, i32)>,
}

pub(super) struct Mark {
    color: Option<[f32; 3]>,
    stroke_px: Option<u16>,
    path: Vec<(i32, i32)>,
    hwnd: isize,
    pub(super) owner: isize,
    pid: u32,
    pub(super) origin: RectPx,
    target: RectPx,
    style: AnnotationStyle,
    text: Option<guide_text::Label>,
    alpha: f32,
    erasers: Vec<(Vec<(i32, i32)>, f32)>,
    pub(super) area: Option<RectPx>,
    entrance: Option<Instant>,
    selection: Option<(Instant, f32, CachedDibSurface)>,
    pub(super) dib: CachedDibSurface,
    pub(super) last: Option<(i32, i32)>,
}

impl Drop for Mark {
    fn drop(&mut self) {
        unsafe {
            let _ = DestroyWindow(hwnd_from_isize(self.hwnd));
        }
    }
}

// A short corner cut on gentle bends keeps hand-drawn curves flexible.
// Sharp joins, endpoints and arrow geometry are left untouched.
fn smooth(path: &[(i32, i32)]) -> Vec<(i32, i32)> {
    if path.len() < 3 {
        return path.to_vec();
    }
    let mut out = vec![path[0]];
    for w in path.windows(3) {
        let (a, b, c) = (w[0], w[1], w[2]);
        let (x, y, u, v) = (
            (b.0 - a.0) as f64,
            (b.1 - a.1) as f64,
            (c.0 - b.0) as f64,
            (c.1 - b.1) as f64,
        );
        if x * u + y * v > 0.5 * x.hypot(y) * u.hypot(v) {
            let mix = |p: (i32, i32)| ((b.0 * 4 + p.0) / 5, (b.1 * 4 + p.1) / 5);
            out.extend([mix(a), mix(c)]);
        } else {
            out.push(b)
        }
    }
    out.push(*path.last().unwrap());
    out
}

impl Mark {
    pub(super) fn create(owner: isize, origin: RectPx, spec: &Drawing) -> Option<Self> {
        let Drawing {
            rendered: _,
            target,
            style,
            color,
            stroke_px,
            path,
            label,
            alpha,
            background,
            font,
            erasers,
        } = spec.clone();
        let path = if matches!(style, AnnotationStyle::Ink | AnnotationStyle::Highlight) {
            smooth(&path)
        } else {
            path
        };
        let text = if let Some(s) = label.filter(|s| !s.is_empty()) {
            let size = font.unwrap_or_else(|| default_font(owner, origin, style));
            Some(
                guide_text::label(
                    &s,
                    size,
                    color.unwrap_or([1.; 3]),
                    background,
                    (origin.width(), origin.height()),
                )
                .ok()?,
            )
        } else {
            None
        };
        let hwnd = create_capture_excluded_layered_window();
        if hwnd == 0 {
            return None;
        }
        let mut mark = Self {
            hwnd,
            owner,
            pid: get_window_pid(owner),
            origin,
            target,
            style,
            color,
            stroke_px,
            path,
            text,
            alpha,
            erasers,
            dib: CachedDibSurface::default(),
            last: None,
            area: None,
            selection: None,
            entrance: None,
        };
        unsafe {
            SetWindowDisplayAffinity(hwnd_from_isize(hwnd), WDA_EXCLUDEFROMCAPTURE).ok()?;
        }
        if !mark.render() || mark.area.is_none() {
            return None;
        }
        Some(mark)
    }
}

pub(super) fn default_font(owner: isize, origin: RectPx, style: AnnotationStyle) -> f32 {
    let scale = if owner != 0 {
        get_window_dpi_and_scale(owner).1 as f32
    } else {
        use windows::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
        let (mut dx, mut dy) = (96, 96);
        if let Some(d) = monitor::displays().into_iter().find(|d| d.rect == origin) {
            unsafe {
                let _ = GetDpiForMonitor(d.handle, MDT_EFFECTIVE_DPI, &mut dx, &mut dy);
            }
        }
        dx as f32 / 96.
    };
    (if matches!(style, AnnotationStyle::Text) {
        24.
    } else {
        17.
    }) * scale.max(origin.height() as f32 / 1080.)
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
    // Selection feedback is painted only to the local window. Never copy its
    // handles or intermediate sizes into a model observation.
    pub(super) fn local_bounds(&self) -> Option<RectPx> {
        let area = self.area?;
        let (dx, dy) = self.last?;
        Some(RectPx {
            left: area.left - dx,
            right: area.right - dx,
            top: area.top - dy,
            bottom: area.bottom - dy,
        })
    }
    pub(super) fn present_new(&mut self) {
        if matches!(self.style, AnnotationStyle::Text) && motion_enabled() {
            self.entrance = Some(Instant::now());
            self.animate_entrance();
        }
        self.present();
    }

    fn animate_entrance(&mut self) {
        let (Some(start), Some(area)) = (self.entrance, self.area) else {
            return;
        };
        let (offset, opacity) = bubble_frame(start.elapsed(), area.height());
        if !self.dib.upload(
            self.hwnd,
            area.left,
            area.top + offset,
            HDC::default(),
            opacity,
        ) {
            // Retry the full, stationary surface on the next tick.
            self.last = None;
            self.entrance = None;
        } else if opacity == 255 && offset == 0 {
            self.entrance = None;
        }
    }

    pub(super) fn show_selection(&mut self, scale: f32) {
        self.entrance = None;
        self.selection = Some((Instant::now(), scale, CachedDibSurface::default()));
        self.animate_selection();
    }

    fn animate_selection(&mut self) -> bool {
        let Some((start, scale, surface)) = &mut self.selection else {
            return false;
        };
        let Some(area) = self.area else { return false };
        let t = start.elapsed().as_secs_f32();
        if t >= 0.48 {
            return false;
        }
        let k = 1. + (scale.recip() - 1.) * (1. - (t / 0.17).min(1.)).powi(3);
        let w = (area.width() as f32 * k).round().max(1.) as i32;
        let h = (area.height() as f32 * k).round().max(1.) as i32;
        if w > self.origin.width() || h > self.origin.height() {
            return false;
        }
        let source = self.dib.pixels();
        let sw = self.dib.width;
        let sh = self.dib.height;
        let (left, top) = if matches!(self.style, AnnotationStyle::Text) {
            (area.left, area.top)
        } else {
            (area.left + (sw - w) / 2, area.top + (sh - h) / 2)
        };
        surface.blit(self.hwnd, left, top, w, h, |buf| {
            for (i, pixel) in buf.chunks_exact_mut(4).enumerate() {
                let x = i as i32 % w;
                let y = i as i32 / w;
                let u = x * sw / w;
                let v = y * sh / h;
                let j = ((v * sw + u) * 4) as usize;
                pixel.copy_from_slice(&source[j..j + 4]);
                let dx = x.min(w - 1 - x);
                let dy = y.min(h - 1 - y);
                let handle = (dx <= 6 || (x - w / 2).abs() <= 3)
                    && (dy <= 6 || (y - h / 2).abs() <= 3)
                    && (dx <= 6 || dy <= 6);
                if handle || dx.min(dy) == 3 {
                    let shade = if handle || (x + y) % 10 < 5 { 255 } else { 0 };
                    pixel.copy_from_slice(&[shade, shade, shade, 255]);
                }
            }
        })
    }

    fn render(&mut self) -> bool {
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
                self.area = None;
                return true;
            }
            let Some(rect) = get_extended_frame_bounds(self.owner) else {
                return false;
            };
            rect
        };
        let dx = rect.left - self.origin.left;
        let dy = rect.top - self.origin.top;
        if self.last == Some((dx, dy)) {
            if self.entrance.is_some() {
                self.animate_entrance();
                return true;
            }
            if self.selection.is_none() || self.animate_selection() {
                return true;
            }
            self.selection = None;
        }
        self.entrance = None;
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
            .filter(|r| self.owner != 0 || *r == self.origin)
            .max_by_key(|r| {
                let i = r.intersect(t);
                i64::from(i.width()) * i64::from(i.height())
            })
        else {
            return false;
        };
        // A path already includes the arrowhead. Only point/region arrows need an automatic shaft.
        let path_arrow = matches!(self.style, AnnotationStyle::Arrow) && !self.path.is_empty();
        let arrow = matches!(self.style, AnnotationStyle::Arrow) && !path_arrow;
        let (w, h) = self.text.as_ref().map_or((8, 8), |m| (m.width, m.height));
        let badge = if matches!(self.style, AnnotationStyle::Text) {
            let left =
                ((t.left + t.right) / 2).clamp(screen.left, (screen.right - w).max(screen.left));
            let top =
                ((t.top + t.bottom) / 2).clamp(screen.top, (screen.bottom - h).max(screen.top));
            RectPx {
                left,
                top,
                right: left + w,
                bottom: top + h,
            }
        } else if path_arrow {
            let (x, y) = self.path[0];
            let tail = RectPx {
                left: x + dx,
                top: y + dy,
                right: x + dx + 1,
                bottom: y + dy + 1,
            };
            label_rect(tail, screen, false, w, h)
        } else {
            label_rect(t, screen, arrow, w, h)
        };
        let r = if matches!(self.style, AnnotationStyle::Text) {
            badge
        } else if arrow || self.text.is_some() {
            t.union(badge)
        } else {
            t
        };
        let padding = 10 + i32::from(self.stroke_px.unwrap_or(0)) / 2;
        let area = RectPx {
            left: r.left - padding,
            top: r.top - padding,
            right: r.right + padding,
            bottom: r.bottom + padding,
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
        let width = area.width().min(8192);
        self.area = Some(RectPx {
            right: area.left + width,
            bottom: area.top + area.height().min(8192),
            ..area
        });
        let pen = f32::from(self.stroke_px.unwrap_or(4)) / 2.0;
        let ok = self.dib.blit(
            self.hwnd,
            area.left,
            area.top,
            width,
            area.height(),
            |pixels| {
                if !self.path.is_empty() {
                    pixels.fill(0);
                    paint_path(
                        pixels,
                        width,
                        (area.left - dx, area.top - dy),
                        &self.path,
                        pen,
                        self.color.unwrap_or(if path_arrow {
                            [0.05, 0.72, 1.0]
                        } else {
                            [1.0, 0.46, 0.04]
                        }),
                        self.alpha
                            * if matches!(self.style, AnnotationStyle::Highlight) {
                                0.34
                            } else {
                                1.
                            },
                    );
                    if self.text.is_none() {
                        erase(
                            pixels,
                            width,
                            (area.left - dx, area.top - dy),
                            &self.erasers,
                        );
                        return;
                    }
                }
                for (i, pixel) in pixels.chunks_exact_mut(4).enumerate() {
                    let x = area.left + i as i32 % width;
                    let y = area.top + i as i32 / width;
                    let (px, py) = (x as f32, y as f32);
                    let (dx, dy) = (px - cx, py - cy);
                    let d = match self.style {
                        AnnotationStyle::Text | AnnotationStyle::Ink => f32::INFINITY,
                        AnnotationStyle::Highlight if !self.path.is_empty() => f32::INFINITY,
                        AnnotationStyle::Highlight => ((dx.abs() - rx).max(dy.abs() - ry)).max(0.0),
                        AnnotationStyle::Arrow if path_arrow => f32::INFINITY,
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
                    if matches!(self.style, AnnotationStyle::Highlight) {
                        color = self.color.unwrap_or([1.0, 0.75, 0.08]);
                        opacity = 0.34 * (1.0 - smoothstep(0.0, 1.0, d));
                    } else if self.color.is_some() || self.stroke_px.is_some() {
                        color = self.color.unwrap_or([0.05, 0.72, 1.0]);
                        opacity = 1.0 - smoothstep(pen - 0.5, pen + 0.5, d);
                    }
                    if let Some(mask) = &self.text {
                        let (u, v) = (x - badge.left, y - badge.top);
                        if u >= 0 && v >= 0 && u < w && v < h {
                            let k = ((v * w + u) * 4) as usize;
                            let fg = &mask.pixels[k..k + 4];
                            let back = if self.path.is_empty() {
                                pack_premultiplied_bgra_u32(color, opacity).to_le_bytes()
                            } else {
                                [pixel[0], pixel[1], pixel[2], pixel[3]]
                            };
                            for i in 0..4 {
                                pixel[i] = (fg[i] as f32 * self.alpha
                                    + back[i] as f32 * (1. - fg[3] as f32 / 255.))
                                    .round() as u8;
                            }
                            continue;
                        }
                    }
                    if opacity == 0.0 && !self.path.is_empty() {
                        continue;
                    }
                    pixel.copy_from_slice(
                        &pack_premultiplied_bgra_u32(color, opacity * self.alpha).to_le_bytes(),
                    );
                }
                erase(
                    pixels,
                    width,
                    (area.left - dx, area.top - dy),
                    &self.erasers,
                );
            },
        );
        ok
    }

    pub(super) fn tick(&mut self) -> bool {
        let old = self.last;
        let ok = self.render();
        if ok && old != self.last && self.area.is_some() {
            self.present();
        }
        ok
    }
    pub(super) fn present(&self) {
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
        crate::timing::guide_presented();
    }
}

fn motion_enabled() -> bool {
    use windows::Win32::UI::WindowsAndMessaging::{
        SPI_GETCLIENTAREAANIMATION, SystemParametersInfoW,
    };
    let mut enabled = 0i32;
    unsafe {
        SystemParametersInfoW(
            SPI_GETCLIENTAREAANIMATION,
            0,
            Some(std::ptr::addr_of_mut!(enabled).cast()),
            Default::default(),
        )
        .is_ok()
            && enabled != 0
    }
}

fn bubble_frame(elapsed: Duration, height: i32) -> (i32, u8) {
    let remaining = (1. - elapsed.as_secs_f32() / 0.18).max(0.).powi(3);
    let travel = (height as f32 * 0.1).clamp(3., 12.);
    (
        (travel * remaining).round() as i32,
        (255. - 185. * remaining).round() as u8,
    )
}

#[test]
fn bubble_animation_keeps_the_complete_guide_in_capture() {
    use crate::observer::capture::BgraFrame;
    use windows::Win32::System::Com::{COINIT_MULTITHREADED, CoInitializeEx, CoUninitialize};
    let Some(display) = monitor::displays().into_iter().next() else {
        eprintln!("No display for hidden bubble test");
        return;
    };
    let origin = display.rect;
    let spec = Drawing {
        rendered: None,
        target: origin,
        color: None,
        stroke_px: None,
        label: Some("你好 👋".into()),
        style: AnnotationStyle::Text,
        path: vec![],
        font: Some(24.),
        background: true,
        alpha: 1.,
        erasers: vec![],
    };
    let initialized = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok();
    let mark = Mark::create(0, origin, &spec);
    if initialized {
        unsafe { CoUninitialize() }
    }
    // A headless CI worker may lack a compositor or capture exclusion.
    let Some(mark) = mark else {
        eprintln!("No capture-excluded layer for hidden bubble test");
        return;
    };
    let area = mark.area.unwrap();
    let frame = BgraFrame {
        width: area.width() as u32,
        height: area.height() as u32,
        pixels: vec![0; mark.dib.pixels().len()],
    };
    let mut overlay = OverlayBorder::new();
    overlay.marks.push(mark);
    let capture = |o: &OverlayBorder| o.composite(0, area, &frame).unwrap().pixels;
    let expected = capture(&overlay);
    assert!(expected.iter().any(|v| *v != 0));
    // Upload to the real layered window but never show it on the desktop.
    for ms in [0, 66, 200] {
        let mark = &mut overlay.marks[0];
        mark.entrance = Some(Instant::now() - Duration::from_millis(ms));
        mark.animate_entrance();
        assert!(mark.last.is_some());
        assert!(!unsafe { IsWindowVisible(hwnd_from_isize(mark.hwnd)) }.as_bool());
        assert_eq!(capture(&overlay), expected);
    }
    assert!(overlay.marks[0].entrance.is_none());
}

#[test]
fn bubble_eases_into_exact_final_bounds_without_expiring() {
    let mut previous = bubble_frame(Duration::ZERO, 80);
    assert_eq!(previous, (8, 70));
    for ms in [33, 66, 99, 132, 165, 180, 30000] {
        let frame = bubble_frame(Duration::from_millis(ms), 80);
        assert!(frame.0 <= previous.0 && frame.1 >= previous.1);
        if ms >= 180 {
            assert_eq!(frame, (0, 255));
        }
        previous = frame;
    }
}

fn erase(pixels: &mut [u8], width: i32, origin: (i32, i32), erasers: &[(Vec<(i32, i32)>, f32)]) {
    if erasers.is_empty() {
        return;
    }
    let mut mask = vec![0; pixels.len()];
    for (p, r) in erasers {
        paint_path(&mut mask, width, origin, p, *r, [0.; 3], 1.);
    }
    for (dst, m) in pixels.chunks_exact_mut(4).zip(mask.chunks_exact(4)) {
        for ch in dst {
            *ch = (*ch as u16 * (255 - m[3] as u16) / 255) as u8;
        }
    }
}

// Rasterize a narrow strip around each segment, not every segment for every
// pixel. Keep coordinates in the original canvas even on a negative monitor.
fn paint_path(
    pixels: &mut [u8],
    width: i32,
    origin: (i32, i32),
    path: &[(i32, i32)],
    radius: f32,
    rgb: [f32; 3],
    alpha: f32,
) {
    let height = (pixels.len() / 4) as i32 / width;
    let local = |(x, y): (i32, i32)| ((x - origin.0) as f32, (y - origin.1) as f32);
    for pair in path.windows(2) {
        let (ax, ay) = local(pair[0]);
        let (bx, by) = local(pair[1]);
        let pad = radius + 1.0;
        let x_at = |y: f32| ax + (bx - ax) * ((y - ay) / (by - ay)).clamp(0.0, 1.0);
        for y in ((ay.min(by) - pad).floor() as i32).max(0)
            ..((ay.max(by) + pad).ceil() as i32).min(height)
        {
            let (x0, x1) = if ay == by {
                (ax, bx)
            } else {
                (x_at(y as f32 - pad), x_at(y as f32 + pad))
            };
            for x in ((x0.min(x1) - pad).floor() as i32).max(0)
                ..((x0.max(x1) + pad).ceil() as i32).min(width)
            {
                let d = point_segment_distance_and_t(x as f32, y as f32, ax, ay, bx, by).0;
                let coverage = 1.0 - smoothstep(radius - 0.5, radius + 0.5, d);
                let i = ((y * width + x) * 4) as usize;
                let ink = pack_premultiplied_bgra_u32(rgb, coverage * alpha).to_le_bytes();
                if ink[3] > pixels[i + 3] {
                    pixels[i..i + 4].copy_from_slice(&ink);
                }
            }
        }
    }
}

#[test]
fn passive_guides_survive_replies_and_pause_until_cleared_or_stopped() {
    use crate::actuator::{ActiveTurnState, execute_turn_ended};
    use crate::protocol::TurnEndedRequest;

    // Simulate an already painted monitor guide. No pixels are put on screen.
    let guide = || {
        let rect = RectPx {
            left: 0,
            top: 0,
            right: 40,
            bottom: 40,
        };
        Mark {
            hwnd: 0,
            owner: 0,
            pid: 0,
            origin: rect,
            target: rect,
            style: AnnotationStyle::Box,
            color: None,
            stroke_px: None,
            path: vec![],
            text: None,
            alpha: 1.,
            erasers: vec![],
            area: None,
            selection: None,
            entrance: None,
            dib: CachedDibSurface::default(),
            last: Some((0, 0)),
        }
    };
    let mut overlay = OverlayBorder::new();
    let mut state = ActiveTurnState::new();
    let mut finish = |overlay: &mut OverlayBorder, reason: &str| {
        execute_turn_ended(
            TurnEndedRequest {
                reason: Some(reason.to_owned()),
                ..Default::default()
            },
            &mut state,
            overlay,
        );
    };
    for reason in ["turn_ended", "pause", "turn_ended"] {
        overlay.marks.push(guide());
        finish(&mut overlay, reason);
        overlay.tick();
        assert!(!overlay.is_active() && overlay.needs_tick());
    }
    assert_eq!(overlay.marks.len(), 3);
    overlay.clear_annotations();
    assert!(!overlay.needs_tick());
    for reason in ["stop", "shutdown"] {
        overlay.marks.push(guide());
        finish(&mut overlay, reason);
        assert!(!overlay.needs_tick(), "{reason}");
    }
}

#[test]
fn ink_uses_transparent_background_and_clips_to_display() {
    let mut pixels = vec![0u8; 16 * 16 * 4];
    paint_path(
        &mut pixels,
        16,
        (-100, 0),
        &[(-110, 3), (-92, 3), (-92, 30)],
        1.5,
        [1.0, 0.0, 0.0],
        1.0,
    );
    let pixel = |x: usize, y: usize| &pixels[(y * 16 + x) * 4..(y * 16 + x + 1) * 4];
    assert_eq!(pixel(0, 3), &[0, 0, 255, 255]);
    assert_eq!(pixel(8, 14), &[0, 0, 255, 255]);
    assert_eq!(pixel(2, 12), &[0; 4]);
}

#[test]
fn path_eraser_preserves_both_sides_and_corners() {
    let mut buf = vec![255; 40 * 40 * 4];
    erase(&mut buf, 40, (-40, 0), &[(vec![(-20, 1), (-20, 38)], 5.)]);
    for x in [0, 10, 20, 30] {
        assert_eq!(buf[(40 * 20 + x) * 4 + 3], if x == 20 { 0 } else { 255 });
    }
    let square = [(0, 0), (20, 0), (20, 20), (0, 20), (0, 0)];
    assert_eq!(smooth(&square), square);
    let curve = [(0, 0), (20, 0), (40, 4)];
    assert_eq!(smooth(&curve), [(0, 0), (16, 0), (24, 0), (40, 4)]);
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
