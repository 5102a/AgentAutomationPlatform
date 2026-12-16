use crate::backend::DesktopBackend;
use crate::protocol::{
    A11yParams, A11yResult, ActionParams, ActionResult, CaptureParams, CaptureResult, HealthResult,
    HelperError, ListWindowsResult, Point, RequestPermissionsParams,
};

pub struct LinuxBackend;

fn unsupported() -> HelperError {
    HelperError {
        code: "UNSUPPORTED_PLATFORM_BACKEND".to_string(),
        message: "Linux native backend is reserved for Phase 2 (X11/Wayland + AT-SPI / Xvfb).".to_string(),
    }
}

impl DesktopBackend for LinuxBackend {
    fn health(&self) -> Result<HealthResult, HelperError> {
        Ok(HealthResult {
            platform: "linux".to_string(),
            accessibility_trusted: false,
            screen_recording_granted: false,
            ready: false,
            hints: vec!["Linux backend is not yet implemented in this build.".to_string()],
            capabilities: None,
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
