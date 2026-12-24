//! Lets a test drive a real copy of Cryzo as a person would (see `packages/desktop-tauri/qa`). Only
//! in builds with the `qa` feature, which no build people install has, and only when CRYZO_QA_PORT
//! is set: it answers on this computer alone.
use crate::{browser, desktop::DesktopHost};
use axum::{
    Json, Router,
    routing::{get, post},
};
use serde_json::{Value, json};
use tauri::Manager;

pub fn start(app: &tauri::AppHandle) {
    let Some(port) = std::env::var("CRYZO_QA_PORT")
        .ok()
        .and_then(|port| port.parse::<u16>().ok())
    else {
        return;
    };
    let calls = app.clone();
    let host = app.clone();
    let router = Router::new()
        // The engine's own address and key, which the interface uses.
        .route(
            "/engine",
            get(move || async move { Json(host.state::<DesktopHost>().address()) }),
        )
        // The pane's pages as they really are, whatever the interface shows.
        .route("/tabs", get(|| async { Json(browser::tabs()) }))
        // Runs a DevTools call in Cryzo's interface ("main") or in the pane's page ("pane").
        .route(
            "/cdp",
            post(move |Json(call): Json<Value>| {
                let app = calls.clone();
                async move {
                    let webview = match call["target"].as_str() {
                        Some("main") => app.get_webview("main"),
                        _ => browser::pane(),
                    };
                    let answer = match webview {
                        Some(webview) => {
                            browser::answer(
                                &webview,
                                call["method"].as_str().unwrap_or_default(),
                                &call["params"],
                            )
                            .await
                        }
                        None => Err("no page".into()),
                    };
                    Json(match answer {
                        Ok(value) => json!({"ok": value}),
                        Err(error) => json!({"error": error}),
                    })
                }
            }),
        );
    tauri::async_runtime::spawn(async move {
        let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port))
            .await
            .expect("the test port is taken");
        axum::serve(listener, router)
            .await
            .expect("the test driver stopped");
    });
}
