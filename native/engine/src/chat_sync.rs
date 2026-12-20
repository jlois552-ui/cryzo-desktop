//! Chats on every computer the user signs in on, as in ChatGPT, and one chat that can run on any of
//! them. Each chat in the user's Cryzo account (the gateway's /chats routes) has one owner, the
//! computer that runs it and uploads its events; the others replay those events into local copies
//! that follow it. Sending a message moves the chat: with "Run on" set to this computer, it takes
//! the chat over; set to another, the message goes to that computer as a handoff, which takes the
//! chat over and runs it, and its reply syncs back here. Chats changed in the last 30 days, and
//! every new one, sync while signed in.
use crate::{
    remote,
    service::Engine,
    session_store::{id, now, tokens},
};
use anyhow::{Context, Result, bail};
use axum::{Json, Router, extract::State, routing::post};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use flate2::{Compression, read::GzDecoder, write::GzEncoder};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const NAMESPACE: &str = "sync";
/// How each local chat lines up with the account's: local session ID → `{session, seq, localSeq}`,
/// the account's chat ID and the last account and local events they share.
const LINKS: &str = "sync-copy";
/// The computer each chat's next message runs on, when the user chose one: local session → device.
const TARGETS: &str = "sync-target";
const RECENT_MS: u64 = 30 * 86_400_000;
/// Events per upload, before compression.
const BATCH: usize = 2 * 1024 * 1024;
/// How often the computer checks for handoffs, and syncs while one is under way.
const TICK: Duration = Duration::from_secs(5);
/// How often it syncs every chat otherwise.
const EVERY: Duration = Duration::from_secs(30);
/// How long a message waits to learn which computer its chat lives on.
const LOOKUP: Duration = Duration::from_secs(3);
/// How long a chat that was just handed over syncs every tick.
const HOT: Duration = Duration::from_secs(600);
/// A handoff that can't start in this long is given up, with a reason the sender sees.
const HANDOFF_WAIT_MS: u64 = 10 * 60_000;
/// More new events than this reach an open chat when it's next opened rather than one by one.
const LIVE_EVENTS: usize = 500;

/// Chats handed over recently, which sync every tick.
static HOT_CHATS: Mutex<Option<HashMap<String, Instant>>> = Mutex::new(None);
/// Serializes syncs, so a prompt's take-over and the background loop never replay at once.
static SYNC: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub fn router(engine: Arc<Engine>) -> Router {
    Router::new()
        .route("/api/cryzo/sync", post(settings))
        .route("/api/cryzo/sync/chat", post(chat_settings))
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

/// The composer's Run on choice for chat `session`: the user's computers, which one owns the chat
/// and which runs its next message. `target` (a device ID, or null for this computer) changes it.
async fn chat_settings(
    State(engine): State<Arc<Engine>>,
    Json(input): Json<Value>,
) -> std::result::Result<Json<Value>, (axum::http::StatusCode, Json<Value>)> {
    let reply = async {
        let session = input["session"]
            .as_str()
            .filter(|session| session.starts_with("ses_"))
            .context("chat ID missing")?;
        let me = device(&engine)?;
        if !enabled(&engine) {
            return Ok(json!({"enabled":false,"devices":[],"target":me,"me":me}));
        }
        let account = remote::account()?;
        if input.get("target").is_some() {
            let target = input["target"].as_str().filter(|target| *target != me);
            engine.store.desktop_put_meta(
                TARGETS,
                session,
                target.map(|target| json!(target)).as_ref(),
            )?;
        }
        let devices = remote::call(
            reqwest::Method::POST,
            "chats/devices",
            Some(account.clone()),
            json!({}),
        )
        .await?;
        let chat = link(&engine, session)?.map_or(session.to_owned(), |link| link.0);
        let owner = listed(&account)
            .await?
            .into_iter()
            .find(|row| row["session"] == chat)
            .map(|row| json!({"device":row["device"],"name":row["deviceName"]}));
        Ok::<_, anyhow::Error>(json!({
            "enabled": true,
            "me": me,
            "devices": devices,
            "owner": owner,
            "target": target(&engine, session).unwrap_or(me),
        }))
    };
    reply.await.map(Json).map_err(|error| {
        (
            axum::http::StatusCode::BAD_REQUEST,
            Json(json!({"_tag":"InvalidRequestError","message":format!("{error:#}")})),
        )
    })
}

/// Checks for handoffs every few seconds and syncs every chat every half minute, or every tick
/// while a chat is being handed over, once startup has settled.
pub fn start(engine: &Arc<Engine>) {
    let engine = Arc::downgrade(engine);
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(25)).await;
        let mut last = None::<Instant>;
        loop {
            let Some(current) = engine.upgrade() else {
                return;
            };
            if enabled(&current)
                && let Ok(account) = remote::account()
            {
                if let Err(error) = handoffs(&current, &account).await {
                    eprintln!("chat sync: {error:#}");
                }
                if last.is_none_or(|last| last.elapsed() >= EVERY) || hot() {
                    last = Some(Instant::now());
                    let _sync = SYNC.lock().await;
                    if let Err(error) = sync(&current, &account).await {
                        eprintln!("chat sync: {error:#}");
                    }
                }
            }
            drop(current);
            tokio::time::sleep(TICK).await;
        }
    });
}

