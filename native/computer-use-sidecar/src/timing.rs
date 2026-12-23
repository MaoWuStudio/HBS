// SPDX-License-Identifier: MPL-2.0
use std::cell::RefCell;
use std::time::{Duration, Instant};

// The Win32 worker serializes commands on a dedicated OS thread.
#[derive(Clone, Copy)]
pub enum Phase {
    Declared,
    Pointer,
    Input,
    Settle,
    Readback,
    Encode,
}
thread_local! { static TOTALS: RefCell<[Duration;6]> = const { RefCell::new([Duration::ZERO;6]) }; }

thread_local! { static GUIDE: RefCell<(Instant,Option<u64>)> = RefCell::new((Instant::now(),None)); }
pub fn guide_presented() {
    GUIDE.with_borrow_mut(|(start, shown)| {
        shown.get_or_insert_with(|| start.elapsed().as_millis() as u64);
    });
}
pub fn reset() {
    GUIDE.set((Instant::now(), None));
    TOTALS.set([Duration::ZERO; 6]);
}
pub struct Timer(Phase, Instant);
pub fn measure(phase: Phase) -> Timer {
    Timer(phase, Instant::now())
}
impl Drop for Timer {
    fn drop(&mut self) {
        TOTALS.with_borrow_mut(|v| v[self.0 as usize] += self.1.elapsed());
    }
}

pub fn snapshot() -> serde_json::Value {
    let [declared, pointer, input, settle, readback, encode] =
        TOTALS.with_borrow(|v| v.map(|d| d.as_millis() as u64));
    let mut values = serde_json::json!({"declared_wait_ms":declared, "pointer_anim_ms":pointer,
        "input_dwell_ms":input, "post_settle_ms":settle, "capture_readback_ms":readback, "resize_encode_ms":encode});
    if let Some(ms) = GUIDE.with_borrow(|v| v.1) {
        values["guide_present_ms"] = ms.into();
    }
    values
}

#[test]
fn independent_wait_phases_and_per_command_reset() {
    reset();
    TOTALS.with_borrow_mut(|v| {
        v[Phase::Declared as usize] = Duration::from_millis(2000);
        v[Phase::Settle as usize] = Duration::from_millis(140);
    });
    let result = snapshot();
    assert_eq!(result.as_object().unwrap().len(), 6);
    assert_eq!(result["post_settle_ms"], 140);
    assert_eq!(result["declared_wait_ms"], 2000);
    reset();
    assert_eq!(snapshot()["declared_wait_ms"], 0);
}
