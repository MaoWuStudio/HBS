// SPDX-License-Identifier: MPL-2.0

use std::cell::RefCell;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use tokio_util::sync::CancellationToken;
use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
use windows::Win32::System::Com::{COINIT_APARTMENTTHREADED, CoInitializeEx, CoUninitialize};
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::Accessibility::{HWINEVENTHOOK, SetWinEventHook, UnhookWinEvent};
use windows::Win32::UI::WindowsAndMessaging::{
    DispatchMessageW, EVENT_OBJECT_CREATE, EVENT_OBJECT_DESTROY, EVENT_OBJECT_FOCUS,
    EVENT_OBJECT_HIDE, EVENT_OBJECT_NAMECHANGE, EVENT_OBJECT_REORDER, EVENT_OBJECT_SELECTION,
    EVENT_OBJECT_SHOW, EVENT_OBJECT_STATECHANGE, EVENT_OBJECT_VALUECHANGE, EVENT_SYSTEM_DIALOGEND,
    EVENT_SYSTEM_DIALOGSTART, EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_MENUEND,
    EVENT_SYSTEM_MENUPOPUPEND, EVENT_SYSTEM_MENUPOPUPSTART, EVENT_SYSTEM_MENUSTART, GetMessageW,
    MSG, OBJID_CARET, OBJID_CURSOR, PM_NOREMOVE, PeekMessageW, PostThreadMessageW,
    TranslateMessage, WINEVENT_OUTOFCONTEXT, WINEVENT_SKIPOWNPROCESS, WM_QUIT, WM_USER,
};

use super::{
    find_chromium_render_widget_hwnds, get_window_pid, resolve_window_pids, window_exists,
};

const WM_APP_REBIND: u32 = WM_USER + 41;

#[derive(Debug, Clone, Copy)]
pub struct UiEventSnapshot {
    pub structure_seq: u64,
    pub seq: u64,
    pub popup_seq: u64,
    pub last_event_at: Option<Instant>,
}

struct UiEventShared {
    state: Mutex<UiEventSnapshot>,
    cvar: Condvar,
    desired_pids: Mutex<Vec<u32>>,
}

impl UiEventShared {
    fn new() -> Self {
        Self {
            state: Mutex::new(UiEventSnapshot {
                structure_seq: 0,
                seq: 0,
                popup_seq: 0,
                last_event_at: None,
            }),
            cvar: Condvar::new(),
            desired_pids: Mutex::new(Vec::new()),
        }
    }

    fn record_event(&self, is_popup_or_dialog: bool, structure: bool) {
        if let Ok(mut guard) = self.state.lock() {
            guard.seq = guard.seq.wrapping_add(1);
            if is_popup_or_dialog || structure {
                guard.structure_seq = guard.structure_seq.wrapping_add(1);
            }
            if is_popup_or_dialog {
                guard.popup_seq = guard.popup_seq.wrapping_add(1);
            }
            guard.last_event_at = Some(Instant::now());
            self.cvar.notify_all();
        }
    }

    fn snapshot(&self) -> UiEventSnapshot {
        self.state.lock().map(|g| *g).unwrap_or(UiEventSnapshot {
            structure_seq: 0,
            seq: 0,
            popup_seq: 0,
            last_event_at: None,
        })
    }

    fn wait_for_change_since(
        &self,
        baseline_seq: u64,
        max_wait: Duration,
        ct: &CancellationToken,
    ) -> bool {
        if max_wait.is_zero() || ct.is_cancelled() {
            return self.snapshot().seq != baseline_seq;
        }
        let deadline = Instant::now() + max_wait;
        let Ok(mut guard) = self.state.lock() else {
            return false;
        };
        while guard.seq == baseline_seq {
            if ct.is_cancelled() {
                return false;
            }
            let now = Instant::now();
            if now >= deadline {
                return false;
            }
            let slice = (deadline - now).min(Duration::from_millis(15));
            match self.cvar.wait_timeout(guard, slice) {
                Ok((g, _)) => guard = g,
                Err(poisoned) => {
                    guard = poisoned.into_inner().0;
                    break;
                }
            }
        }
        guard.seq != baseline_seq
    }

