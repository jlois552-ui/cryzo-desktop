//! The preview of the app being built, as in ChatGPT Sites and Cursor: the agent starts the
//! project's dev server (for example `npm run dev`), Cryzo waits until it answers and shows it in
//! the built-in browser pane. One preview runs per project; starting it again replaces it.
//!
//! A dev server never exits, so it can't run through the `shell` tool. Its whole process tree
//! (npm, node, workerd) is tied to a Windows job object that ends with it, and with Cryzo, even
//! after a crash. Nothing is saved, so a preview is never restarted on its own after a restart.
use crate::service::Engine;
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};

const KEPT_LINES: usize = 400;
const READY_WITHIN: Duration = Duration::from_secs(90);

/// Dev servers kept running at once. Each holds hundreds of megabytes, and previews otherwise
/// last until Cryzo quits, so starting another stops the one started longest ago. The agent
/// starts it again when that project needs it.
const MAX_RUNNING: usize = 2;

/// The running previews, by project folder.
#[derive(Default)]
pub struct Previews(Mutex<HashMap<PathBuf, Running>>);

struct Running {
    started: std::time::Instant,
    child: tokio::process::Child,
    log: Arc<Mutex<Log>>,
    #[cfg(windows)]
    _job: Option<job::Job>,
}

#[derive(Default)]
struct Log {
    lines: VecDeque<String>,
    url: Option<String>,
}

impl Drop for Running {
    fn drop(&mut self) {
        // On Unix the server leads its own process group, so npm, node and the bundler it started
        // stop with it.
        #[cfg(unix)]
        if let Some(group) = self.child.id() {
            let _ = std::process::Command::new("kill")
                .args(["-KILL", &format!("-{group}")])
                .status();
        }
        // On Windows the job closes after this and takes the rest of the tree with it.
        let _ = self.child.start_kill();
    }
}

/// The answer to a DevTools Protocol call on the pane's page.
pub type Reply = std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value>> + Send>>;

/// The app's browser pane. The desktop host installs one at startup; the headless engine has
/// none, so previews are only reported and the page tools are unavailable.
pub trait PaneHost: Send + Sync {
    /// Shows `url` in the pane, when the conversation `session` is the one in view.
    fn open(&self, session: &str, url: &str);
    /// Why the page in view never came, where the browser draws no error page of its own (a Mac).
    fn failed(&self) -> Option<String> {
        None
    }
    /// A DevTools Protocol call on the pane's own page, never on Cryzo's interface.
    fn cdp(&self, method: &str, params: Value) -> Reply;
}

impl Previews {
    /// Stops every preview, when the app quits.
    pub fn stop_all(&self) {
        self.0.lock().unwrap().clear();
    }

    fn stop(&self, root: &Path) -> bool {
        self.0.lock().unwrap().remove(root).is_some()
    }

    fn add(&self, root: PathBuf, running: Running) {
        let mut previews = self.0.lock().unwrap();
        while previews.len() >= MAX_RUNNING {
            let Some(oldest) = previews
                .iter()
                .min_by_key(|(_, running)| running.started)
                .map(|(root, _)| root.clone())
            else {
                break;
            };
            previews.remove(&oldest);
        }
        previews.insert(root, running);
    }
}

/// Starts (or restarts) the project's dev server and waits until it answers.
pub async fn start(
    engine: &Engine,
    session: &str,
    root: &Path,
    program: &str,
    args: &[String],
) -> Result<String> {
    engine.previews.stop(root);
    crate::starter::installed(root).await;
    let mut command = crate::tools::command(program, args, root)?;
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    command.process_group(0);
    let mut child = command.spawn()?;
    #[cfg(windows)]
    let job = child
        .raw_handle()
        .and_then(|handle| job::Job::holding(handle).ok());
    let log = Arc::new(Mutex::new(Log::default()));
    if let Some(stdout) = child.stdout.take() {
        tokio::spawn(read(stdout, log.clone()));
    }
    if let Some(stderr) = child.stderr.take() {
        tokio::spawn(read(stderr, log.clone()));
    }
    engine.previews.add(
        root.to_path_buf(),
        Running {
            started: std::time::Instant::now(),
            child,
            log: log.clone(),
            #[cfg(windows)]
            _job: job,
        },
    );
    let deadline = tokio::time::Instant::now() + READY_WITHIN;
    loop {
        tokio::time::sleep(Duration::from_millis(250)).await;
        let exited = {
            let mut previews = engine.previews.0.lock().unwrap();
            let Some(running) = previews.get_mut(root) else {
                bail!("the preview was stopped before it started");
            };
            running.child.try_wait()?.map(|status| status.code())
        };
        if let Some(code) = exited {
            engine.previews.stop(root);
            bail!(
                "the dev server exited ({}) before it was ready. Last output:\n{}",
                code.map_or("no exit code".to_owned(), |code| format!("code {code}")),
                tail(&log, 60)
            );
        }
        let url = log.lock().unwrap().url.clone();
        if let Some(url) = url
            && answers(&url).await
        {
            if let Some(pane) = engine.pane.get() {
                pane.open(session, &url);
            }
            crate::analytics::track(
                engine,
                "browser_preview_used",
                serde_json::json!({
                    "platform": std::env::consts::OS,
                    "version": engine.desktop_version.get(),
                }),
            );
            return Ok(format!(
                "The app is running at {url} and is shown in Cryzo's browser pane.\nRecent output:\n{}",
                tail(&log, 15)
            ));
        }
        if tokio::time::Instant::now() >= deadline {
            bail!(
                "the dev server didn't print a local address within {} seconds. It is still running; check preview_logs. Last output:\n{}",
                READY_WITHIN.as_secs(),
                tail(&log, 40)
            );
        }
    }
}

