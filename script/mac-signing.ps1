# Sets up Mac signing from Windows, with no Mac needed. Two steps (see native/MAC-SIGNING.md):
#
#   1. .\script\mac-signing.ps1 -Request
#      Makes a private key and a certificate request (CertificateSigningRequest.certSigningRequest)
#      in %USERPROFILE%\.cryzo-signing. Upload the request at developer.apple.com to get a
#      "Developer ID Application" certificate, and make an App Store Connect API key.
#
#   2. .\script\mac-signing.ps1 -Certificate <downloaded .cer> -ApiKey <downloaded .p8> -KeyId <id> -IssuerId <id>
#      Combines the certificate and key into a password-protected .p12 and stores it, the API key and
#      their IDs as GitHub Actions secrets of the Cryzo repository, piped straight into `gh` so they
#      are never shown. The Cryzo macOS workflow then signs and notarizes.
#
# The private key never leaves %USERPROFILE%\.cryzo-signing, which only your account can read. Keep a
# backup of that folder somewhere safe: Apple can't give the key back.
param(
    [switch]$Request,
    [string]$Certificate,
    [string]$ApiKey,
    [string]$KeyId,
    [string]$IssuerId,
    [string]$Repo = 'jlois552-ui/cryzo-desktop-dev'
)
$ErrorActionPreference = 'Stop'
$openssl = 'C:\Program Files\Git\usr\bin\openssl.exe'
if (-not (Test-Path $openssl)) { throw 'OpenSSL from Git for Windows was not found. Install Git for Windows first.' }
$folder = Join-Path $env:USERPROFILE '.cryzo-signing'
$key = Join-Path $folder 'developer-id.key'

function Lock-Folder([string]$path) {
    # Only this account (plus the system), so other users and programs can't read the key.
    $null = icacls $path /inheritance:r /grant:r "$($env:USERNAME):(OI)(CI)F" 'SYSTEM:(OI)(CI)F'
}

if ($Request) {
    $null = New-Item -ItemType Directory -Force $folder
    Lock-Folder $folder
    if (Test-Path $key) { throw "A key already exists in $folder. Use it, or move it away to start over." }
    # Apple replaces the name with your team's, so the request carries only a plain one (an email
    # with a '+' would split the name).
    & $openssl req -new -newkey rsa:2048 -nodes -keyout $key -out (Join-Path $folder 'CertificateSigningRequest.certSigningRequest') -subj '/CN=Cryzo Developer ID/C=US'
    if ($LASTEXITCODE -ne 0) { throw 'OpenSSL could not make the request.' }
    Write-Host "Done. Upload $folder\CertificateSigningRequest.certSigningRequest at"
    Write-Host 'https://developer.apple.com/account/resources/certificates/add (choose Developer ID Application, G2 Sub-CA).'
    Write-Host 'Then run step 2 with the .cer file Apple gives you.'
    return
}

if (-not ($Certificate -and $ApiKey -and $KeyId -and $IssuerId)) {
    throw 'Run with -Request first, then with -Certificate, -ApiKey, -KeyId and -IssuerId. See native/MAC-SIGNING.md.'
}
if (-not (Test-Path $key)) { throw "No private key in $folder. Run with -Request first, on this computer." }
foreach ($file in $Certificate, $ApiKey) { if (-not (Test-Path $file)) { throw "$file was not found." } }

$pem = Join-Path $folder 'developer-id.pem'
$p12 = Join-Path $folder 'developer-id.p12'
& $openssl x509 -inform DER -in $Certificate -out $pem
if ($LASTEXITCODE -ne 0) { throw 'That file is not the certificate Apple gave you (a .cer file).' }
# A random password for the .p12; it only travels with it into GitHub's secrets.
$password = -join ((48..57) + (65..90) + (97..122) | Get-Random -Count 32 | ForEach-Object { [char]$_ })
# macOS's keychain only imports .p12 files made with the older algorithms. Git's OpenSSL has no
# legacy module, so they are named here (both still in OpenSSL's default module).
$env:CRYZO_P12_PASSWORD = $password
& $openssl pkcs12 -export -keypbe PBE-SHA1-3DES -certpbe PBE-SHA1-3DES -macalg sha1 -inkey $key -in $pem -out $p12 -name 'Cryzo Developer ID' -passout env:CRYZO_P12_PASSWORD
Remove-Item Env:CRYZO_P12_PASSWORD
if ($LASTEXITCODE -ne 0) { throw 'OpenSSL could not combine the certificate with the key. Was the request made on this computer?' }
$subject = & $openssl x509 -in $pem -noout -subject
Write-Host "Certificate: $subject"

# --body passes each value exactly; PowerShell would add a line break if it were piped in.
$secrets = [ordered]@{
    APPLE_CERTIFICATE          = [Convert]::ToBase64String([IO.File]::ReadAllBytes($p12))
    APPLE_CERTIFICATE_PASSWORD = $password
    APPLE_API_PRIVATE_KEY      = (Get-Content -Raw $ApiKey).Trim()
    APPLE_API_KEY              = $KeyId.Trim()
    APPLE_API_ISSUER           = $IssuerId.Trim()
}
foreach ($name in $secrets.Keys) {
    gh secret set $name --repo $Repo --body $secrets[$name] | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "GitHub refused the $name secret. Check 'gh auth status'." }
}
Write-Host "Saved 5 secrets to $Repo. Run the 'Cryzo macOS' workflow to build a signed, notarized disk image."
