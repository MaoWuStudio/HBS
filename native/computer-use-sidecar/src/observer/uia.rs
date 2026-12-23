// SPDX-License-Identifier: MPL-2.0

use std::cell::{OnceCell, RefCell};
use std::mem::ManuallyDrop;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tokio_util::sync::CancellationToken;
use uiautomation::core::UICacheRequest;
use uiautomation::patterns::{
    UIExpandCollapsePattern, UIInvokePattern, UILegacyIAccessiblePattern, UIPatternType,
    UIRangeValuePattern, UIScrollPattern, UISelectionItemPattern, UITextPattern, UITogglePattern,
    UIValuePattern,
};
use uiautomation::types::{
    ControlType, ExpandCollapseState, Handle, PropertyConditionFlags, ScrollAmount,
    TextPatternRangeEndpoint, ToggleState, TreeScope, UIProperty,
};
use uiautomation::{UIAutomation, UIElement, UITreeWalker};
use windows::Win32::System::Com::{CLSCTX_ALL, CoCreateInstance};
use windows::Win32::UI::Accessibility::{
    CUIAutomation8, IUIAutomation, IUIAutomation2, IUIAutomationCacheRequest,
    TreeScope as WinTreeScope,
};

use crate::protocol::{
    ActTargetSelector, DeliveryChannel, DeliveryState, MAX_SCALAR_VALUE_CHARS,
    MAX_SCALAR_VALUE_FULL_CHARS, MAX_SELECTION_PREVIEW_CHARS, MAX_VIEWPORT_TEXT_FULL_CHARS,
    MAX_VIEWPORT_TEXT_SKELETON_CHARS, ObserveMode, RetrySafety, SidecarErrorCode,
    excerpt_plain_text,
};
use crate::win32::uia_events::UiEventWatcher;
use crate::win32::{
    OwnedPopupWindow, RectPx, VirtualDesktopMetrics, discover_owned_popups,
    find_chromium_render_widget_hwnds, get_extended_frame_bounds, get_window_class_name,
    is_window_pumping, window_exists,
};

const CONNECTION_TIMEOUT_MS: u32 = 2_000;
const TRANSACTION_TIMEOUT_MS: u32 = 3_000;
const MAX_SKELETON_DEPTH: usize = 28;
const MAX_FULL_DEPTH: usize = 42;
const MAX_RAW_WALK_DEPTH: usize = 56;
const MAX_SKELETON_TOTAL_NODES: usize = 300;
const MAX_FULL_TOTAL_NODES: usize = 800;
const MAX_SKELETON_EMITTED_CHILDREN_PER_PARENT: usize = 40;
const MAX_FULL_EMITTED_CHILDREN_PER_PARENT: usize = 200;
const MAX_SKELETON_SCANNED_SIBLINGS_PER_PARENT: usize = 240;
const MAX_FULL_SCANNED_SIBLINGS_PER_PARENT: usize = 600;

static FIRST_TOUCH: Mutex<()> = Mutex::new(());

struct ThreadUiaSuite {
    uia: UIAutomation,
    caches: PrefetchCacheSuite,
    walker: UITreeWalker,
}

thread_local! {
    static THREAD_UIA: OnceCell<ManuallyDrop<UIAutomation>> = const { OnceCell::new() };
    static THREAD_UIA_SUITE: OnceCell<ManuallyDrop<ThreadUiaSuite>> = const { OnceCell::new() };
    static WOKEN_CHROMIUM_HWNDS: RefCell<Vec<isize>> = const { RefCell::new(Vec::new()) };
}

fn was_chromium_hwnd_woken(hwnd: isize) -> bool {
    WOKEN_CHROMIUM_HWNDS.with(|cell| cell.borrow().contains(&hwnd))
}

fn mark_chromium_hwnd_woken(hwnd: isize) {
    WOKEN_CHROMIUM_HWNDS.with(|cell| {
        let mut list = cell.borrow_mut();
        if !list.contains(&hwnd) {
            if list.len() >= 64 {
                list.remove(0);
            }
            list.push(hwnd);
        }
    });
}

fn with_worker_uia_suite<R>(
    f: impl FnOnce(&UIAutomation, &PrefetchCacheSuite, &UITreeWalker) -> Result<R, SidecarErrorCode>,
) -> Result<R, SidecarErrorCode> {
    let uia = worker_uia_client().map_err(|_| SidecarErrorCode::ErrInternal)?;
    THREAD_UIA_SUITE.with(|cell| {
        if cell.get().is_none() {
            let caches =
                build_prefetch_cache_suite(&uia).map_err(|_| SidecarErrorCode::ErrInternal)?;
            let walker = uia
                .get_control_view_walker()
                .map_err(|_| SidecarErrorCode::ErrInternal)?;
            let _ = cell.set(ManuallyDrop::new(ThreadUiaSuite {
                uia: uia.clone(),
                caches,
                walker,
            }));
        }
        let suite = cell.get().ok_or(SidecarErrorCode::ErrInternal)?;
        f(&suite.uia, &suite.caches, &suite.walker)
    })
}

pub fn worker_uia_client() -> Result<UIAutomation, String> {
    THREAD_UIA.with(|cell| {
        if let Some(existing) = cell.get() {
            return Ok((**existing).clone());
        }
        let guard = FIRST_TOUCH
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let client2: IUIAutomation2 =
            unsafe { CoCreateInstance(&CUIAutomation8, None, CLSCTX_ALL) }
                .map_err(|e| format!("CoCreateInstance(CUIAutomation8) failed: {e}"))?;
        unsafe {
            client2
                .SetConnectionTimeout(CONNECTION_TIMEOUT_MS)
                .map_err(|e| format!("SetConnectionTimeout failed: {e}"))?;
            client2
                .SetTransactionTimeout(TRANSACTION_TIMEOUT_MS)
                .map_err(|e| format!("SetTransactionTimeout failed: {e}"))?;
        }
        let raw: IUIAutomation = client2.into();
        let uia = UIAutomation::from(raw);
        let _ = uia.get_root_element();
        drop(guard);

        let _ = cell.set(ManuallyDrop::new(uia.clone()));
        Ok(uia)
    })
}

struct PrefetchCacheSuite {
    /// `TreeScope_Element | TreeScope_Children` (`3`) for root handles so both root and its
    /// immediate children arrive in a single cross-process COM call.
    root_and_children: UICacheRequest,
    /// `TreeScope::Children` (`2`) for descending into a container so all siblings at the next
    /// level arrive in a single COM SafeArray call instead of `N` per-sibling RPCs.
    children_only: UICacheRequest,
    /// `TreeScope::Element` (`1`) fallback for custom providers that decline `BuildUpdatedCache`.
    element_only: UICacheRequest,
}

fn build_base_cache_request(uia: &UIAutomation) -> Result<UICacheRequest, String> {
    let req = uia
        .create_cache_request()
        .map_err(|e| format!("create_cache_request: {e}"))?;
    if let Ok(control_cond) = uia.get_control_view_condition() {
        let _ = req.set_tree_filter(control_cond);
    }
    // Intentionally omit `UIProperty::ValueValue` from global prefetch so rich-text /
    // document / terminal controls never marshal multi-megabyte buffers over COM during tree walk.
    for prop in [
        UIProperty::Name,
        UIProperty::ControlType,
        UIProperty::BoundingRectangle,
        UIProperty::IsEnabled,
        UIProperty::IsOffscreen,
        UIProperty::IsPassword,
        UIProperty::HasKeyboardFocus,
        UIProperty::AutomationId,
        UIProperty::HelpText,
        UIProperty::LabeledBy,
        UIProperty::ToggleToggleState,
        UIProperty::SelectionItemIsSelected,
        UIProperty::ExpandCollapseExpandCollapseState,
        UIProperty::RangeValueValue,
        UIProperty::RangeValueIsReadOnly,
        UIProperty::LegacyIAccessibleState,
        UIProperty::LegacyIAccessibleDefaultAction,
    ] {
        let _ = req.add_property(prop);
    }
    for pat in [
        UIPatternType::Invoke,
        UIPatternType::Value,
        UIPatternType::Text,
        UIPatternType::Toggle,
        UIPatternType::SelectionItem,
        UIPatternType::ExpandCollapse,
        UIPatternType::Scroll,
        UIPatternType::RangeValue,
        UIPatternType::LegacyIAccessible,
    ] {
        let _ = req.add_pattern(pat);
    }
    Ok(req)
}

fn build_prefetch_cache_suite(uia: &UIAutomation) -> Result<PrefetchCacheSuite, String> {
    let root_and_children = build_base_cache_request(uia)?;
    let raw_rc: &IUIAutomationCacheRequest = root_and_children.as_ref();
    // TreeScope_Element (1) | TreeScope_Children (2) = 3
    unsafe {
        let _ = raw_rc.SetTreeScope(WinTreeScope(3));
    }

    let children_only = build_base_cache_request(uia)?;
    let _ = children_only.set_tree_scope(TreeScope::Children);

    let element_only = build_base_cache_request(uia)?;
    let _ = element_only.set_tree_scope(TreeScope::Element);

    Ok(PrefetchCacheSuite {
        root_and_children,
        children_only,
        element_only,
    })
}

#[derive(Debug, Clone)]
pub struct UiaWalkNode {
    pub role: &'static str,
    pub is_interactive: bool,
    pub raw_name: String,
    pub raw_value: Option<String>,
    pub automation_id: String,
    pub bounds_abs: RectPx,
    pub enabled: bool,
    pub focused: bool,
    pub password: bool,
    pub checked_state: Option<&'static str>,
    pub expanded_state: Option<&'static str>,
    pub patterns: Vec<&'static str>,
    pub from_popup: bool,
    pub in_titlebar: bool,
    pub folded_child_items: usize,
    pub live_element: UIElement,
}

