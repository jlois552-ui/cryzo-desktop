//! Product analytics: a short list of named events about how Cryzo is used, sent through the Cryzo
//! gateway to PostHog. Events never carry message text, code, file names or URLs; the gateway keeps
//! only known event names and short plain values. Signed-in accounts link under their account ID;
//! unsigned/BYOK installs use a local random anonymous ID. Enabled by default (opt-out in Settings
//! or via `DO_NOT_TRACK=1`).
use crate::{remote, service::Engine};
use axum::{Json, Router, extract::State, routing::post};
use serde_json::{Value, json};
use std::{collections::BTreeMap, path::Path, sync::Arc, time::Instant};

pub fn router(engine: Arc<Engine>) -> Router {
    Router::new()
        .route("/api/cryzo/analytics", post(settings))
        .route("/api/cryzo/events", post(events))
        .with_state(engine)
}

/// Whether diagnostics and anonymous product analytics are enabled (opt-out; respects `DO_NOT_TRACK`).
pub fn enabled(engine: &Engine) -> bool {
    if matches!(
        std::env::var("DO_NOT_TRACK").as_deref(),
        Ok("1") | Ok("true")
    ) {
        return false;
    }
    !matches!(
        engine.store.desktop_meta_value("analytics", "enabled"),
        Ok(Some(Value::Bool(false)))
    )
}

fn anonymous_id_with_state(engine: &Engine) -> (String, bool) {
    if let Ok(Some(Value::String(existing))) =
        engine.store.desktop_meta_value("analytics", "anonymous_id")
        && existing.starts_with("anon_")
        && existing.len() >= 13
    {
        return (existing, false);
    }
    let id = format!("anon_{}", uuid::Uuid::new_v4().simple());
    let _ = engine.store.desktop_put_meta(
        "analytics",
        "anonymous_id",
        Some(&Value::String(id.clone())),
    );
    (id, true)
}

fn anonymous_id(engine: &Engine) -> String {
    anonymous_id_with_state(engine).0
}

fn active_byok_count(engine: &Engine) -> usize {
    engine
        .store
        .desktop_meta("credentials")
        .unwrap_or_default()
        .iter()
        .filter(|entry| {
            entry["active"] == true
                && entry["integrationID"]
                    .as_str()
                    .is_some_and(|id| !id.is_empty() && id != "cryzo")
        })
        .count()
}

pub fn desktop_start(engine: &Engine, directory: &Path, version: String) {
    let _ = engine.desktop_version.set(version.clone());
    let (_, first_launch) = anonymous_id_with_state(engine);
    let signed_in = remote::account().is_ok();
    let byok_count = active_byok_count(engine);
    let marker = directory.join("diagnostics-panic");
    if let Ok(previous) = std::fs::read_to_string(&marker) {
        let _ = std::fs::remove_file(&marker);
        // The release, then, since 0.3.9, the line of code that panicked.
        let (release, place) = previous.split_once('\n').unwrap_or((&previous, ""));
        if !release.is_empty()
            && release.len() <= 32
            && release.bytes().all(|b| b.is_ascii_digit() || b == b'.')
        {
            let mut properties =
                json!({"error":"native_panic","platform":std::env::consts::OS,"version":release});
            if !place.is_empty() {
                properties["message"] = json!(format!("panicked at {place}"));
            }
            track(engine, "desktop_error", properties);
        }
    }
    track(
        engine,
        "app_opened",
        json!({
            "platform": std::env::consts::OS,
            "version": version,
            "signed_in": signed_in,
            "first_launch": first_launch,
            "byok_count": byok_count,
            "has_provider": signed_in || byok_count > 0,
        }),
    );
    let previous_hook = std::panic::take_hook();
    let details = directory.join("last-panic.txt");
    std::panic::set_hook(Box::new(move |info| {
        // Panic hooks can run while a store lock is held. The marker contains only the release and a
        // line of code, and consent is checked before it can ever leave this computer on the next
        // start. The panic's own words can quote what it was working on, so they stay here.
        let place = info
            .location()
            .map(|at| code_place(at.file(), at.line()))
            .unwrap_or_default();
        let _ = std::fs::write(&marker, format!("{version}\n{place}"));
        let _ = std::fs::write(
            &details,
            format!(
                "Cryzo {version}\n{info}\n\n{}",
                std::backtrace::Backtrace::force_capture()
            ),
        );
        previous_hook(info);
    }));
}

