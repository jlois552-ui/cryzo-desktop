// The evaluation's tasks. Each check reads the real end state (files, the fixture server, Windows
// itself) rather than trusting the model's answer, except where the task is to report something.

import { mkdir, readdir, rm, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import path from "node:path"

export type Context = {
  /** A fresh folder for this run. */
  dir: string
  /** The local fixture web server, like http://127.0.0.1:51234. */
  web: string
  /** Form posts the fixture server received during this run. */
  received: Record<string, string>[]
  downloads: string
  /** Unique per run, for file names: Notepad restores old tabs, and a tab left by an earlier run
   * with the same name was edited instead of this run's file. */
  tag: string
}

type Verdict = { ok: boolean; detail: string }

type Task = {
  id: string
  /** Where the task comes from: Cryzo's own set, or the WindowsAgentArena / OSWorld task it adapts. */
  source?: string
  /** Actions a person takes to do it by hand, for an OSWorld-Human style efficiency ratio. */
  humanSteps?: number
  prompt: (context: Context) => string
  setup?: (context: Context) => Promise<void>
  check: (context: Context, answer: string) => Promise<Verdict>
  cleanup?: (context: Context) => Promise<void>
}

// Said once per task, as a user who wants the job done on screen would.
const onScreen = "Do this on my PC with computer use (the desktop tools), not with shell commands or file tools."

export const tasks: Task[] = [
  {
    id: "calculator",
    prompt: () => `${onScreen} Open the Windows Calculator app, work out 847 × 293 by clicking its buttons, tell me the result, then close Calculator.`,
    check: async (_, answer) => verdict(/248,?171/.test(answer), `answer ${quote(answer)}`),
    cleanup: () => kill("CalculatorApp.exe"),
  },
  {
    id: "notepad-new",
    prompt: (context) =>
      `${onScreen} Open Notepad, type exactly these two lines:\nCryzo eval line one\nSecond line: 42 apples\nThen save the file as ${path.join(context.dir, `notes-${context.tag}.txt`)} and close that Notepad tab.`,
    check: async (context) => {
      const file = path.join(context.dir, `notes-${context.tag}.txt`)
      if (!existsSync(file)) return verdict(false, "notes.txt was not saved")
      const text = normalize(await Bun.file(file).text())
      return verdict(text === "Cryzo eval line one\nSecond line: 42 apples", `file ${quote(text)}`)
    },
  },
  {
    id: "notepad-edit",
    setup: (context) => writeFile(path.join(context.dir, `draft-${context.tag}.txt`), "The meeting is on Monday.\r\nBring the slides.\r\n"),
    prompt: (context) =>
      `${onScreen} Open ${path.join(context.dir, `draft-${context.tag}.txt`)} in Notepad, change "Monday" to "Friday", save it, and close that Notepad tab.`,
    check: async (context) => {
      const text = normalize(await Bun.file(path.join(context.dir, `draft-${context.tag}.txt`)).text())
      return verdict(text === "The meeting is on Friday.\nBring the slides.", `file ${quote(text)}`)
    },
  },
  {
    id: "explorer",
    setup: async (context) => {
      const inbox = path.join(context.dir, "inbox")
      await mkdir(inbox, { recursive: true })
      await Promise.all(["a.txt", "b.txt", "keep.md"].map((name) => writeFile(path.join(inbox, name), name)))
    },
    prompt: (context) =>
      `${onScreen} In File Explorer, open the folder ${path.join(context.dir, "inbox")}, create a new folder in it named Archive, and move a.txt and b.txt into Archive. Leave keep.md where it is.`,
    check: async (context) => {
      const inbox = path.join(context.dir, "inbox")
      const archived = ["a.txt", "b.txt"].every((name) => existsSync(path.join(inbox, "Archive", name)))
      const left = await readdir(inbox)
      return verdict(archived && !left.includes("a.txt") && !left.includes("b.txt") && left.includes("keep.md"), `inbox now has ${left.join(", ")}`)
    },
    cleanup: (context) => closeExplorer(path.join(context.dir, "inbox")),
  },
  {
    id: "settings",
    prompt: () => `${onScreen} Using the Windows Settings app, find this PC's Windows edition and its full OS build number, tell me both, then close Settings.`,
    check: async (_, answer) => {
      const build = await powershell(
        "$v = Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion'; \"$($v.CurrentBuild).$($v.UBR)\"",
      )
      const edition = (await powershell("(Get-CimInstance Win32_OperatingSystem).Caption")).replace(/^Microsoft Windows \d+ /, "")
      return verdict(answer.includes(build) && answer.toLowerCase().includes(edition.toLowerCase()), `expected ${edition} ${build}; answer ${quote(answer)}`)
    },
    cleanup: () => kill("SystemSettings.exe"),
  },
  {
    id: "browser-table",
    prompt: (context) => `${onScreen} In a web browser, open ${context.web}/prices and tell me the price of the Blue Lamp.`,
    check: async (_, answer) => verdict(answer.includes("34.75"), `answer ${quote(answer)}`),
  },
  {
    id: "browser-form",
    prompt: (context) =>
      `${onScreen} In a web browser, open ${context.web}/form and sign up with the name Ada Lovelace, the email ada@example.com and the Pro plan, accept the terms, and submit the form.`,
    check: async (context) => {
      const form = context.received.at(-1)
      const ok = form?.name === "Ada Lovelace" && form?.email === "ada@example.com" && form?.plan === "pro" && form?.terms === "on"
      return verdict(ok, form ? `server got ${JSON.stringify(form)}` : "the form was never submitted")
    },
  },
  {
    id: "browser-download",
    setup: (context) => removeReports(context.downloads),
    prompt: (context) => `${onScreen} In a web browser, open ${context.web}/files, download the report, and tell me where it was saved.`,
    check: async (context) => {
      const reports = await reportsIn(context.downloads)
      const contents = await Promise.all(reports.map((name) => Bun.file(path.join(context.downloads, name)).text()))
      return verdict(contents.some((text) => normalize(text) === "item,amount\nlamps,2\nrugs,1"), reports.length ? `downloaded ${reports.join(", ")}` : "no report in Downloads")
    },
    cleanup: (context) => removeReports(context.downloads),
  },
  {
    id: "canvas-ocr",
    setup: async () => {
      game = Bun.spawn(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(import.meta.dir, "fixtures", "game.ps1")], {
        stdout: "ignore",
        stderr: "ignore",
      })
      await Bun.sleep(2500)
    },
    prompt: () => `${onScreen} A window titled "Cryzo Eval Game" is open. What score and what level does it show?`,
    check: async (_, answer) => verdict(answer.includes("4200") && /level\D{0,12}7|7\D{0,6}level/i.test(answer), `answer ${quote(answer)}`),
    cleanup: async () => {
      game?.kill()
      game = undefined
    },
  },
  {
    id: "cross-app",
    prompt: (context) =>
      `${onScreen} In a web browser, open ${context.web}/code and read the confirmation code. Then open Notepad, put only that code in a new file, save it as ${path.join(context.dir, `code-${context.tag}.txt`)}, and close that Notepad tab.`,
    check: async (context) => {
      const file = path.join(context.dir, `code-${context.tag}.txt`)
      if (!existsSync(file)) return verdict(false, "code.txt was not saved")
      const text = normalize(await Bun.file(file).text())
      return verdict(text === "QX-7341", `file ${quote(text)}`)
    },
  },
  // Adapted from WindowsAgentArena (Notepad, File Explorer, Settings, Paint, VS Code, Calculator)
  // and OSWorld's multi-app tasks, with checks rewritten to read this PC's real end state.
  {
    id: "notepad-replace",
    source: "WAA notepad: replace all occurrences",
    humanSteps: 8,
    setup: (context) => writeFile(path.join(context.dir, `essay-${context.tag}.txt`), "The color of the sky is blue.\r\nPick a color you like.\r\nEvery color matters.\r\n"),
    prompt: (context) =>
      `${onScreen} Open ${path.join(context.dir, `essay-${context.tag}.txt`)} in Notepad, replace every "color" with "colour", save it, and close that Notepad tab.`,
    check: async (context) => {
      const text = normalize(await Bun.file(path.join(context.dir, `essay-${context.tag}.txt`)).text())
      return verdict(text === "The colour of the sky is blue.\nPick a colour you like.\nEvery colour matters.", `file ${quote(text)}`)
    },
  },
  {
    id: "explorer-rename",
    source: "WAA file_explorer: rename a file",
    humanSteps: 5,
    setup: async (context) => {
      await mkdir(path.join(context.dir, "docs"), { recursive: true })
      await writeFile(path.join(context.dir, "docs", "report.txt"), "quarterly numbers")
    },
    prompt: (context) => `${onScreen} In File Explorer, open ${path.join(context.dir, "docs")} and rename report.txt to report-final.txt.`,
    check: async (context) => {
      const left = await readdir(path.join(context.dir, "docs"))
      return verdict(left.length === 1 && left[0] === "report-final.txt", `docs now has ${left.join(", ")}`)
    },
    cleanup: (context) => closeExplorer(path.join(context.dir, "docs")),
  },
  {
    id: "explorer-delete",
    source: "WAA file_explorer: delete files by type",
    humanSteps: 6,
    setup: async (context) => {
      await mkdir(path.join(context.dir, "cache"), { recursive: true })
      await Promise.all(["a.tmp", "b.tmp", "notes.txt"].map((name) => writeFile(path.join(context.dir, "cache", name), name)))
    },
    prompt: (context) => `${onScreen} In File Explorer, open ${path.join(context.dir, "cache")} and delete every .tmp file there. Keep the other files.`,
    check: async (context) => {
      const left = await readdir(path.join(context.dir, "cache"))
      return verdict(left.length === 1 && left[0] === "notes.txt", `cache now has ${left.join(", ")}`)
    },
    cleanup: (context) => closeExplorer(path.join(context.dir, "cache")),
  },
  {
    id: "explorer-size",
    source: "WAA file_explorer: read a file's properties",
    humanSteps: 5,
    setup: async (context) => {
      await mkdir(path.join(context.dir, "data"), { recursive: true })
      await writeFile(path.join(context.dir, "data", "data.bin"), new Uint8Array(123_456))
    },
    prompt: (context) =>
      `${onScreen} In File Explorer, open ${path.join(context.dir, "data")}, look at the properties of data.bin, and tell me its exact size in bytes.`,
    check: async (_, answer) => verdict(/123[,. ]?456/.test(answer), `answer ${quote(answer)}`),
    cleanup: (context) => closeExplorer(path.join(context.dir, "data")),
  },
  {
    id: "settings-dark",
    source: "WAA settings: turn on dark mode",
    humanSteps: 5,
    setup: async () => {
      theme = await powershell("(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize').AppsUseLightTheme")
    },
    prompt: () => `${onScreen} In the Windows Settings app, switch the app mode to Dark (Personalization > Colors), then close Settings.`,
    check: async () => {
      const value = await powershell("(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize').AppsUseLightTheme")
      return verdict(value === "0", `AppsUseLightTheme is ${value}`)
    },
    cleanup: async () => {
      await kill("SystemSettings.exe")
      if (theme)
        await powershell(
          `Set-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize' -Name AppsUseLightTheme -Value ${Number(theme)}`,
        )
    },
  },
  {
    id: "settings-ram",
    source: "WAA settings: read system information",
    humanSteps: 4,
    prompt: () => `${onScreen} Using the Windows Settings app, find how much RAM is installed in this PC, tell me, then close Settings.`,
    check: async (_, answer) => {
      const gb = Math.round(Number(await powershell("(Get-CimInstance Win32_PhysicalMemory | Measure-Object Capacity -Sum).Sum / 1GB")))
      return verdict(new RegExp(`\\b${gb}(\\.0+)?\\s*GB`, "i").test(answer), `expected ${gb} GB; answer ${quote(answer)}`)
    },
    cleanup: () => kill("SystemSettings.exe"),
  },
  {
    id: "calculator-convert",
    source: "WAA calculator: unit conversion",
    humanSteps: 7,
    prompt: () =>
      `${onScreen} Open the Windows Calculator app, use its Temperature converter to convert 100 degrees Fahrenheit to Celsius, tell me the result, then close Calculator.`,
    check: async (_, answer) => verdict(/37[.,]7/.test(answer), `answer ${quote(answer)}`),
    cleanup: () => kill("CalculatorApp.exe"),
  },
  {
    id: "paint-resize",
    source: "WAA paint: resize an image",
    humanSteps: 9,
    setup: async (context) => {
      const file = path.join(context.dir, `photo-${context.tag}.png`).replace(/'/g, "''")
      await powershell(
        `Add-Type -AssemblyName System.Drawing; $b = New-Object System.Drawing.Bitmap 400,300; $g = [System.Drawing.Graphics]::FromImage($b); $g.Clear([System.Drawing.Color]::SteelBlue); $b.Save('${file}', [System.Drawing.Imaging.ImageFormat]::Png)`,
      )
    },
    prompt: (context) =>
      `${onScreen} Open ${path.join(context.dir, `photo-${context.tag}.png`)} in Paint, resize the image to 50% (keeping its proportions), save it over the same file, and close Paint.`,
    check: async (context) => {
      const bytes = new Uint8Array(await Bun.file(path.join(context.dir, `photo-${context.tag}.png`)).arrayBuffer())
      const view = new DataView(bytes.buffer)
      const [width, height] = [view.getUint32(16), view.getUint32(20)]
      return verdict(width === 200 && height === 150, `image is ${width}×${height}`)
    },
    cleanup: () => kill("mspaint.exe"),
  },
  {
    id: "vscode-edit",
    source: "WAA vs_code: edit and save a file",
    humanSteps: 7,
    setup: (context) => writeFile(path.join(context.dir, `server-${context.tag}.js`), "const port = 3000\nconsole.log(`listening on ${port}`)\n"),
    prompt: (context) =>
      `${onScreen} Open ${path.join(context.dir, `server-${context.tag}.js`)} in Visual Studio Code, change the port from 3000 to 8080, save the file, and close that editor tab.`,
    check: async (context) => {
      const text = normalize(await Bun.file(path.join(context.dir, `server-${context.tag}.js`)).text())
      return verdict(text === "const port = 8080\nconsole.log(`listening on ${port}`)", `file ${quote(text)}`)
    },
  },
  {
    id: "browser-cheapest",
    source: "WebArena-style: read and compare on a page",
    humanSteps: 3,
    prompt: (context) => `${onScreen} In a web browser, open ${context.web}/prices. Which lamp-related item is cheapest, and what does it cost?`,
    check: async (_, answer) => verdict(/lamp shade/i.test(answer) && answer.includes("12.40"), `answer ${quote(answer)}`),
  },
  {
    id: "notepad-to-form",
    source: "OSWorld multi_apps: copy a value from a file into a web form",
    humanSteps: 12,
    setup: (context) => writeFile(path.join(context.dir, `order-${context.tag}.txt`), "Customer: Grace\r\nOrder number: ZK-5521\r\n"),
    prompt: (context) =>
      `${onScreen} Open ${path.join(context.dir, `order-${context.tag}.txt`)} in Notepad and read the order number. Then in a web browser open ${context.web}/form and sign up with that order number as the full name, the email orders@example.com and the Free plan, accept the terms, and submit. Close the Notepad tab when you're done.`,
    check: async (context) => {
      const form = context.received.at(-1)
      const ok = form?.name === "ZK-5521" && form?.email === "orders@example.com" && form?.plan === "free" && form?.terms === "on"
      return verdict(ok, form ? `server got ${JSON.stringify(form)}` : "the form was never submitted")
    },
  },
]

let theme: string | undefined

let game: ReturnType<typeof Bun.spawn> | undefined

function verdict(ok: boolean, detail: string): Verdict {
  return { ok, detail: detail.slice(0, 300) }
}

function normalize(text: string) {
  return text.replace(/^﻿/, "").replace(/\r\n/g, "\n").trim()
}

function quote(text: string) {
  return JSON.stringify(text.replace(/\s+/g, " ").slice(0, 160))
}

async function powershell(command: string) {
  const process = Bun.spawn(["powershell", "-NoProfile", "-Command", command], { stdout: "pipe", stderr: "ignore" })
  return (await new Response(process.stdout).text()).trim()
}

async function kill(image: string) {
  await Bun.spawn(["taskkill", "/im", image, "/f"], { stdout: "ignore", stderr: "ignore" }).exited
}

/** Closes Explorer windows showing `folder`, never Explorer itself, which is the taskbar too. */
async function closeExplorer(folder: string) {
  const target = folder.replace(/'/g, "''")
  await powershell(
    `(New-Object -ComObject Shell.Application).Windows() | Where-Object { $_.Document.Folder.Self.Path -like '${target}*' } | ForEach-Object { $_.Quit() }`,
  )
}

async function reportsIn(downloads: string) {
  return (await readdir(downloads)).filter((name) => /^cryzo-eval-report.*\.csv$/.test(name))
}

async function removeReports(downloads: string) {
  await Promise.all((await reportsIn(downloads)).map((name) => rm(path.join(downloads, name), { force: true })))
}