#[derive(Debug, Clone)]
pub struct UiaWalkOutcome {
    pub nodes: Vec<UiaWalkNode>,
    pub folded_containers: usize,
    pub folded_items_total: usize,
    pub total_nodes_capped: bool,
}

struct WalkBudgetState {
    mode: ObserveMode,
    canvas_clip: Option<RectPx>,
    max_depth: usize,
    max_total_nodes: usize,
    max_emitted_children_per_parent: usize,
    max_scanned_siblings_per_parent: usize,
    folded_containers: usize,
    folded_items_total: usize,
    total_nodes_capped: bool,
}

impl WalkBudgetState {
    fn new(mode: ObserveMode, is_drilldown: bool, canvas_clip: Option<RectPx>) -> Self {
        let expanded = mode == ObserveMode::Full || is_drilldown;
        Self {
            mode,
            canvas_clip,
            max_depth: if mode == ObserveMode::Full {
                MAX_FULL_DEPTH
            } else {
                MAX_SKELETON_DEPTH
            },
            max_total_nodes: if expanded {
                MAX_FULL_TOTAL_NODES
            } else {
                MAX_SKELETON_TOTAL_NODES
            },
            max_emitted_children_per_parent: if expanded {
                MAX_FULL_EMITTED_CHILDREN_PER_PARENT
            } else {
                MAX_SKELETON_EMITTED_CHILDREN_PER_PARENT
            },
            max_scanned_siblings_per_parent: if expanded {
                MAX_FULL_SCANNED_SIBLINGS_PER_PARENT
            } else {
                MAX_SKELETON_SCANNED_SIBLINGS_PER_PARENT
            },
            folded_containers: 0,
            folded_items_total: 0,
            total_nodes_capped: false,
        }
    }
}

struct InspectedCandidate {
    node: UiaWalkNode,
    keep: bool,
    is_priority: bool,
}

fn classify_control_type(ct: ControlType) -> (&'static str, bool) {
    match ct {
        ControlType::Button => ("button", true),
        ControlType::SplitButton => ("split_button", true),
        ControlType::Hyperlink => ("link", true),
        ControlType::MenuItem => ("menu_item", true),
        ControlType::MenuBar => ("menu_bar", false),
        ControlType::Menu => ("menu", false),
        ControlType::Edit => ("edit", true),
        ControlType::Document => ("document", true),
        ControlType::CheckBox => ("checkbox", true),
        ControlType::RadioButton => ("radio", true),
        ControlType::ComboBox => ("combobox", true),
        ControlType::ListItem => ("list_item", true),
        ControlType::TreeItem => ("tree_item", true),
        ControlType::TabItem => ("tab_item", true),
        ControlType::DataItem => ("data_item", true),
        ControlType::Slider => ("slider", true),
        ControlType::Spinner => ("spinner", true),
        ControlType::ProgressBar => ("progressbar", false),
        ControlType::ScrollBar => ("scrollbar", true),
        ControlType::ToolBar => ("toolbar", false),
        ControlType::Tab => ("tab_list", false),
        ControlType::List => ("list", false),
        ControlType::Tree => ("tree", false),
        ControlType::Table => ("table", false),
        ControlType::Text => ("text", false),
        ControlType::Header | ControlType::HeaderItem => ("header", true),
        ControlType::TitleBar => ("titlebar", false),
        ControlType::StatusBar => ("statusbar", false),
        ControlType::Window => ("window", false),
        ControlType::Pane => ("pane", false),
        ControlType::Group => ("group", false),
        ControlType::Image => ("image", false),
        ControlType::Custom => ("custom", false),
        _ => ("element", false),
    }
}

pub fn walk_window_and_popups(
    root_hwnd: isize,
    popups: &[OwnedPopupWindow],
    mode: ObserveMode,
    start_element: Option<&UIElement>,
    canvas_clip: Option<RectPx>,
    ct: &CancellationToken,
) -> Result<UiaWalkOutcome, SidecarErrorCode> {
    if !window_exists(root_hwnd) {
        return Err(SidecarErrorCode::ErrWindowNotFound);
    }
    if !is_window_pumping(root_hwnd, 300) {
        return Err(SidecarErrorCode::ErrAppUnresponsive);
    }

    with_worker_uia_suite(|uia, caches, walker| {
        let mut state = WalkBudgetState::new(mode, start_element.is_some(), canvas_clip);

        if let Some(sub_root) = start_element {
            let mut nodes = Vec::new();
            if let Ok(updated_sub) = sub_root.build_updated_cache(&caches.root_and_children) {
                walk_subtree_recursive(
                    walker,
                    caches,
                    &updated_sub,
                    true,
                    None,
                    0,
                    0,
                    false,
                    false,
                    &mut state,
                    ct,
                    &mut nodes,
                )?;
            } else {
                walk_subtree_recursive(
                    walker, caches, sub_root, false, None, 0, 0, false, false, &mut state, ct,
                    &mut nodes,
                )?;
            }
            return Ok(UiaWalkOutcome {
                nodes,
                folded_containers: state.folded_containers,
                folded_items_total: state.folded_items_total,
                total_nodes_capped: state.total_nodes_capped,
            });
        }

        let mut nodes = Vec::new();
        // Walk active popups first so open menus/dialogs appear prominently and remain clickable
        for popup in popups {
            if ct.is_cancelled() {
                return Err(SidecarErrorCode::ErrCancelled);
            }
            if is_window_pumping(popup.hwnd, 180) {
                if let Ok(p_root) = uia.element_from_handle_build_cache(
                    Handle::from(popup.hwnd),
                    &caches.root_and_children,
                ) {
                    walk_subtree_recursive(
                        walker, caches, &p_root, true, None, 0, 0, true, false, &mut state, ct,
                        &mut nodes,
                    )?;
                }
            }
        }

        let root_el = uia
            .element_from_handle_build_cache(Handle::from(root_hwnd), &caches.root_and_children)
            .map_err(|_| SidecarErrorCode::ErrWindowNotFound)?;

        let popup_count_before_main = nodes.len();
        walk_subtree_recursive(
            walker, caches, &root_el, true, None, 0, 0, false, false, &mut state, ct, &mut nodes,
        )?;

        // Lazy accessibility wakeup settle ONLY for cold Chromium / Electron / WPF trees with <8 controls.
        // Electron desktop apps (such as QQ NT or HBS dialogs) frequently expose rich interactive trees
        // under `pane`/`custom` containers without a `document` node; re-walking an already-populated or
        // previously woken window would waste 180ms+ and 3 redundant COM tree walks on every click.
        let cls = get_window_class_name(root_hwnd);
        if !ct.is_cancelled() {
            let main_len = nodes.len().saturating_sub(popup_count_before_main);
            if cls.starts_with("Chrome_WidgetWin_") {
                let has_document = nodes[popup_count_before_main..]
                    .iter()
                    .any(|n| n.role == "document");
                if has_document || main_len >= 8 {
                    mark_chromium_hwnd_woken(root_hwnd);
                } else if !was_chromium_hwnd_woken(root_hwnd) {
                    let render_hwnds = find_chromium_render_widget_hwnds(root_hwnd);
                    if main_len <= 2 || !render_hwnds.is_empty() {
                        for rh in &render_hwnds {
                            let _ = uia.element_from_handle(Handle::from(*rh));
                        }
                        let attempts = if render_hwnds.is_empty() { 1 } else { 2 };
                        for _ in 0..attempts {
                            if ct.is_cancelled() {
                                break;
                            }
                            std::thread::sleep(Duration::from_millis(35));
                            if let Ok(re_root) = uia.element_from_handle_build_cache(
                                Handle::from(root_hwnd),
                                &caches.root_and_children,
                            ) {
                                nodes.truncate(popup_count_before_main);
                                state.folded_containers = 0;
                                state.folded_items_total = 0;
                                state.total_nodes_capped = false;
                                walk_subtree_recursive(
                                    walker, caches, &re_root, true, None, 0, 0, false, false,
                                    &mut state, ct, &mut nodes,
                                )?;
                                let refreshed_len =
                                    nodes.len().saturating_sub(popup_count_before_main);
                                if refreshed_len >= 8
                                    || nodes[popup_count_before_main..]
                                        .iter()
                                        .any(|n| n.role == "document")
                                {
                                    break;
                                }
                            }
                        }
                        mark_chromium_hwnd_woken(root_hwnd);
                    }
                }
            } else if main_len <= 2 && cls.starts_with("HwndWrapper[") {
                std::thread::sleep(Duration::from_millis(35));
                if let Ok(re_root) = uia.element_from_handle_build_cache(
                    Handle::from(root_hwnd),
                    &caches.root_and_children,
                ) {
                    nodes.truncate(popup_count_before_main);
                    state.folded_containers = 0;
                    state.folded_items_total = 0;
                    state.total_nodes_capped = false;
                    walk_subtree_recursive(
                        walker, caches, &re_root, true, None, 0, 0, false, false, &mut state, ct,
                        &mut nodes,
                    )?;
                }
            }
        }

        Ok(UiaWalkOutcome {
            nodes,
            folded_containers: state.folded_containers,
            folded_items_total: state.folded_items_total,
            total_nodes_capped: state.total_nodes_capped,
        })
    })
}

