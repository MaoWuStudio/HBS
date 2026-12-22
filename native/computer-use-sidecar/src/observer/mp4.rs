// SPDX-License-Identifier: MPL-2.0
//! Media Foundation owns both encoders. Encode H.264 once, then only when
//! audible, copy the compressed samples unchanged into an MP4 with AAC.
use std::path::Path;
use windows::{
    Win32::Media::MediaFoundation::*,
    core::{GUID, HSTRING, Result},
};

pub struct Foundation;
impl Foundation {
    pub fn start() -> Result<Self> {
        unsafe {
            MFStartup(MF_VERSION, MFSTARTUP_FULL)?;
        }
        Ok(Self)
    }
}
impl Drop for Foundation {
    fn drop(&mut self) {
        unsafe {
            let _ = MFShutdown();
        }
    }
}
fn writer(path: &Path) -> Result<IMFSinkWriter> {
    unsafe {
        let mut attrs = None;
        MFCreateAttributes(&mut attrs, 2)?;
        let attrs = attrs.unwrap();
        attrs.SetUINT32(&MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, 1)?;
        attrs.SetUINT32(&MF_SINK_WRITER_DISABLE_THROTTLING, 1)?;
        MFCreateSinkWriterFromURL(&HSTRING::from(path.as_os_str()), None, &attrs)
    }
}
fn sample(bytes: &[u8], time: i64, duration: i64) -> Result<IMFSample> {
    unsafe {
        let buffer = MFCreateMemoryBuffer(bytes.len() as u32)?;
        let mut ptr = std::ptr::null_mut();
        buffer.Lock(&mut ptr, None, None)?;
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len());
        buffer.Unlock()?;
        buffer.SetCurrentLength(bytes.len() as u32)?;
        let sample = MFCreateSample()?;
        sample.AddBuffer(&buffer)?;
        sample.SetSampleTime(time)?;
        sample.SetSampleDuration(duration)?;
        Ok(sample)
    }
}
fn video_type(codec: GUID, width: u32, height: u32, fps: u32) -> Result<IMFMediaType> {
    unsafe {
        let mt = MFCreateMediaType()?;
        mt.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
        mt.SetGUID(&MF_MT_SUBTYPE, &codec)?;
        mt.SetUINT64(&MF_MT_FRAME_SIZE, ((width as u64) << 32) | height as u64)?;
        mt.SetUINT64(&MF_MT_FRAME_RATE, ((fps as u64) << 32) | 1)?;
        mt.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, (1 << 32) | 1)?;
        mt.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
        if codec == MFVideoFormat_H264 {
            mt.SetUINT32(&MF_MT_AVG_BITRATE, (width * height * fps / 4).max(256000))?;
        } else {
            mt.SetUINT32(&MF_MT_DEFAULT_STRIDE, width * 4)?;
        }
        Ok(mt)
    }
}
pub struct Video(IMFSinkWriter, u32, i64);
impl Video {
    pub fn create(path: &Path, w: u32, h: u32, fps: u32) -> Result<Self> {
        unsafe {
            let sink = writer(path)?;
            let stream = sink.AddStream(&video_type(MFVideoFormat_H264, w, h, fps)?)?;
            sink.SetInputMediaType(stream, &video_type(MFVideoFormat_RGB32, w, h, fps)?, None)?;
            sink.BeginWriting()?;
            Ok(Self(sink, stream, 10_000_000 / fps as i64))
        }
    }
    pub fn write(&self, frame: &[u8], index: u64) -> Result<()> {
        unsafe {
            self.0
                .WriteSample(self.1, &sample(frame, index as i64 * self.2, self.2)?)
        }
    }
    pub fn finish(self) -> Result<()> {
        unsafe { self.0.Finalize() }
    }
}
fn audio_type(codec: GUID) -> Result<IMFMediaType> {
    unsafe {
        let mt = MFCreateMediaType()?;
        mt.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio)?;
        mt.SetGUID(&MF_MT_SUBTYPE, &codec)?;
        mt.SetUINT32(&MF_MT_AUDIO_NUM_CHANNELS, 2)?;
        mt.SetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND, 48000)?;
        mt.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 16)?;
        mt.SetUINT32(
            &MF_MT_AUDIO_AVG_BYTES_PER_SECOND,
            if codec == MFAudioFormat_PCM {
                192000
            } else {
                16000
            },
        )?;
        if codec == MFAudioFormat_PCM {
            mt.SetUINT32(&MF_MT_AUDIO_BLOCK_ALIGNMENT, 4)?;
        }
        Ok(mt)
    }
}
pub fn add_audio(src: &Path, dst: &Path, pcm: &[u8]) -> Result<()> {
    unsafe {
        let reader = MFCreateSourceReaderFromURL(&HSTRING::from(src.as_os_str()), None)?;
        let stream = MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32;
        let h264 = reader.GetNativeMediaType(stream, 0)?;
        let sink = writer(dst)?;
        let video = sink.AddStream(&h264)?;
        sink.SetInputMediaType(video, &h264, None)?;
        let audio = sink.AddStream(&audio_type(MFAudioFormat_AAC)?)?;
        sink.SetInputMediaType(audio, &audio_type(MFAudioFormat_PCM)?, None)?;
        sink.BeginWriting()?;
        let mut chunks = pcm.chunks(3840).enumerate().peekable();
        loop {
            let (mut frame, mut flags, mut ts) = (None, 0, 0);
            reader.ReadSample(
                stream,
                0,
                None,
                Some(&mut flags),
                Some(&mut ts),
                Some(&mut frame),
            )?;
            let end = flags & MF_SOURCE_READERF_ENDOFSTREAM.0 as u32 != 0;
            while chunks
                .peek()
                .is_some_and(|(i, _)| end || *i as i64 * 200000 <= ts)
            {
                let (i, bytes) = chunks.next().unwrap();
                sink.WriteSample(
                    audio,
                    &sample(
                        bytes,
                        i as i64 * 200000,
                        bytes.len() as i64 * 10_000_000 / 192000,
                    )?,
                )?;
            }
            if let Some(frame) = frame {
                sink.WriteSample(video, &frame)?;
            }
            if end {
                break;
            }
        }
        sink.Finalize()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn system_h264_and_aac_round_trip() {
        crate::win32::init_worker_thread_com().unwrap();
        let _mf = Foundation::start().unwrap();
        let dir = std::env::temp_dir().join(format!(
            "hbs-mf-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        std::fs::create_dir(&dir).unwrap();
        let silent = dir.join("silent.mp4");
        let voiced = dir.join("voiced.mp4");
        let result = (|| -> Result<()> {
            let video = Video::create(&silent, 320, 180, 10)?;
            for i in 0..10 {
                video.write(&vec![i as u8 * 10; 320 * 180 * 4], i)?;
            }
            video.finish()?;
            let pcm: Vec<_> = (0..96000)
                .flat_map(|i| (((i as f32 * 0.03).sin() * 16000.) as i16).to_le_bytes())
                .collect();
            add_audio(&silent, &voiced, &pcm[..192000])?;
            unsafe {
                let reader = MFCreateSourceReaderFromURL(&HSTRING::from(voiced.as_os_str()), None)?;
                assert_eq!(
                    reader
                        .GetNativeMediaType(MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32, 0)?
                        .GetGUID(&MF_MT_SUBTYPE)?,
                    MFVideoFormat_H264
                );
                assert_eq!(
                    reader
                        .GetNativeMediaType(MF_SOURCE_READER_FIRST_AUDIO_STREAM.0 as u32, 0)?
                        .GetGUID(&MF_MT_SUBTYPE)?,
                    MFAudioFormat_AAC
                );
            }
            Ok(())
        })();
        let _ = std::fs::remove_file(&voiced);
        let _ = std::fs::remove_file(&silent);
        let _ = std::fs::remove_dir(dir);
        result.unwrap();
    }
}
