use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::ffi::{c_char, c_void, CStr, CString};
use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use image::imageops::FilterType;
use image::{GenericImageView, ImageFormat};

use crate::backend::DesktopBackend;
use crate::protocol::{
    A11yElement, A11yParams, A11yResult, ActionParams, ActionResult, CaptureParams, CaptureResult,
    DisplayInfo, HealthResult, HelperError, ListWindowsResult, OcrElement, Point, RangeValue, Rect,
    RequestPermissionsParams, WindowInfo,
};

/// Bounded per-(pid, windowId) accessibility snapshot cache used to resolve e# actions without
/// rescanning the whole AX tree on every call.
struct AxNode {
    element: A11yElement,
    node: CfGuard,
}

struct AxSnapshot {
    generation: u64,
    window_id: Option<u64>,
    pid: i32,
    app_name: Option<String>,
    window_title: Option<String>,
    window_bounds: Option<Rect>,
    truncated: bool,
    nodes: Vec<AxNode>,
}

pub struct MacosBackend {
    ax_cache: RefCell<Vec<AxSnapshot>>,
    generation: Cell<u64>,
}

impl MacosBackend {
    pub fn new() -> Self {
        Self {
            ax_cache: RefCell::new(Vec::new()),
            generation: Cell::new(0),
        }
    }

    fn next_generation(&self) -> u64 {
        let next = self.generation.get() + 1;
        self.generation.set(next);
        next
    }
}

// ---------- Minimal CoreFoundation / CoreGraphics / ApplicationServices FFI ----------

type CFTypeRef = *const c_void;
type CFStringRef = *const c_void;
type CFArrayRef = *const c_void;
type CFDictionaryRef = *const c_void;
type CFNumberRef = *const c_void;
type AXUIElementRef = *const c_void;
type AXValueRef = *const c_void;
type CGEventRef = *const c_void;
type CGEventSourceRef = *const c_void;

#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
struct CGPoint {
    x: f64,
    y: f64,
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
struct CGSize {
    width: f64,
    height: f64,
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
struct CGRect {
    origin: CGPoint,
    size: CGSize,
}

const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
const K_CF_NUMBER_SINT32_TYPE: i32 = 3;
const K_CF_NUMBER_SINT64_TYPE: i32 = 4;
const K_CF_NUMBER_FLOAT64_TYPE: i32 = 6;

const K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY: u32 = 1 << 0;
const K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS: u32 = 1 << 4;

const K_AX_VALUE_CGPOINT_TYPE: u32 = 1;
const K_AX_VALUE_CGSIZE_TYPE: u32 = 2;

const K_CG_EVENT_LEFT_MOUSE_DOWN: u32 = 1;
const K_CG_EVENT_LEFT_MOUSE_UP: u32 = 2;
const K_CG_EVENT_RIGHT_MOUSE_DOWN: u32 = 3;
const K_CG_EVENT_RIGHT_MOUSE_UP: u32 = 4;
const K_CG_EVENT_MOUSE_MOVED: u32 = 5;
const K_CG_EVENT_LEFT_MOUSE_DRAGGED: u32 = 6;
const K_CG_EVENT_OTHER_MOUSE_DOWN: u32 = 25;
const K_CG_EVENT_OTHER_MOUSE_UP: u32 = 26;

const K_CG_MOUSE_BUTTON_LEFT: u32 = 0;
const K_CG_MOUSE_BUTTON_RIGHT: u32 = 1;
const K_CG_MOUSE_BUTTON_CENTER: u32 = 2;

const K_CG_MOUSE_EVENT_CLICK_STATE: u32 = 1;
const K_CG_HID_EVENT_TAP: u32 = 0;
const K_CG_SCROLL_EVENT_UNIT_PIXEL: u32 = 0;

const K_CG_EVENT_FLAG_MASK_SHIFT: u64 = 0x0002_0000;
const K_CG_EVENT_FLAG_MASK_CONTROL: u64 = 0x0004_0000;
const K_CG_EVENT_FLAG_MASK_ALTERNATE: u64 = 0x0008_0000;
const K_CG_EVENT_FLAG_MASK_COMMAND: u64 = 0x0010_0000;

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn aap_macos_frontmost_pid() -> i32;
    static kCFBooleanTrue: CFTypeRef;
    static kCFBooleanFalse: CFTypeRef;
    static kCFTypeDictionaryKeyCallBacks: c_void;
    static kCFTypeDictionaryValueCallBacks: c_void;
    fn CFRetain(cf: CFTypeRef) -> CFTypeRef;
    fn CFRelease(cf: CFTypeRef);
    fn CFGetTypeID(cf: CFTypeRef) -> usize;
    fn CFStringGetTypeID() -> usize;
    fn CFNumberGetTypeID() -> usize;
    fn CFBooleanGetTypeID() -> usize;
    fn CFBooleanGetValue(boolean: CFTypeRef) -> bool;
    fn CFStringCreateWithCString(
        alloc: CFTypeRef,
        c_str: *const c_char,
        encoding: u32,
    ) -> CFStringRef;
    fn CFStringGetCString(
        the_string: CFStringRef,
        buffer: *mut c_char,
        buffer_size: isize,
        encoding: u32,
    ) -> bool;
    fn CFStringGetLength(the_string: CFStringRef) -> isize;
    fn CFArrayGetCount(the_array: CFArrayRef) -> isize;
    fn CFArrayGetValueAtIndex(the_array: CFArrayRef, idx: isize) -> CFTypeRef;
    fn CFDictionaryCreate(
        allocator: CFTypeRef,
        keys: *const CFTypeRef,
        values: *const CFTypeRef,
        num_values: isize,
        key_callbacks: *const c_void,
        value_callbacks: *const c_void,
    ) -> CFDictionaryRef;
    fn CFDictionaryGetValue(the_dict: CFDictionaryRef, key: CFTypeRef) -> CFTypeRef;
    fn CFNumberGetValue(number: CFNumberRef, the_type: i32, value_ptr: *mut c_void) -> bool;
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGRequestScreenCaptureAccess() -> bool;
    fn CGMainDisplayID() -> u32;
    fn CGGetActiveDisplayList(
        max_displays: u32,
        active_displays: *mut u32,
        display_count: *mut u32,
    ) -> i32;
    fn CGDisplayBounds(display: u32) -> CGRect;
    fn CGDisplayPixelsWide(display: u32) -> usize;
    fn CGDisplayPixelsHigh(display: u32) -> usize;
    fn CGWindowListCopyWindowInfo(option: u32, relative_to_window: u32) -> CFArrayRef;
    fn CGRectMakeWithDictionaryRepresentation(dict: CFDictionaryRef, rect: *mut CGRect) -> bool;

    fn CGEventCreate(source: CGEventSourceRef) -> CGEventRef;
    fn CGEventGetLocation(event: CGEventRef) -> CGPoint;
    fn CGEventCreateMouseEvent(
        source: CGEventSourceRef,
        mouse_type: u32,
        mouse_cursor_position: CGPoint,
        mouse_button: u32,
    ) -> CGEventRef;
    fn CGEventSetIntegerValueField(event: CGEventRef, field: u32, value: i64);
    fn CGEventCreateKeyboardEvent(
        source: CGEventSourceRef,
        virtual_key: u16,
        key_down: bool,
    ) -> CGEventRef;
    fn CGEventSetFlags(event: CGEventRef, flags: u64);
    fn CGEventCreateScrollWheelEvent(
        source: CGEventSourceRef,
        units: u32,
        wheel_count: u32,
        wheel1: i32,
        wheel2: i32,
    ) -> CGEventRef;
    fn CGEventPost(tap: u32, event: CGEventRef);
}

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    static kAXTrustedCheckOptionPrompt: CFStringRef;
    fn AXIsProcessTrusted() -> bool;
    fn AXIsProcessTrustedWithOptions(options: CFDictionaryRef) -> bool;
    fn AXUIElementCreateSystemWide() -> AXUIElementRef;
    fn AXUIElementCreateApplication(pid: i32) -> AXUIElementRef;
    fn AXUIElementGetPid(element: AXUIElementRef, pid: *mut i32) -> i32;
    fn AXUIElementCopyAttributeValue(
        element: AXUIElementRef,
        attribute: CFStringRef,
        value: *mut CFTypeRef,
    ) -> i32;
    fn AXUIElementSetAttributeValue(
        element: AXUIElementRef,
        attribute: CFStringRef,
        value: CFTypeRef,
    ) -> i32;
    fn AXUIElementPerformAction(element: AXUIElementRef, action: CFStringRef) -> i32;
    fn AXValueGetValue(value: AXValueRef, value_type: u32, value_ptr: *mut c_void) -> bool;
}

#[link(name = "AppKit", kind = "framework")]
extern "C" {}

#[link(name = "objc", kind = "dylib")]
extern "C" {
    fn objc_getClass(name: *const c_char) -> *const c_void;
    fn sel_registerName(name: *const c_char) -> *const c_void;
    fn objc_msgSend();
}

extern "C" {
    fn aap_macos_ocr_image_file(image_path: *const c_char, max_items: i32) -> *mut c_char;
    fn aap_macos_free_string(ptr: *mut c_char);
}

#[derive(serde::Deserialize)]
struct RawOcrItem {
    text: String,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

fn run_vision_ocr(image_path: &std::path::Path, logical_bounds: Rect, max_items: i32) -> Vec<OcrElement> {
    let Some(path_str) = image_path.to_str() else {
        return Vec::new();
    };
    let Ok(c_path) = CString::new(path_str) else {
        return Vec::new();
    };
    let raw_ptr = unsafe { aap_macos_ocr_image_file(c_path.as_ptr(), max_items) };
    if raw_ptr.is_null() {
        return Vec::new();
    }
    let json_str = unsafe { CStr::from_ptr(raw_ptr).to_string_lossy().into_owned() };
    unsafe { aap_macos_free_string(raw_ptr) };

    let parsed: Vec<RawOcrItem> = serde_json::from_str(&json_str).unwrap_or_default();
    let mut out = Vec::with_capacity(parsed.len());
    for (idx, item) in parsed.into_iter().enumerate() {
        let bx = logical_bounds.x + item.x * logical_bounds.width;
        let by = logical_bounds.y + item.y * logical_bounds.height;
        let bw = item.w * logical_bounds.width;
        let bh = item.h * logical_bounds.height;
        let cx = bx + bw / 2.0;
        let cy = by + bh / 2.0;
        let norm_x = ((item.x + item.w / 2.0) * 1000.0).round().clamp(0.0, 1000.0) as i32;
        let norm_y = ((item.y + item.h / 2.0) * 1000.0).round().clamp(0.0, 1000.0) as i32;
        out.push(OcrElement {
            id: format!("t{}", idx + 1),
            text: truncate_str(item.text, 64),
            center: Point {
                x: (cx * 10.0).round() / 10.0,
                y: (cy * 10.0).round() / 10.0,
            },
            norm_x,
            norm_y,
            bounds: Rect {
                x: (bx * 10.0).round() / 10.0,
                y: (by * 10.0).round() / 10.0,
                width: (bw * 10.0).round() / 10.0,
                height: (bh * 10.0).round() / 10.0,
            },
        });
    }
    out
}

/// 通过原生 AppKit NSRunningApplication 瞬间激活指定 PID（< 15ms，替代 osascript 子进程）。
fn activate_pid_native(pid: i32) -> bool {
    unsafe {
        let cls_name = CString::new("NSRunningApplication").unwrap();
        let cls = objc_getClass(cls_name.as_ptr());
        if cls.is_null() {
            return false;
        }
        let sel_from_pid = CString::new("runningApplicationWithProcessIdentifier:").unwrap();
        let sel1 = sel_registerName(sel_from_pid.as_ptr());
        let msg_pid: unsafe extern "C" fn(*const c_void, *const c_void, i32) -> *const c_void =
            std::mem::transmute(objc_msgSend as *const ());
        let app = msg_pid(cls, sel1, pid);
        if app.is_null() {
            return false;
        }
        let sel_act = CString::new("activateWithOptions:").unwrap();
        let sel2 = sel_registerName(sel_act.as_ptr());
        let msg_act: unsafe extern "C" fn(*const c_void, *const c_void, usize) -> bool =
            std::mem::transmute(objc_msgSend as *const ());
        // NSApplicationActivateIgnoringOtherApps = 1 << 1
        msg_act(app, sel2, 2usize)
    }
}

/// 轻量帧差计算：把截图缩到 160px 灰度，计算平均绝对像素差（用于视觉稳定检测）。
fn capture_tiny_luma(window_id: Option<u64>) -> Option<Vec<u8>> {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let temp_path = std::env::temp_dir().join(format!(
        "aap-cu-settle-{}-{stamp}.png",
        std::process::id()
    ));
    let mut cmd = Command::new("/usr/sbin/screencapture");
    cmd.arg("-x").arg("-t").arg("png");
    if let Some(wid) = window_id {
        cmd.arg("-o").arg("-l").arg(wid.to_string());
    }
    cmd.arg(&temp_path);
    let ok = cmd.output().map(|o| o.status.success()).unwrap_or(false);
    if !ok || !temp_path.exists() {
        let _ = fs::remove_file(&temp_path);
        return None;
    }
    let img = image::open(&temp_path).ok();
    let _ = fs::remove_file(&temp_path);
    let img = img?;
    Some(img.resize_exact(160, 90, FilterType::Nearest).to_luma8().into_raw())
}

/// 将 160x90 灰度图切为 8x8 分块，取局部最大块平均像素差（max_block_mad），
/// 避免大窗中 <1% 局部文字/动画变化被 99% 空白背景稀释。
fn frame_max_block_mad(a: &[u8], b: &[u8], width: usize, height: usize) -> f64 {
    if a.len() != b.len() || a.len() != width * height || width < 8 || height < 8 {
        return 255.0;
    }
    let cols = 8;
    let rows = 8;
    let bw = width / cols;
    let bh = height / rows;
    let mut max_mad = 0.0f64;
    for gy in 0..rows {
        for gx in 0..cols {
            let mut sum = 0u64;
            let mut count = 0u64;
            for y in (gy * bh)..((gy + 1) * bh) {
                let row_off = y * width;
                for x in (gx * bw)..((gx + 1) * bw) {
                    let idx = row_off + x;
                    sum += (a[idx] as i32 - b[idx] as i32).unsigned_abs() as u64;
                    count += 1;
                }
            }
            if count > 0 {
                let mad = sum as f64 / count as f64;
                if mad > max_mad {
                    max_mad = mad;
                }
            }
        }
    }
    max_mad
}

struct CfGuard(CFTypeRef);

impl CfGuard {
    fn new(ptr: CFTypeRef) -> Option<Self> {
        if ptr.is_null() {
            None
        } else {
            Some(Self(ptr))
        }
    }

    fn as_ptr(&self) -> CFTypeRef {
        self.0
    }
}

impl Drop for CfGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { CFRelease(self.0) };
        }
    }
}

fn cf_str(s: &str) -> Option<CfGuard> {
    let c = CString::new(s).ok()?;
    let ptr = unsafe {
        CFStringCreateWithCString(std::ptr::null(), c.as_ptr(), K_CF_STRING_ENCODING_UTF8)
    };
    CfGuard::new(ptr)
}

fn cf_to_string(ptr: CFTypeRef) -> Option<String> {
    if ptr.is_null() {
        return None;
    }
    unsafe {
        if CFGetTypeID(ptr) != CFStringGetTypeID() {
            return None;
        }
        let len = CFStringGetLength(ptr);
        let cap = (len * 4 + 16).max(64) as usize;
        let mut buf = vec![0u8; cap];
        let ok = CFStringGetCString(
            ptr,
            buf.as_mut_ptr() as *mut c_char,
            cap as isize,
            K_CF_STRING_ENCODING_UTF8,
        );
        if !ok {
            return None;
        }
        let cstr = CStr::from_ptr(buf.as_ptr() as *const c_char);
        Some(cstr.to_string_lossy().into_owned())
    }
}

