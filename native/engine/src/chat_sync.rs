//! Chats on every computer the user signs in on, as in ChatGPT: each computer uploads its own
//! chats' event logs to the user's Cryzo account (the gateway's /chats routes) and replays the
//! other computers' chats into local copies that follow the original as it grows. Once the user
//! sends a message in a copy, it's their chat on this computer: it stops following and uploads
//! like any other. Chats changed in the last 30 days, and every new one, sync while signed in.
use crate::{
    remote,
    service::Engine,
    session_store::{id, now, tokens},
};
use anyhow::{Context, Result};
use axum::{Json, Router, extract::State, routing::post};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use flate2::{Compression, read::GzDecoder, write::GzEncoder};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

const NAMESPACE: &str = "sync";
/// Local copies of other computers' chats: local session ID → where it came from and how far.
const COPIES: &str = "sync-copy";
const RECENT_MS: u64 = 30 * 86_400_000;
/// Events per upload, before compression.
const BATCH: usize = 2 * 1024 * 1024;
const EVERY: Duration = Duration::from_secs(30);
/// More new events than this reach an open chat when it's next opened rather than one by one.
const LIVE_EVENTS: usize = 500;

pub fn router(engine: Arc<Engine>) -> Router {
    Router::new()
        .route("/api/cryzo/sync", post(settings))
        .with_state(engine)
}

/// Whether chats sync; on unless the user turned it off in Settings.
pub fn enabled(engine: &Engine) -> bool {
    !matches!(
        engine.store.desktop_meta_value(NAMESPACE, "enabled"),
        Ok(Some(Value::Bool(false)))
    )
}

async fn settings(State(engine): State<Arc<Engine>>, Json(input): Json<Value>) -> Json<Value> {
    if let Some(enabled) = input["enabled"].as_bool() {
        let _ = engine
            .store
            .desktop_put_meta(NAMESPACE, "enabled", Some(&Value::Bool(enabled)));
    }
    Json(json!({"enabled":enabled(&engine),"device":device_name()}))
}

/// Syncs every half minute while Cryzo runs, once startup has settled.
pub fn start(engine: &Arc<Engine>) {
    let engine = Arc::downgrade(engine);
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(25)).await;
        loop {
            let Some(current) = engine.upgrade() else {
                return;
            };
            if enabled(&current)
                && let Ok(account) = remote::account()
                && let Err(error) = sync(&current, &account).await
            {
                eprintln!("chat sync: {error:#}");
            }
            drop(current);
            tokio::time::sleep(EVERY).await;
        }
    });
}

async fn sync(engine: &Arc<Engine>, account: &str) -> Result<()> {
    let device = device(engine)?;
    let listed = remote::call(
        reqwest::Method::POST,
        "chats/list",
        Some(account.to_owned()),
        json!({}),
    )
    .await?;
    let chats: Vec<Value> = serde_json::from_value(listed).unwrap_or_default();
    upload(engine, account, &device, &chats).await?;
    download(engine, account, &device, &chats).await
}

