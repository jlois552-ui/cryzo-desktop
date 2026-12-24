//! The browser pane: child webviews (one per tab) inside the main window that show dev servers and
//! other pages, with annotation and an element editor. The page gets no IPC access. The picker
//! reports a pick by starting a navigation to a sentinel URL, which `on_navigation` reads and
//! cancels, then forwards to the renderer as a desktop event.
use serde_json::{Value, json};
use tauri::{Emitter, LogicalPosition, LogicalSize, Manager, WebviewUrl, webview::WebviewBuilder};

const LABEL: &str = "browser";
const SENTINEL: &str = "cryzo-note.invalid";
const PICKER: &str = include_str!("browser-picker.js");

/// Lets the engine show a dev server it started or a site the agent opened: the renderer opens the
/// pane at the URL when that conversation is in view.
pub struct PreviewPane(pub tauri::AppHandle);

impl cryzo_engine::preview::PaneHost for PreviewPane {
    fn open(&self, session: &str, url: &str) {
        #[cfg(target_os = "macos")]
        loads::forget();
        let _ = self.0.emit(
            "cryzo:desktop",
            json!({"_tag":"BrowserOpen","session":session,"url":url}),
        );
    }

    #[cfg(target_os = "macos")]
    fn failed(&self) -> Option<String> {
        loads::failed()
    }

    /// Runs on the pane's own WebView2 through `CallDevToolsProtocolMethod`, so it reaches only
    /// that page: no debugging port is opened, and Cryzo's own interface stays out of reach.
    fn cdp(&self, method: &str, params: Value) -> cryzo_engine::preview::Reply {
        let (sender, answer) = tokio::sync::oneshot::channel::<Result<Value, String>>();
        let started = match pane() {
            Some(webview) => devtools(&webview, method.to_owned(), params.to_string(), sender),
            None => Err("the browser pane isn't open".into()),
        };
        Box::pin(async move {
            started.map_err(anyhow::Error::msg)?;
            let reply = tokio::time::timeout(std::time::Duration::from_secs(20), answer)
                .await
                .map_err(|_| anyhow::anyhow!("the page didn't answer within 20 seconds"))?
                .map_err(|_| anyhow::anyhow!("the browser pane closed"))?;
            reply.map_err(anyhow::Error::msg)
        })
    }
}

#[cfg(windows)]
fn devtools(
    webview: &tauri::Webview,
    method: String,
    params: String,
    sender: tokio::sync::oneshot::Sender<Result<Value, String>>,
) -> Result<(), String> {
    use webview2_com::CallDevToolsProtocolMethodCompletedHandler;
    use windows::core::HSTRING;
    // The completion handler takes the sender; if the call never starts, it is dropped and the
    // caller hears that the pane closed.
    webview
        .with_webview(move |platform| {
            let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(
                move |error, reply: String| {
                    let result = error.map_err(|error| error.message()).and_then(|()| {
                        serde_json::from_str(&reply).map_err(|error| error.to_string())
                    });
                    let _ = sender.send(result);
                    Ok(())
                },
            ));
            // SAFETY: COM calls on the pane's controller, on the thread Tauri runs this closure on.
            unsafe {
                if let Ok(core) = platform.controller().CoreWebView2() {
                    let _ = core.CallDevToolsProtocolMethod(
                        &HSTRING::from(method),
                        &HSTRING::from(params),
                        &handler,
                    );
                }
            }
        })
        .map_err(|error| error.to_string())
}

