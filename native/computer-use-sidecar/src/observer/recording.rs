// SPDX-License-Identifier: MPL-2.0
use super::{
    SnapshotRingBuffer,
    capture::{BgraFrame, PersistentWgcCapture, SharedD3dDevice},
    error_tool_result, mp4,
};
use crate::{
    protocol::{
        InspectAction, InspectVisualRequest, RecordingAudio, RecordingHost, RecordingQuality,
        SidecarErrorCode,
    },
    win32::{self, RectPx, loopback},
};
use rmcp::model::{CallToolResult, ContentBlock};
use serde_json::{Value, json};
use std::{
    fs,
    path::Path,
    sync::mpsc::{self, RecvTimeoutError},
    thread,
    time::{Duration, Instant},
};
use tokio_util::sync::CancellationToken;
use windows::Win32::System::Com::CoUninitialize;

enum WorkerControl {
    Checkpoint {
        max_duration_ms: Option<u32>,
        reply: mpsc::Sender<Result<Value, String>>,
    },
    Stop,
}

#[derive(Default)]
pub struct Recorder(Option<Job>);
struct Job {
    hwnd: isize,
    control: mpsc::Sender<WorkerControl>,
    cancel: CancellationToken,
    thread: thread::JoinHandle<Result<Value, String>>,
}
impl Drop for Recorder {
    fn drop(&mut self) {
        self.cancel();
    }
}