/// A source line without the folders of the computer that built it: the crate or folder, then the file.
fn code_place(file: &str, line: u32) -> String {
    let file = file.replace('\\', "/");
    let parts: Vec<_> = file.split('/').collect();
    let from = parts
        .iter()
        .rposition(|part| *part == "src")
        .map_or(parts.len().saturating_sub(1), |src| src.saturating_sub(1));
    format!("{}:{line}", parts[from..].join("/"))
}

pub fn renderer_error(engine: &Engine) {
    track(
        engine,
        "desktop_error",
        json!({"error":"renderer_exception","platform":std::env::consts::OS,"version":engine.desktop_version.get()}),
    );
}

/// Sends one event in the background; a failure only loses the event.
pub fn track(engine: &Engine, name: &str, properties: Value) {
    send(engine, json!([{"name":name,"properties":properties}]));
}

fn send(engine: &Engine, events: Value) {
    if !enabled(engine) {
        return;
    }
    let anon = anonymous_id(engine);
    if let Ok(account) = remote::account() {
        tokio::spawn(async move {
            let _ = remote::call(
                reqwest::Method::POST,
                "analytics/events",
                Some(account),
                json!({"anonymousId":anon,"events":events}),
            )
            .await;
        });
        return;
    }
    tokio::spawn(async move {
        let _ = remote::call(
            reqwest::Method::POST,
            "analytics/desktop",
            None,
            json!({"anonymousId":anon,"events":events}),
        )
        .await;
    });
}

/// `{enabled}` turns analytics on or off; the answer is the setting now in force.
async fn settings(State(engine): State<Arc<Engine>>, Json(input): Json<Value>) -> Json<Value> {
    if let Some(enabled) = input["enabled"].as_bool() {
        let _ = engine
            .store
            .desktop_put_meta("analytics", "enabled", Some(&Value::Bool(enabled)));
    }
    Json(json!({"enabled":enabled(&engine)}))
}

/// The app's own events, `{events:[{name, properties}]}`, checked by the gateway.
async fn events(State(engine): State<Arc<Engine>>, Json(input): Json<Value>) -> Json<Value> {
    if input["events"].is_array() {
        send(&engine, input["events"].clone());
    }
    Json(json!({}))
}

/// One event per run, when it ends: the model and mode, how long it took, how many model steps
/// and tool calls it made and of which kinds, and how it ended. `first` is the number of messages
/// the conversation had when the run began.
pub fn run_finished(
    engine: &Engine,
    session: &str,
    model: &Value,
    first: usize,
    started: Instant,
    outcome: &str,
    error: Option<&str>,
) {
    let Ok(state) = engine.store.desktop_state(session) else {
        return;
    };
    let messages = state["messages"].as_array().cloned().unwrap_or_default();
    let assistant: Vec<_> = messages
        .iter()
        .skip(first)
        .filter(|message| message["type"] == "assistant")
        .collect();
    let mut tools = BTreeMap::<String, u64>::new();
    for part in assistant
        .iter()
        .flat_map(|message| message["content"].as_array().into_iter().flatten())
        .filter(|part| part["type"] == "tool")
    {
        *tools
            .entry(tool_kind(part["name"].as_str().unwrap_or_default()))
            .or_default() += 1;
    }
    let mut properties = json!({
        "model": model["id"],
        "provider": model["providerID"],
        "agent": state["info"]["agent"].as_str().unwrap_or("build"),
        "outcome": outcome,
        "error": error.map(error_kind),
        "version": engine.desktop_version.get(),
        "platform": std::env::consts::OS,
        "seconds": started.elapsed().as_secs(),
        "steps": assistant.len(),
        "tool_calls": tools.values().sum::<u64>(),
    });
    for (kind, count) in tools {
        properties[format!("tool_{kind}")] = json!(count);
    }
    track(engine, "run_finished", properties);
}

