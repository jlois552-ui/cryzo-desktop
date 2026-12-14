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
use std::sync::{Arc, Mutex};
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
    let value = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap()
    };
    (status, value)
}

fn question(id: &str, text: &str, options: &[&str]) -> Value {
    let options = options
        .iter()
        .map(|label| json!({"label":label}))
        .collect::<Vec<_>>();
    let arguments = json!({"questions":[{"question":text,"header":"Choice","options":options}]});
    json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":id,"function":{"name":"question","arguments":arguments.to_string()}}]},"finish_reason":"tool_calls"}]})
}

/// A scripted model: asks a question, then whether to start, then answers in build mode. Every
/// request body is kept so the test can check what the model was sent.
async fn model() -> (String, Arc<Mutex<Vec<Value>>>, tokio::task::JoinHandle<()>) {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/v1", listener.local_addr().unwrap());
    let app = Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let log = log.clone();
            async move {
                let step = {
                    let mut log = log.lock().unwrap();
                    log.push(body);
                    log.len() - 1
                };
                let event = match step {
                    0 => question("q-1", "Which storage?", &["SQLite (Recommended)", "Files"]),
                    1 => question("q-2", "Ready to build?", &["Start building", "Keep planning"]),
                    2 => json!({"choices":[{"delta":{"content":"Starting now."},"finish_reason":"stop"}]}),
                    _ => json!({"choices":[{"delta":{"content":"Built it."},"finish_reason":"stop"}]}),
                };
                (
                    [("content-type", "text/event-stream")],
                    format!("data: {event}\n\ndata: [DONE]\n\n"),
                )
            }
        }),
    );
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (url, seen, server)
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
    Arc::new(engine)
}

/// Waits for the next question card and answers its first question.
async fn answer(app: &Router, id: &str, choice: &str) {
    let form = tokio::time::timeout(std::time::Duration::from_secs(15), async {
        loop {
            let (_, value) =
                call(app, "GET", &format!("/api/session/{id}/form"), Value::Null).await;
            if let Some(form) = value["data"].as_array().and_then(|forms| forms.first()) {
                return form.clone();
            }
            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(form["metadata"]["kind"], "question");
    assert_eq!(form["fields"][0]["type"], "string");
    assert_eq!(form["fields"][0]["custom"], true);
    let form_id = form["id"].as_str().unwrap();
    let (status, _) = call(
        app,
        "POST",
        &format!("/api/session/{id}/form/{form_id}/reply"),
        json!({"answer":{"q0":choice}}),
    )
    .await;
    assert_eq!(status, 204);
}

fn tool_names(body: &Value) -> Vec<String> {
    body["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|tool| tool["function"]["name"].as_str().map(str::to_owned))
        .collect()
}

#[tokio::test]
async fn plan_mode_asks_questions_and_start_building_carries_on_in_build_mode() {
    let (url, seen, server) = model().await;
    let temp = tempfile::tempdir().unwrap();
    let engine = engine(temp.path(), &url);
    let app = router(engine.clone(), "native-test".into());
    let (status, created) = call(
        &app,
        "POST",
        "/api/session",
        json!({"location":{"directory":temp.path().to_string_lossy()},"model":{"providerID":"fixture","id":"fixture-model"}}),
    )
    .await;
    assert_eq!(status, 200);
    let id = created["data"]["id"].as_str().unwrap().to_owned();
    let (status, _) = call(
        &app,
        "POST",
        &format!("/api/session/{id}/agent"),
        json!({"agent":"plan"}),
    )
    .await;
    assert_eq!(status, 204);
    let (status, _) = call(
        &app,
        "POST",
        &format!("/api/session/{id}/prompt"),
        json!({"id":"msg_plan","text":"Plan a notes app","resume":false}),
    )
    .await;
    assert_eq!(status, 200);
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

    answer(&app, &id, "SQLite (Recommended)").await;
    answer(&app, &id, "Start building").await;
    tokio::time::timeout(std::time::Duration::from_secs(15), async {
        loop {
            let (_, active) = call(&app, "GET", "/api/session/active", Value::Null).await;
            if seen.lock().unwrap().len() >= 4 && active["data"].as_object().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap();

    let seen = seen.lock().unwrap().clone();
    assert_eq!(seen.len(), 4);
    // Plan mode offers the question tool but nothing that changes files or runs commands.
    let planning = tool_names(&seen[0]);
    assert!(planning.contains(&"question".to_owned()));
    assert!(!planning.contains(&"write".to_owned()));
    assert!(
        seen[0]["messages"][0]["content"]
            .as_str()
            .unwrap()
            .contains("Start building")
    );
    let last = |body: &Value| body["messages"].as_array().unwrap().last().unwrap().clone();
    assert!(
        last(&seen[1])["content"]
            .to_string()
            .contains("\\\"Which storage?\\\"=\\\"SQLite (Recommended)\\\"")
    );
    assert!(
        last(&seen[2])["content"]
            .to_string()
            .contains("chose Start building")
    );
    // The next run builds: the write tool is back, and it starts from the queued instruction.
    assert!(tool_names(&seen[3]).contains(&"write".to_owned()));
    assert!(
        last(&seen[3])["content"]
            .to_string()
            .contains("Start building the plan.")
    );
    assert_eq!(
        engine.store.desktop_head(&id).unwrap()["info"]["agent"],
        "build"
    );
    let (_, forms) = call(&app, "GET", &format!("/api/session/{id}/form"), Value::Null).await;
    assert_eq!(forms["data"], json!([]));
    server.abort();
}

#[tokio::test]
async fn answering_a_question_that_is_gone_or_from_another_session_is_refused() {
    let temp = tempfile::tempdir().unwrap();
    let engine = engine(temp.path(), "http://127.0.0.1:9/v1");
    let app = router(engine, "native-test".into());
    let (status, _) = call(
        &app,
        "POST",
        "/api/session/ses_missing/form/frm_missing/reply",
        json!({"answer":{"q0":"Yes"}}),
    )
    .await;
    assert_eq!(status, 400);
    let (status, _) = call(
        &app,
        "DELETE",
        "/api/session/ses_missing/form/frm_missing",
        Value::Null,
    )
    .await;
    assert_eq!(status, 400);
}
