# Publishing Cryzo in the Microsoft Store

The Store route is free: Microsoft signs the package after it passes certification, so no code-signing
certificate is needed, and Windows updates the app from the Store.

**What this is:** an `.msix` is Windows' app package format. It carries the app, its icons and a
manifest saying who publishes it and what it may do. Cryzo declares itself a full-trust desktop app,
because it runs your commands and, when you ask, drives other apps.

## 1. Partner Center (you, once; works on a phone)

1. Sign up at https://storedeveloper.microsoft.com and finish identity verification. Use the account
   type that matches how you publish Cryzo. See sections 10.8 and 10.14 of the
   [Microsoft Store policies](https://learn.microsoft.com/en-us/windows/apps/publish/store-policies).
2. In Partner Center, choose **Apps and games → New product → MSIX or PWA app** and reserve the name
   **Cryzo**.
3. Open the app's **Product identity** page and copy three values:
   - **Package/Identity/Name** (like `12345Lloyd.Cryzo`)
   - **Package/Identity/Publisher** (like `CN=ABCD1234-...`)
   - **Package/Properties/PublisherDisplayName**

Send those three values to Cryzo (they aren't secret), or set them yourself as GitHub repository
variables `STORE_IDENTITY_NAME`, `STORE_PUBLISHER` and `STORE_PUBLISHER_NAME`.

## 2. Build the submission package (one command)

Once you have those three values, run:

```powershell
.\script\windows-store-release.ps1 `
  -IdentityName "<Package/Identity/Name>" `
  -Publisher "<Package/Identity/Publisher>" `
  -PublisherDisplayName "<Package/Properties/PublisherDisplayName>"
```

It saves `STORE_IDENTITY_NAME`, `STORE_PUBLISHER` and `STORE_PUBLISHER_NAME` as GitHub repository
variables, runs **Cryzo native** with `store_only=true` (one Windows runner, skipping Mac/Linux),
and downloads `Cryzo_<version>_x64.msix` to `Downloads\Cryzo-Windows-Store\`.

Or trigger it manually: GitHub → Actions → **Cryzo native** → **Run workflow** (`store_only=true`).
Without the three variables the package carries a test identity (`Cryzo.Desktop.Test`): it builds,
but can't be submitted. Microsoft Store Developer CLI (`msstore`) is also installed on this PC if you
want to publish from the terminal after Partner Center verification.

## 3. Submit

In the app's submission, upload the `.msix`, add screenshots and the description, set the age
rating, and link the published privacy policy. Disclose live generative AI in both the listing and
Partner Center. Explain that **Help → Report Inappropriate AI Output** opens a private email to
Cryzo support, with no conversation data filled in. The support inbox reviews reports and follows up.
Disclose Stripe as the third-party checkout provider if paid features are enabled for the Store build.

Explain the **runFullTrust** capability:

> Cryzo is a coding agent. It runs the build and test commands the user approves in their own project
> folders, and, when the user turns on computer use, operates other apps on their behalf. These need
> full trust; every action asks the user first unless they turn on Full access for a project.

Certification usually takes a few days. Expect questions about full trust the first time.

## Before submitting

- Match the manifest identity exactly against Partner Center and run the Windows App Certification Kit.
- On clean Windows, check sign-in and sign-out, a project, an approval, preview, computer use,
  dictation, the report menu, and a `cryzo://` sign-in link. Confirm the analytics switch starts off.
- Each new submission needs a higher version in `tauri.conf.json` (the fourth part stays 0).