/// WebKit has no DevTools Protocol, so the calls the page tools make are answered by a script in
/// the page (`webkit-cdp.js`), run through the platform's async JavaScript call.
#[cfg(not(windows))]
fn devtools(
    webview: &tauri::Webview,
    method: String,
    params: String,
    sender: tokio::sync::oneshot::Sender<Result<Value, String>>,
) -> Result<(), String> {
    const SCRIPT: &str = include_str!("webkit-cdp.js");
    let call: Value = serde_json::from_str(&params).map_err(|error| error.to_string())?;
    let run = match method.as_str() {
        "Runtime.evaluate" => format!(
            "async () => ({}\n)",
            call["expression"].as_str().unwrap_or("null")
        ),
        "Runtime.callFunctionOn" => format!(
            "({}\n)",
            call["functionDeclaration"].as_str().unwrap_or("() => null")
        ),
        _ => "null".into(),
    };
    let body = format!(
        "{SCRIPT}
return JSON.stringify(await cryzoCdp({}, {params}, {run}))",
        serde_json::to_string(&method).map_err(|error| error.to_string())?
    );
    #[cfg(target_os = "macos")]
    let jpeg = params.contains("jpeg");
    let finish = Box::new(move |result: Result<String, String>| {
        let _ = sender.send(
            result.and_then(|text| serde_json::from_str(&text).map_err(|error| error.to_string())),
        );
    });
    webview
        .with_webview(move |platform| {
            // The page can't draw itself, so WebKit takes its picture.
            #[cfg(target_os = "macos")]
            if method == "Page.captureScreenshot" {
                return crate::webkit_mac::snapshot(platform.inner(), jpeg, finish);
            }
            #[cfg(target_os = "macos")]
            crate::webkit_mac::call(platform.inner(), &body, finish);
            #[cfg(target_os = "linux")]
            crate::webkit_linux::call(&platform.inner(), &body, finish);
        })
        .map_err(|error| error.to_string())
}

/// The visible page as base64 PNG, which the renderer draws in the page's place while its address
/// suggestions overlap the native page.
async fn screenshot() -> Option<String> {
    let webview = pane()?;
    let (sender, answer) = tokio::sync::oneshot::channel();
    devtools(
        &webview,
        "Page.captureScreenshot".into(),
        json!({"format":"png"}).to_string(),
        sender,
    )
    .ok()?;
    let reply = tokio::time::timeout(std::time::Duration::from_secs(5), answer)
        .await
        .ok()?
        .ok()?
        .ok()?;
    reply["data"].as_str().map(str::to_owned)
}

/// The pane's tabs, each its own child webview, kept from creation: looking a child webview up by
/// label does not find it. Only the active tab is shown; the agent's page tools act on it.
static PANE: std::sync::Mutex<Tabs> = std::sync::Mutex::new(Tabs {
    list: Vec::new(),
    active: None,
});

struct Tabs {
    list: Vec<(String, tauri::Webview)>,
    active: Option<String>,
}

impl Tabs {
    /// Makes `id` the active tab, adding it when new, and returns the tabs to hide.
    fn select(&mut self, id: &str, webview: &tauri::Webview) -> Vec<tauri::Webview> {
        if !self.list.iter().any(|(tab, _)| tab == id) {
            self.list.push((id.to_owned(), webview.clone()));
        }
        self.active = Some(id.to_owned());
        self.list
            .iter()
            .filter(|(tab, _)| tab != id)
            .map(|(_, webview)| webview.clone())
            .collect()
    }

    /// Forgets tab `id`; another tab becomes active only when the renderer shows it.
    fn remove(&mut self, id: &str) -> Option<tauri::Webview> {
        let index = self.list.iter().position(|(tab, _)| tab == id)?;
        if self.active.as_deref() == Some(id) {
            self.active = None;
        }
        Some(self.list.remove(index).1)
    }

    fn get(&self, id: &str) -> Option<tauri::Webview> {
        self.list
            .iter()
            .find(|(tab, _)| tab == id)
            .map(|(_, webview)| webview.clone())
    }
}

#[cfg(feature = "qa")]
pub(crate) async fn answer(
    webview: &tauri::Webview,
    method: &str,
    params: &Value,
) -> Result<Value, String> {
    let (sender, answer) = tokio::sync::oneshot::channel();
    devtools(webview, method.into(), params.to_string(), sender)?;
    tokio::time::timeout(std::time::Duration::from_secs(8), answer)
        .await
        .map_err(|_| "no answer within 8 seconds")?
        .map_err(|_| "the page closed")?
}