    /// Adaptive post-action settle:
    /// 1. Waits up to `initial_wait` for at least one UI mutation after `baseline` (returning early
    ///    once `initial_wait` elapses if the action produced no asynchronous WinEvents).
    /// 2. Once mutations arrive (either synchronously during Invoke/SendInput or within `initial_wait`),
    ///    settles as soon as `quiet_window` passes without further churn, bounded by `max_total`
    ///    (extended slightly when a menu or dialog just opened so its items finish populating).
    fn wait_for_quiescence(
        &self,
        baseline: UiEventSnapshot,
        initial_wait: Duration,
        quiet_window: Duration,
        max_total: Duration,
        ct: &CancellationToken,
    ) {
        if max_total.is_zero() || ct.is_cancelled() {
            return;
        }
        let start = Instant::now();
        let Ok(mut guard) = self.state.lock() else {
            return;
        };

        // Phase 1: wait briefly for the first event if none fired synchronously during action delivery
        let initial_deadline = start + initial_wait.min(max_total);
        while guard.seq == baseline.seq {
            if ct.is_cancelled() {
                return;
            }
            let now = Instant::now();
            if now >= initial_deadline {
                return;
            }
            let slice = (initial_deadline - now).min(Duration::from_millis(12));
            match self.cvar.wait_timeout(guard, slice) {
                Ok((g, _)) => guard = g,
                Err(_) => return,
            }
        }

        // Phase 2: mutations observed — wait for a quiet window without further UI churn
        loop {
            if ct.is_cancelled() {
                return;
            }
            let popup_opened = guard.popup_seq != baseline.popup_seq;
            let effective_cap = if popup_opened {
                max_total.max(Duration::from_millis(95))
            } else {
                max_total
            };
            let cap_deadline = start + effective_cap;
            let now = Instant::now();
            if now >= cap_deadline {
                return;
            }

            let effective_quiet = if popup_opened {
                quiet_window.max(Duration::from_millis(12))
            } else {
                quiet_window
            };
            let last_ev = guard.last_event_at.unwrap_or(now);
            let quiet_deadline = (last_ev + effective_quiet).min(cap_deadline);
            if now >= quiet_deadline {
                return;
            }

            let observed_seq = guard.seq;
            let wait_dur = (quiet_deadline - now).min(Duration::from_millis(12));
            match self.cvar.wait_timeout(guard, wait_dur) {
                Ok((g, res)) => {
                    guard = g;
                    if res.timed_out() && guard.seq == observed_seq {
                        let check_now = Instant::now();
                        if check_now >= quiet_deadline || check_now >= cap_deadline {
                            return;
                        }
                    }
                }
                Err(_) => return,
            }
        }
    }
}

thread_local! {
    static THREAD_EVENT_SINK: RefCell<Option<Arc<UiEventShared>>> = const { RefCell::new(None) };
}

fn classify_relevant_winevent(event: u32, id_object: i32) -> Option<bool> {
    // Ignore blinking text carets and physical/synthetic cursor movement noise
    if id_object == OBJID_CURSOR.0 || id_object == OBJID_CARET.0 {
        return None;
    }
    match event {
        EVENT_SYSTEM_MENUSTART
        | EVENT_SYSTEM_MENUPOPUPSTART
        | EVENT_SYSTEM_DIALOGSTART
        | EVENT_SYSTEM_FOREGROUND => Some(true),
        EVENT_SYSTEM_MENUEND
        | EVENT_SYSTEM_MENUPOPUPEND
        | EVENT_SYSTEM_DIALOGEND
        | EVENT_OBJECT_CREATE
        | EVENT_OBJECT_DESTROY
        | EVENT_OBJECT_SHOW
        | EVENT_OBJECT_HIDE
        | EVENT_OBJECT_REORDER
        | EVENT_OBJECT_FOCUS
        | EVENT_OBJECT_SELECTION
        | EVENT_OBJECT_STATECHANGE
        | EVENT_OBJECT_NAMECHANGE
        | EVENT_OBJECT_VALUECHANGE => Some(false),
        _ => None,
    }
}

unsafe extern "system" fn win_event_proc(
    _h_win_event_hook: HWINEVENTHOOK,
    event: u32,
    _hwnd: HWND,
    id_object: i32,
    _id_child: i32,
    _id_event_thread: u32,
    _dwms_event_time: u32,
) {
    let Some(is_popup) = classify_relevant_winevent(event, id_object) else {
        return;
    };
    THREAD_EVENT_SINK.with(|slot| {
        if let Some(ref shared) = *slot.borrow() {
            shared.record_event(
                is_popup,
                matches!(
                    event,
                    EVENT_OBJECT_CREATE
                        | EVENT_OBJECT_DESTROY
                        | EVENT_OBJECT_SHOW
                        | EVENT_OBJECT_HIDE
                        | EVENT_OBJECT_REORDER
                        | EVENT_SYSTEM_MENUEND
                        | EVENT_SYSTEM_MENUPOPUPEND
                        | EVENT_SYSTEM_DIALOGEND
                ),
            );
        }
    });
}