/// Called before a message is recorded in chat `session`. Returns the reply for a message sent to
/// another computer, which isn't recorded here, or None to record and run it here, once this
/// computer owns the chat.
pub async fn before_prompt(
    engine: &Arc<Engine>,
    session: &str,
    inbox: &str,
    input: &Value,
) -> Result<Option<Value>> {
    if !enabled(engine) {
        return Ok(None);
    }
    let Ok(account) = remote::account() else {
        return Ok(None);
    };
    let me = device(engine)?;
    let target = target(engine, session).unwrap_or_else(|| me.clone());
    let chat = link(engine, session)?.map_or(session.to_owned(), |link| link.0);
    // Only a chat that lives on another computer needs the account: sending a message here must
    // work without the internet, on a local model say, and never wait for a long sync to finish.
    let chats = match tokio::time::timeout(LOOKUP, listed(&account)).await {
        Ok(Ok(chats)) => chats,
        _ if target == me => return Ok(None),
        _ => bail!(
            "Cryzo couldn't reach your other computer. Check the internet connection, or set Run on to this computer."
        ),
    };
    let Some(row) = chats.into_iter().find(|row| row["session"] == chat) else {
        if target != me {
            bail!(
                "This chat hasn't synced yet, so it can't run on another computer. Try again in a moment."
            );
        }
        return Ok(None);
    };
    let owner = row["deviceName"]
        .as_str()
        .unwrap_or("the other computer")
        .to_owned();
    if target != me {
        if input["files"]
            .as_array()
            .is_some_and(|files| !files.is_empty())
        {
            bail!("Attachments stay on this computer. Send them with Run on set to this computer.");
        }
        let prompt = match input
            .get("metadata")
            .filter(|metadata| metadata.is_object())
        {
            Some(metadata) => json!({"id":inbox,"text":input["text"],"metadata":metadata}),
            None => json!({"id":inbox,"text":input["text"]}),
        };
        remote::call(
            reqwest::Method::POST,
            "chats/handoff",
            Some(account.clone()),
            json!({"session":chat,"device":target,"fromDevice":me,"prompt":prompt}),
        )
        .await?;
        heat(session);
        let mut payload = json!({"text":input["text"]});
        if prompt.get("metadata").is_some() {
            payload["metadata"] = prompt["metadata"].clone();
        }
        return Ok(Some(json!({"data":{
            "id": inbox,
            "sessionID": session,
            "time": {"created": now()},
            "type": "user",
            "payload": payload,
            "delivery": "steer",
            "forwarded": target_name(&account, &target).await.unwrap_or(owner),
        }})));
    }
    if row["device"] == me {
        return Ok(None);
    }
    // Carry on here: catch up on what the owner wrote, then take the chat over. A sync under way may
    // be bringing in the same events, so this waits for it and looks again.
    let _sync = SYNC.lock().await;
    let Some(row) = listed(&account)
        .await?
        .into_iter()
        .find(|row| row["session"] == chat)
    else {
        return Ok(None);
    };
    if row["device"] == me {
        return Ok(None);
    }
    let local = session.to_owned();
    let have = catch_up(engine, &account, &row, &local).await?;
    let seq = row["seq"].as_u64().unwrap_or(0);
    if have != seq || !take(engine, &account, &chat, have, None).await? {
        bail!(
            "{owner} is still working on this chat. Wait for it to finish, or set Run on to {owner}."
        );
    }
    heat(session);
    Ok(None)
}

