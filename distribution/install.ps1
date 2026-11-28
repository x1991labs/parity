# Parity installer for Windows (PowerShell 5.1 or later).
#
#   irm https://parity.x1991labs.com/downloads/install.ps1 | iex
#
# Installs one pinned version. Before anything is unpacked it checks that
#   1. the list of checksums for that version carries a valid signature from the
#      x1991 Labs release key embedded below, and
#   2. the downloaded archive has exactly the checksum that list gives.
# If either check cannot be made, nothing is installed.
#
#   $env:PARITY_VERSION       version to install (default: the version this script was published with)
#   $env:PARITY_INSTALL_DIR   where to put parity.exe (default: %LOCALAPPDATA%\Programs\Parity)
#   $env:PARITY_DOWNLOAD_BASE where release files are fetched from (default: the GitHub release)
#   $env:PARITY_NO_PATH       set to 1 to leave the user PATH alone
#
# The signature says the files are the ones x1991 Labs released. It is not Windows code
# signing: Windows does not know the publisher, and SmartScreen or Smart App Control may
# still warn about or block the program.

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2

function Fail([string]$Message) { throw "parity install: $Message" }

$Version = if ($env:PARITY_VERSION) { $env:PARITY_VERSION } else { '__PARITY_VERSION__' }
$Version = $Version -replace '^v', ''
if ($Version -like '__PARITY*') { Fail 'this copy of the installer was not prepared for a release; set PARITY_VERSION' }
if ($Version -notmatch '^[0-9A-Za-z.+-]+$') { Fail "PARITY_VERSION must look like 1.2.3 (got '$Version')" }

$Base = if ($env:PARITY_DOWNLOAD_BASE) { $env:PARITY_DOWNLOAD_BASE } else { "https://github.com/x1991labs/parity-action/releases/download/v$Version" }
$Base = $Base.TrimEnd('/')
# Plain HTTP is accepted from this machine only, for testing a release before it is published.
if ($Base -notmatch '^https://' -and $Base -notmatch '^http://(127\.0\.0\.1|localhost|host\.docker\.internal)[:/]') {
  Fail "PARITY_DOWNLOAD_BASE must be an https:// address (got '$Base')"
}

# Release signing keys (ECDSA P-256, PEM). More than one during a rotation; any one may verify.
$ReleaseKeys = @'
__PARITY_RELEASE_KEYS__
'@

$Target = 'x86_64-pc-windows-msvc'
$Archive = 'zip'
$Exe = 'parity.exe'
$OnWindows = ($PSVersionTable.PSVersion.Major -lt 6) -or $IsWindows
if (-not $OnWindows) {
  # Other systems are served by install.sh; this branch exists so the verification can be tested anywhere.
  $machine = (uname -m)
  $system = (uname -s)
  $Archive = 'tar.gz'
  $Exe = 'parity'
  $cpu = if ($machine -eq 'arm64' -or $machine -eq 'aarch64') { 'aarch64' } else { 'x86_64' }
  $Target = if ($system -eq 'Darwin') { "$cpu-apple-darwin" } else { "$cpu-unknown-linux-musl" }
} elseif ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64' -and $env:PROCESSOR_ARCHITEW6432 -ne 'AMD64' -and $env:PROCESSOR_ARCHITECTURE -ne 'ARM64') {
  Fail "no prebuilt binary for Windows on $($env:PROCESSOR_ARCHITECTURE)"
}
$Asset = "parity-$Version-$Target.$Archive"

# DER ECDSA signature (SEQUENCE of two INTEGERs) to the fixed-width r||s form .NET verifies.
function ConvertTo-FixedSignature([byte[]]$Der) {
  $i = 0
  if ($Der[$i++] -ne 0x30) { Fail 'the signature file is not a signature' }
  if ($Der[$i] -band 0x80) { $i += 1 + ($Der[$i] -band 0x7f) } else { $i += 1 }
  $out = New-Object byte[] 64
  foreach ($offset in 0, 32) {
    if ($Der[$i++] -ne 0x02) { Fail 'the signature file is not a signature' }
    $len = $Der[$i++]
    $start = $i
    $i += $len
    while ($len -gt 32 -and $Der[$start] -eq 0) { $start++; $len-- }
    if ($len -gt 32) { Fail 'the signature file is not a signature' }
    [Array]::Copy($Der, $start, $out, $offset + 32 - $len, $len)
  }
  return ,$out
}

