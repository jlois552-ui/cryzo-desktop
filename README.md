<p align="center">
  <a href="https://cryzo.dev">
    <img src=".github/assets/cryzo-desktop.svg" width="80" height="80" alt="Cryzo logo">
  </a>
</p>
<p align="center"><strong>The coding agent that puts your app online.</strong></p>
<p align="center">
  <a href="https://cryzo.dev">Website</a> ·
  <a href="https://github.com/jlois552-ui/cryzo-desktop/releases/latest">Download</a> ·
  <a href="https://github.com/jlois552-ui/cryzo-desktop/issues">Issues</a> ·
  <a href="LICENSE">Apache 2.0</a>
</p>

---

Describe what you want. Cryzo plans it with you, makes the changes you approve, tests it like a person
would, and publishes it privately in one step. It runs on your own computer, starts free with no API
key, and works with the ChatGPT or Claude plan you already pay for.

### Download

| Platform | |
| --- | --- |
| macOS (Apple silicon and Intel) | [Cryzo-Desktop-macOS.dmg](https://github.com/jlois552-ui/cryzo-desktop/releases/latest/download/Cryzo-Desktop-macOS.dmg), signed and notarized |
| Linux x64 (Ubuntu, Debian) | [Cryzo-Desktop-Linux-x64.deb](https://github.com/jlois552-ui/cryzo-desktop/releases/latest/download/Cryzo-Desktop-Linux-x64.deb) |
| Linux x64 (other) | [Cryzo-Desktop-Linux-x64.AppImage](https://github.com/jlois552-ui/cryzo-desktop/releases/latest/download/Cryzo-Desktop-Linux-x64.AppImage) |
| Windows | [Microsoft Store](https://apps.microsoft.com/detail/9nvpj3n54dbw) |

Open it, sign in with Google for the free models, and pick a project folder.

### What it does

- **Plans with you.** Plan mode reads your code, asks about the choices that matter in a card you click,
  then shows the plan. Choose *Start building* and it carries it out.
- **Asks first, or doesn't.** Every file change and command waits for your OK. Turn on Full access for a
  project and it just works, like ChatGPT's desktop app.
- **Publishes apps.** A new web app starts from Cryzo's template (site, API, database and sign-in) and goes
  live at its own address, private until you share it.
- **Tests like a person.** It opens your app in the built-in browser, clicks through it, reads the errors and
  fixes them.
- **Uses your computer.** When you ask, it drives your other apps through their accessibility text, with a
  Stop button always on screen.
- **Follows you to your phone.** Pair once in Settings → Remote control, then start, steer and approve work
  from any browser.
- **Brings your history.** Import your Claude Code and Codex chats and pick up where you left off.

### Models

| | |
| --- | --- |
| **Cryzo Free** | DeepSeek and Qwen, 25 messages a month (5 a day). No API key. |
| **Cryzo plans** (from $20/month) | Every model, including Claude, GPT, Gemini and Kimi. Credits are spent by what each message costs. |
| **Your own plan or keys** | Sign in with ChatGPT or Claude, or add an API key. Cryzo doesn't charge for these. |

### Build from source

See the [desktop quickstart](native/README.md#run). Cryzo combines a [Rust engine](native/engine), a
[Tauri desktop host](packages/desktop-tauri/src-tauri) and a TypeScript interface adapted from
[OpenCode](https://github.com/anomalyco/opencode).

### Privacy

Your files stay on your computer; the model you choose sees your prompts and the files the agent reads
for them. Keys and sign-ins live in your system's credential store. If you sign in to Cryzo, your chats are
stored on our servers so they show up on all your computers. They can include parts of your files, and you can
turn chat sync off in Settings. Usage analytics never include your messages, code, file names or links, and you
can turn them off too. See the [privacy policy](https://cryzo.dev/privacy) and [SECURITY.md](SECURITY.md) to
report a problem.

### License

[Apache License 2.0](LICENSE). Built on [OpenCode](https://github.com/anomalyco/opencode), whose MIT
notice is kept in [NOTICE](NOTICE).