/// The address and recent output of the project's preview.
pub fn logs(engine: &Engine, root: &Path, lines: usize) -> Result<String> {
    let previews = engine.previews.0.lock().unwrap();
    let running = previews
        .get(root)
        .context("no preview is running for this project; start one with preview")?;
    let url = running.log.lock().unwrap().url.clone();
    Ok(format!(
        "Address: {}\nRecent output:\n{}",
        url.as_deref().unwrap_or("not printed yet"),
        tail(&running.log, lines.clamp(1, KEPT_LINES))
    ))
}

pub fn stop(engine: &Engine, root: &Path) -> String {
    if engine.previews.stop(root) {
        "The preview was stopped.".to_owned()
    } else {
        "No preview was running.".to_owned()
    }
}

/// The pane's page. The session runner checks first that it is the project's preview or a site the
/// user allowed, so the agent can't reach whatever else the user opened in the pane.
fn pane(engine: &Engine) -> Result<Arc<dyn PaneHost>> {
    engine
        .pane
        .get()
        .cloned()
        .context("Cryzo's browser pane is only available in the desktop app")
}

/// The site the project's running preview is on, if one runs.
pub fn preview_site(engine: &Engine, root: &Path) -> Option<String> {
    let url = engine
        .previews
        .0
        .lock()
        .unwrap()
        .get(root)
        .and_then(|running| running.log.lock().unwrap().url.clone())?;
    site(&url).ok()
}

/// The address of the page the pane shows.
pub async fn page_url(engine: &Engine) -> Result<String> {
    let pane = pane(engine)?;
    if let Some(why) = pane.failed() {
        bail!("the page in the browser pane didn't load: {why}");
    }
    let href = evaluate(&*pane, "location.href").await?;
    let href = href.as_str().unwrap_or_default();
    ensure!(
        href.starts_with("http"),
        "the browser pane shows no web page; open one with page_open"
    );
    Ok(href.to_owned())
}

/// The site a web address belongs to, the unit the user allows: its domain without subdomains,
/// like squarespace.com for account.squarespace.com. A country domain with a short second level
/// (example.co.uk) keeps three labels, and an IP address or localhost stays as it is.
pub fn site(url: &str) -> Result<String> {
    let url = url::Url::parse(url).context("not a web address")?;
    ensure!(
        matches!(url.scheme(), "http" | "https"),
        "only http and https pages open in the browser pane"
    );
    let host = url.host_str().context("the address has no host")?;
    if !matches!(url.host(), Some(url::Host::Domain(_))) {
        return Ok(host.to_owned());
    }
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    let labels = host.split('.').collect::<Vec<_>>();
    let country = labels.len() >= 3
        && labels[labels.len() - 1].len() == 2
        && labels[labels.len() - 2].len() <= 3;
    let keep = if country { 3 } else { 2 };
    Ok(labels[labels.len().saturating_sub(keep)..].join("."))
}

/// Opens `url` in the pane of the conversation `session` and waits until the page has loaded (up
/// to 20 seconds; a slow page is read as far as it got).
pub async fn page_open(engine: &Engine, session: &str, url: &str) -> Result<()> {
    let pane = pane(engine)?;
    // The document on screen now is marked, so the one that takes its place is known even at the
    // same address. Without that, a page that never opened passed for the one asked for.
    let _ = evaluate(&*pane, "(window.__cryzoLeft = true, location.href)").await;
    pane.open(session, url);
    // A jump within the page (#prices) keeps its document.
    let jump = url::Url::parse(url)
        .ok()
        .filter(|url| url.fragment().is_some());
    let started = tokio::time::Instant::now();
    let mut stayed = None;
    while started.elapsed() < Duration::from_secs(20) {
        tokio::time::sleep(Duration::from_millis(300)).await;
        if let Some(why) = pane.failed() {
            bail!("couldn't open {url}: {why}");
        }
        // The pane may not exist yet, or still be on the page it showed before. WebKit (macOS,
        // Linux) can also fail a read while a page is still loading, such as a dev server's first
        // compile.
        let Ok(state) = evaluate(
            &*pane,
            "[location.href, document.readyState, !!window.__cryzoLeft]",
        )
        .await
        else {
            continue;
        };
        let href = state[0].as_str().unwrap_or_default();
        // WebView2 shows its own error page when a site can't be reached or its certificate fails.
        if href.starts_with("chrome-error:") {
            return Err(load_error(&*pane, url).await);
        }
        let jumped = jump.as_ref().is_some_and(|url| url.as_str() == href);
        stayed = (state[2] == true && !jumped).then(|| href.to_owned());
        if stayed.is_none() && state[1] == "complete" && href.starts_with("http") {
            return Ok(());
        }
    }
    if let Some(shown) = stayed {
        bail!(
            "{url} didn't open within 20 seconds: the browser pane still shows {shown}. The site may be down or slow, the address may be wrong, or this conversation may not be the one open in Cryzo. Don't say it opened"
        );
    }
    // Only a missing pane means the conversation isn't in view. Any other failure is reported as
    // it is: the page may be on screen, and telling the agent the pane is gone made it give up on
    // a page the user could see.
    let href = evaluate(&*pane, "location.href").await.map_err(|error| {
        if error.to_string().contains("isn't open") {
            anyhow::anyhow!("the browser pane isn't showing, because this conversation isn't open in Cryzo on the computer; use the user's own browser with the desktop tools instead if desktop control is on, otherwise ask them to open this conversation there")
        } else {
            anyhow::anyhow!("{url} may be open in the browser pane, but Cryzo couldn't read the page yet ({error:#}). A dev server's first load can take a while: try page_read again shortly, and don't tell the user the pane is unavailable")
        }
    })?;
    if !href.as_str().is_some_and(|href| href.starts_with("http")) {
        return Err(load_error(&*pane, url).await);
    }
    Ok(())
}