fn duration(req: &InspectVisualRequest) -> Result<u32, String> {
    match req.action {
        InspectAction::RecordClip if req.max_duration_ms.is_none() => {
            Some(req.duration_ms.unwrap_or(5000)).filter(|ms| (1000..=60000).contains(ms))
        }
        InspectAction::RecordStart if req.duration_ms.is_none() => {
            Some(req.max_duration_ms.unwrap_or(30000)).filter(|ms| (1000..=120000).contains(ms))
        }
        InspectAction::RecordCheckpoint if req.duration_ms.is_none() => match req.max_duration_ms {
            None => Some(0),
            Some(ms) if (1000..=120000).contains(&ms) => Some(ms),
            _ => None,
        },
        _ => None,
    }
    .ok_or_else(|| "Invalid recording duration".into())
}
fn sizing(quality: RecordingQuality, w: u32, h: u32) -> (u32, u32, u32) {
    let (edge, fps) = match quality {
        RecordingQuality::Low => (720, 5),
        RecordingQuality::Medium => (1280, 10),
        RecordingQuality::High => (1920, 20),
    };
    let scale = (edge as f64 / w.max(h) as f64).min(1.);
    let size = |v: u32| ((v as f64 * scale).round() as u32).max(2) & !1;
    (size(w), size(h), fps)
}
impl Recorder {
    pub fn cancel(&mut self) {
        if let Some(job) = self.0.take() {
            job.cancel.cancel();
            drop(job.control);
            let _ = job.thread.join();
        }
    }
    pub fn execute(
        &mut self,
        req: InspectVisualRequest,
        ring: &SnapshotRingBuffer,
        ct: &CancellationToken,
    ) -> CallToolResult {
        match self.run(req, ring, ct) {
            Ok(value) => CallToolResult::success(vec![ContentBlock::text(value.to_string())]),
            Err(e) => error_tool_result(SidecarErrorCode::ErrInvalidArgs, e),
        }
    }
    fn run(
        &mut self,
        req: InspectVisualRequest,
        ring: &SnapshotRingBuffer,
        ct: &CancellationToken,
    ) -> Result<Value, String> {
        let explicit = req
            .window_id
            .as_deref()
            .map(|s| win32::parse_hwnd_id(s).ok_or("Invalid window_id"))
            .transpose()?;
        if req.action == InspectAction::RecordStop {
            let job = self.0.as_ref().ok_or("No recording in progress")?;
            if explicit.is_some_and(|h| h != job.hwnd) {
                return Err("Recording window changed".into());
            }
            let job = self.0.take().unwrap();
            let _ = job.control.send(WorkerControl::Stop);
            return job.thread.join().map_err(|_| "Recording worker failed")?;
        }
        if req.action == InspectAction::RecordCheckpoint {
            let job = self.0.as_ref().ok_or("No recording in progress")?;
            if explicit.is_some_and(|h| h != job.hwnd) {
                return Err("Recording window changed".into());
            }
            if !req.snapshot_id.is_empty() || req.target_ref.is_some() || req.region.is_some() {
                return Err("Invalid recording region".into());
            }
            let _ = duration(&req)?;
            let (reply_tx, reply_rx) = mpsc::channel();
            if job
                .control
                .send(WorkerControl::Checkpoint {
                    max_duration_ms: req.max_duration_ms,
                    reply: reply_tx,
                })
                .is_err()
            {
                let job = self.0.take().unwrap();
                return job.thread.join().map_err(|_| "Recording worker failed")?;
            }
            return match reply_rx.recv() {
                Ok(Ok(value)) => Ok(value),
                Ok(Err(err)) => {
                    if let Some(job) = self.0.take() {
                        let _ = job.thread.join();
                    }
                    Err(err)
                }
                Err(_) => {
                    let job = self.0.take().unwrap();
                    job.thread.join().map_err(|_| "Recording worker failed")?
                }
            };
        }
        if self.0.is_some() {
            return Err("Stop the current recording first".into());
        }
        let ms = duration(&req)?;
        let host = req.recording.ok_or("Missing host recording authority")?;
        if !host.directory.is_absolute()
            || !host.directory.is_dir()
            || win32::protected_host_pid() != Some(host.root_pid)
        {
            return Err("Invalid recording authority".into());
        }
        let snap = if req.snapshot_id.is_empty() {
            None
        } else {
            Some(
                ring.get_snapshot(&req.snapshot_id)
                    .ok_or("Stale snapshot_id")?,
            )
        };
        let hwnd = snap
            .map(|s| s.root_hwnd)
            .or(explicit)
            .ok_or("Provide window_id or snapshot_id")?;
        if explicit.is_some_and(|id| id != hwnd)
            || win32::is_secure_desktop_active()
            || !win32::window_exists(hwnd)
            || win32::is_window_minimized(hwnd)
            || (win32::is_protected_host_window(hwnd) && !req.allow_protected_host_window)
        {
            return Err("Window unavailable or protected".into());
        }
        let bounds = win32::get_extended_frame_bounds(hwnd).ok_or("Missing window bounds")?;
        let rect = match (req.target_ref, req.region) {
            (Some(target), None) => ring
                .resolve_element_ref(&target, Some(&req.snapshot_id), hwnd)
                .filter(|(s, _)| s.snapshot_id == req.snapshot_id)
                .map(|(_, e)| e.bounds_abs)
                .ok_or("Stale target_ref")?,
            (None, Some(r))
                if r.iter().all(|x| (0.0..=1000.).contains(x)) && r[2] > r[0] && r[3] > r[1] =>
            {
                let canvas = snap.map(|s| s.canvas_rect).unwrap_or(bounds);
                let (left, top) = canvas.denormalize_point(r[0], r[1]);
                let (x, y) = canvas.denormalize_point(r[2], r[3]);
                RectPx {
                    left,
                    top,
                    right: x + 1,
                    bottom: y + 1,
                }
            }
            (None, None) => bounds,
            _ => return Err("Invalid recording region".into()),
        }
        .intersect(bounds);
        if rect.is_empty() {
            return Err("Empty recording region".into());
        }
        let clip = req.action == InspectAction::RecordClip;
        let (control_tx, control_rx) = mpsc::channel();
        let cancel = if clip {
            ct.clone()
        } else {
            CancellationToken::new()
        };
        let worker_cancel = cancel.clone();
        let (ready, receive) = mpsc::channel();
        let owner = win32::resolve_window_pids(hwnd);
        let task = thread::Builder::new()
            .name("hbs-window-recording".into())
            .spawn(move || {
                win32::init_worker_thread_com()?;
                let result = record(
                    Capture {
                        hwnd,
                        owner,
                        bounds,
                        rect,
                        quality: req.quality,
                        audio: req.audio,
                        host,
                        ms,
                        clip,
                    },
                    control_rx,
                    worker_cancel,
                    ready,
                );
                unsafe {
                    CoUninitialize();
                }
                result
            })
            .map_err(|e| e.to_string())?;
        if receive.recv().is_err() || clip {
            return task.join().map_err(|_| "Capture failed")?;
        }
        self.0 = Some(Job {
            hwnd,
            control: control_tx,
            cancel,
            thread: task,
        });
        Ok(json!({"status":"recording","maxDurationMs":ms,"window_id":win32::format_hwnd_id(hwnd)}))
    }
}

