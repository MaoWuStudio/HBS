# SPDX-License-Identifier: MPL-2.0
param(
    [ValidateSet('doctor', 'recognize')][string]$Operation = 'doctor',
    [string]$RequestFile
)
$ErrorActionPreference = 'Stop'
$pdfUtf8 = New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding = $pdfUtf8
$OutputEncoding = $pdfUtf8
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime]
$languages = @([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | ForEach-Object { $_.LanguageTag })
$defaultEngine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if ($Operation -eq 'doctor') {
    @{ available = ($languages.Count -gt 0); engine = 'Windows.Media.Ocr'; version = [Environment]::OSVersion.Version.ToString(); languages = $languages;
       defaultLanguage = $(if ($defaultEngine) { $defaultEngine.RecognizerLanguage.LanguageTag } else { $null });
       maxImageDimension = [Windows.Media.Ocr.OcrEngine]::MaxImageDimension } | ConvertTo-Json -Depth 8 -Compress
    exit 0
}
$request = Get-Content -LiteralPath $RequestFile -Raw -Encoding UTF8 | ConvertFrom-Json
$engine = if ($request.language) {
    [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new([string]$request.language))
} else { $defaultEngine }
if ($null -eq $engine) { throw "Windows OCR language is unavailable. Installed languages: $($languages -join ', '). No language pack was installed or substituted." }
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
$null = [Windows.Storage.FileAccessMode, Windows.Storage, ContentType = WindowsRuntime]
$null = [Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapPixelFormat, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapAlphaMode, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
$null = [Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType = WindowsRuntime]
$asyncMethod = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
} | Select-Object -First 1
function Wait-PdfOperation($Action, [Type]$ResultType) {
    $task = $asyncMethod.MakeGenericMethod($ResultType).Invoke($null, @($Action))
    return $task.GetAwaiter().GetResult()
}
$pages = @()
foreach ($page in $request.pages) {
    $file = Wait-PdfOperation ([Windows.Storage.StorageFile]::GetFileFromPathAsync([IO.Path]::GetFullPath($page.image))) ([Windows.Storage.StorageFile])
    $stream = Wait-PdfOperation ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
    $bitmap = $null
    try {
        $decoder = Wait-PdfOperation ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
        $bitmap = Wait-PdfOperation ($decoder.GetSoftwareBitmapAsync([Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8, [Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied)) ([Windows.Graphics.Imaging.SoftwareBitmap])
        $result = Wait-PdfOperation ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
        $lines = @($result.Lines | ForEach-Object {
            @{ text = $_.Text; words = @($_.Words | ForEach-Object {
                @{ text = $_.Text; x = $_.BoundingRect.X; y = $_.BoundingRect.Y; width = $_.BoundingRect.Width; height = $_.BoundingRect.Height }
            }) }
        })
        $pages += @{ number = $page.number; text = $result.Text; textAngle = $result.TextAngle; lines = $lines }
    } finally {
        if ($bitmap) { $bitmap.Dispose() }
        $stream.Dispose()
    }
}
@{ engine = 'Windows.Media.Ocr'; version = [Environment]::OSVersion.Version.ToString(); language = $engine.RecognizerLanguage.LanguageTag;
   coordinateSpace = 'pixels in the corresponding rendered page image, origin top-left'; pages = $pages } | ConvertTo-Json -Depth 12 -Compress