#[cfg(feature = "qa")]
pub(crate) fn tabs() -> Value {
    let Ok(tabs) = PANE.try_lock() else {
        return json!({"locked": true});
    };
    json!({"active": tabs.active, "tabs": tabs.list.iter().map(|(id, _)| id).collect::<Vec<_>>()})
}

pub(crate) fn pane() -> Option<tauri::Webview> {
    let tabs = PANE.lock().ok()?;
    tabs.get(tabs.active.as_deref()?)
}

/// The renderer's pane calls, straight from the Tauri bootstrap (see `src/native.ts`).
#[tauri::command]
pub async fn browser_pane(
    app: tauri::AppHandle,
    tag: String,
    payload: Value,
) -> Result<Value, String> {
    let result = match tag.as_str() {
        "BrowserShow" => show(&app, &payload),
        "BrowserHide" => hide(&app, payload["returnFocus"] == true),
        // A still of the page, drawn by the renderer while a menu overlaps the native page.
        "BrowserStill" => Ok(json!({ "screenshot": screenshot().await })),
        _ => call(&app, &tag, &payload),
    };
    result.inspect_err(|error| eprintln!("browser pane: {tag} failed: {error}"))
}

fn hide(app: &tauri::AppHandle, return_focus: bool) -> Result<Value, String> {
    if let Some(webview) = pane() {
        webview.hide().map_err(|error| error.to_string())?;
    }
    if return_focus
        && let Some(shell) = app.get_webview("main")
        && shell.window().is_focused().unwrap_or(false)
    {
        // The previously focused browser webview is hidden. Return keyboard commands to the shell.
        shell.set_focus().map_err(|error| error.to_string())?;
    }
    Ok(Value::Null)
}

/// Shows tab `tab` at `rect` (logical pixels in the main window), creating it on first use, and
/// hides the other tabs.
fn show(app: &tauri::AppHandle, payload: &Value) -> Result<Value, String> {
    let (position, size) = rect(payload)?;
    let id = tab_id(payload)?;
    let url = payload["url"].as_str().map(page).transpose()?;
    let existing = PANE.lock().map_err(|e| e.to_string())?.get(&id);
    let webview = match existing {
        Some(webview) => {
            webview.set_position(position).map_err(|e| e.to_string())?;
            webview.set_size(size).map_err(|e| e.to_string())?;
            if let Some(url) = url {
                navigate(app, &webview, url)?;
            }
            webview
        }
        None => {
            let url = url.unwrap_or(page("about:blank")?);
            let webview = create(app, &id, url.clone(), position, size)?;
            #[cfg(target_os = "macos")]
            loads::watch(app, &webview, &url);
            webview
        }
    };
    let others = PANE
        .lock()
        .map_err(|e| e.to_string())?
        .select(&id, &webview);
    for other in others {
        let _ = other.hide();
    }
    webview.show().map_err(|e| e.to_string())?;
    Ok(Value::Null)
}

/// Goes to `url`. On a Mac a page that doesn't load is noticed here, for WebKit neither says so nor
/// draws an error page: the tab just stayed blank.
fn navigate(
    app: &tauri::AppHandle,
    webview: &tauri::Webview,
    url: tauri::Url,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    loads::watch(app, webview, &url);
    #[cfg(not(target_os = "macos"))]
    let _ = app;
    webview.navigate(url).map_err(|e| e.to_string())
}