/// Refresh a specific feedback surface. Include the root itself (a checkbox,
/// for example), unlike the children-only observe(root_ref) drilldown.
pub(super) fn read_feedback_subtree(
    anchor: &super::CachedElementAnchor,
    canvas: RectPx,
    ct: &CancellationToken,
) -> Option<UiaWalkOutcome> {
    let (root, _) = refresh_anchor(anchor, false).ok()?;
    with_worker_uia_suite(|_, caches, walker| {
        let mut state = WalkBudgetState::new(ObserveMode::Skeleton, false, Some(canvas));
        let mut nodes = Vec::new();
        walk_subtree_recursive(
            walker, caches, &root, false, None, 1, 0, false, false, &mut state, ct, &mut nodes,
        )?;
        Ok(UiaWalkOutcome {
            nodes,
            folded_containers: state.folded_containers,
            folded_items_total: state.folded_items_total,
            total_nodes_capped: state.total_nodes_capped,
        })
    })
    .ok()
    .filter(|out| !out.nodes.is_empty())
}

fn fetch_cached_children_batch(
    walker: &UITreeWalker,
    caches: &PrefetchCacheSuite,
    element: &UIElement,
    has_prefetched_children: bool,
    max_siblings: usize,
) -> Vec<UIElement> {
    if has_prefetched_children {
        // Note: UIA `GetCachedChildren` returns `(S_OK, NULL)` when a cached node has 0 children,
        // which `windows-rs` surfaces as `Err(HRESULT(0))`. `unwrap_or_default()` avoids an extra RPC.
        return element.get_cached_children().unwrap_or_default();
    }
    if let Ok(updated) = element.build_updated_cache(&caches.children_only) {
        return updated.get_cached_children().unwrap_or_default();
    }
    // Fallback to TreeWalker only when a custom UIA provider rejects `BuildUpdatedCache`
    let mut fallback = Vec::new();
    if let Ok(mut cur) = walker.get_first_child_build_cache(element, &caches.element_only) {
        fallback.push(cur.clone());
        while fallback.len() <= max_siblings {
            match walker.get_next_sibling_build_cache(&cur, &caches.element_only) {
                Ok(next) => {
                    fallback.push(next.clone());
                    cur = next;
                }
                Err(_) => break,
            }
        }
    }
    fallback
}

fn is_priority_cached_child(el: &UIElement) -> bool {
    if el.has_cached_keyboard_focus().unwrap_or(false) {
        return true;
    }
    if let Ok(sp) = el.get_cached_pattern::<UISelectionItemPattern>() {
        if sp.is_cached_selected().unwrap_or(false) {
            return true;
        }
    }
    false
}

fn is_child_visible_in_viewport(
    el: &UIElement,
    from_popup: bool,
    canvas_clip: Option<RectPx>,
) -> bool {
    if el.is_cached_offscreen().unwrap_or(false) {
        return false;
    }
    let Ok(rect) = el.get_cached_bounding_rectangle() else {
        return false;
    };
    let bounds = RectPx {
        left: rect.get_left(),
        top: rect.get_top(),
        right: rect.get_right(),
        bottom: rect.get_bottom(),
    };
    if bounds.width() < 2 || bounds.height() < 2 {
        return false;
    }
    if !from_popup {
        if let Some(clip) = canvas_clip {
            if !clip.is_empty() && bounds.intersect(clip).is_empty() {
                return false;
            }
        }
    }
    true
}

#[allow(clippy::too_many_arguments)]
fn walk_subtree_recursive(
    walker: &UITreeWalker,
    caches: &PrefetchCacheSuite,
    element: &UIElement,
    has_prefetched_children: bool,
    enclosing_interactive_label: Option<&str>,
    raw_depth: usize,
    logical_depth: usize,
    from_popup: bool,
    in_titlebar: bool,
    state: &mut WalkBudgetState,
    ct: &CancellationToken,
    out: &mut Vec<UiaWalkNode>,
) -> Result<bool, SidecarErrorCode> {
    if ct.is_cancelled() {
        return Err(SidecarErrorCode::ErrCancelled);
    }
    if raw_depth > MAX_RAW_WALK_DEPTH || logical_depth > state.max_depth {
        return Ok(false);
    }
    if out.len() >= state.max_total_nodes {
        state.total_nodes_capped = true;
        return Ok(false);
    }

    // Prune offscreen subtrees below top-level wrapper panes without making child COM calls
    if state.mode != ObserveMode::Full
        && raw_depth >= 2
        && !from_popup
        && element.is_cached_offscreen().unwrap_or(false)
        && !element.has_cached_keyboard_focus().unwrap_or(false)
    {
        return Ok(false);
    }

    let len_at_entry = out.len();
    let mut emitted_parent_idx: Option<usize> = None;
    let mut deferred_container: Option<UiaWalkNode> = None;
    let mut own_interactive_label: Option<String> = None;
    let mut skip_children = false;
    let mut next_in_titlebar = in_titlebar;
    let mut is_transparent_wrapper = false;

    if raw_depth > 0 {
        if let Some(cand) = inspect_node_candidate(
            element,
            from_popup,
            in_titlebar,
            state.mode,
            state.canvas_clip,
        ) {
            if cand.node.role == "titlebar" {
                next_in_titlebar = true;
            }
            if !cand.node.is_interactive
                && cand.node.raw_name.trim().is_empty()
                && cand.node.raw_value.is_none()
                && cand.node.automation_id.trim().is_empty()
                && matches!(cand.node.role, "group" | "pane" | "custom")
            {
                is_transparent_wrapper = true;
            }

            if state.mode != ObserveMode::Full {
                // Deduplicate non-interactive inner TextBlock/Image repeating an interactive ancestor's label
                if !cand.node.is_interactive
                    && !cand.node.focused
                    && cand.node.raw_value.is_none()
                    && matches!(cand.node.role, "text" | "image")
                {
                    if let Some(parent_lbl) = enclosing_interactive_label {
                        let child_lbl = cand.node.raw_name.trim();
                        if child_lbl.is_empty()
                            || parent_lbl.eq_ignore_ascii_case(child_lbl)
                            || parent_lbl
                                .to_lowercase()
                                .contains(&child_lbl.to_lowercase())
                        {
                            return Ok(false);
                        }
                    }
                }

                let is_leaf_role = matches!(cand.node.role, "image" | "scrollbar" | "slider")
                    || (matches!(
                        cand.node.role,
                        "button" | "checkbox" | "radio" | "menu_item" | "link"
                    ) && !cand.node.raw_name.trim().is_empty());

                if is_leaf_role || cand.node.expanded_state == Some("collapsed") {
                    skip_children = true;
                }
            }

            if (cand.keep || cand.is_priority)
                && cand.node.is_interactive
                && !cand.node.raw_name.trim().is_empty()
            {
                own_interactive_label = Some(cand.node.raw_name.trim().to_string());
            }

            if cand.keep || cand.is_priority {
                let idx = out.len();
                out.push(cand.node);
                emitted_parent_idx = Some(idx);
            } else {
                deferred_container = Some(cand.node);
            }
        }
    }

    if skip_children {
        return Ok(out.len() > len_at_entry);
    }

    let children = fetch_cached_children_batch(
        walker,
        caches,
        element,
        has_prefetched_children,
        state.max_scanned_siblings_per_parent,
    );
    if children.is_empty() {
        return Ok(out.len() > len_at_entry);
    }

    let child_logical_depth = if is_transparent_wrapper {
        logical_depth
    } else {
        logical_depth + 1
    };
    if raw_depth + 1 > MAX_RAW_WALK_DEPTH || child_logical_depth > state.max_depth {
        state.folded_containers += 1;
        state.folded_items_total += children.len();
        if let Some(p_idx) = emitted_parent_idx {
            out[p_idx].folded_child_items += children.len();
        } else if let Some(mut container) = deferred_container.take() {
            container.folded_child_items = children.len();
            out.push(container);
        }
        return Ok(out.len() > len_at_entry);
    }

    let next_enclosing_label = own_interactive_label
        .as_deref()
        .or(enclosing_interactive_label);
    let children_start_idx = out.len();
    let mut emitted_direct_subtrees = 0usize;
    let mut scanned_siblings = 0usize;
    let mut folded_here = 0usize;

    for current_child in &children {
        if ct.is_cancelled() {
            return Err(SidecarErrorCode::ErrCancelled);
        }
        if out.len() >= state.max_total_nodes {
            state.total_nodes_capped = true;
            break;
        }
        scanned_siblings += 1;
        if scanned_siblings > state.max_scanned_siblings_per_parent {
            folded_here += children.len().saturating_sub(scanned_siblings - 1);
            break;
        }

        if emitted_direct_subtrees < state.max_emitted_children_per_parent {
            if let Ok(true) = walk_subtree_recursive(
                walker,
                caches,
                current_child,
                false,
                next_enclosing_label,
                raw_depth + 1,
                child_logical_depth,
                from_popup,
                next_in_titlebar,
                state,
                ct,
                out,
            ) {
                emitted_direct_subtrees += 1;
            }
        } else if is_priority_cached_child(current_child) {
            let _ = walk_subtree_recursive(
                walker,
                caches,
                current_child,
                false,
                next_enclosing_label,
                raw_depth + 1,
                child_logical_depth,
                from_popup,
                next_in_titlebar,
                state,
                ct,
                out,
            );
        } else if is_child_visible_in_viewport(current_child, from_popup, state.canvas_clip) {
            folded_here += 1;
        }
    }

    if folded_here > 0 {
        state.folded_containers += 1;
        state.folded_items_total += folded_here;
        if let Some(p_idx) = emitted_parent_idx {
            out[p_idx].folded_child_items += folded_here;
        } else if let Some(mut container) = deferred_container.take() {
            container.folded_child_items = folded_here;
            out.insert(children_start_idx, container);
        }
    } else if let Some(p_idx) = emitted_parent_idx {
        // Promote pure inner static text onto nameless interactive leaf/item controls (e.g. HTML
        // `<li><span>Option A</span></li>` or unnamed `<button><span>Submit</span></button>`) so
        // callers can filter, read, and target options directly by name without screenshots.
        if out[p_idx].raw_name.trim().is_empty()
            && matches!(
                out[p_idx].role,
                "list_item"
                    | "tree_item"
                    | "data_item"
                    | "button"
                    | "link"
                    | "radio"
                    | "checkbox"
                    | "menu_item"
                    | "tab_item"
            )
        {
            let desc = &out[children_start_idx..];
            if !desc.is_empty()
                && desc.len() <= 4
                && desc.iter().all(|c| {
                    !c.is_interactive
                        && !c.focused
                        && c.raw_value.is_none()
                        && c.role == "text"
                        && !c.raw_name.trim().is_empty()
                })
            {
                let joined = desc
                    .iter()
                    .map(|c| c.raw_name.trim())
                    .collect::<Vec<_>>()
                    .join(" ");
                out[p_idx].raw_name = excerpt_plain_text(&joined, MAX_SCALAR_VALUE_CHARS);
                if state.mode != ObserveMode::Full
                    && joined.chars().count() <= MAX_SCALAR_VALUE_CHARS
                {
                    out.truncate(children_start_idx);
                }
            }
        }
    }

    Ok(out.len() > len_at_entry)
}

