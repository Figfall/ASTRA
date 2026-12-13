$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

# Microsoft SAPI Automation enums: Async, PurgeBeforeSpeak, IsNotXML and SRSEDone.
$literalAsync = 1 -bor 16
$literalPurge = $literalAsync -bor 2
$speechDone = 1
$speechActive = 2
$script:speaker = $null
$script:tokens = [Collections.Generic.Dictionary[string,object]]::new([StringComparer]::Ordinal)
$script:defaultVoice = $null
$script:playback = @{ state = 'idle' }
$script:stream = 0
$script:inputLength = 0
$script:paused = $false

function Get-HResult($exception) {
    while ($null -ne $exception.InnerException) { $exception = $exception.InnerException }
    return [long]$exception.HResult
}

function Get-AudioOutputCount($speaker) {
    try {
        return [int]$speaker.GetAudioOutputs('', '').Count
    } catch {
        # SAPI reports SPERR_NO_MORE_ITEMS when this session has no output tokens.
        if ((Get-HResult $_.Exception) -eq -2147200967) { return 0 }
        throw
    }
}

function Get-Speaker {
    if ($null -eq $script:speaker) {
        $script:speaker = New-Object -ComObject SAPI.SpVoice
        try { $script:defaultVoice = $script:speaker.Voice } catch { $script:defaultVoice = $null }
    }
    return $script:speaker
}

function Get-VoiceLocale($token) {
    $language = ($token.GetAttribute('Language') -split ';')[0]
    if (-not $language) { return '' }
    try {
        $lcid = [Convert]::ToInt32($language, 16)
        return [Globalization.CultureInfo]::GetCultureInfo($lcid).Name
    } catch {
        return ''
    }
}

function Test-RetiredVoice($token) {
    return ($token.Id -like '*\TTS_MS_ZH-CN_HUIHUI_11.0') -or
        ([string]$token.GetDescription(0) -eq 'Microsoft Huihui Desktop - Chinese (Simplified)')
}

function Get-VoiceCatalogue($speaker) {
    $voiceTokens = $speaker.GetVoices('', '')
    $entries = [Collections.Generic.List[object]]::new()
    $script:tokens.Clear()
    $hasher = [Security.Cryptography.SHA256]::Create()
    try {
        for ($index = 0; $index -lt [Math]::Min($voiceTokens.Count, 128); $index++) {
            $token = $voiceTokens.Item($index)
            if (Test-RetiredVoice $token) { continue }
            $hash = $hasher.ComputeHash([Text.Encoding]::UTF8.GetBytes([string]$token.Id))
            $id = 'sapi:' + [BitConverter]::ToString($hash).Replace('-', '').ToLowerInvariant()
            if ($script:tokens.ContainsKey($id)) { continue }
            $script:tokens.Add($id, $token)
            try { $locale = Get-VoiceLocale $token } catch { $locale = '' }
            try { $gender = ([string]$token.GetAttribute('Gender')).ToLowerInvariant() } catch { $gender = '' }
            $entries.Add(@{
                id = $id
                name = [string]$token.GetDescription(0)
                locale = $locale
                gender = $gender
            })
        }
    } finally {
        $hasher.Dispose()
    }
    return @{ ok = $true; voices = $entries.ToArray(); audioOutputs = (Get-AudioOutputCount $speaker) }
}

function Get-Failure([string]$code, [long]$nativeCode = 0, $utteranceId = $null) {
    $reply = @{ ok = $false; state = 'error'; code = $code }
    if ($nativeCode -lt 0) { $reply.hresult = $nativeCode }
    if ($null -ne $utteranceId) { $reply.utteranceId = $utteranceId }
    return $reply
}

function Get-PlaybackStatus($speaker) {
    if ($script:playback.state -in 'playing', 'paused') {
        $status = $speaker.Status
        $streamIsQueued = $status.LastStreamNumberQueued -eq $script:stream
        $streamIsActive = $status.RunningState -eq $speechActive -and $status.CurrentStreamNumber -eq $script:stream
        $streamIsDone = ($streamIsQueued -and -not $script:paused -and
            $status.RunningState -eq $speechDone -and $speaker.WaitUntilDone(0))
        $nativeCode = [long]$status.LastHResult
        if ($nativeCode -gt [int]::MaxValue) { $nativeCode -= 4294967296 }
        if ($nativeCode -lt 0 -and $streamIsQueued -and ($streamIsActive -or $streamIsDone)) {
            $script:playback = Get-Failure 'native-speech-error' $nativeCode $script:playback.utteranceId
        } elseif ($script:playback.state -eq 'playing') {
            if ($streamIsDone) {
                $script:playback.state = 'completed'
                $script:playback.offset = $script:inputLength
                $script:playback.length = 0
            } elseif ($streamIsActive) {
                $offset = [Math]::Max(0, [Math]::Min($script:inputLength, [int]$status.InputWordPosition))
                $script:playback.offset = [Math]::Max($script:playback.offset, $offset)
                $script:playback.length = [Math]::Max(0,
                    [Math]::Min($script:inputLength - $script:playback.offset, [int]$status.InputWordLength))
            }
        }
    }
    if ($script:playback.state -eq 'error') { return $script:playback.Clone() }
    $reply = $script:playback.Clone()
    $reply.ok = $true
    return $reply
}

