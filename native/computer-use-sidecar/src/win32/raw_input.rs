// SPDX-License-Identifier: MPL-2.0
//! Passive HID attribution. No key text, event log, or synchronous input hooks.
use super::{hwnd_from_isize, hwnd_to_isize};
use crate::protocol::SidecarErrorCode;
use std::sync::{LazyLock, Mutex, MutexGuard, mpsc};
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Input::KeyboardAndMouse::*;
use windows::Win32::UI::Input::*;
use windows::Win32::UI::WindowsAndMessaging::*;
use windows::core::{PCWSTR, w};

pub const AGENT_INPUT_EXTRA_INFO: usize = 0x48425349;
const QUIET: Duration = Duration::from_millis(600);
const REPORT_WAIT: Duration = Duration::from_millis(750);
const DRAG: i64 = 64;
const HOST_RELEASE: Duration = Duration::from_millis(900);

#[derive(Default, Clone, Copy)]
struct Sample {
    escaped_at: Option<Instant>,
    escape: u64,
    sequence: u64,
    key: Option<(Instant, u16)>,
    button: Option<Instant>,
    motion: Option<Instant>,
    dx: i64,
    dy: i64,
}
fn moved(dx: i64, dy: i64, threshold: i64) -> bool {
    dx.abs() >= threshold || dy.abs() >= threshold || dx * dx + dy * dy >= threshold * threshold
}
impl Sample {
    fn active(self, now: Instant) -> bool {
        [self.key.map(|v| v.0), self.button, self.motion]
            .into_iter()
            .flatten()
            .any(|at| now.saturating_duration_since(at) < QUIET)
    }
    fn collision(self, start: Self) -> bool {
        self.escape != start.escape
            || self.sequence != start.sequence
            || moved(self.dx - start.dx, self.dy - start.dy, DRAG)
    }
}

#[derive(Default)]
struct Hardware {
    sample: Sample,
    win: u8,
    shift: u8,
    absolute: Option<(i32, i32)>,
    anchor: (i64, i64),
    last_motion: Option<Instant>,
    escape_down: bool,
    host_interaction_at: Option<Instant>,
}
impl Hardware {
    fn keyboard(&mut self, vk: u16, down: bool, now: Instant) {
        let bit = match VIRTUAL_KEY(vk) {
            VK_LWIN => Some((&mut self.win, 1)),
            VK_RWIN => Some((&mut self.win, 2)),
            VK_SHIFT | VK_LSHIFT => Some((&mut self.shift, 1)),
            VK_RSHIFT => Some((&mut self.shift, 2)),
            _ => None,
        };
        if let Some((mask, flag)) = bit {
            if down {
                *mask |= flag
            } else {
                *mask &= !flag
            }
            return;
        }
        if vk == VK_ESCAPE.0 {
            let edge = down && !self.escape_down;
            self.escape_down = down;
            if !edge {
                return;
            }
            if self
                .sample
                .escaped_at
                .is_some_and(|at| now.saturating_duration_since(at) <= Duration::from_secs(1))
            {
                self.sample.escape += 1;
                self.sample.escaped_at = None;
            } else {
                self.sample.escaped_at = Some(now);
            }
        }
        if !down
            || matches!(
                VIRTUAL_KEY(vk),
                VK_SNAPSHOT
                    | VK_CONTROL
                    | VK_LCONTROL
                    | VK_RCONTROL
                    | VK_MENU
                    | VK_LMENU
                    | VK_RMENU
            )
            || (VK_VOLUME_MUTE.0..=VK_MEDIA_PLAY_PAUSE.0).contains(&vk)
            || (vk == b'S' as u16 && self.win != 0 && self.shift != 0)
            || vk == 255
        {
            return;
        }
        if vk != VK_ESCAPE.0 {
            self.sample.escaped_at = None;
        }
        self.host_interaction_at = None;
        self.sample.sequence += 1;
        self.sample.key = Some((now, vk));
    }
    fn reset_pointer(&mut self, now: Instant) {
        self.sample.button = None;
        self.sample.motion = None;
        self.anchor = (self.sample.dx, self.sample.dy);
        self.last_motion = None;
        self.host_interaction_at = Some(now);
    }
    fn end_user_wait(&mut self, now: Instant) {
        self.reset_pointer(now);
        if self.sample.key.is_some_and(|(_, vk)| vk != VK_ESCAPE.0) {
            self.sample.key = None;
        }
    }
    fn mouse(&mut self, dx: i32, dy: i32, buttons: u16, now: Instant) {
        if buttons != 0 {
            self.host_interaction_at = None;
            self.sample.sequence += 1;
            self.sample.button = Some(now);
        }
        if dx == 0 && dy == 0 {
            return;
        }
        let s = &mut self.sample;
        if self
            .last_motion
            .is_none_or(|at| now.saturating_duration_since(at) >= QUIET)
        {
            self.anchor = (s.dx, s.dy);
        }
        self.last_motion = Some(now);
        s.dx += i64::from(dx);
        s.dy += i64::from(dy);
        // Only forgive a short, bounded release motion, never a new button or drag.
        let settling = self
            .host_interaction_at
            .is_some_and(|at| now.saturating_duration_since(at) <= HOST_RELEASE);
        let threshold = if settling { DRAG + DRAG / 2 } else { DRAG };
        if moved(s.dx - self.anchor.0, s.dy - self.anchor.1, threshold) {
            self.host_interaction_at = None;
            s.motion = Some(now);
            self.anchor = (s.dx, s.dy);
        }
    }
}

