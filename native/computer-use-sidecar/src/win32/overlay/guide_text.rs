// SPDX-License-Identifier: MPL-2.0
//! DirectWrite shapes whole runs, including fallback fonts, emoji sequences
//! and explicit line breaks. The control shield keeps its own fixed GDI face.
use windows::Win32::{
    Graphics::{
        Direct2D::{Common::*, *},
        DirectWrite::*,
        Dxgi::Common::DXGI_FORMAT_B8G8R8A8_UNORM,
        Imaging::*,
    },
    System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance},
};
use windows::core::{Result, w};

pub(super) struct Label {
    pub width: i32,
    pub height: i32,
    pub pixels: Vec<u8>,
}

pub(super) fn label(
    text: &str,
    size: f32,
    ink: [f32; 3],
    background: bool,
    max: (i32, i32),
) -> Result<Label> {
    unsafe {
        let write: IDWriteFactory = DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED)?;
        let format = write.CreateTextFormat(
            w!("Segoe UI"),
            None,
            DWRITE_FONT_WEIGHT_MEDIUM,
            DWRITE_FONT_STYLE_NORMAL,
            DWRITE_FONT_STRETCH_NORMAL,
            size,
            w!("zh-CN"),
        )?;
        let pad = (size * 0.28).ceil();
        let layout = write.CreateTextLayout(
            &text.encode_utf16().collect::<Vec<_>>(),
            &format,
            max.0 as f32 - 2. * pad,
            max.1 as f32 - 2. * pad,
        )?;
        let mut metrics = DWRITE_TEXT_METRICS::default();
        layout.GetMetrics(&mut metrics)?;
        let width = (metrics.width + 2. * pad).ceil() as i32;
        let height = (metrics.height + 2. * pad).ceil() as i32;
        if width > max.0 || height > max.1 || width < 1 || height < 1 {
            return Err(windows::core::Error::from_hresult(
                windows::Win32::Foundation::E_INVALIDARG,
            ));
        }
        let factory: IWICImagingFactory =
            CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER)?;
        let bitmap = factory.CreateBitmap(
            width as u32,
            height as u32,
            &GUID_WICPixelFormat32bppPBGRA,
            WICBitmapCacheOnLoad,
        )?;
        let d2d: ID2D1Factory = D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, None)?;
        let rt = d2d.CreateWicBitmapRenderTarget(
            &bitmap,
            &D2D1_RENDER_TARGET_PROPERTIES {
                pixelFormat: D2D1_PIXEL_FORMAT {
                    format: DXGI_FORMAT_B8G8R8A8_UNORM,
                    alphaMode: D2D1_ALPHA_MODE_PREMULTIPLIED,
                },
                dpiX: 96.,
                dpiY: 96.,
                ..Default::default()
            },
        )?;
        let [r, g, b] = ink;
        let brush = rt.CreateSolidColorBrush(&D2D1_COLOR_F { r, g, b, a: 1. }, None)?;
        let linear = |c: f32| {
            if c <= 0.04045 {
                c / 12.92
            } else {
                ((c + 0.055) / 1.055).powf(2.4)
            }
        };
        let base = if linear(r) * 0.2126 + linear(g) * 0.7152 + linear(b) * 0.0722 < 0.179 {
            1.
        } else {
            0.
        };
        let bg = D2D1_COLOR_F {
            r: base,
            g: base,
            b: base,
            a: if ink == [1.; 3] { 1. } else { 0.94 },
        };
        rt.BeginDraw();
        rt.Clear(None);
        if background {
            let backdrop = rt.CreateSolidColorBrush(&bg, None)?;
            let radius = (height as f32 / 2.).min(size);
            rt.FillRoundedRectangle(
                &D2D1_ROUNDED_RECT {
                    rect: D2D_RECT_F {
                        left: 0.,
                        top: 0.,
                        right: width as f32,
                        bottom: height as f32,
                    },
                    radiusX: radius,
                    radiusY: radius,
                },
                &backdrop,
            );
        }
        rt.SetTextAntialiasMode(D2D1_TEXT_ANTIALIAS_MODE_GRAYSCALE);
        rt.DrawTextLayout(
            windows_numerics::Vector2 { X: pad, Y: pad },
            &layout,
            &brush,
            D2D1_DRAW_TEXT_OPTIONS_ENABLE_COLOR_FONT,
        );
        rt.EndDraw(None, None)?;
        let mut pixels = vec![0; width as usize * height as usize * 4];
        bitmap.CopyPixels(std::ptr::null(), width as u32 * 4, &mut pixels)?;
        Ok(Label {
            width,
            height,
            pixels,
        })
    }
}

#[test]
fn multilingual_emoji_and_multiline_text_scale_without_window() {
    use windows::Win32::System::Com::{COINIT_MULTITHREADED, CoInitializeEx, CoUninitialize};
    let initialized = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok();
    let render = |s, size| label(s, size, [1.; 3], false, (1920, 1080)).unwrap();
    let bubble = label("Hi", 24., [1.; 3], true, (1920, 1080)).unwrap();
    let contains = |pixel: [u8; 4]| bubble.pixels.chunks_exact(4).any(|p| p == pixel);
    assert!(contains([0, 0, 0, 255]) && contains([255; 4]) && contains([0; 4]));
    let small = render("开始 Go", 22.);
    let large = render("开始 Go\n🎉😊👍", 44.);
    assert!(large.height > 2 * small.height && large.width > small.width);
    assert!(
        large
            .pixels
            .chunks_exact(4)
            .any(|p| p[3] > 0 && p[0] != p[2])
    );
    if initialized {
        unsafe { CoUninitialize() }
    }
}
