//! Screen control asked for from the user's other computer, without an agent run.
use axum::{Router, body::Body, http::Request};
use cryzo_engine::service::{Engine, router};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use std::sync::Arc;
use tower::ServiceExt;

async fn call(app: &Router, method: &str, path: &str, body: Value) -> Value {
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method(method)
                .uri(path)
                .header("authorization", "Bearer local")
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    serde_json::from_slice(&bytes).unwrap_or(Value::Null)
}

/// The settings file is named by an environment variable, so this binary keeps to one test.
#[tokio::test]
async fn a_direct_step_follows_the_same_rules_as_a_run() {
    let directory = tempfile::tempdir().unwrap();
    let settings = directory.path().join("desktop-control.json");
    // SAFETY: the only test in this binary, before anything reads the environment.
    unsafe { std::env::set_var("CRYZO_DESKTOP_CONFIG", &settings) };
    let engine = Arc::new(Engine::open(&directory.path().join("sessions.sqlite")).unwrap());
    let app = router(engine, "local".into());
    let chat = call(
        &app,
        "POST",
        "/api/session",
        json!({"location":{"directory":directory.path()}}),
    )
    .await["data"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let path = format!("/api/session/{chat}/desktop");
    let step = |tool: &str, args: Value| {
        let (app, path, body) = (app.clone(), path.clone(), json!({"tool":tool,"args":args}));
        async move {
            call(&app, "POST", &path, body).await["error"]
                .as_str()
                .unwrap_or_default()
                .to_owned()
        }
    };

    assert!(
        step("windows", json!({})).await.contains("Computer use is off"),
        "off until its user turns it on"
    );

    std::fs::write(&settings, r#"{"enabled":true,"approval":"always"}"#).unwrap();
    for (tool, args) in [
        ("browser_open", json!({"url":"https://example.com"})),
        ("batch", json!({"steps":[{"tool":"browser_open","url":"https://example.com"}]})),
        ("shell", json!({})),
    ] {
        assert!(step(tool, args).await.contains("no screen tool"), "{tool}");
    }

    // Describing a step for its card starts desktop control, which other systems only allow with a
    // screen and permissions.
    if !cfg!(windows) {
        return;
    }
    let asked = async || {
        for _ in 0..200 {
            let waiting = call(
                &app,
                "GET",
                &format!("/api/session/{chat}/permission"),
                Value::Null,
            )
            .await["data"]
                .clone();
            if waiting[0].is_object() {
                return waiting[0].clone();
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        panic!("no approval card");
    };
    let no = tokio::spawn(step("launch", json!({"app":"an app that is not there"})));
    let card = asked().await;
    assert_eq!(card["metadata"]["operation"]["command"], "launch");
    call(
        &app,
        "POST",
        &format!(
            "/api/session/{chat}/permission/{}/reply",
            card["id"].as_str().unwrap()
        ),
        json!({"decision":"reject"}),
    )
    .await;
    assert!(no.await.unwrap().contains("said no"));

    // The other computer hung up: its card goes away instead of waiting for an answer to nothing.
    let gone = tokio::spawn(step("launch", json!({"app":"an app that is not there"})));
    asked().await;
    gone.abort();
    for _ in 0..200 {
        let waiting = call(
            &app,
            "GET",
            &format!("/api/session/{chat}/permission"),
            Value::Null,
        )
        .await;
        if waiting["data"] == json!([]) {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("the card outlived the request");
}