#[derive(Default)]
struct State {
    hardware: Hardware,
    injection: Option<(Instant, Option<(i32, i32)>)>,
    escape_seen: u64,
    // A turn spans observation and inference. Only the physical part of an
    // action arms the motion/key guard, but Escape fences the entire turn.
    turn_epoch: Option<u64>,
    epoch: Option<u64>,
    yield_before: u64,
    executing: Option<Sample>,
    progress: Option<tokio::sync::watch::Sender<bool>>,
    collided: bool,
    revoked: bool,
    delivered: bool,
    injection_failed: bool,
    releases: Vec<(u32, INPUT)>,
}
static STATE: LazyLock<Mutex<State>> = LazyLock::new(Default::default);
fn state() -> MutexGuard<'static, State> {
    STATE.lock().unwrap_or_else(|e| e.into_inner())
}

fn physical(device: bool, tag: u32, remote: bool, in_window: bool, expected: bool) -> bool {
    tag != AGENT_INPUT_EXTRA_INFO as u32 && (device || (remote && !in_window && !expected))
}

impl State {
    fn superseded(&self) -> bool {
        self.epoch.is_some_and(|epoch| epoch < self.yield_before)
    }

    fn finish_delivery(&mut self) {
        if self.releases.is_empty() {
            self.executing = None;
        }
    }

    fn shield_absorbed(&self, intercepted: bool, dx: i32, dy: i32) -> bool {
        // An actual drag or move during injection still competes for the cursor.
        // A stationary button hit swallowed by the shield cannot reach the app.
        intercepted
            && (self.executing.is_none() || (dx == 0 && dy == 0 && self.releases.is_empty()))
    }

