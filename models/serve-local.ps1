param(
 [int]$Port = 8000,
 [switch]$NoLaunch
)

$ErrorActionPreference = "Stop"
$root = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($PSScriptRoot, ".."))
$rootPrefix = $root.TrimEnd('\') + '\'
$listener = $null
$activePort = 0
$lastListenError = ""

for ($candidatePort = $Port; $candidatePort -le ($Port + 20); $candidatePort++) {
 $candidate = New-Object System.Net.HttpListener
 try {
  $candidate.Prefixes.Add("http://127.0.0.1:$candidatePort/")
  $candidate.Start()
  $listener = $candidate
  $activePort = $candidatePort
  break
 } catch {
  $lastListenError = $_.Exception.Message
  $candidate.Close()
 }
}

if (-not $listener) {
 throw "Could not start the local server on ports $Port-$($Port + 20). $lastListenError"
}

$mimeTypes = @{
 ".html" = "text/html; charset=utf-8"
 ".css" = "text/css; charset=utf-8"
 ".js" = "application/javascript; charset=utf-8"
 ".json" = "application/json; charset=utf-8"
 ".glb" = "model/gltf-binary"
 ".png" = "image/png"
 ".jpg" = "image/jpeg"
 ".jpeg" = "image/jpeg"
 ".jfif" = "image/jpeg"
 ".webp" = "image/webp"
 ".mp3" = "audio/mpeg"
 ".wav" = "audio/wav"
 ".svg" = "image/svg+xml"
 ".ico" = "image/x-icon"
}

$url = "http://127.0.0.1:$activePort/"
Write-Host "CHEMK STRIKE: $url"
Write-Host "Server is running. Press Ctrl+C to stop."

if (-not $NoLaunch) {
 try {
  $browserOptions = @(
   [PSCustomObject]@{ Name = "System default browser"; Path = $null }
  )
  $browserCandidates = @(
   [PSCustomObject]@{
    Name = "Microsoft Edge"
    Executable = "msedge.exe"
    Paths = @(
     "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
     "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
     "$env:LOCALAPPDATA\Microsoft\Edge\Application\msedge.exe"
    )
   },
   [PSCustomObject]@{
    Name = "Google Chrome"
    Executable = "chrome.exe"
    Paths = @(
     "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
     "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
     "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
    )
   },
   [PSCustomObject]@{
    Name = "Mozilla Firefox"
    Executable = "firefox.exe"
    Paths = @(
     "$env:ProgramFiles\Mozilla Firefox\firefox.exe",
     "${env:ProgramFiles(x86)}\Mozilla Firefox\firefox.exe",
     "$env:LOCALAPPDATA\Mozilla Firefox\firefox.exe"
    )
   }
  )

  foreach ($candidate in $browserCandidates) {
   $browserPath = $null
   $command = Get-Command $candidate.Executable -ErrorAction SilentlyContinue | Select-Object -First 1
   if ($command) {
    $browserPath = $command.Source
   }
   if (-not $browserPath) {
    foreach ($path in $candidate.Paths) {
     if (Test-Path -LiteralPath $path -PathType Leaf) {
      $browserPath = $path
      break
     }
    }
   }
   if ($browserPath) {
    $browserOptions += [PSCustomObject]@{ Name = $candidate.Name; Path = $browserPath }
   }
  }

  Write-Host ""
  Write-Host "Choose a browser:"
  for ($index = 0; $index -lt $browserOptions.Count; $index++) {
   Write-Host "[$index] $($browserOptions[$index].Name)"
  }
  $selection = Read-Host "Number (Enter = system default)"
  $selectedIndex = 0
  if (-not [string]::IsNullOrWhiteSpace($selection)) {
   $parsedIndex = 0
   if ([int]::TryParse($selection, [ref]$parsedIndex) -and $parsedIndex -ge 0 -and $parsedIndex -lt $browserOptions.Count) {
    $selectedIndex = $parsedIndex
   } else {
    Write-Warning "Invalid browser number. Opening the system default browser."
   }
  }

  $selectedBrowser = $browserOptions[$selectedIndex]
  if ($selectedBrowser.Path) {
   Start-Process -FilePath $selectedBrowser.Path -ArgumentList @("--new-window", $url)
  } else {
   Start-Process $url
  }
 } catch {
  Write-Warning "Could not open the browser automatically: $($_.Exception.Message)"
  Write-Host "Open the game manually: $url"
 }
}

try {
 while ($listener.IsListening) {
  $context = $listener.GetContext()
  $response = $context.Response
  try {
   $method = $context.Request.HttpMethod
   if ($method -ne "GET" -and $method -ne "HEAD") {
    $response.StatusCode = 405
    $response.Headers["Allow"] = "GET, HEAD"
    continue
   }

   $relativePath = [Uri]::UnescapeDataString($context.Request.Url.AbsolutePath.TrimStart('/'))
   if ([string]::IsNullOrWhiteSpace($relativePath)) {
    $relativePath = "index.html"
   }
   $relativePath = $relativePath.Replace('/', '\')
   $filePath = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($root, $relativePath))
   if (-not ($filePath.StartsWith($rootPrefix, [System.StringComparison]::OrdinalIgnoreCase) -or $filePath.Equals($root, [System.StringComparison]::OrdinalIgnoreCase))) {
    $response.StatusCode = 403
    continue
   }
   if ([System.IO.Directory]::Exists($filePath)) {
    $filePath = [System.IO.Path]::Combine($filePath, "index.html")
   }
   if ([System.IO.Path]::GetExtension($filePath) -in @(".ps1", ".bat", ".cmd")) {
    $response.StatusCode = 403
    continue
   }
   if (-not [System.IO.File]::Exists($filePath)) {
    $response.StatusCode = 404
    continue
   }

   $fileInfo = Get-Item -LiteralPath $filePath
   $extension = $fileInfo.Extension.ToLowerInvariant()
   if ($mimeTypes.ContainsKey($extension)) {
    $response.ContentType = $mimeTypes[$extension]
   } else {
    $response.ContentType = "application/octet-stream"
   }
   $response.StatusCode = 200
   $response.ContentLength64 = $fileInfo.Length
   $response.Headers["Cache-Control"] = "no-cache"
   if ($method -eq "GET") {
    $fileStream = [System.IO.File]::Open($filePath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
    try {
     $fileStream.CopyTo($response.OutputStream)
    } finally {
     $fileStream.Dispose()
    }
   }
  } catch {
   Write-Warning "Request failed for $($context.Request.RawUrl): $($_.Exception.Message)"
   $response.StatusCode = 500
  } finally {
   $response.Close()
  }
 }
} finally {
 $listener.Stop()
 $listener.Close()
}