fn create(
    app: &tauri::AppHandle,
    id: &str,
    url: tauri::Url,
    position: LogicalPosition<f64>,
    size: LogicalSize<f64>,
) -> Result<tauri::Webview, String> {
    let window = app.get_window("main").ok_or("main window is unavailable")?;
    let notes = app.clone();
    let loads = app.clone();
    let titles = app.clone();
    let popups = app.clone();
    #[cfg(not(windows))]
    let downloads = app.clone();
    let builder = WebviewBuilder::new(format!("{LABEL}-{id}"), WebviewUrl::External(url))
        .initialization_script(PICKER)
        .on_navigation(move |url| {
            if url.host_str() != Some(SENTINEL) {
                return matches!(url.scheme(), "http" | "https" | "about");
            }
            match message(url) {
                Some(Message::Notes(sent)) => {
                    let _ =
                        notes.emit("cryzo:desktop", json!({"_tag":"BrowserNotes","notes":sent}));
                }
                Some(Message::Selection(selection)) => {
                    let _ = notes.emit(
                        "cryzo:desktop",
                        json!({"_tag":"BrowserSelection","selection":selection}),
                    );
                }
                None => {}
            }
            false
        })
        .on_page_load(move |webview, load| {
            // WebView2 also reports the cancelled sentinel navigation; the page stays.
            if load.url().host_str() == Some(SENTINEL) {
                return;
            }
            #[cfg(target_os = "macos")]
            loads::arrived(&tab_of(&webview), load.url());
            let tag = match load.event() {
                tauri::webview::PageLoadEvent::Started => "BrowserLoading",
                tauri::webview::PageLoadEvent::Finished => "BrowserLoaded",
            };
            let _ = loads.emit(
                "cryzo:desktop",
                json!({"_tag":tag,"tab":tab_of(&webview),"url":load.url().as_str()}),
            );
        })
        .on_document_title_changed(move |webview, title| {
            let _ = titles.emit(
                "cryzo:desktop",
                json!({"_tag":"BrowserTitle","tab":tab_of(&webview),"title":title}),
            );
        })
        // Links that open a new window open as a new tab of the pane instead.
        .on_new_window(move |url, _features| {
            if matches!(url.scheme(), "http" | "https") {
                let _ = popups.emit(
                    "cryzo:desktop",
                    json!({"_tag":"BrowserNewTab","url":url.as_str()}),
                );
            }
            tauri::webview::NewWindowResponse::Deny
        });
    // WebView2 saves files and shows it by itself; WebKit drops them unless someone takes them. They
    // go to Downloads under a name that isn't taken, which is where `destination` already points.
    #[cfg(not(windows))]
    let builder = builder.on_download(move |webview, event| {
        #[cfg(target_os = "macos")]
        if matches!(event, tauri::webview::DownloadEvent::Requested { .. }) {
            loads::saved(&tab_of(&webview));
        }
        #[cfg(not(target_os = "macos"))]
        let _ = webview;
        if let tauri::webview::DownloadEvent::Finished { success, .. } = event {
            let _ = downloads.emit(
                "cryzo:desktop",
                json!({"_tag":"BrowserDownloaded","saved":success}),
            );
        }
        true
    });
    window
        .add_child(builder, position, size)
        .map_err(|e| e.to_string())
}

/// Which pages are on their way and which never came, on a Mac.
#[cfg(target_os = "macos")]
mod loads {
    use super::*;
    use std::{collections::BTreeMap, sync::Mutex, time::Duration};

    #[derive(Default)]
    struct Load {
        /// Counts the tab's addresses, so a check for an earlier one stops.
        turn: u64,
        arrived: bool,
        failed: bool,
    }

    static LOADS: Mutex<BTreeMap<String, Load>> = Mutex::new(BTreeMap::new());

    fn with<T>(tab: &str, change: impl FnOnce(&mut Load) -> T) -> Option<T> {
        let mut loads = LOADS.lock().ok()?;
        Some(change(loads.entry(tab.to_owned()).or_default()))
    }

    fn active() -> Option<String> {
        PANE.lock().ok()?.active.clone()
    }

    /// Why the page in view isn't there, for the agent.
    pub fn failed() -> Option<String> {
        with(&active()?, |load| load.failed)?
            .then(|| "the site didn't answer, or the address is wrong".into())
    }

    pub fn forget() {
        if let Some(tab) = active() {
            with(&tab, |load| load.failed = false);
        }
    }

    /// The page's first bytes are in. A new page starts at about:blank, which isn't the one asked for.
    pub fn arrived(tab: &str, url: &tauri::Url) {
        if url.scheme() != "about" {
            with(tab, |load| {
                load.arrived = true;
                load.failed = false;
            });
        }
    }