/// Reads only the visible viewport slice (and active selection) of a `UITextPattern` control via
/// `GetVisibleRanges()` + `ITextRange::GetText(max_length)`, avoiding multi-megabyte `ValuePattern`
/// full-document COM marshaling on editors like Notepad / VS Code / terminals.
fn extract_text_pattern_viewport_preview(tp: &UITextPattern, max_chars: usize) -> Option<String> {
    let doc_range = tp.get_document_range().ok();

    let selection_note = tp
        .get_selection()
        .ok()
        .and_then(|sels| sels.into_iter().next())
        .and_then(|sel| sel.get_text((MAX_SELECTION_PREVIEW_CHARS + 16) as i32).ok())
        .and_then(|raw| {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(excerpt_plain_text(trimmed, MAX_SELECTION_PREVIEW_CHARS))
            }
        });

    if let Ok(ranges) = tp.get_visible_ranges() {
        if !ranges.is_empty() {
            // Static labels usually expose exactly one complete range. One
            // comparison suffices for both endpoints without losing clipped
            // viewport indicators, selected text or distinct text values.
            let complete = matches!((&doc_range, ranges.as_slice()), (Some(doc), [only])
                if only.compare(doc).unwrap_or(false));
            let more_above = !complete
                && match (&doc_range, ranges.first()) {
                    (Some(doc), Some(first)) => first
                        .compare_endpoints(
                            TextPatternRangeEndpoint::Start,
                            doc,
                            TextPatternRangeEndpoint::Start,
                        )
                        .map(|cmp| cmp > 0)
                        .unwrap_or(false),
                    _ => false,
                };
            let more_below = !complete
                && match (&doc_range, ranges.last()) {
                    (Some(doc), Some(last)) => last
                        .compare_endpoints(
                            TextPatternRangeEndpoint::End,
                            doc,
                            TextPatternRangeEndpoint::End,
                        )
                        .map(|cmp| cmp < 0)
                        .unwrap_or(false),
                    _ => false,
                };

            let mut collected = String::new();
            let mut collected_chars = 0usize;
            let mut capped_within_viewport = false;

            for (idx, range) in ranges.iter().enumerate() {
                let remaining = max_chars.saturating_sub(collected_chars);
                if remaining == 0 {
                    capped_within_viewport = true;
                    break;
                }
                let ask_len = remaining.saturating_add(32).min(8_192) as i32;
                if let Ok(chunk) = range.get_text(ask_len) {
                    if idx > 0
                        && !collected.is_empty()
                        && !collected.ends_with(' ')
                        && !collected.ends_with('\n')
                        && !chunk.is_empty()
                    {
                        collected.push(' ');
                        collected_chars += 1;
                    }
                    for ch in chunk.chars() {
                        if collected_chars >= max_chars {
                            capped_within_viewport = true;
                            break;
                        }
                        collected.push(ch);
                        collected_chars += 1;
                    }
                }
                if capped_within_viewport {
                    break;
                }
            }

            let trimmed = collected.trim();
            if trimmed.is_empty() && !more_above && !more_below && selection_note.is_none() {
                return Some(String::new());
            }

            let mut parts = Vec::new();
            match (more_above, more_below) {
                (false, true) => parts.push("[viewport: top..more_below]".to_string()),
                (true, true) => parts.push("[viewport: more_above..more_below]".to_string()),
                (true, false) => parts.push("[viewport: more_above..end]".to_string()),
                (false, false) => {}
            }
            if !trimmed.is_empty() {
                parts.push(trimmed.to_string());
            }
            if capped_within_viewport {
                parts.push(format!("[…viewport preview capped at {max_chars} chars]"));
            }
            if let Some(sel) = selection_note {
                parts.push(format!("[selected: {sel}]"));
            }
            return Some(parts.join(" "));
        }
    }

    // Fallback when provider implements TextPattern::DocumentRange but returns empty/unimplemented GetVisibleRanges
    if let Some(doc) = doc_range {
        let ask_len = max_chars.saturating_add(32).min(8_192) as i32;
        if let Ok(raw) = doc.get_text(ask_len) {
            let trimmed = raw.trim();
            if trimmed.is_empty() && selection_note.is_none() {
                return Some(String::new());
            }
            let total_sampled = trimmed.chars().count();
            let mut body = if total_sampled > max_chars {
                let end_byte = trimmed
                    .char_indices()
                    .nth(max_chars)
                    .map(|(idx, _)| idx)
                    .unwrap_or(trimmed.len());
                format!(
                    "{} […document preview capped at {max_chars} chars]",
                    trimmed[..end_byte].trim_end()
                )
            } else {
                trimmed.to_string()
            };
            if let Some(sel) = selection_note {
                body = format!("{body} [selected: {sel}]");
            }
            return Some(body);
        }
    }

    None
}

fn format_range_scalar(value: f64) -> String {
    if (value - value.round()).abs() < 1e-6 && value.abs() < 1e15 {
        format!("{}", value.round() as i64)
    } else {
        let s = format!("{value:.2}");
        s.trim_end_matches('0').trim_end_matches('.').to_string()
    }
}

