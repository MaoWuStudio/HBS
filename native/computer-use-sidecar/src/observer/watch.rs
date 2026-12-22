// SPDX-License-Identifier: MPL-2.0
use super::*;
use crate::protocol::{RecordingAudio, RecordingHost, WatchSample};
use crate::win32::{loopback, monitor, protected_host_pid};
use base64::Engine;
use std::time::Instant;

#[derive(Default)]
pub struct WatchSource {
    audio: Option<(loopback::Loopback, Instant)>,
    target: Option<(RecordingAudio, isize, u32)>,
}

fn capture_if_needed<T>(audio_only: bool, capture: impl FnOnce() -> T) -> Option<T> {
    (!audio_only).then(capture)
}
impl WatchSource {
    fn switch(&mut self, mode: RecordingAudio, hwnd: isize, pid: u32) {
        let key = (mode != RecordingAudio::None).then_some((mode, hwnd, pid));
        if self.target != key || key.is_none() {
            self.audio = None;
            self.target = key;
        }
    }
    pub fn sample(
        &mut self,
        req: WatchSample,
        d3d: &mut Option<SharedD3dDevice>,
        pool: &mut Option<PersistentWgcCapture>,
        ct: &CancellationToken,
    ) -> CallToolResult {
        if is_secure_desktop_active() {
            return error_tool_result(SidecarErrorCode::ErrSecureDesktopBlocked, "Desktop locked");
        }
        let mut pid = 0;
        let mut window = 0;
        let frame = if let Some(id) = req.window_id {
            let Some(hwnd) = parse_hwnd_id(&id) else {
                return error_tool_result(SidecarErrorCode::ErrInvalidArgs, "Invalid window");
            };
            if !window_exists(hwnd) {
                return error_tool_result(SidecarErrorCode::ErrWindowNotFound, "Window closed");
            }
            if is_protected_host_window(hwnd) {
                return error_tool_result(SidecarErrorCode::ErrHostWindowProtected, "Host window");
            }
            pid = resolve_window_pids(hwnd).1;
            window = hwnd;
            capture_if_needed(req.audio_only, || {
                capture::capture_single_window_bgra_with_pool(d3d, pool, hwnd, true).map_err(|_| ())
            })
        } else if let Some(id) = req.monitor_id {
            let Some(display) = monitor::active(&id) else {
                return monitor::expired();
            };
            if !req.audio_only && d3d.is_none() {
                *d3d = SharedD3dDevice::create().ok();
            }
            capture_if_needed(req.audio_only, || {
                d3d.as_ref().ok_or(()).and_then(|device| {
                    capture::capture_monitor(device, pool, display.handle).map_err(|_| ())
                })
            })
        } else {
            None
        };
        self.switch(req.audio, window, pid);
        let mut data = json!({"status":"ok"});
        let mut blocks = vec![];
        if let Some(frame) = frame {
            let Ok(mut image) = frame else {
                return error_tool_result(SidecarErrorCode::ErrInternal, "Capture failed");
            };
            data["width"] = json!(image.width);
            data["height"] = json!(image.height);
            for px in image.pixels.chunks_exact_mut(4) {
                px.swap(0, 2);
                px[3] = 255;
            }
            use image::ImageEncoder;
            let mut png = vec![];
            if image::codecs::png::PngEncoder::new(&mut png)
                .write_image(
                    &image.pixels,
                    image.width,
                    image.height,
                    image::ExtendedColorType::Rgba8,
                )
                .is_err()
            {
                return error_tool_result(SidecarErrorCode::ErrInternal, "PNG failed");
            }
            blocks.push(ContentBlock::Image(ImageContent::new(
                base64::engine::general_purpose::STANDARD.encode(png),
                "image/png",
            )));
        }
        if req.audio != RecordingAudio::None {
            if self.audio.is_none() {
                let Some(root) = protected_host_pid() else {
                    return error_tool_result(
                        SidecarErrorCode::ErrHostWindowProtected,
                        "Missing host",
                    );
                };
                let host = RecordingHost {
                    directory: Default::default(),
                    root_pid: root,
                    child_pids: vec![],
                };
                if req.audio == RecordingAudio::Process && !loopback::allowed(&host, pid) {
                    return error_tool_result(
                        SidecarErrorCode::ErrHostWindowProtected,
                        "Process audio unavailable",
                    );
                }
                let Ok(device) = loopback::Loopback::open(req.audio, pid, root, ct) else {
                    return error_tool_result(
                        SidecarErrorCode::ErrInternal,
                        "Loopback unavailable",
                    );
                };
                self.audio = Some((device, Instant::now()));
            }
            if let Some((device, last)) = &mut self.audio {
                if device.advance(last.elapsed()).is_err() {
                    return error_tool_result(
                        SidecarErrorCode::ErrInternal,
                        "Loopback interrupted",
                    );
                }
                *last = Instant::now();
                append_audio(&mut data, &mut device.pcm);
            }
        }
        blocks.insert(0, ContentBlock::text(data.to_string()));
        CallToolResult::success(blocks)
    }
}

#[test]
fn audio_only_skips_capture_and_rebinds_loopback() {
    assert_eq!(capture_if_needed(true, || panic!("capture")), None::<()>);
    let mut source = WatchSource::default();
    for (mode, hwnd, pid) in [
        (RecordingAudio::Process, 1, 2),
        (RecordingAudio::Process, 2, 3),
        (RecordingAudio::SystemExcludeHbs, 0, 0),
    ] {
        source.switch(mode, hwnd, pid);
        assert_eq!(source.target, Some((mode, hwnd, pid)));
    }
    source.switch(RecordingAudio::None, 0, 0);
    assert!(source.target.is_none() && source.audio.is_none());
}

fn append_audio(data: &mut serde_json::Value, pcm: &mut Vec<u8>) {
    let mut mono = Vec::with_capacity(pcm.len() / 4);
    for chunk in pcm.chunks_exact(8) {
        let sum: i32 = chunk
            .chunks_exact(2)
            .map(|s| i16::from_le_bytes([s[0], s[1]]) as i32)
            .sum();
        mono.extend_from_slice(&((sum / 4) as i16).to_le_bytes());
    }
    pcm.drain(..mono.len() * 4);
    data["sample_rate"] = json!(24000);
    data["audio"] = json!(base64::engine::general_purpose::STANDARD.encode(mono));
}

#[test]
fn stereo_pairs_produce_24khz_mono_and_keep_partial_frame() {
    let mut bytes = [12i16, 4, 16, 8, -8, -4, -8, -4, 22, 24]
        .into_iter()
        .flat_map(i16::to_le_bytes)
        .collect();
    let mut data = json!({});
    append_audio(&mut data, &mut bytes);
    assert_eq!(data["sample_rate"], 24000);
    assert_eq!(
        data["audio"],
        base64::engine::general_purpose::STANDARD.encode([10, 0, 250, 255])
    );
    assert_eq!(bytes, vec![22, 0, 24, 0]);
}