    /// The address turned out to be a file, which went to Downloads: no page comes, and that's fine.
    pub fn saved(tab: &str) {
        with(tab, |load| load.arrived = true);
    }

    /// Reports `url` as failed once WebKit has stopped loading without any page having come.
    pub fn watch(app: &tauri::AppHandle, webview: &tauri::Webview, url: &tauri::Url) {
        let tab = tab_of(webview);
        let Some(turn) = with(&tab, |load| {
            load.turn += 1;
            load.arrived = url.scheme() == "about";
            load.failed = false;
            load.turn
        }) else {
            return;
        };
        let (app, webview, url) = (app.clone(), webview.clone(), url.to_string());
        tauri::async_runtime::spawn(async move {
            let mut idle = 0;
            while idle < 3 {
                tokio::time::sleep(Duration::from_millis(250)).await;
                if with(&tab, |load| load.arrived || load.turn != turn).unwrap_or(true) {
                    return;
                }
                let (sender, loading) = tokio::sync::oneshot::channel();
                let asked = webview.with_webview(move |platform| {
                    let _ = sender.send(crate::webkit_mac::loading(platform.inner()));
                });
                let (Ok(()), Ok(loading)) = (asked, loading.await) else {
                    return;
                };
                idle = if loading { 0 } else { idle + 1 };
            }
            with(&tab, |load| load.failed = true);
            let _ = app.emit(
                "cryzo:desktop",
                json!({"_tag":"BrowserFailed","tab":tab,"url":url}),
            );
        });
    }
}

fn tab_of(webview: &tauri::Webview) -> String {
    webview
        .label()
        .strip_prefix(LABEL)
        .and_then(|rest| rest.strip_prefix('-'))
        .unwrap_or_default()
        .to_owned()
}