/// Why `url` didn't load, as the browser reported it on its error page, like ChatGPT's browser
/// tool does. The page can still be drawing when it first shows, so its text is read a few times.
async fn load_error(pane: &dyn PaneHost, url: &str) -> anyhow::Error {
    let mut text = String::new();
    for _ in 0..5 {
        text = evaluate(pane, "document.body ? document.body.innerText : ''")
            .await
            .ok()
            .and_then(|text| text.as_str().map(str::to_owned))
            .unwrap_or_default();
        if net_error(&text).is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    match net_error(&text) {
        Some(code) => anyhow::anyhow!("couldn't open {url}. The browser reported: {code}"),
        None => anyhow::anyhow!("couldn't open {url}; the browser showed its error page"),
    }
}

/// The network error code on a browser error page (ERR_NAME_NOT_RESOLVED, or NET::ERR_CERT_DATE_INVALID
/// on a certificate warning), written as Chromium logs it: net::ERR_….
fn net_error(text: &str) -> Option<String> {
    let start = text.find("ERR_")?;
    let code = text[start..]
        .chars()
        .take_while(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || *c == '_')
        .collect::<String>();
    (code.len() > 4).then(|| format!("net::{code}"))
}

async fn evaluate(pane: &dyn PaneHost, expression: &str) -> Result<Value> {
    let reply = pane
        .cdp(
            "Runtime.evaluate",
            json!({"expression":expression,"returnByValue":true,"awaitPromise":true}),
        )
        .await?;
    if let Some(error) = reply.get("exceptionDetails") {
        bail!(
            "the page threw: {}",
            error["exception"]["description"]
                .as_str()
                .or(error["text"].as_str())
                .unwrap_or("an error")
        );
    }
    Ok(reply["result"]["value"].clone())
}

/// Lines a page_read shows, as many as a desktop snapshot by default.
const PAGE_LINES: usize = 250;

/// The pane's page as its accessibility tree, the way browser agents read pages: one line per element
/// that matters (`[e12] button "Sign in" focused`), with IDs page_act takes. Cryzo's Chrome tools
/// read pages through the same code.
pub async fn page_read(engine: &Engine) -> Result<String> {
    let pane = pane(engine)?;
    let tree = pane.cdp("Accessibility.getFullAXTree", json!({})).await?;
    let (mut lines, _) = cryzo_desktop_control::ax::snapshot(
        &tree,
        &mut |backend| format!("e{backend}"),
        PAGE_LINES,
    )?;
    // The page's tree stops at an iframe. Frames on the same site, such as a sign-in dialog, are
    // read by their frame ID and act like the rest of the page; others can't be read from here.
    if let Ok(frames) = pane.cdp("Page.getFrameTree", json!({})).await {
        for (url, frame) in child_frames(&frames["frameTree"]) {
            if lines.len() >= PAGE_LINES {
                break;
            }
            let Ok(tree) = pane
                .cdp("Accessibility.getFullAXTree", json!({"frameId":frame}))
                .await
            else {
                continue;
            };
            let Ok((inner, _)) = cryzo_desktop_control::ax::snapshot(
                &tree,
                &mut |backend| format!("e{backend}"),
                PAGE_LINES - lines.len(),
            ) else {
                continue;
            };
            if !inner.is_empty() {
                lines.push(format!("  frame {url}:"));
                lines.extend(inner.into_iter().map(|line| format!("  {line}")));
            }
        }
    }
    if lines.len() >= PAGE_LINES {
        lines.push("  … cut off at the line budget; scroll with page_act to read further".into());
    }
    let page = evaluate(&*pane, "[document.title, location.href]").await?;
    Ok(format!(
        "{} ({})\n{}",
        page[0].as_str().unwrap_or_default(),
        page[1].as_str().unwrap_or_default(),
        lines.join("\n")
    ))
}

/// The frames inside a `Page.getFrameTree` frame, at any depth, as (address, frame ID), leaving out
/// empty ones such as about:blank.
fn child_frames(tree: &Value) -> Vec<(String, String)> {
    tree["childFrames"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|child| {
            let url = child["frame"]["url"].as_str().unwrap_or_default();
            let id = child["frame"]["id"].as_str().unwrap_or_default();
            let own = (url.starts_with("http") && !id.is_empty())
                .then(|| (url.to_owned(), id.to_owned()));
            own.into_iter().chain(child_frames(child))
        })
        .collect()
}

/// Acts on element `element` (an ID from page_read) with real input events, as a user would:
/// click it, rest the mouse on it, type text into it, choose an option of a select, press a key on it, or scroll to it.
pub async fn page_act(
    engine: &Engine,
    element: &str,
    action: &str,
    text: Option<&str>,
) -> Result<String> {
    let pane = pane(engine)?;
    let backend = element
        .trim()
        .trim_matches(['[', ']'])
        .strip_prefix('e')
        .and_then(|id| id.parse::<i64>().ok())
        .context("element must be an ID from page_read, like e12")?;
    let node = json!({"backendNodeId":backend});
    pane.cdp("DOM.enable", json!({})).await?;
    let object = pane
        .cdp("DOM.resolveNode", node.clone())
        .await
        .ok()
        .and_then(|reply| reply["object"]["objectId"].as_str().map(str::to_owned))
        .with_context(|| format!("{element} isn't on the page any more; call page_read again"))?;
    let call = |function: &'static str, arguments: Value| {
        pane.cdp(
            "Runtime.callFunctionOn",
            json!({"objectId":object,"functionDeclaration":function,"arguments":arguments,"returnByValue":true}),
        )
    };
    let _ = pane.cdp("DOM.scrollIntoViewIfNeeded", node.clone()).await;
    let acted = async {
        match action {
            "click" => click(&*pane, &node).await?,
            "hover" => {
                let target = box_model(&*pane, &node)
                    .await
                    .with_context(|| format!("{element} has no place on the page"))?;
                animate_cursor(&*pane, target, "hover").await;
                pane.cdp(
                    "Input.dispatchMouseEvent",
                    json!({"type":"mouseMoved","x":target.x,"y":target.y}),
                )
                .await?;
            }
            "type" => {
                let text = text.context("type needs text")?;
                if let Some(target) = box_model(&*pane, &node).await {
                    animate_cursor(&*pane, target, "type").await;
                }
                // Clear the field so the text replaces it, then insert it the way typing would, so
                // page frameworks see normal input events. A label stands for its field, and a
                // wrapper that hands its focus on (code editors) for the one that got it.
                let field = call(
                    "function(){
                        const takes = (e) => !!e && (e.isContentEditable || e.tagName === 'TEXTAREA' || /^(textbox|searchbox|combobox)$/.test(e.getAttribute?.('role')) || (e.tagName === 'INPUT' && !/^(button|submit|reset|image|checkbox|radio|file|range|color)$/.test(e.type)));
                        const named = this.control || (this.nodeType === 3 && this.parentElement?.control) || this;
                        const before = document.activeElement;
                        named.focus?.();
                        const after = document.activeElement;
                        const field = takes(named) ? named : after !== before || named.contains?.(after) ? after : null;
                        if (!takes(field)) return false;
                        if ('value' in field) { field.value = ''; field.dispatchEvent(new Event('input', {bubbles: true})) }
                        else if (field.isContentEditable) field.textContent = '';
                        field.focus();
                        return true }",
                    json!([]),
                )
                .await?;
                ensure!(
                    field["result"]["value"] == json!(true),
                    "{element} doesn't take text, so nothing was typed; pick its text box from page_read"
                );
                pane.cdp("Input.insertText", json!({"text":text})).await?;
            }
            "select" => {
                let text = text.context("select needs the option's text")?;
                if let Some(target) = box_model(&*pane, &node).await {
                    animate_cursor(&*pane, target, "select").await;
                }
                let picked = call(
                "function(v){ const o = [...(this.options || [])].find(o => o.text.trim() === v || o.value === v); if (!o) return false; this.value = o.value; this.dispatchEvent(new Event('input', {bubbles: true})); this.dispatchEvent(new Event('change', {bubbles: true})); return true }",
                json!([{"value":text}]),
            )
            .await?;
                // Most sites draw their own dropdowns instead of a <select>: open it and click the
                // option with that text, as a user would.
                if picked["result"]["value"] != json!(true) {
                    click(&*pane, &node).await?;
                    tokio::time::sleep(Duration::from_millis(300)).await;
                    let option = option_named(&*pane, text)
                        .await?
                        .with_context(|| format!("no option {text:?} in {element}"))?;
                    click(&*pane, &json!({"backendNodeId":option})).await?;
                }
            }
            "press" => {
                let key = text.unwrap_or("Enter");
                let (virtual_key, typed) = match key {
                    "Enter" => (13, "\r"),
                    "Tab" => (9, ""),
                    "Escape" => (27, ""),
                    "Backspace" => (8, ""),
                    "ArrowDown" => (40, ""),
                    "ArrowUp" => (38, ""),
                    _ => {
                        bail!("press supports Enter, Tab, Escape, Backspace, ArrowDown and ArrowUp")
                    }
                };
                if let Some(target) = box_model(&*pane, &node).await {
                    animate_cursor(&*pane, target, "press").await;
                }
                pane.cdp("DOM.focus", node).await?;
                for kind in ["keyDown", "keyUp"] {
                    let typed = if kind == "keyDown" { typed } else { "" };
                    pane.cdp(
                    "Input.dispatchKeyEvent",
                    json!({"type":kind,"key":key,"code":key,"windowsVirtualKeyCode":virtual_key,"text":typed}),
                )
                .await?;
                }
            }
            "scroll_into_view" => {
                if let Some(target) = box_model(&*pane, &node).await {
                    animate_cursor(&*pane, target, "scroll_into_view").await;
                }
            }
            _ => bail!("action must be click, hover, type, select, press or scroll_into_view"),
        }
        anyhow::Ok(())
    };
    // A page that re-renders replaces its elements, and the browser then answers only
    // "The parameter is incorrect."
    acted.await.map_err(|error| {
        if error.to_string().contains("parameter is incorrect") {
            anyhow::anyhow!(
                "{element} changed since page_read; call page_read again for its new ID"
            )
        } else {
            error
        }
    })?;
    tokio::time::sleep(Duration::from_millis(400)).await;
    let url = evaluate(&*pane, "location.href").await?;
    Ok(format!(
        "Done. The page is at {}. Call page_read to see the result.",
        url.as_str().unwrap_or_default()
    ))
}

