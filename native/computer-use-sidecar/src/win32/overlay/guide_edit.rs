// SPDX-License-Identifier: MPL-2.0
use super::{
    annotations::{Mark, default_font},
    *,
};
use crate::protocol::{AnnotationStyle, GuideEdit, GuideOp};
use std::rc::Rc;
type Point = (i32, i32);
type Tint = Option<([f32; 3], f32)>;

// Keep geometry only. Old versions share untouched paths, never HWNDs or screen pixels.
#[derive(Clone, Default)]
struct Scene {
    items: Vec<Rc<Drawing>>,
    selected: Vec<usize>,
}
pub(super) struct Layer {
    owner: isize,
    pid: u32,
    origin: RectPx,
    state: Scene,
    undo: Vec<Scene>,
    clipboard: Vec<Rc<Drawing>>,
}
fn inside((x, y): Point, polygon: &[Point]) -> bool {
    let mut hit = false;
    for (&(a, b), &(c, d)) in polygon.iter().zip(polygon.iter().cycle().skip(1)) {
        if (b > y) != (d > y)
            && f64::from(x - a) < f64::from(c - a) * f64::from(y - b) / f64::from(d - b)
        {
            hit = !hit;
        }
    }
    hit
}
fn center(r: RectPx) -> Point {
    (r.left + r.width() / 2, r.top + r.height() / 2)
}
fn transform(d: &mut Drawing, anchor: Point, delta: Point, scale: f64, max: RectPx) -> bool {
    // Reject unrepresentable geometry before converting any transformed
    // vertices. Huge scales or repeated edits must not wrap to another monitor.
    let representable = |(x, y): Point| {
        let xx = f64::from(anchor.0 + delta.0) + (f64::from(x) - f64::from(anchor.0)) * scale;
        let yy = f64::from(anchor.1 + delta.1) + (f64::from(y) - f64::from(anchor.1)) * scale;
        xx.abs() < f64::from(i32::MAX) / 8. && yy.abs() < f64::from(i32::MAX) / 8.
    };
    if !representable((d.target.left, d.target.top))
        || !representable((d.target.right, d.target.bottom))
        || d.erasers.iter().any(|(points, r)| {
            !points.iter().copied().all(representable)
                || f64::from(*r) * scale > f64::from(i32::MAX) / 8.
        })
    {
        return false;
    }
    let map = |(x, y): Point| {
        (
            anchor.0 + delta.0 + (f64::from(x - anchor.0) * scale).round() as i32,
            anchor.1 + delta.1 + (f64::from(y - anchor.1) * scale).round() as i32,
        )
    };
    let r = d.target;
    let (x, y) = map(center(r));
    if x < max.left || x >= max.right || y < max.top || y >= max.bottom {
        return false;
    }
    let (left, top) = map((r.left, r.top));
    let (right, bottom) = map((r.right, r.bottom));
    d.target = RectPx {
        left,
        top,
        right: right.max(left + 1),
        bottom: bottom.max(top + 1),
    };
    if d.label.is_some() {
        d.font = d.font.map(|s| s * scale as f32);
        if d.font.is_some_and(|s| s < 1. || s > max.height() as f32) {
            return false;
        }
    }
    if scale != 1. {
        d.stroke_px = Some(
            (f64::from(d.stroke_px.unwrap_or(4)) * scale)
                .round()
                .max(1.) as u16,
        );
    }
    for p in &mut d.path {
        *p = map(*p);
    }
    for (eraser, radius) in &mut d.erasers {
        for p in eraser {
            *p = map(*p);
        }
        *radius *= scale as f32;
    }
    true
}

