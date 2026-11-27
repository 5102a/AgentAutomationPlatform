use crate::backend::DesktopBackend;
use crate::protocol::{
    A11yParams, A11yResult, ActionParams, ActionResult, CaptureParams, CaptureResult, HealthResult,
    HelperError, ListWindowsResult, Point, RequestPermissionsParams,
};

pub struct WindowsBackend;

fn unsupported() -> HelperError {
    HelperError {
        code: "UNSUPPORTED_PLATFORM_BACKEND".to_string(),
        message: "Windows native backend is reserved for Phase 2 (SendInput + DXGI/BitBlt + UIAutomationClient).".to_string(),
    }
}

impl DesktopBackend for WindowsBackend {
    fn health(&self) -> Result<HealthResult, HelperError> {
        Ok(HealthResult {
            platform: "win32".to_string(),
            accessibility_trusted: false,
            screen_recording_granted: false,
            ready: false,
            hints: vec!["Windows backend is not yet implemented in this build.".to_string()],
        })
    }

    fn request_permissions(
        &self,
        _params: RequestPermissionsParams,
    ) -> Result<HealthResult, HelperError> {
        self.health()
    }

    fn list_windows(&self) -> Result<ListWindowsResult, HelperError> {
        Err(unsupported())
    }

    fn cursor_position(&self) -> Result<Point, HelperError> {
        Err(unsupported())
    }

    fn capture(&self, _params: CaptureParams) -> Result<CaptureResult, HelperError> {
        Err(unsupported())
    }

    fn accessibility_tree(&self, _params: A11yParams) -> Result<A11yResult, HelperError> {
        Err(unsupported())
    }

    fn perform_action(&self, _params: ActionParams) -> Result<ActionResult, HelperError> {
        Err(unsupported())
    }
}
