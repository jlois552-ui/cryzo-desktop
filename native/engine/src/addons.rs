//! Optional features. This build has none.
use crate::service::Engine;
use axum::Router;
use serde_json::Value;
use std::sync::Arc;

pub fn router(_engine: Arc<Engine>) -> Router {
    Router::new()
}
/// Extra agent tools, as function definitions.
pub fn tool_definitions() -> Vec<Value> {
    Vec::new()
}
pub fn handles(_name: &str) -> bool {
    false
}
pub fn needs_approval(_name: &str, _arguments: &Value) -> bool {
    false
}
pub async fn run(
    _engine: &Engine,
    _session: &str,
    _call: &str,
    name: &str,
    _arguments: &Value,
) -> anyhow::Result<Value> {
    anyhow::bail!("unknown tool {name}")
}
