use crate::protocol::{
    A11yParams, A11yResult, ActionParams, ActionResult, CaptureParams, CaptureResult, HealthResult,
    HelperError, ListWindowsResult, Point, RequestPermissionsParams,
};

pub trait DesktopBackend {
    fn health(&self) -> Result<HealthResult, HelperError>;
    fn request_permissions(
        &self,
        params: RequestPermissionsParams,
    ) -> Result<HealthResult, HelperError>;
    fn list_windows(&self) -> Result<ListWindowsResult, HelperError>;
    fn cursor_position(&self) -> Result<Point, HelperError>;
    fn capture(&self, params: CaptureParams) -> Result<CaptureResult, HelperError>;
    fn accessibility_tree(&self, params: A11yParams) -> Result<A11yResult, HelperError>;
    fn perform_action(&self, params: ActionParams) -> Result<ActionResult, HelperError>;
}

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "windows")]
mod windows;
#[cfg(target_os = "linux")]
mod linux;

pub fn create_backend() -> Box<dyn DesktopBackend> {
    #[cfg(target_os = "macos")]
    {
        Box::new(macos::MacosBackend)
    }
    #[cfg(target_os = "windows")]
    {
        Box::new(windows::WindowsBackend)
    }
    #[cfg(target_os = "linux")]
    {
        Box::new(linux::LinuxBackend)
    }
}