/// Uploads this computer's chats past where the account has them. Older chats that never synced
/// stay here, and a chat deleted here is removed from the account.
async fn upload(engine: &Arc<Engine>, account: &str, device: &str, chats: &[Value]) -> Result<()> {
    let uploaded: HashMap<&str, u64> = chats
        .iter()
        .filter(|chat| chat["device"] == device)
        .filter_map(|chat| Some((chat["session"].as_str()?, chat["seq"].as_u64()?)))
        .collect();
    let store = engine.clone();
    let (states, heads, copies) = tokio::task::spawn_blocking(move || -> Result<_> {
        Ok((
            store.store.desktop_states()?,
            store.store.desktop_log_heads()?,
            store.store.desktop_meta_entries(COPIES)?,
        ))
    })
    .await??;
    let copies: HashMap<String, Value> = copies.into_iter().collect();
    for state in states {
        let Some(session) = state["info"]["id"].as_str() else {
            continue;
        };
        let mut done = uploaded.get(session).copied().unwrap_or(0);
        let head = heads.get(session).copied().unwrap_or(0);
        if state["deleted"] == true {
            if done > 0 {
                forget(account, session).await?;
            }
            continue;
        }
        if head <= done
            || (done == 0
                && state["info"]["time"]["updated"].as_u64().unwrap_or(0) + RECENT_MS < now())
        {
            continue;
        }
        // A copy of another computer's chat uploads only once the user carries it on here.
        if let Some(copy) = copies.get(session) {
            let (store, id, after) = (
                engine.clone(),
                session.to_owned(),
                copy["localSeq"].as_u64().unwrap_or(0),
            );
            if !tokio::task::spawn_blocking(move || store.store.desktop_prompted_after(&id, after))
                .await??
            {
                continue;
            }
        }
        while done < head {
            let (store, id) = (engine.clone(), session.to_owned());
            let events =
                tokio::task::spawn_blocking(move || store.store.desktop_log_raw(&id, done, BATCH))
                    .await??;
            let (Some((first, _)), Some((last, _))) = (events.first(), events.last()) else {
                break;
            };
            let (first, last) = (*first, *last);
            let mut gzip = GzEncoder::new(Vec::new(), Compression::default());
            for (_, event) in &events {
                gzip.write_all(event.as_bytes())?;
                gzip.write_all(b"\n")?;
            }
            let info = &state["info"];
            let answer = remote::call(
                reqwest::Method::POST,
                "chats/push",
                Some(account.to_owned()),
                json!({
                    "session": session,
                    "device": device,
                    "deviceName": device_name(),
                    "title": info["title"],
                    "directory": info["location"]["directory"],
                    "createdAt": info["time"]["created"],
                    "updatedAt": info["time"]["updated"],
                    "fromSeq": first,
                    "toSeq": last,
                    "data": STANDARD.encode(gzip.finish()?),
                }),
            )
            .await?;
            let stored = answer["seq"].as_u64().unwrap_or(done);
            // Refused because the account is elsewhere in the log: resume from there, once.
            if answer["accepted"] != true && stored == done {
                break;
            }
            done = if answer["accepted"] == true {
                last
            } else {
                stored
            };
        }
    }
    Ok(())
}

async fn forget(account: &str, session: &str) -> Result<()> {
    remote::call(
        reqwest::Method::POST,
        "chats/forget",
        Some(account.to_owned()),
        json!({"session":session}),
    )
    .await?;
    Ok(())
}

/// Brings other computers' chats here: a new copy for each recent chat, the new events of the
/// copies still following theirs, and a deleted copy for each chat removed from the account.
async fn download(
    engine: &Arc<Engine>,
    account: &str,
    device: &str,
    chats: &[Value],
) -> Result<()> {
    let store = engine.clone();
    let copies =
        tokio::task::spawn_blocking(move || store.store.desktop_meta_entries(COPIES)).await??;
    let followed: HashMap<String, (String, Value)> = copies
        .into_iter()
        .filter_map(|(local, copy)| Some((copy["session"].as_str()?.to_owned(), (local, copy))))
        .collect();
    let listed: HashSet<&str> = chats
        .iter()
        .filter_map(|chat| chat["session"].as_str())
        .collect();
    for chat in chats.iter().filter(|chat| chat["device"] != device) {
        let Some(session) = chat["session"].as_str() else {
            continue;
        };
        let seq = chat["seq"].as_u64().unwrap_or(0);
        let result = match followed.get(session) {
            Some((local, copy)) => follow(engine, account, chat, local, copy, seq).await,
            None if chat["updatedAt"].as_u64().unwrap_or(0) + RECENT_MS >= now() => {
                copy(engine, account, chat).await
            }
            None => Ok(()),
        };
        if let Err(error) = result {
            eprintln!("chat sync: couldn't bring {session} here: {error:#}");
        }
    }
    for (session, (local, copy)) in &followed {
        if listed.contains(session.as_str()) {
            continue;
        }
        let (store, local, after) = (
            engine.clone(),
            local.clone(),
            copy["localSeq"].as_u64().unwrap_or(0),
        );
        let event = tokio::task::spawn_blocking(move || -> Result<Option<Value>> {
            let state = store.store.desktop_head(&local)?;
            let mine = store.store.desktop_prompted_after(&local, after)?;
            store.store.desktop_put_meta(COPIES, &local, None)?;
            if mine || state["deleted"] == true {
                return Ok(None);
            }
            Ok(Some(store.store.desktop_append(
                &local,
                "session.deleted",
                json!({}),
            )?))
        })
        .await??;
        if let Some(event) = event {
            engine.emit(event);
        }
    }
    Ok(())
}

