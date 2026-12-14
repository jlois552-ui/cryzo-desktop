# Security

## What Cryzo protects, and what it doesn't

Cryzo is a desktop coding agent. It reads and changes files in the project you open, runs commands,
drives the built-in browser and, if you turn it on, controls other apps on your computer.

### Approvals are a guardrail, not a sandbox

- **Ask first** (the default) shows a card before the agent writes a file, runs a command, starts a
  dev server, calls an MCP tool or acts on another app. Each approval covers that exact action.
- **Full access** answers those cards for you in one project. It still always asks before:
  - commands that create, deploy, change or delete things in your outside accounts as you, such as
    Netlify, Vercel, Cloudflare (`wrangler deploy`), Firebase, GitHub (`gh repo create`,
    `git push`), cloud CLIs and `npm publish`;
  - reading files that usually hold keys or passwords (`.env` files, `.dev.vars`, `.npmrc`,
    private keys), because their contents would be sent to the model's provider.
- These checks recognize known tools by name. A command that reaches the same service another way
  (a script, `curl`, `cat .env`) is not caught. The agent runs with your user account's
  permissions and is **not isolated** from the rest of your computer. For untrusted code, open the
  project inside a virtual machine or a separate Windows account.

### Where your data goes

- **Your prompts and the files the agent reads** go to the model you picked: Cryzo's gateway for
  Cryzo models, or the provider you connected (OpenAI, Anthropic, Google and others) with your own
  key or plan.
- **Your API keys and sign-ins** stay on this computer in the Windows Credential Manager. Cryzo's own
  model keys stay on Cryzo's gateway and never reach the app.
- **Published apps** are private by default: only you can open them until you make one public.

## Reporting a vulnerability

Please report security problems privately with the **Report a vulnerability** button on this
repository's **Security** tab (GitHub Security Advisories). Don't open a public issue.

Include what you found, how to reproduce it and the Cryzo version (Settings, About). We aim to reply
within 6 business days and will keep you updated until a fix ships.

Out of scope:

- The agent doing something you approved, or anything allowed in Full access other than the two
  cases above.
- What a model provider or an MCP server you installed does with data you sent it.
- Changes you made yourself to Cryzo's configuration files.