/// Clicks an element with a real mouse click in its middle. One without a box (zero-sized, behind
/// a menu) still takes a DOM click.
async fn click(pane: &dyn PaneHost, node: &Value) -> Result<()> {
    if let Some(target) = box_model(pane, node).await {
        animate_cursor(pane, target, "click").await;
        for kind in ["mouseMoved", "mousePressed", "mouseReleased"] {
            pane.cdp(
                "Input.dispatchMouseEvent",
                json!({"type":kind,"x":target.x,"y":target.y,"button":"left","clickCount":1}),
            )
            .await?;
        }
        return Ok(());
    }
    let object = pane.cdp("DOM.resolveNode", node.clone()).await?;
    pane.cdp(
        "Runtime.callFunctionOn",
        json!({"objectId":object["object"]["objectId"],"functionDeclaration":"function(){ this.click() }"}),
    )
    .await?;
    Ok(())
}

/// The backend node ID of a visible option, menu item or list item named `text`, as an open
/// dropdown shows it.
async fn option_named(pane: &dyn PaneHost, text: &str) -> Result<Option<i64>> {
    let tree = pane.cdp("Accessibility.getFullAXTree", json!({})).await?;
    let wanted = text.trim().to_lowercase();
    Ok(tree["nodes"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|node| node["ignored"] != json!(true))
        .filter(|node| {
            matches!(
                node["role"]["value"].as_str(),
                Some("option" | "menuitem" | "menuitemradio" | "listitem" | "treeitem")
            )
        })
        .find(|node| {
            node["name"]["value"]
                .as_str()
                .map(|name| name.trim().to_lowercase())
                == Some(wanted.clone())
        })
        .and_then(|node| node["backendDOMNodeId"].as_i64()))
}