/// The account's chats, newest first.
async fn listed(account: &str) -> Result<Vec<Value>> {
    let listed = remote::call(
        reqwest::Method::POST,
        "chats/list",
        Some(account.to_owned()),
        json!({}),
    )
    .await?;
    Ok(serde_json::from_value(listed).unwrap_or_default())
}

async fn sync(engine: &Arc<Engine>, account: &str) -> Result<()> {
    let me = device(engine)?;
    let chats = listed(account).await?;
    let store = engine.clone();
    let (states, heads, links) = tokio::task::spawn_blocking(move || -> Result<_> {
        Ok((
            store.store.desktop_states()?,
            store.store.desktop_log_heads()?,
            store.store.desktop_meta_entries(LINKS)?,
        ))
    })
    .await??;
    let links: HashMap<String, Value> = links.into_iter().collect();
    let by_chat: HashMap<String, String> = links
        .iter()
        .filter_map(|(local, link)| Some((link["session"].as_str()?.to_owned(), local.clone())))
        .collect();
    let states: HashMap<String, Value> = states
        .into_iter()
        .filter_map(|state| Some((state["info"]["id"].as_str()?.to_owned(), state)))
        .collect();
    let rows: HashMap<&str, &Value> = chats
        .iter()
        .filter_map(|row| Some((row["session"].as_str()?, row)))
        .collect();
    for (chat, row) in &rows {
        let local = by_chat
            .get(*chat)
            .cloned()
            .or_else(|| states.contains_key(*chat).then(|| chat.to_string()));
        let result = match local {
            Some(local) if row["device"] == me => {
                upload(
                    engine,
                    account,
                    &me,
                    chat,
                    Some(row),
                    &local,
                    &states,
                    &heads,
                    &links,
                )
                .await
            }
            Some(local) => follow(engine, account, row, &local, links.get(&local)).await,
            None if row["updatedAt"].as_u64().unwrap_or(0) + RECENT_MS >= now() => {
                copy(engine, account, row).await.map(|_| ())
            }
            None => Ok(()),
        };
        if let Err(error) = result {
            eprintln!("chat sync: {chat}: {error:#}");
        }
    }
    for (local, state) in &states {
        let chat = links
            .get(local)
            .and_then(|link| link["session"].as_str())
            .unwrap_or(local);
        if rows.contains_key(chat) {
            continue;
        }
        let result = if links.contains_key(local) {
            // The chat left the account: its owner deleted it.
            remove_copy(engine, local).await
        } else if state["deleted"] != true
            && state["info"]["time"]["updated"].as_u64().unwrap_or(0) + RECENT_MS >= now()
        {
            upload(
                engine, account, &me, local, None, local, &states, &heads, &links,
            )
            .await
        } else {
            Ok(())
        };
        if let Err(error) = result {
            eprintln!("chat sync: {local}: {error:#}");
        }
    }
    Ok(())
}

