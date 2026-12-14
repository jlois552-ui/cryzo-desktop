# Publishing Cryzo in the Microsoft Store

The Store route is free: Microsoft signs the package after it passes certification, so no code-signing
certificate is needed, and Windows updates the app from the Store.

**What this is:** an `.msix` is Windows' app package format. It carries the app, its icons and a
manifest saying who publishes it and what it may do. Cryzo declares itself a full-trust desktop app,
because it runs your commands and, when you ask, drives other apps.

## 1. Partner Center (you, once; works on a phone)

1. Sign up at https://storedeveloper.microsoft.com as an individual developer and finish identity
   verification.
2. In Partner Center, choose **Apps and games → New product → MSIX or PWA app** and reserve the name
   **Cryzo**.
3. Open the app's **Product identity** page and copy three values:
   - **Package/Identity/Name** (like `12345Lloyd.Cryzo`)
   - **Package/Identity/Publisher** (like `CN=ABCD1234-...`)
   - **Package/Properties/PublisherDisplayName**

Send those three values to Cryzo (they aren't secret), or set them yourself as GitHub repository
variables `STORE_IDENTITY_NAME`, `STORE_PUBLISHER` and `STORE_PUBLISHER_NAME`.

## 2. Build the package (GitHub)

GitHub → Actions → **Cryzo native** → **Run workflow** on `cryzo-native`. The `store` job builds the
app with Microsoft's toolchain and uploads `cryzo-windows-store` (`Cryzo_<version>_x64.msix`).
Without the three variables the package has a test identity: it builds, but can't be submitted.

## 3. Submit

In the app's submission: upload the `.msix`, add screenshots and the description, set the age rating,
link the privacy policy (cryzo.me/privacy), and explain the **runFullTrust** capability:

> Cryzo is a coding agent. It runs the build and test commands the user approves in their own project
> folders, and, when the user turns on computer use, operates other apps on their behalf. These need
> full trust; every action asks the user first unless they turn on Full access for a project.

Certification usually takes a few days. Expect questions about full trust the first time.

## Before submitting

- Install the package on a clean Windows PC (or a new Windows account) and check: sign-in, a project,
  an approval, the preview, computer use, dictation and a `cryzo://` sign-in link.
- Each new submission needs a higher version in `tauri.conf.json` (the fourth part stays 0).
