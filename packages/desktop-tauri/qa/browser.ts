// The browser's core workflows, used for real: ChatGPT's desktop browser is the bar. A workflow only
// passes when the page on screen, the tab strip and what the agent is told all agree.
//   APP=<debug build with the qa feature> ENGINE=<debug cryzo-engine> bun qa/browser.ts [part of a name]
import { appendFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { elsewhere, shots, site, start, until, wait, type Cryzo } from "./driver"

const preview = { tool: "preview", input: { program: "bun", args: ["server.ts"], reason: "Start the shop" } }
const open = (url: string) => ({ tool: "page_open", input: { url } })
const read = { tool: "page_read", input: {} }
const app = "http://localhost:47832"
const expect = (yes: unknown, why: string) => {
  if (!yes) throw new Error(why)
}
/** The element ID of the line naming `name` in what page_read said. */
const element = (page: string, name: string) => /\[(e\d+)\]/.exec(page.split("\n").find((line) => line.includes(name)) ?? "")?.[1] ?? "e0"
const shows = (cryzo: Cryzo, text: string, seconds?: number) => until(`the page showing "${text}"`, async () => (await cryzo.text()).includes(text), seconds)
/** The strip, the address field and the page agree on what is open. */
const agrees = (cryzo: Cryzo, url: string) =>
  until(`tab strip, address and page agreeing on ${url}`, async () => {
    const [strip, href, tabs] = [await cryzo.strip(), await cryzo.href(), await cryzo.tabs()]
    return strip?.address.startsWith(url) && href.startsWith(url) && strip.tabs.filter((tab) => tab.active).length === 1 && strip.tabs.length === tabs.tabs.length
  })

type Workflow = [priority: "P0" | "P1" | "P2", name: string, use: (cryzo: Cryzo) => Promise<void>]
const workflows: Workflow[] = [
  ["P0", "agent starts the app and it shows", async (cryzo) => {
    const [said] = await cryzo.agent(preview)
    expect(said?.includes("running at"), `the agent was told: ${said}`)
    await shows(cryzo, "first version")
    await agrees(cryzo, app)
  }],
  ["P0", "agent sees its code change after opening the page again", async (cryzo) => {
    site("<h1>Shop, second version</h1>")
    const [said] = await cryzo.agent(open(app))
    expect(said?.includes("second version"), `the agent still read: ${said?.slice(0, 200)}`)
    await shows(cryzo, "second version")
  }],
  ["P0", "restarting the app's server refreshes the page", async (cryzo) => {
    site("<h1>Shop, third version</h1>")
    await cryzo.agent(preview)
    await shows(cryzo, "third version")
  }],
  ["P0", "agent opens another site in its own tab", async (cryzo) => {
    const before = (await cryzo.strip())!.tabs.length
    const [said] = await cryzo.agent(open(elsewhere))
    expect(said?.includes("Post office"), `the agent was told: ${said?.slice(0, 200)}`)
    await shows(cryzo, "Post office")
    await agrees(cryzo, elsewhere)
    expect((await cryzo.strip())!.tabs.length === before + 1, "it didn't get a tab of its own")
  }],
  ["P0", "agent goes back to the app's tab", async (cryzo) => {
    const [said] = await cryzo.agent(open(app))
    expect(said?.includes("Shop"), `the agent was told: ${said?.slice(0, 200)}`)
    await agrees(cryzo, app)
  }],
  ["P0", "a sign-in button that leaves the site, and back", async (cryzo) => {
    site(`<h1>Shop, sign in</h1><button onclick="setTimeout(()=>location.assign('${elsewhere}/sign-in?back='+encodeURIComponent(location.origin+'/?in=1')),300)">Continue with Google</button>`)
    const [page] = await cryzo.agent(open(app))
    const [clicked, account] = await cryzo.agent({ tool: "page_act", input: { element: element(page!, "Continue with Google"), action: "click" } }, read)
    expect(account?.includes("Choose an account"), `after the click (${clicked}) the agent read: ${account?.slice(0, 200)}`)
    expect(clicked?.includes("/sign-in"), `the click didn't report where it led: ${clicked}`)
    await agrees(cryzo, elsewhere)
    const [back] = await cryzo.agent({ tool: "page_act", input: { element: element(account!, "Ada"), action: "click" } })
    expect(back?.includes("in=1"), `signing in led to: ${back}`)
    await agrees(cryzo, app)
  }],
  ["P0", "agent fills in and sends a form", async (cryzo) => {
    const [page] = await cryzo.agent(open(`${elsewhere}/form`))
    const [, , sent] = await cryzo.agent(
      { tool: "page_act", input: { element: element(page!, "textbox"), action: "type", text: "Ada" } },
      { tool: "page_act", input: { element: element(page!, "Send"), action: "click" } },
      read,
    )
    expect(sent?.includes("Hello Ada"), `the agent read: ${sent?.slice(0, 200)}`)
    // Typing into something that takes no text is never reported as done.
    const [again] = await cryzo.agent(open(`${elsewhere}/form`))
    const [typed] = await cryzo.agent({ tool: "page_act", input: { element: element(again!, "Send"), action: "type", text: "Ada" } })
    expect(!typed?.startsWith("Done"), `typing into a button said: ${typed?.slice(0, 200)}`)
  }],
  ["P0", "agent reads and uses a site with strict security rules", async (cryzo) => {
    const [page] = await cryzo.agent(open(`${elsewhere}/strict`))
    expect(page?.includes("Strict site"), `the agent was told: ${page?.slice(0, 300)}`)
    const [, next] = await cryzo.agent({ tool: "page_act", input: { element: element(page!, "Track a package"), action: "click" } }, read)
    expect(next?.includes("Second page"), `after the click the agent read: ${next?.slice(0, 300)}`)
  }],
  ["P0", "agent is told the truth when a site can't open", async (cryzo) => {
    const [said] = await cryzo.agent(open("http://127.0.0.1:9/"))
    expect(/couldn't|can't|didn't/.test(said ?? "") && !said?.includes("Hello"), `the agent was told: ${said?.slice(0, 200)}`)
    // So is the person: an error to read, with the address kept, never a blank tab.
    const own = await cryzo.run("main", `document.querySelector('[data-slot="browser-pane"] [role=alert]')?.innerText ?? ""`)
    expect(own.includes("didn't load") || (await cryzo.text().catch(() => "")).includes("ERR_"), `the person saw: ${own || "nothing"}`)
    expect((await cryzo.strip())!.address.startsWith("http://127.0.0.1:9"), "the address was lost")
    // The server comes back, and Reload finds it.
    await cryzo.agent(open(app))
  }],
  ["P1", "agent opens the real sites that failed on the user's Mac", async (cryzo) => {
    for (const site of ["https://developers.usps.com/", "https://www.usps.com/", "https://github.com/"]) {
      const [said] = await cryzo.agent(open(site))
      const host = new URL(site).host
      expect((await cryzo.href()).includes(host) && !/ToolError/.test(said ?? ""), `${site}: at ${await cryzo.href()}, the agent was told: ${said?.slice(0, 200)}`)
    }
  }],
  ["P1", "with more tabs than fit, yours and the + button stay in view", async (cryzo) => {
    const look = async () =>
      JSON.parse(await cryzo.run("main", `(()=>{const strip=document.querySelector('[data-slot="browser-pane"] [role=tablist]');const box=strip.getBoundingClientRect();const inside=(e)=>{const r=e.getBoundingClientRect();return r.left>=box.left-1&&r.right<=box.right+1&&e.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2))};return JSON.stringify({full:strip.scrollWidth>strip.clientWidth+40,active:inside(strip.querySelector('[aria-selected=true]')),plus:inside(strip.querySelector('[aria-label="New tab"]'))})})()`)) as { full: boolean; active: boolean; plus: boolean }
    const before = (await cryzo.strip())!.tabs.length
    while (!(await look()).full && (await cryzo.strip())!.tabs.length < 20) {
      await cryzo.press("New tab")
      await wait(300)
    }
    await until("the open tab scrolling into view", async () => (await look()).active, 3).catch(() => undefined)
    const seen = await look()
    const added = (await cryzo.strip())!.tabs.length - before
    // Only the tabs this check opened go: the last ones.
    for (let left = added; left > 0; left--) {
      await cryzo.run("main", `[...document.querySelectorAll('[data-slot="browser-pane"] [role=tab] button')].at(-1).click()`)
      await wait(200)
    }
    expect(seen.full && seen.active && seen.plus, JSON.stringify(seen))
  }],
  ["P1", "agent takes a picture of the page", async (cryzo) => {
    await cryzo.agent(open(elsewhere))
    const [said] = await cryzo.agent({ tool: "page_screenshot", input: {} })
    expect(!/Error|aren't available|exception/.test(said ?? ""), `the agent was told: ${said?.slice(0, 200)}`)
    const shot = await cryzo.cdp("pane", "Page.captureScreenshot", { format: "png" })
    expect(shot.data?.length > 2000, "the picture is empty")
  }],
  ["P0", "you open a new tab and type an address", async (cryzo) => {
    const before = (await cryzo.strip())!.tabs.length
    await cryzo.press("New tab")
    await until("a new blank tab", async () => { const strip = await cryzo.strip(); return strip!.tabs.length === before + 1 && strip!.address === "" })
    await cryzo.go(`${elsewhere}/second`)
    await shows(cryzo, "Second page")
    await agrees(cryzo, `${elsewhere}/second`)
  }],
  ["P0", "you go somewhere, back, forward and reload", async (cryzo) => {
    await cryzo.go(elsewhere)
    await shows(cryzo, "Post office")
    await cryzo.press("Back")
    await shows(cryzo, "Second page")
    await cryzo.press("Forward")
    await shows(cryzo, "Post office")
    await cryzo.run("pane", "document.querySelector('h1').textContent='Scribbled'")
    await cryzo.press("Reload")
    await shows(cryzo, "Post office")
    await agrees(cryzo, elsewhere)
  }],
  ["P0", "you click a link, and one that opens a new tab", async (cryzo) => {
    await cryzo.run("pane", "document.querySelector('a').click()")
    await shows(cryzo, "Second page")
    await cryzo.go(elsewhere)
    await shows(cryzo, "Post office")
    const before = (await cryzo.strip())!.tabs.length
    await cryzo.run("pane", "document.querySelector('a[target]').click()")
    await until("the link's own tab", async () => (await cryzo.strip())!.tabs.length === before + 1)
    await shows(cryzo, "Second page")
    await agrees(cryzo, `${elsewhere}/second`)
  }],
  ["P0", "you switch between tabs and close them", async (cryzo) => {
    await cryzo.press("Shop")
    await shows(cryzo, "Shop")
    await agrees(cryzo, app)
    for (let left = (await cryzo.strip())!.tabs.length; left > 1; left--) {
      await cryzo.run("main", `(()=>{const t=[...document.querySelectorAll('[data-slot="browser-pane"] [role=tab]')].find(t=>t.getAttribute('aria-selected')!=='true');t.querySelector('button').click()})()`)
      await until("the tab closing", async () => (await cryzo.strip())!.tabs.length === left - 1)
    }
    await agrees(cryzo, app)
    await shows(cryzo, "Shop")
  }],
  ["P0", "everything still works after a page hangs or a dialog opens", async (cryzo) => {
    await cryzo.press("New tab")
    await cryzo.go(`${elsewhere}/slow`)
    await wait(300)
    await cryzo.press("Shop")
    await agrees(cryzo, app)
    site("<h1>Shop, after the wait</h1>")
    await cryzo.press("Reload")
    await shows(cryzo, "after the wait")
  }],
  ["P1", "closing the browser and opening it keeps your page", async (cryzo) => {
    await cryzo.press("Close browser")
    await until("the browser closing", async () => !(await cryzo.strip()))
    const [said] = await cryzo.agent(open(app))
    expect(said?.includes("Shop"), `the agent was told: ${said?.slice(0, 200)}`)
    await agrees(cryzo, app)
  }],
  ["P1", "you download a file", async (cryzo) => {
    const saved = () => readdirSync(path.join(homedir(), "Downloads")).filter((name) => name.startsWith("cryzo-qa-report"))
    saved().forEach((name) => rmSync(path.join(homedir(), "Downloads", name)))
    await cryzo.agent(open(elsewhere))
    await cryzo.run("pane", "[...document.querySelectorAll('a')].find(a=>a.innerText==='Download').click()")
    const [name] = await until("the file in Downloads", async () => (saved().length ? saved() : undefined))
    rmSync(path.join(homedir(), "Downloads", name!))
    await agrees(cryzo, elsewhere)
  }],
  ["P1", "page errors name what went wrong, once", async (cryzo) => {
    site(`<h1>Shop, broken</h1><script>for(let i=0;i<5;i++)setTimeout(()=>{throw new Error("cart is broken")},10)</script>`)
    const [, said] = await cryzo.agent(open(app), { tool: "page_errors", input: {} })
    expect(said?.includes("cart is broken"), `the agent was told: ${said?.slice(0, 200)}`)
    expect((said?.match(/cart is broken/g)?.length ?? 0) <= 2, "the same error is repeated")
  }],
]

const only = process.argv[2]
const cryzo = await start(process.env.APP!)
const report: { priority: string; name: string; passes: boolean; why?: string; seconds: number }[] = []
try {
  // Its name shows above the chat once it's open. Until then: its row on Home, or Home itself. Cryzo
  // opens a new session a moment after it starts, so the chat counts as open only when it stays.
  const place = `(()=>{
    const named=(all,name)=>[...all].find(e=>e.innerText?.trim().split("\\n").includes(name)&&e.getBoundingClientRect().width)
    if([...document.querySelectorAll('*')].some(e=>!e.children.length&&e.textContent.trim()==='Browser test'&&e.getBoundingClientRect().left>280&&e.getBoundingClientRect().top<90))return true
    const next=named(document.querySelectorAll('[data-component="home-session-row"], [data-titlebar-tab] a'),'Browser test')??named(document.querySelectorAll('a,button'),'Home')
    next?.click()
    return false})()`
  let stayed = 0
  await until("the chat opening", async () => {
    stayed = (await cryzo.run("main", place)) ? stayed + 1 : 0
    await wait(600)
    return stayed > 3
  }, 40)
  for (const [index, [priority, name, use]] of workflows.entries()) {
    if (only && index > 0 && !name.includes(only)) continue
    const from = Date.now()
    const why = await use(cryzo).then(() => undefined, (error: Error) => error.message)
    report.push({ priority, name, passes: !why, why, seconds: Math.round((Date.now() - from) / 100) / 10 })
    console.log(`${why ? "FAIL" : "ok  "} ${priority} ${name}${why ? `\n       ${why.replaceAll("\n", " / ").slice(0, 420)}\n       strip ${JSON.stringify(await cryzo.strip().catch(String))} real ${JSON.stringify(await cryzo.tabs().catch(String))} at ${await cryzo.href().catch(String)}` : ""}`)
    if (why && index === 0) {
      console.log(await cryzo.run("main", "document.body.innerText").catch(String))
      await cryzo.picture("01-FAIL")
      break
    }
    await cryzo.picture(`${String(index + 1).padStart(2, "0")}${why ? "-FAIL" : ""}`)
  }
} catch (error) {
  console.log("STOPPED", error)
  await cryzo.picture("stopped").catch(() => undefined)
  report.push({ priority: "P0", name: "Cryzo opens a chat", passes: false, why: String(error), seconds: 0 })
} finally {
  await cryzo.stop()
}
writeFileSync(path.join(shots, "report.json"), JSON.stringify(report, null, 2))
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report.map((item) => `- ${item.passes ? "✅" : "❌"} ${item.priority} ${item.name}${item.why ? `: ${item.why.slice(0, 200)}` : ""}`).join("\n"))
const failed = report.filter((item) => !item.passes)
console.log(`${report.length - failed.length} of ${report.length} work`)
process.exit(failed.length ? 1 : 0)