    fn escape(&self) -> bool {
        self.hardware.sample.escape != self.escape_seen
    }
    fn release(&mut self) {
        for (_, up) in self.releases.drain(..).rev() {
            unsafe {
                let _ = SendInput(&[up], size_of::<INPUT>() as i32);
            }
        }
    }
    fn pointer(&mut self, host: bool, dx: i32, dy: i32, buttons: u16, now: Instant) {
        if host && self.epoch.is_none() && self.executing.is_none() {
            self.hardware.reset_pointer(now);
        } else {
            self.hardware.mouse(dx, dy, buttons, now);
        }
    }
    fn key(&mut self, host: bool, vk: u16, down: bool, now: Instant) {
        if host && self.epoch.is_none() && self.executing.is_none() && vk != VK_ESCAPE.0 {
            if matches!(
                VIRTUAL_KEY(vk),
                VK_LWIN | VK_RWIN | VK_SHIFT | VK_LSHIFT | VK_RSHIFT
            ) {
                self.hardware.keyboard(vk, down, now);
                return;
            }
            if self
                .hardware
                .sample
                .key
                .is_some_and(|(_, k)| k != VK_ESCAPE.0)
            {
                self.hardware.sample.key = None;
            }
            self.hardware.host_interaction_at = Some(now);
        } else {
            self.hardware.keyboard(vk, down, now);
        }
    }
    fn on_input(&mut self, raw: RAWINPUT) -> Option<u64> {
        let now = Instant::now();
        let mouse = raw.header.dwType == RIM_TYPEMOUSE.0;
        if !mouse && raw.header.dwType != RIM_TYPEKEYBOARD.0 {
            return None;
        }
        let tag = unsafe {
            if mouse {
                raw.data.mouse.ulExtraInformation
            } else {
                raw.data.keyboard.ExtraInformation
            }
        };
        let device = !raw.header.hDevice.0.is_null();
        let remote = !device && unsafe { GetSystemMetrics(SM_REMOTESESSION) } != 0;
        let mut cursor = POINT::default();
        let absolute = mouse && unsafe { raw.data.mouse.usFlags.0 & MOUSE_MOVE_ABSOLUTE.0 != 0 };
        let button_event =
            mouse && unsafe { raw.data.mouse.Anonymous.Anonymous.usButtonFlags != 0 };
        let has_position = mouse
            && (remote || absolute || self.executing.is_none() || button_event)
            && unsafe { GetCursorPos(&mut cursor) }.is_ok();
        let in_window = self
            .injection
            .is_some_and(|(at, _)| now.duration_since(at) < Duration::from_millis(50));
        let expected = has_position
            && self
                .injection
                .is_some_and(|(_, p)| p == Some((cursor.x, cursor.y)));
        if !physical(device, tag, remote, in_window, expected) {
            return None;
        }
        let previous_escape = self.hardware.sample.escape;
        if mouse {
            let m = unsafe { raw.data.mouse };
            let (dx, dy) = if absolute {
                if !has_position {
                    (0, 0)
                } else {
                    self.hardware
                        .absolute
                        .replace((cursor.x, cursor.y))
                        .map_or((0, 0), |(x, y)| (cursor.x - x, cursor.y - y))
                }
            } else {
                (m.lLastX, m.lLastY)
            };
            let mut host = false;
            if has_position && (self.executing.is_none() || button_event) {
                let window = unsafe { WindowFromPoint(cursor) };
                if self.shield_absorbed(
                    super::overlay::intercepts_pointer(hwnd_to_isize(window)),
                    dx,
                    dy,
                ) {
                    return None;
                }
                if self.epoch.is_none() {
                    host = super::is_protected_host_window(hwnd_to_isize(unsafe {
                        GetAncestor(window, GA_ROOT)
                    }));
                }
            }
            self.pointer(
                host,
                dx,
                dy,
                unsafe { m.Anonymous.Anonymous.usButtonFlags },
                now,
            );
        } else {
            let k = unsafe { raw.data.keyboard };
            let host = self.epoch.is_none()
                && self.executing.is_none()
                && k.VKey != VK_ESCAPE.0
                && unsafe {
                    let root = GetAncestor(GetForegroundWindow(), GA_ROOT);
                    super::is_protected_host_window(hwnd_to_isize(root))
                };
            self.key(host, k.VKey, k.Flags & 1 == 0, now);
        }
        if self.epoch.is_some()
            && (self.escape()
                || self
                    .executing
                    .is_some_and(|s| self.hardware.sample.collision(s)))
        {
            self.collided = true;
            self.release();
        }
        if self.hardware.sample.escape != previous_escape {
            return self.epoch.or(self.turn_epoch);
        }
        None
    }
}

