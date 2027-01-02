use std::collections::BTreeMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Deserialize)]
pub struct HelperRequest {
    pub id: String,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Serialize)]
pub struct HelperResponse {
    pub id: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<HelperError>,
}

#[derive(Debug, Clone, Serialize)]
pub struct HelperError {
    pub code: String,
    pub message: String,
}

impl HelperResponse {
    pub fn ok(id: String, result: Value) -> Self {
        Self {
            id,
            ok: true,
            result: Some(result),
            error: None,
        }
    }

    pub fn err(id: String, code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            id,
            ok: false,
            result: None,
            error: Some(HelperError {
                code: code.into(),
                message: message.into(),
            }),
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthResult {
    pub platform: String,
    pub accessibility_trusted: bool,
    pub screen_recording_granted: bool,
    pub ready: bool,
    pub hints: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<BTreeMap<String, bool>>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestPermissionsParams {
    #[serde(default = "default_true")]
    pub open_settings: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayInfo {
    pub id: u32,
    pub is_main: bool,
    pub bounds: Rect,
    pub pixel_width: u32,
    pub pixel_height: u32,
    pub scale_factor: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowInfo {
    pub window_id: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_window_id: Option<u64>,
    pub pid: i32,
    pub app_name: String,
    pub title: String,
    pub bounds: Rect,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_id: Option<u32>,
    pub focused: bool,
    pub sensitive: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListWindowsResult {
    pub platform: String,
    pub displays: Vec<DisplayInfo>,
    pub windows: Vec<WindowInfo>,
    pub focused_app: Option<String>,
    pub focused_pid: Option<i32>,
    pub focused_window_id: Option<u64>,
    pub cursor: Point,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureParams {
    #[serde(default = "default_capture_mode")]
    pub mode: String, // "full" | "window"
    pub display_id: Option<u32>,
    pub window_id: Option<u64>,
    #[serde(default = "default_max_dimension")]
    pub max_dimension: u32,
    #[serde(default = "default_format")]
    pub format: String, // "png" | "jpeg"
    pub output_path: Option<String>,
    #[serde(default = "default_true")]
    pub include_base64: bool,
    #[serde(default)]
    pub draw_grid: bool,
    /// Adaptive grid density: 0 (off), 10 (100-unit grid), or 20 (50-unit fine grid).
    #[serde(default)]
    pub grid_divisions: u32,
    /// Include native Vision OCR text elements with precise clickable coordinates.
    #[serde(default)]
    pub include_ocr: bool,
    /// When mode is "window", capture screen composite rect (-R) so popovers/dropdown menus are visible.
    #[serde(default = "default_true")]
    pub composite_window: bool,
    /// Optional 0..1000 normalized sub-region crop for high-detail ROI zoom.
    pub region: Option<Rect>,
}

fn default_capture_mode() -> String {
    "full".to_string()
}

fn default_max_dimension() -> u32 {
    1280
}

fn default_format() -> String {
    "png".to_string()
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrElement {
    pub id: String,
    pub text: String,
    pub center: Point,
    pub norm_x: i32,
    pub norm_y: i32,
    pub bounds: Rect,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureResult {
    pub mode: String,
    pub mime_type: String,
    pub image_width: u32,
    pub image_height: u32,
    pub logical_bounds: Rect,
    pub scale_x: f64,
    pub scale_y: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ocr_elements: Option<Vec<OcrElement>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct A11yParams {
    pub pid: Option<i32>,
    pub window_id: Option<u64>,
    #[serde(default = "default_max_depth")]
    pub max_depth: usize,
    #[serde(default = "default_max_nodes")]
    pub max_nodes: usize,
}

fn default_max_depth() -> usize {
    6
}

fn default_max_nodes() -> usize {
    120
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RangeValue {
    pub value: f64,
    pub min: f64,
    pub max: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct A11yElement {
    pub id: String,
    /// Contract role name normalized to snake_case (e.g. text_field / button / check_box).
    pub role: String,
    /// Native platform role (macOS: raw AX role such as AXTextField) for mapping audit.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub native_role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subrole: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub toggle_state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_selected: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expand_collapse_state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub range_value: Option<RangeValue>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window_id: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub generation: Option<u64>,
    pub bounds: Rect,
    pub center: Point,
    pub norm_x: i32,
    pub norm_y: i32,
    pub enabled: bool,
    pub focused: bool,
    pub sensitive: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct A11yResult {
    pub pid: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window_id: Option<u64>,
    /// Cache snapshot generation. Elements in this result carry the same generation.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub generation: Option<u64>,
    pub app_name: Option<String>,
    pub window_title: Option<String>,
    pub window_bounds: Option<Rect>,
    pub truncated: bool,
    pub elements: Vec<A11yElement>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub struct ActionParams {
    pub action: String,
    pub x: Option<f64>,
    pub y: Option<f64>,
    pub end_x: Option<f64>,
    pub end_y: Option<f64>,
    pub button: Option<String>, // "left" | "right" | "middle"
    pub delta_x: Option<i32>,
    pub delta_y: Option<i32>,
    pub text: Option<String>,
    pub key: Option<String>,
    pub keys: Option<Vec<String>>,
    pub app_name: Option<String>,
    pub pid: Option<i32>,
    pub window_id: Option<u64>,
    pub element_id: Option<String>,
    pub generation: Option<u64>,
    /// Desired state for ax_toggle: "on" | "off".
    pub target_state: Option<String>,
    /// Foreground window expected before any physical CGEvent input is posted (focus recheck).
    pub expected_window_id: Option<u64>,
    /// Foreground process expected before any physical CGEvent input is posted (focus recheck).
    pub expected_pid: Option<i32>,
    /// Foreground application name expected before any physical CGEvent input is posted.
    pub expected_app_name: Option<String>,
    pub duration_ms: Option<u64>,
    /// Immediately restore the user's cursor to its previous logical position after a physical pointer action (<5ms).
    #[serde(default)]
    pub restore_cursor: bool,
    /// Marks cleanup cursor/focus restore calls so helper revocation latches can allow teardown restoration.
    #[serde(default)]
    pub is_restore: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionResult {
    pub action: String,
    pub cursor: Point,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}
