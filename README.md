<p align="center">
  <a href="https://www.cryzo.me/desktop">
    <img src=".github/assets/cryzo-desktop.svg" width="80" height="80" alt="Cryzo Desktop logo">
  </a>
</p>

# Cryzo Desktop

A desktop coding agent for working in your own project folder. Start with a plan, review the changes and approvals, and try your app in the built-in browser.

[Request early access](https://www.cryzo.me/desktop) · [Quickstart](https://www.cryzo.me/desktop#quickstart) · [Report an issue](https://github.com/jlois552-ui/cryzo-desktop/issues)

## Architecture

Cryzo Desktop combines a [Rust engine](https://github.com/jlois552-ui/cryzo-desktop/tree/dev/native/engine), a [Tauri desktop host](https://github.com/jlois552-ui/cryzo-desktop/tree/dev/packages/desktop-tauri/src-tauri), and a TypeScript interface adapted from OpenCode. GitHub's language bar counts every file in the repository, including the OpenCode packages Cryzo builds on, so it shows more TypeScript than the app's own code.

## Platforms

| Platform | Release channel |
| --- | --- |
| Windows x64 | Microsoft Store after certification |
| macOS Apple silicon | Signed and notarized disk image after clean-install testing |
| Linux x64 | AppImage and Debian package after Ubuntu testing |

See the [early-access page](https://www.cryzo.me/desktop#platforms) for current availability.

## Start a project

1. Open a local project folder.
2. Connect Cryzo Free with Google in Settings under Providers, or connect a supported provider with your own API key.
3. Ask Cryzo to plan a change. Switch to Build when you are ready to review edits and approve commands.
4. Open the local app in Cryzo's Browser tab. Choose a new model in the same conversation to use it on your next turn.

For a development build, follow the [desktop quickstart](native/README.md#run).

## Contribute

Open an issue with your OS, app version, and steps to reproduce. For changes to the desktop app, see the [contribution guide](CONTRIBUTING.md).

## License

Cryzo Desktop is licensed under the [Apache License 2.0](LICENSE). It is built on [OpenCode](https://github.com/anomalyco/opencode), whose original MIT notice is kept in [NOTICE](NOTICE).
