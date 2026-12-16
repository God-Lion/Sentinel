# Speech synthesis with the voices that come with Windows (System.Speech), kept running between requests. Entirely offline.
#
# One JSON object per line on stdin:   { "id": 1, "text": "Hello.", "voice": "Microsoft Zira Desktop", "speed": 0 }   (speed -10..10)
# One JSON object per line on stdout:  { "ready": true, "voices": ["..."], "rate": 22050 }  once, then
#                                      { "id": 1, "rate": 22050, "pcm": "<base64 of 16-bit mono PCM>" }  or  { "id": 1, "error": "..." }
param([string]$Voice = '', [int]$Rate = 22050)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Speech

function Out-Json($value) { [Console]::Out.WriteLine(($value | ConvertTo-Json -Compress -Depth 4)) }

try {
  $synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
  $format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo($Rate, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
  $voices = @($synth.GetInstalledVoices() | Where-Object { $_.Enabled } | ForEach-Object { $_.VoiceInfo.Name })
  if ($Voice) { try { $synth.SelectVoice($Voice) } catch { } }
  Out-Json @{ ready = $true; voices = $voices; voice = $synth.Voice.Name; rate = $Rate }
} catch {
  Out-Json @{ ready = $false; error = $_.Exception.Message }
  exit 1
}

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if (-not $line.Trim()) { continue }
  $request = $line | ConvertFrom-Json
  if ($request.action -eq 'interrupt' -or $request.action -eq 'stop' -or [string]::IsNullOrWhiteSpace($request.text)) {
    try { $synth.SpeakAsyncCancelAll() } catch { }
    if ($request.id) { Out-Json @{ id = $request.id; interrupted = $true; pcm = "" } }
    continue
  }
  try {
    if ($request.voice) { try { $synth.SelectVoice([string]$request.voice) } catch { } }
    $synth.Rate = [int]($request.speed)
    $stream = New-Object System.IO.MemoryStream
    $synth.SetOutputToAudioStream($stream, $format)
    $synth.Speak([string]$request.text)
    $synth.SetOutputToNull()
    Out-Json @{ id = $request.id; rate = $Rate; pcm = [Convert]::ToBase64String($stream.ToArray()) }
    $stream.Dispose()
  } catch {
    Out-Json @{ id = $request.id; error = $_.Exception.Message }
  }
}