fn unhook_all(hooks: &mut Vec<HWINEVENTHOOK>) {
    for h in hooks.drain(..) {
        if !h.is_invalid() {
            unsafe {
                let _ = UnhookWinEvent(h);
            }
        }
    }
}

fn install_hooks_for_pids(pids: &[u32], hooks: &mut Vec<HWINEVENTHOOK>) {
    unhook_all(hooks);
    let flags = WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS;
    for &pid in pids {
        if pid == 0 {
            continue;
        }
        unsafe {
            let sys_hook = SetWinEventHook(
                EVENT_SYSTEM_FOREGROUND,
                EVENT_SYSTEM_DIALOGEND,
                None,
                Some(win_event_proc),
                pid,
                0,
                flags,
            );
            if !sys_hook.is_invalid() {
                hooks.push(sys_hook);
            }
            let obj_hook = SetWinEventHook(
                EVENT_OBJECT_CREATE,
                EVENT_OBJECT_VALUECHANGE,
                None,
                Some(win_event_proc),
                pid,
                0,
                flags,
            );
            if !obj_hook.is_invalid() {
                hooks.push(obj_hook);
            }
        }
    }
}

/// Out-of-context WinEvent listener scoped strictly to the currently controlled window's PID(s).
/// Unhooks completely on `clear_target()` (`turn_ended`) so zero hooks exist while idle.
pub struct UiEventWatcher {
    shared: Arc<UiEventShared>,
    thread_id: u32,
    active_pids: Vec<u32>,
    join_handle: Option<std::thread::JoinHandle<()>>,
}

impl UiEventWatcher {
    pub fn spawn() -> Option<Self> {
        let shared = Arc::new(UiEventShared::new());
        let shared_bg = Arc::clone(&shared);
        let (ready_tx, ready_rx) = std::sync::mpsc::sync_channel::<u32>(1);

        let handle = std::thread::Builder::new()
            .name("hbs-cu-winevent".to_string())
            .spawn(move || {
                unsafe {
                    let com_initialized = CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok();
                    let mut msg = MSG::default();
                    // Force creation of the thread's Win32 message queue before publishing thread_id
                    let _ = PeekMessageW(&mut msg, None, WM_USER, WM_USER, PM_NOREMOVE);
                    let tid = GetCurrentThreadId();
                    THREAD_EVENT_SINK.with(|slot| {
                        *slot.borrow_mut() = Some(Arc::clone(&shared_bg));
                    });
                    if ready_tx.send(tid).is_err() {
                        THREAD_EVENT_SINK.with(|slot| {
                            *slot.borrow_mut() = None;
                        });
                        if com_initialized {
                            CoUninitialize();
                        }
                        return;
                    }

                    let mut hooks: Vec<HWINEVENTHOOK> = Vec::new();
                    loop {
                        let ret = GetMessageW(&mut msg, None, 0, 0);
                        if ret.0 <= 0 {
                            break;
                        }
                        if msg.message == WM_APP_REBIND {
                            let pids = shared_bg
                                .desired_pids
                                .lock()
                                .map(|g| g.clone())
                                .unwrap_or_default();
                            install_hooks_for_pids(&pids, &mut hooks);
                            continue;
                        }
                        let _ = TranslateMessage(&msg);
                        DispatchMessageW(&msg);
                    }

                    unhook_all(&mut hooks);
                    THREAD_EVENT_SINK.with(|slot| {
                        *slot.borrow_mut() = None;
                    });
                    if com_initialized {
                        CoUninitialize();
                    }
                }
            })
            .ok()?;

        let thread_id = ready_rx.recv().ok()?;
        Some(Self {
            shared,
            thread_id,
            active_pids: Vec::new(),
            join_handle: Some(handle),
        })
    }