#[derive(Clone, Copy, Debug)]
struct ElementBox {
    x: f64,
    y: f64,
    left: f64,
    top: f64,
    width: f64,
    height: f64,
}

/// The content box and center of an element in the page's CSS pixels, where an action lands.
async fn box_model(pane: &dyn PaneHost, node: &Value) -> Option<ElementBox> {
    let model = pane.cdp("DOM.getBoxModel", node.clone()).await.ok()?;
    let quad = model["model"]["content"]
        .as_array()?
        .iter()
        .filter_map(Value::as_f64)
        .collect::<Vec<_>>();
    if quad.len() != 8 {
        return None;
    }
    let left = quad[0].min(quad[2]).min(quad[4]).min(quad[6]);
    let right = quad[0].max(quad[2]).max(quad[4]).max(quad[6]);
    let top = quad[1].min(quad[3]).min(quad[5]).min(quad[7]);
    let bottom = quad[1].max(quad[3]).max(quad[5]).max(quad[7]);
    Some(ElementBox {
        x: (quad[0] + quad[2] + quad[4] + quad[6]) / 4.0,
        y: (quad[1] + quad[3] + quad[5] + quad[7]) / 4.0,
        left,
        top,
        width: (right - left).max(0.0),
        height: (bottom - top).max(0.0),
    })
}

