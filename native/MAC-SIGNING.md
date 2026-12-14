# Signing the Mac app (from Windows, no Mac needed)

macOS only opens downloaded apps that are **signed** with a Developer ID certificate and **notarized**
(scanned and approved by Apple). The `Cryzo macOS` GitHub workflow does both, once it has your Apple
keys as GitHub secrets. This takes about 15 minutes, once.

**What this is:** the certificate proves the app comes from you; notarization is Apple's malware scan.
Without them, macOS warns that it "can't check" the app, and newer versions refuse it outright.

## 1. Make a certificate request (on this PC)

```powershell
.\script\mac-signing.ps1 -Request
```

It creates `%USERPROFILE%\.cryzo-signing\` with a private key and `CertificateSigningRequest.certSigningRequest`.
Back that folder up (a password manager or an encrypted USB stick): Apple can't give the key back.

## 2. Get the certificate from Apple

1. Open https://developer.apple.com/account/resources/certificates/add and sign in.
2. Choose **Developer ID Application**, then **G2 Sub-CA**.
3. Upload the `.certSigningRequest` file from step 1, then download the `.cer` file.

## 3. Make an App Store Connect API key (for notarization)

1. Open https://appstoreconnect.apple.com/access/integrations/api and choose **Team Keys**.
2. Click **+**, name it `Cryzo notarization`, access **Developer**.
3. Download the `.p8` file (Apple lets you download it only once).
4. Note the **Key ID** (in the table) and the **Issuer ID** (above the table).

## 4. Hand them to GitHub

```powershell
.\script\mac-signing.ps1 -Certificate "$HOME\Downloads\developerID_application.cer" `
  -ApiKey "$HOME\Downloads\AuthKey_XXXXXXXXXX.p8" -KeyId XXXXXXXXXX -IssuerId xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
```

The script stores five secrets in the repository (`APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`,
`APPLE_API_KEY`, `APPLE_API_ISSUER`, `APPLE_API_PRIVATE_KEY`) by piping them into `gh`, so they are never
shown on screen. Then delete the downloaded `.p8` from Downloads.

## 5. Build

GitHub → Actions → **Cryzo macOS** → **Run workflow**. Each Mac chip gets a `.dmg` under the run's
artifacts. The run checks the signature, Gatekeeper's verdict and the notarization ticket itself.

## Testing on a Mac

Copy the Apple-silicon `.dmg` (M1 and newer) or the Intel one to the Mac, open it and drag Cryzo to
Applications. Then check, in this order:

1. It opens with no warning, and signing in with Google works.
2. Open a project folder; ask for a small change; approve it; open the preview.
3. Computer use: turn it on in Settings, then allow Cryzo under System Settings → Privacy & Security →
   **Accessibility** and **Screen Recording**. Ask it to open TextEdit and type a sentence. The stop
   keys are Control+Option+Esc.
4. Dictation: the microphone prompt appears and the words land in the message box.