fn cf_to_i64(ptr: CFTypeRef) -> Option<i64> {
    if ptr.is_null() {
        return None;
    }
    unsafe {
        if CFGetTypeID(ptr) != CFNumberGetTypeID() {
            return None;
        }
        let mut v: i64 = 0;
        if CFNumberGetValue(ptr, K_CF_NUMBER_SINT64_TYPE, &mut v as *mut i64 as *mut c_void) {
            return Some(v);
        }
        let mut v32: i32 = 0;
        if CFNumberGetValue(ptr, K_CF_NUMBER_SINT32_TYPE, &mut v32 as *mut i32 as *mut c_void) {
            return Some(v32 as i64);
        }
        None
    }
}

fn cf_to_f64(ptr: CFTypeRef) -> Option<f64> {
    if ptr.is_null() {
        return None;
    }
    unsafe {
        if CFGetTypeID(ptr) != CFNumberGetTypeID() {
            return None;
        }
        let mut v: f64 = 0.0;
        if CFNumberGetValue(ptr, K_CF_NUMBER_FLOAT64_TYPE, &mut v as *mut f64 as *mut c_void) {
            return Some(v);
        }
        cf_to_i64(ptr).map(|i| i as f64)
    }
}

fn cf_to_bool(ptr: CFTypeRef) -> Option<bool> {
    if ptr.is_null() {
        return None;
    }
    unsafe {
        if CFGetTypeID(ptr) == CFBooleanGetTypeID() {
            return Some(CFBooleanGetValue(ptr));
        }
    }
    None
}

fn ax_copy_bool(elem: AXUIElementRef, attr: &str) -> Option<bool> {
    ax_copy_attr(elem, attr).and_then(|value| cf_to_bool(value.as_ptr()))
}

fn ax_copy_f64(elem: AXUIElementRef, attr: &str) -> Option<f64> {
    ax_copy_attr(elem, attr).and_then(|value| cf_to_f64(value.as_ptr()))
}

fn round3(value: f64) -> f64 {
    (value * 1000.0).round() / 1000.0
}

/// Deterministic fallback for native roles not covered by the explicit contract mapping table:
/// drop the `AX` prefix, split camel-case words and lowercase ASCII, non-alphanumerics become `_`.
pub fn role_fallback_snake(raw: &str) -> String {
    let trimmed = raw.strip_prefix("AX").unwrap_or(raw);
    let chars: Vec<char> = trimmed.chars().collect();
    let mut out = String::new();
    for (idx, ch) in chars.iter().enumerate() {
        if ch.is_ascii_uppercase() {
            let prev_lower_or_digit = idx > 0
                && (chars[idx - 1].is_ascii_lowercase() || chars[idx - 1].is_ascii_digit());
            let next_lower = idx + 1 < chars.len() && chars[idx + 1].is_ascii_lowercase();
            if !out.is_empty() && (prev_lower_or_digit || next_lower) && !out.ends_with('_') {
                out.push('_');
            }
            out.push(ch.to_ascii_lowercase());
        } else if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
        } else if !out.is_empty() && !out.ends_with('_') {
            out.push('_');
        }
    }
    let cleaned = out.trim_matches('_').to_string();
    if cleaned.is_empty() {
        "unknown".to_string()
    } else {
        cleaned
    }
}

/// Normalize a native macOS AX role into the cross-platform contract role name (snake_case).
/// The explicit table is the complete, auditable mapping; unknown roles use `role_fallback_snake`.
pub fn normalize_ax_role(role: &str, subrole: Option<&str>) -> String {
    let mapped = match role {
        "AXButton" => "button",
        "AXTextField" => "text_field",
        "AXTextArea" => "text_area",
        "AXSecureTextField" => "text_field",
        "AXCheckBox" => "check_box",
        "AXRadioButton" => "radio_button",
        "AXPopUpButton" => "pop_up_button",
        "AXComboBox" => "combo_box",
        "AXMenuItem" => "menu_item",
        "AXMenu" => "menu",
        "AXMenuBar" => "menu_bar",
        "AXMenuBarItem" => "menu_bar_item",
        "AXMenuButton" => "menu_button",
        "AXLink" => "link",
        "AXStaticText" => "static_text",
        "AXSlider" => "slider",
        "AXScrollBar" => "scroll_bar",
        "AXScrollArea" => "scroll_area",
        "AXWindow" => "window",
        "AXSheet" => "sheet",
        "AXDialog" => "dialog",
        "AXTabGroup" => "tab_group",
        "AXTab" => "tab",
        "AXRow" => {
            if subrole == Some("AXOutlineRow") {
                "tree_item"
            } else {
                "list_item"
            }
        }
        "AXOutline" => "tree",
        "AXTable" => "table",
        "AXCell" => "cell",
        "AXColumn" => "column",
        "AXDisclosureTriangle" => "disclosure_triangle",
        "AXToolbar" => "toolbar",
        "AXSegmentedControl" => "segmented_control",
        "AXSearchField" => "search_field",
        "AXGroup" => "group",
        "AXPane" => "pane",
        "AXImage" => "image",
        "AXProgressIndicator" => "progress_bar",
        "AXProgressBar" => "progress_bar",
        "AXValueIndicator" => "value_indicator",
        "AXSplitGroup" => "split_group",
        "AXSplitter" => "splitter",
        "AXIncrementor" => "incrementor",
        "AXColorWell" => "color_well",
        "AXDateField" => "date_field",
        "AXTimeField" => "time_field",
        "AXHeading" => "heading",
        "AXWebArea" => "web_area",
        "AXList" => "list",
        "AXHelpTag" => "help_tag",
        "AXLayoutArea" => "layout_area",
        "AXLayoutItem" => "layout_item",
        "AXGrowArea" => "grow_area",
        "AXRuler" => "ruler",
        "AXBusyIndicator" => "busy_indicator",
        "AXLevelIndicator" => "level_indicator",
        "AXRelevanceIndicator" => "relevance_indicator",
        "AXHandle" => "handle",
        "AXUnknown" => "unknown",
        _ => return role_fallback_snake(role),
    };
    mapped.to_string()
}

/// Extract only AX attributes that actually exist on the element; never fabricate defaults.
fn extract_semantic_fields(
    node: AXUIElementRef,
    native_role: &str,
    sensitive: bool,
) -> (
    Option<String>,
    Option<bool>,
    Option<String>,
    Option<RangeValue>,
) {
    // Only query attributes that are meaningful for the native role: AX round-trips per element
    // dominate observe latency, so unrelated attributes must not be fetched speculatively.
    let numeric_role = matches!(
        native_role,
        "AXCheckBox" | "AXRadioButton" | "AXSlider" | "AXScrollBar" | "AXProgressIndicator"
            | "AXDisclosureTriangle"
    );
    let numeric_value = if sensitive || !numeric_role {
        None
    } else {
        ax_copy_f64(node, "AXValue").filter(|value| value.is_finite())
    };
    let toggle_state = match native_role {
        "AXCheckBox" | "AXRadioButton" => {
            numeric_value.map(|value| ax_toggle_state_from_value(value).to_string())
        }
        _ => None,
    };
    let expandable_role = matches!(
        native_role,
        "AXRow" | "AXCell" | "AXOutline" | "AXPopUpButton" | "AXComboBox" | "AXMenuButton"
            | "AXTabGroup"
    );
    let expand_collapse_state = if native_role == "AXDisclosureTriangle" {
        numeric_value.map(|value| {
            if value >= 0.5 { "expanded" } else { "collapsed" }.to_string()
        })
    } else if expandable_role {
        ax_copy_bool(node, "AXExpanded")
            .map(|expanded| if expanded { "expanded" } else { "collapsed" }.to_string())
            .or_else(|| {
                ax_copy_bool(node, "AXDisclosing")
                    .map(|disclosing| if disclosing { "expanded" } else { "collapsed" }.to_string())
            })
    } else {
        None
    };
    let selectable_role = matches!(
        native_role,
        "AXRow" | "AXCell" | "AXTab" | "AXMenuItem" | "AXColumn" | "AXOutline" | "AXList"
    );
    let is_selected = if selectable_role {
        ax_copy_bool(node, "AXSelected")
    } else {
        None
    };
    let range_value = if matches!(native_role, "AXSlider" | "AXScrollBar" | "AXProgressIndicator") {
        match (
            numeric_value,
            ax_copy_f64(node, "AXMinValue").filter(|v| v.is_finite()),
            ax_copy_f64(node, "AXMaxValue").filter(|v| v.is_finite()),
        ) {
            (Some(value), Some(min), Some(max)) => Some(RangeValue {
                value: round3(value),
                min: round3(min),
                max: round3(max),
            }),
            _ => None,
        }
    } else {
        None
    };
    (toggle_state, is_selected, expand_collapse_state, range_value)
}

fn dict_get(dict: CFDictionaryRef, key: &str) -> CFTypeRef {
    let Some(k) = cf_str(key) else {
        return std::ptr::null();
    };
    unsafe { CFDictionaryGetValue(dict, k.as_ptr()) }
}

fn ax_copy_attr(elem: AXUIElementRef, attr: &str) -> Option<CfGuard> {
    let k = cf_str(attr)?;
    let mut out: CFTypeRef = std::ptr::null();
    let err = unsafe { AXUIElementCopyAttributeValue(elem, k.as_ptr(), &mut out) };
    if err != 0 || out.is_null() {
        return None;
    }
    CfGuard::new(out)
}

fn ax_point(elem: AXUIElementRef, attr: &str) -> Option<CGPoint> {
    let guard = ax_copy_attr(elem, attr)?;
    let mut pt = CGPoint::default();
    let ok = unsafe {
        AXValueGetValue(
            guard.as_ptr(),
            K_AX_VALUE_CGPOINT_TYPE,
            &mut pt as *mut CGPoint as *mut c_void,
        )
    };
    if ok { Some(pt) } else { None }
}

fn ax_size(elem: AXUIElementRef, attr: &str) -> Option<CGSize> {
    let guard = ax_copy_attr(elem, attr)?;
    let mut sz = CGSize::default();
    let ok = unsafe {
        AXValueGetValue(
            guard.as_ptr(),
            K_AX_VALUE_CGSIZE_TYPE,
            &mut sz as *mut CGSize as *mut c_void,
        )
    };
    if ok { Some(sz) } else { None }
}

fn ax_bounds(elem: AXUIElementRef) -> Option<Rect> {
    let pos = ax_point(elem, "AXPosition")?;
    let size = ax_size(elem, "AXSize")?;
    Some(Rect {
        x: pos.x,
        y: pos.y,
        width: size.width,
        height: size.height,
    })
}

fn ax_title(elem: AXUIElementRef) -> String {
    ax_copy_attr(elem, "AXTitle")
        .and_then(|value| cf_to_string(value.as_ptr()))
        .unwrap_or_default()
}

fn same_window_title(a: &str, b: &str) -> bool {
    a == b || [" - ", " — "].iter().any(|separator| {
        a.strip_prefix(b).is_some_and(|tail| tail.starts_with(separator))
            || b.strip_prefix(a).is_some_and(|tail| tail.starts_with(separator))
    })
}

fn unique_window_match<T: Copy>(
    bounds: Rect,
    title: &str,
    candidates: impl IntoIterator<Item = (T, Rect, String)>,
) -> Option<T> {
    let mut matches = candidates.into_iter().filter(|(_, candidate, candidate_title)| {
        [
            (bounds.x, candidate.x),
            (bounds.y, candidate.y),
            (bounds.width, candidate.width),
            (bounds.height, candidate.height),
        ]
        .into_iter()
        .all(|(a, b)| (a - b).abs() <= 2.0)
            && (title.is_empty()
                || candidate_title.is_empty()
                || same_window_title(title, candidate_title))
    });
    let (first, _, _) = matches.next()?;
    matches.next().is_none().then_some(first)
}

/// Collect AX windows plus attached AXSheet/AXDialog children. AppKit exposes sheets as a child
/// of the parent AXWindow rather than as an entry in AXWindows, so targeting a sheet windowId
/// requires walking the window children as well.
fn collect_ax_window_candidates(
    app_elem: AXUIElementRef,
    holders: &mut Vec<CfGuard>,
) -> Vec<(AXUIElementRef, Rect, String)> {
    let Some(windows) = ax_copy_attr(app_elem, "AXWindows") else {
        return Vec::new();
    };
    let windows_ptr = windows.as_ptr();
    let count = unsafe { CFArrayGetCount(windows_ptr) };
    holders.push(windows);
    let mut candidates: Vec<(AXUIElementRef, Rect, String)> = Vec::new();
    for i in 0..count {
        let window = unsafe { CFArrayGetValueAtIndex(windows_ptr, i) };
        if window.is_null() {
            continue;
        }
        if let Some(bounds) = ax_bounds(window) {
            candidates.push((window, bounds, ax_title(window)));
        }
        if let Some(children) = ax_copy_attr(window, "AXChildren") {
            let child_count = unsafe { CFArrayGetCount(children.as_ptr()) };
            let arr_ptr = children.as_ptr();
            for j in 0..child_count.min(64) {
                let child = unsafe { CFArrayGetValueAtIndex(arr_ptr, j) };
                if child.is_null() {
                    continue;
                }
                let role = ax_copy_attr(child, "AXRole")
                    .and_then(|g| cf_to_string(g.as_ptr()))
                    .unwrap_or_default();
                if role == "AXSheet" || role == "AXDialog" || role == "AXSystemDialog" {
                    if let Some(bounds) = ax_bounds(child) {
                        candidates.push((child, bounds, ax_title(child)));
                    }
                }
            }
            holders.push(children);
        }
    }
    candidates
}

fn resolve_ax_window(
    app_elem: AXUIElementRef,
    target: Option<&WindowInfo>,
) -> Option<CfGuard> {
    let Some(target) = target else {
        return ax_copy_attr(app_elem, "AXFocusedWindow");
    };
    let mut holders: Vec<CfGuard> = Vec::new();
    let candidates = collect_ax_window_candidates(app_elem, &mut holders);
    let matched = unique_window_match(target.bounds, &target.title, candidates)?;
    let retained = CfGuard::new(unsafe { CFRetain(matched) });
    drop(holders);
    retained
}

fn focused_app_via_ax() -> Option<(i32, CfGuard)> {
    let sys = CfGuard::new(unsafe { AXUIElementCreateSystemWide() })?;
    let app = ax_copy_attr(sys.as_ptr(), "AXFocusedApplication")?;
    let mut pid: i32 = 0;
    let err = unsafe { AXUIElementGetPid(app.as_ptr(), &mut pid) };
    (err == 0 && pid > 0).then_some((pid, app))
}

fn frontmost_app() -> Option<(i32, CfGuard)> {
    focused_app_via_ax().or_else(|| {
        let pid = unsafe { aap_macos_frontmost_pid() };
        if pid <= 0 {
            return None;
        }
        Some((pid, CfGuard::new(unsafe { AXUIElementCreateApplication(pid) })?))
    })
}

const MAX_AX_DEPTH: usize = 12;

fn is_sensitive_window(app_name: &str, title: &str) -> bool {
    let app_l = app_name.to_ascii_lowercase();
    let title_l = title.to_ascii_lowercase();
    matches!(
        app_l.as_str(),
        "securityagent" | "keychain access" | "coreservicesuiagent" | "localauthenticationui"
    ) || title_l.contains("keychain")
        || title_l.contains("password")
        || title_l.contains("密码")
        || title_l.contains("钥匙串")
}