/// Makes this computer's copy of another computer's chat.
async fn copy(engine: &Arc<Engine>, account: &str, chat: &Value) -> Result<()> {
    let session = chat["session"].as_str().context("chat ID missing")?;
    let events = settled(fetch(account, session, 0).await?);
    let Some(last) = events
        .last()
        .and_then(|event| event["durable"]["seq"].as_u64())
    else {
        return Ok(());
    };
    let created = events
        .iter()
        .find(|event| event["type"] == "session.created")
        .map(|event| event["data"].clone())
        .unwrap_or_default();
    let local = id("ses");
    let store = engine.clone();
    let chat = chat.clone();
    let stored = tokio::task::spawn_blocking(move || -> Result<Vec<Value>> {
        let directory = place(&store, chat["directory"].as_str().unwrap_or_default());
        let project = store.store.desktop_project(&directory)?;
        let mut info = json!({
            "id": local,
            "projectID": project["id"],
            "title": chat["title"],
            "agent": created.get("agent").cloned().unwrap_or(json!("build")),
            "location": {"directory": directory.to_string_lossy().trim_start_matches(r"\\?\")},
            "time": {"created": chat["createdAt"], "updated": chat["createdAt"]},
            "cost": 0,
            "tokens": tokens(),
        });
        if created["model"].is_object() {
            info["model"] = created["model"].clone();
        }
        let replay = local_events(&store, &local, &events)?;
        let stored = store.store.desktop_replay(&local, Some(info), replay)?;
        let local_seq = stored.last().and_then(|event| event["durable"]["seq"].as_u64());
        store.store.desktop_put_meta(
            COPIES,
            &local,
            Some(&json!({"session":chat["session"],"device":chat["device"],"seq":last,"localSeq":local_seq})),
        )?;
        Ok(stored)
    })
    .await??;
    // The app learns of the new chat; its messages load when it's opened.
    if let Some(created) = stored.into_iter().next() {
        engine.emit(created);
    }
    Ok(())
}

/// Adds the newest events of another computer's chat to this computer's copy, unless the user has
/// carried the copy on here or deleted it.
async fn follow(
    engine: &Arc<Engine>,
    account: &str,
    chat: &Value,
    local: &str,
    copy: &Value,
    seq: u64,
) -> Result<()> {
    let have = copy["seq"].as_u64().unwrap_or(0);
    if seq <= have {
        return Ok(());
    }
    let (store, id, after) = (
        engine.clone(),
        local.to_owned(),
        copy["localSeq"].as_u64().unwrap_or(0),
    );
    let (mine, deleted) = tokio::task::spawn_blocking(move || -> Result<(bool, bool)> {
        Ok((
            store.store.desktop_prompted_after(&id, after)?,
            store.store.desktop_head(&id)?["deleted"] == true,
        ))
    })
    .await??;
    if mine || deleted {
        return Ok(());
    }
    let session = chat["session"].as_str().context("chat ID missing")?;
    let events = settled(fetch(account, session, have).await?);
    let Some(last) = events
        .last()
        .and_then(|event| event["durable"]["seq"].as_u64())
    else {
        return Ok(());
    };
    let (store, local, copy) = (engine.clone(), local.to_owned(), copy.clone());
    let stored = tokio::task::spawn_blocking(move || -> Result<Vec<Value>> {
        let replay = local_events(&store, &local, &events)?;
        let stored = store.store.desktop_replay(&local, None, replay)?;
        let mut copy = copy;
        copy["seq"] = json!(last);
        if let Some(seq) = stored
            .last()
            .and_then(|event| event["durable"]["seq"].as_u64())
        {
            copy["localSeq"] = json!(seq);
        }
        store.store.desktop_put_meta(COPIES, &local, Some(&copy))?;
        Ok(stored)
    })
    .await??;
    if stored.len() <= LIVE_EVENTS {
        for event in stored {
            engine.emit(event);
        }
    }
    Ok(())
}

/// A chat's events after `after`, downloaded in as many requests as it takes.
async fn fetch(account: &str, session: &str, mut after: u64) -> Result<Vec<Value>> {
    let mut events = Vec::new();
    loop {
        let page = remote::call(
            reqwest::Method::POST,
            "chats/pull",
            Some(account.to_owned()),
            json!({"session":session,"after":after}),
        )
        .await?;
        for batch in page["batches"].as_array().into_iter().flatten() {
            let mut text = String::new();
            GzDecoder::new(&STANDARD.decode(batch["data"].as_str().unwrap_or_default())?[..])
                .read_to_string(&mut text)?;
            for line in text.lines().filter(|line| !line.is_empty()) {
                let event: Value = serde_json::from_str(line)?;
                // A batch can start before `after` when the account split the log differently.
                if event["durable"]["seq"].as_u64().unwrap_or(0) > after {
                    events.push(event);
                }
            }
            after = after.max(batch["toSeq"].as_u64().unwrap_or(after));
        }
        if page["more"] != true {
            return Ok(events);
        }
    }
}

/// The events up to the last moment the chat was at rest: no run going and no message waiting.
/// The rest comes with a later sync, so a copy never holds a run or a prompt it could resume.
fn settled(mut events: Vec<Value>) -> Vec<Value> {
    let (mut running, mut waiting, mut end) = (false, 0i64, 0);
    for (index, event) in events.iter().enumerate() {
        match event["type"].as_str().unwrap_or_default() {
            "session.execution.started" => running = true,
            "session.execution.succeeded"
            | "session.execution.failed"
            | "session.execution.interrupted" => running = false,
            "session.inbox.enqueued" => waiting += 1,
            "session.inbox.delivered" | "session.inbox.cancelled" => waiting -= 1,
            _ => {}
        }
        if !running && waiting <= 0 {
            end = index + 1;
        }
    }
    events.truncate(end);
    events
}

/// Other computers' events as this copy records them: message IDs get the copy's own ending, since
/// a prompt's ID is unique on a computer, and a move goes to the matching folder here.
fn local_events(
    engine: &Engine,
    local: &str,
    events: &[Value],
) -> Result<Vec<(String, Value, u64)>> {
    let tag = &local[local.len().saturating_sub(6)..];
    events
        .iter()
        .map(|event| {
            let kind = event["type"].as_str().unwrap_or_default().to_owned();
            let mut data: Value = serde_json::from_str(&retag(&event["data"].to_string(), tag))?;
            if kind == "session.moved" {
                let directory = place(
                    engine,
                    data["location"]["directory"].as_str().unwrap_or_default(),
                );
                data["projectID"] = engine.store.desktop_project(&directory)?["id"].clone();
                data["location"]["directory"] =
                    json!(directory.to_string_lossy().trim_start_matches(r"\\?\"));
            }
            Ok((kind, data, event["created"].as_u64().unwrap_or_else(now)))
        })
        .collect()
}

/// `json` with every message ID string (`"msg_…"`) given the ending `tag`.
fn retag(json: &str, tag: &str) -> String {
    let mut out = String::with_capacity(json.len() + 64);
    let mut rest = json;
    while let Some(start) = rest.find("\"msg_") {
        let value = &rest[start + 1..];
        let length = value[4..]
            .find(|c: char| !c.is_ascii_alphanumeric())
            .map_or(value.len(), |end| end + 4);
        out.push_str(&rest[..start + 1 + length]);
        if value[length..].starts_with('"') {
            out.push_str(tag);
        }
        rest = &value[length..];
    }
    out.push_str(rest);
    out
}

/// Where a chat held in `directory` on another computer lives here: the same folder if it exists,
/// else a Cryzo project of the same name, else the home folder.
fn place(engine: &Engine, directory: &str) -> PathBuf {
    let path = Path::new(directory);
    if !directory.is_empty() && path.is_dir() {
        return path.to_path_buf();
    }
    let name = directory
        .rsplit(['/', '\\'])
        .find(|part| !part.is_empty())
        .unwrap_or_default();
    let project = engine
        .store
        .desktop_projects()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|project| project["canonical"].as_str().map(PathBuf::from))
        .find(|candidate| {
            !name.is_empty()
                && candidate
                    .file_name()
                    .is_some_and(|file| file.eq_ignore_ascii_case(name))
                && candidate.is_dir()
        });
    project.unwrap_or_else(home)
}

fn home() -> PathBuf {
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

/// This computer's ID in the account, made once.
fn device(engine: &Engine) -> Result<String> {
    if let Some(Value::String(device)) = engine.store.desktop_meta_value(NAMESPACE, "device")? {
        return Ok(device);
    }
    let device = uuid::Uuid::new_v4().to_string();
    engine
        .store
        .desktop_put_meta(NAMESPACE, "device", Some(&json!(device)))?;
    Ok(device)
}

/// The computer's name, as the user sees it in the system's settings.
fn device_name() -> String {
    #[cfg(target_os = "macos")]
    if let Ok(output) = std::process::Command::new("scutil")
        .args(["--get", "ComputerName"])
        .output()
        && output.status.success()
    {
        return String::from_utf8_lossy(&output.stdout).trim().to_owned();
    }
    std::env::var("COMPUTERNAME")
        .ok()
        .or_else(|| std::fs::read_to_string("/etc/hostname").ok())
        .map(|name| name.trim().to_owned())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "Computer".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(seq: u64, kind: &str) -> Value {
        json!({"type":kind,"durable":{"seq":seq},"data":{}})
    }

    #[test]
    fn a_copy_stops_at_the_last_moment_the_chat_was_at_rest() {
        let events = vec![
            event(1, "session.created"),
            event(2, "session.inbox.enqueued"),
            event(3, "session.execution.started"),
            event(4, "session.inbox.delivered"),
            event(5, "session.text.ended"),
            event(6, "session.execution.succeeded"),
            event(7, "session.inbox.enqueued"),
            event(8, "session.execution.started"),
            event(9, "session.inbox.delivered"),
            event(10, "session.text.ended"),
        ];
        let kept = settled(events);
        assert_eq!(kept.last().unwrap()["durable"]["seq"], 6);
    }

    #[test]
    fn message_ids_get_the_copys_ending_and_nothing_else_changes() {
        let json = r#"{"inboxID":"msg_200e975f0000a8f7745735e149","text":"see msg_abc in the log","assistantMessageID":"msg_1"}"#;
        assert_eq!(
            retag(json, "c149ab"),
            r#"{"inboxID":"msg_200e975f0000a8f7745735e149c149ab","text":"see msg_abc in the log","assistantMessageID":"msg_1c149ab"}"#
        );
    }

    /// Records a turn on `store` the way a run does: the prompt, the reply, and the run's end.
    fn turn(store: &crate::store::Store, id: &str, prompt: &str, message: &str, text: &str) {
        let append = |kind: &str, data: Value| store.desktop_append(id, kind, data).unwrap();
        append(
            "session.inbox.enqueued",
            json!({"inboxID":prompt,"item":{"type":"user","payload":{"text":format!("Asked in {prompt}")}}}),
        );
        append("session.execution.started", json!({}));
        append("session.inbox.delivered", json!({"inboxID":prompt}));
        let reply = |extra: Value| {
            let mut data = json!({"assistantMessageID":message});
            data.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            data
        };
        append(
            "session.step.started",
            reply(json!({"agent":"build","model":{}})),
        );
        append("session.text.started", reply(json!({"ordinal":0})));
        append(
            "session.text.ended",
            reply(json!({"ordinal":0,"text":text})),
        );
        append(
            "session.step.ended",
            reply(json!({"finish":"stop","cost":0,"tokens":tokens()})),
        );
        append("session.execution.succeeded", json!({}));
    }

    #[test]
    fn another_computer_replays_a_chat_and_then_its_new_turns() {
        let folder = tempfile::tempdir().unwrap();
        let pc = Engine::open(&folder.path().join("pc.sqlite")).unwrap();
        let mac = Engine::open(&folder.path().join("mac.sqlite")).unwrap();
        let original = "ses_200e9224000092c762acc92149";
        pc.store
            .desktop_create(json!({"id":original,"title":"Build it","location":{"directory":"."},"time":{"created":1,"updated":1},"cost":0,"tokens":tokens()}))
            .unwrap();
        turn(&pc.store, original, "msg_aaa", "msg_bbb", "First answer");
        let log = |after: u64| -> Vec<Value> {
            pc.store
                .desktop_log_raw(original, after, usize::MAX)
                .unwrap()
                .into_iter()
                .map(|(_, raw)| serde_json::from_str(&raw).unwrap())
                .collect()
        };

        let copy = "ses_copy00000000000000c0ffee";
        let info = json!({"id":copy,"title":"Build it","location":{"directory":"."},"time":{"created":1,"updated":1},"cost":0,"tokens":tokens()});
        let first = log(0);
        let stored = mac
            .store
            .desktop_replay(copy, Some(info), local_events(&mac, copy, &first).unwrap())
            .unwrap();
        let seen = first.len() as u64;

        // The original carries on; the copy takes only the new turn, and replaying the same chat
        // twice on one computer must not collide on its prompt IDs.
        turn(&pc.store, original, "msg_ccc", "msg_ddd", "Second answer");
        mac.store
            .desktop_replay(copy, None, local_events(&mac, copy, &log(seen)).unwrap())
            .unwrap();

        let texts = |state: Value| -> Vec<String> {
            state["messages"]
                .as_array()
                .unwrap()
                .iter()
                .map(|message| match message["type"].as_str().unwrap() {
                    "user" => format!("user: {}", message["text"].as_str().unwrap_or_default()),
                    "assistant" => format!(
                        "assistant: {}",
                        message["content"][0]["text"].as_str().unwrap()
                    ),
                    other => other.to_owned(),
                })
                .collect()
        };
        assert_eq!(
            texts(mac.store.desktop_state(copy).unwrap()),
            texts(pc.store.desktop_state(original).unwrap())
        );
        assert_eq!(stored[0]["type"], "session.created");
        assert!(
            !mac.store
                .desktop_prompted_after(copy, stored.len() as u64 + 8)
                .unwrap()
        );
        assert!(mac.store.desktop_prompted_after(copy, 0).unwrap());
    }

    #[test]
    fn a_chat_from_another_computer_goes_to_the_same_folder_when_it_exists() {
        let folder = tempfile::tempdir().unwrap();
        let engine = Engine::open(&folder.path().join("cryzo.sqlite")).unwrap();
        let here = folder.path().join("cryzo-desktop");
        std::fs::create_dir(&here).unwrap();
        assert_eq!(place(&engine, here.to_str().unwrap()), here);
        engine.store.desktop_project(&here).unwrap();
        assert_eq!(
            place(&engine, r"C:\Users\someone\Documents\Cryzo-Desktop")
                .canonicalize()
                .unwrap(),
            here.canonicalize().unwrap()
        );
        assert_eq!(place(&engine, "/Users/someone/elsewhere"), home());
    }
}
