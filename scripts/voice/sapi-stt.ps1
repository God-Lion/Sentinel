# Speech recognition with the recognizer that comes with Windows (System.Speech), kept running between requests because loading
# the dictation grammar takes seconds. Entirely offline: the audio never leaves the machine.
#
# One JSON object per line on stdin:   { "id": 1, "path": "C:\\...\\utterance.wav" }       (16-bit mono PCM WAV)
# One JSON object per line on stdout:  { "ready": true, "recognizer": "..." }  once, then
#                                      { "id": 1, "text": "what is running", "confidence": 0.83 }  or  { "id": 1, "error": "..." }
param([string]$Culture = 'en-US')

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Speech

function Out-Json($value) { [Console]::Out.WriteLine(($value | ConvertTo-Json -Compress)) }

try {
  $engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine([Globalization.CultureInfo]::GetCultureInfo($Culture))
  $engine.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))

  $script:currentId = 0
  $script:currentParts = @()

  # Continuous streaming: attach SpeechHypothesized to emit partial results before full utterance pause
  $engine.add_SpeechHypothesized({
    param($sender, $e)
    try {
      if ($script:currentId -gt 0 -and $e.Result -and $e.Result.Text) {
        $hypText = $e.Result.Text.Trim()
        if ($hypText) {
          $allText = if ($script:currentParts.Count -gt 0) { ($script:currentParts -join ' ') + ' ' + $hypText } else { $hypText }
          Out-Json @{ id = $script:currentId; partial = $true; text = $allText; confidence = [math]::Round($e.Result.Confidence, 3) }
        }
      }
    } catch { }
  })

  Out-Json @{ ready = $true; recognizer = $engine.RecognizerInfo.Name }
} catch {
  Out-Json @{ ready = $false; error = $_.Exception.Message }
  exit 1
}

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if (-not $line.Trim()) { continue }
  $request = $line | ConvertFrom-Json
  if ($request.action -eq 'interrupt' -or $request.action -eq 'reset') {
    $script:currentId = 0
    $script:currentParts = @()
    try { $engine.RecognizeAsyncCancel() } catch { }
    try { $engine.SetInputToNull() } catch { }
    if ($request.id) { Out-Json @{ id = $request.id; interrupted = $true; text = "" } }
    continue
  }
  try {
    $script:currentId = $request.id
    $script:currentParts = @()
    $engine.SetInputToWaveFile($request.path)
    $parts = @()
    $confidences = @()
    # One call returns one phrase (a pause ends it); an utterance can hold several, so go on until the audio is used up. When it is,
    # the recognizer either returns nothing or complains that it has no input: both mean "that was all of it"
    while ($true) {
      try { $result = $engine.Recognize([TimeSpan]::FromSeconds(30)) } catch { if ($parts.Count -gt 0) { break } else { throw } }
      if ($null -eq $result) { break }
      $parts += $result.Text
      $script:currentParts = $parts
      $confidences += $result.Confidence
      # Emit intermediate segment recognition immediately without waiting for entire file to drain
      Out-Json @{ id = $request.id; partial = $true; text = ($parts -join ' '); confidence = [math]::Round($result.Confidence, 3) }
    }
    $average = 0
    if ($confidences.Count -gt 0) { $average = ($confidences | Measure-Object -Average).Average }
    Out-Json @{ id = $request.id; partial = $false; text = ($parts -join ' '); confidence = [math]::Round($average, 3) }
  } catch {
    Out-Json @{ id = $request.id; error = $_.Exception.Message }
  } finally {
    $script:currentId = 0
    $script:currentParts = @()
    # Lets go of the file, so it can be deleted
    try { $engine.SetInputToNull() } catch { }
  }
}
