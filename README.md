<p align="center">
  <a href="https://www.cryzo.me/desktop">
    <img src=".github/assets/cryzo-desktop.svg" width="80" height="80" alt="Cryzo Desktop logo">
  </a>
</p>

# Cryzo Desktop

**Describe it. Cryzo builds it, runs it, and puts it online.**

Cryzo is a desktop coding agent for your own project folders. It plans with you, makes the changes
you approve, tests your app in its built-in browser, and publishes web apps privately in one step,
the way ChatGPT Sites does. Start free with no API key, or bring the ChatGPT or Claude plan you
already pay for.

[Request early access](https://www.cryzo.me/desktop) · [Quickstart](https://www.cryzo.me/desktop#quickstart) · [Report an issue](https://github.com/jlois552-ui/cryzo-desktop/issues)

## What it does

- **Plans before it builds.** Plan mode reads your code, asks about the choices that matter in a
  question card, then shows the plan. Choose *Start building* and it carries the plan out.
- **Asks before it acts.** Every file change and command waits for your approval, or turn on Full
  access for a project. Even then it asks before acting in your other accounts (Netlify, Vercel,
  GitHub, cloud CLIs) and before reading files that hold keys.
- **Builds and publishes apps.** A new web app starts from Cryzo's template (site, API, database and
  sign-in) and goes live at its own address, private until you choose to share it.
- **Tests like a person.** It opens your app in the built-in browser, clicks through it and reads the
  errors, then fixes what it finds.
- **Uses your computer when you ask.** Computer use reads apps as text and acts on them, with a small
  "Cryzo is typing" pill and a Stop button.
- **Follows you to your phone.** Pair once in Settings → Remote control and keep the chat going from
  any browser.
- **Brings your history.** Import your Claude Code and Codex chats and continue them in Cryzo.

## Models

| | What you get |
| --- | --- |
| **Cryzo Free** | DeepSeek and Qwen, 25 messages a month (5 a day). No API key. |
| **Cryzo plans** (from $20/month) | Every model, including Claude, GPT, Gemini and Kimi. Each message spends credits by what it actually costs. |
| **Your own plan or keys** | Sign in with your ChatGPT or Claude plan, or connect an API key from a supported provider. Cryzo doesn't charge for these. |

## Platforms

| Platform | Release channel |
| --- | --- |
| Windows x64 | Microsoft Store after certification |
| macOS (Apple silicon and Intel) | Signed and notarized disk image after clean-install testing |
| Linux x64 | AppImage and Debian package after Ubuntu testing |

See the [early-access page](https://www.cryzo.me/desktop#platforms) for current availability.

## Start a project

1. Open a local project folder.
2. Sign in with Google for Cryzo Free, or connect your ChatGPT or Claude plan or an API key in
   Settings → Providers.
3. Switch to Plan, describe what you want, and answer its questions.
4. Choose *Start building*, review the changes, and try the app in the Browser tab.

For a development build, follow the [desktop quickstart](native/README.md#run).

## Privacy and safety

- Your files stay on your computer. The model you choose receives your prompts and the files the
  agent reads for them.
- API keys and sign-ins are kept in your operating system's credential store.
- Approvals are a guardrail, not a sandbox: see [SECURITY.md](SECURITY.md) for what they cover and
  how to report a problem.

## Architecture

Cryzo Desktop combines a [Rust engine](native/engine), a [Tauri desktop host](packages/desktop-tauri/src-tauri), and a TypeScript interface adapted from OpenCode. GitHub's language bar counts every file in the repository, including the OpenCode packages Cryzo builds on, so it shows more TypeScript than the app's own code.

## Contribute

Open an issue with your OS, app version, and steps to reproduce. For changes to the desktop app, see the [contribution guide](CONTRIBUTING.md).

## License

Cryzo Desktop is licensed under the [Apache License 2.0](LICENSE). It is built on [OpenCode](https://github.com/anomalyco/opencode), whose original MIT notice is kept in [NOTICE](NOTICE).
