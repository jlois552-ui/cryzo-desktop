use axum::{
    Json, Router,
    body::Body,
    http::{Request, StatusCode},
    routing::post,
};
use cryzo_engine::{
    catalog::{Api, Catalog, Model, Provider},
    native_sessions::ResolvedProvider,
    service::{Engine, router},
};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use tower::ServiceExt;

async fn call(app: &Router, method: &str, path: &str, input: Value) -> (StatusCode, Value) {
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method(method)
                .uri(path)
                .header("authorization", "Bearer native-test")
                .header("content-type", "application/json")
                .body(if input.is_null() {
                    Body::empty()
                } else {
                    Body::from(input.to_string())
                })
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap()
        },
    )
}
async fn fixture() -> (String, Arc<AtomicUsize>, tokio::task::JoinHandle<()>) {
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/v1", listener.local_addr().unwrap());
    let app=Router::new().route("/v1/chat/completions",post(move|Json(body):Json<Value>|{let counter=counter.clone();async move {
        assert_eq!(body["model"],"fixture-model");
        let step=counter.fetch_add(1,Ordering::SeqCst);
        let event=if step==0{json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"write-1","function":{"name":"write","arguments":json!({"path":"result.txt","content":"Native agent wrote this."}).to_string()}}]},"finish_reason":"tool_calls"}]})}
            else {assert_eq!(body["messages"].as_array().unwrap().last().unwrap()["role"],"tool");json!({"choices":[{"delta":{"content":"Saved the file."},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":4}})};
        ([("content-type","text/event-stream")],format!("data: {event}\n\ndata: [DONE]\n\n"))
    }}));
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (url, calls, server)
}
fn engine(path: &std::path::Path, url: &str) -> Arc<Engine> {
    let engine = Engine::open(&path.join("native.sqlite")).unwrap();
    engine.set_catalog(Catalog {
        upstream_commit: "fixture".into(),
        providers: vec![Provider {
            id: "fixture".into(),
            name: "Fixture".into(),
            credential_env: vec![],
            models: vec![Model {
                id: "fixture-model".into(),
                name: "Fixture".into(),
                apis: vec![Api {
                    protocol: "chat-completions".into(),
                    base_url: Some(url.into()),
                    compatibility: json!({}),
                }],
                details: json!({"capabilities":{"tools":{"supported":true}}}),
            }],
        }],
    });
    engine.store.desktop_put_meta("credentials","cred_fixture",Some(&json!({"id":"cred_fixture","integrationID":"fixture","label":"Fixture reference","active":true,"value":{"type":"external","methodID":"native-keyring"}}))).unwrap();
    Arc::new(engine)
}
async fn admitted(app: &Router, path: &std::path::Path) -> String {
    let (status,created)=call(app,"POST","/api/session",json!({"location":{"directory":path.to_string_lossy()},"model":{"providerID":"fixture","id":"fixture-model"}})).await;
    assert_eq!(status, 200);
    let id = created["data"]["id"].as_str().unwrap().to_owned();
    let (status, _) = call(
        app,
        "POST",
        &format!("/api/session/{id}/prompt"),
        json!({"id":"msg_fixture","text":"Write result.txt\n\nHidden context","metadata":{"displayText":"Write result.txt"},"resume":false}),
    )
    .await;
    assert_eq!(status, 200);
    let (status, retried) = call(
        app,
        "POST",
        &format!("/api/session/{id}/prompt"),
        json!({"id":"msg_fixture","text":"Do something different","resume":false}),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(
        retried["data"]["payload"]["text"],
        "Write result.txt\n\nHidden context"
    );
    assert_eq!(
        retried["data"]["payload"]["metadata"]["displayText"],
        "Write result.txt"
    );
    id
}
async fn pending(app: &Router, id: &str) -> String {
    tokio::time::timeout(std::time::Duration::from_secs(15), async {
        loop {
            let (_, value) = call(
                app,
                "GET",
                &format!("/api/session/{id}/permission"),
                Value::Null,
            )
            .await;
            if let Some(permission) = value["data"].as_array().and_then(|items| items.first()) {
                return permission["id"].as_str().unwrap().to_owned();
            }
            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap()
}
async fn idle(app: &Router) {
    tokio::time::timeout(std::time::Duration::from_secs(15), async {
        loop {
            let (_, value) = call(app, "GET", "/api/session/active", Value::Null).await;
            if value["data"].as_object().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn real_agent_waits_for_exact_approval_writes_and_restores_history() {
    let (url, calls, server) = fixture().await;
    let temp = tempfile::tempdir().unwrap();
    let engine = engine(temp.path(), &url);
    let app = router(engine.clone(), "native-test".into());
    let id = admitted(&app, temp.path()).await;
    engine
        .clone()
        .start_session(
            id.clone(),
            ResolvedProvider {
                endpoint: url.clone(),
                secret: "fixture-secret".into(),
                model: json!({"providerID":"fixture","id":"fixture-model"}),
            },
        )
        .await
        .unwrap();
    let request = pending(&app, &id).await;
    assert!(!temp.path().join("result.txt").exists());
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    let (status, _) = call(
        &app,
        "POST",
        &format!("/api/session/ses_other/permission/{request}/reply"),
        json!({"decision":"once"}),
    )
    .await;
    assert_eq!(status, 400);
    let (status, _) = call(
        &app,
        "POST",
        &format!("/api/session/{id}/permission/{request}/reply"),
        json!({"decision":"once"}),
    )
    .await;
    assert_eq!(status, 204);
    idle(&app).await;
    assert_eq!(
        std::fs::read_to_string(temp.path().join("result.txt")).unwrap(),
        "Native agent wrote this."
    );
    let (_, messages) = call(
        &app,
        "GET",
        &format!("/api/session/{id}/message"),
        Value::Null,
    )
    .await;
    assert_eq!(messages["data"].as_array().unwrap().len(), 4);
    assert_eq!(messages["data"][2]["content"][0]["text"], "Saved the file.");
    assert_eq!(messages["data"][3]["type"], "idle");
    let (status, _) = call(
        &app,
        "POST",
        &format!("/api/session/{id}/prompt"),
        json!({"id":"msg_fixture","text":"Retried after completion"}),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    if let Some(path) = std::env::var_os("CRYZO_CONTRACT_CAPTURE") {
        let mut capture = json!({"session":engine.store.desktop_state(&id).unwrap()["info"],"messages":messages["data"],"events":engine.store.desktop_log(&id,0).unwrap()});
        for resource in ["agent", "model", "provider", "integration"] {
            let (_, response) = call(&app, "GET", &format!("/api/{resource}"), Value::Null).await;
            capture[resource] = response["data"].clone();
        }
        std::fs::write(path, capture.to_string()).unwrap();
    }
    let (status, _) = call(
        &app,
        "POST",
        &format!("/api/session/{id}/permission/{request}/reply"),
        json!({"decision":"once"}),
    )
    .await;
    assert_eq!(status, 400);
    drop(app);
    drop(engine);
    let recovered = Engine::open(&temp.path().join("native.sqlite")).unwrap();
    let state = recovered.store.desktop_state(&id).unwrap();
    assert_eq!(state["info"]["outcome"], "succeeded");
    assert_eq!(state["messages"], messages["data"]);
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    if let Some(destination) = std::env::var_os("CRYZO_UI_FIXTURE") {
        drop(recovered);
        let directory = temp.keep();
        std::fs::copy(
            directory.join("native.sqlite"),
            directory.join("cryzo.sqlite"),
        )
        .unwrap();
        std::fs::write(destination, directory.to_string_lossy().as_bytes()).unwrap();
    }
    server.abort();
}
#[tokio::test]
async fn interrupt_cancels_pending_write_without_effects() {
    let (url, calls, server) = fixture().await;
    let temp = tempfile::tempdir().unwrap();
    let engine = engine(temp.path(), &url);
    let app = router(engine.clone(), "native-test".into());
    let id = admitted(&app, temp.path()).await;
    engine
        .clone()
        .start_session(
            id.clone(),
            ResolvedProvider {
                endpoint: url,
                secret: "fixture-secret".into(),
                model: json!({"providerID":"fixture","id":"fixture-model"}),
            },
        )
        .await
        .unwrap();
    let request = pending(&app, &id).await;
    let (status, response) = call(
        &app,
        "POST",
        &format!("/api/session/{id}/interrupt"),
        json!({}),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(response["interrupted"], true);
    idle(&app).await;
    assert!(!temp.path().join("result.txt").exists());
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        engine.store.desktop_state(&id).unwrap()["info"]["outcome"],
        "interrupted"
    );
    let state = engine.store.desktop_state(&id).unwrap();
    let reply = state["messages"]
        .as_array()
        .unwrap()
        .iter()
        .rfind(|message| message["type"] == "assistant")
        .unwrap();
    assert_eq!(reply["error"]["type"], "Interrupted");
    let (status, _) = call(
        &app,
        "POST",
        &format!("/api/session/{id}/permission/{request}/reply"),
        json!({"decision":"once"}),
    )
    .await;
    assert_eq!(status, 400);
    server.abort();
}
#[tokio::test]
async fn native_pty_runs_a_process_and_tickets_cannot_be_reused() {
    let temp = tempfile::tempdir().unwrap();
    let engine = Engine::open(&temp.path().join("pty.sqlite")).unwrap();
    let input = if cfg!(windows) {
        json!({"command":"cmd.exe","args":["/D","/Q","/C","echo NATIVE_PTY_OK&cd"]})
    } else {
        json!({"command":"/bin/sh","args":["-c","printf NATIVE_PTY_OK; pwd"]})
    };
    let info = engine.ptys.create(temp.path(), &input).unwrap();
    let id = info["id"].as_str().unwrap();
    let ticket = engine.ptys.ticket(id, temp.path()).unwrap();
    let pty = engine.ptys.connect(id, temp.path(), &ticket).unwrap();
    assert!(engine.ptys.connect(id, temp.path(), &ticket).is_err());
    let folder = temp.path().file_name().unwrap().to_string_lossy();
    let output = tokio::time::timeout(std::time::Duration::from_secs(20), async {
        loop {
            let (chunks, _, _) = pty.attach(None).unwrap();
            let text = chunks
                .into_iter()
                .map(|chunk| chunk.text)
                .collect::<String>();
            if text.contains("NATIVE_PTY_OK") && text.contains(folder.as_ref()) {
                break text;
            }
            let _ = pty.write(b"\x1b[1;1R");
            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap();
    assert!(output.contains("NATIVE_PTY_OK"));
    assert!(!output.contains(r"\\?\"));
    // The shell has ended, so its console closes and its output ends.
    tokio::time::timeout(std::time::Duration::from_secs(20), async {
        while !pty.drained() {
            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        }
    })
    .await
    .expect("the terminal never ended");
    assert!(pty.update(&json!({"size":{"rows":32,"cols":100}})).is_err());
    engine.ptys.remove(id, temp.path()).unwrap();
}

#[cfg(windows)]
#[tokio::test]
async fn closing_a_terminal_ends_what_runs_in_it() {
    let temp = tempfile::tempdir().unwrap();
    let engine = Engine::open(&temp.path().join("pty.sqlite")).unwrap();
    // Writes to a file, so the test sees when it runs and whether it still does.
    let input =
        json!({"command":"cmd.exe","args":["/D","/Q","/C","ping -n 60 127.0.0.1 > beat.txt"]});
    let info = engine.ptys.create(temp.path(), &input).unwrap();
    let id = info["id"].as_str().unwrap();
    let ticket = engine.ptys.ticket(id, temp.path()).unwrap();
    let pty = engine.ptys.connect(id, temp.path(), &ticket).unwrap();
    pty.update(&json!({"size":{"rows":32,"cols":100}})).unwrap();
    let beat = temp.path().join("beat.txt");
    tokio::time::timeout(std::time::Duration::from_secs(20), async {
        while std::fs::metadata(&beat).map_or(0, |file| file.len()) == 0 {
            let _ = pty.write(b"\x1b[1;1R");
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    engine.ptys.remove(id, temp.path()).unwrap();
    // Windows refuses to delete a file a running program has open.
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        while std::fs::remove_file(&beat).is_err() {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("the program is still running");
}

/// Answers the given way on each model call in turn, the last way from then on.
async fn flaky(replies: &'static [&'static str]) -> (String, Arc<AtomicUsize>) {
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/v1", listener.local_addr().unwrap());
    let app = Router::new().route(
        "/v1/chat/completions",
        post(move || {
            let step = counter.fetch_add(1, Ordering::SeqCst);
            async move {
                let part = |text: &str, finish: Value| {
                    format!(
                        "data: {}\n\n",
                        json!({"choices":[{"delta":{"content":text},"finish_reason":finish}]})
                    )
                };
                let (status, body) = match replies[step.min(replies.len() - 1)] {
                    "cut" => (200, part("Half an ans", Value::Null)),
                    "down" => (503, String::new()),
                    "refused" => (400, String::new()),
                    _ => (
                        200,
                        part("The whole answer.", json!("stop")) + "data: [DONE]\n\n",
                    ),
                };
                (
                    axum::http::StatusCode::from_u16(status).unwrap(),
                    [("content-type", "text/event-stream")],
                    body,
                )
            }
        }),
    );
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (url, calls)
}

async fn run(url: &str) -> (Value, Vec<Value>) {
    let temp = tempfile::tempdir().unwrap();
    let engine = engine(temp.path(), url);
    let mut live = engine.subscribe_events();
    let app = router(engine.clone(), "native-test".into());
    let id = admitted(&app, temp.path()).await;
    engine
        .clone()
        .start_session(
            id.clone(),
            ResolvedProvider {
                endpoint: url.into(),
                secret: "fixture-secret".into(),
                model: json!({"providerID":"fixture","id":"fixture-model"}),
            },
        )
        .await
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(40), async {
        while engine.store.desktop_head(&id).unwrap()["status"] != "idle" {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    let mut events = Vec::new();
    while let Ok(event) = live.try_recv() {
        events.push(event);
    }
    // Other computers, some on older releases, replay this log: no event they don't know.
    assert!(
        !engine
            .store
            .desktop_log(&id, 0)
            .unwrap()
            .iter()
            .any(|event| event["type"] == "session.retry.scheduled")
    );
    (engine.store.desktop_state(&id).unwrap(), events)
}

#[tokio::test]
async fn an_answer_that_is_cut_off_starts_over_by_itself() {
    let (url, calls) = flaky(&["cut", "down", "whole"]).await;
    let (state, events) = run(&url).await;
    assert_eq!(calls.load(Ordering::SeqCst), 3);
    assert_eq!(state["info"]["outcome"], "succeeded");
    let answers: Vec<_> = state["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|message| message["type"] == "assistant")
        .collect();
    assert_eq!(answers.len(), 1);
    assert!(answers[0]["error"].is_null());
    let text: String = answers[0]["content"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|part| part["text"].as_str())
        .collect();
    assert_eq!(text, "The whole answer.");
    let retries: Vec<_> = events
        .iter()
        .filter(|event| event["type"] == "session.retry.scheduled")
        .map(|event| event["data"]["attempt"].clone())
        .collect();
    assert_eq!(retries, vec![json!(1), json!(2)]);
}

#[tokio::test]
async fn a_refusal_or_a_lasting_outage_still_ends_the_run() {
    let (url, calls) = flaky(&["refused"]).await;
    let (state, _) = run(&url).await;
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(state["info"]["outcome"], "failed");
    let (url, calls) = flaky(&["cut"]).await;
    let (state, _) = run(&url).await;
    assert_eq!(calls.load(Ordering::SeqCst), 3);
    assert_eq!(state["info"]["outcome"], "failed");
    let last = state["messages"].as_array().unwrap().last().unwrap();
    assert!(
        last["error"]["message"]
            .as_str()
            .unwrap()
            .contains("cut off before it finished")
    );
}

#[tokio::test]
async fn a_chat_is_named_found_by_its_words_and_allowed_once_for_its_edits() {
    // Writes two files, says what it did, and names the chat when asked to.
    let names = Arc::new(AtomicUsize::new(0));
    let named = names.clone();
    let steps = Arc::new(AtomicUsize::new(0));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/v1", listener.local_addr().unwrap());
    let provider = Router::new().route("/v1/chat/completions", post(move |Json(body): Json<Value>| {
        let (names, steps) = (named.clone(), steps.clone());
        async move {
            let messages = body["messages"].as_array().unwrap();
            let naming = messages[0]["content"].as_str().unwrap().starts_with("You name conversations");
            let event = if naming {
                names.fetch_add(1, Ordering::SeqCst);
                // The same text as the chat's own request, so a free message is counted once.
                assert_eq!(messages[1], json!({"role":"user","content":"Write result.txt\n\nHidden context"}));
                assert_eq!(messages.len(), 2);
                assert!(body.get("tools").is_none());
                json!({"choices":[{"delta":{"content":"\"Result file.\""},"finish_reason":"stop"}]})
            } else {
                match steps.fetch_add(1, Ordering::SeqCst) {
                    step @ (0 | 1) => json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":format!("write-{step}"),"function":{"name":"write","arguments":json!({"path":format!("file-{step}.txt"),"content":"hello"}).to_string()}}]},"finish_reason":"tool_calls"}]}),
                    2 => json!({"choices":[{"delta":{"content":"I saved both of them. The second one holds a purple elephant, 100% of it."},"finish_reason":"stop"}]}),
                    _ => json!({"choices":[{"delta":{"content":"Again."},"finish_reason":"stop"}]}),
                }
            };
            ([("content-type", "text/event-stream")], format!("data: {event}\n\ndata: [DONE]\n\n"))
        }
    }));
    let server = tokio::spawn(async move { axum::serve(listener, provider).await.unwrap() });
    let temp = tempfile::tempdir().unwrap();
    let engine = engine(temp.path(), &url);
    engine.name_chats();
    let app = router(engine.clone(), "native-test".into());
    let id = admitted(&app, temp.path()).await;
    let title = || engine.store.desktop_head(&id).unwrap()["info"]["title"].clone();
    assert_eq!(title(), "Write result.txt");
    let resolved = || ResolvedProvider {
        endpoint: url.clone(),
        secret: "fixture-secret".into(),
        model: json!({"providerID":"fixture","id":"fixture-model"}),
    };
    engine
        .clone()
        .start_session(id.clone(), resolved())
        .await
        .unwrap();
    let request = pending(&app, &id).await;
    let (_, asked) = call(
        &app,
        "GET",
        &format!("/api/session/{id}/permission"),
        Value::Null,
    )
    .await;
    assert_eq!(asked["data"][0]["save"], json!(["write"]));
    assert_eq!(asked["data"][0]["metadata"]["creates"], true);
    let (status, _) = call(
        &app,
        "POST",
        &format!("/api/session/{id}/permission/{request}/reply"),
        json!({"decision":"always"}),
    )
    .await;
    assert_eq!(status, 204);
    // Nobody answers a second request, so finishing means the second edit didn't ask.
    idle(&app).await;
    assert!(temp.path().join("file-0.txt").exists());
    assert!(temp.path().join("file-1.txt").exists());
    assert_eq!(title(), "Result file");

    let search = |text: &'static str| {
        let app = app.clone();
        async move {
            let (_, found) = call(
                &app,
                "GET",
                &format!("/api/session?messages=true&search={text}"),
                Value::Null,
            )
            .await;
            found
        }
    };
    let found = search("purple+elephant").await;
    assert_eq!(found["data"][0]["id"], id.as_str());
    assert_eq!(
        found["matches"][&id],
        "…The second one holds a purple elephant, 100% of it."
    );
    // Every word counts, wildcards are plain characters, and tools' input isn't conversation.
    assert_eq!(
        search("elephant+saved").await["data"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(search("100%25").await["data"].as_array().unwrap().len(), 1);
    assert!(search("9%25").await["data"].as_array().unwrap().is_empty());
    assert!(
        search("file-1").await["data"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    let (_, titles) = call(&app, "GET", "/api/session?search=elephant", Value::Null).await;
    assert!(titles["data"].as_array().unwrap().is_empty());

    // Messages saved before search read them are found too, after they're noted once.
    rusqlite::Connection::open(temp.path().join("native.sqlite"))
        .unwrap()
        .execute("DELETE FROM desktop_words", [])
        .unwrap();
    assert!(
        search("elephant").await["data"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    engine.note_old_words().unwrap();
    assert_eq!(
        search("elephant").await["data"].as_array().unwrap().len(),
        1
    );

    // A name is written once, and never over the user's.
    call(
        &app,
        "PATCH",
        &format!("/api/session/{id}"),
        json!({"title":"Mine"}),
    )
    .await;
    call(
        &app,
        "POST",
        &format!("/api/session/{id}/prompt"),
        json!({"id":"msg_second","text":"Again","resume":false}),
    )
    .await;
    engine
        .clone()
        .start_session(id.clone(), resolved())
        .await
        .unwrap();
    idle(&app).await;
    assert_eq!(title(), "Mine");
    assert_eq!(names.load(Ordering::SeqCst), 1);
    server.abort();
}

#[tokio::test]
async fn chats_from_before_naming_take_their_first_message() {
    let temp = tempfile::tempdir().unwrap();
    let engine = engine(temp.path(), "http://127.0.0.1:9/v1");
    let app = router(engine.clone(), "native-test".into());
    let id = admitted(&app, temp.path()).await;
    engine
        .store
        .desktop_append(
            &id,
            "session.inbox.delivered",
            json!({"inboxID":"msg_fixture"}),
        )
        .unwrap();
    engine
        .store
        .desktop_append(&id, "session.renamed", json!({"title":"New session"}))
        .unwrap();
    let before = engine.store.desktop_head(&id).unwrap()["info"]["time"].clone();
    assert_eq!(engine.name_old_chats().unwrap(), 1);
    let head = engine.store.desktop_head(&id).unwrap();
    assert_eq!(head["info"]["title"], "Write result.txt");
    assert_eq!(head["info"]["time"], before);
    assert_eq!(engine.name_old_chats().unwrap(), 0);
}

#[cfg(windows)]
#[tokio::test]
async fn ctrl_c_stops_what_runs_in_a_terminal() {
    let temp = tempfile::tempdir().unwrap();
    let engine = Engine::open(&temp.path().join("pty.sqlite")).unwrap();
    let input =
        json!({"command":"cmd.exe","args":["/D","/Q","/C","ping -n 60 127.0.0.1 > beat.txt"]});
    let info = engine.ptys.create(temp.path(), &input).unwrap();
    let id = info["id"].as_str().unwrap();
    let ticket = engine.ptys.ticket(id, temp.path()).unwrap();
    let pty = engine.ptys.connect(id, temp.path(), &ticket).unwrap();
    let beat = temp.path().join("beat.txt");
    tokio::time::timeout(std::time::Duration::from_secs(20), async {
        while std::fs::metadata(&beat).map_or(0, |file| file.len()) == 0 {
            let _ = pty.write(b"\x1b[1;1R");
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    pty.write(b"\x03").unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        while pty.info()["status"] != "exited" {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("Ctrl+C did nothing");
    engine.ptys.remove(id, temp.path()).unwrap();
}