function Test-ReleaseSignature([byte[]]$Data, [byte[]]$Signature) {
  $fixed = ConvertTo-FixedSignature $Signature
  $pattern = '-----BEGIN PUBLIC KEY-----(?<body>[\s\S]*?)-----END PUBLIC KEY-----'
  foreach ($match in [regex]::Matches($ReleaseKeys, $pattern)) {
    $spki = [Convert]::FromBase64String(($match.Groups['body'].Value -replace '\s', ''))
    # A P-256 public key ends with the uncompressed point: 0x04, X (32 bytes), Y (32 bytes).
    if ($spki.Length -lt 65 -or $spki[$spki.Length - 65] -ne 0x04) { continue }
    $x = New-Object byte[] 32
    $y = New-Object byte[] 32
    [Array]::Copy($spki, $spki.Length - 64, $x, 0, 32)
    [Array]::Copy($spki, $spki.Length - 32, $y, 0, 32)
    $parameters = New-Object System.Security.Cryptography.ECParameters
    $parameters.Curve = [System.Security.Cryptography.ECCurve+NamedCurves]::nistP256
    $point = New-Object System.Security.Cryptography.ECPoint
    $point.X = $x
    $point.Y = $y
    $parameters.Q = $point
    $ecdsa = [System.Security.Cryptography.ECDsa]::Create($parameters)
    try {
      if ($ecdsa.VerifyData($Data, $fixed, [System.Security.Cryptography.HashAlgorithmName]::SHA256)) { return $true }
    } finally { $ecdsa.Dispose() }
  }
  return $false
}

function Get-ReleaseFile([string]$Name, [string]$Destination) {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  $previous = $ProgressPreference
  $ProgressPreference = 'SilentlyContinue'
  try { Invoke-WebRequest -Uri "$Base/$Name" -OutFile $Destination -UseBasicParsing }
  finally { $ProgressPreference = $previous }
}

$Temp = Join-Path ([IO.Path]::GetTempPath()) ("parity-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $Temp | Out-Null
try {
  Write-Host "Parity $Version for $Target"
  try { Get-ReleaseFile 'SHA256SUMS' (Join-Path $Temp 'SHA256SUMS') } catch { Fail "could not download the checksums for version $Version from $Base" }
  try { Get-ReleaseFile 'SHA256SUMS.sig' (Join-Path $Temp 'SHA256SUMS.sig') } catch { Fail 'could not download the signature of the checksums; refusing to install' }

  # 1. The checksum list is signed by a release key.
  $sums = [IO.File]::ReadAllBytes((Join-Path $Temp 'SHA256SUMS'))
  $signature = [IO.File]::ReadAllBytes((Join-Path $Temp 'SHA256SUMS.sig'))
  if (-not (Test-ReleaseSignature $sums $signature)) {
    Fail "the checksums for version $Version are not signed by an x1991 Labs release key; refusing to install"
  }

  # 2. The archive is the one the signed list describes.
  $expected = $null
  foreach ($line in [Text.Encoding]::UTF8.GetString($sums) -split "`n") {
    $parts = $line.Trim() -split '\s+'
    if ($parts.Count -eq 2 -and $parts[1].TrimStart('*') -eq $Asset) { $expected = $parts[0].ToLowerInvariant() }
  }
  if (-not $expected) { Fail "version $Version has no build for $Target" }
  $download = Join-Path $Temp $Asset
  try { Get-ReleaseFile $Asset $download } catch { Fail "could not download $Asset" }
  $actual = (Get-FileHash -Algorithm SHA256 -Path $download).Hash.ToLowerInvariant()
  if ($actual -ne $expected) { Fail "checksum mismatch for $Asset (expected $expected, got $actual); refusing to install" }

  $unpacked = Join-Path $Temp 'unpacked'
  New-Item -ItemType Directory -Path $unpacked | Out-Null
  if ($Archive -eq 'zip') { Expand-Archive -Path $download -DestinationPath $unpacked -Force } else { tar -xzf $download -C $unpacked }
  if (-not (Test-Path (Join-Path $unpacked $Exe))) { Fail "$Asset does not contain $Exe" }

  $InstallDir = if ($env:PARITY_INSTALL_DIR) { $env:PARITY_INSTALL_DIR }
    elseif ($OnWindows) { Join-Path $env:LOCALAPPDATA 'Programs\Parity' }
    else { Join-Path $HOME '.local/bin' }
  New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
  $installed = Join-Path $InstallDir $Exe
  Move-Item -Path (Join-Path $unpacked $Exe) -Destination $installed -Force

  Write-Host 'Verified: signed checksums, matching archive.'
  Write-Host "Installed $(& $installed --version) to $installed"

  if ($OnWindows -and $env:PARITY_NO_PATH -ne '1') {
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    if (-not (($userPath -split ';') -contains $InstallDir)) {
      [Environment]::SetEnvironmentVariable('Path', (($userPath, $InstallDir | Where-Object { $_ }) -join ';'), 'User')
      Write-Host "Added $InstallDir to your user PATH. Open a new terminal to use 'parity'."
    }
  }
} finally {
  Remove-Item -Recurse -Force $Temp -ErrorAction SilentlyContinue
}