/// Builds a self-contained, CSP-safe Shadow DOM cursor animation expression so the user watches
/// the agent's pointer glide to the target element and click/type/hover inside the built-in pane.
fn cursor_script(target: ElementBox, action: &str) -> String {
    let label = match action {
        "click" => "Clicking",
        "hover" => "Hovering",
        "type" => "Typing",
        "select" => "Selecting",
        "press" => "Pressing",
        "scroll_into_view" => "Scrolling",
        _ => "Working",
    };
    let pulse = matches!(action, "click" | "select" | "type");
    let payload = json!({
        "x": target.x,
        "y": target.y,
        "left": target.left,
        "top": target.top,
        "width": target.width,
        "height": target.height,
        "label": label,
        "pulse": pulse,
    });
    format!(
        r##"(async () => {{
  const d = {payload};
  if (!document.documentElement) return;
  let s = window.__cryzoAgentCursor;
  if (!s || !s.host || !s.host.isConnected) {{
    const host = document.createElement("div");
    host.id = "__cryzo-agent-cursor";
    host.setAttribute("aria-hidden", "true");
    Object.assign(host.style, {{
      position: "fixed",
      inset: "0",
      pointerEvents: "none",
      zIndex: "2147483647",
      overflow: "hidden",
      opacity: "0",
      transition: "opacity 220ms ease"
    }});
    const root = host.attachShadow({{ mode: "closed" }});

    const box = document.createElement("div");
    Object.assign(box.style, {{
      position: "fixed",
      left: "0",
      top: "0",
      width: "0",
      height: "0",
      borderRadius: "6px",
      border: "1.5px solid rgba(59, 130, 246, 0.55)",
      background: "rgba(59, 130, 246, 0.08)",
      boxSizing: "border-box",
      opacity: "0",
      transition: "opacity 180ms ease, left 180ms ease, top 180ms ease, width 180ms ease, height 180ms ease"
    }});

    const ripple = document.createElement("div");
    Object.assign(ripple.style, {{
      position: "fixed",
      left: "0",
      top: "0",
      width: "28px",
      height: "28px",
      marginLeft: "-14px",
      marginTop: "-14px",
      borderRadius: "9999px",
      border: "2px solid rgba(59, 130, 246, 0.85)",
      background: "rgba(59, 130, 246, 0.16)",
      boxSizing: "border-box",
      opacity: "0",
      transform: "scale(0.3)"
    }});

    const pointer = document.createElement("div");
    Object.assign(pointer.style, {{
      position: "fixed",
      left: "0",
      top: "0",
      willChange: "transform",
      filter: "drop-shadow(0 2px 6px rgba(0, 0, 0, 0.28))"
    }});

    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("width", "22");
    svg.setAttribute("height", "22");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.style.display = "block";
    svg.style.marginLeft = "-4px";
    svg.style.marginTop = "-3px";
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", "M4.5 3.5L19 11.2L12.4 13.1L9.6 19.6L4.5 3.5Z");
    path.setAttribute("fill", "#111827");
    path.setAttribute("stroke", "#ffffff");
    path.setAttribute("stroke-width", "1.7");
    path.setAttribute("stroke-linejoin", "round");
    svg.appendChild(path);

    const pill = document.createElement("div");
    Object.assign(pill.style, {{
      position: "absolute",
      left: "16px",
      top: "17px",
      padding: "2px 7px",
      borderRadius: "9999px",
      background: "rgba(17, 24, 39, 0.88)",
      color: "#ffffff",
      fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif",
      fontSize: "11px",
      fontWeight: "500",
      lineHeight: "15px",
      letterSpacing: "0.01em",
      whiteSpace: "nowrap",
      boxShadow: "0 2px 6px rgba(0, 0, 0, 0.2)"
    }});

    pointer.appendChild(svg);
    pointer.appendChild(pill);
    root.appendChild(box);
    root.appendChild(ripple);
    root.appendChild(pointer);
    document.documentElement.appendChild(host);

    const startX = Math.round(Math.max(40, (window.innerWidth || 800) * 0.65));
    const startY = Math.round(Math.max(40, (window.innerHeight || 600) * 0.65));
    pointer.style.transform = `translate3d(${{startX}}px, ${{startY}}px, 0)`;
    s = {{ host, box, ripple, pointer, svg, pill, x: startX, y: startY, hideTimer: null }};
    window.__cryzoAgentCursor = s;
  }}

  if (s.hideTimer) clearTimeout(s.hideTimer);
  s.host.style.opacity = "1";
  s.pill.textContent = d.label;

  if (d.width > 0 && d.height > 0) {{
    s.box.style.left = `${{d.left - 2}}px`;
    s.box.style.top = `${{d.top - 2}}px`;
    s.box.style.width = `${{d.width + 4}}px`;
    s.box.style.height = `${{d.height + 4}}px`;
    s.box.style.opacity = "1";
  }} else {{
    s.box.style.opacity = "0";
  }}

  const fromX = s.x;
  const fromY = s.y;
  const dist = Math.hypot(d.x - fromX, d.y - fromY);
  const duration = Math.round(Math.max(150, Math.min(340, dist * 0.55)));
  const from = `translate3d(${{fromX}}px, ${{fromY}}px, 0)`;
  const to = `translate3d(${{d.x}}px, ${{d.y}}px, 0)`;

  if (typeof s.pointer.animate === "function") {{
    const anim = s.pointer.animate([{{ transform: from }}, {{ transform: to }}], {{
      duration,
      easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      fill: "forwards"
    }});
    await anim.finished.catch(() => undefined);
    s.pointer.style.transform = to;
    anim.cancel();
  }} else {{
    s.pointer.style.transform = to;
  }}

  s.x = d.x;
  s.y = d.y;

  if (d.pulse && typeof s.ripple.animate === "function") {{
    s.ripple.style.left = `${{d.x}}px`;
    s.ripple.style.top = `${{d.y}}px`;
    s.ripple.animate(
      [
        {{ opacity: 0.9, transform: "scale(0.35)" }},
        {{ opacity: 0, transform: "scale(2.1)" }}
      ],
      {{ duration: 360, easing: "cubic-bezier(0.16, 1, 0.3, 1)" }}
    );
    s.svg.animate(
      [
        {{ transform: "scale(1)" }},
        {{ transform: "scale(0.84)" }},
        {{ transform: "scale(1)" }}
      ],
      {{ duration: 180, easing: "ease-out" }}
    );
  }}

  s.hideTimer = setTimeout(() => {{
    s.host.style.opacity = "0";
    s.box.style.opacity = "0";
  }}, 3500);
  return true;
}})()"##
    )
}

/// Glides the visible agent cursor to `target` before an action fires. Purely visual, so any error
/// (for instance on a page mid-navigation) is ignored and never blocks the real interaction.
async fn animate_cursor(pane: &dyn PaneHost, target: ElementBox, action: &str) {
    let _ = evaluate(pane, &cursor_script(target, action)).await;
}

/// The pane's page as the user sees it, as tool content: a line of text and the picture as a
/// `Tool.FileContent` data URL. JPEG keeps it small; the model reads the page with page_read first.
pub async fn page_screenshot(engine: &Engine) -> Result<Value> {
    let pane = pane(engine)?;
    let address = evaluate(&*pane, "location.href").await?;
    let shot = pane
        .cdp(
            "Page.captureScreenshot",
            json!({"format":"jpeg","quality":70}),
        )
        .await?;
    let data = shot["data"]
        .as_str()
        .context("the browser pane returned no screenshot")?;
    ensure!(data.len() <= 3_000_000, "the screenshot is too large");
    Ok(json!([
        {"type":"text","text":format!("Screenshot of {} as it shows in Cryzo's browser pane.", address.as_str().unwrap_or_default())},
        {"type":"file","uri":format!("data:image/jpeg;base64,{data}"),"mime":"image/jpeg","name":"page.jpg"},
    ]))
}

/// Errors the pane's page reported (uncaught errors, rejected promises, console.error),
/// collected by the pane's page script since the page loaded.
pub async fn page_errors(engine: &Engine) -> Result<String> {
    let pane = pane(engine)?;
    let errors = evaluate(&*pane, "JSON.stringify(window.__cryzoErrors || [])").await?;
    let errors: Vec<String> = serde_json::from_str(errors.as_str().unwrap_or("[]"))?;
    Ok(if errors.is_empty() {
        "No errors since the page loaded.".to_owned()
    } else {
        errors.join("\n")
    })
}