impl Layer {
    fn matches(&self, owner: isize, origin: RectPx) -> bool {
        self.owner == owner && (owner != 0 || self.origin == origin)
    }
    fn edit(&self, edit: &GuideEdit, path: Vec<Point>, factor: f64, tint: Tint) -> Option<Scene> {
        use GuideOp::*;
        let mut scene = self.state.clone();
        let op = edit.op;
        if (op == Scale) != edit.scale.is_some()
            || (op == Recolor) != tint.is_some()
            || (op == Move && edit.delta.is_none())
            || (edit.delta.is_some() && !matches!(op, Move | Paste))
            || (edit.width.is_some() && op != Erase)
            || (edit.path.is_some() && edit.target.is_some())
            || (matches!(op, Undo | Paste) && (edit.target.is_some() || edit.path.is_some()))
        {
            return None;
        }
        if op == Undo {
            return self.undo.last().cloned();
        }
        let delta = edit
            .delta
            .unwrap_or(if op == Paste { [18., 18.] } else { [0., 0.] })
            .map(|v| v * factor);
        let max = self.origin.width().max(self.origin.height()) as f64;
        let scale = edit.scale.unwrap_or(1.);
        if !delta.iter().all(|v| v.is_finite() && v.abs() <= max) || !(scale > 0. && scale <= max) {
            return None;
        }
        let shift = (delta[0].round() as i32, delta[1].round() as i32);
        if op == Paste {
            let first = scene.items.len();
            scene.items.extend(self.clipboard.iter().cloned());
            scene.selected = (first..scene.items.len()).collect();
        } else if op == Erase {
            let radius = edit.width.unwrap_or(24.) * factor / 2.;
            if path.len() < 2 || !(radius > 0. && radius <= max) {
                return None;
            }
            let r = radius.ceil() as i32;
            let bounds = path
                .iter()
                .map(|&(x, y)| RectPx {
                    left: x - r,
                    top: y - r,
                    right: x + r + 1,
                    bottom: y + r + 1,
                })
                .reduce(RectPx::union)?;
            scene.selected.clear();
            let mut touched = false;
            for item in &mut scene.items {
                if !bounds
                    .intersect(item.rendered.unwrap_or(item.target))
                    .is_empty()
                {
                    Rc::make_mut(item)
                        .erasers
                        .push((path.clone(), radius as f32));
                    touched = true;
                }
            }
            return touched.then_some(scene);
        } else if edit.path.is_some() {
            if path.len() < 3 {
                return None;
            }
            scene.selected = scene
                .items
                .iter()
                .enumerate()
                .filter_map(|(i, d)| {
                    inside(center(d.rendered.unwrap_or(d.target)), &path).then_some(i)
                })
                .collect();
        } else {
            scene.selected = match edit.target.as_deref() {
                Some("last_text") => vec![
                    scene
                        .items
                        .iter()
                        .rposition(|d| matches!(d.style, AnnotationStyle::Text))?,
                ],
                Some("last") => vec![scene.items.len().checked_sub(1)?],
                None | Some("selection") => scene.selected,
                _ => return None,
            }
        }
        let bounds = scene
            .selected
            .iter()
            .map(|&i| scene.items[i].target)
            .reduce(RectPx::union)?;
        if op == Delete {
            for &i in scene.selected.iter().rev() {
                scene.items.remove(i);
            }
            scene.selected.clear();
        } else if !matches!(op, Select | Copy) {
            for &i in &scene.selected {
                let d = Rc::make_mut(&mut scene.items[i]);
                if let Some((color, alpha)) = tint {
                    d.color = Some(color);
                    d.alpha = alpha;
                }
                if !transform(d, center(bounds), shift, scale, self.origin) {
                    return None;
                }
            }
        }
        Some(scene)
    }
}

