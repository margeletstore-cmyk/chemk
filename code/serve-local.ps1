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
 ".svg" = "image/svg+xml"
 ".ico" = "image/x-icon"
}

$url = "http://127.0.0.1:$activePort/"
Write-Host "CHEMK STRIKE: $url"
Write-Host "Server is running. Press Ctrl+C to stop."

if (-not $NoLaunch) {
 try {
  Start-Process $url
 } catch {
  Write-Warning "Could not open the browser automatically: $($_.Exception.Message)"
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
    $relativePath = "code/index.html"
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