async fn read(stream: impl AsyncRead + Unpin, log: Arc<Mutex<Log>>) {
    let mut lines = BufReader::new(stream).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let line = plain(&line);
        let mut log = log.lock().unwrap();
        if log.url.is_none() {
            log.url = local_url(&line);
        }
        log.lines.push_back(line);
        if log.lines.len() > KEPT_LINES {
            log.lines.pop_front();
        }
    }
}

fn tail(log: &Mutex<Log>, count: usize) -> String {
    let log = log.lock().unwrap();
    let skip = log.lines.len().saturating_sub(count);
    log.lines
        .iter()
        .skip(skip)
        .cloned()
        .collect::<Vec<_>>()
        .join("\n")
}

/// The first local address in a line of dev server output, like Vite's
/// `Local:   http://localhost:5173/`.
fn local_url(line: &str) -> Option<String> {
    ["http://localhost:", "http://127.0.0.1:", "http://[::1]:"]
        .iter()
        .filter_map(|prefix| line.find(prefix))
        .min()
        .map(|start| {
            let url: String = line[start..]
                .chars()
                .take_while(|char| !char.is_whitespace() && *char != ',' && *char != ')')
                .collect();
            url.trim_end_matches('/').to_owned()
        })
        .filter(|url| {
            url.rsplit(':')
                .next()
                .is_some_and(|port| port.chars().next().is_some_and(|c| c.is_ascii_digit()))
        })
}

/// Whether something accepts connections at the URL's port on this computer.
async fn answers(url: &str) -> bool {
    let Some(port) = url
        .rsplit(':')
        .next()
        .and_then(|rest| rest.split('/').next())
        .and_then(|port| port.parse::<u16>().ok())
    else {
        return false;
    };
    for host in ["127.0.0.1", "[::1]"] {
        let connect = tokio::net::TcpStream::connect(format!("{host}:{port}"));
        if let Ok(Ok(_)) = tokio::time::timeout(Duration::from_millis(500), connect).await {
            return true;
        }
    }
    false
}