    /// Scopes WinEvent monitoring to `root_hwnd`'s process(es). Fast no-op when already bound.
    pub fn watch_window(&mut self, root_hwnd: isize) {
        if root_hwnd == 0 || !window_exists(root_hwnd) {
            return;
        }
        let (host_pid, eff_pid) = resolve_window_pids(root_hwnd);
        let mut pids = Vec::with_capacity(4);
        if eff_pid != 0 {
            pids.push(eff_pid);
        }
        if host_pid != 0 && host_pid != eff_pid {
            pids.push(host_pid);
        }
        for render_hwnd in find_chromium_render_widget_hwnds(root_hwnd) {
            let r_pid = get_window_pid(render_hwnd);
            if r_pid != 0 && !pids.contains(&r_pid) {
                pids.push(r_pid);
            }
        }
        pids.sort_unstable();
        pids.dedup();
        if self.active_pids == pids {
            return;
        }
        let was_empty = self.active_pids.is_empty();
        self.active_pids = pids.clone();
        if let Ok(mut guard) = self.shared.desired_pids.lock() {
            *guard = pids;
        }
        unsafe {
            let _ = PostThreadMessageW(self.thread_id, WM_APP_REBIND, WPARAM(0), LPARAM(0));
        }
        if was_empty {
            // Yield briefly so the listener thread processes WM_APP_REBIND before an immediate Invoke()
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    /// Removes all WinEvent hooks when the agent turn ends or enters idle state.
    pub fn clear_target(&mut self) {
        if self.active_pids.is_empty() {
            return;
        }
        self.active_pids.clear();
        if let Ok(mut guard) = self.shared.desired_pids.lock() {
            guard.clear();
        }
        unsafe {
            let _ = PostThreadMessageW(self.thread_id, WM_APP_REBIND, WPARAM(0), LPARAM(0));
        }
    }

    pub fn snapshot(&self) -> UiEventSnapshot {
        self.shared.snapshot()
    }

    pub fn wait_for_change_since(
        &self,
        baseline_seq: u64,
        max_wait: Duration,
        ct: &CancellationToken,
    ) -> bool {
        self.shared
            .wait_for_change_since(baseline_seq, max_wait, ct)
    }

    pub fn wait_for_post_action_quiescence(
        &self,
        baseline: UiEventSnapshot,
        used_l3: bool,
        already_waited_ms: u64,
        ct: &CancellationToken,
    ) {
        let initial_ms = if used_l3 { 16u64 } else { 10u64 }.saturating_sub(already_waited_ms);
        let max_ms = if used_l3 { 75u64 } else { 55u64 }.saturating_sub(already_waited_ms);
        if max_ms == 0 {
            return;
        }
        self.shared.wait_for_quiescence(
            baseline,
            Duration::from_millis(initial_ms),
            Duration::from_millis(8),
            Duration::from_millis(max_ms),
            ct,
        );
    }
}

impl Drop for UiEventWatcher {
    fn drop(&mut self) {
        unsafe {
            let _ = PostThreadMessageW(self.thread_id, WM_QUIT, WPARAM(0), LPARAM(0));
        }
        if let Some(handle) = self.join_handle.take() {
            let _ = handle.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ignores_cursor_and_caret_noise_while_classifying_popups_and_mutations() {
        assert_eq!(
            classify_relevant_winevent(EVENT_OBJECT_NAMECHANGE, OBJID_CARET.0),
            None
        );
        assert_eq!(
            classify_relevant_winevent(EVENT_OBJECT_SHOW, OBJID_CURSOR.0),
            None
        );
        assert_eq!(
            classify_relevant_winevent(EVENT_SYSTEM_MENUPOPUPSTART, 0),
            Some(true)
        );
        assert_eq!(
            classify_relevant_winevent(EVENT_OBJECT_VALUECHANGE, 0),
            Some(false)
        );
    }

    #[test]
    fn structural_changes_and_popup_openings_invalidate_local_feedback() {
        let shared = UiEventShared::new();
        let before = shared.snapshot();
        shared.record_event(false, false);
        assert_eq!(shared.snapshot().structure_seq, before.structure_seq);
        shared.record_event(false, true);
        assert_eq!(shared.snapshot().structure_seq, before.structure_seq + 1);
        shared.record_event(true, false);
        assert_eq!(shared.snapshot().structure_seq, before.structure_seq + 2);
    }

    #[test]
    fn quiescence_returns_rapidly_after_synchronous_mutation_settles() {
        let shared = Arc::new(UiEventShared::new());
        let baseline = shared.snapshot();
        // Simulate synchronous UIA Invoke() firing NAMECHANGE before wait_for_quiescence starts
        shared.record_event(false, false);

        let ct = CancellationToken::new();
        let t0 = Instant::now();
        shared.wait_for_quiescence(
            baseline,
            Duration::from_millis(20),
            Duration::from_millis(8),
            Duration::from_millis(80),
            &ct,
        );
        let elapsed = t0.elapsed();
        assert!(
            elapsed < Duration::from_millis(40),
            "expected fast quiescence settle, got {elapsed:?}"
        );
    }

    #[test]
    fn wait_for_change_wakes_immediately_when_event_arrives() {
        let shared = Arc::new(UiEventShared::new());
        let base_seq = shared.snapshot().seq;
        let shared_bg = Arc::clone(&shared);
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(8));
            shared_bg.record_event(true, true);
        });

        let ct = CancellationToken::new();
        let t0 = Instant::now();
        let changed = shared.wait_for_change_since(base_seq, Duration::from_millis(250), &ct);
        assert!(changed);
        assert!(t0.elapsed() < Duration::from_millis(100));
    }
}