impl OverlayBorder {
    pub(crate) fn annotate(
        &mut self,
        owner: isize,
        origin: RectPx,
        mut entries: Vec<Drawing>,
        current: impl Fn() -> bool,
    ) -> bool {
        self.tick_guides();
        let pos = self.guides.iter().position(|l| l.matches(owner, origin));
        let base = pos.map_or(origin, |i| self.guides[i].origin);
        let mut marks = vec![];
        for d in &mut entries {
            if !current() {
                return false;
            }
            if d.label.is_some() && d.font.is_none() {
                d.font = Some(default_font(owner, origin, d.style));
            }
            if base != origin {
                let shift = (base.left - origin.left, base.top - origin.top);
                if !transform(d, (0, 0), shift, 1., base) {
                    return false;
                }
            }
            let Some(mark) = Mark::create(owner, base, d) else {
                return false;
            };
            d.rendered = mark.local_bounds();
            marks.push(mark);
        }
        if !current() {
            return false;
        }
        for m in &mut marks {
            m.present_new();
        }
        let index = pos.unwrap_or_else(|| {
            self.guides.push(Layer {
                owner,
                pid: get_window_pid(owner),
                origin,
                state: Scene::default(),
                undo: vec![],
                clipboard: vec![],
            });
            self.guides.len() - 1
        });
        let layer = &mut self.guides[index];
        layer.undo.push(layer.state.clone());
        let start = layer.state.items.len();
        layer.state.items.extend(entries.into_iter().map(Rc::new));
        layer.state.selected = (start..layer.state.items.len()).collect();
        self.marks.extend(marks);
        self.guide_revision += 1;
        true
    }
    pub(crate) fn edit_guides(
        &mut self,
        owner: isize,
        origin: RectPx,
        edit: &GuideEdit,
        mut path: Vec<Point>,
        factor: f64,
        tint: Tint,
        current: impl Fn() -> bool,
    ) -> bool {
        self.tick_guides();
        let Some(layer) = self.guides.iter_mut().find(|l| l.matches(owner, origin)) else {
            return false;
        };
        for p in &mut path {
            p.0 += layer.origin.left - origin.left;
            p.1 += layer.origin.top - origin.top;
        }
        let Some(mut next) = layer.edit(edit, path, factor, tint) else {
            return false;
        };
        // Stage changed objects in hidden windows. Keep previous DIBs and HWNDs
        // untouched until the whole edit and its control epoch are valid.
        let matches = |m: &Mark| m.owner == owner && m.origin == layer.origin;
        let mut reusable = std::collections::HashMap::new();
        if self.marks.iter().filter(|m| matches(m)).count() == layer.state.items.len() {
            for (index, d) in layer.state.items.iter().enumerate() {
                reusable.insert(Rc::as_ptr(d), index);
            }
        }
        let mut staged = Vec::with_capacity(next.items.len());
        for d in &mut next.items {
            if !current() {
                return false;
            }
            if let Some(index) = reusable.remove(&Rc::as_ptr(d)) {
                staged.push(Err(index));
                continue;
            }
            let Some(m) = Mark::create(owner, layer.origin, d) else {
                return false;
            };
            if d.rendered != m.local_bounds() {
                Rc::make_mut(d).rendered = m.local_bounds();
            }
            staged.push(Ok(m));
        }
        if !current() {
            return false;
        }
        let (existing, rest): (Vec<_>, Vec<_>) = std::mem::take(&mut self.marks)
            .into_iter()
            .partition(matches);
        self.marks = rest;
        let mut existing: Vec<_> = existing.into_iter().map(Some).collect();
        for (i, slot) in staged.into_iter().enumerate() {
            let mut mark = slot
                .unwrap_or_else(|index| existing[index].take().expect("one-to-one retained guide"));
            if next.selected.contains(&i)
                && matches!(
                    edit.op,
                    GuideOp::Scale | GuideOp::Move | GuideOp::Select | GuideOp::Paste
                )
            {
                mark.show_selection(edit.scale.unwrap_or(1.) as f32);
            }
            mark.present();
            self.marks.push(mark);
        }
        if edit.op == GuideOp::Copy {
            layer.clipboard = next
                .selected
                .iter()
                .map(|&i| next.items[i].clone())
                .collect();
        }
        match edit.op {
            GuideOp::Undo => {
                layer.undo.pop();
            }
            GuideOp::Copy | GuideOp::Select => {}
            _ => layer.undo.push(layer.state.clone()),
        }
        layer.state = next;
        self.guide_revision += 1;
        true
    }