/// Output without terminal colour codes.
fn plain(line: &str) -> String {
    let mut text = String::with_capacity(line.len());
    let mut chars = line.chars().peekable();
    while let Some(char) = chars.next() {
        if char == '\u{1b}' {
            if chars.peek() == Some(&'[') {
                chars.next();
                for code in chars.by_ref() {
                    if code.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
            continue;
        }
        text.push(char);
    }
    text
}

#[cfg(windows)]
pub(crate) use job::Job;

#[cfg(windows)]
mod job {
    use std::os::windows::io::RawHandle;
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
        SetInformationJobObject,
    };

    /// A job object that ends every process in it when it closes.
    pub struct Job(HANDLE);

    // The handle is only closed, from whichever thread drops it.
    unsafe impl Send for Job {}

    impl Job {
        pub fn holding(process: RawHandle) -> windows::core::Result<Self> {
            // SAFETY: plain Win32 calls on a new job handle and a live process handle owned by
            // the tokio child; the job handle is closed in Drop.
            unsafe {
                let job = Job(CreateJobObjectW(None, None)?);
                let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
                limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                SetInformationJobObject(
                    job.0,
                    JobObjectExtendedLimitInformation,
                    (&raw const limits).cast(),
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )?;
                AssignProcessToJobObject(job.0, HANDLE(process))?;
                Ok(job)
            }
        }
    }

    impl Drop for Job {
        fn drop(&mut self) {
            // SAFETY: the handle came from CreateJobObjectW and is closed once.
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dev_server_addresses_are_found_in_colored_output() {
        let line = plain(
            "  \u{1b}[32m➜\u{1b}[39m  \u{1b}[1mLocal\u{1b}[22m:   \u{1b}[36mhttp://localhost:\u{1b}[1m5173\u{1b}[22m/\u{1b}[39m",
        );
        assert_eq!(local_url(&line).as_deref(), Some("http://localhost:5173"));
        assert_eq!(
            local_url("ready on http://127.0.0.1:8787, press b").as_deref(),
            Some("http://127.0.0.1:8787")
        );
        assert_eq!(local_url("see https://vite.dev for docs"), None);
        assert_eq!(local_url("http://localhost:abc"), None);
    }

    #[test]
    fn a_failed_load_names_the_browsers_error_code() {
        assert_eq!(
            net_error("Hmmm… can't reach this page\nTry:\nERR_NAME_NOT_RESOLVED\nRefresh")
                .as_deref(),
            Some("net::ERR_NAME_NOT_RESOLVED")
        );
        assert_eq!(
            net_error("Your connection isn't private\nNET::ERR_CERT_DATE_INVALID").as_deref(),
            Some("net::ERR_CERT_DATE_INVALID")
        );
        assert_eq!(net_error("This page isn't working"), None);
    }

    #[test]
    fn frames_are_found_at_any_depth_without_empty_ones() {
        let tree = json!({"frame":{"id":"top","url":"https://account.squarespace.com/"},"childFrames":[
            {"frame":{"id":"f1","url":"https://login.squarespace.com/reauthenticate"},"childFrames":[
                {"frame":{"id":"f2","url":"about:blank"}},
                {"frame":{"id":"f3","url":"https://www.google.com/recaptcha"}},
            ]},
        ]});
        assert_eq!(
            child_frames(&tree),
            [
                (
                    "https://login.squarespace.com/reauthenticate".to_owned(),
                    "f1".to_owned()
                ),
                (
                    "https://www.google.com/recaptcha".to_owned(),
                    "f3".to_owned()
                ),
            ]
        );
    }

    #[test]
    fn a_site_is_allowed_by_its_domain_without_subdomains() {
        for (url, expected) in [
            (
                "https://account.squarespace.com/domains/managed/cryzo.me",
                "squarespace.com",
            ),
            ("https://login.squarespace.com/", "squarespace.com"),
            ("https://cryzo.me", "cryzo.me"),
            ("https://shop.example.co.uk/basket", "example.co.uk"),
            ("http://localhost:5173/", "localhost"),
            ("http://127.0.0.1:8787/", "127.0.0.1"),
            ("https://WWW.Example.COM./", "example.com"),
        ] {
            assert_eq!(site(url).unwrap(), expected, "{url}");
        }
        for url in [
            "file:///C:/Windows/win.ini",
            "javascript:alert(1)",
            "not a url",
        ] {
            assert!(site(url).is_err(), "{url}");
        }
    }

    #[tokio::test]
    async fn starting_a_third_preview_stops_the_oldest() {
        let previews = Previews::default();
        let folder = tempfile::tempdir().unwrap();
        for name in ["first", "second", "third"] {
            let (program, args): (&str, Vec<String>) = if cfg!(windows) {
                ("ping", vec!["-n".into(), "30".into(), "127.0.0.1".into()])
            } else {
                ("sleep", vec!["30".into()])
            };
            let child = crate::tools::command(program, &args, folder.path())
                .unwrap()
                .stdout(Stdio::null())
                .kill_on_drop(true)
                .spawn()
                .unwrap();
            previews.add(
                PathBuf::from(name),
                Running {
                    started: std::time::Instant::now(),
                    child,
                    log: Arc::default(),
                    #[cfg(windows)]
                    _job: None,
                },
            );
            std::thread::sleep(Duration::from_millis(5));
        }
        let mut running: Vec<_> = previews.0.lock().unwrap().keys().cloned().collect();
        running.sort();
        assert_eq!(running, [PathBuf::from("second"), PathBuf::from("third")]);
    }

    #[tokio::test]
    async fn a_port_that_accepts_connections_answers() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        assert!(answers(&format!("http://localhost:{port}")).await);
        drop(listener);
        assert!(!answers(&format!("http://localhost:{port}")).await);
    }

    /// A pane on a page, which does with the next address what the test says.
    struct Pane {
        /// The page's address, whether it was marked, and whether it has loaded.
        page: Mutex<(String, bool, bool)>,
        opens: fn(&mut (String, bool, bool), &str),
    }

    impl PaneHost for Pane {
        fn open(&self, _session: &str, url: &str) {
            (self.opens)(&mut self.page.lock().unwrap(), url);
        }

        fn cdp(&self, _method: &str, params: Value) -> Reply {
            let mut page = self.page.lock().unwrap();
            let expression = params["expression"].as_str().unwrap_or_default();
            if expression.contains("= true") {
                page.1 = true;
            }
            let state = if page.2 { "complete" } else { "loading" };
            let value = if expression.starts_with('[') {
                json!([page.0, state, page.1])
            } else {
                json!(page.0)
            };
            Box::pin(async move { Ok(json!({"result":{"value":value}})) })
        }
    }

    async fn opened(opens: fn(&mut (String, bool, bool), &str), url: &str) -> Result<(), String> {
        let folder = tempfile::tempdir().unwrap();
        let engine = Engine::open(&folder.path().join("cryzo.sqlite")).unwrap();
        engine.install_pane(Arc::new(Pane {
            page: Mutex::new(("http://localhost:3000/".into(), false, true)),
            opens,
        }));
        page_open(&engine, "ses_1", url)
            .await
            .map_err(|error| format!("{error:#}"))
    }

    #[tokio::test(start_paused = true)]
    async fn a_page_that_never_opens_is_not_reported_as_open() {
        // The pane stays on the app: what the agent was told on the Mac was "completed".
        let told = opened(|_, _| {}, "https://developers.usps.com/").await;
        let told = told.unwrap_err();
        assert!(told.contains("didn't open"), "{told}");
        assert!(
            told.contains("still shows http://localhost:3000/"),
            "{told}"
        );
        // Nor is the app's own page, when it wasn't loaded again.
        assert!(opened(|_, _| {}, "http://localhost:3000").await.is_err());
    }

    #[tokio::test(start_paused = true)]
    async fn a_page_is_open_once_a_new_document_has_loaded() {
        let fresh: fn(&mut (String, bool, bool), &str) =
            |page, url| *page = (url.to_owned(), false, true);
        assert_eq!(opened(fresh, "https://www.usps.com/").await, Ok(()));
        // The same address loaded again, a redirect, and a jump within the page.
        assert_eq!(opened(fresh, "http://localhost:3000/").await, Ok(()));
        let redirected = |page: &mut (String, bool, bool), _: &str| {
            *page = ("https://sign-in.example/".into(), false, true)
        };
        assert_eq!(opened(redirected, "https://shop.example/").await, Ok(()));
        let jump = |page: &mut (String, bool, bool), url: &str| page.0 = url.to_owned();
        assert_eq!(opened(jump, "http://localhost:3000/#prices").await, Ok(()));
    }

    #[test]
    fn cursor_script_uses_hidden_shadow_dom_and_action_labels() {
        let target = ElementBox {
            x: 120.5,
            y: 240.0,
            left: 80.0,
            top: 220.0,
            width: 81.0,
            height: 40.0,
        };
        let click = cursor_script(target, "click");
        assert!(click.contains("aria-hidden"));
        assert!(click.contains("pointerEvents: \"none\""));
        assert!(click.contains("attachShadow"));
        assert!(click.contains("\"Clicking\""));
        assert!(click.contains("\"pulse\":true"));

        let hover = cursor_script(target, "hover");
        assert!(hover.contains("\"Hovering\""));
        assert!(hover.contains("\"pulse\":false"));
    }
}