/// A tool's name as a kind worth counting: desktop control and browser-pane tools each as one
/// kind, and MCP servers' tools, whose names the user's servers choose, as `mcp`.
fn tool_kind(name: &str) -> String {
    if name.starts_with("desktop_") {
        return "desktop".into();
    }
    if name.starts_with("page_") {
        return "page".into();
    }
    let known = name.len() <= 24
        && name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_');
    if known && !name.contains("__") && !name.starts_with("mcp") {
        return name.into();
    }
    "mcp".into()
}

/// A run's error as a coarse kind, so the cause is countable without sending the message.
pub fn error_kind(message: &str) -> &'static str {
    let message = message.to_lowercase();
    [
        ("cryzo free messages", "free_limit"),
        ("cryzo free's 80 steps", "free_limit"),
        ("out of cryzo credits", "out_of_credits"),
        ("need a cryzo plan", "needs_plan"),
        ("cryzo plan", "needs_plan"),
        ("too long", "too_long"),
        ("usage limit", "subscription_limit"),
        ("paused until next month", "model_paused"),
        ("http 4", "provider_refused"),
        ("http 5", "provider_down"),
        ("temporarily unavailable", "provider_down"),
        ("timed out", "provider_timeout"),
        ("stopped responding", "model_stalled"),
        ("cut off before it finished", "answer_cut"),
        ("dropped while the model was answering", "answer_cut"),
        ("before a response arrived", "answer_cut"),
        ("one generation at a time", "model_busy"),
        ("free service busy", "model_busy"),
        ("could not connect", "provider_connection"),
        ("connection ended", "provider_connection"),
    ]
    .iter()
    .find(|(needle, _)| message.contains(needle))
    .map_or("other", |(_, kind)| kind)
}

#[cfg(test)]
mod tests {
    use super::{code_place, error_kind, tool_kind};

    #[test]
    fn tools_count_by_kind_without_server_chosen_names() {
        assert_eq!(tool_kind("desktop_act"), "desktop");
        assert_eq!(tool_kind("page_read"), "page");
        assert_eq!(tool_kind("publish"), "publish");
        assert_eq!(tool_kind("mcp__Acme_Secret_Project__lookup"), "mcp");
    }

    #[test]
    fn a_panic_names_its_line_without_the_build_folders() {
        assert_eq!(
            code_place("engine\\src\\chat_sync.rs", 815),
            "engine/src/chat_sync.rs:815"
        );
        assert_eq!(
            code_place(
                "C:\\Users\\someone\\.cargo\\registry\\src\\index-1\\tokio-1.48.0\\src\\time\\sleep.rs",
                9
            ),
            "tokio-1.48.0/src/time/sleep.rs:9"
        );
        assert_eq!(code_place("/home/someone/build.rs", 3), "build.rs:3");
    }

    #[test]
    fn errors_become_coarse_kinds() {
        assert_eq!(
            error_kind("You've used this month's 25 Cryzo Free messages."),
            "free_limit"
        );
        assert_eq!(
            error_kind(
                "Claude, GPT, Gemini and Kimi come with any Cryzo plan, from $20 a month. Pick a free model to keep going, or choose a plan in Settings → Plan & billing."
            ),
            "needs_plan"
        );
        assert_eq!(
            error_kind("provider returned HTTP 400 Bad Request"),
            "provider_refused"
        );
        assert_eq!(
            error_kind("The ChatGPT user has reached their Subscription Sharing usage limit."),
            "subscription_limit"
        );
        assert_eq!(
            error_kind("The model's answer was cut off before it finished. Try again."),
            "answer_cut"
        );
        assert_eq!(
            error_kind("the model stopped responding for 150 seconds, so this step was stopped"),
            "model_stalled"
        );
        assert_eq!(error_kind("something new"), "other");
    }
}
