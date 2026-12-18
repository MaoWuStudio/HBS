# SPDX-License-Identifier: MPL-2.0
param([ValidateSet('word', 'excel', 'powerpoint')][string]$Kind, [string]$StateDirectory, [switch]$Empty)
$ErrorActionPreference = 'Stop'
$application = $null
$document = $null
$owned = $false
$utf8 = New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding = $utf8
$OutputEncoding = $utf8
function Document-Count {
    if ($Kind -eq 'word') { return $application.Documents.Count }
    if ($Kind -eq 'excel') { return $application.Workbooks.Count }
    return $application.Presentations.Count
}
function Snapshot {
    $saved = @()
    for ($index = 1; $index -le (Document-Count); $index++) {
        $item = if ($Kind -eq 'word') { $application.Documents.Item($index) } elseif ($Kind -eq 'excel') { $application.Workbooks.Item($index) } else { $application.Presentations.Item($index) }
        $saved += [int]$item.Saved
    }
    return @{ owned = $owned; count = (Document-Count); saved = $saved }
}
function Record-State($Name) { [IO.File]::WriteAllText((Join-Path $StateDirectory $Name), ((Snapshot) | ConvertTo-Json -Compress), $utf8) }
try {
    $progid = @{ word = 'Word.Application'; excel = 'Excel.Application'; powerpoint = 'PowerPoint.Application' }[$Kind]
    $preexistingPowerPoint = if ($Kind -eq 'powerpoint') { @(Get-Process -Name POWERPNT -ErrorAction SilentlyContinue) } else { @() }
    $application = New-Object -ComObject $progid
    $owned = (Document-Count) -eq 0 -and ($Kind -ne 'powerpoint' -or $preexistingPowerPoint.Count -eq 0)
    # An already occupied application is observed only. Never alter the user's documents.
    if ($owned -and -not $Empty) {
        if ($Kind -eq 'word') {
            $document = $application.Documents.Add()
            $document.Content.Text = 'HBS unsaved Office preview regression'
        } elseif ($Kind -eq 'excel') {
            $document = $application.Workbooks.Add()
            $document.Worksheets.Item(1).Cells.Item(1, 1) = 'HBS unsaved Office preview regression'
        } else {
            $document = $application.Presentations.Add(0)
            $slide = $document.Slides.Add(1, 12)
            $shape = $slide.Shapes.AddTextbox(1, 20, 20, 300, 80)
            $shape.TextFrame.TextRange.Text = 'HBS unsaved Office preview regression'
        }
    }
    Record-State 'ready.json'
    while (-not (Test-Path -LiteralPath (Join-Path $StateDirectory 'release'))) {
        if (Test-Path -LiteralPath (Join-Path $StateDirectory 'inspect')) { Record-State 'after.json' }
        Start-Sleep -Milliseconds 50
    }
} catch {
    [IO.File]::WriteAllText((Join-Path $StateDirectory 'error.txt'), $_.Exception.Message, $utf8)
    throw
} finally {
    if ($document) {
        if ($Kind -eq 'word') { $document.Close(0) }
        elseif ($Kind -eq 'excel') { $document.Close($false) }
        else { $document.Saved = -1; $document.Close() }
        [Runtime.InteropServices.Marshal]::FinalReleaseComObject($document) | Out-Null
    }
    if ($application) {
        if ($owned -and (Document-Count) -eq 0) { $application.Quit() }
        [Runtime.InteropServices.Marshal]::FinalReleaseComObject($application) | Out-Null
    }
}
