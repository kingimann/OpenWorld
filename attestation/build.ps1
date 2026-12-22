# Run in PowerShell with Go 1.26+ installed. Does not touch Windows trust stores.
$ErrorActionPreference = 'Stop'
$root = Join-Path $env:LOCALAPPDATA 'OpenWorld\AttestQA'
$bin = Join-Path $root 'bin'
$intermediate = Join-Path $root 'cab-2026'
foreach ($d in @($root,$bin,$intermediate)) { [void][IO.Directory]::CreateDirectory($d) }
$cab = Join-Path $root 'TrustedTpm.cab'
if (!(Test-Path -LiteralPath $cab)) {
    Invoke-WebRequest -UseBasicParsing -Uri 'https://go.microsoft.com/fwlink/?linkid=2097925' -OutFile $cab
}
$sig = Get-AuthenticodeSignature $cab
if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation' -or
    (Get-FileHash $cab).Hash -ne 'DF1693D826BA89967F3CBF96D6B3FDCF6FF25C2F802032355B636BB93FA4A96B') {
    throw 'Review the new Microsoft TPM bundle and its signature before updating the pinned hash.'
}
$intermediate = Join-Path $intermediate ([guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($intermediate)
expand.exe -F:* $cab $intermediate | Out-Null
if ($LASTEXITCODE) { throw 'Failed to extract manufacturer certificates' }
$previous = $env:GOOS
Push-Location $PSScriptRoot
try {
    $env:GOOS = 'windows'
    go mod download
    if ($LASTEXITCODE) { throw 'Module download failed' }
    go mod verify
    if ($LASTEXITCODE) { throw 'Module verification failed' }
    $notices = @("Go standard library", (Get-Content -Raw (Join-Path (go env GOROOT) 'LICENSE')))
    foreach ($module in @('github.com/google/go-attestation','github.com/google/go-tpm','golang.org/x/sys')) {
        $moduleDir = go list -m -f '{{.Dir}}' $module
        if ($LASTEXITCODE -or !$moduleDir) { throw 'Missing dependency license' }
        $notices += @($module,(Get-Content -Raw (Join-Path $moduleDir 'LICENSE')))
    }
    $notices | Set-Content -Encoding utf8 "$bin/OpenWorldProof-Licenses.txt"
    go build -mod=readonly -trimpath -o "$bin\OpenWorldProof.exe" .
    if ($LASTEXITCODE) { throw 'Windows helper failed' }
    & "$bin\OpenWorldProof.exe" bundle $intermediate $bin
    if ($LASTEXITCODE) { throw 'Trust bundle failed' }
    $env:GOOS = 'linux'
    go build -mod=readonly -trimpath -o "$bin\OpenWorldProof" .
    if ($LASTEXITCODE) { throw 'Linux verifier build failed' }
    Write-Output "Prepared local verifier and helper in $bin"
} finally { $env:GOOS = $previous; Pop-Location }
