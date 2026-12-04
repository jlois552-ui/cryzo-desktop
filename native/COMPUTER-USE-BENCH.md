# Desktop computer-use benchmarks

## Cryzo vs Vercel agent-desktop vs Codex, 20 tasks (2026-12-04)

Every lane used the same model, GPT-6.1 Sol, the same 20 tasks, and the same independent checks.
Each check reads the real end state: file contents, what the local web server received, registry
values, or the image's size. Ten tasks are adapted from WindowsAgentArena, OSWorld and WebArena;
`source` in `tasks.ts` names the original. The other ten are Cryzo's own set.

Rerun everything with one command (about two hours, and the PC is in use the whole time):

```powershell
bun run bench:computer-use --vercel C:	oolsgent-desktop.exe
```

| | Cryzo app | Codex + Cryzo tools | Codex + Vercel agent-desktop |
|---|---|---|---|
| Passed | **40/40 (100%)** | **20/20 (100%)** | 14/20 (70%) |
| Median time, passed runs | **30.3 s** | 44.7 s | 101.2 s |
| p95 time | **80.7 s** | 133 s | 206.4 s |
| Tool calls per run | **5.0** | 7.1 | 25.4 |
| Calls per human step | **0.81** | 1.11 | 4.18 |
| Tokens per run | **57,713** | 305,725 | 988,166 |
| Cost per run | **$0.027** | $0.092 | $0.223 |

- **The backend comparison:** the Codex + Cryzo tools and Codex + Vercel agent-desktop lanes ran
  the same agent (Codex CLI 0.169.1, read-only, the user's other MCP servers turned off, its own
  computer use off). Only the desktop-control MCP server differed. With Cryzo's server, Codex
  passed every task at less than half the median time, with a quarter of the tool calls, a third
  of the tokens, and 41% of the cost.
- **The Cryzo app lane** is the product as users run it: Cryzo's engine and agent with the same
  model. Its prompt is much smaller than Codex's, which is most of the token difference against
  the Codex lanes.
- **Where Vercel's lane failed:** it never submitted the form (browser-form). It never saved the
  download (browser-download). It never saved the copied code (cross-app). It left the file named
  `report.txt` (explorer-rename) and deleted nothing (explorer-delete). The prices page it opened
  was blank (browser-cheapest). It also ran one shell command, in paint-resize.
- **Cost** is tokens × GPT-6.1 Sol's price: $2 per million input tokens, $0.10 cached, $10 output.
  Reasoning tokens count as output, and cache reads count as input, the way the provider bills
  them.

| Task | Cryzo app | Codex + Cryzo tools | Codex + Vercel agent-desktop |
|---|---|---|---|
| calculator | 2/2, 30.1 s | 1/1, 35.7 s | 1/1, 127.3 s |
| notepad-new | 2/2, 37.1 s | 1/1, 41.2 s | 1/1, 90.2 s |
| notepad-edit | 2/2, 15 s | 1/1, 102 s | 1/1, 61.2 s |
| explorer | 2/2, 39.1 s | 1/1, 44.7 s | 1/1, 190.8 s |
| settings | 2/2, 30.3 s | 1/1, 24.6 s | 1/1, 64.5 s |
| browser-table | 2/2, 7 s | 1/1, 129 s | 1/1, 31.7 s |
| browser-form | 2/2, 24.1 s | 1/1, 22.9 s | **0/1** |
| browser-download | 2/2, 10 s | 1/1, 81.1 s | **0/1** |
| cross-app | 2/2, 38.1 s | 1/1, 43.5 s | **0/1** |
| notepad-replace | 2/2, 23.1 s | 1/1, 82.6 s | 1/1, 174.1 s |
| explorer-rename | 2/2, 24.8 s | 1/1, 24.1 s | **0/1** |
| explorer-delete | 2/2, 19.9 s | 1/1, 49.3 s | **0/1** |
| explorer-size | 2/2, 17 s | 1/1, 26.7 s | 1/1, 123.2 s |
| settings-dark | 2/2, 39.6 s | 1/1, 50.1 s | 1/1, 101.2 s |
| settings-ram | 2/2, 15.1 s | 1/1, 26.1 s | 1/1, 63.5 s |
| calculator-convert | 2/2, 22.1 s | 1/1, 38.5 s | 1/1, 96.6 s |
| paint-resize | 2/2, 42.2 s | 1/1, 80 s | 1/1, 135.5 s |
| vscode-edit | 2/2, 60.2 s | 1/1, 136.1 s | 1/1, 110.9 s |
| browser-cheapest | 2/2, 6 s | 1/1, 126.2 s | **0/1** |
| notepad-to-form | 2/2, 31.1 s | 1/1, 133 s | 1/1, 206.4 s |

