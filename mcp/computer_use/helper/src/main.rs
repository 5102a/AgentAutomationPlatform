mod backend;
mod protocol;

use std::io::{self, BufRead, Write};

use serde_json::Value;

use crate::backend::{create_backend, DesktopBackend};
use crate::protocol::{
    A11yParams, ActionParams, CaptureParams, HelperRequest, HelperResponse,
    RequestPermissionsParams,
};

fn dispatch(backend: &dyn DesktopBackend, req: HelperRequest) -> HelperResponse {
    let id = req.id;
    let res: Result<Value, _> = match req.method.as_str() {
        "health" => backend
            .health()
            .map(|v| serde_json::to_value(v).unwrap_or(Value::Null)),
        "request_permissions" => {
            let p = serde_json::from_value::<RequestPermissionsParams>(req.params)
                .unwrap_or_default();
            backend
                .request_permissions(p)
                .map(|v| serde_json::to_value(v).unwrap_or(Value::Null))
        }
        "list_windows" => backend
            .list_windows()
            .map(|v| serde_json::to_value(v).unwrap_or(Value::Null)),
        "cursor_position" => backend
            .cursor_position()
            .map(|v| serde_json::to_value(v).unwrap_or(Value::Null)),
        "capture" => match serde_json::from_value::<CaptureParams>(req.params) {
            Ok(p) => backend
                .capture(p)
                .map(|v| serde_json::to_value(v).unwrap_or(Value::Null)),
            Err(e) => {
                return HelperResponse::err(id, "INVALID_PARAMS", format!("Invalid capture params: {e}"));
            }
        },
        "accessibility_tree" => match serde_json::from_value::<A11yParams>(req.params) {
            Ok(p) => backend
                .accessibility_tree(p)
                .map(|v| serde_json::to_value(v).unwrap_or(Value::Null)),
            Err(e) => {
                return HelperResponse::err(id, "INVALID_PARAMS", format!("Invalid a11y params: {e}"));
            }
        },
        "perform_action" => match serde_json::from_value::<ActionParams>(req.params) {
            Ok(p) => backend
                .perform_action(p)
                .map(|v| serde_json::to_value(v).unwrap_or(Value::Null)),
            Err(e) => {
                return HelperResponse::err(id, "INVALID_PARAMS", format!("Invalid action params: {e}"));
            }
        },
        "ping" => Ok(serde_json::json!({ "pong": true })),
        other => {
            return HelperResponse::err(id, "UNKNOWN_METHOD", format!("Unknown method: {other}"));
        }
    };

    match res {
        Ok(val) => HelperResponse::ok(id, val),
        Err(err) => HelperResponse::err(id, err.code, err.message),
    }
}

fn main() {
    let backend = create_backend();
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = stdout.lock();

    for line in stdin.lock().lines() {
        let Ok(line) = line else {
            break;
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let resp = match serde_json::from_str::<HelperRequest>(trimmed) {
            Ok(req) => dispatch(backend.as_ref(), req),
            Err(e) => HelperResponse::err(
                "".to_string(),
                "PARSE_ERROR",
                format!("Failed to parse NDJSON request: {e}"),
            ),
        };
        if let Ok(json) = serde_json::to_string(&resp) {
            let _ = writeln!(out, "{json}");
            let _ = out.flush();
        }
    }
}
