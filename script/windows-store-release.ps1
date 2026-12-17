<#
.SYNOPSIS
Sets the Microsoft Partner Center identity variables on GitHub, triggers the
Windows Store MSIX build (store_only=true), and downloads the resulting .msix.

.EXAMPLE
.\script\windows-store-release.ps1 `
  -IdentityName "12345TenaciousFinanceLLC.Cryzo" `
  -Publisher "CN=XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX" `
  -PublisherDisplayName "Tenacious Finance LLC"
#>
param(
  [string]$IdentityName,
  [string]$Publisher,
  [string]$PublisherDisplayName,
  [string]$Repo = 'jlois552-ui/cryzo-desktop-dev',
  [string]$Branch = '',
  [string]$OutDir = (Join-Path $env:USERPROFILE 'Downloads\Cryzo-Windows-Store')
)

$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($Branch)) {
  $Branch = (git rev-parse --abbrev-ref HEAD).Trim()
}

if ([string]::IsNullOrWhiteSpace($IdentityName) -or
    [string]::IsNullOrWhiteSpace($Publisher) -or
    [string]::IsNullOrWhiteSpace($PublisherDisplayName)) {
  Write-Host 'Enter the three values from Partner Center -> Product identity:'
  if ([string]::IsNullOrWhiteSpace($IdentityName)) {
    $IdentityName = (Read-Host 'Package/Identity/Name (e.g. 12345TenaciousFinanceLLC.Cryzo)').Trim()
  }
  if ([string]::IsNullOrWhiteSpace($Publisher)) {
    $Publisher = (Read-Host 'Package/Identity/Publisher (e.g. CN=...)').Trim()
  }
  if ([string]::IsNullOrWhiteSpace($PublisherDisplayName)) {
    $PublisherDisplayName = (Read-Host 'Package/Properties/PublisherDisplayName').Trim()
  }
}

if ([string]::IsNullOrWhiteSpace($IdentityName) -or
    [string]::IsNullOrWhiteSpace($Publisher) -or
    [string]::IsNullOrWhiteSpace($PublisherDisplayName)) {
  throw 'All three Partner Center Product identity values are required.'
}

if (-not $Publisher.StartsWith('CN=')) {
  throw "Publisher must start with 'CN=' (received '$Publisher')."
}

Write-Host "Setting GitHub variables on $Repo..."
gh variable set STORE_IDENTITY_NAME --repo $Repo --body $IdentityName
if ($LASTEXITCODE) { throw 'Failed to set STORE_IDENTITY_NAME' }
gh variable set STORE_PUBLISHER --repo $Repo --body $Publisher
if ($LASTEXITCODE) { throw 'Failed to set STORE_PUBLISHER' }
gh variable set STORE_PUBLISHER_NAME --repo $Repo --body $PublisherDisplayName
if ($LASTEXITCODE) { throw 'Failed to set STORE_PUBLISHER_NAME' }

Write-Host "Triggering Cryzo native (store_only=true) on $Branch..."
gh workflow run cryzo-native.yml --repo $Repo --ref $Branch -f store_only=true
if ($LASTEXITCODE) { throw 'Failed to trigger cryzo-native.yml' }

Start-Sleep -Seconds 6
$runId = (gh run list --repo $Repo --workflow cryzo-native.yml --branch $Branch --limit 1 --json databaseId --jq '.[0].databaseId').Trim()
if (-not $runId) { throw 'Could not find triggered workflow run.' }

Write-Host "Watching run $runId (https://github.com/$Repo/actions/runs/$runId)..."
gh run watch $runId --repo $Repo --exit-status
if ($LASTEXITCODE) { throw "Store build run $runId failed." }

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
gh run download $runId --repo $Repo -n cryzo-windows-store -D $OutDir
if ($LASTEXITCODE) { throw "Failed to download cryzo-windows-store from run $runId." }

Get-ChildItem $OutDir -Filter '*.msix' | Select-Object FullName, Length, LastWriteTime
Write-Host "Ready to upload to Partner Center (or submit with msstore)."