### Codex's built-in computer use is not in the table

Codex's own computer use (the `computer_use` feature, the one ChatGPT's Work mode runs) didn't
connect when `codex exec` ran headless. In 18 of 20 tasks it reported that "the desktop tools timed
out" and stopped. The 2 tasks that passed (calculator, calculator-convert) were answered from the
model's own arithmetic, not through the app. That measures a headless setup problem, not computer
use, so the lane is left out. Measuring ChatGPT's computer use fairly takes the desktop app, with
Computer use set to "Any app" and each benchmark app pre-allowed. That's `external.ts`, below.

### Caveats

- One Windows 11 Home PC with 8 GB of RAM. Lanes ran one after another, never at the same time.
- The Cryzo app lane ran each task twice and the Codex lanes once each, so pass^k compares 2 runs
  with 1.
- Three Codex + Cryzo tools tasks (vscode-edit, browser-cheapest, notepad-to-form) hit the
  ChatGPT plan's usage limit before they started. They were rerun after the limit reset; Codex
  never reached the task, so the first attempt says nothing about computer use.
- The tasks are adapted, and the checks rewritten for this PC. These scores are not comparable
  with OSWorld or WindowsAgentArena leaderboard numbers.

## Vercel Labs desktop-control face-off

Use the [agent-desktop v1.3.1 release](https://github.com/vercel-labs/agent-desktop/releases/tag/v1.3.1). Check the Windows archive against the release's `checksums.txt` before extracting it. Run the following from the repository root after putting the MinGW compiler on PATH on Windows, or use the installed MSVC toolchain.

```powershell
cargo build --manifest-path native/Cargo.toml --locked -p cryzo-desktop-control --bin cryzo-desktop-mcp
bun native/desktop-control/eval/faceoff.ts --agent-desktop C:/tools/agent-desktop.exe --runs 5
```

The scripted phase creates two temporary windows with identical button labels. The window's own click counter verifies delivery. The runner records observation, lookup, and action time separately, then checks whether the pointer or foreground window changed. Vercel's default and headed modes have separate rows. Each run writes the executable hashes, raw observations, and a Markdown report to the printed temporary directory.

### Ticket transfer workflow

The long-form scripted run reads one native window, copies the ticket ID and two lines of notes to a matching form, marks it reviewed, and saves a draft. An identical decoy form detects writes to the wrong window. The grader requires the exact text, the checked box, and exactly one saved record. Each backend takes the same nine tool calls through a persistent MCP connection. Use release binaries for this comparison.

```powershell
cargo build --manifest-path native/Cargo.toml --locked --release -p cryzo-desktop-control --bin cryzo-desktop-mcp
bun native/desktop-control/eval/faceoff.ts --workflow --cryzo-mcp native/target/release/cryzo-desktop-mcp.exe --agent-desktop C:/tools/agent-desktop.exe --runs 6
```

The workflow report includes completed and failed trials, timings from the source read through the save acknowledgment, and the count of decoy events. The fixture resets between trials and rotates backend order. The task is scripted so the measurements isolate the desktop-control path.

On November 24, 2026, Cryzo and Vercel's default mode each saved six correct drafts with no decoy changes. Median elapsed times were 3.576 s for Cryzo and 4.046 s for Vercel default. Vercel headed refused physical input on the Notes field in all six trials. Use `--target-foreground` to try the same workflow with the destination initially active.

To compare a Windows polling change against the original build, save the original executable before rebuilding. Pass its path to `--baseline-cryzo-mcp` alongside the workflow command above. This interleaves both Cryzo builds and both Vercel modes. For a Cryzo build with settle profiling, set `$env:CRYZO_DESKTOP_PROFILE_SETTLE = '1'` to log the wait, sleep, and scan times to stderr.

On November 25, 2026, the revised poll schedule reduced Cryzo's median post-action wait from 494 ms to 457 ms across 24 profiled actions per build. The six-trial interleaved workflow measured 3,406 ms for the original Cryzo build, 3,198 ms for the revised build, and 3,189.5 ms for Vercel default. Each saved six exact drafts with zero decoy events. Vercel headed lost element focus before delivering input in all six trials. A separate Cryzo fixture verified that 275 ms delayed validation and save confirmation both appeared in the corresponding action responses.

The follow-up isolated action timing with the same profiling in both Cryzo builds. Moving the Windows cursor animation off the accessibility action's critical path cut the median preview from 220 ms to under 1 ms per action across 24 actions per build. The four action calls together fell from 2,895.5 ms to 2,100 ms at the median, compared with 1,413.5 ms for Vercel default. The same six-trial workflow took 3,151 ms before the change, 2,362 ms after the change, and 3,556.5 ms for Vercel default. Each saved six exact drafts with zero decoy events. Vercel headed lost element focus in all six trials. The revised Cryzo build returned delayed validation and save confirmation at both 275 ms and 350 ms in separate fixture checks. Vercel default was timed with its standard action responses and no optional [post-action selector wait](https://agent-browser.dev/desktop/configuration#post-action-wait-flags).

Use `--outcome-waits` with the same workflow command to have the current Cryzo build check a specific outcome after each action. The baseline and Vercel still use their standard responses. An `act` call can supply `"waitFor": "Draft saved"` to match an exact accessible name in the original window. A complete snapshot line without the element ID or focus suffix can check a more specific state. Cryzo verifies that the outcome is new and unique. An existing or unobserved match produces the normal window update and a note. Omit `waitFor` when the caller needs the window to settle and has no specific outcome in mind.

The six-trial outcome rerun used the same nine calls and save checks. All lanes used a fixture with a visible Draft saved label. The four action calls took a median of 807 ms with Cryzo outcome waits, 2,093.5 ms with the previous Cryzo build, and 1,386.5 ms with Vercel default. Whole-workflow medians were 1,166.5 ms, 2,400.5 ms, and 2,932 ms respectively. Each saved six exact drafts with zero recorded decoy events. Vercel headed lost focus in all six trials. Separate tests caught the 275 ms and 350 ms delayed validation and save messages with both Cryzo wait modes and confirmed that a missing or already-visible outcome falls back without repeating the action.

### Cold Electron app: open Cursor and type into its chat box

On November 25, 2026, Claude Opus took 4 min 19 s to open Cursor and type "hello, Grok" in Cryzo.
- The model answered each step in 1 to 2 s.
- Cryzo's tools took 201 s.
- About half the run went to an older, unfinished request that the model handoff presented as the latest instruction.

These are the same calls against a freshly started Cursor, timed one tool call at a time through `cryzo-desktop-mcp`:

| Step | Previous build | Current build |
|---|---|---|
| Launch | 4.4 s, by AUMID found with a shell; returned only the window title | 8.3 s, by the name "Cursor"; returns the full tree |
| Snapshot | 1.2 s, then 16.7 s; still only `statusbar "Loading"` | 0.34 s |
| Find the chat box (`find "" role edit`) | no match | 0.26 s, `edit "Prompt"` |
| Type "hello, Grok" | — | 0.96 s, verified in the field |
| OCR | blank; the window printed as one colour | 0.41 s, reads the window |

The same six-trial ticket workflow with `--outcome-waits` measured these medians:
- 1,033 ms for this build.
- 2,475 ms for the previous build.
- 2,099 ms for Vercel default.

All three saved six exact drafts with zero decoy events. Vercel headed lost focus in all six trials.

For the model phase, use a dedicated interactive Windows profile with no personal windows or documents. Sign in with ChatGPT there, quit Cryzo so the benchmark owns the model connection, and run the same commands with the model bridge built too.

```powershell
cargo build --manifest-path native/Cargo.toml --locked -p cryzo-engine --example faceoff_model
bun native/desktop-control/eval/faceoff.ts --agent-desktop C:/tools/agent-desktop.exe `
  --runs 5 --isolated-windows --model-bridge native/target/debug/examples/faceoff_model.exe `
  --oauth-db "$env:APPDATA/me.cryzo.desktop/cryzo.sqlite"
```

Both model-driven lanes use GPT-6.1 Sol High on the signed-in account. The driver makes fresh turns with the same tool schema and authorizes actions only in the trial's windows. It measures Calculator, Notepad creation and editing, Explorer, and Settings. Vercel uses headed mode in this phase for physical text input. Browser and OCR tasks are outside the native score. Setup and reset time are excluded. An interrupted or blocked trial stays visible in the native report.

Compare accuracy before timing. Advance Vercel if it matches Cryzo's accuracy with zero wrong-window actions and either reduces median task time by at least 20% or reliably completes a task Cryzo misses. Repeat the deciding cases before choosing a backend. The harness uses each backend independently and preserves the production Cryzo permission settings.

## trycua/cua Cua Driver face-off (2026-11-30)

Cua Driver 0.69.1 (`cua-driver-rs-0.69.1-windows-x86_64-binary.zip`, checked against the release's `checksums.txt`) runs as another lane in the same harness through `cua-driver mcp --direct`. Its window reads skip the screenshot that `get_window_state` attaches by default, so the lane measures its fastest text-only path.

```powershell
bun native/desktop-control/eval/faceoff.ts --workflow --outcome-waits --cryzo-mcp native/target/release/cryzo-desktop-mcp.exe `
  --agent-desktop <agent-desktop.exe> --cua-driver C:/tools/cua-driver/bin/cua-driver.exe --runs 6
```

Six ticket-workflow trials each, with the decoy form in front:

| Backend | Verified | Median | p95 | Decoy events | Took focus |
|---|---:|---:|---:|---:|---:|
| Cryzo (outcome waits) | 6/6 | 852 ms | 891 ms | 0 | 6/6 |
| Cua Driver | 6/6 | 1,521 ms | 1,618 ms | 0 | 0/6 |
| Vercel default | 6/6 | 1,718 ms | 1,735 ms | 0 | not sampled |
| Vercel headed | 0/6 | — | — | 0 | lost focus |

- Cua's reads take 70–90 ms against Cryzo's 44–57 ms. Its check and click take 300–480 ms, against Cryzo's 130–140 ms, which includes waiting for the exact outcome.
- Cua never moved focus or the pointer. Cryzo moved focus to the form in every trial, so a person typing elsewhere would be interrupted. Cua's lead here is background delivery: UIA patterns and posted messages without activating the window.
- In the two-run single-click test, Cryzo's first call took 3.2 s (Cua: 66 ms). Later calls were 33 ms. The cold start was not investigated.
- Cua's single click returns in 37 ms because it does not wait for the window to settle. Cryzo's 536 ms includes the settle wait and the change report.

### Work in the background (2026-11-30)

Settings > Computer use > Work in the background (`"background": true` in the desktop-control settings) is off by default. A per-step probe found that UI Automation's value and invoke patterns activate a classic Win32 control's window. With the option on, Cryzo sends the change straight to the control instead and leaves the window where it is:
- text goes into classic and rich edit boxes with WM_SETTEXT;
- buttons get a posted BM_CLICK;
- check boxes get a posted BM_CLICK, then a check that their state changed.

Anything else, or a control that doesn't respond, falls back to the usual path. Keyboard shortcuts and physical clicks still bring the app to the front, because Windows only delivers them there. Websites never needed the option: the browser tools drive Cryzo's Chrome window over the DevTools protocol, without the mouse or keyboard.

Add `--background` to the workflow command for a `cryzo-background` lane. Six trials each:

| Backend | Verified | Median | p95 | Took focus |
|---|---:|---:|---:|---:|
| Cryzo (outcome waits) | 6/6 | 863 ms | 874 ms | 6/6 |
| Cryzo, background (outcome waits) | 6/6 | 836 ms | 864 ms | 0/6 |
| Cua Driver | 6/6 | 1,512 ms | 1,560 ms | 0/6 |
| Vercel default | 6/6 | 1,774 ms | 1,812 ms | not sampled |

None of the lanes moved the pointer or changed the decoy form.

## Cryzo vs the ChatGPT app (2026-11-21)

The same ten Windows tasks (`native/desktop-control/eval/tasks.ts`), each checked against the real
end state (files, what the local web server received, values read from Windows), not against what
the agent says. Both agents ran with GPT-6.1 Sol: Cryzo through its OpenAI connection, the ChatGPT
desktop app on its default (GPT-6.1 Sol High, Work mode, Full access).

## Cryzo

`bun native/desktop-control/eval/run.ts --model openai:gpt-6.1-sol`

| Task | First run | After fixes |
|---|---|---|
| calculator | pass, 32 s, 4 calls | |
| notepad-new | pass, 40 s, 6 calls | |
| notepad-edit | pass, 21 s, 4 calls | |
| explorer | **fail**: hung, timed out at 300 s | pass 2/2, 28–35 s, 0 errors |
| settings | pass, 20 s, 5 calls | |
| browser-table | pass, 9 s, 1 call | |
| browser-form | lost to a model provider connection error | pass 2/2, 26–40 s |
| browser-download | pass, 8 s, 2 calls | |
| canvas-ocr | pass, 6 s, 1 call | |
| cross-app | pass, 31 s, 1 tool error | pass 2/2, 25–30 s, 0 errors |

All ten tasks pass. Passed tasks average about 21 s, with no screenshots.

## ChatGPT desktop app

Driven by typing each task into the app; approval waits are left out of its times.

- **calculator:** answered 248,171 (the check passes) after about 63 s of work. It reported that
  computer use "couldn't access" Calculator's controls, so it never clicked the buttons, and
  something typed "Calculator" into its own message box.
- **notepad-new:** stopped at its second approval prompt. The run was not completed.
- The other eight were not run.

The app asks for approval each time it uses a new app ("Allow ChatGPT to use Notepad?"), even on
Full access. Cryzo's automation safety check refused to answer those prompts on the user's behalf,
so the rest of the ChatGPT side needs the user at the PC: either answer each prompt, or choose
"Always allow this app" for Calculator, Notepad, File Explorer, Settings and the browser first.
Then start the harness and send each prompt:

```
bun native/desktop-control/eval/external.ts --agent chatgpt
curl "http://127.0.0.1:4799/start?task=explorer"        # the prompt to paste into ChatGPT
curl -X POST "http://127.0.0.1:4799/check?task=explorer" -d '{"answer":"<its reply>","seconds":42}'
curl "http://127.0.0.1:4799/summary"
```

## What the comparison found and fixed

1. **A frozen app froze every tool.** In File Explorer, right after Ctrl+Shift+N, the model typed
   into the `edit "Name"` cell of another file instead of the new folder's rename box. That cell
   reports a writable value, so setting it tried to rename that file in the middle of the new
   folder's rename. Explorer stopped answering for about a minute, and since `windows` asks every
   window (the taskbar is Explorer too), every later call waited on it.
   - Typing into a list row's cell now needs that cell to be the one being edited. Otherwise the
     tool says so in under a second, names the field that is being edited (here
     `edit "New folder"`), and suggests F2.
   - A read-only value is refused the same way, instead of forcing focus onto it.
   - UI Automation now gives up on a provider after 2 s to connect and 8 s per call, rather than
     waiting indefinitely.
2. **`act` with only a role.** Models write `{"role": "document", "action": "type"}` for Notepad's
   text. That failed with "act needs id or name"; a role alone now picks the first element with it.

## Not measured yet

- The ChatGPT side beyond calculator, as above.
- Several runs per task on both sides; this was one run each, plus two re-runs of the fixed tasks.
- Claude and Cryzo's free models on the same tasks.

## Cryzo vs ChatGPT and Cursor, end to end (2026-12-01)

The plan was to time all three desktop apps on the same tasks with the same model: GPT-6.2 Sol, Medium, from a fresh chat for every run. Only Cryzo finished.

| Task | Run 1 | Run 2 | Run 3 | Median | Tool calls |
|---|---|---|---|---|---|
| Open Calculator, work out 847 × 293, type the result in a new Notepad tab without saving | 48.0 s | 32.3 s | 22.8 s | 32.3 s | 2–5 |
| Open Settings > System > About and report the edition, version and build | 17.1 s | 11.7 s | 11.7 s | 11.7 s | 2–3 |

- Every run was correct. Notepad held 248171 after each Calculator run, and each Settings answer (Windows 11 Home, 26H2, build 26300.10075) matched the registry.
- Times run from the prompt to the turn going idle, read from Cryzo's session store (`bench-cryzo.ts` in the session scratchpad). They include the model's thinking; desktop approvals were off.
- **ChatGPT desktop:** the first run stopped on "Allow ChatGPT to use node_repl?". That prompt is the owner's to answer, so it was denied and the ChatGPT lane was skipped. A fair rerun needs the owner to pre-approve node_repl, Calculator, Notepad and Settings.
- **Cursor 3.32.10:** Cursor documents computer use for macOS and Linux workers only, and on this Windows PC the agent's @ menu has no Computer Use entry. Run it on the Mac.