fn inspect_node_candidate(
    el: &UIElement,
    from_popup: bool,
    in_titlebar: bool,
    mode: ObserveMode,
    canvas_clip: Option<RectPx>,
) -> Option<InspectedCandidate> {
    let offscreen = el.is_cached_offscreen().unwrap_or(false);
    let rect = el.get_cached_bounding_rectangle().ok()?;
    let bounds_abs = RectPx {
        left: rect.get_left(),
        top: rect.get_top(),
        right: rect.get_right(),
        bottom: rect.get_bottom(),
    };
    if offscreen || bounds_abs.width() < 2 || bounds_abs.height() < 2 {
        return None;
    }
    if !from_popup {
        if let Some(clip) = canvas_clip {
            if !clip.is_empty() && bounds_abs.intersect(clip).is_empty() {
                return None;
            }
        }
    }

    let ct = el.get_cached_control_type().unwrap_or(ControlType::Custom);
    let (role, base_interactive) = classify_control_type(ct);

    let cached_legacy = el.get_cached_pattern::<UILegacyIAccessiblePattern>().ok();
    let cached_range_pattern = el.get_cached_pattern::<UIRangeValuePattern>().ok();

    let mut patterns = Vec::new();
    if el.get_cached_pattern::<UIInvokePattern>().is_ok()
        || cached_legacy.as_ref().is_some_and(|leg| {
            leg.get_cached_default_action()
                .ok()
                .is_some_and(|act| !act.trim().is_empty())
        })
    {
        patterns.push("invoke");
    }
    let cached_value_pattern = el.get_cached_pattern::<UIValuePattern>();
    if cached_value_pattern.is_ok()
        || cached_range_pattern
            .as_ref()
            .is_some_and(|rp| !rp.is_cached_readonly().unwrap_or(true))
    {
        patterns.push("value");
    }
    let cached_text_pattern = el.get_cached_pattern::<UITextPattern>().ok();
    if cached_text_pattern.is_some() {
        patterns.push("text");
    }

    let mut raw_value = None;
    let password = el.is_cached_password().unwrap_or(false);
    if password {
        if cached_value_pattern.is_ok() || cached_text_pattern.is_some() {
            raw_value = Some("[REDACTED_PASSWORD]".to_string());
        }
    } else if let Some(ref tp) = cached_text_pattern {
        let read_started = Instant::now();
        let viewport_budget = if mode == ObserveMode::Full {
            MAX_VIEWPORT_TEXT_FULL_CHARS
        } else {
            MAX_VIEWPORT_TEXT_SKELETON_CHARS
        };
        let preview = extract_text_pattern_viewport_preview(tp, viewport_budget);
        tracing::trace!(
            role,
            elapsed_us = read_started.elapsed().as_micros() as u64,
            "desktop.text"
        );
        match preview {
            Some(preview) => {
                if !preview.trim().is_empty() {
                    raw_value = Some(preview);
                }
            }
            None if ct != ControlType::Document => {
                if let Ok(ref vp) = cached_value_pattern {
                    let scalar_budget = if mode == ObserveMode::Full {
                        MAX_SCALAR_VALUE_FULL_CHARS
                    } else {
                        MAX_SCALAR_VALUE_CHARS
                    };
                    if let Ok(val) = vp.get_value() {
                        if !val.trim().is_empty() {
                            raw_value = Some(excerpt_plain_text(&val, scalar_budget));
                        }
                    }
                }
            }
            None => {}
        }
    } else if let Ok(ref vp) = cached_value_pattern {
        // Only read live scalar ValuePattern on non-Document controls so legacy Document surfaces
        // without TextPattern never marshal multi-megabyte buffers across COM.
        if ct != ControlType::Document {
            let scalar_budget = if mode == ObserveMode::Full {
                MAX_SCALAR_VALUE_FULL_CHARS
            } else {
                MAX_SCALAR_VALUE_CHARS
            };
            if let Ok(val) = vp.get_value() {
                if !val.trim().is_empty() {
                    raw_value = Some(excerpt_plain_text(&val, scalar_budget));
                }
            }
        }
    }

    if !password && raw_value.is_none() {
        if let Some(ref rp) = cached_range_pattern {
            if let Ok(v) = rp.get_cached_value() {
                if v.is_finite() {
                    raw_value = Some(format_range_scalar(v));
                }
            }
        }
    }

    let mut checked_state = None;
    if let Ok(tp) = el.get_cached_pattern::<UITogglePattern>() {
        patterns.push("toggle");
        if let Ok(st) = tp.get_cached_toggle_state() {
            checked_state = Some(match st {
                ToggleState::On => "checked",
                ToggleState::Off => "unchecked",
                ToggleState::Indeterminate => "mixed",
            });
        }
    }
    if let Ok(sp) = el.get_cached_pattern::<UISelectionItemPattern>() {
        patterns.push("select");
        if checked_state.is_none() && sp.is_cached_selected().unwrap_or(false) {
            checked_state = Some("selected");
        }
    }
    if checked_state.is_none() {
        if let Some(ref leg) = cached_legacy {
            if let Ok(st) = leg.get_cached_state() {
                // OLEACC STATE_SYSTEM_MIXED (0x20), STATE_SYSTEM_CHECKED (0x10)
                if (st & 0x20) != 0 {
                    checked_state = Some("mixed");
                } else if (st & 0x10) != 0 {
                    checked_state = Some("checked");
                }
            }
        }
    }

    let mut expanded_state = None;
    if let Ok(ep) = el.get_cached_pattern::<UIExpandCollapsePattern>() {
        patterns.push("expand");
        if let Ok(est) = ep.get_cached_state() {
            expanded_state = match est {
                ExpandCollapseState::Expanded => Some("expanded"),
                ExpandCollapseState::Collapsed => Some("collapsed"),
                _ => None,
            };
        }
    }
    if el.get_cached_pattern::<UIScrollPattern>().is_ok() {
        patterns.push("scroll");
    }

    let has_action_pattern = patterns
        .iter()
        .any(|&p| matches!(p, "invoke" | "value" | "toggle" | "select" | "expand"));
    let is_interactive = base_interactive || has_action_pattern;
    let mut raw_name = el.get_cached_name().unwrap_or_default();
    if raw_name.trim().is_empty() {
        if let Ok(lbl) = el.get_cached_labeled_by() {
            let lbl_pw =
                lbl.is_cached_password().unwrap_or(false) || lbl.is_password().unwrap_or(false);
            if !lbl_pw {
                if let Some(lbl_name) = lbl
                    .get_cached_name()
                    .ok()
                    .filter(|s| !s.trim().is_empty())
                    .or_else(|| lbl.get_name().ok().filter(|s| !s.trim().is_empty()))
                {
                    raw_name = lbl_name;
                }
            }
        }
    }
    if raw_name.trim().is_empty() {
        if let Ok(help) = el.get_cached_help_text() {
            if !help.trim().is_empty() {
                raw_name = help;
            }
        }
    }
    let automation_id = el.get_cached_automation_id().unwrap_or_default();
    let enabled = el.is_cached_enabled().unwrap_or(true);
    let focused = el.has_cached_keyboard_focus().unwrap_or(false);
    let is_priority = focused || checked_state == Some("selected");

    let keep = if mode == ObserveMode::Full {
        true
    } else {
        let has_meaningful_text = !raw_name.trim().is_empty() || raw_value.is_some();
        let is_pure_container = matches!(
            role,
            "pane" | "group" | "window" | "list" | "table" | "tree"
        );
        if is_interactive || focused {
            true
        } else {
            !is_pure_container && has_meaningful_text
        }
    };

    Some(InspectedCandidate {
        node: UiaWalkNode {
            role,
            is_interactive,
            raw_name,
            raw_value,
            automation_id,
            bounds_abs,
            enabled,
            focused,
            password,
            checked_state,
            expanded_state,
            patterns,
            from_popup,
            in_titlebar: in_titlebar || role == "titlebar",
            folded_child_items: 0,
            live_element: el.clone(),
        },
        keep,
        is_priority,
    })
}

// ---------------------------------------------------------------------------
// Live L1 UIA semantic execution with strict DeliverySemantics
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct UiaPatternOutcome {
    pub delivered: bool,
    pub delivery: DeliveryState,
    pub retry: RetrySafety,
    pub channel: Option<DeliveryChannel>,
    pub error_code: Option<SidecarErrorCode>,
    pub detail: String,
}

fn is_ambiguous_com_timeout(err: &uiautomation::Error) -> bool {
    if err.code() == uiautomation::errors::ERR_TIMEOUT {
        return true;
    }
    if let Some(hr) = err.result() {
        let code = hr.0 as u32;
        // RPC_E_CALL_CANCELED, RPC_E_DISCONNECTED, RPC_S_CALL_FAILED, UIA_E_TIMEOUT
        matches!(code, 0x8001_0002 | 0x8001_0108 | 0x8007_06BE | 0x8013_1505)
    } else {
        false
    }
}

/// Validates that a cached UIA element is still enabled, retains its control role, and has not
/// drifted substantially when visible on screen (`ERR_STALE_REF` if disabled/destroyed/mutated or shifted > 24px).
pub fn refresh_anchor(
    anchor: &super::CachedElementAnchor,
    allow_minimized: bool,
) -> Result<(UIElement, RectPx), SidecarErrorCode> {
    let stale = SidecarErrorCode::ErrStaleRef;
    let old = anchor.live_uia.as_ref().ok_or(stale)?;
    // Refresh a single UIA element, including its identity, in one provider call. The
    // cached raw Name can differ from the displayed name (help text / child promotion).
    let fresh = with_worker_uia_suite(|_, caches, _| {
        old.build_updated_cache(&caches.element_only)
            .map_err(|_| stale)
    })?;
    let (role, _) = classify_control_type(fresh.get_cached_control_type().map_err(|_| stale)?);
    if !fresh.is_cached_enabled().unwrap_or(false)
        || role != anchor.role
        || fresh.is_cached_password().unwrap_or(anchor.secure) != anchor.secure
        || !identity_matches(
            old.get_cached_automation_id().ok(),
            fresh.get_cached_automation_id().ok(),
        )
        || !identity_matches(old.get_cached_name().ok(), fresh.get_cached_name().ok())
    {
        return Err(stale);
    }
    let mut bounds = anchor.bounds_abs;
    if !allow_minimized {
        let r = fresh.get_cached_bounding_rectangle().map_err(|_| stale)?;
        let live = RectPx {
            left: r.get_left(),
            top: r.get_top(),
            right: r.get_right(),
            bottom: r.get_bottom(),
        };
        if !bounds.is_empty()
            && (live.is_empty()
                || fresh.is_cached_offscreen().unwrap_or(false)
                || ((bounds.left + bounds.right) / 2 - (live.left + live.right) / 2).abs() > 24
                || ((bounds.top + bounds.bottom) / 2 - (live.top + live.bottom) / 2).abs() > 24)
        {
            return Err(stale);
        }
        bounds = live;
    }
    Ok((fresh, bounds))
}

fn identity_matches(previous: Option<String>, current: Option<String>) -> bool {
    previous.is_none_or(|s| s.is_empty() || current.as_ref() == Some(&s))
}

#[test]
fn recycled_control_with_same_role_and_bounds_must_retain_its_identity() {
    let name = Some(String::from("Chat A"));
    assert!(identity_matches(name.clone(), name.clone()));
    assert!(!identity_matches(
        name.clone(),
        Some(String::from("Chat B"))
    ));
    assert!(!identity_matches(name, None));
}

