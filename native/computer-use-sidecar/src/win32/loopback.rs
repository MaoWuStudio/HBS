// SPDX-License-Identifier: MPL-2.0
//! Process loopback only. Never open a default audio endpoint or a capture device.
use crate::protocol::{RecordingAudio, RecordingHost};
use std::{mem::ManuallyDrop, sync::mpsc, time::Duration};
use windows::{
    Win32::{
        Foundation::CloseHandle,
        Media::Audio::*,
        System::{
            Com::{BLOB, StructuredStorage::*},
            Diagnostics::ToolHelp::*,
            Variant::VT_BLOB,
        },
    },
    core::{HRESULT, Interface, Ref, Result as WinResult, implement},
};

#[implement(IActivateAudioInterfaceCompletionHandler)]
struct Activated(mpsc::Sender<()>);
impl IActivateAudioInterfaceCompletionHandler_Impl for Activated_Impl {
    fn ActivateCompleted(&self, _: Ref<IActivateAudioInterfaceAsyncOperation>) -> WinResult<()> {
        let _ = self.0.send(());
        Ok(())
    }
}

// A target ancestor could contain HBS as well. Reject both overlapping trees.
fn overlap(
    host: &RecordingHost,
    target: u32,
    parents: &std::collections::HashMap<u32, u32>,
) -> bool {
    let related = |mut child: u32, ancestor: u32| {
        for _ in 0..=parents.len() {
            if child == ancestor {
                return true;
            }
            let Some(&p) = parents.get(&child) else {
                return false;
            };
            child = p;
        }
        true
    };
    host.root_pid == 0
        || target == 0
        || host.child_pids.contains(&target)
        || related(target, host.root_pid)
        || related(host.root_pid, target)
}

pub fn allowed(host: &RecordingHost, target: u32) -> bool {
    if super::protected_host_pid() != Some(host.root_pid) {
        return false;
    }
    unsafe {
        let Ok(handle) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else {
            return false;
        };
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut parents = std::collections::HashMap::new();
        let mut ok = Process32FirstW(handle, &mut entry);
        while ok.is_ok() {
            parents.insert(entry.th32ProcessID, entry.th32ParentProcessID);
            ok = Process32NextW(handle, &mut entry);
        }
        let _ = CloseHandle(handle);
        parents.contains_key(&target)
            && parents.contains_key(&host.root_pid)
            && !overlap(host, target, &parents)
    }
}