// Pair each down with a precomputed release. The input thread can release a held
// button/modifier even while the STA is blocked in a foreign window or UIA call.
pub fn inject(input: INPUT, point: Option<(i32, i32)>) {
    let _timer = crate::timing::measure(crate::timing::Phase::Input);
    let mut s = state();
    let mut up = input;
    let (key, releasing) = unsafe {
        if input.r#type == INPUT_KEYBOARD {
            let k = input.Anonymous.ki;
            up.Anonymous.ki.dwFlags |= KEYEVENTF_KEYUP;
            (
                if k.wVk.0 == 0 {
                    65536 + u32::from(k.wScan)
                } else {
                    u32::from(k.wVk.0)
                },
                k.dwFlags.contains(KEYEVENTF_KEYUP),
            )
        } else {
            let flags = input.Anonymous.mi.dwFlags;
            let (id, flag) = if flags.0 & (MOUSEEVENTF_LEFTDOWN | MOUSEEVENTF_LEFTUP).0 != 0 {
                (131072, MOUSEEVENTF_LEFTUP)
            } else if flags.0 & (MOUSEEVENTF_RIGHTDOWN | MOUSEEVENTF_RIGHTUP).0 != 0 {
                (131073, MOUSEEVENTF_RIGHTUP)
            } else {
                (0, MOUSE_EVENT_FLAGS(0))
            };
            up.Anonymous.mi.dwFlags = flag;
            (id, id != 0 && flags.contains(flag))
        }
    };
    if releasing {
        let Some(index) = s.releases.iter().rposition(|(id, _)| *id == key) else {
            return;
        };
        // Use the original scan code even if the active keyboard layout changed.
        let (_, paired) = s.releases[index];
        s.injection = Some((Instant::now(), None));
        if unsafe { SendInput(&[paired], size_of::<INPUT>() as i32) } != 0 {
            s.releases.remove(index);
        } else {
            s.injection_failed = true;
            s.release();
        }
        return;
    } else if s.collided || s.revoked || s.escape() || s.injection_failed {
        return;
    }
    s.injection = Some((Instant::now(), point));
    if unsafe { SendInput(&[input], size_of::<INPUT>() as i32) } != 0 {
        s.delivered = true;
        if key != 0 {
            s.releases.push((key, up));
        }
    } else {
        s.injection_failed = true;
        s.release();
    }
}

pub fn end_user_wait() {
    let mut s = state();
    if s.epoch.is_none() {
        s.hardware.end_user_wait(Instant::now());
    }
}
// A change of direction takes effect at a step boundary, including a wait
// before delivery. Hard stop, pause and double Escape still revoke immediately.
pub fn yield_before(epoch: u64) {
    let mut s = state();
    s.yield_before = s.yield_before.max(epoch);
}

pub fn superseded() -> bool {
    state().superseded()
}

pub fn invalidate(epoch: u64) {
    let mut s = state();
    if s.epoch.is_some_and(|active| active < epoch) {
        s.revoked = true;
        s.release();
    }
}
pub fn track_turn(epoch: u64) {
    let mut s = state();
    if s.turn_epoch.is_none() {
        s.escape_seen = s.hardware.sample.escape;
    }
    s.turn_epoch = Some(epoch);
}
pub fn end_turn() {
    let mut s = state();
    s.escape_seen = s.hardware.sample.escape;
    s.turn_epoch = None;
}
pub fn acknowledge_escape() {
    let mut s = state();
    s.escape_seen = s.hardware.sample.escape;
}
pub fn escape() -> bool {
    state().escape()
}
pub fn injection_failed() -> bool {
    state().injection_failed
}
pub fn delivered() -> bool {
    state().delivered
}
pub fn finish_delivery() {
    state().finish_delivery();
}
pub fn collision() -> bool {
    let s = state();
    s.collided || s.escape()
}
pub fn sequence() -> u64 {
    state().hardware.sample.sequence
}
#[derive(Clone, Default)]
pub struct Baseline {
    foreground: isize,
    bounds: Option<super::RectPx>,
    pid: u32,
    title: String,
    sequence: u64,
}
impl Baseline {
    pub fn capture(hwnd: isize, bounds: Option<super::RectPx>) -> Self {
        let foreground = unsafe { hwnd_to_isize(GetForegroundWindow()) };
        let target = if hwnd == 0 { foreground } else { hwnd };
        Self {
            foreground,
            bounds,
            pid: super::get_window_pid(target),
            title: super::get_window_title_raw(target),
            sequence: sequence(),
        }
    }
    fn changed(&self, current: &Self, shared_focus: bool) -> bool {
        self.bounds != current.bounds
            || self.pid != current.pid
            || self.foreground != current.foreground
            || self.title != current.title
            || (shared_focus && self.sequence != current.sequence)
    }
    // UIA may continue against an unchanged background target. Input on the
    // target itself can switch tabs without changing either HWND or title.
    fn target_changed(&self, hwnd: isize, current: &Self) -> bool {
        self.pid != current.pid
            || self.title != current.title
            || (current.foreground == hwnd && self.sequence != current.sequence)
    }
    pub fn stale_target(&self, hwnd: isize) -> bool {
        self.sequence != sequence() && self.target_changed(hwnd, &Self::capture(hwnd, None))
    }
    pub fn validate(
        &self,
        hwnd: isize,
        bounds: Option<super::RectPx>,
    ) -> Result<(), SidecarErrorCode> {
        if bounds.is_none()
            || self.changed(
                &Self::capture(hwnd, bounds),
                hwnd == 0 || hwnd == self.foreground,
            )
        {
            return Err(SidecarErrorCode::ErrStaleRef);
        }
        Ok(())
    }
}
pub struct Action;
pub fn begin(epoch: u64, progress: tokio::sync::watch::Sender<bool>) -> Action {
    track_turn(epoch);
    let mut s = state();
    s.epoch = Some(epoch);
    s.progress = Some(progress);
    s.revoked = false;
    s.delivered = false;
    s.injection_failed = false;
    s.executing = None;
    s.collided = false;
    Action
}
impl Drop for Action {
    fn drop(&mut self) {
        let mut s = state();
        s.release();
        s.epoch = None;
        s.progress = None;
        s.executing = None;
        s.collided = false;
    }
}