pub fn try_l1_click(el: &UIElement) -> UiaPatternOutcome {
    if let Ok(inv) = el.get_pattern::<UIInvokePattern>() {
        return match inv.invoke() {
            Ok(()) => UiaPatternOutcome {
                delivered: true,
                // Invoke acknowledges dispatch. The provider can return before the UI acts.
                delivery: DeliveryState::DeliveredUnverified,
                retry: RetrySafety::Unsafe,
                channel: Some(DeliveryChannel::Uia),
                error_code: None,
                detail: "Invoked via UIA InvokePattern.".to_string(),
            },
            Err(e) if is_ambiguous_com_timeout(&e) => UiaPatternOutcome {
                delivered: true,
                delivery: DeliveryState::DeliveredUnverified,
                retry: RetrySafety::Unsafe,
                channel: Some(DeliveryChannel::Uia),
                error_code: Some(SidecarErrorCode::ErrAppUnresponsive),
                detail: format!("UIA Invoke timed out with unknown side-effect: {e}"),
            },
            Err(e) => UiaPatternOutcome {
                delivered: false,
                delivery: DeliveryState::NotDelivered,
                retry: RetrySafety::Safe,
                channel: None,
                error_code: None,
                detail: format!("UIA InvokePattern declined ({e}); eligible for L3 fallback."),
            },
        };
    }

    if let Ok(sel) = el.get_pattern::<UISelectionItemPattern>() {
        if sel.select().is_ok() {
            return UiaPatternOutcome {
                delivered: true,
                delivery: DeliveryState::DeliveredVerified,
                retry: RetrySafety::Unsafe,
                channel: Some(DeliveryChannel::Uia),
                error_code: None,
                detail: "Selected via UIA SelectionItemPattern.".to_string(),
            };
        }
    }

    if let Ok(exp) = el.get_pattern::<UIExpandCollapsePattern>() {
        if let Ok(state) = exp.get_state() {
            let res = match state {
                ExpandCollapseState::Collapsed => exp.expand(),
                ExpandCollapseState::Expanded => exp.collapse(),
                _ => Err(uiautomation::Error::from("leaf node")),
            };
            if res.is_ok() {
                return UiaPatternOutcome {
                    delivered: true,
                    delivery: DeliveryState::DeliveredVerified,
                    retry: RetrySafety::Unsafe,
                    channel: Some(DeliveryChannel::Uia),
                    error_code: None,
                    detail: "Toggled expand/collapse via UIA ExpandCollapsePattern.".to_string(),
                };
            }
        }
    }

    // Chromium exposes aria-pressed buttons through Toggle. Legacy DoDefaultAction
    // may acknowledge a click without dispatching it. A click is a single toggle,
    // never an idempotent check with retries.
    if let Ok(toggle) = el.get_pattern::<UITogglePattern>() {
        let before = toggle.get_toggle_state().ok();
        let result = toggle.toggle();
        let verified = result.is_ok()
            && before.is_some_and(|old| toggle.get_toggle_state().is_ok_and(|now| now != old));
        return UiaPatternOutcome {
            delivered: true,
            delivery: if verified {
                DeliveryState::DeliveredVerified
            } else {
                DeliveryState::DeliveredUnverified
            },
            retry: RetrySafety::Unsafe,
            channel: Some(DeliveryChannel::Uia),
            error_code: result.err().map(|err| {
                if is_ambiguous_com_timeout(&err) {
                    SidecarErrorCode::ErrAppUnresponsive
                } else {
                    SidecarErrorCode::ErrInternal
                }
            }),
            detail: if verified {
                "TogglePattern changed state."
            } else {
                "TogglePattern dispatched once; state change not confirmed."
            }
            .to_string(),
        };
    }

    if let Ok(leg) = el.get_pattern::<UILegacyIAccessiblePattern>() {
        if leg
            .get_default_action()
            .ok()
            .is_some_and(|act| !act.trim().is_empty())
        {
            match leg.do_default_action() {
                Ok(()) => {
                    return UiaPatternOutcome {
                        delivered: true,
                        delivery: DeliveryState::DeliveredUnverified,
                        retry: RetrySafety::Unsafe,
                        channel: Some(DeliveryChannel::Uia),
                        error_code: None,
                        detail: "Invoked via UIA LegacyIAccessible::DoDefaultAction.".to_string(),
                    };
                }
                Err(e) if is_ambiguous_com_timeout(&e) => {
                    return UiaPatternOutcome {
                        delivered: true,
                        delivery: DeliveryState::DeliveredUnverified,
                        retry: RetrySafety::Unsafe,
                        channel: Some(DeliveryChannel::Uia),
                        error_code: Some(SidecarErrorCode::ErrAppUnresponsive),
                        detail: format!(
                            "LegacyIAccessible::DoDefaultAction timed out with unknown side-effect: {e}"
                        ),
                    };
                }
                Err(_) => {}
            }
        }
    }

    UiaPatternOutcome {
        delivered: false,
        delivery: DeliveryState::NotDelivered,
        retry: RetrySafety::Safe,
        channel: None,
        error_code: None,
        detail: "No supported L1 click pattern on element.".to_string(),
    }
}

pub fn try_l1_set_value(el: &UIElement, text: &str, is_secure: bool) -> UiaPatternOutcome {
    if let Ok(vp) = el.get_pattern::<UIValuePattern>() {
        if vp.is_readonly().unwrap_or(false) {
            return UiaPatternOutcome {
                delivered: false,
                delivery: DeliveryState::NotDelivered,
                retry: RetrySafety::Safe,
                channel: None,
                error_code: None,
                detail: "UIValuePattern is read-only.".to_string(),
            };
        }
        return match vp.set_value(text) {
            Ok(()) => UiaPatternOutcome {
                delivered: true,
                delivery: if !is_secure
                    && el.is_password().is_ok_and(|password| !password)
                    && el
                        .get_cached_control_type()
                        .is_ok_and(|kind| kind != ControlType::Document)
                    && vp.get_value().is_ok_and(|value| value == text)
                {
                    DeliveryState::DeliveredVerified
                } else {
                    DeliveryState::DeliveredUnverified
                },
                retry: RetrySafety::Unsafe,
                channel: Some(DeliveryChannel::Uia),
                error_code: None,
                detail: if is_secure {
                    "Set value via UIA ValuePattern (secure_field).".to_string()
                } else {
                    "Set value via UIA ValuePattern.".to_string()
                },
            },
            Err(e) if is_ambiguous_com_timeout(&e) => UiaPatternOutcome {
                delivered: true,
                delivery: DeliveryState::DeliveredUnverified,
                retry: RetrySafety::Unsafe,
                channel: Some(DeliveryChannel::Uia),
                error_code: Some(SidecarErrorCode::ErrAppUnresponsive),
                detail: format!("UIA SetValue timed out: {e}"),
            },
            Err(e) => UiaPatternOutcome {
                delivered: false,
                delivery: DeliveryState::NotDelivered,
                retry: RetrySafety::Safe,
                channel: None,
                error_code: None,
                detail: format!("UIValuePattern::SetValue declined: {e}"),
            },
        };
    }

    if !is_secure {
        if let Ok(num) = text.trim().parse::<f64>() {
            if num.is_finite() {
                if let Ok(rp) = el.get_pattern::<UIRangeValuePattern>() {
                    if !rp.is_readonly().unwrap_or(false) {
                        return match rp.set_value(num) {
                            Ok(()) => UiaPatternOutcome {
                                delivered: true,
                                delivery: if rp.get_value().is_ok_and(|actual| actual == num) {
                                    DeliveryState::DeliveredVerified
                                } else {
                                    DeliveryState::DeliveredUnverified
                                },
                                retry: RetrySafety::Unsafe,
                                channel: Some(DeliveryChannel::Uia),
                                error_code: None,
                                detail: format!(
                                    "Set numeric value {num} via UIA RangeValuePattern."
                                ),
                            },
                            Err(e) if is_ambiguous_com_timeout(&e) => UiaPatternOutcome {
                                delivered: true,
                                delivery: DeliveryState::DeliveredUnverified,
                                retry: RetrySafety::Unsafe,
                                channel: Some(DeliveryChannel::Uia),
                                error_code: Some(SidecarErrorCode::ErrAppUnresponsive),
                                detail: format!("UIA RangeValue::SetValue timed out: {e}"),
                            },
                            Err(_) => UiaPatternOutcome {
                                delivered: false,
                                delivery: DeliveryState::NotDelivered,
                                retry: RetrySafety::Safe,
                                channel: None,
                                error_code: None,
                                detail: "UIRangeValuePattern::SetValue declined.".to_string(),
                            },
                        };
                    }
                }
            }
        }
    }

    UiaPatternOutcome {
        delivered: false,
        delivery: DeliveryState::NotDelivered,
        retry: RetrySafety::Safe,
        channel: None,
        error_code: None,
        detail: "Element does not expose UIValuePattern or writable UIRangeValuePattern."
            .to_string(),
    }
}