/// Tab ids come from the renderer and become part of a webview label.
fn tab_id(payload: &Value) -> Result<String, String> {
    payload["tab"]
        .as_str()
        .filter(|id| {
            !id.is_empty()
                && id.len() <= 64
                && id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
        .map(str::to_owned)
        .ok_or_else(|| "invalid tab".into())
}

fn call(app: &tauri::AppHandle, tag: &str, payload: &Value) -> Result<Value, String> {
    if tag == "BrowserTabClose" {
        let closed = PANE
            .lock()
            .map_err(|e| e.to_string())?
            .remove(&tab_id(payload)?);
        if let Some(webview) = closed {
            webview.close().map_err(|e| e.to_string())?;
        }
        return Ok(Value::Null);
    }
    let Some(webview) = pane() else {
        return Ok(Value::Null);
    };
    let picker = |script: String| {
        webview
            .eval(format!(
                "window.__cryzoPicker&&window.__cryzoPicker.{script}"
            ))
            .map_err(|e| e.to_string())
    };
    match tag {
        "BrowserBounds" => {
            let (position, size) = rect(payload)?;
            webview.set_position(position).map_err(|e| e.to_string())?;
            webview.set_size(size).map_err(|e| e.to_string())?;
        }
        "BrowserNavigate" => navigate(
            app,
            &webview,
            page(payload["url"].as_str().ok_or("missing url")?)?,
        )?,
        "BrowserBack" => webview.eval("history.back()").map_err(|e| e.to_string())?,
        "BrowserForward" => webview
            .eval("history.forward()")
            .map_err(|e| e.to_string())?,
        "BrowserReload" => webview
            .eval("location.reload()")
            .map_err(|e| e.to_string())?,
        // The picker runs in the page; these only switch and steer it. Every value reaches the page
        // as JSON, and the picker checks style properties against its own list.
        "BrowserAnnotate" => {
            let on = payload["enabled"].as_bool().unwrap_or(false);
            let batch = payload["batch"].as_bool().unwrap_or(false);
            let labels = payload["labels"].clone();
            picker(format!("set({on},{batch},{labels})"))?;
        }
        "BrowserSendBatch" => picker("flush()".into())?,
        "BrowserStyle" => {
            let property = Value::from(payload["property"].as_str().ok_or("missing property")?);
            let value = Value::from(payload["value"].as_str().ok_or("missing value")?);
            picker(format!("style({property},{value})"))?;
        }
        "BrowserEditReset" => picker("reset()".into())?,
        "BrowserEditCancel" => picker("cancelEdit()".into())?,
        "BrowserEditSend" => {
            let comment = Value::from(payload["comment"].as_str().unwrap_or_default());
            picker(format!("sendEdit({comment})"))?;
        }
        _ => return Err(format!("unknown browser call {tag}")),
    }
    Ok(Value::Null)
}

/// Only web pages: typed addresses without a scheme are treated as `http://` for local dev servers.
fn page(url: &str) -> Result<tauri::Url, String> {
    let url = url.trim();
    let candidate = if url.contains("://") || url == "about:blank" {
        url.to_owned()
    } else {
        format!("http://{url}")
    };
    let parsed = tauri::Url::parse(&candidate).map_err(|e| e.to_string())?;
    if !matches!(parsed.scheme(), "http" | "https" | "about") {
        return Err("Only http and https pages can open in the browser pane.".into());
    }
    Ok(parsed)
}

fn rect(payload: &Value) -> Result<(LogicalPosition<f64>, LogicalSize<f64>), String> {
    let number = |key: &str| {
        payload[key]
            .as_f64()
            .filter(|value| value.is_finite() && *value >= 0.0)
            .ok_or_else(|| format!("invalid {key}"))
    };
    Ok((
        LogicalPosition::new(number("x")?, number("y")?),
        LogicalSize::new(number("width")?.max(1.0), number("height")?.max(1.0)),
    ))
}

/// What the picker sent, from the sentinel URL's fragment: notes as a JSON array, or the element
/// the inspector edits as `{"selection": ...}`. Capped in size and count.
enum Message {
    Notes(Value),
    Selection(Value),
}

fn message(url: &tauri::Url) -> Option<Message> {
    let fragment = url.fragment()?;
    if fragment.len() > 256 * 1024 {
        return None;
    }
    let value: Value = serde_json::from_str(&percent_decode(fragment)?).ok()?;
    if let Some(selection) = value.get("selection").filter(|value| value.is_object()) {
        return Some(Message::Selection(selection.clone()));
    }
    let notes = value.as_array()?;
    (!notes.is_empty() && notes.len() <= 50 && notes.iter().all(Value::is_object))
        .then(|| Message::Notes(value.clone()))
}

fn percent_decode(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            let hex = std::str::from_utf8(bytes.get(index + 1..index + 3)?).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(out).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_web_pages_open() {
        assert_eq!(
            page("localhost:5173").unwrap().as_str(),
            "http://localhost:5173/"
        );
        assert!(page("https://example.com").is_ok());
        assert!(page("file:///C:/Windows/win.ini").is_err());
        assert!(page("javascript:alert(1)").is_err());
    }

    #[test]
    fn messages_come_only_from_a_well_formed_sentinel_fragment() {
        let url =
            |fragment: &str| tauri::Url::parse(&format!("https://{SENTINEL}/#{fragment}")).unwrap();
        let notes = |fragment: &str| match message(&url(fragment)) {
            Some(Message::Notes(notes)) => Some(notes),
            _ => None,
        };
        assert_eq!(
            notes("%5B%7B%22kind%22%3A%22element%22%7D%5D"),
            Some(json!([{"kind":"element"}]))
        );
        assert_eq!(notes("not-json"), None);
        assert_eq!(notes("%7B%7D"), None);
        assert_eq!(notes("%5B1%5D"), None);
        assert_eq!(notes("%5B%5D"), None);
        let selection = url("%7B%22selection%22%3A%7B%22element%22%3A%7B%7D%7D%7D");
        assert!(matches!(
            message(&selection),
            Some(Message::Selection(value)) if value == json!({"element":{}})
        ));
        assert!(message(&url("%7B%22selection%22%3A1%7D")).is_none());
    }
}
