$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapPixelFormat, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapAlphaMode, Windows.Foundation, ContentType=WindowsRuntime]

$installed = @([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages |
    ForEach-Object { $_.LanguageTag })

function Select-Recognizer([string] $languageTag) {
    if (!$languageTag -or $languageTag -eq 'auto') {
        return [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
    }
    $normalized = [Windows.Globalization.Language]::new($languageTag).LanguageTag
    $resolved = $installed | Where-Object { $_ -eq $normalized } | Select-Object -First 1
    if (!$resolved) {
        $resolved = $installed | Where-Object {
            $_.StartsWith($normalized + '-', [StringComparison]::OrdinalIgnoreCase)
        } | Select-Object -First 1
    }
    if (!$resolved -and $normalized -notmatch '^zh-(Hans|Hant)(-|$)') {
        $prefix = $normalized.Split('-')[0]
        $resolved = $installed | Where-Object { $_.Split('-')[0] -eq $prefix } | Select-Object -First 1
    }
    if (!$resolved) { return $null }
    [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new($resolved))
}

$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq ('IAsyncOperation' + [char]96 + '1')
} | Select-Object -First 1

function Wait-Result($operation, [Type] $resultType) {
    $task = $asTask.MakeGenericMethod($resultType).Invoke($null, @($operation))
    $task.GetAwaiter().GetResult()
}

function New-Clipped-Bounds($left, $top, $right, $bottom) {
    $left = [Math]::Max(0, $left)
    $top = [Math]::Max(0, $top)
    $right = [Math]::Min($imageWidth, $right)
    $bottom = [Math]::Min($imageHeight, $bottom)
    @{
        x = $left
        y = $top
        width = [Math]::Max(0, $right - $left)
        height = [Math]::Max(0, $bottom - $top)
    }
}

function Convert-Word($word) {
    $native = $word.BoundingRect
    $nativeBox = @{ x = $native.X; y = $native.Y; width = $native.Width; height = $native.Height }
    $dxLeft = [double]$native.Left - $centerX
    $dxRight = [double]$native.Right - $centerX
    $dyTop = [double]$native.Top - $centerY
    $dyBottom = [double]$native.Bottom - $centerY
    $quad = @(
        ,@(($centerX + $cosine * $dxLeft - $sine * $dyTop), ($centerY + $sine * $dxLeft + $cosine * $dyTop))
        ,@(($centerX + $cosine * $dxRight - $sine * $dyTop), ($centerY + $sine * $dxRight + $cosine * $dyTop))
        ,@(($centerX + $cosine * $dxRight - $sine * $dyBottom), ($centerY + $sine * $dxRight + $cosine * $dyBottom))
        ,@(($centerX + $cosine * $dxLeft - $sine * $dyBottom), ($centerY + $sine * $dxLeft + $cosine * $dyBottom))
    )
    $left = [double]::PositiveInfinity
    $top = [double]::PositiveInfinity
    $right = [double]::NegativeInfinity
    $bottom = [double]::NegativeInfinity
    foreach ($point in $quad) {
        $left = [Math]::Min($left, [double]$point[0])
        $top = [Math]::Min($top, [double]$point[1])
        $right = [Math]::Max($right, [double]$point[0])
        $bottom = [Math]::Max($bottom, [double]$point[1])
    }
    $bounds = New-Clipped-Bounds $left $top $right $bottom
    $bounds.text = $word.Text
    $bounds.quad = $quad
    $bounds.nativeBox = $nativeBox
    $bounds.confidence = $null
    $bounds.confidenceStatus = 'not_provided'
    $bounds
}

function Invoke-Ocr($inputObject, [byte[]] $imageBytes) {
    $language = [string]$inputObject.language
    if (!$script:astraOcrRecognizer -or $language -ne $script:astraOcrLanguage) {
        $recognizer = Select-Recognizer $language
        if (!$recognizer) { throw 'NOVA_OCR_LANGUAGE_MISSING' }
        $script:astraOcrRecognizer = $recognizer
        $script:astraOcrLanguage = $language
    }
    $ocr = $script:astraOcrRecognizer
    if ($null -eq $imageBytes) {
        $imageBytes = [Convert]::FromBase64String([string]$inputObject.image)
    }
    $memory = [IO.MemoryStream]::new($imageBytes)
    $randomAccess = $null
    $pixels = $null
    try {
        $randomAccess = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($memory)
        $decoder = Wait-Result ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($randomAccess)) (
            [Windows.Graphics.Imaging.BitmapDecoder])
        $imageWidth = [int]$decoder.PixelWidth
        $imageHeight = [int]$decoder.PixelHeight
        $maximumEdge = [Windows.Media.Ocr.OcrEngine]::MaxImageDimension
        if ($imageWidth -gt $maximumEdge -or $imageHeight -gt $maximumEdge) { throw 'NOVA_OCR_DIMENSIONS' }
        $pixels = Wait-Result ($decoder.GetSoftwareBitmapAsync(
            [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8,
            [Windows.Graphics.Imaging.BitmapAlphaMode]::Ignore)) ([Windows.Graphics.Imaging.SoftwareBitmap])
        $result = Wait-Result ($ocr.RecognizeAsync($pixels)) ([Windows.Media.Ocr.OcrResult])
        $angle = $result.TextAngle
        $radians = [double]$angle * [Math]::PI / 180
        $cosine = [Math]::Cos($radians)
        $sine = [Math]::Sin($radians)
        $centerX = $imageWidth / 2.0
        $centerY = $imageHeight / 2.0
        $rows = @(foreach ($line in $result.Lines) {
            $words = @(foreach ($word in $line.Words) { Convert-Word $word })
            if (!$words.Count) { continue }
            $left = [double]::PositiveInfinity
            $top = [double]::PositiveInfinity
            $right = [double]::NegativeInfinity
            $bottom = [double]::NegativeInfinity
            foreach ($word in $words) {
                $x = [double]$word.x
                $y = [double]$word.y
                $endX = [double]($word.x + $word.width)
                $endY = [double]($word.y + $word.height)
                $left = [Math]::Min([Math]::Min($left, $x), $endX)
                $top = [Math]::Min([Math]::Min($top, $y), $endY)
                $right = [Math]::Max([Math]::Max($right, $x), $endX)
                $bottom = [Math]::Max([Math]::Max($bottom, $y), $endY)
            }
            $box = New-Clipped-Bounds $left $top $right $bottom
            $box.text = $line.Text
            $box.words = $words
            $box.confidence = $null
            $box.confidenceStatus = 'not_provided'
            $box
        })
        @{
            schemaVersion = 2
            engine = 'windows'
            coordinateSpace = 'image-pixels'
            language = $ocr.RecognizerLanguage.LanguageTag
            textAngle = $angle
            text = ($rows.text -join [Environment]::NewLine)
            lines = $rows
            imageWidth = $imageWidth
            imageHeight = $imageHeight
            confidence = $null
            confidenceStatus = 'not_provided'
        }
    } finally {
        if ($pixels) { $pixels.Dispose() }
        if ($randomAccess) { $randomAccess.Dispose() }
        $memory.Dispose()
    }
}

if ($astraWindowsOcrStream) {
    [Console]::Out.WriteLine((ConvertTo-Json -Compress -InputObject @{ type = 'ready'; protocol = 1; languages = $installed }))
    $source = [IO.BinaryReader]::new([Console]::OpenStandardInput())
    while (($header = $source.ReadBytes(8)).Length -eq 8) {
        $imageLength = [BitConverter]::ToUInt32($header, 0)
        $metadataLength = [BitConverter]::ToUInt32($header, 4)
        if ($imageLength -lt 24 -or $imageLength -gt 18MB -or $metadataLength -lt 2 -or $metadataLength -gt 128) { break }
        $metadata = $source.ReadBytes($metadataLength)
        $imageBytes = $source.ReadBytes($imageLength)
        if ($metadata.Length -ne $metadataLength -or $imageBytes.Length -ne $imageLength) { break }
        try {
            $inputObject = ConvertFrom-Json -InputObject ([Text.Encoding]::UTF8.GetString($metadata))
            $frame = @{ type = 'result'; result = (Invoke-Ocr $inputObject $imageBytes) }
        } catch {
            $code = $_.Exception.Message
            if ($code -notin @('NOVA_OCR_LANGUAGE_MISSING', 'NOVA_OCR_DIMENSIONS')) { $code = 'NOVA_OCR_FAILED' }
            $frame = @{ type = 'error'; code = $code }
        }
        [Console]::Out.WriteLine((ConvertTo-Json -Depth 13 -Compress -InputObject $frame))
    }
    return
}

$inputObject = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
if ($inputObject.probe) {
    ConvertTo-Json -Compress -InputObject @{ languages = $installed }
    return
}
ConvertTo-Json -Depth 12 -Compress -InputObject (Invoke-Ocr $inputObject)