/// Idempotent L1 `Check` / `Uncheck`: inspects current toggle or selection state before mutating,
/// and polls asynchronously after `Toggle()` so async web checkboxes are never double-toggled back.
pub fn try_l1_toggle(el: &UIElement, want_checked: bool) -> UiaPatternOutcome {
    let is_radio = el.get_control_type().ok() == Some(ControlType::RadioButton);
    if is_radio && !want_checked {
        return UiaPatternOutcome {
            delivered: false,
            delivery: DeliveryState::NotDelivered,
            retry: RetrySafety::Safe,
            channel: None,
            error_code: Some(SidecarErrorCode::ErrInvalidArgs),
            detail:
                "Radio buttons cannot be unchecked directly; click or check another radio option instead."
                    .to_string(),
        };
    }

    if let Ok(tp) = el.get_pattern::<UITogglePattern>() {
        let Ok(initial) = tp.get_toggle_state() else {
            return UiaPatternOutcome {
                delivered: false,
                delivery: DeliveryState::NotDelivered,
                retry: RetrySafety::Safe,
                channel: None,
                error_code: None,
                detail: "Unable to read current ToggleState.".to_string(),
            };
        };
        let target_state = if want_checked {
            ToggleState::On
        } else {
            ToggleState::Off
        };
        if initial == target_state {
            return UiaPatternOutcome {
                delivered: true,
                delivery: DeliveryState::DeliveredVerified,
                retry: RetrySafety::Unsafe,
                channel: Some(DeliveryChannel::Uia),
                error_code: None,
                detail: "ToggleState already matched requested state (idempotent no-op)."
                    .to_string(),
            };
        }

        if let Err(e) = tp.toggle() {
            return if is_ambiguous_com_timeout(&e) {
                UiaPatternOutcome {
                    delivered: true,
                    delivery: DeliveryState::DeliveredUnverified,
                    retry: RetrySafety::Unsafe,
                    channel: Some(DeliveryChannel::Uia),
                    error_code: Some(SidecarErrorCode::ErrAppUnresponsive),
                    detail: format!("UITogglePattern::Toggle timed out: {e}"),
                }
            } else {
                UiaPatternOutcome {
                    delivered: false,
                    delivery: DeliveryState::NotDelivered,
                    retry: RetrySafety::Safe,
                    channel: None,
                    error_code: None,
                    detail: format!("UITogglePattern::Toggle failed: {e}"),
                }
            };
        }

        let mut latest = tp.get_toggle_state().ok();
        for slice in 0..9 {
            if latest == Some(target_state) {
                return UiaPatternOutcome {
                    delivered: true,
                    delivery: DeliveryState::DeliveredVerified,
                    retry: RetrySafety::Unsafe,
                    channel: Some(DeliveryChannel::Uia),
                    error_code: None,
                    detail: "Updated ToggleState via UIA TogglePattern.".to_string(),
                };
            }
            if let Some(cur) = latest {
                if cur != initial {
                    break;
                }
            }
            if slice < 8 {
                std::thread::sleep(Duration::from_millis(18));
                latest = tp.get_toggle_state().ok();
            }
        }

        // Only perform a second Toggle() when a 3-state checkbox stepped into Indeterminate on the way to target_state
        if initial != ToggleState::Indeterminate && latest == Some(ToggleState::Indeterminate) {
            if let Err(e) = tp.toggle() {
                return if is_ambiguous_com_timeout(&e) {
                    UiaPatternOutcome {
                        delivered: true,
                        delivery: DeliveryState::DeliveredUnverified,
                        retry: RetrySafety::Unsafe,
                        channel: Some(DeliveryChannel::Uia),
                        error_code: Some(SidecarErrorCode::ErrAppUnresponsive),
                        detail: format!("UITogglePattern::Toggle (3-state step) timed out: {e}"),
                    }
                } else {
                    UiaPatternOutcome {
                        delivered: true,
                        delivery: DeliveryState::DeliveredUnverified,
                        retry: RetrySafety::Unsafe,
                        channel: Some(DeliveryChannel::Uia),
                        error_code: None,
                        detail: format!(
                            "First Toggle entered Indeterminate; second Toggle failed: {e}"
                        ),
                    }
                };
            }
            for slice in 0..5 {
                if tp.get_toggle_state().ok() == Some(target_state) {
                    return UiaPatternOutcome {
                        delivered: true,
                        delivery: DeliveryState::DeliveredVerified,
                        retry: RetrySafety::Unsafe,
                        channel: Some(DeliveryChannel::Uia),
                        error_code: None,
                        detail: "Updated 3-state ToggleState via UIA TogglePattern.".to_string(),
                    };
                }
                if slice < 4 {
                    std::thread::sleep(Duration::from_millis(18));
                }
            }
        }

        return UiaPatternOutcome {
            delivered: true,
            delivery: DeliveryState::DeliveredUnverified,
            retry: RetrySafety::Unsafe,
            channel: Some(DeliveryChannel::Uia),
            error_code: None,
            detail: "Toggle invoked; verify updated state via post_observation.".to_string(),
        };
    }

    if let Ok(sp) = el.get_pattern::<UISelectionItemPattern>() {
        let already = sp.is_selected().unwrap_or(false);
        if want_checked {
            if already {
                return UiaPatternOutcome {
                    delivered: true,
                    delivery: DeliveryState::DeliveredVerified,
                    retry: RetrySafety::Unsafe,
                    channel: Some(DeliveryChannel::Uia),
                    error_code: None,
                    detail: "SelectionItem already selected (idempotent no-op).".to_string(),
                };
            }
            return match sp.select() {
                Ok(()) => UiaPatternOutcome {
                    delivered: true,
                    delivery: DeliveryState::DeliveredVerified,
                    retry: RetrySafety::Unsafe,
                    channel: Some(DeliveryChannel::Uia),
                    error_code: None,
                    detail: "Selected via UIA SelectionItemPattern.".to_string(),
                },
                Err(e) if is_ambiguous_com_timeout(&e) => UiaPatternOutcome {
                    delivered: true,
                    delivery: DeliveryState::DeliveredUnverified,
                    retry: RetrySafety::Unsafe,
                    channel: Some(DeliveryChannel::Uia),
                    error_code: Some(SidecarErrorCode::ErrAppUnresponsive),
                    detail: format!("UIA SelectionItem::Select timed out: {e}"),
                },
                Err(e) => UiaPatternOutcome {
                    delivered: false,
                    delivery: DeliveryState::NotDelivered,
                    retry: RetrySafety::Safe,
                    channel: None,
                    error_code: None,
                    detail: format!("UIA SelectionItem::Select declined: {e}"),
                },
            };
        } else {
            if !already {
                return UiaPatternOutcome {
                    delivered: true,
                    delivery: DeliveryState::DeliveredVerified,
                    retry: RetrySafety::Unsafe,
                    channel: Some(DeliveryChannel::Uia),
                    error_code: None,
                    detail: "SelectionItem already unselected (idempotent no-op).".to_string(),
                };
            }
            if sp.remove_from_selection().is_ok() {
                return UiaPatternOutcome {
                    delivered: true,
                    delivery: DeliveryState::DeliveredVerified,
                    retry: RetrySafety::Unsafe,
                    channel: Some(DeliveryChannel::Uia),
                    error_code: None,
                    detail: "Deselected via UIA SelectionItemPattern.".to_string(),
                };
            }
        }
    }

    UiaPatternOutcome {
        delivered: false,
        delivery: DeliveryState::NotDelivered,
        retry: RetrySafety::Safe,
        channel: None,
        error_code: None,
        detail: "Element does not expose UITogglePattern or UISelectionItemPattern.".to_string(),
    }
}

fn find_scroll_pattern_self_or_ancestor(el: &UIElement) -> Option<UIScrollPattern> {
    if let Ok(sp) = el.get_pattern::<UIScrollPattern>() {
        return Some(sp);
    }
    let uia = worker_uia_client().ok()?;
    let walker = uia.get_control_view_walker().ok()?;
    let mut cur = el.clone();
    for _ in 0..6 {
        let Ok(parent) = walker.get_parent(&cur) else {
            break;
        };
        if matches!(parent.get_control_type(), Ok(ControlType::Window)) {
            if let Ok(sp) = parent.get_pattern::<UIScrollPattern>() {
                return Some(sp);
            }
            break;
        }
        if let Ok(sp) = parent.get_pattern::<UIScrollPattern>() {
            return Some(sp);
        }
        cur = parent;
    }
    None
}

/// A motionless picture alone is not evidence of the end of a document.
pub fn vertical_scroll_percent(x: i32, y: i32) -> Option<f64> {
    let el = worker_uia_client()
        .ok()?
        .element_from_point(uiautomation::types::Point::new(x, y))
        .ok()?;
    let percent = find_scroll_pattern_self_or_ancestor(&el)?
        .get_vertical_scroll_percent()
        .ok()?;
    (0.0..=100.0).contains(&percent).then_some(percent)
}

pub fn try_l1_scroll(el: &UIElement, dx: i32, dy: i32) -> UiaPatternOutcome {
    let Some(sp) = find_scroll_pattern_self_or_ancestor(el) else {
        return UiaPatternOutcome {
            delivered: false,
            delivery: DeliveryState::NotDelivered,
            retry: RetrySafety::Safe,
            channel: None,
            error_code: None,
            detail: "Neither element nor its ancestors expose UIScrollPattern.".to_string(),
        };
    };
    let h_amt = if dx > 0 {
        ScrollAmount::SmallIncrement
    } else if dx < 0 {
        ScrollAmount::SmallDecrement
    } else {
        ScrollAmount::NoAmount
    };
    // Positive dy in wheel convention scrolls up (Decrement), negative dy scrolls down (Increment)
    let v_amt = if dy > 0 {
        ScrollAmount::SmallDecrement
    } else if dy < 0 {
        ScrollAmount::SmallIncrement
    } else {
        ScrollAmount::NoAmount
    };
    let h_steps = dx.abs().clamp(0, 12);
    let v_steps = dy.abs().clamp(0, 12);
    let total_steps = h_steps.max(v_steps);
    if total_steps == 0 {
        return UiaPatternOutcome {
            delivered: true,
            delivery: DeliveryState::DeliveredVerified,
            retry: RetrySafety::Unsafe,
            channel: Some(DeliveryChannel::Uia),
            error_code: None,
            detail: "Scroll delta is [0, 0] (no-op).".to_string(),
        };
    }
    for step in 0..total_steps {
        let step_h = if step < h_steps {
            h_amt
        } else {
            ScrollAmount::NoAmount
        };
        let step_v = if step < v_steps {
            v_amt
        } else {
            ScrollAmount::NoAmount
        };
        if let Err(e) = sp.scroll(step_h, step_v) {
            return if step > 0 || is_ambiguous_com_timeout(&e) {
                UiaPatternOutcome {
                    delivered: true,
                    delivery: DeliveryState::DeliveredUnverified,
                    retry: RetrySafety::Unsafe,
                    channel: Some(DeliveryChannel::Uia),
                    error_code: None,
                    detail: format!("Partial UIA scroll stopped at step {step}: {e}"),
                }
            } else {
                UiaPatternOutcome {
                    delivered: false,
                    delivery: DeliveryState::NotDelivered,
                    retry: RetrySafety::Safe,
                    channel: None,
                    error_code: None,
                    detail: format!("UIScrollPattern::Scroll declined: {e}"),
                }
            };
        }
    }
    UiaPatternOutcome {
        delivered: true,
        delivery: DeliveryState::DeliveredVerified,
        retry: RetrySafety::Unsafe,
        channel: Some(DeliveryChannel::Uia),
        error_code: None,
        detail: "Scrolled via UIA ScrollPattern.".to_string(),
    }
}