#[derive(PartialEq, Debug)]
enum Handoff {
    Ready,
    Wait,
    ReportWait,
}
fn handoff(active: bool, elapsed: Duration) -> Handoff {
    if !active {
        Handoff::Ready
    } else if elapsed >= REPORT_WAIT {
        Handoff::ReportWait
    } else {
        Handoff::Wait
    }
}

pub fn before_physical(
    ct: &CancellationToken,
    overlay: &mut super::overlay::OverlayBorder,
) -> Result<(), SidecarErrorCode> {
    let start = Instant::now();
    let mut reported = false;
    loop {
        let mut s = state();
        if s.escape() {
            return Err(SidecarErrorCode::UserInterrupted);
        }
        if ct.is_cancelled() {
            return Err(SidecarErrorCode::ErrCancelled);
        }
        if s.revoked || s.superseded() {
            return Err(SidecarErrorCode::ErrCancelled);
        }
        if s.collided {
            return Err(SidecarErrorCode::ErrInputCollision);
        }
        if s.executing.is_some() {
            return Ok(());
        }
        let held = [
            VK_LBUTTON, VK_RBUTTON, VK_MBUTTON, VK_CONTROL, VK_MENU, VK_SHIFT, VK_LWIN, VK_RWIN,
        ]
        .iter()
        .any(|key| unsafe { GetAsyncKeyState(i32::from(key.0)) } < 0);
        match handoff(
            held || s.hardware.sample.active(Instant::now()),
            start.elapsed(),
        ) {
            Handoff::Ready => {
                if reported && let Some(progress) = &s.progress {
                    progress.send_replace(false);
                }
                s.executing = Some(s.hardware.sample);
                return Ok(());
            }
            Handoff::ReportWait if !reported => {
                reported = true;
                if let Some(progress) = &s.progress {
                    progress.send_replace(true);
                }
            }
            _ => (),
        }
        drop(s);
        crate::worker::drain_thread_messages();
        if super::is_secure_desktop_active() {
            return Err(SidecarErrorCode::ErrSecureDesktopBlocked);
        }
        if overlay.needs_tick() {
            overlay.tick();
        }
        std::thread::sleep(Duration::from_millis(25));
    }
}

unsafe extern "system" fn procedure(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    if msg == WM_INPUT {
        let mut raw = RAWINPUT::default();
        let mut size = size_of::<RAWINPUT>() as u32;
        let header = size_of::<RAWINPUTHEADER>() as u32;
        let count = unsafe {
            GetRawInputData(
                HRAWINPUT(l.0 as *mut _),
                RID_INPUT,
                Some((&mut raw as *mut RAWINPUT).cast()),
                &mut size,
                header,
            )
        };
        if count != u32::MAX && count >= header && count == raw.header.dwSize {
            let stop = state().on_input(raw);
            if let Some(epoch) = stop {
                crate::actuator::advance_epoch(epoch.saturating_add(1))
            }
        }
    } else if msg == WM_DESTROY {
        unsafe { PostQuitMessage(0) }
    }
    unsafe { DefWindowProcW(hwnd, msg, w, l) }
}