fn list_displays_internal() -> Vec<DisplayInfo> {
    let main_id = unsafe { CGMainDisplayID() };
    let mut ids = [0u32; 16];
    let mut count: u32 = 0;
    let err = unsafe { CGGetActiveDisplayList(16, ids.as_mut_ptr(), &mut count) };
    if err != 0 || count == 0 {
        let bounds = unsafe { CGDisplayBounds(main_id) };
        let pw = unsafe { CGDisplayPixelsWide(main_id) } as u32;
        let ph = unsafe { CGDisplayPixelsHigh(main_id) } as u32;
        let scale = if bounds.size.width > 0.0 {
            (pw as f64 / bounds.size.width).max(1.0)
        } else {
            1.0
        };
        return vec![DisplayInfo {
            id: main_id,
            is_main: true,
            bounds: Rect {
                x: bounds.origin.x,
                y: bounds.origin.y,
                width: bounds.size.width,
                height: bounds.size.height,
            },
            pixel_width: pw,
            pixel_height: ph,
            scale_factor: (scale * 100.0).round() / 100.0,
        }];
    }
    let mut out = Vec::new();
    for &id in &ids[..(count as usize).min(16)] {
        let bounds = unsafe { CGDisplayBounds(id) };
        let pw = unsafe { CGDisplayPixelsWide(id) } as u32;
        let ph = unsafe { CGDisplayPixelsHigh(id) } as u32;
        let scale = if bounds.size.width > 0.0 {
            (pw as f64 / bounds.size.width).max(1.0)
        } else {
            1.0
        };
        out.push(DisplayInfo {
            id,
            is_main: id == main_id,
            bounds: Rect {
                x: bounds.origin.x,
                y: bounds.origin.y,
                width: bounds.size.width,
                height: bounds.size.height,
            },
            pixel_width: pw,
            pixel_height: ph,
            scale_factor: (scale * 100.0).round() / 100.0,
        });
    }
    out
}

fn current_cursor_internal() -> Point {
    let Some(ev) = CfGuard::new(unsafe { CGEventCreate(std::ptr::null()) }) else {
        return Point { x: 0.0, y: 0.0 };
    };
    let pt = unsafe { CGEventGetLocation(ev.as_ptr()) };
    Point {
        x: (pt.x * 10.0).round() / 10.0,
        y: (pt.y * 10.0).round() / 10.0,
    }
}

fn post_mouse_event(event_type: u32, pt: CGPoint, button: u32, click_state: Option<i64>) -> Result<(), HelperError> {
    let Some(ev) = CfGuard::new(unsafe {
        CGEventCreateMouseEvent(std::ptr::null(), event_type, pt, button)
    }) else {
        return Err(HelperError {
            code: "EVENT_CREATE_FAILED".to_string(),
            message: "Failed to create CGEvent mouse event.".to_string(),
        });
    };
    if let Some(clicks) = click_state {
        unsafe { CGEventSetIntegerValueField(ev.as_ptr(), K_CG_MOUSE_EVENT_CLICK_STATE, clicks) };
    }
    unsafe { CGEventPost(K_CG_HID_EVENT_TAP, ev.as_ptr()) };
    Ok(())
}

fn post_key_event(keycode: u16, key_down: bool, flags: u64) -> Result<(), HelperError> {
    let Some(ev) = CfGuard::new(unsafe {
        CGEventCreateKeyboardEvent(std::ptr::null(), keycode, key_down)
    }) else {
        return Err(HelperError {
            code: "EVENT_CREATE_FAILED".to_string(),
            message: "Failed to create CGEvent keyboard event.".to_string(),
        });
    };
    if flags != 0 {
        unsafe { CGEventSetFlags(ev.as_ptr(), flags) };
    }
    unsafe { CGEventPost(K_CG_HID_EVENT_TAP, ev.as_ptr()) };
    Ok(())
}

pub fn macos_keycode(key: &str) -> Option<u16> {
    match key.to_ascii_lowercase().as_str() {
        "a" => Some(0x00),
        "s" => Some(0x01),
        "d" => Some(0x02),
        "f" => Some(0x03),
        "h" => Some(0x04),
        "g" => Some(0x05),
        "z" => Some(0x06),
        "x" => Some(0x07),
        "c" => Some(0x08),
        "v" => Some(0x09),
        "b" => Some(0x0B),
        "q" => Some(0x0C),
        "w" => Some(0x0D),
        "e" => Some(0x0E),
        "r" => Some(0x0F),
        "y" => Some(0x10),
        "t" => Some(0x11),
        "1" => Some(0x12),
        "2" => Some(0x13),
        "3" => Some(0x14),
        "4" => Some(0x15),
        "6" => Some(0x16),
        "5" => Some(0x17),
        "=" | "equal" | "plus" => Some(0x18),
        "9" => Some(0x19),
        "7" => Some(0x1A),
        "-" | "minus" => Some(0x1B),
        "8" => Some(0x1C),
        "0" => Some(0x1D),
        "]" | "bracketright" => Some(0x1E),
        "o" => Some(0x1F),
        "u" => Some(0x20),
        "[" | "bracketleft" => Some(0x21),
        "i" => Some(0x22),
        "p" => Some(0x23),
        "enter" | "return" => Some(0x24),
        "l" => Some(0x25),
        "j" => Some(0x26),
        "'" | "quote" => Some(0x27),
        "k" => Some(0x28),
        ";" | "semicolon" => Some(0x29),
        "\\" | "backslash" => Some(0x2A),
        "," | "comma" => Some(0x2B),
        "/" | "slash" => Some(0x2C),
        "n" => Some(0x2D),
        "m" => Some(0x2E),
        "." | "period" => Some(0x2F),
        "tab" => Some(0x30),
        "space" | " " => Some(0x31),
        "`" | "backquote" => Some(0x32),
        "backspace" | "delete" => Some(0x33),
        "escape" | "esc" => Some(0x35),
        "f5" => Some(0x60),
        "f6" => Some(0x61),
        "f7" => Some(0x62),
        "f3" => Some(0x63),
        "f8" => Some(0x64),
        "f9" => Some(0x65),
        "f11" => Some(0x67),
        "f10" => Some(0x6D),
        "f12" => Some(0x6F),
        "home" => Some(0x73),
        "pageup" => Some(0x74),
        "forwarddelete" => Some(0x75),
        "f4" => Some(0x76),
        "end" => Some(0x77),
        "f2" => Some(0x78),
        "pagedown" => Some(0x79),
        "f1" => Some(0x7A),
        "left" | "arrowleft" => Some(0x7B),
        "right" | "arrowright" => Some(0x7C),
        "down" | "arrowdown" => Some(0x7D),
        "up" | "arrowup" => Some(0x7E),
        _ => None,
    }
}

pub fn macos_modifier_flag(key: &str) -> Option<u64> {
    match key.to_ascii_lowercase().as_str() {
        "cmd" | "command" | "meta" | "super" => Some(K_CG_EVENT_FLAG_MASK_COMMAND),
        "ctrl" | "control" => Some(K_CG_EVENT_FLAG_MASK_CONTROL),
        "alt" | "option" => Some(K_CG_EVENT_FLAG_MASK_ALTERNATE),
        "shift" => Some(K_CG_EVENT_FLAG_MASK_SHIFT),
        _ => None,
    }
}

fn read_clipboard() -> Option<String> {
    let out = Command::new("/usr/bin/pbpaste").output().ok()?;
    if out.status.success() {
        Some(String::from_utf8_lossy(&out.stdout).into_owned())
    } else {
        None
    }
}

fn write_clipboard(text: &str) -> Result<(), HelperError> {
    let mut child = Command::new("/usr/bin/pbcopy")
        .stdin(Stdio::piped())
        .spawn()
        .map_err(|e| HelperError {
            code: "CLIPBOARD_ERROR".to_string(),
            message: format!("Failed to spawn pbcopy: {e}"),
        })?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(text.as_bytes()).map_err(|e| HelperError {
            code: "CLIPBOARD_ERROR".to_string(),
            message: format!("Failed to write to pbcopy: {e}"),
        })?;
    }
    let status = child.wait().map_err(|e| HelperError {
        code: "CLIPBOARD_ERROR".to_string(),
        message: format!("pbcopy wait failed: {e}"),
    })?;
    if !status.success() {
        return Err(HelperError {
            code: "CLIPBOARD_ERROR".to_string(),
            message: format!("pbcopy exited with {status}"),
        });
    }
    Ok(())
}

/// 在图像上绘制自适应密度 0..1000 辅助坐标网格与刻度数字（divisions=10 为 100 单位常规网格，
/// divisions=20 为 50 单位精细网格，半格用更浅辅助线），供纯视觉/精细定位提升精度。
fn overlay_norm_grid(img: &mut image::DynamicImage, divisions: u32) {
    let divs = if divisions >= 20 { 20 } else { 10 };
    let mut rgba = img.to_rgba8();
    let (w, h) = rgba.dimensions();
    if w < 100 || h < 100 {
        return;
    }
    let blend = |px: &mut image::Rgba<u8>, r: u8, g: u8, b: u8, alpha: f32| {
        let inv = 1.0 - alpha;
        px[0] = (px[0] as f32 * inv + r as f32 * alpha) as u8;
        px[1] = (px[1] as f32 * inv + g as f32 * alpha) as u8;
        px[2] = (px[2] as f32 * inv + b as f32 * alpha) as u8;
    };
    const GLYPHS: [[u8; 5]; 9] = [
        [0b010, 0b110, 0b010, 0b010, 0b111], // 1
        [0b111, 0b001, 0b111, 0b100, 0b111], // 2
        [0b111, 0b001, 0b111, 0b001, 0b111], // 3
        [0b101, 0b101, 0b111, 0b001, 0b001], // 4
        [0b111, 0b100, 0b111, 0b001, 0b111], // 5
        [0b111, 0b100, 0b111, 0b101, 0b111], // 6
        [0b111, 0b001, 0b001, 0b010, 0b010], // 7
        [0b111, 0b101, 0b111, 0b101, 0b111], // 8
        [0b111, 0b101, 0b111, 0b001, 0b111], // 9
    ];
    let draw_digit = |buf: &mut image::RgbaImage, d: usize, ox: u32, oy: u32| {
        if d == 0 || d > 9 {
            return;
        }
        let g = GLYPHS[d - 1];
        for (ry, row) in g.iter().enumerate() {
            for rx in 0..3u32 {
                if (row >> (2 - rx)) & 1 == 1 {
                    for sy in 0..2u32 {
                        for sx in 0..2u32 {
                            let x = ox + rx * 2 + sx;
                            let y = oy + (ry as u32) * 2 + sy;
                            if x < w && y < h {
                                *buf.get_pixel_mut(x, y) = image::Rgba([220, 40, 40, 255]);
                            }
                        }
                    }
                }
            }
        }
    };

    for step in 1..divs {
        let is_major = divs == 10 || step % 2 == 0;
        let alpha = if is_major { 0.22 } else { 0.10 };
        let gx = (w * step) / divs;
        let gy = (h * step) / divs;
        for y in 0..h {
            if gx < w {
                blend(rgba.get_pixel_mut(gx, y), 220, 50, 50, alpha);
            }
        }
        for x in 0..w {
            if gy < h {
                blend(rgba.get_pixel_mut(x, gy), 220, 50, 50, alpha);
            }
        }
        if is_major {
            let label = if divs == 20 { (step / 2) as usize } else { step as usize };
            if gx + 8 < w {
                draw_digit(&mut rgba, label, gx + 3, 4);
            }
            if gy + 12 < h {
                draw_digit(&mut rgba, label, 4, gy + 3);
            }
        }
    }
    *img = image::DynamicImage::ImageRgba8(rgba);
}

fn enable_manual_accessibility(app_elem: AXUIElementRef) {
    if let Some(k) = cf_str("AXManualAccessibility") {
        unsafe { AXUIElementSetAttributeValue(app_elem, k.as_ptr(), kCFBooleanTrue) };
    }
    if let Some(k) = cf_str("AXEnhancedUserInterface") {
        unsafe { AXUIElementSetAttributeValue(app_elem, k.as_ptr(), kCFBooleanTrue) };
    }
}

fn truncate_str(s: String, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        s
    } else {
        let mut out: String = s.chars().take(max_chars).collect();
        out.push('…');
        out
    }
}

pub fn normalize_coord(val: f64, origin: f64, span: f64) -> i32 {
    if span <= 0.0 {
        return 0;
    }
    (((val - origin) / span) * 1000.0).round().clamp(0.0, 1000.0) as i32
}

fn is_interesting_role(role: &str) -> bool {
    matches!(
        role,
        "AXButton"
            | "AXTextField"
            | "AXTextArea"
            | "AXSecureTextField"
            | "AXCheckBox"
            | "AXRadioButton"
            | "AXPopUpButton"
            | "AXComboBox"
            | "AXMenuItem"
            | "AXMenuButton"
            | "AXLink"
            | "AXTabGroup"
            | "AXTab"
            | "AXStaticText"
            | "AXSlider"
            | "AXSegmentedControl"
            | "AXRow"
            | "AXCell"
            | "AXSearchField"
            | "AXDisclosureTriangle"
            | "AXToolbar"
    )
}