function Clear-Speech($speaker) {
    if ($script:playback.state -eq 'playing' -or $script:paused) {
        $null = $speaker.Speak('', $literalPurge)
        if ($script:paused) {
            $speaker.Resume()
            $script:paused = $false
        }
    }
    $script:playback.state = 'stopped'
}

function Start-Speech($speaker, $command) {
    $submission = $command.input
    if ($submission.voiceId) {
        if (-not $script:tokens.ContainsKey($submission.voiceId)) { $null = Get-VoiceCatalogue $speaker }
        if (-not $script:tokens.ContainsKey($submission.voiceId)) { return Get-Failure 'voice-not-found' }
        $selectedVoice = $script:tokens[$submission.voiceId]
    } else {
        $selectedVoice = $script:defaultVoice
        if ($null -eq $selectedVoice -or (Test-RetiredVoice $selectedVoice)) {
            $available = Get-VoiceCatalogue $speaker
            if ($available.voices.Count -eq 0) { return Get-Failure 'voice-not-found' }
            $selectedVoice = $script:tokens[$available.voices[0].id]
        }
    }
    if ((Get-AudioOutputCount $speaker) -eq 0) {
        return Get-Failure 'no-audio-output' 0 $command.requestId
    }
    Clear-Speech $speaker
    $speaker.Voice = $selectedVoice
    $speaker.Rate = [int][Math]::Max(-10, [Math]::Min(10, [Math]::Round(10 * [Math]::Log([double]$submission.rate, 2))))
    $speaker.Volume = [int][Math]::Round(100 * [double]$submission.volume)
    $script:stream = $speaker.Speak([string]$submission.text, $literalAsync)
    $script:inputLength = $submission.text.Length
    $script:playback = @{ state = 'playing'; utteranceId = $command.requestId; offset = 0; length = 0 }
    return Get-PlaybackStatus $speaker
}

function Invoke-VoiceCommand($command) {
    try { $speaker = Get-Speaker } catch { return Get-Failure 'sapi-unavailable' (Get-HResult $_.Exception) }
    switch ($command.action) {
        'list' { return Get-VoiceCatalogue $speaker }
        'speak' { return Start-Speech $speaker $command }
    }

    if ($command.action -in 'pause', 'resume', 'stop' -and
        ($null -eq $command.input.utteranceId -or $command.input.utteranceId -ne $script:playback.utteranceId)) {
        return Get-Failure 'stale-utterance' 0 $command.input.utteranceId
    }
    if ($command.action -eq 'stop') {
        Clear-Speech $speaker
        return Get-PlaybackStatus $speaker
    }
    $current = Get-PlaybackStatus $speaker
    switch ($command.action) {
        'pause' {
            if ($current.state -eq 'playing') {
                $speaker.Pause()
                $script:paused = $true
                $script:playback.state = 'paused'
            }
        }
        'resume' {
            if ($current.state -eq 'paused') {
                $speaker.Resume()
                $script:paused = $false
                $script:playback.state = 'playing'
            }
        }
    }
    return Get-PlaybackStatus $speaker
}

while ($null -ne ($line = [Console]::ReadLine())) {
    $command = $null
    try {
        $command = ConvertFrom-Json -InputObject $line
        $reply = Invoke-VoiceCommand $command
    } catch {
        $identity = $script:playback.utteranceId
        if ($command.action -eq 'speak') { $identity = $command.requestId }
        $reply = Get-Failure 'native-speech-error' (Get-HResult $_.Exception) $identity
        if ($command.action -eq 'speak') { $script:playback = $reply.Clone() }
    }
    $reply.requestId = $command.requestId
    [Console]::WriteLine((ConvertTo-Json -InputObject $reply -Compress -Depth 4))
    [Console]::Out.Flush()
}