struct Capture {
    hwnd: isize,
    owner: (u32, u32),
    bounds: RectPx,
    rect: RectPx,
    quality: RecordingQuality,
    audio: RecordingAudio,
    host: RecordingHost,
    ms: u32,
    clip: bool,
}
impl Capture {
    fn pixels(&self, frame: BgraFrame, w: u32, h: u32) -> Vec<u8> {
        let r = self.rect;
        let b = self.bounds;
        let sx = frame.width as f64 / b.width() as f64;
        let sy = frame.height as f64 / b.height() as f64;
        let mut out = vec![0; (w * h * 4) as usize];
        for y in 0..h {
            let row = (((r.top - b.top) as f64 + (y as f64 + 0.5) * r.height() as f64 / h as f64)
                * sy) as u32;
            for x in 0..w {
                let col = (((r.left - b.left) as f64
                    + (x as f64 + 0.5) * r.width() as f64 / w as f64)
                    * sx) as u32;
                let i = ((row.min(frame.height - 1) * frame.width + col.min(frame.width - 1)) * 4)
                    as usize;
                let j = ((y * w + x) * 4) as usize;
                out[j..j + 4].copy_from_slice(&frame.pixels[i..i + 4]);
            }
        }
        out
    }
}
fn audio_status(enabled: bool, peak: Option<u16>) -> &'static str {
    if !enabled {
        "disabled"
    } else {
        match peak {
            None => "unavailable",
            Some(0..=3) => "silent_stripped",
            Some(_) => "captured",
        }
    }
}
#[allow(clippy::too_many_arguments)]
fn seal_segment(
    writer: mp4::Video,
    seg_elapsed: Duration,
    enabled: bool,
    audio: &mut Option<loopback::Loopback>,
    host_dir: &Path,
    segment_index: u64,
    is_final: bool,
    auto_finalized: bool,
    hwnd: isize,
    w: u32,
    h: u32,
    fps: u32,
) -> Result<Value, String> {
    let mf = |e: windows::core::Error| format!("Media Foundation: {e}");
    if audio
        .as_mut()
        .is_some_and(|a| a.advance(seg_elapsed).is_err())
    {
        *audio = None;
    }
    let seg_peak = audio.as_mut().map(|a| std::mem::replace(&mut a.peak, 0));
    let mut seg_pcm = audio
        .as_mut()
        .map(|a| std::mem::take(&mut a.pcm))
        .unwrap_or_default();
    let mut status = audio_status(enabled, seg_peak);
    let video = host_dir.join("video.mp4");
    let out_name = if is_final && segment_index == 1 {
        "clip.mp4".to_string()
    } else {
        format!("clip-{segment_index}.mp4")
    };
    let output = host_dir.join(&out_name);
    writer.finish().map_err(mf)?;
    if status == "captured" {
        seg_pcm.resize(
            (seg_elapsed.as_micros() * 48000 / 1_000_000) as usize * 4,
            0,
        );
        if mp4::add_audio(&video, &output, &seg_pcm).is_ok() {
            let _ = fs::remove_file(&video);
        } else {
            status = "unavailable";
            let _ = fs::remove_file(&output);
        }
    }
    if status != "captured" {
        fs::rename(&video, &output).map_err(|e| e.to_string())?;
    }
    Ok(json!({
        "status": "completed",
        "file": out_name,
        "segmentIndex": segment_index,
        "recordingActive": !is_final,
        "window_id": win32::format_hwnd_id(hwnd),
        "durationMs": seg_elapsed.as_millis().max(1) as u64,
        "width": w,
        "height": h,
        "fps": fps,
        "hasAudio": status == "captured",
        "audioCapture": status,
        "autoFinalized": auto_finalized,
    }))
}
fn record(
    c: Capture,
    control_rx: mpsc::Receiver<WorkerControl>,
    cancel: CancellationToken,
    ready: mpsc::Sender<()>,
) -> Result<Value, String> {
    let mf = |e: windows::core::Error| format!("Media Foundation: {e}");
    let _foundation = mp4::Foundation::start().map_err(mf)?;
    let d3d = SharedD3dDevice::create()?;
    let (mut pool, first) =
        PersistentWgcCapture::start(&d3d, super::capture::CaptureTarget::Window(c.hwnd))?;
    let (w, h, fps) = sizing(c.quality, c.rect.width() as u32, c.rect.height() as u32);
    let video = c.host.directory.join("video.mp4");
    let mut writer = mp4::Video::create(&video, w, h, fps).map_err(mf)?;
    let enabled = c.audio != RecordingAudio::None
        && loopback::allowed(&c.host, c.owner.0)
        && loopback::allowed(&c.host, c.owner.1);
    let mut audio = if enabled {
        loopback::Loopback::open(c.audio, c.owner.1, c.host.root_pid, &cancel).ok()
    } else {
        None
    };
    let mut segment_index: u64 = 1;
    let mut current_ms = c.ms;
    let mut deadline = Duration::from_millis(current_ms.into());
    let mut seg_start = Instant::now();
    let mut frame = Some(first);
    let mut next: u64 = 0;
    let mut tick = Duration::ZERO;
    let mut explicit_stop = false;
    loop {
        if cancel.is_cancelled() {
            return Err("Recording cancelled".into());
        }
        let elapsed = seg_start.elapsed();
        if next > 0 && elapsed >= deadline {
            break;
        }
        if elapsed >= tick {
            if win32::is_secure_desktop_active()
                || !win32::window_exists(c.hwnd)
                || win32::resolve_window_pids(c.hwnd) != c.owner
            {
                return Err("Recording target changed".into());
            }
            if audio.as_mut().is_some_and(|a| a.advance(elapsed).is_err()) {
                audio = None;
            }
            tick += Duration::from_millis(20);
        }
        // A 20 fps frame is due halfway through every other 20 ms audio interval.
        let index = (elapsed.as_millis() as u64 * fps as u64) / 1000;
        if index >= next {
            let bgra = match frame.take() {
                Some(f) => f,
                None => pool.capture_or_refresh(&d3d)?,
            };
            writer.write(&c.pixels(bgra, w, h), index).map_err(mf)?;
            let initial = next == 0;
            next = index + 1;
            if initial {
                let _ = ready.send(());
            }
        }
        let next_video = Duration::from_millis(next * 1000 / fps as u64);
        let wait = tick
            .min(next_video)
            .min(deadline)
            .saturating_sub(seg_start.elapsed());
        match control_rx.recv_timeout(wait) {
            Ok(WorkerControl::Stop) => {
                explicit_stop = true;
                break;
            }
            Ok(WorkerControl::Checkpoint {
                max_duration_ms,
                reply,
            }) => {
                if next == 0 {
                    let bgra = match frame.take() {
                        Some(f) => f,
                        None => match pool.capture_or_refresh(&d3d) {
                            Ok(f) => f,
                            Err(e) => {
                                let _ = reply.send(Err(e.clone()));
                                return Err(e);
                            }
                        },
                    };
                    if let Err(e) = writer.write(&c.pixels(bgra, w, h), 0).map_err(mf) {
                        let _ = reply.send(Err(e.clone()));
                        return Err(e);
                    }
                    let _ = ready.send(());
                }
                let seg_elapsed = seg_start
                    .elapsed()
                    .min(deadline)
                    .max(Duration::from_millis(1));
                let seg_json = match seal_segment(
                    writer,
                    seg_elapsed,
                    enabled,
                    &mut audio,
                    &c.host.directory,
                    segment_index,
                    false,
                    false,
                    c.hwnd,
                    w,
                    h,
                    fps,
                ) {
                    Ok(v) => v,
                    Err(e) => {
                        let _ = reply.send(Err(e.clone()));
                        return Err(e);
                    }
                };
                segment_index += 1;
                if let Some(ms) = max_duration_ms {
                    current_ms = ms;
                }
                deadline = Duration::from_millis(current_ms.into());
                writer = match mp4::Video::create(&video, w, h, fps).map_err(mf) {
                    Ok(w) => w,
                    Err(e) => {
                        let _ = reply.send(Err(e.clone()));
                        return Err(e);
                    }
                };
                seg_start = Instant::now();
                next = 0;
                tick = Duration::ZERO;
                let _ = reply.send(Ok(seg_json));
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => {
                if cancel.is_cancelled() {
                    return Err("Recording cancelled".into());
                }
                explicit_stop = true;
                break;
            }
        }
    }
    if next == 0 {
        let bgra = match frame.take() {
            Some(f) => f,
            None => pool.capture_or_refresh(&d3d)?,
        };
        writer.write(&c.pixels(bgra, w, h), 0).map_err(mf)?;
        let _ = ready.send(());
    }
    let elapsed = seg_start
        .elapsed()
        .min(deadline)
        .max(Duration::from_millis(1));
    drop(pool);
    let result = seal_segment(
        writer,
        elapsed,
        enabled,
        &mut audio,
        &c.host.directory,
        segment_index,
        true,
        !c.clip && !explicit_stop && elapsed >= deadline,
        c.hwnd,
        w,
        h,
        fps,
    );
    drop(audio);
    result
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn contract() {
        let request = |v| serde_json::from_value::<InspectVisualRequest>(v).unwrap();
        assert_eq!(
            request(json!({"snapshot_id":"s"})).action,
            InspectAction::Crop
        );
        assert_eq!(
            duration(&request(json!({"action":"record_start"}))).unwrap(),
            30000
        );
        assert_eq!(
            duration(&request(json!({"action":"record_checkpoint"}))).unwrap(),
            0
        );
        assert_eq!(
            duration(&request(
                json!({"action":"record_checkpoint","maxDurationMs":45000})
            ))
            .unwrap(),
            45000
        );
        assert_eq!(
            duration(&request(json!({"action":"record_clip"}))).unwrap(),
            5000
        );
        for v in [
            json!({"action":"record_start","maxDurationMs":120001}),
            json!({"action":"record_checkpoint","maxDurationMs":999}),
            json!({"action":"record_checkpoint","durationMs":1000}),
            json!({"action":"record_clip","durationMs":999}),
            json!({"action":"record_stop","durationMs":1000}),
        ] {
            assert!(duration(&request(v)).is_err());
        }
        assert_eq!(
            sizing(RecordingQuality::Medium, 1920, 1080),
            (1280, 720, 10)
        );
        assert_eq!(sizing(RecordingQuality::High, 640, 480), (640, 480, 20));
        assert_eq!(audio_status(true, None), "unavailable");
        assert_eq!(audio_status(true, Some(0)), "silent_stripped");
        assert_eq!(audio_status(true, Some(2048)), "captured");
    }
}