#[derive(Debug, Clone)]
pub struct LiveTargetMatch {
    pub role: &'static str,
    pub checked_state: Option<&'static str>,
    pub bounds_abs: RectPx,
    pub secure: bool,
    pub live_element: UIElement,
}

pub fn role_matches_alias(node_role: &str, query_role: &str) -> bool {
    let q = query_role.trim().to_ascii_lowercase();
    if q.is_empty() {
        return true;
    }
    if node_role.eq_ignore_ascii_case(&q) {
        return true;
    }
    let compact: String = q
        .chars()
        .filter(|c| !matches!(c, '_' | '-' | ' '))
        .collect();
    match compact.as_str() {
        "checkbox" => node_role == "checkbox",
        "radio" | "radiobutton" => node_role == "radio",
        "combobox" | "select" => node_role == "combobox",
        "menuitem" => node_role == "menu_item",
        "tab" | "tabitem" => node_role == "tab_item",
        "listitem" | "option" => node_role == "list_item",
        "treeitem" => node_role == "tree_item",
        "dataitem" | "row" => node_role == "data_item",
        "splitbutton" => node_role == "split_button",
        "input" | "textbox" | "textarea" => matches!(node_role, "edit" | "document"),
        "hyperlink" | "anchor" => node_role == "link",
        "btn" => matches!(node_role, "button" | "split_button"),
        _ => false,
    }
}

fn selector_role_matches(node_role: &str, query_role: &str) -> bool {
    role_matches_alias(node_role, query_role)
}

// Ask the provider for exact candidates before materializing every other
// control, its patterns, and its viewport text. Indexed/fuzzy matches and
// ambiguous surfaces still use the original ranked traversal below.
fn find_unique_control(
    hwnd: isize,
    selector: &ActTargetSelector,
    clip: Option<RectPx>,
    ct: &CancellationToken,
) -> Option<LiveTargetMatch> {
    let name = selector
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let id = selector
        .automation_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if selector.index.is_some() || (name.is_none() && id.is_none()) {
        return None;
    }
    with_worker_uia_suite(|uia, caches, _| {
        let unavailable = |_| SidecarErrorCode::ErrStaleRef;
        let root = uia
            .element_from_handle(Handle::from(hwnd))
            .map_err(unavailable)?;
        let mut condition = uia.get_control_view_condition().map_err(unavailable)?;
        for (property, value) in [(UIProperty::AutomationId, id), (UIProperty::Name, name)] {
            if let Some(value) = value {
                let prop = uia
                    .create_property_condition(
                        property,
                        value.into(),
                        Some(PropertyConditionFlags::IgnoreCase),
                    )
                    .map_err(unavailable)?;
                condition = uia
                    .create_and_condition(condition, prop)
                    .map_err(unavailable)?;
            }
        }
        let matches = root
            .find_all_build_cache(TreeScope::Descendants, &condition, &caches.element_only)
            .map_err(unavailable)?;
        let [candidate] = matches.as_slice() else {
            return Ok(None);
        };
        if ct.is_cancelled()
            || !candidate.is_cached_enabled().unwrap_or(false)
            || candidate.is_cached_offscreen().unwrap_or(true)
        {
            return Ok(None);
        }
        let Some(found) = inspect_node_candidate(candidate, false, false, ObserveMode::Full, clip)
        else {
            return Ok(None);
        };
        let node = found.node;
        if !node.is_interactive
            || selector
                .role
                .as_ref()
                .is_some_and(|r| !selector_role_matches(node.role, r))
            || name.is_some_and(|s| node.raw_name.trim().to_lowercase() != s.to_lowercase())
            || id.is_some_and(|s| node.automation_id.trim().to_lowercase() != s.to_lowercase())
        {
            return Ok(None);
        }
        Ok(Some(LiveTargetMatch::from(node)))
    })
    .ok()
    .flatten()
}

impl From<UiaWalkNode> for LiveTargetMatch {
    fn from(node: UiaWalkNode) -> Self {
        Self {
            role: node.role,
            checked_state: node.checked_state,
            bounds_abs: node.bounds_abs,
            secure: node.password,
            live_element: node.live_element,
        }
    }
}

/// Resolves a live UIA element across `root_hwnd` and its active owned popups/dialogs,
/// waking immediately on target-process WinEvents (up to `wait_ms`, capped at `5000ms`) so newly
/// opened menus/dialogs in `act.batch` are targeted in a single turn without blind polling delay.
pub fn find_live_element_by_selector(
    root_hwnd: isize,
    selector: &ActTargetSelector,
    wait_ms: u64,
    ui_events: Option<&UiEventWatcher>,
    ct: &CancellationToken,
) -> Result<LiveTargetMatch, SidecarErrorCode> {
    let want_name = selector
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let want_role = selector
        .role
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let want_aid = selector
        .automation_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if want_name.is_none() && want_role.is_none() && want_aid.is_none() {
        return Err(SidecarErrorCode::ErrInvalidArgs);
    }

    let match_idx = selector.index.unwrap_or(0);
    let budget = Duration::from_millis(wait_ms.min(5_000));
    let deadline = Instant::now() + budget;
    let name_lower = want_name.map(str::to_lowercase);
    let aid_lower = want_aid.map(str::to_lowercase);

    loop {
        if ct.is_cancelled() {
            return Err(SidecarErrorCode::ErrCancelled);
        }
        if !window_exists(root_hwnd) {
            return Err(SidecarErrorCode::ErrWindowNotFound);
        }

        let baseline_seq = ui_events.map(|w| w.snapshot().seq).unwrap_or(0);
        let popups = discover_owned_popups(root_hwnd);
        let vdesk = VirtualDesktopMetrics::query().rect();
        let clip = get_extended_frame_bounds(root_hwnd).map(|b| b.intersect(vdesk));

        if popups.is_empty()
            && is_window_pumping(root_hwnd, 300)
            && let Some(found) = find_unique_control(root_hwnd, selector, clip, ct)
        {
            tracing::debug!("desktop.selector.exact");
            return Ok(found);
        }
        tracing::debug!("desktop.selector.walk");
        if let Ok(outcome) =
            walk_window_and_popups(root_hwnd, &popups, ObserveMode::Full, None, clip, ct)
        {
            let mut scored: Vec<((u8, u8, u8, u8, usize), UiaWalkNode)> = Vec::new();
            for (ord, node) in outcome.nodes.into_iter().enumerate() {
                if let Some(r) = want_role {
                    if !selector_role_matches(node.role, r) {
                        continue;
                    }
                }

                let mut aid_rank = 0u8;
                if let Some(ref aid_q) = aid_lower {
                    let cand_aid = node.automation_id.trim().to_lowercase();
                    if cand_aid == *aid_q {
                        aid_rank = 0;
                    } else if cand_aid.contains(aid_q) {
                        aid_rank = 1;
                    } else {
                        continue;
                    }
                }

                let mut name_rank = 0u8;
                if let Some(ref name_q) = name_lower {
                    let cand_name = node.raw_name.trim().to_lowercase();
                    if cand_name == *name_q {
                        name_rank = 0;
                    } else if cand_name.contains(name_q) {
                        name_rank = 1;
                    } else if let Some(ref val) = node.raw_value {
                        if val.trim().to_lowercase().contains(name_q) {
                            name_rank = 2;
                        } else {
                            continue;
                        }
                    } else {
                        continue;
                    }
                }

                let disabled_rank = if node.enabled { 0 } else { 1 };
                let text_match_rank = name_rank.max(aid_rank);
                let surface_rank = if node.from_popup { 0 } else { 1 };
                let interactive_rank = if node.is_interactive { 0 } else { 1 };
                scored.push((
                    (
                        disabled_rank,
                        text_match_rank,
                        surface_rank,
                        interactive_rank,
                        ord,
                    ),
                    node,
                ));
            }

            scored.sort_by_key(|(k, _)| *k);
            if let Some((_, chosen)) = scored.into_iter().nth(match_idx) {
                return Ok(chosen.into());
            }
        }

        if Instant::now() >= deadline {
            return Err(SidecarErrorCode::ErrStaleRef);
        }
        let rem = deadline.saturating_duration_since(Instant::now());
        if let Some(watcher) = ui_events {
            let _ =
                watcher.wait_for_change_since(baseline_seq, rem.min(Duration::from_millis(45)), ct);
        } else {
            std::thread::sleep(rem.min(Duration::from_millis(35)));
        }
    }
}