pub struct Loopback {
    client: IAudioClient,
    reader: IAudioCaptureClient,
    pub pcm: Vec<u8>,
    pub peak: u16,
}
impl Drop for Loopback {
    fn drop(&mut self) {
        unsafe {
            let _ = self.client.Stop();
        }
    }
}
impl Loopback {
    pub fn open(
        mode: RecordingAudio,
        target: u32,
        root: u32,
        cancel: &tokio_util::sync::CancellationToken,
    ) -> WinResult<Self> {
        let (pid, scope) = match mode {
            RecordingAudio::Process => (target, PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE),
            RecordingAudio::SystemExcludeHbs => {
                (root, PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE)
            }
            RecordingAudio::None => return Err(windows::core::Error::empty()),
        };
        let mut params = AUDIOCLIENT_ACTIVATION_PARAMS {
            ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
            Anonymous: AUDIOCLIENT_ACTIVATION_PARAMS_0 {
                ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
                    TargetProcessId: pid,
                    ProcessLoopbackMode: scope,
                },
            },
        };
        // VT_BLOB borrows params. PropVariantClear would CoTaskMemFree a stack address.
        let variant = ManuallyDrop::new(PROPVARIANT {
            Anonymous: PROPVARIANT_0 {
                Anonymous: ManuallyDrop::new(PROPVARIANT_0_0 {
                    vt: VT_BLOB,
                    Anonymous: PROPVARIANT_0_0_0 {
                        blob: BLOB {
                            cbSize: std::mem::size_of_val(&params) as u32,
                            pBlobData: std::ptr::from_mut(&mut params).cast(),
                        },
                    },
                    ..Default::default()
                }),
            },
        });
        let (tx, rx) = mpsc::channel();
        let callback: IActivateAudioInterfaceCompletionHandler = Activated(tx).into();
        unsafe {
            let operation = ActivateAudioInterfaceAsync(
                VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
                &IAudioClient::IID,
                Some(&*variant),
                &callback,
            )?;
            loop {
                match rx.recv_timeout(Duration::from_millis(20)) {
                    Ok(()) => break,
                    Err(mpsc::RecvTimeoutError::Timeout) if !cancel.is_cancelled() => continue,
                    _ => return Err(windows::core::Error::empty()),
                }
            }
            let mut hr = HRESULT(0);
            let mut object = None;
            operation.GetActivateResult(&mut hr, &mut object)?;
            hr.ok()?;
            let client: IAudioClient = object.ok_or_else(windows::core::Error::empty)?.cast()?;
            let format = WAVEFORMATEX {
                wFormatTag: 1,
                nChannels: 2,
                nSamplesPerSec: 48000,
                nAvgBytesPerSec: 192000,
                nBlockAlign: 4,
                wBitsPerSample: 16,
                cbSize: 0,
            };
            client.Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM,
                0,
                0,
                &format,
                None,
            )?;
            let reader = client.GetService::<IAudioCaptureClient>()?;
            client.Start()?;
            Ok(Self {
                client,
                reader,
                pcm: Vec::new(),
                peak: 0,
            })
        }
    }
    pub fn advance(&mut self, elapsed: Duration) -> WinResult<()> {
        // Align batches to the same monotonic timeline as the video. Backfill holes on quiet endpoints.
        let mut batch = Vec::new();
        unsafe {
            while self.reader.GetNextPacketSize()? != 0 {
                let (mut data, mut frames, mut flags) = (std::ptr::null_mut(), 0, 0);
                self.reader
                    .GetBuffer(&mut data, &mut frames, &mut flags, None, None)?;
                let n = frames as usize * 4;
                if data.is_null() || flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0 {
                    batch.resize(batch.len() + n, 0)
                } else {
                    batch.extend_from_slice(std::slice::from_raw_parts(data, n))
                }
                self.reader.ReleaseBuffer(frames)?;
            }
        }
        for b in batch.chunks_exact(2) {
            self.peak = self
                .peak
                .max(i16::from_le_bytes([b[0], b[1]]).unsigned_abs());
        }
        let end = (elapsed.as_micros() * 48000 / 1_000_000) as usize * 4;
        self.pcm
            .resize(self.pcm.len().max(end.saturating_sub(batch.len())), 0);
        self.pcm.extend(batch);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn silent_process_advances_even_when_loopback_returns_no_packets() {
        crate::win32::init_worker_thread_com().unwrap();
        let cancel = tokio_util::sync::CancellationToken::new();
        let result = Loopback::open(RecordingAudio::Process, std::process::id(), 0, &cancel);
        if let Ok(mut device) = result {
            for tick in 1..=5 {
                std::thread::sleep(Duration::from_millis(20));
                device.advance(Duration::from_millis(tick * 20)).unwrap();
                assert!(device.pcm.len() >= tick as usize * 3840);
            }
            // PCM conversion can add a one-bit dither even with no render clients.
            assert!(device.peak <= 3, "idle peak {}", device.peak);
            eprintln!("WASAPI process loopback active, silent process padded");
        } else {
            eprintln!("WASAPI process loopback unavailable on test host");
        }
    }

    #[test]
    fn excludes_host_tree_and_ancestors() {
        let host = RecordingHost {
            root_pid: 7,
            child_pids: vec![10],
            directory: Default::default(),
        };
        let parents = [(7, 1), (8, 7), (9, 8), (11, 1)].into();
        for pid in [1, 7, 8, 9, 10] {
            assert!(overlap(&host, pid, &parents));
        }
        assert!(!overlap(&host, 11, &parents));
    }
}