/// Resolve `ownerWindowId` for attached sheets/dialogs by matching AXSheet/AXDialog children
/// (exposed under their parent AXWindow's AXChildren) to visible CGWindow entries of the same pid.
/// Only scans pids that currently expose more than one visible window; unmatched windows stay None.
fn assign_owner_window_ids(windows: &mut [WindowInfo], focused_pid: Option<i32>) {
    if !unsafe { AXIsProcessTrusted() } {
        return;
    }
    let Some(focused_pid) = focused_pid else {
        return;
    };
    let mut groups: Vec<(i32, Vec<usize>)> = Vec::new();
    for (idx, window) in windows.iter().enumerate() {
        if let Some((_, list)) = groups.iter_mut().find(|(pid, _)| *pid == window.pid) {
            list.push(idx);
        } else {
            groups.push((window.pid, vec![idx]));
        }
    }
    // Only the foreground application can own an attached sheet the caller is following; this
    // avoids paying AX round-trips for every multi-window background application on each call.
    for (pid, indices) in groups {
        if pid != focused_pid || indices.len() < 2 {
            continue;
        }
        let Some(app_elem) = CfGuard::new(unsafe { AXUIElementCreateApplication(pid) }) else {
            continue;
        };
        let mut holders: Vec<CfGuard> = Vec::new();
        let Some(ax_windows) = ax_copy_attr(app_elem.as_ptr(), "AXWindows") else {
            continue;
        };
        let ax_windows_ptr = ax_windows.as_ptr();
        let ax_window_count = unsafe { CFArrayGetCount(ax_windows_ptr) };
        holders.push(ax_windows);
        let mut pairs: Vec<(u64, u64)> = Vec::new();
        for i in 0..ax_window_count {
            let ax_win = unsafe { CFArrayGetValueAtIndex(ax_windows_ptr, i) };
            if ax_win.is_null() {
                continue;
            }
            let Some(parent_bounds) = ax_bounds(ax_win) else {
                continue;
            };
            let parent_title = ax_title(ax_win);
            let parent_candidates = indices.iter().map(|&idx| {
                (windows[idx].window_id, windows[idx].bounds, windows[idx].title.clone())
            });
            let Some(parent_cg) = unique_window_match(parent_bounds, &parent_title, parent_candidates) else {
                continue;
            };
            let Some(children) = ax_copy_attr(ax_win, "AXChildren") else {
                continue;
            };
            let children_ptr = children.as_ptr();
            let child_count = unsafe { CFArrayGetCount(children_ptr) };
            let mut sheets: Vec<(Rect, String)> = Vec::new();
            for j in 0..child_count.min(64) {
                let child = unsafe { CFArrayGetValueAtIndex(children_ptr, j) };
                if child.is_null() {
                    continue;
                }
                let role = ax_copy_attr(child, "AXRole")
                    .and_then(|g| cf_to_string(g.as_ptr()))
                    .unwrap_or_default();
                if role == "AXSheet" || role == "AXDialog" || role == "AXSystemDialog" {
                    if let Some(bounds) = ax_bounds(child) {
                        sheets.push((bounds, ax_title(child)));
                    }
                }
            }
            holders.push(children);
            for (sheet_bounds, sheet_title) in sheets {
                let candidates = indices.iter()
                    .filter(|&&idx| windows[idx].window_id != parent_cg && windows[idx].owner_window_id.is_none())
                    .map(|&idx| {
                        (windows[idx].window_id, windows[idx].bounds, windows[idx].title.clone())
                    });
                if let Some(sheet_cg) = unique_window_match(sheet_bounds, &sheet_title, candidates) {
                    pairs.push((sheet_cg, parent_cg));
                }
            }
        }
        drop(holders);
        for (sheet_cg, parent_cg) in pairs {
            if let Some(window) = windows.iter_mut().find(|w| w.window_id == sheet_cg) {
                if window.owner_window_id.is_none() {
                    window.owner_window_id = Some(parent_cg);
                }
            }
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Permission {
    Accessibility,
    ScreenRecording,
}

impl Permission {
    fn next_missing(health: &HealthResult) -> Option<Self> {
        if !health.accessibility_trusted {
            Some(Self::Accessibility)
        } else if !health.screen_recording_granted {
            Some(Self::ScreenRecording)
        } else {
            None
        }
    }

    fn settings(self) -> (&'static str, &'static str) {
        match self {
            Self::Accessibility => ("Accessibility", "Privacy_Accessibility"),
            Self::ScreenRecording => ("Screen & System Audio Recording", "Privacy_ScreenCapture"),
        }
    }

    fn request(self) -> Result<(), HelperError> {
        match self {
            Self::Accessibility => {
                let keys = [unsafe { kAXTrustedCheckOptionPrompt }];
                let values = [unsafe { kCFBooleanTrue }];
                let options = CfGuard::new(unsafe {
                    CFDictionaryCreate(
                        std::ptr::null(),
                        keys.as_ptr(),
                        values.as_ptr(),
                        1,
                        &kCFTypeDictionaryKeyCallBacks as *const c_void,
                        &kCFTypeDictionaryValueCallBacks as *const c_void,
                    )
                })
                .ok_or_else(|| HelperError {
                    code: "PERMISSION_REQUEST_FAILED".to_string(),
                    message: "Could not prepare the macOS Accessibility request.".to_string(),
                })?;
                unsafe { AXIsProcessTrustedWithOptions(options.as_ptr()) };
            }
            Self::ScreenRecording => {
                unsafe { CGRequestScreenCaptureAccess() };
            }
        }
        Ok(())
    }
}

fn select_target_window(
    list: &ListWindowsResult,
    window_id: Option<u64>,
    pid: Option<i32>,
    app_name: Option<&str>,
) -> Option<WindowInfo> {
    if let Some(wid) = window_id {
        return list.windows.iter().find(|w| w.window_id == wid).cloned();
    }
    if let Some(pid) = pid {
        if let Some(found) = list.windows.iter().find(|w| w.pid == pid) {
            return Some(found.clone());
        }
    }
    if let Some(app) = app_name {
        let lower = app.to_ascii_lowercase();
        if let Some(found) = list
            .windows
            .iter()
            .find(|w| w.app_name.to_ascii_lowercase() == lower)
            .or_else(|| list.windows.iter().find(|w| w.app_name.to_ascii_lowercase().contains(&lower)))
        {
            return Some(found.clone());
        }
    }
    list.windows
        .iter()
        .find(|w| w.focused)
        .or_else(|| list.windows.first())
        .cloned()
}

fn ax_perform_named_action(node: AXUIElementRef, action_name: &str) -> i32 {
    let Some(action) = cf_str(action_name) else {
        return -1;
    };
    unsafe { AXUIElementPerformAction(node, action.as_ptr()) }
}

fn ax_set_bool_attribute(node: AXUIElementRef, attribute: &str, value: bool) -> i32 {
    let Some(attr) = cf_str(attribute) else {
        return -1;
    };
    let cf_value = unsafe { if value { kCFBooleanTrue } else { kCFBooleanFalse } };
    unsafe { AXUIElementSetAttributeValue(node, attr.as_ptr(), cf_value) }
}

fn find_descendant_with_role(
    root: AXUIElementRef,
    role_name: &str,
    max_depth: usize,
) -> Option<CfGuard> {
    let mut holders: Vec<CfGuard> = Vec::new();
    let mut queue: VecDeque<(AXUIElementRef, usize)> = VecDeque::new();
    if let Some(children) = ax_copy_attr(root, "AXChildren") {
        let arr_ptr = children.as_ptr();
        let count = unsafe { CFArrayGetCount(arr_ptr) };
        for i in 0..count.min(32) {
            let child = unsafe { CFArrayGetValueAtIndex(arr_ptr, i) };
            if !child.is_null() {
                queue.push_back((child, 1));
            }
        }
        holders.push(children);
    }
    while let Some((node, depth)) = queue.pop_front() {
        let node_role = ax_copy_attr(node, "AXRole")
            .and_then(|g| cf_to_string(g.as_ptr()))
            .unwrap_or_default();
        if node_role == role_name {
            let retained = CfGuard::new(unsafe { CFRetain(node) });
            drop(holders);
            return retained;
        }
        if depth < max_depth {
            if let Some(children) = ax_copy_attr(node, "AXChildren") {
                let arr_ptr = children.as_ptr();
                let count = unsafe { CFArrayGetCount(arr_ptr) };
                for i in 0..count.min(32) {
                    let child = unsafe { CFArrayGetValueAtIndex(arr_ptr, i) };
                    if !child.is_null() {
                        queue.push_back((child, depth + 1));
                    }
                }
                holders.push(children);
            }
        }
    }
    drop(holders);
    None
}

/// Revalidate a cached AX node before using it: role, subrole, label and bounds must still match
/// the snapshot metadata. A mismatch means the cached tree is stale and must not be acted on.
fn cached_node_matches(node: AXUIElementRef, element: &A11yElement) -> bool {
    let Some(role) = ax_copy_attr(node, "AXRole").and_then(|g| cf_to_string(g.as_ptr())) else {
        return false;
    };
    if element.native_role.as_deref() != Some(role.as_str()) {
        return false;
    }
    let subrole = ax_copy_attr(node, "AXSubrole").and_then(|g| cf_to_string(g.as_ptr()));
    if subrole != element.subrole {
        return false;
    }
    let Some(bounds) = ax_bounds(node) else {
        return false;
    };
    let cached = element.bounds;
    if (bounds.x - cached.x).abs() > 1.0
        || (bounds.y - cached.y).abs() > 1.0
        || (bounds.width - cached.width).abs() > 1.0
        || (bounds.height - cached.height).abs() > 1.0
    {
        return false;
    }
    let title = ax_copy_attr(node, "AXTitle")
        .and_then(|g| cf_to_string(g.as_ptr()))
        .filter(|s| !s.trim().is_empty())
        .map(|s| truncate_str(s, 80));
    if title != element.title {
        return false;
    }
    let description = ax_copy_attr(node, "AXDescription")
        .and_then(|g| cf_to_string(g.as_ptr()))
        .filter(|s| !s.trim().is_empty())
        .map(|s| truncate_str(s, 80));
    if description != element.description {
        return false;
    }
    true
}

fn stale_generation_error(requested: Option<u64>, current: Option<u64>, detail: &str) -> HelperError {
    HelperError {
        code: "A11Y_TARGET_STALE".to_string(),
        message: format!(
            "Accessibility snapshot generation is stale (requested {:?}, current {:?}): {detail}. Call accessibility_tree/desktop_inspect again before retrying.",
            requested, current
        ),
    }
}

fn current_frontmost_pid() -> Option<i32> {
    if let Some((pid, _)) = focused_app_via_ax() {
        if pid > 0 {
            return Some(pid);
        }
    }
    let pid = unsafe { aap_macos_frontmost_pid() };
    (pid > 0).then_some(pid)
}

fn wait_until_frontmost(pid: i32, timeout_ms: u64) -> bool {
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        if current_frontmost_pid() == Some(pid) {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        thread::sleep(Duration::from_millis(25));
    }
}

fn focus_application_pid(pid: i32) -> bool {
    // 1. NSRunningApplication activation (works for ordinary app switching).
    if activate_pid_native(pid) && wait_until_frontmost(pid, 220) {
        return true;
    }
    // 2. Accessibility AXFrontmost: the reliable path for same-executable multi-instance and
    //    cooperative activation on modern macOS where activate(ignoringOtherApps:) is ignored.
    if let Some(app_elem) = CfGuard::new(unsafe { AXUIElementCreateApplication(pid) }) {
        if let Some(attr) = cf_str("AXFrontmost") {
            let err = unsafe { AXUIElementSetAttributeValue(app_elem.as_ptr(), attr.as_ptr(), kCFBooleanTrue) };
            if err == 0 && wait_until_frontmost(pid, 320) {
                return true;
            }
        }
    }
    // 3. System Events fallback (requires Automation permission; best effort).
    let script = format!(
        "tell application \"System Events\" to set frontmost of first process whose unix id is {} to true",
        pid
    );
    let _ = Command::new("/usr/bin/osascript")
        .arg("-e")
        .arg(&script)
        .status();
    wait_until_frontmost(pid, 250)
}

fn raise_application_window(pid: i32, target_win: &WindowInfo) -> bool {
    let Some(app_elem) = CfGuard::new(unsafe { AXUIElementCreateApplication(pid) }) else {
        return false;
    };
    enable_manual_accessibility(app_elem.as_ptr());
    let Some(root_win) = resolve_ax_window(app_elem.as_ptr(), Some(target_win)) else {
        return false;
    };
    if let Some(main_attr) = cf_str("AXMain") {
        let _ = unsafe { AXUIElementSetAttributeValue(root_win.as_ptr(), main_attr.as_ptr(), kCFBooleanTrue) };
    }
    if let Some(focused_attr) = cf_str("AXFocusedWindow") {
        let _ = unsafe { AXUIElementSetAttributeValue(app_elem.as_ptr(), focused_attr.as_ptr(), root_win.as_ptr()) };
    }
    ax_perform_named_action(root_win.as_ptr(), "AXRaise") == 0
}

fn ax_toggle_state_from_value(value: f64) -> &'static str {
    let rounded = value.round();
    if rounded == 1.0 {
        "on"
    } else if rounded == 0.0 {
        "off"
    } else {
        "indeterminate"
    }
}

fn perform_ax_expand_collapse(
    node: AXUIElementRef,
    native_role: &str,
    expand: bool,
) -> Result<String, HelperError> {
    let desired_state = if expand { "expanded" } else { "collapsed" };
    let action_label = if expand { "ax_expand" } else { "ax_collapse" };
    if native_role == "AXDisclosureTriangle" {
        let current = ax_copy_f64(node, "AXValue").map(|v| v >= 0.5);
        if current == Some(expand) {
            return Ok(format!("already {desired_state}"));
        }
        let err = ax_perform_named_action(node, "AXPress");
        thread::sleep(Duration::from_millis(35));
        if err == 0 {
            let after = ax_copy_f64(node, "AXValue").map(|v| v >= 0.5);
            if after == Some(expand) {
                return Ok(format!("{action_label} via AXPress"));
            }
        }
        return Err(HelperError {
            code: "A11Y_ACTION_UNSUPPORTED".to_string(),
            message: format!(
                "{action_label} on disclosure triangle did not reach {desired_state} (AXPress AXError {err})."
            ),
        });
    }
    let attempts: [(&str, fn(AXUIElementRef, &str) -> Option<bool>); 2] = [
        ("AXExpanded", ax_copy_bool),
        ("AXDisclosing", ax_copy_bool),
    ];
    for (attr, reader) in attempts {
        if ax_copy_attr(node, attr).is_none() {
            continue;
        }
        if reader(node, attr) == Some(expand) {
            return Ok(format!("already {desired_state}"));
        }
        let err = ax_set_bool_attribute(node, attr, expand);
        if err == 0 {
            thread::sleep(Duration::from_millis(35));
            if reader(node, attr) == Some(expand) {
                return Ok(format!("{action_label} via {attr}"));
            }
        }
    }
    let std_action = if expand { "AXExpand" } else { "AXCollapse" };
    let std_err = ax_perform_named_action(node, std_action);
    if std_err == 0 {
        thread::sleep(Duration::from_millis(35));
        return Ok(format!("{action_label} via {std_action}"));
    }
    if let Some(triangle) = find_descendant_with_role(node, "AXDisclosureTriangle", 2) {
        let current = ax_copy_f64(triangle.as_ptr(), "AXValue").map(|v| v >= 0.5);
        if current == Some(expand) {
            return Ok(format!("already {desired_state}"));
        }
        let err = ax_perform_named_action(triangle.as_ptr(), "AXPress");
        thread::sleep(Duration::from_millis(35));
        if err == 0 && ax_copy_f64(triangle.as_ptr(), "AXValue").map(|v| v >= 0.5) == Some(expand) {
            return Ok(format!("{action_label} via descendant disclosure triangle AXPress"));
        }
    }
    Err(HelperError {
        code: "A11Y_ACTION_UNSUPPORTED".to_string(),
        message: format!(
            "{action_label} is not supported for role {native_role}: no settable AXExpanded/AXDisclosing attribute, no disclosure triangle, and {std_action} returned AXError {std_err}."
        ),
    })
}

fn perform_ax_toggle(
    node: AXUIElementRef,
    native_role: &str,
    target_state: Option<&str>,
) -> Result<String, HelperError> {
    let desired: Option<bool> = match target_state.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        None | Some("") => None,
        Some("on") => Some(true),
        Some("off") => Some(false),
        Some(other) => {
            return Err(HelperError {
                code: "INVALID_PARAMS".to_string(),
                message: format!("targetState must be \"on\" or \"off\" for ax_toggle, got \"{other}\"."),
            });
        }
    };
    let current_value = ax_copy_f64(node, "AXValue");
    if matches!(native_role, "AXCheckBox" | "AXRadioButton") {
        let Some(current) = current_value else {
            return Err(HelperError {
                code: "A11Y_ACTION_UNSUPPORTED".to_string(),
                message: format!("ax_toggle is not supported for {native_role} without a numeric AXValue toggle state."),
            });
        };
        let current_on = current.round() == 1.0;
        if let Some(want) = desired {
            if current_on == want {
                return Ok(format!("already {}", if want { "on" } else { "off" }));
            }
        }
        let err = ax_perform_named_action(node, "AXPress");
        if err != 0 {
            return Err(HelperError {
                code: "A11Y_ACTION_UNSUPPORTED".to_string(),
                message: format!("ax_toggle AXPress failed on {native_role} (AXError {err})."),
            });
        }
        thread::sleep(Duration::from_millis(40));
        let want_after = desired.unwrap_or(!current_on);
        let after = ax_copy_f64(node, "AXValue").map(|v| v.round() == 1.0);
        if after == Some(want_after) {
            return Ok(format!("toggled to {}", if want_after { "on" } else { "off" }));
        }
        return Err(HelperError {
            code: "A11Y_ACTION_UNSUPPORTED".to_string(),
            message: format!(
                "ax_toggle did not reach the requested state on {native_role} (AXValue after AXPress: {:?}).",
                after
            ),
        });
    }
    if native_role == "AXDisclosureTriangle" {
        let current = current_value.map(|v| v >= 0.5);
        if let (Some(current_expanded), Some(want)) = (current, desired) {
            if current_expanded == want {
                return Ok(format!("already {}", if want { "expanded" } else { "collapsed" }));
            }
        }
        let err = ax_perform_named_action(node, "AXPress");
        thread::sleep(Duration::from_millis(35));
        let after = ax_copy_f64(node, "AXValue").map(|v| v >= 0.5);
        let ok = if err == 0 {
            match (after, desired) {
                (Some(state), Some(want)) => state == want,
                (Some(state), None) => Some(state) != current,
                _ => false,
            }
        } else {
            false
        };
        if ok {
            return Ok(format!(
                "toggled disclosure triangle to {}",
                if after == Some(true) { "expanded" } else { "collapsed" }
            ));
        }
        return Err(HelperError {
            code: "A11Y_ACTION_UNSUPPORTED".to_string(),
            message: format!("ax_toggle on disclosure triangle failed (AXPress AXError {err}, AXValue after {:?}).", after),
        });
    }
    Err(HelperError {
        code: "A11Y_ACTION_UNSUPPORTED".to_string(),
        message: format!(
            "ax_toggle is not supported for role {native_role}: element exposes no toggle semantics (numeric AXValue)."
        ),
    })
}

fn perform_ax_select(node: AXUIElementRef, native_role: &str) -> Result<String, HelperError> {
    let attr = cf_str("AXSelected").ok_or_else(|| HelperError {
        code: "A11Y_ACTION_FAILED".to_string(),
        message: "Failed to construct AXSelected attribute name.".to_string(),
    })?;
    let err = unsafe { AXUIElementSetAttributeValue(node, attr.as_ptr(), kCFBooleanTrue) };
    if err == 0 {
        thread::sleep(Duration::from_millis(25));
        if ax_copy_bool(node, "AXSelected") == Some(true) {
            return Ok("selected via AXSelected=true".to_string());
        }
    }
    let selectable_role = matches!(
        native_role,
        "AXRow" | "AXCell" | "AXTab" | "AXMenuItem" | "AXColumn"
    );
    if selectable_role {
        let press_err = ax_perform_named_action(node, "AXPress");
        if press_err == 0 {
            thread::sleep(Duration::from_millis(35));
            if ax_copy_bool(node, "AXSelected") == Some(true) {
                return Ok("selected via AXPress".to_string());
            }
            return Ok("AXPress dispatched for selection (element exposes no AXSelected to verify)".to_string());
        }
        return Err(HelperError {
            code: "A11Y_ACTION_UNSUPPORTED".to_string(),
            message: format!(
                "ax_select is not supported for {native_role}: AXSelected set returned AXError {err} and AXPress returned AXError {press_err}."
            ),
        });
    }
    Err(HelperError {
        code: "A11Y_ACTION_UNSUPPORTED".to_string(),
        message: format!("ax_select is not supported for role {native_role}: AXSelected is not settable (AXError {err})."),
    })
}

impl MacosBackend {
    fn scan_ax_snapshot(
        &self,
        pid: i32,
        target_win: Option<&WindowInfo>,
        max_depth: usize,
        max_nodes: usize,
    ) -> Result<AxSnapshot, HelperError> {
        let app_elem = CfGuard::new(unsafe { AXUIElementCreateApplication(pid) }).ok_or_else(|| HelperError {
            code: "AX_APP_FAILED".to_string(),
            message: format!("Failed to create AXUIElement for pid {pid}."),
        })?;
        enable_manual_accessibility(app_elem.as_ptr());
        let root_win = resolve_ax_window(app_elem.as_ptr(), target_win);
        if target_win.is_some() && root_win.is_none() {
            return Err(HelperError {
                code: "A11Y_WINDOW_NOT_FOUND".to_string(),
                message: "Could not uniquely match the requested window to an AX window.".to_string(),
            });
        }
        let root_ptr = root_win
            .as_ref()
            .map(|g| g.as_ptr())
            .unwrap_or_else(|| app_elem.as_ptr());

        let win_pos = ax_point(root_ptr, "AXPosition");
        let win_sz = ax_size(root_ptr, "AXSize");
        let window_bounds = match (win_pos, win_sz) {
            (Some(p), Some(s)) if s.width > 0.0 && s.height > 0.0 => Some(Rect {
                x: p.x,
                y: p.y,
                width: s.width,
                height: s.height,
            }),
            _ => target_win.map(|w| w.bounds),
        };
        let norm_ref = window_bounds.unwrap_or(Rect {
            x: 0.0,
            y: 0.0,
            width: 1440.0,
            height: 900.0,
        });
        let window_title = ax_copy_attr(root_ptr, "AXTitle")
            .and_then(|g| cf_to_string(g.as_ptr()))
            .or_else(|| target_win.map(|w| w.title.clone()));

        let max_depth = max_depth.clamp(1, MAX_AX_DEPTH);
        let max_nodes = max_nodes.clamp(10, 300);
        let generation = self.next_generation();
        let window_id = target_win.map(|w| w.window_id);
        let mut nodes: Vec<AxNode> = Vec::new();
        let mut truncated = false;
        let mut visited = 0usize;
        let max_visited = max_nodes * 12;

        let mut owned_holders: Vec<CfGuard> = Vec::new();
        let mut queue: VecDeque<(AXUIElementRef, usize)> = VecDeque::new();
        queue.push_back((root_ptr, 0));

        while let Some((node, depth)) = queue.pop_front() {
            if nodes.len() >= max_nodes || visited >= max_visited {
                truncated = true;
                break;
            }
            visited += 1;

            let native_role = ax_copy_attr(node, "AXRole")
                .and_then(|g| cf_to_string(g.as_ptr()))
                .unwrap_or_default();
            let subrole = ax_copy_attr(node, "AXSubrole").and_then(|g| cf_to_string(g.as_ptr()));
            let sensitive = native_role == "AXSecureTextField"
                || subrole.as_deref() == Some("AXSecureTextField");

            if depth > 0 && is_interesting_role(&native_role) {
                if let (Some(pos), Some(sz)) = (ax_point(node, "AXPosition"), ax_size(node, "AXSize")) {
                    if sz.width >= 4.0 && sz.height >= 4.0 {
                        let title = ax_copy_attr(node, "AXTitle")
                            .and_then(|g| cf_to_string(g.as_ptr()))
                            .filter(|s| !s.trim().is_empty())
                            .map(|s| truncate_str(s, 80));
                        let description = ax_copy_attr(node, "AXDescription")
                            .and_then(|g| cf_to_string(g.as_ptr()))
                            .filter(|s| !s.trim().is_empty())
                            .map(|s| truncate_str(s, 80));
                        let value = if sensitive {
                            None
                        } else {
                            ax_copy_attr(node, "AXValue")
                                .and_then(|g| cf_to_string(g.as_ptr()))
                                .filter(|s| !s.trim().is_empty())
                                .map(|s| truncate_str(s, 80))
                        };
                        let enabled = ax_copy_attr(node, "AXEnabled")
                            .and_then(|g| cf_to_bool(g.as_ptr()))
                            .unwrap_or(true);
                        let focused = ax_copy_attr(node, "AXFocused")
                            .and_then(|g| cf_to_bool(g.as_ptr()))
                            .unwrap_or(false);
                        let has_label = title.is_some() || description.is_some() || value.is_some();
                        if has_label || native_role != "AXStaticText" {
                            let (toggle_state, is_selected, expand_collapse_state, range_value) =
                                extract_semantic_fields(node, &native_role, sensitive);
                            let cx = pos.x + sz.width / 2.0;
                            let cy = pos.y + sz.height / 2.0;
                            let id = format!("e{}", nodes.len() + 1);
                            let element = A11yElement {
                                id,
                                role: normalize_ax_role(&native_role, subrole.as_deref()),
                                native_role: Some(native_role),
                                subrole,
                                title,
                                description,
                                value,
                                toggle_state,
                                is_selected,
                                expand_collapse_state,
                                range_value,
                                window_id,
                                generation: Some(generation),
                                bounds: Rect {
                                    x: pos.x,
                                    y: pos.y,
                                    width: sz.width,
                                    height: sz.height,
                                },
                                center: Point {
                                    x: (cx * 10.0).round() / 10.0,
                                    y: (cy * 10.0).round() / 10.0,
                                },
                                norm_x: normalize_coord(cx, norm_ref.x, norm_ref.width),
                                norm_y: normalize_coord(cy, norm_ref.y, norm_ref.height),
                                enabled,
                                focused,
                                sensitive,
                            };
                            let Some(retained) = CfGuard::new(unsafe { CFRetain(node) }) else {
                                continue;
                            };
                            nodes.push(AxNode {
                                element,
                                node: retained,
                            });
                        }
                    }
                }
            }

            if depth < max_depth {
                if let Some(children) = ax_copy_attr(node, "AXChildren") {
                    let count = unsafe { CFArrayGetCount(children.as_ptr()) };
                    let arr_ptr = children.as_ptr();
                    owned_holders.push(children);
                    for i in 0..count.min(128) {
                        let child = unsafe { CFArrayGetValueAtIndex(arr_ptr, i) };
                        if !child.is_null() {
                            queue.push_back((child, depth + 1));
                        }
                    }
                }
            }
        }
        drop(owned_holders);

        Ok(AxSnapshot {
            generation,
            window_id,
            pid,
            app_name: target_win.map(|w| w.app_name.clone()),
            window_title,
            window_bounds,
            truncated,
            nodes,
        })
    }

    fn store_ax_snapshot(&self, snapshot: AxSnapshot) -> u64 {
        let generation = snapshot.generation;
        let Some(window_id) = snapshot.window_id else {
            return generation;
        };
        let mut cache = self.ax_cache.borrow_mut();
        cache.retain(|entry| !(entry.window_id == Some(window_id) && entry.pid == snapshot.pid));
        cache.push(snapshot);
        while cache.len() > 8 {
            cache.remove(0);
        }
        generation
    }

    fn invalidate_ax_snapshot(&self, pid: Option<i32>, window_id: u64) {
        let mut cache = self.ax_cache.borrow_mut();
        cache.retain(|entry| !(entry.window_id == Some(window_id) && pid.map_or(true, |p| entry.pid == p)));
    }

    fn resolve_ax_action_target(
        &self,
        params: &ActionParams,
        element_id: &str,
    ) -> Result<(CfGuard, A11yElement, u64, u64, bool), HelperError> {
        let requested_gen = params.generation;
        let window_id = params.window_id;
        let pid_hint = params.pid;
        if let Some(wid) = window_id {
            let cached = {
                let cache = self.ax_cache.borrow();
                cache
                    .iter()
                    .position(|entry| entry.window_id == Some(wid) && pid_hint.map_or(true, |p| entry.pid == p))
            };
            if let Some(pos) = cached {
                let (gen_val, pid_val, outcome) = {
                    let cache = self.ax_cache.borrow();
                    let snapshot = &cache[pos];
                    if let Some(g) = requested_gen {
                        if g != snapshot.generation {
                            return Err(stale_generation_error(
                                requested_gen,
                                Some(snapshot.generation),
                                &format!("cached snapshot for window {wid} has a different generation"),
                            ));
                        }
                    }
                    let found = snapshot
                        .nodes
                        .iter()
                        .position(|node| node.element.id == element_id)
                        .map(|idx| {
                            let element = snapshot.nodes[idx].element.clone();
                            let node_ptr = snapshot.nodes[idx].node.as_ptr();
                            let matches = cached_node_matches(node_ptr, &element);
                            (element, node_ptr, matches)
                        });
                    (snapshot.generation, snapshot.pid, found)
                };
                match outcome {
                    Some((element, node_ptr, true)) => {
                        if element.sensitive {
                            return Err(HelperError {
                                code: "SENSITIVE_ELEMENT_BLOCKED".to_string(),
                                message: format!("Refusing to automate sensitive element {element_id}."),
                            });
                        }
                        let Some(retained) = CfGuard::new(unsafe { CFRetain(node_ptr) }) else {
                            return Err(HelperError {
                                code: "A11Y_TARGET_STALE".to_string(),
                                message: format!("Cached element {element_id} could not be retained."),
                            });
                        };
                        return Ok((retained, element, wid, gen_val, true));
                    }
                    Some((_, _, false)) => {
                        self.invalidate_ax_snapshot(pid_hint.or(Some(pid_val)), wid);
                        if requested_gen.is_some() {
                            return Err(stale_generation_error(
                                requested_gen,
                                Some(gen_val),
                                &format!("element {element_id} no longer matches the cached snapshot identity/bounds"),
                            ));
                        }
                    }
                    None => {
                        if requested_gen.is_some() {
                            return Err(stale_generation_error(
                                requested_gen,
                                Some(gen_val),
                                &format!("element {element_id} is not part of the cached snapshot for window {wid}"),
                            ));
                        }
                    }
                }
            } else if requested_gen.is_some() {
                return Err(stale_generation_error(
                    requested_gen,
                    None,
                    &format!("no cached accessibility snapshot exists for window {wid}"),
                ));
            }
        } else if let Some(g) = requested_gen {
            // No explicit windowId: locate the cached snapshot carrying the requested generation.
            let cache = self.ax_cache.borrow();
            let hit = cache.iter().position(|entry| entry.generation == g && pid_hint.map_or(true, |p| entry.pid == p));
            let Some(pos) = hit else {
                return Err(stale_generation_error(Some(g), None, "no cached accessibility snapshot carries this generation"));
            };
            let snapshot = &cache[pos];
            let found = snapshot
                .nodes
                .iter()
                .position(|node| node.element.id == element_id)
                .map(|idx| {
                    let element = snapshot.nodes[idx].element.clone();
                    let node_ptr = snapshot.nodes[idx].node.as_ptr();
                    let matches = cached_node_matches(node_ptr, &element);
                    (element, node_ptr, matches)
                });
            let wid = snapshot.window_id.unwrap_or(0);
            let gen_val = snapshot.generation;
            let pid_val = snapshot.pid;
            match found {
                Some((element, node_ptr, true)) => {
                    if element.sensitive {
                        return Err(HelperError {
                            code: "SENSITIVE_ELEMENT_BLOCKED".to_string(),
                            message: format!("Refusing to automate sensitive element {element_id}."),
                        });
                    }
                    let Some(retained) = CfGuard::new(unsafe { CFRetain(node_ptr) }) else {
                        return Err(HelperError {
                            code: "A11Y_TARGET_STALE".to_string(),
                            message: format!("Cached element {element_id} could not be retained."),
                        });
                    };
                    drop(cache);
                    return Ok((retained, element, wid, gen_val, true));
                }
                Some((_, _, false)) => {
                    drop(cache);
                    self.invalidate_ax_snapshot(Some(pid_val), wid);
                    return Err(stale_generation_error(
                        requested_gen,
                        Some(gen_val),
                        &format!("element {element_id} no longer matches the cached snapshot identity/bounds"),
                    ));
                }
                None => {
                    return Err(stale_generation_error(
                        requested_gen,
                        Some(gen_val),
                        &format!("element {element_id} is not part of the cached snapshot"),
                    ));
                }
            }
        }

        // No usable cache (or no generation pin): fresh scan via current window list.
        let list = self.list_windows()?;
        let Some(target_win) = select_target_window(&list, window_id, pid_hint, params.app_name.as_deref()) else {
            return Err(HelperError {
                code: "NO_TARGET_WINDOW".to_string(),
                message: "The requested accessibility window is no longer visible.".to_string(),
            });
        };
        let pid = target_win.pid;
        let snapshot = self.scan_ax_snapshot(pid, Some(&target_win), MAX_AX_DEPTH, 150)?;
        let generation = snapshot.generation;
        let wid = target_win.window_id;
        let found = snapshot.nodes.iter().position(|node| node.element.id == element_id).map(|idx| {
            let element = snapshot.nodes[idx].element.clone();
            let node_ptr = snapshot.nodes[idx].node.as_ptr();
            let retained = CfGuard::new(unsafe { CFRetain(node_ptr) });
            (element, retained)
        });
        self.store_ax_snapshot(snapshot);
        let Some((element, maybe_retained)) = found else {
            return Err(HelperError {
                code: "A11Y_ELEMENT_NOT_FOUND".to_string(),
                message: format!("Accessibility element {element_id} was not found."),
            });
        };
        if element.sensitive {
            return Err(HelperError {
                code: "SENSITIVE_ELEMENT_BLOCKED".to_string(),
                message: format!("Refusing to automate sensitive element {element_id}."),
            });
        }
        let retained = maybe_retained.ok_or_else(|| HelperError {
            code: "A11Y_TARGET_STALE".to_string(),
            message: format!("Accessibility element {element_id} could not be retained."),
        })?;
        Ok((retained, element, wid, generation, false))
    }

    fn perform_ax_action(&self, params: &ActionParams) -> Result<ActionResult, HelperError> {
        let action = params.action.as_str();
        if !unsafe { AXIsProcessTrusted() } {
            return Err(HelperError {
                code: "ACCESSIBILITY_NOT_TRUSTED".to_string(),
                message: "Accessibility permission is required for background AX actions.".to_string(),
            });
        }
        let target_elem_id = params.element_id.clone().ok_or_else(|| HelperError {
            code: "INVALID_PARAMS".to_string(),
            message: format!("elementId is required for {action}."),
        })?;
        let (node_guard, element, window_id, generation, cache_hit) =
            self.resolve_ax_action_target(params, &target_elem_id)?;
        let node = node_guard.as_ptr();
        let native_role = element
            .native_role
            .clone()
            .or_else(|| ax_copy_attr(node, "AXRole").and_then(|g| cf_to_string(g.as_ptr())))
            .unwrap_or_default();

        let note = match action {
            "ax_press" => {
                let err = ax_perform_named_action(node, "AXPress");
                if err != 0 {
                    return Err(HelperError {
                        code: "A11Y_ACTION_UNSUPPORTED".to_string(),
                        message: format!(
                            "AXPress on {target_elem_id} returned AXError {err}; fallback to physical click."
                        ),
                    });
                }
                thread::sleep(Duration::from_millis(20));
                format!("background AXPress on {target_elem_id}")
            }
            "ax_set_value" => {
                let text = params.text.clone().ok_or_else(|| HelperError {
                    code: "INVALID_PARAMS".to_string(),
                    message: "text is required for ax_set_value.".to_string(),
                })?;
                let attr = cf_str("AXValue").ok_or_else(|| HelperError {
                    code: "AX_ACTION_FAILED".to_string(),
                    message: "Failed to construct AXValue string.".to_string(),
                })?;
                let val = cf_str(&text).ok_or_else(|| HelperError {
                    code: "AX_ACTION_FAILED".to_string(),
                    message: "Failed to construct CFString for text.".to_string(),
                })?;
                let err = unsafe { AXUIElementSetAttributeValue(node, attr.as_ptr(), val.as_ptr()) };
                if err != 0 {
                    return Err(HelperError {
                        code: "A11Y_ACTION_UNSUPPORTED".to_string(),
                        message: format!(
                            "AXSetValue on {target_elem_id} returned AXError {err}; fallback to physical input."
                        ),
                    });
                }
                thread::sleep(Duration::from_millis(20));
                format!(
                    "background AXSetValue ({} chars) on {target_elem_id}",
                    text.chars().count()
                )
            }
            "ax_expand" => {
                let detail = perform_ax_expand_collapse(node, &native_role, true)?;
                thread::sleep(Duration::from_millis(20));
                format!("background ax_expand on {target_elem_id} ({detail})")
            }
            "ax_collapse" => {
                let detail = perform_ax_expand_collapse(node, &native_role, false)?;
                thread::sleep(Duration::from_millis(20));
                format!("background ax_collapse on {target_elem_id} ({detail})")
            }
            "ax_toggle" => {
                let detail = perform_ax_toggle(node, &native_role, params.target_state.as_deref())?;
                thread::sleep(Duration::from_millis(20));
                format!("background ax_toggle on {target_elem_id} ({detail})")
            }
            "ax_select" => {
                let detail = perform_ax_select(node, &native_role)?;
                thread::sleep(Duration::from_millis(20));
                format!("background ax_select on {target_elem_id} ({detail})")
            }
            other => {
                return Err(HelperError {
                    code: "UNKNOWN_ACTION".to_string(),
                    message: format!("Unsupported AX action: {other}"),
                });
            }
        };
        drop(node_guard);
        // The action may have mutated the tree. Cached refs are never returned as observations
        // and every later AX action revalidates role/subrole/bounds/label before use; a mismatch
        // invalidates the snapshot and fails with A11Y_TARGET_STALE.
        Ok(ActionResult {
            action: action.to_string(),
            cursor: current_cursor_internal(),
            text: None,
            note: Some(format!(
                "{note} [gen={generation}, windowId={window_id}, cache={}]",
                if cache_hit { "hit" } else { "fresh" }
            )),
        })
    }

    fn verify_foreground_before_input(&self, action: &str, params: &ActionParams) -> Result<(), HelperError> {
        let expected_window = params.expected_window_id.or(params.window_id);
        let expected_pid = params.expected_pid;
        let expected_app = params.expected_app_name.as_deref();
        if expected_window.is_none() && expected_pid.is_none() && expected_app.is_none() {
            return Ok(());
        }
        let list = self.list_windows()?;
        let mismatch = |detail: String| HelperError {
            code: "FOREGROUND_FOCUS_MISMATCH".to_string(),
            message: format!(
                "Refusing to dispatch {action}: foreground focus does not match the expected target ({detail}). No input event was posted."
            ),
        };
        if let Some(wid) = expected_window {
            if list.focused_window_id != Some(wid) {
                return Err(mismatch(format!(
                    "expected focusedWindowId={wid}, actual focusedWindowId={:?} focusedApp={:?}",
                    list.focused_window_id, list.focused_app
                )));
            }
        }
        if let Some(pid) = expected_pid {
            if list.focused_pid != Some(pid) {
                return Err(mismatch(format!(
                    "expected focusedPid={pid}, actual focusedPid={:?}",
                    list.focused_pid
                )));
            }
        }
        if let Some(app) = expected_app {
            let actual = list.focused_app.clone().unwrap_or_default();
            if !actual.eq_ignore_ascii_case(app) {
                return Err(mismatch(format!(
                    "expected focusedApp={app}, actual focusedApp={actual:?}"
                )));
            }
        }
        Ok(())
    }
}

impl DesktopBackend for MacosBackend {
    fn health(&self) -> Result<HealthResult, HelperError> {
        let accessibility_trusted = unsafe { AXIsProcessTrusted() };
        let screen_recording_granted = unsafe { CGPreflightScreenCaptureAccess() };
        let mut hints = Vec::new();
        if !accessibility_trusted {
            hints.push(
                "For Accessibility, use System Settings -> Privacy & Security -> Accessibility and select the app macOS identifies for this request."
                    .to_string(),
            );
        }
        if !screen_recording_granted {
            hints.push(
                "For Screen Recording, use System Settings -> Privacy & Security -> Screen & System Audio Recording and select the app macOS identifies for this request."
                    .to_string(),
            );
        }
        if !hints.is_empty() {
            hints.push(
                "Recheck without prompting from the same client after enabling the app macOS identified. If the setting is enabled and the check is still false, reconnect that MCP client and recheck. If macOS asks you to quit and reopen the app, do that before reconnecting."
                    .to_string(),
            );
        }
        Ok(HealthResult {
            platform: "darwin".to_string(),
            accessibility_trusted,
            screen_recording_granted,
            ready: accessibility_trusted && screen_recording_granted,
            hints,
            capabilities: None,
        })
    }

    fn request_permissions(
        &self,
        params: RequestPermissionsParams,
    ) -> Result<HealthResult, HelperError> {
        let before = self.health()?;
        let Some(permission) = Permission::next_missing(&before) else {
            return Ok(before);
        };

        permission.request()?;
        let mut current = self.health()?;
        let (pane, anchor) = permission.settings();
        current.hints.insert(0, format!("Requested {pane} through macOS."));

        if params.open_settings && Permission::next_missing(&current) == Some(permission) {
            let opened = Command::new("/usr/bin/open")
                .arg(format!("x-apple.systempreferences:com.apple.preference.security?{anchor}"))
                .status()
                .is_ok_and(|status| status.success());
            if !opened {
                current.hints.push(format!(
                    "Could not open System Settings. Open Privacy & Security -> {pane} manually."
                ));
            }
        }
        if permission == Permission::Accessibility && !current.screen_recording_granted {
            current.hints.push(
                "After Accessibility is granted, explicitly request permissions again from the same client to request Screen Recording."
                    .to_string(),
            );
        }
        Ok(current)
    }

    fn list_windows(&self) -> Result<ListWindowsResult, HelperError> {
        let displays = list_displays_internal();
        let focused_ax = frontmost_app();
        let focused_pid = focused_ax.as_ref().map(|(pid, _)| *pid);
        let list_guard = CfGuard::new(unsafe {
            CGWindowListCopyWindowInfo(
                K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY | K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS,
                0,
            )
        })
        .ok_or_else(|| HelperError {
            code: "WINDOW_LIST_FAILED".to_string(),
            message: "CGWindowListCopyWindowInfo returned null.".to_string(),
        })?;

        let count = unsafe { CFArrayGetCount(list_guard.as_ptr()) };
        let mut windows = Vec::new();

        for idx in 0..count {
            let dict = unsafe { CFArrayGetValueAtIndex(list_guard.as_ptr(), idx) };
            if dict.is_null() {
                continue;
            }
            let layer = cf_to_i64(dict_get(dict, "kCGWindowLayer")).unwrap_or(1);
            if layer != 0 {
                continue;
            }
            let alpha = cf_to_f64(dict_get(dict, "kCGWindowAlpha")).unwrap_or(1.0);
            if alpha <= 0.01 {
                continue;
            }
            let bounds_dict = dict_get(dict, "kCGWindowBounds");
            let mut cg_rect = CGRect::default();
            if bounds_dict.is_null()
                || !unsafe { CGRectMakeWithDictionaryRepresentation(bounds_dict, &mut cg_rect) }
            {
                continue;
            }
            if cg_rect.size.width < 20.0 || cg_rect.size.height < 20.0 {
                continue;
            }
            let window_id = cf_to_i64(dict_get(dict, "kCGWindowNumber")).unwrap_or(0) as u64;
            let pid = cf_to_i64(dict_get(dict, "kCGWindowOwnerPID")).unwrap_or(0) as i32;
            let app_name = cf_to_string(dict_get(dict, "kCGWindowOwnerName")).unwrap_or_default();
            let title = cf_to_string(dict_get(dict, "kCGWindowName")).unwrap_or_default();
            if app_name.is_empty() {
                continue;
            }
            let sensitive = is_sensitive_window(&app_name, &title);
            let win_bounds = Rect {
                x: cg_rect.origin.x,
                y: cg_rect.origin.y,
                width: cg_rect.size.width,
                height: cg_rect.size.height,
            };
            let cx = win_bounds.x + win_bounds.width / 2.0;
            let cy = win_bounds.y + win_bounds.height / 2.0;
            let display_id = displays
                .iter()
                .find(|d| {
                    cx >= d.bounds.x
                        && cx < d.bounds.x + d.bounds.width
                        && cy >= d.bounds.y
                        && cy < d.bounds.y + d.bounds.height
                })
                .map(|d| d.id);
            windows.push(WindowInfo {
                window_id,
                owner_window_id: None,
                pid,
                app_name,
                title,
                bounds: win_bounds,
                display_id,
                focused: false,
                sensitive,
            });
        }
        assign_owner_window_ids(&mut windows, focused_pid);

        let focused_window_id = focused_ax.and_then(|(pid, app)| {
            let window = ax_copy_attr(app.as_ptr(), "AXFocusedWindow")?;
            let candidates = windows.iter().filter(|candidate| candidate.pid == pid).map(|candidate| {
                (candidate.window_id, candidate.bounds, candidate.title.clone())
            });
            unique_window_match(ax_bounds(window.as_ptr())?, &ax_title(window.as_ptr()), candidates)
        });
        let focused_app = windows.iter().find(|window| Some(window.pid) == focused_pid)
            .map(|window| window.app_name.clone());
        if let Some(window) = windows.iter_mut().find(|window| Some(window.window_id) == focused_window_id) {
            window.focused = true;
        }

        Ok(ListWindowsResult {
            platform: "darwin".to_string(),
            displays,
            windows,
            focused_app,
            focused_pid,
            focused_window_id,
            cursor: current_cursor_internal(),
        })
    }

    fn cursor_position(&self) -> Result<Point, HelperError> {
        Ok(current_cursor_internal())
    }

    fn capture(&self, params: CaptureParams) -> Result<CaptureResult, HelperError> {
        let displays = list_displays_internal();
        let (logical_bounds, sc_args): (Rect, Vec<String>) = if params.mode == "window" {
            let wid = params.window_id.ok_or_else(|| HelperError {
                code: "INVALID_PARAMS".to_string(),
                message: "windowId is required when capture mode is 'window'.".to_string(),
            })?;
            let list = self.list_windows()?;
            let win = list
                .windows
                .into_iter()
                .find(|w| w.window_id == wid)
                .ok_or_else(|| HelperError {
                    code: "WINDOW_NOT_FOUND".to_string(),
                    message: format!("Window {wid} was not found among visible windows."),
                })?;
            let args = if params.composite_window {
                vec![
                    "-x".to_string(),
                    "-t".to_string(),
                    "png".to_string(),
                    "-R".to_string(),
                    format!(
                        "{},{},{},{}",
                        win.bounds.x.round() as i32,
                        win.bounds.y.round() as i32,
                        win.bounds.width.round().max(1.0) as i32,
                        win.bounds.height.round().max(1.0) as i32
                    ),
                ]
            } else {
                vec![
                    "-x".to_string(),
                    "-o".to_string(),
                    "-t".to_string(),
                    "png".to_string(),
                    "-l".to_string(),
                    wid.to_string(),
                ]
            };
            (win.bounds, args)
        } else {
            let target_idx = params
                .display_id
                .and_then(|did| displays.iter().position(|d| d.id == did))
                .or_else(|| displays.iter().position(|d| d.is_main))
                .unwrap_or(0);
            let display = displays.get(target_idx).cloned().unwrap_or(DisplayInfo {
                id: 0,
                is_main: true,
                bounds: Rect {
                    x: 0.0,
                    y: 0.0,
                    width: 1440.0,
                    height: 900.0,
                },
                pixel_width: 1440,
                pixel_height: 900,
                scale_factor: 1.0,
            });
            let mut args = vec!["-x".to_string(), "-t".to_string(), "png".to_string()];
            if displays.len() > 1 {
                args.push("-D".to_string());
                args.push((target_idx + 1).to_string());
            }
            (display.bounds, args)
        };

        if !unsafe { CGPreflightScreenCaptureAccess() } {
            return Err(HelperError {
                code: "CAPTURE_FAILED".to_string(),
                message: "Screen Recording permission is missing. Check permissions from the same client with desktop_windows (Hub: aap_discover with topic=windows) or explicitly request them with promptPermissions=true."
                    .to_string(),
            });
        }

        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let temp_path = std::env::temp_dir().join(format!(
            "aap-cu-cap-{}-{stamp}.png",
            std::process::id()
        ));

        let mut cmd = Command::new("/usr/sbin/screencapture");
        for arg in &sc_args {
            cmd.arg(arg);
        }
        cmd.arg(&temp_path);
        let output = cmd.output().map_err(|e| HelperError {
            code: "CAPTURE_FAILED".to_string(),
            message: format!("Failed to invoke screencapture: {e}"),
        })?;
        if !output.status.success() || !temp_path.exists() {
            let _ = fs::remove_file(&temp_path);
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(HelperError {
                code: "CAPTURE_FAILED".to_string(),
                message: format!(
                    "screencapture failed (status {}): {}. Check Screen Recording permission.",
                    output.status,
                    stderr.trim()
                ),
            });
        }

        let ocr_elements = if params.include_ocr && params.region.is_none() {
            Some(run_vision_ocr(&temp_path, logical_bounds, 140))
        } else {
            None
        };

        let raw_img = image::open(&temp_path).map_err(|e| {
            let _ = fs::remove_file(&temp_path);
            HelperError {
                code: "CAPTURE_DECODE_FAILED".to_string(),
                message: format!("Failed to decode screenshot: {e}"),
            }
        })?;
        let _ = fs::remove_file(&temp_path);

        let (orig_w, orig_h) = raw_img.dimensions();
        let (cropped_img, effective_logical_bounds) = if let Some(reg) = params.region {
            let rx = (reg.x.clamp(0.0, 999.0) / 1000.0 * orig_w as f64).floor() as u32;
            let ry = (reg.y.clamp(0.0, 999.0) / 1000.0 * orig_h as f64).floor() as u32;
            let rw = ((reg.width.clamp(10.0, 1000.0) / 1000.0) * orig_w as f64)
                .round()
                .max(16.0) as u32;
            let rh = ((reg.height.clamp(10.0, 1000.0) / 1000.0) * orig_h as f64)
                .round()
                .max(16.0) as u32;
            let cw = rw.min(orig_w.saturating_sub(rx)).max(1);
            let ch = rh.min(orig_h.saturating_sub(ry)).max(1);
            let sub_bounds = Rect {
                x: logical_bounds.x + (rx as f64 / orig_w as f64) * logical_bounds.width,
                y: logical_bounds.y + (ry as f64 / orig_h as f64) * logical_bounds.height,
                width: (cw as f64 / orig_w as f64) * logical_bounds.width,
                height: (ch as f64 / orig_h as f64) * logical_bounds.height,
            };
            (raw_img.crop_imm(rx, ry, cw, ch), sub_bounds)
        } else {
            (raw_img, logical_bounds)
        };
        let (crop_w, crop_h) = cropped_img.dimensions();
        let max_dim = params.max_dimension.clamp(320, 3840);
        let mut img = if crop_w > max_dim || crop_h > max_dim {
            cropped_img.resize(max_dim, max_dim, FilterType::Triangle)
        } else {
            cropped_img
        };
        let grid_divs = if params.grid_divisions > 0 {
            params.grid_divisions
        } else if params.draw_grid {
            10
        } else {
            0
        };
        if grid_divs > 0 {
            overlay_norm_grid(&mut img, grid_divs);
        }
        let (image_width, image_height) = img.dimensions();

        let use_jpeg = params.format.eq_ignore_ascii_case("jpeg")
            || params.format.eq_ignore_ascii_case("jpg");
        let (mime_type, fmt) = if use_jpeg {
            ("image/jpeg".to_string(), ImageFormat::Jpeg)
        } else {
            ("image/png".to_string(), ImageFormat::Png)
        };

        let mut encoded = Vec::new();
        let mut cursor = std::io::Cursor::new(&mut encoded);
        if use_jpeg {
            img.to_rgb8()
                .write_to(&mut cursor, fmt)
                .map_err(|e| HelperError {
                    code: "CAPTURE_ENCODE_FAILED".to_string(),
                    message: format!("Failed to encode JPEG: {e}"),
                })?;
        } else {
            img.write_to(&mut cursor, fmt).map_err(|e| HelperError {
                code: "CAPTURE_ENCODE_FAILED".to_string(),
                message: format!("Failed to encode PNG: {e}"),
            })?;
        }

        let saved_path = if let Some(ref target_path) = params.output_path {
            let p = PathBuf::from(target_path);
            if let Some(parent) = p.parent() {
                let _ = fs::create_dir_all(parent);
            }
            fs::write(&p, &encoded).map_err(|e| HelperError {
                code: "CAPTURE_WRITE_FAILED".to_string(),
                message: format!("Failed to write screenshot to {}: {e}", p.display()),
            })?;
            Some(target_path.clone())
        } else {
            None
        };

        let scale_x = if image_width > 0 {
            effective_logical_bounds.width / image_width as f64
        } else {
            1.0
        };
        let scale_y = if image_height > 0 {
            effective_logical_bounds.height / image_height as f64
        } else {
            1.0
        };

        Ok(CaptureResult {
            mode: params.mode,
            mime_type,
            image_width,
            image_height,
            logical_bounds: effective_logical_bounds,
            scale_x,
            scale_y,
            path: saved_path,
            base64: if params.include_base64 {
                Some(BASE64.encode(&encoded))
            } else {
                None
            },
            ocr_elements,
        })
    }

    fn accessibility_tree(&self, params: A11yParams) -> Result<A11yResult, HelperError> {
        if !unsafe { AXIsProcessTrusted() } {
            return Err(HelperError {
                code: "ACCESSIBILITY_NOT_TRUSTED".to_string(),
                message: "Accessibility permission is not granted. Enable it in System Settings -> Privacy & Security -> Accessibility."
                    .to_string(),
            });
        }

        let list = self.list_windows()?;
        let target_win = if let Some(wid) = params.window_id {
            Some(
                list.windows
                    .iter()
                    .find(|w| w.window_id == wid)
                    .cloned()
                    .ok_or_else(|| HelperError {
                        code: "WINDOW_NOT_FOUND".to_string(),
                        message: format!("Window {wid} was not found among visible windows."),
                    })?,
            )
        } else if let Some(pid) = params.pid {
            list.windows.iter().find(|w| w.pid == pid).cloned()
        } else {
            list.windows
                .iter()
                .find(|w| w.focused)
                .or_else(|| list.windows.first())
                .cloned()
        };

        let pid = target_win
            .as_ref()
            .map(|w| w.pid)
            .or(params.pid)
            .or(list.focused_pid)
            .ok_or_else(|| HelperError {
                code: "NO_TARGET_WINDOW".to_string(),
                message: "No focused or matching window found for accessibility inspection."
                    .to_string(),
            })?;

        let max_depth = params.max_depth.clamp(1, MAX_AX_DEPTH);
        let max_nodes = params.max_nodes.clamp(10, 300);
        let snapshot = self.scan_ax_snapshot(pid, target_win.as_ref(), max_depth, max_nodes)?;
        let elements = snapshot.nodes.iter().map(|node| node.element.clone()).collect();
        let result = A11yResult {
            pid,
            window_id: snapshot.window_id,
            generation: Some(snapshot.generation),
            app_name: snapshot.app_name.clone(),
            window_title: snapshot.window_title.clone(),
            window_bounds: snapshot.window_bounds,
            truncated: snapshot.truncated,
            elements,
        };
        self.store_ax_snapshot(snapshot);
        Ok(result)
    }

    fn perform_action(&self, params: ActionParams) -> Result<ActionResult, HelperError> {
        let action = params.action.as_str();
        // Every physical CGEvent input rechecks that the foreground focus still matches the
        // intended target immediately before posting the first event; mismatch aborts with
        // FOREGROUND_FOCUS_MISMATCH and posts nothing.
        if matches!(
            action,
            "move" | "click" | "double_click" | "right_click" | "drag" | "scroll"
                | "key_press" | "hotkey" | "type_text"
        ) {
            self.verify_foreground_before_input(action, &params)?;
        }
        match action {
            "move" => {
                let pt = CGPoint {
                    x: params.x.ok_or_else(|| HelperError {
                        code: "INVALID_PARAMS".to_string(),
                        message: "x is required for move".to_string(),
                    })?,
                    y: params.y.ok_or_else(|| HelperError {
                        code: "INVALID_PARAMS".to_string(),
                        message: "y is required for move".to_string(),
                    })?,
                };
                post_mouse_event(K_CG_EVENT_MOUSE_MOVED, pt, K_CG_MOUSE_BUTTON_LEFT, None)?;
                thread::sleep(Duration::from_millis(20));
                Ok(ActionResult {
                    action: action.to_string(),
                    cursor: current_cursor_internal(),
                    text: None,
                    note: None,
                })
            }
            "click" | "double_click" | "right_click" => {
                let pt = CGPoint {
                    x: params.x.ok_or_else(|| HelperError {
                        code: "INVALID_PARAMS".to_string(),
                        message: "x is required for click".to_string(),
                    })?,
                    y: params.y.ok_or_else(|| HelperError {
                        code: "INVALID_PARAMS".to_string(),
                        message: "y is required for click".to_string(),
                    })?,
                };
                let button = if action == "right_click" {
                    "right"
                } else {
                    params.button.as_deref().unwrap_or("left")
                };
                let (down_ty, up_ty, btn) = match button {
                    "right" => (
                        K_CG_EVENT_RIGHT_MOUSE_DOWN,
                        K_CG_EVENT_RIGHT_MOUSE_UP,
                        K_CG_MOUSE_BUTTON_RIGHT,
                    ),
                    "middle" => (
                        K_CG_EVENT_OTHER_MOUSE_DOWN,
                        K_CG_EVENT_OTHER_MOUSE_UP,
                        K_CG_MOUSE_BUTTON_CENTER,
                    ),
                    _ => (
                        K_CG_EVENT_LEFT_MOUSE_DOWN,
                        K_CG_EVENT_LEFT_MOUSE_UP,
                        K_CG_MOUSE_BUTTON_LEFT,
                    ),
                };
                let prev_cursor = if params.restore_cursor {
                    Some(current_cursor_internal())
                } else {
                    None
                };
                post_mouse_event(K_CG_EVENT_MOUSE_MOVED, pt, btn, None)?;
                thread::sleep(Duration::from_millis(12));
                if action == "double_click" {
                    post_mouse_event(down_ty, pt, btn, Some(1))?;
                    post_mouse_event(up_ty, pt, btn, Some(1))?;
                    thread::sleep(Duration::from_millis(35));
                    post_mouse_event(down_ty, pt, btn, Some(2))?;
                    post_mouse_event(up_ty, pt, btn, Some(2))?;
                } else {
                    post_mouse_event(down_ty, pt, btn, Some(1))?;
                    thread::sleep(Duration::from_millis(18));
                    post_mouse_event(up_ty, pt, btn, Some(1))?;
                }
                if let Some(prev) = prev_cursor {
                    thread::sleep(Duration::from_millis(15));
                    let _ = post_mouse_event(
                        K_CG_EVENT_MOUSE_MOVED,
                        CGPoint { x: prev.x, y: prev.y },
                        K_CG_MOUSE_BUTTON_LEFT,
                        None,
                    );
                }
                thread::sleep(Duration::from_millis(25));
                Ok(ActionResult {
                    action: action.to_string(),
                    cursor: current_cursor_internal(),
                    text: None,
                    note: prev_cursor.map(|_| "cursor_restored".to_string()),
                })
            }
            "drag" => {
                let start = CGPoint {
                    x: params.x.ok_or_else(|| HelperError {
                        code: "INVALID_PARAMS".to_string(),
                        message: "x is required for drag".to_string(),
                    })?,
                    y: params.y.ok_or_else(|| HelperError {
                        code: "INVALID_PARAMS".to_string(),
                        message: "y is required for drag".to_string(),
                    })?,
                };
                let end = CGPoint {
                    x: params.end_x.ok_or_else(|| HelperError {
                        code: "INVALID_PARAMS".to_string(),
                        message: "endX is required for drag".to_string(),
                    })?,
                    y: params.end_y.ok_or_else(|| HelperError {
                        code: "INVALID_PARAMS".to_string(),
                        message: "endY is required for drag".to_string(),
                    })?,
                };
                post_mouse_event(K_CG_EVENT_MOUSE_MOVED, start, K_CG_MOUSE_BUTTON_LEFT, None)?;
                thread::sleep(Duration::from_millis(15));
                post_mouse_event(
                    K_CG_EVENT_LEFT_MOUSE_DOWN,
                    start,
                    K_CG_MOUSE_BUTTON_LEFT,
                    Some(1),
                )?;
                let steps = 10;
                for i in 1..=steps {
                    let t = i as f64 / steps as f64;
                    let mid = CGPoint {
                        x: start.x + (end.x - start.x) * t,
                        y: start.y + (end.y - start.y) * t,
                    };
                    post_mouse_event(
                        K_CG_EVENT_LEFT_MOUSE_DRAGGED,
                        mid,
                        K_CG_MOUSE_BUTTON_LEFT,
                        None,
                    )?;
                    thread::sleep(Duration::from_millis(15));
                }
                post_mouse_event(
                    K_CG_EVENT_LEFT_MOUSE_UP,
                    end,
                    K_CG_MOUSE_BUTTON_LEFT,
                    Some(1),
                )?;
                thread::sleep(Duration::from_millis(30));
                Ok(ActionResult {
                    action: action.to_string(),
                    cursor: current_cursor_internal(),
                    text: None,
                    note: None,
                })
            }
            "scroll" => {
                if let (Some(x), Some(y)) = (params.x, params.y) {
                    post_mouse_event(
                        K_CG_EVENT_MOUSE_MOVED,
                        CGPoint { x, y },
                        K_CG_MOUSE_BUTTON_LEFT,
                        None,
                    )?;
                    thread::sleep(Duration::from_millis(15));
                }
                let dy = params.delta_y.unwrap_or(-240);
                let dx = params.delta_x.unwrap_or(0);
                // On macOS CGEventScrollWheelEvent, negative wheel1 scrolls down (content moves up)
                let Some(ev) = CfGuard::new(unsafe {
                    CGEventCreateScrollWheelEvent(
                        std::ptr::null(),
                        K_CG_SCROLL_EVENT_UNIT_PIXEL,
                        2,
                        -dy,
                        -dx,
                    )
                }) else {
                    return Err(HelperError {
                        code: "EVENT_CREATE_FAILED".to_string(),
                        message: "Failed to create scroll wheel event.".to_string(),
                    });
                };
                unsafe { CGEventPost(K_CG_HID_EVENT_TAP, ev.as_ptr()) };
                thread::sleep(Duration::from_millis(40));
                Ok(ActionResult {
                    action: action.to_string(),
                    cursor: current_cursor_internal(),
                    text: None,
                    note: None,
                })
            }
            "key_press" | "hotkey" => {
                let raw_keys: Vec<String> = if let Some(keys) = params.keys {
                    keys
                } else if let Some(k) = params.key {
                    vec![k]
                } else {
                    return Err(HelperError {
                        code: "INVALID_PARAMS".to_string(),
                        message: "key or keys is required for key_press/hotkey".to_string(),
                    });
                };
                let mut flags: u64 = 0;
                let mut primary: Option<u16> = None;
                for token in &raw_keys {
                    if let Some(m) = macos_modifier_flag(token) {
                        flags |= m;
                    } else if let Some(code) = macos_keycode(token) {
                        primary = Some(code);
                    } else {
                        return Err(HelperError {
                            code: "UNKNOWN_KEY".to_string(),
                            message: format!("Unsupported key name: {token}"),
                        });
                    }
                }
                let code = primary.ok_or_else(|| HelperError {
                    code: "INVALID_PARAMS".to_string(),
                    message: "No primary key specified in hotkey.".to_string(),
                })?;
                post_key_event(code, true, flags)?;
                thread::sleep(Duration::from_millis(25));
                post_key_event(code, false, flags)?;
                thread::sleep(Duration::from_millis(35));
                Ok(ActionResult {
                    action: action.to_string(),
                    cursor: current_cursor_internal(),
                    text: None,
                    note: None,
                })
            }
            "type_text" => {
                let text = params.text.ok_or_else(|| HelperError {
                    code: "INVALID_PARAMS".to_string(),
                    message: "text is required for type_text".to_string(),
                })?;
                let saved = read_clipboard();
                write_clipboard(&text)?;
                thread::sleep(Duration::from_millis(25));
                // Cmd+V (keycode 0x09 = 'v')
                post_key_event(0x09, true, K_CG_EVENT_FLAG_MASK_COMMAND)?;
                thread::sleep(Duration::from_millis(25));
                post_key_event(0x09, false, K_CG_EVENT_FLAG_MASK_COMMAND)?;
                thread::sleep(Duration::from_millis(90));
                if let Some(prev) = saved {
                    let _ = write_clipboard(&prev);
                }
                Ok(ActionResult {
                    action: action.to_string(),
                    cursor: current_cursor_internal(),
                    text: None,
                    note: Some(format!("pasted {} chars", text.chars().count())),
                })
            }
            "clipboard_read" => {
                let clip = read_clipboard().unwrap_or_default();
                let chars = clip.chars().count();
                Ok(ActionResult {
                    action: action.to_string(),
                    cursor: current_cursor_internal(),
                    text: Some(clip),
                    note: Some(format!("clipboard_chars:{chars}")),
                })
            }
            "clipboard_write" => {
                let text = params.text.unwrap_or_default();
                write_clipboard(&text)?;
                Ok(ActionResult {
                    action: action.to_string(),
                    cursor: current_cursor_internal(),
                    text: None,
                    note: Some(format!("clipboard_chars:{}", text.chars().count())),
                })
            }
            "focus_app" | "open_app" => {
                if let Some(wid) = params.window_id {
                    let list = self.list_windows()?;
                    let win = list
                        .windows
                        .iter()
                        .find(|w| w.window_id == wid)
                        .cloned()
                        .ok_or_else(|| HelperError {
                            code: "WINDOW_NOT_FOUND".to_string(),
                            message: format!("Window {wid} was not found among visible windows."),
                        })?;
                    if !focus_application_pid(win.pid) {
                        return Err(HelperError {
                            code: "FOCUS_FAILED".to_string(),
                            message: format!(
                                "focus_app({wid}) could not make pid {} frontmost (frontmostPid={:?}).",
                                win.pid,
                                current_frontmost_pid()
                            ),
                        });
                    }
                    raise_application_window(win.pid, &win);
                    let deadline = Instant::now() + Duration::from_millis(280);
                    let mut focused_wid = self.list_windows()?.focused_window_id;
                    while focused_wid != Some(wid) && Instant::now() < deadline {
                        thread::sleep(Duration::from_millis(30));
                        focused_wid = self.list_windows()?.focused_window_id;
                    }
                    if focused_wid != Some(wid) {
                        return Err(HelperError {
                            code: "FOCUS_FAILED".to_string(),
                            message: format!(
                                "focus_app({wid}) did not focus the requested window (focusedWindowId={focused_wid:?})."
                            ),
                        });
                    }
                    return Ok(ActionResult {
                        action: action.to_string(),
                        cursor: current_cursor_internal(),
                        text: None,
                        note: Some(format!("focused {} window {wid}", win.app_name)),
                    });
                }
                let app_name = params.app_name.ok_or_else(|| HelperError {
                    code: "INVALID_PARAMS".to_string(),
                    message: "appName or windowId is required for focus_app/open_app".to_string(),
                })?;
                let list_before = self.list_windows()?;
                let lower = app_name.to_ascii_lowercase();
                let running = list_before
                    .windows
                    .iter()
                    .find(|w| w.app_name.to_ascii_lowercase() == lower)
                    .or_else(|| {
                        list_before
                            .windows
                            .iter()
                            .find(|w| w.app_name.to_ascii_lowercase().contains(&lower))
                    })
                    .cloned();
                if action == "focus_app" {
                    if let Some(win) = running.as_ref() {
                        if focus_application_pid(win.pid) {
                            raise_application_window(win.pid, win);
                            thread::sleep(Duration::from_millis(80));
                            return Ok(ActionResult {
                                action: action.to_string(),
                                cursor: current_cursor_internal(),
                                text: None,
                                note: Some(format!("focused running app {app_name} (pid {})", win.pid)),
                            });
                        }
                    }
                }
                let open_ok = Command::new("/usr/bin/open")
                    .arg("-a")
                    .arg(&app_name)
                    .status()
                    .map(|s| s.success())
                    .unwrap_or(false);
                if !open_ok {
                    let Some(win) = running else {
                        return Err(HelperError {
                            code: "OPEN_APP_FAILED".to_string(),
                            message: format!("Failed to open or focus app '{app_name}'."),
                        });
                    };
                    if !focus_application_pid(win.pid) {
                        return Err(HelperError {
                            code: "FOCUS_FAILED".to_string(),
                            message: format!(
                                "Failed to focus app '{app_name}' pid {} (frontmostPid={:?}).",
                                win.pid,
                                current_frontmost_pid()
                            ),
                        });
                    }
                    raise_application_window(win.pid, &win);
                } else {
                    let deadline = Instant::now() + Duration::from_millis(800);
                    let mut matched = false;
                    let expected_base = lower.trim_end_matches(".app").to_string();
                    while !matched && Instant::now() < deadline {
                        if let Ok(list) = self.list_windows() {
                            matched = list.windows.iter().any(|w| {
                                w.focused
                                    && (w.app_name.to_ascii_lowercase() == lower
                                        || w.app_name.to_ascii_lowercase().contains(&lower))
                            }) || list
                                .focused_app
                                .as_deref()
                                .map(|app| app.to_ascii_lowercase().contains(&expected_base))
                                .unwrap_or(false);
                        }
                        if !matched {
                            thread::sleep(Duration::from_millis(40));
                        }
                    }
                    if !matched {
                        if let Some(win) = running.as_ref() {
                            if focus_application_pid(win.pid) {
                                raise_application_window(win.pid, win);
                            }
                        }
                    }
                }
                thread::sleep(Duration::from_millis(120));
                Ok(ActionResult {
                    action: action.to_string(),
                    cursor: current_cursor_internal(),
                    text: None,
                    note: Some(format!("activated {app_name}")),
                })
            }
            "ax_press" | "ax_set_value" | "ax_expand" | "ax_collapse" | "ax_toggle"
            | "ax_select" => self.perform_ax_action(&params),
            "focus_pid" => {
                let pid = params.pid.ok_or_else(|| HelperError {
                    code: "INVALID_PARAMS".to_string(),
                    message: "pid is required for focus_pid".to_string(),
                })?;
                if !focus_application_pid(pid) {
                    return Err(HelperError {
                        code: "FOCUS_FAILED".to_string(),
                        message: format!(
                            "focus_pid({pid}) could not change the foreground application (frontmostPid={:?}).",
                            current_frontmost_pid()
                        ),
                    });
                }
                if let Some(wid) = params.window_id {
                    if let Ok(list) = self.list_windows() {
                        if let Some(win) = list.windows.iter().find(|w| w.window_id == wid).cloned() {
                            raise_application_window(win.pid, &win);
                            thread::sleep(Duration::from_millis(70));
                        }
                    }
                }
                Ok(ActionResult {
                    action: action.to_string(),
                    cursor: current_cursor_internal(),
                    text: None,
                    note: Some(format!(
                        "focused pid {pid} (frontmost verified; frontmostPid={:?})",
                        current_frontmost_pid()
                    )),
                })
            }
            "wait_for_settle" => {
                let max_wait_ms = params.duration_ms.unwrap_or(6000).clamp(500, 15_000);
                let poll_ms = 350u64;
                let started = std::time::Instant::now();
                // Brief initial delay so async UI transitions/requests start rendering
                thread::sleep(Duration::from_millis(450));
                let mut prev = capture_tiny_luma(params.window_id);
                let mut stable_count = 0u32;
                let mut saw_change = false;
                let mut frames = 1u32;
                while started.elapsed().as_millis() < max_wait_ms as u128 {
                    thread::sleep(Duration::from_millis(poll_ms));
                    let curr = capture_tiny_luma(params.window_id);
                    frames += 1;
                    if let (Some(ref p), Some(ref c)) = (&prev, &curr) {
                        let block_mad = frame_max_block_mad(p, c, 160, 90);
                        if block_mad > 2.2 {
                            saw_change = true;
                            stable_count = 0;
                        } else {
                            stable_count += 1;
                            if stable_count >= 2 {
                                break;
                            }
                        }
                    }
                    prev = curr;
                }
                let waited = started.elapsed().as_millis() as u64;
                Ok(ActionResult {
                    action: action.to_string(),
                    cursor: current_cursor_internal(),
                    text: None,
                    note: Some(format!(
                        "settled={} waitedMs={} frames={} sawChange={}",
                        stable_count >= 2,
                        waited,
                        frames,
                        saw_change
                    )),
                })
            }
            "wait" => {
                let ms = params.duration_ms.unwrap_or(500).clamp(50, 10_000);
                thread::sleep(Duration::from_millis(ms));
                Ok(ActionResult {
                    action: action.to_string(),
                    cursor: current_cursor_internal(),
                    text: None,
                    note: Some(format!("waited {ms}ms")),
                })
            }
            other => Err(HelperError {
                code: "UNKNOWN_ACTION".to_string(),
                message: format!("Unsupported action: {other}"),
            }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selects_a_single_missing_permission_and_its_settings_pane() {
        let mut health = HealthResult {
            platform: "darwin".to_string(),
            accessibility_trusted: false,
            screen_recording_granted: false,
            ready: false,
            hints: Vec::new(),
            capabilities: None,
        };
        assert_eq!(Permission::next_missing(&health), Some(Permission::Accessibility));
        health.screen_recording_granted = true;
        assert_eq!(Permission::next_missing(&health), Some(Permission::Accessibility));
        health.screen_recording_granted = false;
        health.accessibility_trusted = true;
        assert_eq!(Permission::next_missing(&health), Some(Permission::ScreenRecording));
        health.screen_recording_granted = true;
        assert_eq!(Permission::next_missing(&health), None);
        assert_eq!(Permission::Accessibility.settings().1, "Privacy_Accessibility");
        assert_eq!(Permission::ScreenRecording.settings().1, "Privacy_ScreenCapture");
    }

    #[test]
    fn matches_focused_window_without_guessing_from_full_screen_toolbar_order() {
        let main = Rect { x: 281.0, y: -992.0, width: 1920.0, height: 992.0 };
        let toolbar = Rect { y: -1080.0, height: 41.0, ..main };
        let other_profile = Rect { x: 833.0, y: 159.0, width: 1728.0, height: 958.0 };
        let candidates = [
            (1, toolbar, String::new()),
            (2, other_profile, "扩展程序".into()),
            (3, main, "扩展程序".into()),
        ];
        assert_eq!(unique_window_match(main, "扩展程序 - Google Chrome - 超 (纯净)", candidates.clone()), Some(3));
        assert_eq!(unique_window_match(main, "", [(1, toolbar, String::new())]), None);
        assert_eq!(unique_window_match(main, "", [(2, main, String::new()), (3, main, String::new())]), None);
        assert_eq!(unique_window_match(main, "扩展程序", [(3, main, "其他资料".into())]), None);
    }

    #[test]
    fn maps_common_keys_and_modifiers() {
        assert_eq!(macos_keycode("Enter"), Some(0x24));
        assert_eq!(macos_keycode("v"), Some(0x09));
        assert_eq!(macos_keycode("Escape"), Some(0x35));
        assert_eq!(macos_modifier_flag("cmd"), Some(K_CG_EVENT_FLAG_MASK_COMMAND));
        assert_eq!(macos_modifier_flag("Shift"), Some(K_CG_EVENT_FLAG_MASK_SHIFT));
        assert_eq!(macos_keycode("nonexistent_key"), None);
    }

    #[test]
    fn normalizes_coordinates_into_0_to_1000() {
        assert_eq!(normalize_coord(500.0, 0.0, 1000.0), 500);
        assert_eq!(normalize_coord(100.0, 100.0, 800.0), 0);
        assert_eq!(normalize_coord(900.0, 100.0, 800.0), 1000);
        assert_eq!(normalize_coord(-50.0, 0.0, 1000.0), 0);
        assert_eq!(normalize_coord(1500.0, 0.0, 1000.0), 1000);
    }

    #[test]
    fn flags_sensitive_windows() {
        assert!(is_sensitive_window("SecurityAgent", ""));
        assert!(is_sensitive_window("Safari", "Enter Password"));
        assert!(!is_sensitive_window("Calculator", "Calculator"));
    }

    #[test]
    fn normalizes_ax_roles_to_contract_names_with_deterministic_fallback() {
        assert_eq!(normalize_ax_role("AXTextField", None), "text_field");
        assert_eq!(normalize_ax_role("AXTextArea", None), "text_area");
        assert_eq!(normalize_ax_role("AXButton", None), "button");
        assert_eq!(normalize_ax_role("AXCheckBox", None), "check_box");
        assert_eq!(normalize_ax_role("AXRadioButton", None), "radio_button");
        assert_eq!(normalize_ax_role("AXPopUpButton", None), "pop_up_button");
        assert_eq!(normalize_ax_role("AXStaticText", None), "static_text");
        assert_eq!(normalize_ax_role("AXSlider", None), "slider");
        assert_eq!(normalize_ax_role("AXScrollBar", None), "scroll_bar");
        assert_eq!(normalize_ax_role("AXDisclosureTriangle", None), "disclosure_triangle");
        assert_eq!(normalize_ax_role("AXTabGroup", None), "tab_group");
        assert_eq!(normalize_ax_role("AXRow", Some("AXOutlineRow")), "tree_item");
        assert_eq!(normalize_ax_role("AXRow", Some("AXTableRow")), "list_item");
        assert_eq!(normalize_ax_role("AXRow", None), "list_item");
        // Unknown native roles use the deterministic snake_case fallback, never the raw AX name.
        assert_eq!(normalize_ax_role("AXFancyWidget", None), "fancy_widget");
        assert_eq!(normalize_ax_role("AXSome-New Role", None), "some_new_role");
        assert_eq!(normalize_ax_role("CustomThing", None), "custom_thing");
        assert_eq!(normalize_ax_role("", None), "unknown");
        for raw in ["AXTextField", "AXButton", "AXFancyWidget"] {
            let normalized = normalize_ax_role(raw, None);
            assert!(!normalized.starts_with("AX"), "{raw} must not leak raw AX role");
            assert_eq!(normalized, normalized.to_ascii_lowercase());
        }
    }

    #[test]
    fn maps_toggle_state_and_generation_error_codes() {
        assert_eq!(ax_toggle_state_from_value(0.0), "off");
        assert_eq!(ax_toggle_state_from_value(1.0), "on");
        assert_eq!(ax_toggle_state_from_value(2.0), "indeterminate");
        let err = stale_generation_error(Some(3), Some(7), "generation mismatch");
        assert_eq!(err.code, "A11Y_TARGET_STALE");
        assert!(err.message.contains("Some(3)") && err.message.contains("Some(7)"));
    }
}