/// Uploads the events of a chat this computer owns that the account doesn't have yet, numbered on
/// from the account's, and removes the chat from the account when it was deleted here.
#[allow(clippy::too_many_arguments)]
async fn upload(
    engine: &Arc<Engine>,
    account: &str,
    me: &str,
    chat: &str,
    row: Option<&Value>,
    local: &str,
    states: &HashMap<String, Value>,
    heads: &HashMap<String, u64>,
    links: &HashMap<String, Value>,
) -> Result<()> {
    let Some(state) = states.get(local) else {
        return Ok(());
    };
    let mut done = row.and_then(|row| row["seq"].as_u64()).unwrap_or(0);
    if state["deleted"] == true {
        if row.is_some() {
            forget(account, chat).await?;
        }
        return engine.store.desktop_put_meta(LINKS, local, None);
    }
    // Where this computer's log stands against the account's: as linked, or one to one for a
    // chat that started here and has always been uploaded from here.
    let mut local_done = links
        .get(local)
        .and_then(|link| link["localSeq"].as_u64())
        .unwrap_or(done);
    let head = heads.get(local).copied().unwrap_or(0);
    while local_done < head {
        let (store, id) = (engine.clone(), local.to_owned());
        let events = tokio::task::spawn_blocking(move || {
            store.store.desktop_log_raw(&id, local_done, BATCH)
        })
        .await??;
        let Some((last_local, _)) = events.last() else {
            break;
        };
        let last_local = *last_local;
        let mut gzip = GzEncoder::new(Vec::new(), Compression::default());
        for (index, (_, raw)) in events.iter().enumerate() {
            let mut event: Value = serde_json::from_str(raw)?;
            event["durable"]["seq"] = json!(done + index as u64 + 1);
            gzip.write_all(event.to_string().as_bytes())?;
            gzip.write_all(b"\n")?;
        }
        let info = &state["info"];
        let to = done + events.len() as u64;
        let answer = remote::call(
            reqwest::Method::POST,
            "chats/push",
            Some(account.to_owned()),
            json!({
                "session": chat,
                "device": me,
                "deviceName": device_name(),
                "title": info["title"],
                "directory": info["location"]["directory"],
                "createdAt": info["time"]["created"],
                "updatedAt": info["time"]["updated"],
                "fromSeq": done + 1,
                "toSeq": to,
                "data": STANDARD.encode(gzip.finish()?),
            }),
        )
        .await?;
        if answer["accepted"] != true {
            bail!(
                "the account is at event {} of this chat, not {done}",
                answer["seq"]
            );
        }
        done = to;
        local_done = last_local;
        engine.store.desktop_put_meta(
            LINKS,
            local,
            Some(&json!({"session":chat,"seq":done,"localSeq":local_done})),
        )?;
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

/// Deletes this computer's copy of a chat whose owner deleted it.
async fn remove_copy(engine: &Arc<Engine>, local: &str) -> Result<()> {
    let (store, local) = (engine.clone(), local.to_owned());
    let event = tokio::task::spawn_blocking(move || -> Result<Option<Value>> {
        let state = store.store.desktop_head(&local)?;
        store.store.desktop_put_meta(LINKS, &local, None)?;
        if state["deleted"] == true {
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
    Ok(())
}

/// Makes this computer's copy of a chat another computer owns, and returns its local ID.
async fn copy(engine: &Arc<Engine>, account: &str, row: &Value) -> Result<Option<String>> {
    let session = row["session"].as_str().context("chat ID missing")?;
    let events = settled(fetch(account, session, 0).await?);
    let Some(last) = events
        .last()
        .and_then(|event| event["durable"]["seq"].as_u64())
    else {
        return Ok(None);
    };
    let created = events
        .iter()
        .find(|event| event["type"] == "session.created")
        .map(|event| event["data"].clone())
        .unwrap_or_default();
    let local = id("ses");
    let (store, row, id) = (engine.clone(), row.clone(), local.clone());
    let stored = tokio::task::spawn_blocking(move || -> Result<Vec<Value>> {
        let directory = place(&store, row["directory"].as_str().unwrap_or_default());
        let project = store.store.desktop_project(&directory)?;
        let mut info = json!({
            "id": id,
            "projectID": project["id"],
            "title": row["title"],
            "agent": created.get("agent").cloned().unwrap_or(json!("build")),
            "location": {"directory": directory.to_string_lossy().trim_start_matches(r"\\?\")},
            "time": {"created": row["createdAt"], "updated": row["createdAt"]},
            "cost": 0,
            "tokens": tokens(),
        });
        if created["model"].is_object() {
            info["model"] = created["model"].clone();
        }
        let replay = local_events(&store, &events)?;
        let stored = store.store.desktop_replay(&id, Some(info), replay)?;
        let local_seq = stored
            .last()
            .and_then(|event| event["durable"]["seq"].as_u64());
        store.store.desktop_put_meta(
            LINKS,
            &id,
            Some(&json!({"session":row["session"],"seq":last,"localSeq":local_seq})),
        )?;
        Ok(stored)
    })
    .await??;
    // The app learns of the new chat; its messages load when it's opened.
    if let Some(created) = stored.into_iter().next() {
        engine.emit(created);
    }
    Ok(Some(local))
}

/// Adds the owner's newest events to this computer's copy of a chat, unless the user deleted the
/// copy here or wrote in it without taking it over (with sync off, say).
async fn follow(
    engine: &Arc<Engine>,
    account: &str,
    row: &Value,
    local: &str,
    link: Option<&Value>,
) -> Result<()> {
    let link = match link {
        Some(link) => link.clone(),
        // A chat that started here and was then taken over elsewhere: its log matched the
        // account's up to where this computer stopped uploading.
        None => {
            let (store, id) = (engine.clone(), local.to_owned());
            let head = tokio::task::spawn_blocking(move || store.store.desktop_log_heads())
                .await??
                .get(&id)
                .copied()
                .unwrap_or(0);
            let seq = head.min(row["seq"].as_u64().unwrap_or(0));
            json!({"session":row["session"],"seq":seq,"localSeq":head})
        }
    };
    if row["seq"].as_u64().unwrap_or(0) <= link["seq"].as_u64().unwrap_or(0) {
        return engine.store.desktop_put_meta(LINKS, local, Some(&link));
    }
    let (store, id, after) = (
        engine.clone(),
        local.to_owned(),
        link["localSeq"].as_u64().unwrap_or(0),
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
    catch_up_from(engine, account, row, local, link)
        .await
        .map(|_| ())
}

/// Brings this computer's copy of the chat in `row` up to the owner's last moment at rest, and
/// returns the account event it now matches.
async fn catch_up(engine: &Arc<Engine>, account: &str, row: &Value, local: &str) -> Result<u64> {
    let link = match link(engine, local)? {
        Some((_, link)) => link,
        None => {
            let (store, id) = (engine.clone(), local.to_owned());
            let head = tokio::task::spawn_blocking(move || store.store.desktop_log_heads())
                .await??
                .get(&id)
                .copied()
                .unwrap_or(0);
            let seq = head.min(row["seq"].as_u64().unwrap_or(0));
            json!({"session":row["session"],"seq":seq,"localSeq":head})
        }
    };
    catch_up_from(engine, account, row, local, link).await
}

async fn catch_up_from(
    engine: &Arc<Engine>,
    account: &str,
    row: &Value,
    local: &str,
    link: Value,
) -> Result<u64> {
    let have = link["seq"].as_u64().unwrap_or(0);
    let session = row["session"].as_str().context("chat ID missing")?;
    let events = if row["seq"].as_u64().unwrap_or(0) > have {
        settled(fetch(account, session, have).await?)
    } else {
        Vec::new()
    };
    let last = events
        .last()
        .and_then(|event| event["durable"]["seq"].as_u64())
        .unwrap_or(have);
    let (store, id) = (engine.clone(), local.to_owned());
    let stored = tokio::task::spawn_blocking(move || -> Result<Vec<Value>> {
        let replay = local_events(&store, &events)?;
        let stored = if replay.is_empty() {
            Vec::new()
        } else {
            store.store.desktop_replay(&id, None, replay)?
        };
        let mut link = link;
        link["seq"] = json!(last);
        if let Some(seq) = stored
            .last()
            .and_then(|event| event["durable"]["seq"].as_u64())
        {
            link["localSeq"] = json!(seq);
        }
        store.store.desktop_put_meta(LINKS, &id, Some(&link))?;
        Ok(stored)
    })
    .await??;
    if stored.len() <= LIVE_EVENTS {
        for event in stored {
            engine.emit(event);
        }
    }
    Ok(last)
}

/// Makes this computer the chat's owner, if the account is still at event `seq`.
async fn take(
    engine: &Arc<Engine>,
    account: &str,
    chat: &str,
    seq: u64,
    handoff: Option<&str>,
) -> Result<bool> {
    let answer = remote::call(
        reqwest::Method::POST,
        "chats/take",
        Some(account.to_owned()),
        json!({"session":chat,"device":device(engine)?,"name":device_name(),"seq":seq,"handoff":handoff}),
    )
    .await?;
    Ok(answer["taken"] == true)
}

/// Runs the messages other computers sent here: takes each chat over once its copy here has
/// caught up, records the message and starts the run.
async fn handoffs(engine: &Arc<Engine>, account: &str) -> Result<()> {
    let polled = remote::call(
        reqwest::Method::POST,
        "chats/poll",
        Some(account.to_owned()),
        json!({"device":device(engine)?,"name":device_name(),"platform":std::env::consts::OS}),
    )
    .await?;
    for failed in polled["failed"].as_array().into_iter().flatten() {
        if let Err(error) = report(engine, account, failed).await {
            eprintln!("chat sync: {error:#}");
        }
    }
    let waiting: Vec<Value> = serde_json::from_value(polled["waiting"].clone()).unwrap_or_default();
    if waiting.is_empty() {
        return Ok(());
    }
    let _sync = SYNC.lock().await;
    let rows = listed(account).await?;
    for handoff in waiting {
        if let Err(error) = run_handoff(engine, account, &rows, &handoff).await {
            let reason = format!("{error:#}");
            eprintln!("chat sync: handoff: {reason}");
            remote::call(
                reqwest::Method::POST,
                "chats/fail",
                Some(account.to_owned()),
                json!({"id":handoff["id"],"reason":reason}),
            )
            .await?;
        }
    }
    Ok(())
}

async fn run_handoff(
    engine: &Arc<Engine>,
    account: &str,
    rows: &[Value],
    handoff: &Value,
) -> Result<()> {
    let chat = handoff["session"].as_str().context("chat ID missing")?;
    let row = rows
        .iter()
        .find(|row| row["session"] == chat)
        .context("the chat is no longer in the account")?;
    let local = match local_of(engine, chat)? {
        Some(local) => local,
        None => copy(engine, account, row)
            .await?
            .context("the chat had nothing to copy yet")?,
    };
    // A computer that can't use the chat's model would take the chat and then never run it.
    engine
        .resolve_provider(&local)
        .with_context(|| format!("{} can't use this chat's model", device_name()))?;
    let have = if row["device"] == device(engine)? {
        row["seq"].as_u64().unwrap_or(0)
    } else {
        catch_up(engine, account, row, &local).await?
    };
    let id = handoff["id"].as_str().context("handoff ID missing")?;
    if have != row["seq"].as_u64().unwrap_or(0)
        || !take(engine, account, chat, have, Some(id)).await?
    {
        // The owner is still running it. Try again next tick, for a while.
        if handoff["createdAt"].as_u64().unwrap_or(0) + HANDOFF_WAIT_MS < now() {
            bail!("the chat was still running on {}", row["deviceName"]);
        }
        return Ok(());
    }
    let prompt = &handoff["prompt"];
    let mut payload = json!({"text":prompt["text"]});
    if prompt["metadata"].is_object() {
        payload["metadata"] = prompt["metadata"].clone();
    }
    engine.record(
        &local,
        "session.inbox.enqueued",
        json!({"inboxID":prompt["id"],"item":{"type":"user","payload":payload,"delivery":"steer"}}),
    )?;
    heat(&local);
    tokio::spawn(engine.clone().wake(local));
    Ok(())
}

/// Says in the chat that a message sent from here to another computer didn't run there, and why.
async fn report(engine: &Arc<Engine>, account: &str, failed: &Value) -> Result<()> {
    let chat = failed["session"].as_str().context("chat ID missing")?;
    let Some(local) = local_of(engine, chat)? else {
        return Ok(());
    };
    let name = target_name(account, failed["device"].as_str().unwrap_or_default())
        .await
        .unwrap_or_else(|| "The other computer".into());
    let text = format!(
        "{name} couldn't run your message ({}): {}",
        failed["prompt"]["text"]
            .as_str()
            .unwrap_or_default()
            .chars()
            .take(80)
            .collect::<String>(),
        failed["reason"].as_str().unwrap_or("no reason given"),
    );
    engine.record(
        &local,
        "session.synthetic",
        json!({"text":text,"metadata":{"handoff":failed["id"]}}),
    )?;
    Ok(())
}

/// The local chat that holds account chat `chat`: its linked copy, or the chat itself.
fn local_of(engine: &Engine, chat: &str) -> Result<Option<String>> {
    if let Some((local, _)) = engine
        .store
        .desktop_meta_entries(LINKS)?
        .into_iter()
        .find(|(_, link)| link["session"] == chat)
    {
        return Ok(Some(local));
    }
    Ok(engine
        .store
        .desktop_head(chat)
        .is_ok()
        .then(|| chat.to_owned()))
}

/// The account chat and link of local chat `local`, when it's a linked copy.
fn link(engine: &Engine, local: &str) -> Result<Option<(String, Value)>> {
    Ok(engine
        .store
        .desktop_meta_value(LINKS, local)?
        .and_then(|link| Some((link["session"].as_str()?.to_owned(), link))))
}

fn target(engine: &Engine, session: &str) -> Option<String> {
    match engine.store.desktop_meta_value(TARGETS, session) {
        Ok(Some(Value::String(target))) => Some(target),
        _ => None,
    }
}

async fn target_name(account: &str, target: &str) -> Option<String> {
    let devices = remote::call(
        reqwest::Method::POST,
        "chats/devices",
        Some(account.to_owned()),
        json!({}),
    )
    .await
    .ok()?;
    devices
        .as_array()?
        .iter()
        .find(|device| device["device"] == target)?["name"]
        .as_str()
        .map(str::to_owned)
}

fn heat(session: &str) {
    HOT_CHATS
        .lock()
        .unwrap()
        .get_or_insert_with(HashMap::new)
        .insert(session.to_owned(), Instant::now());
}

fn hot() -> bool {
    let mut chats = HOT_CHATS.lock().unwrap();
    let chats = chats.get_or_insert_with(HashMap::new);
    chats.retain(|_, at| at.elapsed() < HOT);
    !chats.is_empty()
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

/// Other computers' events as a local chat records them: a move goes to the matching folder here.
fn local_events(engine: &Engine, events: &[Value]) -> Result<Vec<(String, Value, u64)>> {
    events
        .iter()
        .map(|event| {
            let kind = event["type"].as_str().unwrap_or_default().to_owned();
            let mut data = event["data"].clone();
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
            .desktop_replay(copy, Some(info), local_events(&mac, &first).unwrap())
            .unwrap();
        let seen = first.len() as u64;

        // The original carries on; the copy takes only the new turn.
        turn(&pc.store, original, "msg_ccc", "msg_ddd", "Second answer");
        mac.store
            .desktop_replay(copy, None, local_events(&mac, &log(seen)).unwrap())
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