    pub(super) fn tick_guides(&mut self) {
        let removed: Vec<_> = self
            .guides
            .iter()
            .filter(|l| {
                l.owner == 0
                    && !super::super::monitor::displays()
                        .iter()
                        .any(|m| m.rect == l.origin)
            })
            .map(|l| l.origin)
            .collect();
        self.guides.retain(|layer| {
            if layer.owner == 0 {
                !removed.contains(&layer.origin)
            } else {
                window_exists(layer.owner) && get_window_pid(layer.owner) == layer.pid
            }
        });
        self.marks.retain_mut(|m| {
            let old = m.last;
            let keep = !(m.owner == 0 && removed.contains(&m.origin)) && m.tick();
            if !keep || old != m.last {
                self.guide_revision += 1;
            }
            keep
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn drawing(x: i32, text: bool) -> Rc<Drawing> {
        Rc::new(Drawing {
            rendered: None,
            target: RectPx {
                left: x - 10,
                top: 40,
                right: x + 10,
                bottom: 60,
            },
            color: None,
            stroke_px: Some(4),
            label: text.then(|| "👋".into()),
            style: if text {
                AnnotationStyle::Text
            } else {
                AnnotationStyle::Ink
            },
            path: vec![(x - 10, 50), (x + 10, 50)],
            font: Some(20.),
            background: true,
            alpha: 1.,
            erasers: vec![],
        })
    }

    #[test]
    fn local_edits_target_the_group_and_keep_undo_and_clipboard_independent() {
        let mut layer = Layer {
            owner: 0,
            pid: 0,
            origin: RectPx {
                left: -400,
                top: 0,
                right: 0,
                bottom: 200,
            },
            state: Scene {
                items: vec![
                    drawing(-350, false),
                    drawing(-202, false),
                    drawing(-198, false),
                    drawing(-55, false),
                    drawing(-20, true),
                ],
                selected: vec![],
            },
            clipboard: vec![],
            undo: vec![],
        };
        let op = |value| serde_json::from_value::<GuideEdit>(value).unwrap();
        let lasso = vec![(-240, 10), (-160, 10), (-160, 90), (-240, 90)];
        use serde_json::json;
        let remove = op(json!({"op":"delete","path":[[0,0]]}));
        assert!(layer.edit(&remove, vec![], 1., None).is_none());
        layer.undo.push(layer.state.clone());
        layer.state = layer.edit(&remove, lasso.clone(), 1., None).unwrap();
        assert_eq!(
            layer
                .state
                .items
                .iter()
                .map(|d| center(d.target).0)
                .collect::<Vec<_>>(),
            [-350, -55, -20]
        );
        layer.state = layer
            .edit(&op(json!({"op":"undo"})), vec![], 1., None)
            .unwrap();
        assert_eq!(layer.state.items.len(), 5);
        let scale = op(json!({"op":"scale","target":"last_text","scale":2.0}));
        let enlarged = layer.edit(&scale, vec![], 1., None).unwrap();
        assert_eq!(enlarged.items[4].font, Some(40.));
        assert_eq!(layer.state.items[4].font, Some(20.));
        let group = layer
            .edit(&op(json!({"op":"select","path":[[0,0]]})), lasso, 1., None)
            .unwrap();
        assert_eq!(group.selected, [1, 2]);
        layer.state = group;
        let moved = layer
            .edit(&op(json!({"op":"move","delta":[5,10]})), vec![], 2., None)
            .unwrap();
        assert_eq!(center(moved.items[1].target), (-192, 70));
        layer.clipboard = vec![layer.state.items[1].clone(), layer.state.items[2].clone()];
        let pasted = layer
            .edit(&op(json!({"op":"paste"})), vec![], 1., None)
            .unwrap();
        assert_eq!(pasted.selected, [5, 6]);
        assert_eq!(center(pasted.items[5].target), (-184, 68));
        assert!(
            layer
                .edit(&op(json!({"op":"scale","scale":0})), vec![], 1., None)
                .is_none()
        );
    }

    #[test]
    fn hidden_window_patch_is_scoped_and_cancelled_strokes_do_not_commit() {
        // Exercise the real DIB + encoder without ever calling present().
        let Some(display) = super::super::super::monitor::displays().into_iter().next() else {
            return;
        };
        let origin = display.rect;
        let (cx, cy) = center(origin);
        let mut spec = (*drawing(cx, false)).clone();
        spec.target = RectPx {
            left: cx - 12,
            right: cx + 12,
            top: cy - 10,
            bottom: cy + 10,
        };
        spec.path = vec![(cx - 12, cy), (cx + 12, cy)];
        spec.alpha = 0.5;
        let mut overlay = OverlayBorder::new();
        assert!(!overlay.annotate(0, origin, vec![spec.clone()], || false));
        assert!(overlay.marks.is_empty() && overlay.guides.is_empty());
        let Some(mark) = Mark::create(0, origin, &spec) else {
            // A headless worker may not have a compositor. No capture-exclusion
            // guarantee means the overlay must remain unavailable there.
            assert!(overlay.marks.is_empty());
            return;
        };
        overlay.marks.push(mark);
        overlay.guides.push(Layer {
            owner: 0,
            pid: 0,
            origin,
            state: Scene {
                items: vec![Rc::new(spec)],
                selected: vec![0],
            },
            undo: vec![],
            clipboard: vec![],
        });
        let frame = crate::observer::capture::BgraFrame {
            width: 4,
            height: 4,
            pixels: vec![0; 64],
        };
        let bounds = RectPx {
            left: cx - 2,
            right: cx + 2,
            top: cy - 2,
            bottom: cy + 2,
        };
        assert!(overlay.composite(42, bounds, &frame).is_none());
        let result = overlay.composite(0, bounds, &frame).unwrap();
        // The 4 px pen has half-coverage at its antialiased edge.
        assert_eq!(result.pixels[3], 64);
        assert_eq!(result.pixels[(2 * 4 + 2) * 4 + 3], 128);
        assert_eq!(frame.pixels[3], 0);
        let patch = overlay.guide_patch(&display.id, None);
        if !crate::win32::is_secure_desktop_active() {
            assert!(patch["png"].as_str().unwrap().starts_with("iVBORw0KGgo"));
            assert_eq!(overlay.guide_patch(&display.id, Some(0))["unchanged"], true);
        }
        overlay.clear_annotations();
        assert!(overlay.marks.is_empty() && overlay.guides.is_empty());
    }

    #[test]
    fn lasso_and_multistroke_group_transform_on_secondary_screen() {
        let path = [(-80, 0), (-30, 0), (-30, 100), (-80, 100)];
        assert_eq!(
            [-90, -55, -50, -10].map(|x| inside((x, 40), &path)),
            [false, true, true, false]
        );
    }
}