pub struct Listener(isize, std::thread::JoinHandle<()>);
impl Listener {
    pub fn start() -> Result<Self, String> {
        let (tx, rx) = mpsc::sync_channel(1);
        let thread = std::thread::Builder::new()
            .name("hbs-raw-input".into())
            .spawn(move || unsafe {
                let result = (|| -> windows::core::Result<HWND> {
                    let instance = GetModuleHandleW(PCWSTR::null())?;
                    let class = w!("HbsRawInputSink");
                    let wc = WNDCLASSW {
                        lpfnWndProc: Some(procedure),
                        hInstance: instance.into(),
                        lpszClassName: class,
                        ..Default::default()
                    };
                    let _ = RegisterClassW(&wc);
                    let hwnd = CreateWindowExW(
                        WINDOW_EX_STYLE(0),
                        class,
                        PCWSTR::null(),
                        WINDOW_STYLE(0),
                        0,
                        0,
                        0,
                        0,
                        Some(HWND_MESSAGE),
                        None,
                        Some(instance.into()),
                        None,
                    )?;
                    let devices = [2, 6].map(|usage| RAWINPUTDEVICE {
                        usUsagePage: 1,
                        usUsage: usage,
                        dwFlags: RIDEV_INPUTSINK,
                        hwndTarget: hwnd,
                    });
                    RegisterRawInputDevices(&devices, size_of::<RAWINPUTDEVICE>() as u32)?;
                    Ok(hwnd)
                })();
                let hwnd = match result {
                    Ok(h) => h,
                    Err(error) => {
                        let _ = tx.send(Err(error.to_string()));
                        return;
                    }
                };
                if tx.send(Ok(hwnd_to_isize(hwnd))).is_err() {
                    return;
                }
                let mut msg = MSG::default();
                while GetMessageW(&mut msg, None, 0, 0).0 > 0 {
                    let _ = DispatchMessageW(&msg);
                }
            })
            .map_err(|e| e.to_string())?;
        Ok(Self(rx.recv().map_err(|e| e.to_string())??, thread))
    }
}
impl Drop for Listener {
    fn drop(&mut self) {
        if !self.1.is_finished() {
            unsafe {
                let _ = PostMessageW(
                    Some(hwnd_from_isize(self.0)),
                    WM_CLOSE,
                    WPARAM(0),
                    LPARAM(0),
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn tagged_and_unattributed_software_are_not_hid() {
        assert!(!physical(false, 0, false, false, false));
        assert!(!physical(
            false,
            AGENT_INPUT_EXTRA_INFO as u32,
            false,
            false,
            false
        ));
        assert!(!physical(
            true,
            AGENT_INPUT_EXTRA_INFO as u32,
            true,
            false,
            false
        ));
        assert!(!physical(false, 0, true, true, false));
        assert!(!physical(false, 0, true, false, true));
        assert!(physical(false, 0, true, false, false));
        assert!(physical(true, 0, false, true, true));
    }
    #[test]
    fn screenshots_media_and_modifiers_do_not_claim_input() {
        let mut h = Hardware::default();
        let now = Instant::now();
        for key in [
            VK_SNAPSHOT,
            VK_VOLUME_MUTE,
            VK_VOLUME_UP,
            VK_VOLUME_DOWN,
            VK_MEDIA_PLAY_PAUSE,
            VK_CONTROL,
            VK_MENU,
            VK_RWIN,
            VK_SHIFT,
            VK_S,
        ] {
            h.keyboard(key.0, true, now);
        }
        assert!(!h.sample.active(now));
        h.keyboard(VK_RWIN.0, false, now);
        h.keyboard(VK_S.0, true, now);
        assert!(h.sample.active(now));
        assert_eq!(h.sample.key.unwrap().1, VK_S.0);
    }
    #[test]
    fn escape_during_inference_fences_the_observed_epoch_without_an_active_action() {
        let mut state = State {
            turn_epoch: Some(17),
            ..Default::default()
        };
        let mut input = RAWINPUT::default();
        input.header.dwType = RIM_TYPEKEYBOARD.0;
        input.header.hDevice = windows::Win32::Foundation::HANDLE(std::ptr::dangling_mut());
        input.data.keyboard = RAWKEYBOARD {
            VKey: VK_ESCAPE.0,
            ..Default::default()
        };
        assert_eq!(state.on_input(input), None);
        assert!(!state.escape());
        assert_eq!(state.on_input(input), None);
        assert_eq!(state.hardware.sample.sequence, 1);
        input.data.keyboard.Flags = 1;
        assert_eq!(state.on_input(input), None);
        input.data.keyboard.Flags = 0;
        assert_eq!(state.on_input(input), Some(17));
        assert!(state.escape());
        assert_eq!(state.on_input(input), None);
    }
    #[test]
    fn single_escape_yields_but_two_slow_edges_do_not_stop() {
        let mut s = State::default();
        let now = Instant::now();
        s.hardware.keyboard(VK_ESCAPE.0, true, now);
        s.hardware.keyboard(VK_ESCAPE.0, false, now);
        assert!(!s.escape());
        assert!(s.hardware.sample.active(now));
        s.hardware
            .keyboard(VK_ESCAPE.0, true, now + Duration::from_millis(1001));
        assert!(!s.escape());
        assert_eq!(s.hardware.sample.sequence, 2);
        assert!(s.hardware.sample.collision(Sample::default()));
    }
    #[test]
    fn relative_motion_with_our_marker_is_never_a_collision() {
        let mut state = State {
            epoch: Some(1),
            executing: Some(Sample::default()),
            ..Default::default()
        };
        let mut raw = RAWINPUT::default();
        raw.header.dwType = RIM_TYPEMOUSE.0;
        raw.header.hDevice = windows::Win32::Foundation::HANDLE(std::ptr::dangling_mut());
        raw.data.mouse = RAWMOUSE {
            lLastX: 500,
            lLastY: -700,
            ulExtraInformation: AGENT_INPUT_EXTRA_INFO as u32,
            ..Default::default()
        };
        state.on_input(raw);
        assert!(!state.collided);
        raw.data.mouse.ulExtraInformation = 0;
        state.on_input(raw);
        assert!(state.collided);
    }
    #[test]
    fn cumulative_motion_and_wheel_preempt_only_at_execution() {
        let mut h = Hardware::default();
        let now = Instant::now();
        let sample = h.sample;
        for _ in 0..19 {
            h.mouse(1, 0, 0, now);
        }
        assert!(!h.sample.collision(sample));
        assert!(!h.sample.active(now));
        h.mouse(DRAG as i32 - 19, 0, 0, now);
        assert!(h.sample.collision(sample));
        assert!(h.sample.active(now));
        assert!(!h.sample.active(now + QUIET));
        let second = h.sample;
        h.mouse(0, 0, 0x400, now + QUIET);
        assert!(h.sample.collision(second));
        assert!(h.sample.active(now + QUIET));
    }
    #[test]
    fn host_pointer_is_exempt_only_before_delivery() {
        let now = Instant::now();
        let mut s = State::default();
        s.pointer(true, 120, 0, 1, now);
        s.pointer(false, 70, 0, 0, now + QUIET);
        assert_eq!(
            handoff(s.hardware.sample.active(now + QUIET), Duration::ZERO),
            Handoff::Ready
        );
        assert_eq!(s.hardware.sample.sequence, 0);
        s.pointer(false, 0, 0, 1, now + QUIET);
        assert!(s.hardware.sample.active(now + QUIET));
        s.epoch = Some(1);
        let start = s.hardware.sample;
        s.executing = Some(start);
        s.pointer(true, DRAG as i32, 0, 0, now + QUIET);
        assert!(s.hardware.sample.collision(start));
        let start = s.hardware.sample;
        s.pointer(true, 0, 0, 1, now + QUIET);
        assert!(s.hardware.sample.collision(start));
    }
    #[test]
    fn user_wait_resets_pointer_only_and_preserves_double_escape() {
        let now = Instant::now();
        let mut h = Hardware::default();
        h.mouse(100, 0, 1, now);
        h.keyboard(VK_RETURN.0, true, now);
        h.end_user_wait(now);
        assert!(h.sample.motion.is_none() && h.sample.button.is_none() && h.sample.key.is_none());
        h.mouse(100, 0, 1, now);
        h.keyboard(VK_ESCAPE.0, true, now);
        h.keyboard(VK_ESCAPE.0, false, now);
        h.end_user_wait(now);
        assert!(h.sample.motion.is_none() && h.sample.button.is_none());
        assert!(h.sample.key.is_some());
        h.keyboard(VK_ESCAPE.0, true, now + QUIET);
        assert_eq!(h.sample.escape, 1);
    }
    #[test]
    fn host_keyboard_is_exempt_before_delivery_except_escape() {
        let now = Instant::now();
        let mut s = State::default();
        s.key(true, VK_RETURN.0, true, now);
        assert!(!s.hardware.sample.active(now));
        assert_eq!(s.hardware.sample.sequence, 0);
        s.key(true, VK_ESCAPE.0, true, now);
        s.key(true, VK_ESCAPE.0, false, now);
        assert!(s.hardware.sample.active(now));
        assert_eq!(s.hardware.sample.sequence, 1);
        s.key(true, VK_ESCAPE.0, true, now + Duration::from_millis(200));
        assert_eq!(s.hardware.sample.escape, 1);
        s.epoch = Some(1);
        let start = s.hardware.sample;
        s.executing = Some(start);
        s.key(true, VK_RETURN.0, true, now + QUIET);
        assert!(s.hardware.sample.collision(start));
    }
    #[test]
    fn shield_only_absorbs_blocked_hits_and_capture_is_outside_delivery() {
        let mut s = State {
            epoch: Some(1),
            executing: Some(Sample::default()),
            ..Default::default()
        };
        assert!(s.shield_absorbed(true, 0, 0));
        assert!(!s.shield_absorbed(false, 0, 0));
        assert!(!s.shield_absorbed(true, 100, 0));
        s.finish_delivery();
        assert!(s.executing.is_none());
        assert_eq!(s.epoch, Some(1));
        assert!(s.shield_absorbed(true, 100, 0));
        s.collided = true;
        s.finish_delivery();
        assert!(s.collided);
    }

    #[test]
    fn steering_retires_old_steps_without_revoking_active_injection() {
        let mut s = State {
            epoch: Some(4),
            executing: Some(Sample::default()),
            yield_before: 5,
            ..Default::default()
        };
        assert!(s.superseded());
        assert!(!s.revoked && !s.collided && !s.escape());
        s.epoch = Some(5);
        assert!(!s.superseded());
    }

    #[test]
    fn user_gets_a_quiet_interval_before_physical_delivery() {
        let now = Instant::now();
        let mut h = Hardware::default();
        h.mouse(0, 0, 1, now);
        assert_eq!(handoff(h.sample.active(now), Duration::ZERO), Handoff::Wait);
        assert_eq!(handoff(h.sample.active(now + QUIET), QUIET), Handoff::Ready);
        h.keyboard(VK_A.0, true, now + QUIET);
        assert_eq!(
            handoff(h.sample.active(now + REPORT_WAIT), REPORT_WAIT),
            Handoff::ReportWait
        );
        assert_eq!(handoff(true, Duration::from_secs(30)), Handoff::ReportWait);
        assert_eq!(handoff(false, Duration::from_secs(30)), Handoff::Ready);
    }

    #[test]
    fn thinking_gap_can_resume_only_with_unchanged_target() {
        let a = Baseline {
            foreground: 10,
            ..Default::default()
        };
        assert!(!a.changed(&a, false));
        let mut b = a.clone();
        b.foreground = 11;
        assert!(a.changed(&b, false));
        b = a.clone();
        b.bounds = Some(super::super::RectPx {
            left: 1,
            top: 0,
            right: 100,
            bottom: 90,
        });
        assert!(a.changed(&b, false));
        b = a.clone();
        b.sequence = 1;
        assert!(a.changed(&b, true));
        assert!(a.target_changed(10, &b));
        assert!(!a.target_changed(11, &b));
        b.title = "other tab".into();
        assert!(a.target_changed(11, &b));
    }
}
