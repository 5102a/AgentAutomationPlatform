using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;

namespace AapDesktopHelper
{
    internal static class Program
    {
        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer
        {
            MaxJsonLength = 64 * 1024 * 1024
        };

        private static readonly object StdoutLock = new object();
        private static readonly Dictionary<string, AutomationElement> A11yCache = new Dictionary<string, AutomationElement>();

        private static void WriteStdoutLine(object payload)
        {
            string serialized = Json.Serialize(payload);
            lock (StdoutLock)
            {
                Console.WriteLine(serialized);
                Console.Out.Flush();
            }
        }

        private static void EmitEvent(string eventName, Dictionary<string, object> data)
        {
            var payload = new Dictionary<string, object> { { "event", eventName } };
            if (data != null)
            {
                foreach (var kv in data) payload[kv.Key] = kv.Value;
            }
            WriteStdoutLine(payload);
        }

        private static readonly string[] SensitiveProcessNames = new[]
        {
            "consent", "credentialuibroker", "lockapp", "logonui", "secinit",
            "1password", "keepass", "keepassxc", "bitwarden", "lastpass", "dashlane", "enpass"
        };

        private static readonly string[] SensitiveTitleKeywords = new[]
        {
            "user account control", "用户帐户控制", "windows security", "windows 安全",
            "credential", "凭据", "enter password", "输入密码", "unlock vault", "解锁",
            "password manager", "1password", "bitwarden", "keepass", "master password"
        };

        [STAThread]
        private static int Main(string[] args)
        {
            EnableDpiAwareness();
            Console.InputEncoding = new UTF8Encoding(false);
            Console.OutputEncoding = new UTF8Encoding(false);

            string line;
            while ((line = Console.ReadLine()) != null)
            {
                string trimmed = line.Trim();
                if (trimmed.Length == 0) continue;

                Dictionary<string, object> response;
                try
                {
                    var req = Json.DeserializeObject(trimmed) as Dictionary<string, object>;
                    if (req == null)
                    {
                        response = ErrorResponse("", "PARSE_ERROR", "Request must be a JSON object.");
                    }
                    else
                    {
                        string id = GetString(req, "id") ?? "";
                        string method = GetString(req, "method") ?? "";
                        var paramMap = req.ContainsKey("params") ? req["params"] as Dictionary<string, object> : null;
                        if (paramMap == null) paramMap = new Dictionary<string, object>();
                        response = Dispatch(id, method, paramMap);
                    }
                }
                catch (Exception ex)
                {
                    response = ErrorResponse("", "PARSE_ERROR", "Failed to parse NDJSON request: " + ex.Message);
                }

                WriteStdoutLine(response);
            }
            GuideOverlayManager.Clear();
            StatusOverlayManager.Hide();
            return 0;
        }

        private static Dictionary<string, object> Dispatch(string id, string method, Dictionary<string, object> p)
        {
            try
            {
                object result;
                switch (method)
                {
                    case "ping":
                        result = new Dictionary<string, object> { { "pong", true } };
                        break;
                    case "health":
                    case "request_permissions":
                        result = HandleHealth();
                        break;
                    case "list_windows":
                        result = HandleListWindows();
                        break;
                    case "cursor_position":
                        result = HandleCursorPosition();
                        break;
                    case "capture":
                        result = HandleCapture(p);
                        break;
                    case "accessibility_tree":
                        result = HandleAccessibilityTree(p);
                        break;
                    case "perform_action":
                        result = HandlePerformAction(p);
                        break;
                    case "overlay_show":
                        result = StatusOverlayManager.Show(
                            GetString(p, "title") ?? "AAP Computer Use 运行中",
                            GetString(p, "detail") ?? "点击「停止退出」或按 Ctrl+Alt+F12 可随时中断"
                        );
                        break;
                    case "overlay_update":
                        result = StatusOverlayManager.Update(
                            GetString(p, "title"),
                            GetString(p, "detail")
                        );
                        break;
                    case "overlay_hide":
                        result = StatusOverlayManager.Hide();
                        break;
                    case "overlay_status":
                        result = StatusOverlayManager.Status();
                        break;
                    case "guide_show":
                        result = GuideOverlayManager.Show(p);
                        break;
                    case "guide_clear":
                        result = GuideOverlayManager.Clear();
                        break;
                    case "guide_status":
                        result = GuideOverlayManager.Status();
                        break;
                    default:
                        return ErrorResponse(id, "UNKNOWN_METHOD", "Unknown method: " + method);
                }
                return OkResponse(id, result);
            }
            catch (HelperException hex)
            {
                return ErrorResponse(id, hex.Code, hex.Message);
            }
            catch (Exception ex)
            {
                return ErrorResponse(id, "INTERNAL_ERROR", ex.Message);
            }
        }

        private static Dictionary<string, object> OkResponse(string id, object result)
        {
            return new Dictionary<string, object>
            {
                { "id", id },
                { "ok", true },
                { "result", result }
            };
        }

        private static Dictionary<string, object> ErrorResponse(string id, string code, string message)
        {
            return new Dictionary<string, object>
            {
                { "id", id },
                { "ok", false },
                { "error", new Dictionary<string, object> { { "code", code }, { "message", message } } }
            };
        }

        private sealed class HelperException : Exception
        {
            public string Code { get; private set; }
            public HelperException(string code, string message) : base(message) { Code = code; }
        }

        // =========================================================================
        // 1. Health & Permissions
        // =========================================================================

        private static Dictionary<string, object> HandleHealth()
        {
            bool desktopAvailable = IsInteractiveDesktopAccessible();
            var hints = new List<string>();
            if (!desktopAvailable)
            {
                hints.Add("Interactive Windows desktop is currently locked or disconnected; unlock the session before screen capture or input automation.");
            }
            else
            {
                hints.Add("Windows native backend active (UIAutomation + GDI BitBlt + SendInput). Elevated (UAC) windows require matching privilege level.");
            }
            return new Dictionary<string, object>
            {
                { "platform", "win32" },
                { "accessibilityTrusted", true },
                { "screenRecordingGranted", desktopAvailable },
                { "ready", desktopAvailable },
                { "hints", hints }
            };
        }

        private static bool IsInteractiveDesktopAccessible()
        {
            try
            {
                using (var bmp = new Bitmap(1, 1, PixelFormat.Format32bppArgb))
                using (var g = Graphics.FromImage(bmp))
                {
                    g.CopyFromScreen(0, 0, 0, 0, new Size(1, 1), CopyPixelOperation.SourceCopy);
                    return true;
                }
            }
            catch
            {
                return false;
            }
        }

        // =========================================================================
        // 2. Displays, Windows & Cursor
        // =========================================================================

        private static Dictionary<string, object> HandleCursorPosition()
        {
            POINT pt;
            GetCursorPos(out pt);
            return PointObj(pt.X, pt.Y);
        }

        private static List<Dictionary<string, object>> EnumerateDisplays()
        {
            var displays = new List<Dictionary<string, object>>();
            uint idx = 1;
            MonitorEnumProc callback = (IntPtr hMonitor, IntPtr hdcMonitor, ref RECT lprcMonitor, IntPtr dwData) =>
            {
                var mi = new MONITORINFO();
                mi.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
                if (GetMonitorInfo(hMonitor, ref mi))
                {
                    int w = mi.rcMonitor.Right - mi.rcMonitor.Left;
                    int h = mi.rcMonitor.Bottom - mi.rcMonitor.Top;
                    bool isMain = (mi.dwFlags & 1) != 0;
                    double scale = GetMonitorScale(hMonitor);
                    displays.Add(new Dictionary<string, object>
                    {
                        { "id", idx },
                        { "isMain", isMain },
                        { "bounds", RectObj(mi.rcMonitor.Left, mi.rcMonitor.Top, w, h) },
                        { "pixelWidth", Math.Max(1, w) },
                        { "pixelHeight", Math.Max(1, h) },
                        { "scaleFactor", Math.Round(scale, 2) }
                    });
                    idx++;
                }
                return true;
            };
            EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, callback, IntPtr.Zero);
            return displays;
        }

        private static double GetMonitorScale(IntPtr hMonitor)
        {
            try
            {
                uint dpiX, dpiY;
                if (GetDpiForMonitor(hMonitor, 0, out dpiX, out dpiY) == 0 && dpiX > 0)
                {
                    return dpiX / 96.0;
                }
            }
            catch { }
            return 1.0;
        }

        private static Dictionary<string, object> HandleListWindows()
        {
            var displays = EnumerateDisplays();
            IntPtr foreground = GetForegroundWindow();
            var windows = new List<Dictionary<string, object>>();
            string focusedApp = null;
            object focusedPid = null;
            object focusedWindowId = null;

            EnumWindows((IntPtr hwnd, IntPtr lParam) =>
            {
                if (!IsWindowVisible(hwnd)) return true;
                if (IsWindowCloaked(hwnd)) return true;

                int style = GetWindowLong(hwnd, GWL_EXSTYLE);
                if ((style & WS_EX_TOOLWINDOW) != 0) return true;

                RECT rect;
                if (!TryGetWindowBounds(hwnd, out rect)) return true;
                int w = rect.Right - rect.Left;
                int h = rect.Bottom - rect.Top;
                if (w < 20 || h < 20) return true;

                string title = GetWindowTitle(hwnd);
                uint pidVal;
                GetWindowThreadProcessId(hwnd, out pidVal);
                int pid = (int)pidVal;
                string appName = GetProcessNameSafe(pid);
                if (string.IsNullOrEmpty(title) && string.IsNullOrEmpty(appName)) return true;

                ulong winId = (ulong)hwnd.ToInt64();
                bool focused = (hwnd == foreground);
                bool sensitive = IsSensitiveWindow(appName, title);
                object displayId = FindDisplayId(displays, rect.Left + w / 2.0, rect.Top + h / 2.0);

                var entry = new Dictionary<string, object>
                {
                    { "windowId", winId },
                    { "pid", pid },
                    { "appName", appName },
                    { "title", title },
                    { "bounds", RectObj(rect.Left, rect.Top, w, h) },
                    { "focused", focused },
                    { "sensitive", sensitive }
                };
                if (displayId != null) entry["displayId"] = displayId;
                windows.Add(entry);

                if (focused)
                {
                    focusedApp = appName;
                    focusedPid = pid;
                    focusedWindowId = winId;
                }
                return true;
            }, IntPtr.Zero);

            return new Dictionary<string, object>
            {
                { "platform", "win32" },
                { "displays", displays },
                { "windows", windows },
                { "focusedApp", focusedApp },
                { "focusedPid", focusedPid },
                { "focusedWindowId", focusedWindowId },
                { "cursor", HandleCursorPosition() }
            };
        }

        private static object FindDisplayId(List<Dictionary<string, object>> displays, double cx, double cy)
        {
            foreach (var d in displays)
            {
                var b = d["bounds"] as Dictionary<string, object>;
                double x = Convert.ToDouble(b["x"]);
                double y = Convert.ToDouble(b["y"]);
                double w = Convert.ToDouble(b["width"]);
                double h = Convert.ToDouble(b["height"]);
                if (cx >= x && cx < x + w && cy >= y && cy < y + h)
                {
                    return d["id"];
                }
            }
            return displays.Count > 0 ? displays[0]["id"] : null;
        }

        private static bool IsSensitiveWindow(string appName, string title)
        {
            string lowerApp = (appName ?? "").ToLowerInvariant();
            string lowerTitle = (title ?? "").ToLowerInvariant();
            foreach (var s in SensitiveProcessNames)
            {
                if (lowerApp == s || lowerApp.Contains(s)) return true;
            }
            foreach (var k in SensitiveTitleKeywords)
            {
                if (lowerTitle.Contains(k)) return true;
            }
            return false;
        }

        // =========================================================================
        // 3. Screen & Window Capture (BitBlt / PrintWindow + Resize + Grid + ROI)
        // =========================================================================

        private static Dictionary<string, object> HandleCapture(Dictionary<string, object> p)
        {
            string mode = GetString(p, "mode") ?? "full";
            int maxDimension = Math.Max(320, Math.Min(3840, GetInt(p, "maxDimension", 1280)));
            string format = (GetString(p, "format") ?? "png").ToLowerInvariant();
            if (format != "png" && format != "jpeg") format = "png";
            string outputPath = GetString(p, "outputPath");
            bool includeBase64 = GetBool(p, "includeBase64", true);
            bool drawGrid = GetBool(p, "drawGrid", false);
            int gridDivisions = GetInt(p, "gridDivisions", 0);
            bool compositeWindow = GetBool(p, "compositeWindow", true);
            bool forceScreen = GetBool(p, "forceScreen", false);

            int capX, capY, capW, capH;
            IntPtr targetHwnd = IntPtr.Zero;

            if (mode == "window")
            {
                long? winId = GetNullableLong(p, "windowId");
                targetHwnd = winId.HasValue ? new IntPtr(winId.Value) : GetForegroundWindow();
                if (targetHwnd == IntPtr.Zero || !IsWindow(targetHwnd))
                {
                    throw new HelperException("WINDOW_NOT_FOUND", "Target window does not exist.");
                }
                RECT r;
                if (!TryGetWindowBounds(targetHwnd, out r))
                {
                    throw new HelperException("CAPTURE_FAILED", "Failed to read target window bounds.");
                }
                capX = r.Left;
                capY = r.Top;
                capW = Math.Max(1, r.Right - r.Left);
                capH = Math.Max(1, r.Bottom - r.Top);
            }
            else
            {
                var displays = EnumerateDisplays();
                if (displays.Count == 0) throw new HelperException("CAPTURE_FAILED", "No displays found.");
                long? displayId = GetNullableLong(p, "displayId");
                Dictionary<string, object> chosen = null;
                if (displayId.HasValue)
                {
                    chosen = displays.FirstOrDefault(d => Convert.ToInt64(d["id"]) == displayId.Value);
                }
                if (chosen == null)
                {
                    chosen = displays.FirstOrDefault(d => Convert.ToBoolean(d["isMain"])) ?? displays[0];
                }
                var b = chosen["bounds"] as Dictionary<string, object>;
                capX = (int)Math.Round(Convert.ToDouble(b["x"]));
                capY = (int)Math.Round(Convert.ToDouble(b["y"]));
                capW = Math.Max(1, (int)Math.Round(Convert.ToDouble(b["width"])));
                capH = Math.Max(1, (int)Math.Round(Convert.ToDouble(b["height"])));
            }

            // Optional 0..1000 normalized ROI sub-region crop
            var region = p.ContainsKey("region") ? p["region"] as Dictionary<string, object> : null;
            if (region != null)
            {
                double rx = Math.Max(0, Math.Min(1000, GetDouble(region, "x", 0)));
                double ry = Math.Max(0, Math.Min(1000, GetDouble(region, "y", 0)));
                double rw = Math.Max(1, Math.Min(1000 - rx, GetDouble(region, "width", 1000)));
                double rh = Math.Max(1, Math.Min(1000 - ry, GetDouble(region, "height", 1000)));
                int subX = capX + (int)Math.Round((rx / 1000.0) * capW);
                int subY = capY + (int)Math.Round((ry / 1000.0) * capH);
                int subW = Math.Max(1, (int)Math.Round((rw / 1000.0) * capW));
                int subH = Math.Max(1, (int)Math.Round((rh / 1000.0) * capH));
                capX = subX;
                capY = subY;
                capW = subW;
                capH = subH;
            }

            Bitmap rawBmp = null;
            try
            {
                bool isForeground = targetHwnd != IntPtr.Zero && targetHwnd == GetForegroundWindow();
                if (mode == "window" && targetHwnd != IntPtr.Zero && region == null && !forceScreen && (!compositeWindow || !isForeground))
                {
                    rawBmp = CaptureWindowDirect(targetHwnd, capW, capH);
                }
                if (rawBmp == null)
                {
                    rawBmp = CaptureScreenRegion(capX, capY, capW, capH);
                }

                // Scale down to maxDimension preserving aspect ratio
                int outW = rawBmp.Width;
                int outH = rawBmp.Height;
                int longest = Math.Max(outW, outH);
                if (longest > maxDimension)
                {
                    double ratio = (double)maxDimension / longest;
                    outW = Math.Max(1, (int)Math.Round(outW * ratio));
                    outH = Math.Max(1, (int)Math.Round(outH * ratio));
                }

                using (var finalBmp = new Bitmap(outW, outH, PixelFormat.Format24bppRgb))
                {
                    using (var g = Graphics.FromImage(finalBmp))
                    {
                        g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                        g.CompositingQuality = CompositingQuality.HighQuality;
                        g.SmoothingMode = SmoothingMode.AntiAlias;
                        g.DrawImage(rawBmp, 0, 0, outW, outH);

                        int effectiveDivisions = gridDivisions > 0 ? gridDivisions : (drawGrid ? 10 : 0);
                        if (effectiveDivisions > 0)
                        {
                            DrawCoordinateGrid(g, outW, outH, effectiveDivisions);
                        }

                        object rawAnnotations;
                        if (p.TryGetValue("annotations", out rawAnnotations) && rawAnnotations != null)
                        {
                            DrawAnnotations(g, outW, outH, rawAnnotations);
                        }

                        object rawOverlay;
                        if (p.TryGetValue("cursorOverlay", out rawOverlay) && rawOverlay is Dictionary<string, object>)
                        {
                            DrawCursorOverlay(g, outW, outH, (Dictionary<string, object>)rawOverlay);
                        }
                    }

                    byte[] bytes = EncodeImage(finalBmp, format);
                    string savedPath = null;
                    if (!string.IsNullOrEmpty(outputPath))
                    {
                        string dir = Path.GetDirectoryName(outputPath);
                        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                        File.WriteAllBytes(outputPath, bytes);
                        savedPath = outputPath;
                    }

                    var res = new Dictionary<string, object>
                    {
                        { "mode", mode },
                        { "mimeType", format == "jpeg" ? "image/jpeg" : "image/png" },
                        { "imageWidth", outW },
                        { "imageHeight", outH },
                        { "logicalBounds", RectObj(capX, capY, capW, capH) },
                        { "scaleX", Math.Round((double)outW / capW, 4) },
                        { "scaleY", Math.Round((double)outH / capH, 4) }
                    };
                    if (savedPath != null) res["path"] = savedPath;
                    if (includeBase64) res["base64"] = Convert.ToBase64String(bytes);
                    bool includeOcr = GetBool(p, "includeOcr", false);
                    if (includeOcr)
                    {
                        res["ocrElements"] = RunNativeOcr(rawBmp, capX, capY, capW, capH);
                    }
                    return res;
                }
            }
            finally
            {
                if (rawBmp != null) rawBmp.Dispose();
            }
        }

        private static Bitmap CaptureScreenRegion(int x, int y, int width, int height)
        {
            var bmp = new Bitmap(width, height, PixelFormat.Format32bppArgb);
            try
            {
                using (var g = Graphics.FromImage(bmp))
                {
                    g.CopyFromScreen(x, y, 0, 0, new Size(width, height), CopyPixelOperation.SourceCopy);
                }
                return bmp;
            }
            catch (System.ComponentModel.Win32Exception ex)
            {
                bmp.Dispose();
                throw new HelperException(
                    "DESKTOP_UNAVAILABLE",
                    "Windows interactive desktop is locked or unavailable for screen capture: " + ex.Message
                );
            }
        }

        private static Bitmap CaptureWindowDirect(IntPtr hwnd, int width, int height)
        {
            try
            {
                var bmp = new Bitmap(width, height, PixelFormat.Format32bppArgb);
                using (var g = Graphics.FromImage(bmp))
                {
                    IntPtr hdc = g.GetHdc();
                    try
                    {
                        bool ok = PrintWindow(hwnd, hdc, PW_RENDERFULLCONTENT);
                        if (!ok) ok = PrintWindow(hwnd, hdc, 0);
                        if (!ok)
                        {
                            g.ReleaseHdc(hdc);
                            bmp.Dispose();
                            return null;
                        }
                    }
                    finally
                    {
                        try { g.ReleaseHdc(hdc); } catch { }
                    }
                }
                return bmp;
            }
            catch
            {
                return null;
            }
        }

        private static void DrawCoordinateGrid(Graphics g, int width, int height, int divisions)
        {
            int divs = Math.Max(4, Math.Min(25, divisions));
            using (var pen = new Pen(Color.FromArgb(95, 255, 60, 60), 1f))
            using (var font = new Font("Consolas", 9f, FontStyle.Bold))
            using (var bgBrush = new SolidBrush(Color.FromArgb(160, 0, 0, 0)))
            using (var fgBrush = new SolidBrush(Color.FromArgb(235, 255, 220, 60)))
            {
                for (int i = 1; i < divs; i++)
                {
                    int norm = (int)Math.Round((i * 1000.0) / divs);
                    float x = (float)(width * i) / divs;
                    float y = (float)(height * i) / divs;
                    g.DrawLine(pen, x, 0, x, height);
                    g.DrawLine(pen, 0, y, width, y);

                    string label = norm.ToString();
                    g.FillRectangle(bgBrush, x + 2, 2, 28, 14);
                    g.DrawString(label, font, fgBrush, x + 3, 2);

                    g.FillRectangle(bgBrush, 2, y + 2, 28, 14);
                    g.DrawString(label, font, fgBrush, 3, y + 2);
                }
            }
        }

        private static Color ResolveSeverityColor(string severity)
        {
            switch ((severity ?? "bug").ToLowerInvariant())
            {
                case "warning": return Color.FromArgb(245, 158, 11);
                case "ok": return Color.FromArgb(16, 185, 129);
                case "info": return Color.FromArgb(59, 130, 246);
                default: return Color.FromArgb(239, 68, 68);
            }
        }

        private static void DrawAnnotations(Graphics g, int width, int height, object rawAnnotations)
        {
            var items = rawAnnotations as System.Collections.IEnumerable;
            if (items == null || rawAnnotations is string) return;

            int index = 0;
            using (var badgeFont = new Font("Segoe UI", 9.5f, FontStyle.Bold))
            using (var labelFont = new Font("Segoe UI", 9f, FontStyle.Bold))
            using (var whiteBrush = new SolidBrush(Color.White))
            {
                foreach (var obj in items)
                {
                    var item = obj as Dictionary<string, object>;
                    if (item == null) continue;
                    var box = item.ContainsKey("box") ? item["box"] as Dictionary<string, object> : null;
                    if (box == null) continue;

                    index++;
                    double nx = Math.Max(0, Math.Min(1000, GetDouble(box, "x", 0)));
                    double ny = Math.Max(0, Math.Min(1000, GetDouble(box, "y", 0)));
                    double nw = Math.Max(4, Math.Min(1000 - nx, GetDouble(box, "width", 40)));
                    double nh = Math.Max(4, Math.Min(1000 - ny, GetDouble(box, "height", 24)));

                    float bx = (float)(nx / 1000.0 * width);
                    float by = (float)(ny / 1000.0 * height);
                    float bw = Math.Max(6f, (float)(nw / 1000.0 * width));
                    float bh = Math.Max(6f, (float)(nh / 1000.0 * height));

                    Color baseColor = ResolveSeverityColor(GetString(item, "severity"));
                    string label = SafeTrim(GetString(item, "label")) ?? ("#" + index);
                    string badgeText = index.ToString();

                    using (var fillBrush = new SolidBrush(Color.FromArgb(36, baseColor)))
                    using (var pen = new Pen(baseColor, 2.5f))
                    using (var solidBrush = new SolidBrush(baseColor))
                    using (var labelBg = new SolidBrush(Color.FromArgb(228, 15, 23, 42)))
                    {
                        g.FillRectangle(fillBrush, bx, by, bw, bh);
                        g.DrawRectangle(pen, bx, by, bw, bh);

                        SizeF badgeSize = g.MeasureString(badgeText, badgeFont);
                        float badgeW = Math.Max(20f, badgeSize.Width + 6f);
                        float badgeH = Math.Max(18f, badgeSize.Height + 2f);
                        float tagY = by - badgeH - 3f;
                        if (tagY < 2f) tagY = Math.Min(height - badgeH - 2f, by + 2f);
                        float tagX = Math.Max(2f, Math.Min(width - badgeW - 2f, bx));

                        g.FillRectangle(solidBrush, tagX, tagY, badgeW, badgeH);
                        g.DrawString(badgeText, badgeFont, whiteBrush, tagX + (badgeW - badgeSize.Width) / 2f, tagY + 1f);

                        SizeF textSize = g.MeasureString(label, labelFont);
                        float lblW = Math.Min(width - 8f, textSize.Width + 10f);
                        float lblH = Math.Max(badgeH, textSize.Height + 2f);
                        float lblX = tagX + badgeW + 2f;
                        if (lblX + lblW > width - 2f) lblX = Math.Max(2f, width - lblW - 2f);
                        g.FillRectangle(labelBg, lblX, tagY, lblW, lblH);
                        g.DrawRectangle(new Pen(baseColor, 1f), lblX, tagY, lblW, lblH);
                        g.DrawString(label, labelFont, whiteBrush, new RectangleF(lblX + 4f, tagY + 1f, lblW - 6f, lblH));
                    }
                }
            }
        }

        private static void DrawCursorOverlay(Graphics g, int width, int height, Dictionary<string, object> ov)
        {
            bool showCursor = GetBool(ov, "showCursor", true);
            bool showActionHud = GetBool(ov, "showActionHud", true);
            bool hasPoint = ov.ContainsKey("x") && ov.ContainsKey("y") && ov["x"] != null && ov["y"] != null;
            bool ring = GetBool(ov, "ring", false);
            string button = (GetString(ov, "button") ?? "left").ToLowerInvariant();
            string hudText = SafeTrim(GetString(ov, "hudText"));
            string hudPosition = (SafeTrim(GetString(ov, "hudPosition")) ?? "bottom").ToLowerInvariant();

            if (showCursor && hasPoint)
            {
                double nx = Math.Max(0, Math.Min(1000, GetDouble(ov, "x", 500)));
                double ny = Math.Max(0, Math.Min(1000, GetDouble(ov, "y", 500)));
                float cx = (float)(nx / 1000.0 * width);
                float cy = (float)(ny / 1000.0 * height);

                if (ring)
                {
                    Color ringColor = button == "right"
                        ? Color.FromArgb(220, 168, 85, 247)
                        : (button == "double" || button == "drag"
                            ? Color.FromArgb(225, 245, 158, 11)
                            : Color.FromArgb(225, 56, 189, 248));
                    using (var outerPen = new Pen(ringColor, 3f))
                    using (var innerBrush = new SolidBrush(Color.FromArgb(60, ringColor)))
                    {
                        g.FillEllipse(innerBrush, cx - 18f, cy - 18f, 36f, 36f);
                        g.DrawEllipse(outerPen, cx - 18f, cy - 18f, 36f, 36f);
                        g.DrawEllipse(outerPen, cx - 10f, cy - 10f, 20f, 20f);
                    }
                }

                // Crisp virtual arrow pointer synchronized at (cx, cy)
                PointF[] arrow = new[]
                {
                    new PointF(cx, cy),
                    new PointF(cx, cy + 20f),
                    new PointF(cx + 5.5f, cy + 15.5f),
                    new PointF(cx + 9.5f, cy + 23f),
                    new PointF(cx + 12.5f, cy + 21.5f),
                    new PointF(cx + 8.5f, cy + 14f),
                    new PointF(cx + 15f, cy + 14f)
                };
                using (var shadowBrush = new SolidBrush(Color.FromArgb(110, 0, 0, 0)))
                using (var fillBrush = new SolidBrush(Color.FromArgb(245, 15, 23, 42)))
                using (var borderPen = new Pen(Color.White, 1.8f))
                {
                    var shadow = arrow.Select(pt => new PointF(pt.X + 1.5f, pt.Y + 1.5f)).ToArray();
                    g.FillPolygon(shadowBrush, shadow);
                    g.FillPolygon(fillBrush, arrow);
                    g.DrawPolygon(borderPen, arrow);
                }
            }

            if (showActionHud && !string.IsNullOrEmpty(hudText))
            {
                using (var hudFont = new Font("Segoe UI", 10.5f, FontStyle.Bold))
                using (var hudBg = new SolidBrush(Color.FromArgb(212, 15, 23, 42)))
                using (var hudBorder = new Pen(Color.FromArgb(180, 56, 189, 248), 1.5f))
                using (var hudTextBrush = new SolidBrush(Color.FromArgb(248, 250, 252)))
                {
                    SizeF sz = g.MeasureString(hudText, hudFont);
                    float padX = 14f;
                    float padY = 6f;
                    float boxW = Math.Min(width - 24f, sz.Width + padX * 2f);
                    float boxH = sz.Height + padY * 2f;
                    float boxX = (width - boxW) / 2f;
                    float boxY = hudPosition == "top" ? 14f
                        : hudPosition == "guide" ? Math.Max(8f, height - boxH - 96f)
                        : Math.Max(8f, height - boxH - 14f);
                    g.FillRectangle(hudBg, boxX, boxY, boxW, boxH);
                    g.DrawRectangle(hudBorder, boxX, boxY, boxW, boxH);
                    g.DrawString(hudText, hudFont, hudTextBrush, new RectangleF(boxX + padX, boxY + padY, boxW - padX * 2f, boxH - padY));
                }
            }
        }

        private static byte[] EncodeImage(Bitmap bmp, string format)
        {
            using (var ms = new MemoryStream())
            {
                if (format == "jpeg")
                {
                    var codec = ImageCodecInfo.GetImageEncoders().FirstOrDefault(c => c.MimeType == "image/jpeg");
                    if (codec != null)
                    {
                        using (var ep = new EncoderParameters(1))
                        {
                            ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 82L);
                            bmp.Save(ms, codec, ep);
                        }
                    }
                    else
                    {
                        bmp.Save(ms, ImageFormat.Jpeg);
                    }
                }
                else
                {
                    bmp.Save(ms, ImageFormat.Png);
                }
                return ms.ToArray();
            }
        }

        // =========================================================================
        // 4. Windows UI Automation Accessibility Tree
        // =========================================================================

        private static Dictionary<string, object> HandleAccessibilityTree(Dictionary<string, object> p)
        {
            long? windowId = GetNullableLong(p, "windowId");
            int? pidParam = GetNullableInt(p, "pid");
            int maxDepth = Math.Max(1, Math.Min(12, GetInt(p, "maxDepth", 6)));
            int maxNodes = Math.Max(1, Math.Min(500, GetInt(p, "maxNodes", 120)));

            IntPtr hwnd = IntPtr.Zero;
            if (windowId.HasValue)
            {
                hwnd = new IntPtr(windowId.Value);
            }
            else if (pidParam.HasValue)
            {
                hwnd = FindMainWindowByPid(pidParam.Value);
            }
            if (hwnd == IntPtr.Zero)
            {
                hwnd = GetForegroundWindow();
            }
            if (hwnd == IntPtr.Zero || !IsWindow(hwnd))
            {
                throw new HelperException("WINDOW_NOT_FOUND", "No valid window found for accessibility tree.");
            }

            uint pidVal;
            GetWindowThreadProcessId(hwnd, out pidVal);
            int pid = (int)pidVal;
            string appName = GetProcessNameSafe(pid);
            string windowTitle = GetWindowTitle(hwnd);
            RECT winRect;
            TryGetWindowBounds(hwnd, out winRect);
            double winX = winRect.Left;
            double winY = winRect.Top;
            double winW = Math.Max(1, winRect.Right - winRect.Left);
            double winH = Math.Max(1, winRect.Bottom - winRect.Top);

            A11yCache.Clear();
            var elements = new List<Dictionary<string, object>>();
            bool truncated = false;

            AutomationElement root;
            try
            {
                root = AutomationElement.FromHandle(hwnd);
            }
            catch (Exception ex)
            {
                throw new HelperException("A11Y_ERROR", "UIAutomation FromHandle failed: " + ex.Message);
            }

            if (root != null)
            {
                var walker = TreeWalker.ControlViewWalker;
                var queue = new Queue<Tuple<AutomationElement, int>>();
                queue.Enqueue(Tuple.Create(root, 0));

                while (queue.Count > 0)
                {
                    if (elements.Count >= maxNodes)
                    {
                        truncated = true;
                        break;
                    }
                    var item = queue.Dequeue();
                    var el = item.Item1;
                    int depth = item.Item2;

                    try
                    {
                        var cur = el.Current;
                        if (cur.IsOffscreen) continue;
                        var br = cur.BoundingRectangle;
                        bool hasBounds = !br.IsEmpty && !double.IsInfinity(br.Width) && !double.IsInfinity(br.Height)
                                         && br.Width >= 2 && br.Height >= 2;

                        if (depth > 0 && hasBounds)
                        {
                            string role = MapControlType(cur.ControlType);
                            string name = SafeTrim(cur.Name);
                            string help = SafeTrim(cur.HelpText);
                            string autoId = SafeTrim(cur.AutomationId);
                            string desc = !string.IsNullOrEmpty(help) ? help : autoId;
                            bool isPassword = cur.IsPassword;
                            string val = isPassword ? null : ReadElementValue(el);

                            bool interesting = IsInteractiveRole(role)
                                || !string.IsNullOrEmpty(name)
                                || !string.IsNullOrEmpty(val);

                            if (interesting)
                            {
                                string eid = "e" + (elements.Count + 1);
                                A11yCache[eid] = el;

                                double cx = br.X + br.Width / 2.0;
                                double cy = br.Y + br.Height / 2.0;
                                int nx = Math.Max(0, Math.Min(1000, (int)Math.Round(((cx - winX) / winW) * 1000.0)));
                                int ny = Math.Max(0, Math.Min(1000, (int)Math.Round(((cy - winY) / winH) * 1000.0)));

                                var node = new Dictionary<string, object>
                                {
                                    { "id", eid },
                                    { "role", role },
                                    { "bounds", RectObj(br.X, br.Y, br.Width, br.Height) },
                                    { "center", PointObj(cx, cy) },
                                    { "normX", nx },
                                    { "normY", ny },
                                    { "enabled", cur.IsEnabled },
                                    { "focused", cur.HasKeyboardFocus },
                                    { "sensitive", isPassword }
                                };
                                if (!string.IsNullOrEmpty(name)) node["title"] = Truncate(name, 120);
                                if (!string.IsNullOrEmpty(desc)) node["description"] = Truncate(desc, 120);
                                if (!string.IsNullOrEmpty(autoId)) node["automationId"] = Truncate(autoId, 80);
                                if (!string.IsNullOrEmpty(val)) node["value"] = Truncate(val, 120);
                                AttachSemanticPatterns(el, node);
                                elements.Add(node);
                            }
                        }

                        if (depth < maxDepth)
                        {
                            AutomationElement child = walker.GetFirstChild(el);
                            int siblingGuard = 0;
                            while (child != null && siblingGuard < 200)
                            {
                                queue.Enqueue(Tuple.Create(child, depth + 1));
                                child = walker.GetNextSibling(child);
                                siblingGuard++;
                            }
                        }
                    }
                    catch
                    {
                        // Element may have disappeared mid-walk; skip cleanly.
                    }
                }
            }

            return new Dictionary<string, object>
            {
                { "pid", pid },
                { "appName", appName },
                { "windowTitle", windowTitle },
                { "windowBounds", RectObj(winX, winY, winW, winH) },
                { "truncated", truncated },
                { "elements", elements }
            };
        }

        private static string MapControlType(ControlType ct)
        {
            if (ct == null) return "unknown";
            string prog = ct.ProgrammaticName ?? "";
            int dot = prog.LastIndexOf('.');
            if (dot >= 0) prog = prog.Substring(dot + 1);
            switch (prog)
            {
                case "Button": return "button";
                case "Edit": return "text_field";
                case "Document": return "text_area";
                case "CheckBox": return "check_box";
                case "RadioButton": return "radio_button";
                case "ComboBox": return "combo_box";
                case "MenuItem": return "menu_item";
                case "TabItem": return "tab";
                case "ListItem": return "list_item";
                case "TreeItem": return "tree_item";
                case "Hyperlink": return "link";
                case "Text": return "static_text";
                case "Slider": return "slider";
                case "ScrollBar": return "scroll_bar";
                case "Window": return "window";
                default: return prog.ToLowerInvariant();
            }
        }

        private static bool IsInteractiveRole(string role)
        {
            switch (role)
            {
                case "button":
                case "text_field":
                case "text_area":
                case "check_box":
                case "radio_button":
                case "combo_box":
                case "menu_item":
                case "tab":
                case "list_item":
                case "tree_item":
                case "link":
                case "slider":
                    return true;
                default:
                    return false;
            }
        }

        private static string ReadElementValue(AutomationElement el)
        {
            try
            {
                object pat;
                if (el.TryGetCurrentPattern(ValuePattern.Pattern, out pat))
                {
                    return SafeTrim(((ValuePattern)pat).Current.Value);
                }
            }
            catch { }
            return null;
        }

        private static void AttachSemanticPatterns(AutomationElement el, Dictionary<string, object> node)
        {
            try
            {
                object pat;
                if (el.TryGetCurrentPattern(TogglePattern.Pattern, out pat))
                {
                    var st = ((TogglePattern)pat).Current.ToggleState;
                    node["toggleState"] = st == ToggleState.On ? "on" : (st == ToggleState.Off ? "off" : "indeterminate");
                }
            }
            catch { }

            try
            {
                object pat;
                if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pat))
                {
                    node["isSelected"] = ((SelectionItemPattern)pat).Current.IsSelected;
                }
            }
            catch { }

            try
            {
                object pat;
                if (el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pat))
                {
                    var ec = ((ExpandCollapsePattern)pat).Current.ExpandCollapseState;
                    node["expandCollapseState"] = ec == ExpandCollapseState.Expanded
                        ? "expanded"
                        : (ec == ExpandCollapseState.Collapsed
                            ? "collapsed"
                            : (ec == ExpandCollapseState.PartiallyExpanded ? "partially_expanded" : "leaf"));
                }
            }
            catch { }

            try
            {
                object pat;
                if (el.TryGetCurrentPattern(RangeValuePattern.Pattern, out pat))
                {
                    var rv = ((RangeValuePattern)pat).Current;
                    node["rangeValue"] = new Dictionary<string, object>
                    {
                        { "value", Math.Round(rv.Value, 3) },
                        { "min", Math.Round(rv.Minimum, 3) },
                        { "max", Math.Round(rv.Maximum, 3) }
                    };
                }
            }
            catch { }
        }

        // =========================================================================
        // 5. Actions (SendInput + UIAutomation Background Patterns)
        // =========================================================================

        private static Dictionary<string, object> HandlePerformAction(Dictionary<string, object> p)
        {
            string action = GetString(p, "action") ?? "";
            bool restoreCursor = GetBool(p, "restoreCursor", false);
            POINT prevCursor;
            GetCursorPos(out prevCursor);
            string note = null;

            switch (action)
            {
                case "wait":
                    {
                        int ms = Math.Max(0, Math.Min(30000, GetInt(p, "durationMs", 500)));
                        Thread.Sleep(ms);
                        break;
                    }
                case "move":
                    {
                        double x = RequireDouble(p, "x");
                        double y = RequireDouble(p, "y");
                        MoveMouseAbsolute(x, y);
                        break;
                    }
                case "click":
                case "double_click":
                case "right_click":
                    {
                        double x = RequireDouble(p, "x");
                        double y = RequireDouble(p, "y");
                        string button = action == "right_click" ? "right" : (GetString(p, "button") ?? "left");
                        MoveMouseAbsolute(x, y);
                        SendMouseClick(button, action == "double_click" ? 2 : 1);
                        if (restoreCursor) MoveMouseAbsolute(prevCursor.X, prevCursor.Y);
                        break;
                    }
                case "drag":
                    {
                        double x = RequireDouble(p, "x");
                        double y = RequireDouble(p, "y");
                        double ex = RequireDouble(p, "endX");
                        double ey = RequireDouble(p, "endY");
                        int duration = Math.Max(80, Math.Min(5000, GetInt(p, "durationMs", 250)));
                        MoveMouseAbsolute(x, y);
                        SendMouseButton(MOUSEEVENTF_LEFTDOWN);
                        int steps = Math.Max(8, duration / 16);
                        for (int i = 1; i <= steps; i++)
                        {
                            double t = (double)i / steps;
                            MoveMouseAbsolute(x + (ex - x) * t, y + (ey - y) * t);
                            Thread.Sleep(Math.Max(5, duration / steps));
                        }
                        SendMouseButton(MOUSEEVENTF_LEFTUP);
                        if (restoreCursor) MoveMouseAbsolute(prevCursor.X, prevCursor.Y);
                        break;
                    }
                case "scroll":
                    {
                        if (p.ContainsKey("x") && p.ContainsKey("y") && p["x"] != null && p["y"] != null)
                        {
                            MoveMouseAbsolute(GetDouble(p, "x", prevCursor.X), GetDouble(p, "y", prevCursor.Y));
                        }
                        int dy = GetInt(p, "deltaY", 0);
                        int dx = GetInt(p, "deltaX", 0);
                        if (dy != 0) SendMouseWheel(MOUSEEVENTF_WHEEL, dy * 120);
                        if (dx != 0) SendMouseWheel(MOUSEEVENTF_HWHEEL, dx * 120);
                        if (restoreCursor) MoveMouseAbsolute(prevCursor.X, prevCursor.Y);
                        break;
                    }
                case "type_text":
                    {
                        string text = GetString(p, "text") ?? "";
                        SendUnicodeText(text);
                        // SendInput only queues WM_CHAR, and a later UIA pattern call (ax_press/ax_set_value)
                        // is marshalled across threads without draining that queue, so it can read a
                        // half-typed field. Wait until the focused control actually holds the text.
                        WaitForTypedTextApplied(text, 600);
                        break;
                    }
                case "key_press":
                    {
                        string key = GetString(p, "key");
                        if (string.IsNullOrEmpty(key)) throw new HelperException("INVALID_PARAMS", "key_press requires key.");
                        ushort vk = MapVirtualKey(key);
                        SendKeyTap(vk);
                        break;
                    }
                case "hotkey":
                    {
                        var keys = GetStringList(p, "keys");
                        if (keys.Count == 0) throw new HelperException("INVALID_PARAMS", "hotkey requires non-empty keys array.");
                        var vks = keys.Select(MapVirtualKey).ToList();
                        foreach (ushort vk in vks) SendKeyEvent(vk, false);
                        for (int i = vks.Count - 1; i >= 0; i--) SendKeyEvent(vks[i], true);
                        break;
                    }
                case "focus_app":
                    {
                        string appName = GetString(p, "appName");
                        long? winId = GetNullableLong(p, "windowId");
                        int? pid = GetNullableInt(p, "pid");
                        IntPtr hwnd = ResolveFocusTarget(winId, pid, appName);
                        if (hwnd == IntPtr.Zero) throw new HelperException("WINDOW_NOT_FOUND", "No window found to focus.");
                        FocusWindow(hwnd);
                        break;
                    }
                case "focus_pid":
                    {
                        int? pid = GetNullableInt(p, "pid");
                        if (!pid.HasValue) throw new HelperException("INVALID_PARAMS", "focus_pid requires pid.");
                        IntPtr hwnd = FindMainWindowByPid(pid.Value);
                        if (hwnd != IntPtr.Zero) FocusWindow(hwnd);
                        break;
                    }
                case "open_app":
                    {
                        string appName = GetString(p, "appName");
                        if (string.IsNullOrEmpty(appName)) throw new HelperException("INVALID_PARAMS", "open_app requires appName.");
                        var psi = new ProcessStartInfo { FileName = appName, UseShellExecute = true };
                        Process.Start(psi);
                        note = "launched:" + appName;
                        break;
                    }
                case "ax_press":
                    {
                        string eid = GetString(p, "elementId");
                        if (string.IsNullOrEmpty(eid) || !A11yCache.ContainsKey(eid))
                        {
                            throw new HelperException("A11Y_ELEMENT_NOT_FOUND", "Cached accessibility element not found: " + eid);
                        }
                        note = PerformAxPress(A11yCache[eid]);
                        break;
                    }
                case "ax_set_value":
                    {
                        string eid = GetString(p, "elementId");
                        string text = GetString(p, "text") ?? "";
                        if (string.IsNullOrEmpty(eid) || !A11yCache.ContainsKey(eid))
                        {
                            throw new HelperException("A11Y_ELEMENT_NOT_FOUND", "Cached accessibility element not found: " + eid);
                        }
                        note = PerformAxSetValue(A11yCache[eid], text);
                        break;
                    }
                case "clipboard_read":
                    {
                        string clipText = ReadClipboardTextSafe();
                        return new Dictionary<string, object>
                        {
                            { "action", action },
                            { "cursor", HandleCursorPosition() },
                            { "text", clipText ?? "" }
                        };
                    }
                case "clipboard_write":
                    {
                        string text = GetString(p, "text") ?? "";
                        WriteClipboardTextSafe(text);
                        note = "clipboard_chars:" + text.Length;
                        break;
                    }
                case "move_window":
                    {
                        IntPtr hwnd = ResolveWindowHandleRequired(p);
                        int x = (int)Math.Round(RequireDouble(p, "x"));
                        int y = (int)Math.Round(RequireDouble(p, "y"));
                        if (IsIconic(hwnd)) ShowWindow(hwnd, SW_RESTORE);
                        SetWindowPos(hwnd, IntPtr.Zero, x, y, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
                        RECT nr;
                        TryGetWindowBounds(hwnd, out nr);
                        return new Dictionary<string, object>
                        {
                            { "action", action },
                            { "cursor", HandleCursorPosition() },
                            { "windowBounds", RectObj(nr.Left, nr.Top, Math.Max(0, nr.Right - nr.Left), Math.Max(0, nr.Bottom - nr.Top)) }
                        };
                    }
                case "resize_window":
                    {
                        IntPtr hwnd = ResolveWindowHandleRequired(p);
                        int w = Math.Max(120, (int)Math.Round(RequireDouble(p, "width")));
                        int h = Math.Max(80, (int)Math.Round(RequireDouble(p, "height")));
                        if (IsIconic(hwnd)) ShowWindow(hwnd, SW_RESTORE);
                        SetWindowPos(hwnd, IntPtr.Zero, 0, 0, w, h, SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE);
                        RECT nr;
                        TryGetWindowBounds(hwnd, out nr);
                        return new Dictionary<string, object>
                        {
                            { "action", action },
                            { "cursor", HandleCursorPosition() },
                            { "windowBounds", RectObj(nr.Left, nr.Top, Math.Max(0, nr.Right - nr.Left), Math.Max(0, nr.Bottom - nr.Top)) }
                        };
                    }
                case "minimize_window":
                    {
                        IntPtr hwnd = ResolveWindowHandleRequired(p);
                        ShowWindow(hwnd, SW_MINIMIZE);
                        note = "minimized";
                        break;
                    }
                case "maximize_window":
                    {
                        IntPtr hwnd = ResolveWindowHandleRequired(p);
                        ShowWindow(hwnd, SW_MAXIMIZE);
                        RECT nr;
                        TryGetWindowBounds(hwnd, out nr);
                        return new Dictionary<string, object>
                        {
                            { "action", action },
                            { "cursor", HandleCursorPosition() },
                            { "note", "maximized" },
                            { "windowBounds", RectObj(nr.Left, nr.Top, Math.Max(0, nr.Right - nr.Left), Math.Max(0, nr.Bottom - nr.Top)) }
                        };
                    }
                case "restore_window":
                    {
                        IntPtr hwnd = ResolveWindowHandleRequired(p);
                        ShowWindow(hwnd, SW_RESTORE);
                        RECT nr;
                        TryGetWindowBounds(hwnd, out nr);
                        return new Dictionary<string, object>
                        {
                            { "action", action },
                            { "cursor", HandleCursorPosition() },
                            { "note", "restored" },
                            { "windowBounds", RectObj(nr.Left, nr.Top, Math.Max(0, nr.Right - nr.Left), Math.Max(0, nr.Bottom - nr.Top)) }
                        };
                    }
                case "close_window":
                    {
                        IntPtr hwnd = ResolveWindowHandleRequired(p);
                        PostMessage(hwnd, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
                        note = "close_posted";
                        break;
                    }
                case "mouse_down":
                    {
                        if (p.ContainsKey("x") && p.ContainsKey("y") && p["x"] != null && p["y"] != null)
                        {
                            MoveMouseAbsolute(GetDouble(p, "x", prevCursor.X), GetDouble(p, "y", prevCursor.Y));
                        }
                        string btn = (GetString(p, "button") ?? "left").ToLowerInvariant();
                        uint flag = btn == "right" ? MOUSEEVENTF_RIGHTDOWN : (btn == "middle" ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_LEFTDOWN);
                        SendMouseButton(flag);
                        break;
                    }
                case "mouse_up":
                    {
                        if (p.ContainsKey("x") && p.ContainsKey("y") && p["x"] != null && p["y"] != null)
                        {
                            MoveMouseAbsolute(GetDouble(p, "x", prevCursor.X), GetDouble(p, "y", prevCursor.Y));
                        }
                        string btn = (GetString(p, "button") ?? "left").ToLowerInvariant();
                        uint flag = btn == "right" ? MOUSEEVENTF_RIGHTUP : (btn == "middle" ? MOUSEEVENTF_MIDDLEUP : MOUSEEVENTF_LEFTUP);
                        SendMouseButton(flag);
                        break;
                    }
                case "mouse_move_relative":
                    {
                        int dx = GetInt(p, "dx", 0);
                        int dy = GetInt(p, "dy", 0);
                        var rel = new INPUT
                        {
                            type = INPUT_MOUSE,
                            U = new InputUnion { mi = new MOUSEINPUT { dx = dx, dy = dy, dwFlags = MOUSEEVENTF_MOVE } }
                        };
                        SendInput(1, new[] { rel }, Marshal.SizeOf(typeof(INPUT)));
                        break;
                    }
                case "drag_path":
                    {
                        var pts = ParsePointList(p, "points");
                        if (pts.Count < 2) throw new HelperException("INVALID_PARAMS", "drag_path requires at least 2 points.");
                        string btn = (GetString(p, "button") ?? "left").ToLowerInvariant();
                        uint downFlag = btn == "right" ? MOUSEEVENTF_RIGHTDOWN : (btn == "middle" ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_LEFTDOWN);
                        uint upFlag = btn == "right" ? MOUSEEVENTF_RIGHTUP : (btn == "middle" ? MOUSEEVENTF_MIDDLEUP : MOUSEEVENTF_LEFTUP);
                        int totalDuration = Math.Max(80, Math.Min(15000, GetInt(p, "durationMs", 400)));
                        int segCount = pts.Count - 1;
                        int segDuration = Math.Max(12, totalDuration / segCount);

                        MoveMouseAbsolute(pts[0].X, pts[0].Y);
                        Thread.Sleep(15);
                        SendMouseButton(downFlag);
                        try
                        {
                            for (int s = 0; s < segCount; s++)
                            {
                                var a = pts[s];
                                var b = pts[s + 1];
                                int subSteps = Math.Max(2, segDuration / 12);
                                for (int i = 1; i <= subSteps; i++)
                                {
                                    double t = (double)i / subSteps;
                                    MoveMouseAbsolute(a.X + (b.X - a.X) * t, a.Y + (b.Y - a.Y) * t);
                                    Thread.Sleep(Math.Max(4, segDuration / subSteps));
                                }
                            }
                        }
                        finally
                        {
                            SendMouseButton(upFlag);
                        }
                        if (restoreCursor) MoveMouseAbsolute(prevCursor.X, prevCursor.Y);
                        note = "points:" + pts.Count;
                        break;
                    }
                case "key_down":
                    {
                        string key = GetString(p, "key");
                        if (string.IsNullOrEmpty(key)) throw new HelperException("INVALID_PARAMS", "key_down requires key.");
                        bool scan = GetBool(p, "useScanCode", false);
                        SendKeyEvent(MapVirtualKey(key), false, scan);
                        break;
                    }
                case "key_up":
                    {
                        string key = GetString(p, "key");
                        if (string.IsNullOrEmpty(key)) throw new HelperException("INVALID_PARAMS", "key_up requires key.");
                        bool scan = GetBool(p, "useScanCode", false);
                        SendKeyEvent(MapVirtualKey(key), true, scan);
                        break;
                    }
                case "key_hold":
                    {
                        string key = GetString(p, "key");
                        if (string.IsNullOrEmpty(key)) throw new HelperException("INVALID_PARAMS", "key_hold requires key.");
                        int holdMs = Math.Max(40, Math.Min(10000, GetInt(p, "durationMs", 500)));
                        bool scan = GetBool(p, "useScanCode", false);
                        ushort vk = MapVirtualKey(key);
                        SendKeyEvent(vk, false, scan);
                        try { Thread.Sleep(holdMs); }
                        finally { SendKeyEvent(vk, true, scan); }
                        note = "held:" + holdMs + "ms";
                        break;
                    }
                case "show_desktop":
                    {
                        SendKeyEvent(0x5B, false, false); // LWIN
                        SendKeyEvent(0x44, false, false); // D
                        SendKeyEvent(0x44, true, false);
                        SendKeyEvent(0x5B, true, false);
                        Thread.Sleep(180);
                        note = "show_desktop";
                        break;
                    }
                case "wait_for_settle":
                    {
                        note = RunVisualWait(p, "settle");
                        break;
                    }
                case "wait_for_visual":
                    {
                        string vMode = (GetString(p, "mode") ?? "change").ToLowerInvariant();
                        note = RunVisualWait(p, vMode);
                        break;
                    }
                default:
                    throw new HelperException("UNKNOWN_ACTION", "Unsupported action: " + action);
            }

            var result = new Dictionary<string, object>
            {
                { "action", action },
                { "cursor", HandleCursorPosition() }
            };
            if (note != null) result["note"] = note;
            return result;
        }

        private static string PerformAxPress(AutomationElement el)
        {
            object pat;
            if (el.TryGetCurrentPattern(InvokePattern.Pattern, out pat))
            {
                ((InvokePattern)pat).Invoke();
                return "uia:InvokePattern";
            }
            if (el.TryGetCurrentPattern(TogglePattern.Pattern, out pat))
            {
                ((TogglePattern)pat).Toggle();
                return "uia:TogglePattern";
            }
            if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pat))
            {
                ((SelectionItemPattern)pat).Select();
                return "uia:SelectionItemPattern";
            }
            if (el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pat))
            {
                var ec = (ExpandCollapsePattern)pat;
                if (ec.Current.ExpandCollapseState == ExpandCollapseState.Collapsed) ec.Expand();
                else ec.Collapse();
                return "uia:ExpandCollapsePattern";
            }
            throw new HelperException("A11Y_ACTION_UNSUPPORTED", "Element does not support Invoke/Toggle/SelectionItem/ExpandCollapse pattern.");
        }

        private static string PerformAxSetValue(AutomationElement el, string text)
        {
            object pat;
            if (el.TryGetCurrentPattern(ValuePattern.Pattern, out pat))
            {
                ((ValuePattern)pat).SetValue(text);
                return "uia:ValuePattern";
            }
            if (el.TryGetCurrentPattern(RangeValuePattern.Pattern, out pat))
            {
                double num;
                if (double.TryParse(text, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out num))
                {
                    var rv = (RangeValuePattern)pat;
                    double clamped = Math.Max(rv.Current.Minimum, Math.Min(rv.Current.Maximum, num));
                    rv.SetValue(clamped);
                    return "uia:RangeValuePattern";
                }
            }
            throw new HelperException("A11Y_ACTION_UNSUPPORTED", "Element does not support ValuePattern or RangeValuePattern.");
        }

        private static IntPtr ResolveWindowHandleRequired(Dictionary<string, object> p)
        {
            long? winId = GetNullableLong(p, "windowId");
            int? pid = GetNullableInt(p, "pid");
            string appName = GetString(p, "appName");
            IntPtr hwnd = (winId.HasValue || pid.HasValue || !string.IsNullOrEmpty(appName))
                ? ResolveFocusTarget(winId, pid, appName)
                : GetForegroundWindow();
            if (hwnd == IntPtr.Zero || !IsWindow(hwnd))
            {
                throw new HelperException("WINDOW_NOT_FOUND", "Target window does not exist.");
            }
            return hwnd;
        }

        private static string ReadClipboardTextSafe()
        {
            string result = "";
            Exception captured = null;
            var t = new Thread(() =>
            {
                for (int attempt = 0; attempt < 4; attempt++)
                {
                    try
                    {
                        if (System.Windows.Forms.Clipboard.ContainsText(System.Windows.Forms.TextDataFormat.UnicodeText))
                        {
                            result = System.Windows.Forms.Clipboard.GetText(System.Windows.Forms.TextDataFormat.UnicodeText);
                        }
                        else if (System.Windows.Forms.Clipboard.ContainsText())
                        {
                            result = System.Windows.Forms.Clipboard.GetText();
                        }
                        captured = null;
                        return;
                    }
                    catch (Exception ex)
                    {
                        captured = ex;
                        Thread.Sleep(40);
                    }
                }
            });
            t.SetApartmentState(ApartmentState.STA);
            t.Start();
            t.Join(3000);
            if (captured != null)
            {
                throw new HelperException("CLIPBOARD_ERROR", "Failed to read clipboard: " + captured.Message);
            }
            return result;
        }

        private static void WriteClipboardTextSafe(string text)
        {
            Exception captured = null;
            var t = new Thread(() =>
            {
                for (int attempt = 0; attempt < 4; attempt++)
                {
                    try
                    {
                        if (string.IsNullOrEmpty(text)) System.Windows.Forms.Clipboard.Clear();
                        else System.Windows.Forms.Clipboard.SetText(text, System.Windows.Forms.TextDataFormat.UnicodeText);
                        captured = null;
                        return;
                    }
                    catch (Exception ex)
                    {
                        captured = ex;
                        Thread.Sleep(40);
                    }
                }
            });
            t.SetApartmentState(ApartmentState.STA);
            t.Start();
            t.Join(3000);
            if (captured != null)
            {
                throw new HelperException("CLIPBOARD_ERROR", "Failed to write clipboard: " + captured.Message);
            }
        }

        private static IntPtr ResolveFocusTarget(long? winId, int? pid, string appName)
        {
            if (winId.HasValue)
            {
                IntPtr h = new IntPtr(winId.Value);
                if (IsWindow(h)) return h;
            }
            if (pid.HasValue)
            {
                IntPtr h = FindMainWindowByPid(pid.Value);
                if (h != IntPtr.Zero) return h;
            }
            if (!string.IsNullOrEmpty(appName))
            {
                string needle = appName.Trim().ToLowerInvariant();
                IntPtr exact = IntPtr.Zero;
                IntPtr partial = IntPtr.Zero;
                EnumWindows((IntPtr hwnd, IntPtr lParam) =>
                {
                    if (!IsWindowVisible(hwnd)) return true;
                    uint p;
                    GetWindowThreadProcessId(hwnd, out p);
                    string proc = GetProcessNameSafe((int)p).ToLowerInvariant();
                    string title = GetWindowTitle(hwnd).ToLowerInvariant();
                    if (proc == needle) { exact = hwnd; return false; }
                    if (partial == IntPtr.Zero && (proc.Contains(needle) || title.Contains(needle))) { partial = hwnd; }
                    return true;
                }, IntPtr.Zero);
                return exact != IntPtr.Zero ? exact : partial;
            }
            return IntPtr.Zero;
        }

        private static IntPtr FindMainWindowByPid(int pid)
        {
            IntPtr found = IntPtr.Zero;
            EnumWindows((IntPtr hwnd, IntPtr lParam) =>
            {
                if (!IsWindowVisible(hwnd)) return true;
                uint p;
                GetWindowThreadProcessId(hwnd, out p);
                if ((int)p == pid)
                {
                    found = hwnd;
                    return false;
                }
                return true;
            }, IntPtr.Zero);
            return found;
        }

        private static void FocusWindow(IntPtr hwnd)
        {
            if (IsIconic(hwnd)) ShowWindow(hwnd, SW_RESTORE);
            if (GetForegroundWindow() == hwnd) return;

            // A background helper process cannot always call SetForegroundWindow
            // because of the foreground lock. Attach to the current foreground
            // thread to share input state, then fall back to the classic Alt-key
            // pulse workaround (which also makes Windows grant foreground rights).
            uint fgPid;
            uint fgThread = GetWindowThreadProcessId(GetForegroundWindow(), out fgPid);
            uint curThread = GetCurrentThreadId();
            bool attached = false;
            try
            {
                if (fgThread != 0 && fgThread != curThread)
                {
                    attached = AttachThreadInput(curThread, fgThread, true);
                }
                BringWindowToTop(hwnd);
                SetForegroundWindow(hwnd);
            }
            finally
            {
                if (attached) AttachThreadInput(curThread, fgThread, false);
            }

            for (int attempt = 0; attempt < 10 && GetForegroundWindow() != hwnd; attempt++)
            {
                keybd_event(VK_MENU, 0, 0, UIntPtr.Zero);
                SetForegroundWindow(hwnd);
                keybd_event(VK_MENU, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
                Thread.Sleep(30);
            }
        }

        // =========================================================================
        // 6. SendInput Helpers (Multi-Monitor Virtual Desktop + Unicode + VK Map)
        // =========================================================================

        private static void MoveMouseAbsolute(double x, double y)
        {
            int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
            int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
            int vw = Math.Max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN));
            int vh = Math.Max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN));

            int nx = (int)Math.Round(((x - vx) * 65535.0) / Math.Max(1, vw - 1));
            int ny = (int)Math.Round(((y - vy) * 65535.0) / Math.Max(1, vh - 1));
            nx = Math.Max(0, Math.Min(65535, nx));
            ny = Math.Max(0, Math.Min(65535, ny));

            var input = new INPUT
            {
                type = INPUT_MOUSE,
                U = new InputUnion
                {
                    mi = new MOUSEINPUT
                    {
                        dx = nx,
                        dy = ny,
                        dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK
                    }
                }
            };
            SendInput(1, new[] { input }, Marshal.SizeOf(typeof(INPUT)));
        }

        private static void SendMouseButton(uint flag)
        {
            var input = new INPUT
            {
                type = INPUT_MOUSE,
                U = new InputUnion { mi = new MOUSEINPUT { dwFlags = flag } }
            };
            SendInput(1, new[] { input }, Marshal.SizeOf(typeof(INPUT)));
        }

        private static void SendMouseClick(string button, int count)
        {
            uint downFlag = MOUSEEVENTF_LEFTDOWN;
            uint upFlag = MOUSEEVENTF_LEFTUP;
            if (button == "right") { downFlag = MOUSEEVENTF_RIGHTDOWN; upFlag = MOUSEEVENTF_RIGHTUP; }
            else if (button == "middle") { downFlag = MOUSEEVENTF_MIDDLEDOWN; upFlag = MOUSEEVENTF_MIDDLEUP; }

            for (int i = 0; i < count; i++)
            {
                SendMouseButton(downFlag);
                SendMouseButton(upFlag);
                if (i + 1 < count) Thread.Sleep(40);
            }
        }

        private static void SendMouseWheel(uint flag, int delta)
        {
            var input = new INPUT
            {
                type = INPUT_MOUSE,
                U = new InputUnion { mi = new MOUSEINPUT { mouseData = unchecked((uint)delta), dwFlags = flag } }
            };
            SendInput(1, new[] { input }, Marshal.SizeOf(typeof(INPUT)));
        }

        // Poll the focused element until the injected text has been applied, so a following UIA
        // pattern call cannot run against a partially typed field. Falls back to a bounded grace
        // period when the control exposes no readable value (canvas, browser text areas, passwords).
        private static void WaitForTypedTextApplied(string expected, int timeoutMs)
        {
            if (string.IsNullOrEmpty(expected)) return;
            var sw = Stopwatch.StartNew();
            int unreadable = 0;
            while (sw.ElapsedMilliseconds < timeoutMs)
            {
                string current = null;
                try
                {
                    var focused = AutomationElement.FocusedElement;
                    if (focused != null) current = ReadElementValue(focused);
                }
                catch { current = null; }
                if (current == null)
                {
                    if (++unreadable >= 3) break;
                }
                else if (current.EndsWith(expected, StringComparison.Ordinal) || current.Contains(expected))
                {
                    return;
                }
                Thread.Sleep(20);
            }
            // Unconfirmable or mismatched value: still give queued WM_CHAR time to be dispatched.
            Thread.Sleep(Math.Min(300, 40 + expected.Length * 12));
        }

        private static void SendUnicodeText(string text)
        {
            if (string.IsNullOrEmpty(text)) return;
            var inputs = new List<INPUT>(text.Length * 2);
            foreach (char ch in text)
            {
                if (ch == '\r') continue;
                if (ch == '\n')
                {
                    inputs.Add(KeyInput(0x0D, 0, 0));
                    inputs.Add(KeyInput(0x0D, 0, KEYEVENTF_KEYUP));
                    continue;
                }
                inputs.Add(KeyInput(0, ch, KEYEVENTF_UNICODE));
                inputs.Add(KeyInput(0, ch, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
            }
            if (inputs.Count > 0)
            {
                SendInput((uint)inputs.Count, inputs.ToArray(), Marshal.SizeOf(typeof(INPUT)));
            }
        }

        private static void SendKeyEvent(ushort vk, bool keyUp, bool useScanCode = false)
        {
            uint flags = keyUp ? KEYEVENTF_KEYUP : 0;
            if (IsExtendedKey(vk)) flags |= KEYEVENTF_EXTENDEDKEY;
            if (useScanCode)
            {
                uint sc = MapVirtualKey(vk, 0);
                if (sc != 0)
                {
                    flags |= KEYEVENTF_SCANCODE;
                    var scInp = KeyInput(0, (ushort)(sc & 0xFF), flags);
                    SendInput(1, new[] { scInp }, Marshal.SizeOf(typeof(INPUT)));
                    return;
                }
            }
            var inp = KeyInput(vk, 0, flags);
            SendInput(1, new[] { inp }, Marshal.SizeOf(typeof(INPUT)));
        }

        private static void SendKeyTap(ushort vk)
        {
            SendKeyEvent(vk, false, false);
            SendKeyEvent(vk, true, false);
        }

        private static INPUT KeyInput(ushort vk, ushort scan, uint flags)
        {
            return new INPUT
            {
                type = INPUT_KEYBOARD,
                U = new InputUnion
                {
                    ki = new KEYBDINPUT { wVk = vk, wScan = scan, dwFlags = flags }
                }
            };
        }

        private static bool IsExtendedKey(ushort vk)
        {
            return vk == 0x21 || vk == 0x22 || vk == 0x23 || vk == 0x24
                || vk == 0x25 || vk == 0x26 || vk == 0x27 || vk == 0x28
                || vk == 0x2D || vk == 0x2E || vk == 0x5B || vk == 0x5C;
        }

        private static ushort MapVirtualKey(string raw)
        {
            string k = (raw ?? "").Trim().ToLowerInvariant();
            if (k.Length == 1)
            {
                char c = k[0];
                if (c >= 'a' && c <= 'z') return (ushort)(c - 'a' + 0x41);
                if (c >= '0' && c <= '9') return (ushort)(c - '0' + 0x30);
                short vk = VkKeyScan(c);
                if (vk != -1) return (ushort)(vk & 0xFF);
            }
            switch (k)
            {
                case "enter": case "return": return 0x0D;
                case "tab": return 0x09;
                case "escape": case "esc": return 0x1B;
                case "space": return 0x20;
                case "backspace": case "back": return 0x08;
                case "delete": case "del": return 0x2E;
                case "insert": case "ins": return 0x2D;
                case "home": return 0x24;
                case "end": return 0x23;
                case "pageup": case "page_up": case "pgup": return 0x21;
                case "pagedown": case "page_down": case "pgdn": return 0x22;
                case "left": case "arrowleft": return 0x25;
                case "up": case "arrowup": return 0x26;
                case "right": case "arrowright": return 0x27;
                case "down": case "arrowdown": return 0x28;
                case "ctrl": case "control": return 0x11;
                case "alt": case "option": return 0x12;
                case "shift": return 0x10;
                case "win": case "meta": case "cmd": case "command": case "super": return 0x5B;
                case "f1": return 0x70; case "f2": return 0x71; case "f3": return 0x72; case "f4": return 0x73;
                case "f5": return 0x74; case "f6": return 0x75; case "f7": return 0x76; case "f8": return 0x77;
                case "f9": return 0x78; case "f10": return 0x79; case "f11": return 0x7A; case "f12": return 0x7B;
                default:
                    throw new HelperException("INVALID_KEY", "Unsupported key name: " + raw);
            }
        }

        // =========================================================================
        // 7. Utility & JSON Extraction
        // =========================================================================

        private static Dictionary<string, object> RectObj(double x, double y, double w, double h)
        {
            return new Dictionary<string, object> { { "x", x }, { "y", y }, { "width", w }, { "height", h } };
        }

        private static Dictionary<string, object> PointObj(double x, double y)
        {
            return new Dictionary<string, object> { { "x", x }, { "y", y } };
        }

        private static string GetString(Dictionary<string, object> d, string key)
        {
            object v;
            if (!d.TryGetValue(key, out v) || v == null) return null;
            return Convert.ToString(v);
        }

        private static int GetInt(Dictionary<string, object> d, string key, int fallback)
        {
            object v;
            if (!d.TryGetValue(key, out v) || v == null) return fallback;
            return Convert.ToInt32(v);
        }

        private static int? GetNullableInt(Dictionary<string, object> d, string key)
        {
            object v;
            if (!d.TryGetValue(key, out v) || v == null) return null;
            return Convert.ToInt32(v);
        }

        private static long? GetNullableLong(Dictionary<string, object> d, string key)
        {
            object v;
            if (!d.TryGetValue(key, out v) || v == null) return null;
            return Convert.ToInt64(v);
        }

        private static double GetDouble(Dictionary<string, object> d, string key, double fallback)
        {
            object v;
            if (!d.TryGetValue(key, out v) || v == null) return fallback;
            return Convert.ToDouble(v);
        }

        private static double RequireDouble(Dictionary<string, object> d, string key)
        {
            object v;
            if (!d.TryGetValue(key, out v) || v == null)
                throw new HelperException("INVALID_PARAMS", "Missing required numeric parameter: " + key);
            return Convert.ToDouble(v);
        }

        private static bool GetBool(Dictionary<string, object> d, string key, bool fallback)
        {
            object v;
            if (!d.TryGetValue(key, out v) || v == null) return fallback;
            return Convert.ToBoolean(v);
        }

        private static List<string> GetStringList(Dictionary<string, object> d, string key)
        {
            var list = new List<string>();
            object v;
            if (!d.TryGetValue(key, out v) || v == null) return list;
            var arr = v as object[];
            if (arr != null)
            {
                foreach (var item in arr) if (item != null) list.Add(Convert.ToString(item));
            }
            else
            {
                var col = v as System.Collections.IEnumerable;
                if (col != null && !(v is string))
                {
                    foreach (var item in col) if (item != null) list.Add(Convert.ToString(item));
                }
            }
            return list;
        }

        private static string SafeTrim(string s)
        {
            return string.IsNullOrWhiteSpace(s) ? null : s.Trim();
        }

        private static string Truncate(string s, int max)
        {
            return s.Length <= max ? s : s.Substring(0, max);
        }

        private static string GetWindowTitle(IntPtr hwnd)
        {
            int len = GetWindowTextLength(hwnd);
            if (len <= 0) return "";
            var sb = new StringBuilder(len + 1);
            GetWindowText(hwnd, sb, sb.Capacity);
            return sb.ToString();
        }

        private static string GetProcessNameSafe(int pid)
        {
            try
            {
                using (var proc = Process.GetProcessById(pid))
                {
                    return proc.ProcessName ?? "";
                }
            }
            catch
            {
                return "";
            }
        }

        private static bool TryGetWindowBounds(IntPtr hwnd, out RECT rect)
        {
            if (DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, out rect, Marshal.SizeOf(typeof(RECT))) == 0)
            {
                if (rect.Right > rect.Left && rect.Bottom > rect.Top) return true;
            }
            return GetWindowRect(hwnd, out rect);
        }

        private static bool IsWindowCloaked(IntPtr hwnd)
        {
            int cloaked = 0;
            int hr = DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, out cloaked, sizeof(int));
            return hr == 0 && cloaked != 0;
        }

        private static void EnableDpiAwareness()
        {
            try
            {
                if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; // PER_MONITOR_AWARE_V2
            }
            catch { }
            try { SetProcessDPIAware(); } catch { }
        }

        // =========================================================================
        // 8. Win32 P/Invoke Declarations
        // =========================================================================

        private const int GWL_EXSTYLE = -20;
        private const int WS_EX_TOOLWINDOW = 0x00000080;
        private const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;
        private const int DWMWA_CLOAKED = 14;
        private const uint PW_RENDERFULLCONTENT = 0x00000002;
        private const int SW_MAXIMIZE = 3;
        private const int SW_MINIMIZE = 6;
        private const int SW_RESTORE = 9;
        private const uint SWP_NOSIZE = 0x0001;
        private const uint SWP_NOMOVE = 0x0002;
        private const uint SWP_NOZORDER = 0x0004;
        private const uint SWP_NOACTIVATE = 0x0010;
        private const uint WM_CLOSE = 0x0010;

        private const int SM_XVIRTUALSCREEN = 76;
        private const int SM_YVIRTUALSCREEN = 77;
        private const int SM_CXVIRTUALSCREEN = 78;
        private const int SM_CYVIRTUALSCREEN = 79;

        private const uint INPUT_MOUSE = 0;
        private const uint INPUT_KEYBOARD = 1;
        private const uint MOUSEEVENTF_MOVE = 0x0001;
        private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        private const uint MOUSEEVENTF_LEFTUP = 0x0004;
        private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
        private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
        private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
        private const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
        private const uint MOUSEEVENTF_WHEEL = 0x0800;
        private const uint MOUSEEVENTF_HWHEEL = 0x1000;
        private const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
        private const uint MOUSEEVENTF_ABSOLUTE = 0x8000;

        private const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
        private const uint KEYEVENTF_KEYUP = 0x0002;
        private const uint KEYEVENTF_UNICODE = 0x0004;
        private const uint KEYEVENTF_SCANCODE = 0x0008;
        private const uint MOD_ALT = 0x0001;
        private const uint MOD_CONTROL = 0x0002;
        private const byte VK_MENU = 0x12;
        private const uint VK_F12 = 0x7B;
        private const uint VK_N = 0x4E;
        private const int WM_HOTKEY = 0x0312;
        private const int WS_EX_TRANSPARENT = 0x00000020;
        private const int WS_EX_LAYERED = 0x00080000;
        private const int WS_EX_NOACTIVATE = 0x08000000;
        private const int WS_EX_TOPMOST = 0x00000008;

        private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
        private delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdcMonitor, ref RECT lprcMonitor, IntPtr dwData);

        [StructLayout(LayoutKind.Sequential)]
        private struct POINT { public int X; public int Y; }

        [StructLayout(LayoutKind.Sequential)]
        private struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

        [StructLayout(LayoutKind.Sequential)]
        private struct MONITORINFO
        {
            public int cbSize;
            public RECT rcMonitor;
            public RECT rcWork;
            public uint dwFlags;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct INPUT { public uint type; public InputUnion U; }

        [StructLayout(LayoutKind.Explicit)]
        private struct InputUnion
        {
            [FieldOffset(0)] public MOUSEINPUT mi;
            [FieldOffset(0)] public KEYBDINPUT ki;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MOUSEINPUT
        {
            public int dx;
            public int dy;
            public uint mouseData;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct KEYBDINPUT
        {
            public ushort wVk;
            public ushort wScan;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [DllImport("user32.dll")] private static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);
        [DllImport("user32.dll")] private static extern bool CloseDesktop(IntPtr hDesktop);
        [DllImport("user32.dll")] private static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);
        [DllImport("user32.dll")] private static extern bool SetProcessDPIAware();
        [DllImport("user32.dll")] private static extern bool GetCursorPos(out POINT lpPoint);
        [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
        [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr hWnd);
        [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hWnd);
        [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr hWnd);
        [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
        [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
        [DllImport("user32.dll")] private static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hWnd);
        [DllImport("user32.dll")] private static extern bool BringWindowToTop(IntPtr hWnd);
        [DllImport("user32.dll")] private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
        [DllImport("user32.dll")] private static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
        [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
        [DllImport("user32.dll")] private static extern int GetWindowLong(IntPtr hWnd, int nIndex);
        [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
        [DllImport("user32.dll")] private static extern int GetWindowTextLength(IntPtr hWnd);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
        [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
        [DllImport("user32.dll")] private static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);
        [DllImport("user32.dll")] private static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr lprcClip, MonitorEnumProc lpfnEnum, IntPtr dwData);
        [DllImport("user32.dll")] private static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFO lpmi);
        [DllImport("user32.dll")] private static extern int GetSystemMetrics(int nIndex);
        [DllImport("user32.dll")] private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
        [DllImport("user32.dll")] private static extern short VkKeyScan(char ch);
        [DllImport("user32.dll")] private static extern uint MapVirtualKey(uint uCode, uint uMapType);
        [DllImport("user32.dll")] private static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);
        [DllImport("user32.dll")] private static extern bool UnregisterHotKey(IntPtr hWnd, int id);
        [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);
        [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);
        [DllImport("shcore.dll")] private static extern int GetDpiForMonitor(IntPtr hmonitor, int dpiType, out uint dpiX, out uint dpiY);

        // =========================================================================
        // 9. Native Windows OCR, Visual Frame-Diff Wait & User Status Overlay HUD
        // =========================================================================

        private static List<PointF> ParsePointList(Dictionary<string, object> d, string key)
        {
            var pts = new List<PointF>();
            object raw;
            if (!d.TryGetValue(key, out raw) || raw == null) return pts;
            var col = raw as System.Collections.IEnumerable;
            if (col == null || raw is string) return pts;
            foreach (var item in col)
            {
                var pt = item as Dictionary<string, object>;
                if (pt == null) continue;
                pts.Add(new PointF((float)RequireDouble(pt, "x"), (float)RequireDouble(pt, "y")));
            }
            return pts;
        }

        private static byte[] SampleRegionSignature(int x, int y, int w, int h)
        {
            const int S = 48;
            using (var raw = CaptureScreenRegion(x, y, Math.Max(1, w), Math.Max(1, h)))
            using (var small = new Bitmap(S, S, PixelFormat.Format24bppRgb))
            {
                using (var g = Graphics.FromImage(small))
                {
                    g.InterpolationMode = InterpolationMode.Bilinear;
                    g.DrawImage(raw, 0, 0, S, S);
                }
                var sig = new byte[S * S];
                int idx = 0;
                for (int py = 0; py < S; py++)
                {
                    for (int px = 0; px < S; px++)
                    {
                        Color c = small.GetPixel(px, py);
                        sig[idx++] = (byte)((c.R * 30 + c.G * 59 + c.B * 11) / 100);
                    }
                }
                return sig;
            }
        }

        private static double ComputeSignatureDiff(byte[] a, byte[] b)
        {
            if (a == null || b == null || a.Length != b.Length || a.Length == 0) return 0;
            long sum = 0;
            for (int i = 0; i < a.Length; i++) sum += Math.Abs(a[i] - b[i]);
            return (double)sum / a.Length;
        }

        private static string RunVisualWait(Dictionary<string, object> p, string mode)
        {
            int timeoutMs = Math.Max(200, Math.Min(60000, GetInt(p, "timeoutMs", GetInt(p, "durationMs", 4000))));
            double threshold = GetDouble(p, "threshold", 1.8);

            int capX, capY, capW, capH;
            long? winId = GetNullableLong(p, "windowId");
            if (winId.HasValue && IsWindow(new IntPtr(winId.Value)))
            {
                RECT r;
                TryGetWindowBounds(new IntPtr(winId.Value), out r);
                capX = r.Left;
                capY = r.Top;
                capW = Math.Max(1, r.Right - r.Left);
                capH = Math.Max(1, r.Bottom - r.Top);
            }
            else
            {
                var displays = EnumerateDisplays();
                long? dispId = GetNullableLong(p, "displayId");
                var chosen = dispId.HasValue
                    ? displays.FirstOrDefault(d => Convert.ToInt64(d["id"]) == dispId.Value)
                    : null;
                if (chosen == null) chosen = displays.FirstOrDefault(d => Convert.ToBoolean(d["isMain"])) ?? displays[0];
                var b = chosen["bounds"] as Dictionary<string, object>;
                capX = (int)Math.Round(Convert.ToDouble(b["x"]));
                capY = (int)Math.Round(Convert.ToDouble(b["y"]));
                capW = Math.Max(1, (int)Math.Round(Convert.ToDouble(b["width"])));
                capH = Math.Max(1, (int)Math.Round(Convert.ToDouble(b["height"])));
            }

            var region = p.ContainsKey("region") ? p["region"] as Dictionary<string, object> : null;
            if (region != null)
            {
                double rx = Math.Max(0, Math.Min(1000, GetDouble(region, "x", 0)));
                double ry = Math.Max(0, Math.Min(1000, GetDouble(region, "y", 0)));
                double rw = Math.Max(1, Math.Min(1000 - rx, GetDouble(region, "width", 1000)));
                double rh = Math.Max(1, Math.Min(1000 - ry, GetDouble(region, "height", 1000)));
                capX = capX + (int)Math.Round((rx / 1000.0) * capW);
                capY = capY + (int)Math.Round((ry / 1000.0) * capH);
                capW = Math.Max(1, (int)Math.Round((rw / 1000.0) * capW));
                capH = Math.Max(1, (int)Math.Round((rh / 1000.0) * capH));
            }

            var sw = Stopwatch.StartNew();
            // Give a freshly shown guide overlay / action HUD one paint cycle to settle before
            // taking the baseline; otherwise the overlay's own first paint is reported as a
            // human action and copilot steps advance without the user clicking.
            if (mode == "change") Thread.Sleep(600);
            byte[] prev = SampleRegionSignature(capX, capY, capW, capH);
            bool sawChange = false;
            int stableCount = 0;

            while (sw.ElapsedMilliseconds < timeoutMs)
            {
                Thread.Sleep(180);
                byte[] cur = SampleRegionSignature(capX, capY, capW, capH);
                double diff = ComputeSignatureDiff(prev, cur);
                prev = cur;
                if (diff >= threshold)
                {
                    sawChange = true;
                    stableCount = 0;
                    if (mode == "change")
                    {
                        return "visual_changed=" + sw.ElapsedMilliseconds + "ms diff=" + Math.Round(diff, 2);
                    }
                }
                else
                {
                    stableCount++;
                    if (mode == "settle" && ((sawChange && stableCount >= 2) || stableCount >= 4))
                    {
                        return "settled=" + sw.ElapsedMilliseconds + "ms sawChange=" + (sawChange ? "true" : "false");
                    }
                }
            }
            return (mode == "change" ? "timeout_no_change=" : "settled_timeout=")
                + sw.ElapsedMilliseconds + "ms sawChange=" + (sawChange ? "true" : "false");
        }

#if HAS_WINRT_OCR
        private static T AwaitWinRt<T>(Windows.Foundation.IAsyncOperation<T> op, int timeoutMs = 4000)
        {
            var done = new ManualResetEventSlim(false);
            op.Completed = (info, status) => done.Set();
            if (!done.Wait(timeoutMs)) throw new TimeoutException("WinRT OCR operation timed out.");
            return op.GetResults();
        }
#endif

        private static List<Dictionary<string, object>> RunNativeOcr(Bitmap bmp, int capX, int capY, int capW, int capH)
        {
            var results = new List<Dictionary<string, object>>();
#if HAS_WINRT_OCR
            try
            {
                var engine = Windows.Media.Ocr.OcrEngine.TryCreateFromUserProfileLanguages();
                if (engine == null) return results;

                byte[] pngBytes = EncodeImage(bmp, "png");
                Windows.Media.Ocr.OcrResult ocrRes;
                using (var stream = new Windows.Storage.Streams.InMemoryRandomAccessStream())
                {
                    using (var writer = new Windows.Storage.Streams.DataWriter(stream.GetOutputStreamAt(0)))
                    {
                        writer.WriteBytes(pngBytes);
                        AwaitWinRt(writer.StoreAsync());
                    }
                    stream.Seek(0);
                    var decoder = AwaitWinRt(Windows.Graphics.Imaging.BitmapDecoder.CreateAsync(stream));
                    using (var softwareBmp = AwaitWinRt(decoder.GetSoftwareBitmapAsync()))
                    {
                        ocrRes = AwaitWinRt(engine.RecognizeAsync(softwareBmp));
                    }
                }
                if (ocrRes == null) return results;

                double sx = (double)capW / Math.Max(1, bmp.Width);
                double sy = (double)capH / Math.Max(1, bmp.Height);
                int idx = 0;
                foreach (var line in ocrRes.Lines)
                {
                    string text = SafeTrim(line.Text);
                    if (string.IsNullOrEmpty(text)) continue;
                    double minX = double.MaxValue, minY = double.MaxValue, maxX = 0, maxY = 0;
                    foreach (var w in line.Words)
                    {
                        var r = w.BoundingRect;
                        if (r.X < minX) minX = r.X;
                        if (r.Y < minY) minY = r.Y;
                        if (r.X + r.Width > maxX) maxX = r.X + r.Width;
                        if (r.Y + r.Height > maxY) maxY = r.Y + r.Height;
                    }
                    if (maxX <= minX || maxY <= minY) continue;
                    idx++;
                    double lx = capX + minX * sx;
                    double ly = capY + minY * sy;
                    double lw = (maxX - minX) * sx;
                    double lh = (maxY - minY) * sy;
                    double cx = lx + lw / 2.0;
                    double cy = ly + lh / 2.0;
                    int nx = Math.Max(0, Math.Min(1000, (int)Math.Round(((cx - capX) / Math.Max(1, capW)) * 1000.0)));
                    int ny = Math.Max(0, Math.Min(1000, (int)Math.Round(((cy - capY) / Math.Max(1, capH)) * 1000.0)));
                    results.Add(new Dictionary<string, object>
                    {
                        { "id", "t" + idx },
                        { "text", Truncate(text, 120) },
                        { "center", PointObj(cx, cy) },
                        { "normX", nx },
                        { "normY", ny },
                        { "bounds", RectObj(lx, ly, lw, lh) }
                    });
                    if (idx >= 120) break;
                }
            }
            catch { }
#endif
            return results;
        }

        private sealed class StatusOverlayForm : System.Windows.Forms.Form
        {
            private readonly System.Windows.Forms.Label _titleLbl;
            private readonly System.Windows.Forms.Label _detailLbl;
            private readonly Action<string> _onAbort;
            private readonly Action<string> _onNext;
            private const int HOTKEY_ID = 9001;
            private const int HOTKEY_NEXT_ID = 9002;

            protected override bool ShowWithoutActivation { get { return true; } }

            protected override System.Windows.Forms.CreateParams CreateParams
            {
                get
                {
                    var cp = base.CreateParams;
                    cp.ExStyle |= WS_EX_TOOLWINDOW | WS_EX_TOPMOST | WS_EX_NOACTIVATE;
                    return cp;
                }
            }

            public StatusOverlayForm(string title, string detail, Action<string> onAbort, Action<string> onNext = null)
            {
                _onAbort = onAbort;
                _onNext = onNext;
                FormBorderStyle = System.Windows.Forms.FormBorderStyle.None;
                StartPosition = System.Windows.Forms.FormStartPosition.Manual;
                TopMost = true;
                ShowInTaskbar = false;
                Opacity = 0.94;
                BackColor = Color.FromArgb(15, 23, 42);
                Size = new Size(460, 44);

                var area = System.Windows.Forms.Screen.PrimaryScreen.WorkingArea;
                Location = new Point(area.Left + (area.Width - Width) / 2, area.Top + 10);

                var dot = new System.Windows.Forms.Panel
                {
                    BackColor = Color.FromArgb(34, 197, 94),
                    Location = new Point(12, 16),
                    Size = new Size(10, 10)
                };
                _titleLbl = new System.Windows.Forms.Label
                {
                    Text = title ?? "AAP Computer Use 运行中",
                    ForeColor = Color.FromArgb(248, 250, 252),
                    Font = new Font("Segoe UI", 9.5f, FontStyle.Bold),
                    Location = new Point(28, 5),
                    Size = new Size(305, 18),
                    AutoEllipsis = true
                };
                _detailLbl = new System.Windows.Forms.Label
                {
                    Text = detail ?? "按 Ctrl+Alt+F12 或点击右侧按钮随时退出",
                    ForeColor = Color.FromArgb(148, 163, 184),
                    Font = new Font("Segoe UI", 8f),
                    Location = new Point(28, 23),
                    Size = new Size(305, 16),
                    AutoEllipsis = true
                };
                var stopBtn = new System.Windows.Forms.Button
                {
                    Text = "停止退出",
                    FlatStyle = System.Windows.Forms.FlatStyle.Flat,
                    BackColor = Color.FromArgb(220, 38, 38),
                    ForeColor = Color.White,
                    Font = new Font("Segoe UI", 8.5f, FontStyle.Bold),
                    Location = new Point(342, 8),
                    Size = new Size(106, 28),
                    Cursor = System.Windows.Forms.Cursors.Hand
                };
                stopBtn.FlatAppearance.BorderSize = 0;
                stopBtn.Click += (s, e) => { if (_onAbort != null) _onAbort("overlay_button"); };

                Controls.AddRange(new System.Windows.Forms.Control[] { dot, _titleLbl, _detailLbl, stopBtn });
                Paint += (s, e) =>
                {
                    using (var pen = new Pen(Color.FromArgb(56, 189, 248), 1.5f))
                    {
                        e.Graphics.DrawRectangle(pen, 0, 0, Width - 1, Height - 1);
                    }
                };
            }

            public void SetTexts(string title, string detail)
            {
                if (!string.IsNullOrEmpty(title)) _titleLbl.Text = title;
                if (!string.IsNullOrEmpty(detail)) _detailLbl.Text = detail;
            }

            protected override void OnHandleCreated(EventArgs e)
            {
                base.OnHandleCreated(e);
                try { RegisterHotKey(Handle, HOTKEY_ID, MOD_CONTROL | MOD_ALT, VK_F12); } catch { }
                try { RegisterHotKey(Handle, HOTKEY_NEXT_ID, MOD_CONTROL | MOD_ALT, VK_N); } catch { }
            }

            protected override void OnHandleDestroyed(EventArgs e)
            {
                try { UnregisterHotKey(Handle, HOTKEY_ID); } catch { }
                try { UnregisterHotKey(Handle, HOTKEY_NEXT_ID); } catch { }
                base.OnHandleDestroyed(e);
            }

            protected override void WndProc(ref System.Windows.Forms.Message m)
            {
                if (m.Msg == WM_HOTKEY)
                {
                    int id = m.WParam.ToInt32();
                    if (id == HOTKEY_ID && _onAbort != null) { _onAbort("hotkey_ctrl_alt_f12"); return; }
                    if (id == HOTKEY_NEXT_ID && _onNext != null) { _onNext("hotkey_ctrl_alt_n"); return; }
                }
                base.WndProc(ref m);
            }
        }

        private static class StatusOverlayManager
        {
            private static readonly object Sync = new object();
            private static Thread _uiThread;
            private static StatusOverlayForm _form;
            private static volatile bool _aborted;
            private static volatile string _abortReason;

            public static Dictionary<string, object> Show(string title, string detail)
            {
                if (!IsInteractiveDesktopAccessible())
                {
                    return new Dictionary<string, object> { { "shown", false }, { "reason", "desktop_unavailable" } };
                }
                lock (Sync)
                {
                    _aborted = false;
                    _abortReason = null;
                    if (_form != null && !_form.IsDisposed && _form.IsHandleCreated)
                    {
                        try { _form.BeginInvoke(new Action(() => _form.SetTexts(title, detail))); } catch { }
                        return new Dictionary<string, object> { { "shown", true }, { "hotkey", "Ctrl+Alt+F12" } };
                    }
                    var ready = new ManualResetEventSlim(false);
                    StatusOverlayForm ownForm = null;
                    _uiThread = new Thread(() =>
                    {
                        try
                        {
                            var frm = new StatusOverlayForm(title, detail, reason =>
                            {
                                _aborted = true;
                                _abortReason = reason;
                                EmitEvent("user_abort", new Dictionary<string, object> { { "reason", reason } });
                                try { if (_form != null && !_form.IsDisposed) _form.BeginInvoke(new Action(() => _form.Close())); } catch { }
                            }, reason =>
                            {
                                EmitEvent("user_next", new Dictionary<string, object> { { "reason", reason } });
                            });
                            frm.Shown += (s, e) => ready.Set();
                            _form = frm;
                            ownForm = frm;
                            System.Windows.Forms.Application.Run(frm);
                        }
                        catch
                        {
                            ready.Set();
                        }
                        finally
                        {
                            // Only clear our own instance: a hide+show pair may already have installed
                            // a newer form, and nulling it here would make the next call report shown=false.
                            lock (Sync) { if (ReferenceEquals(_form, ownForm)) _form = null; }
                        }
                    });
                    _uiThread.IsBackground = true;
                    _uiThread.SetApartmentState(ApartmentState.STA);
                    _uiThread.Start();
                    ready.Wait(1500);
                    return new Dictionary<string, object> { { "shown", _form != null }, { "hotkey", "Ctrl+Alt+F12" } };
                }
            }

            public static Dictionary<string, object> Update(string title, string detail)
            {
                lock (Sync)
                {
                    if (_form != null && !_form.IsDisposed && _form.IsHandleCreated)
                    {
                        try { _form.BeginInvoke(new Action(() => _form.SetTexts(title, detail))); } catch { }
                        return new Dictionary<string, object> { { "updated", true }, { "aborted", _aborted } };
                    }
                    return new Dictionary<string, object> { { "updated", false }, { "aborted", _aborted } };
                }
            }

            public static Dictionary<string, object> Hide()
            {
                StatusOverlayForm form;
                lock (Sync)
                {
                    form = _form;
                }
                if (form != null && !form.IsDisposed && form.IsHandleCreated)
                {
                    try { form.BeginInvoke(new Action(() => form.Close())); } catch { }
                }
                // Bounded wait for the overlay thread to finish teardown so an immediate Show()
                // creates a fresh window instead of racing the previous close.
                var sw = Stopwatch.StartNew();
                while (sw.ElapsedMilliseconds < 800)
                {
                    lock (Sync)
                    {
                        if (_form == null || _form.IsDisposed) break;
                    }
                    Thread.Sleep(15);
                }
                return new Dictionary<string, object> { { "hidden", true } };
            }

            public static Dictionary<string, object> Status()
            {
                return new Dictionary<string, object>
                {
                    { "visible", _form != null && !_form.IsDisposed },
                    { "aborted", _aborted },
                    { "reason", _abortReason }
                };
            }
        }

        // =========================================================================
        // 10. Real-Time Click-Through Onboarding Guide Overlay (WS_EX_TRANSPARENT)
        // =========================================================================

        private sealed class GuideMarkerItem
        {
            public double X;
            public double Y;
            public double W;
            public double H;
            public string Step;
            public string Title;
            public string Instruction;
            public string Style;
        }

        private sealed class GuideOverlayForm : System.Windows.Forms.Form
        {
            private static readonly Color ChromaKey = Color.FromArgb(255, 1, 2, 3);
            private List<GuideMarkerItem> _markers = new List<GuideMarkerItem>();
            private string _banner = "";

            protected override bool ShowWithoutActivation { get { return true; } }

            protected override System.Windows.Forms.CreateParams CreateParams
            {
                get
                {
                    var cp = base.CreateParams;
                    cp.ExStyle |= WS_EX_TOOLWINDOW | WS_EX_TOPMOST | WS_EX_NOACTIVATE | WS_EX_LAYERED | WS_EX_TRANSPARENT;
                    return cp;
                }
            }

            public GuideOverlayForm(Rectangle bounds, List<GuideMarkerItem> markers, string banner)
            {
                FormBorderStyle = System.Windows.Forms.FormBorderStyle.None;
                StartPosition = System.Windows.Forms.FormStartPosition.Manual;
                TopMost = true;
                ShowInTaskbar = false;
                BackColor = ChromaKey;
                TransparencyKey = ChromaKey;
                DoubleBuffered = true;
                Bounds = bounds;
                _markers = markers ?? new List<GuideMarkerItem>();
                _banner = banner ?? "";
            }

            public void UpdateGuide(Rectangle bounds, List<GuideMarkerItem> markers, string banner)
            {
                if (Bounds != bounds) Bounds = bounds;
                _markers = markers ?? new List<GuideMarkerItem>();
                _banner = banner ?? "";
                Invalidate();
            }

            private static Color StyleColor(string style)
            {
                switch ((style ?? "action").ToLowerInvariant())
                {
                    case "warning": return Color.FromArgb(245, 158, 11);
                    case "ok": return Color.FromArgb(16, 185, 129);
                    case "focus": return Color.FromArgb(168, 85, 247);
                    default: return Color.FromArgb(56, 189, 248);
                }
            }

            protected override void OnPaint(System.Windows.Forms.PaintEventArgs e)
            {
                base.OnPaint(e);
                var g = e.Graphics;
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;

                int w = Math.Max(1, ClientSize.Width);
                int h = Math.Max(1, ClientSize.Height);

                using (var badgeFont = new Font("Segoe UI", 11f, FontStyle.Bold))
                using (var titleFont = new Font("Segoe UI", 10.5f, FontStyle.Bold))
                using (var descFont = new Font("Segoe UI", 9.5f))
                using (var whiteBrush = new SolidBrush(Color.White))
                using (var cardBg = new SolidBrush(Color.FromArgb(242, 15, 23, 42)))
                using (var mutedBrush = new SolidBrush(Color.FromArgb(203, 213, 225)))
                {
                    int idx = 0;
                    foreach (var m in _markers)
                    {
                        idx++;
                        float bx = (float)(m.X / 1000.0 * w);
                        float by = (float)(m.Y / 1000.0 * h);
                        float bw = Math.Max(18f, (float)(m.W / 1000.0 * w));
                        float bh = Math.Max(18f, (float)(m.H / 1000.0 * h));
                        Color accent = StyleColor(m.Style);

                        using (var outerPen = new Pen(Color.FromArgb(150, accent), 6f))
                        using (var innerPen = new Pen(accent, 2.5f))
                        using (var accentBrush = new SolidBrush(accent))
                        {
                            g.DrawRectangle(outerPen, bx - 3f, by - 3f, bw + 6f, bh + 6f);
                            g.DrawRectangle(innerPen, bx, by, bw, bh);

                            string stepTxt = string.IsNullOrEmpty(m.Step) ? idx.ToString() : m.Step;
                            SizeF badgeSz = g.MeasureString(stepTxt, badgeFont);
                            float badgeW = Math.Max(26f, badgeSz.Width + 10f);
                            float badgeH = Math.Max(24f, badgeSz.Height + 4f);
                            float badgeX = Math.Max(6f, Math.Min(w - badgeW - 6f, bx - 4f));
                            float badgeY = Math.Max(6f, by - badgeH - 6f);
                            g.FillRectangle(accentBrush, badgeX, badgeY, badgeW, badgeH);
                            g.DrawString(stepTxt, badgeFont, whiteBrush, badgeX + (badgeW - badgeSz.Width) / 2f, badgeY + 2f);

                            string ttl = m.Title ?? "";
                            string ins = m.Instruction ?? "";
                            if (!string.IsNullOrEmpty(ttl) || !string.IsNullOrEmpty(ins))
                            {
                                SizeF ttlSz = string.IsNullOrEmpty(ttl) ? SizeF.Empty : g.MeasureString(ttl, titleFont, 340);
                                SizeF insSz = string.IsNullOrEmpty(ins) ? SizeF.Empty : g.MeasureString(ins, descFont, 340);
                                float cardW = Math.Max(160f, Math.Min(360f, Math.Max(ttlSz.Width, insSz.Width) + 22f));
                                float cardH = (ttlSz.Height > 0 ? ttlSz.Height + 4f : 0f) + (insSz.Height > 0 ? insSz.Height + 4f : 0f) + 14f;
                                float cardX = Math.Max(8f, Math.Min(w - cardW - 8f, badgeX + badgeW + 6f));
                                float cardY = by + bh + 10f;
                                if (cardY + cardH > h - 72f) cardY = Math.Max(8f, by - cardH - 10f);

                                g.FillRectangle(cardBg, cardX, cardY, cardW, cardH);
                                g.DrawRectangle(innerPen, cardX, cardY, cardW, cardH);
                                float cy = cardY + 7f;
                                if (!string.IsNullOrEmpty(ttl))
                                {
                                    g.DrawString(ttl, titleFont, whiteBrush, new RectangleF(cardX + 10f, cy, cardW - 20f, ttlSz.Height + 4f));
                                    cy += ttlSz.Height + 3f;
                                }
                                if (!string.IsNullOrEmpty(ins))
                                {
                                    g.DrawString(ins, descFont, mutedBrush, new RectangleF(cardX + 10f, cy, cardW - 20f, insSz.Height + 4f));
                                }
                            }
                        }
                    }

                    if (!string.IsNullOrEmpty(_banner))
                    {
                        using (var bannerFont = new Font("Segoe UI", 11.5f, FontStyle.Bold))
                        using (var borderPen = new Pen(Color.FromArgb(56, 189, 248), 2f))
                        {
                            SizeF sz = g.MeasureString(_banner, bannerFont, Math.Max(300, w - 120));
                            float bw = Math.Min(w - 40f, sz.Width + 36f);
                            float bh = sz.Height + 18f;
                            float bx = (w - bw) / 2f;
                            float by = Math.Max(60f, h - bh - 36f);
                            g.FillRectangle(cardBg, bx, by, bw, bh);
                            g.DrawRectangle(borderPen, bx, by, bw, bh);
                            g.DrawString(_banner, bannerFont, whiteBrush, new RectangleF(bx + 18f, by + 9f, bw - 36f, bh - 12f));
                        }
                    }
                }
            }
        }

        private static class GuideOverlayManager
        {
            private static readonly object Sync = new object();
            private static GuideOverlayForm _form;
            private static int _markerCount;

            private static Rectangle ResolveTargetBounds(Dictionary<string, object> p)
            {
                long? winId = GetNullableLong(p, "windowId");
                if (winId.HasValue && IsWindow(new IntPtr(winId.Value)))
                {
                    RECT r;
                    if (TryGetWindowBounds(new IntPtr(winId.Value), out r) && r.Right > r.Left && r.Bottom > r.Top)
                    {
                        return new Rectangle(r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top);
                    }
                }
                var displays = EnumerateDisplays();
                long? dispId = GetNullableLong(p, "displayId");
                var chosen = dispId.HasValue
                    ? displays.FirstOrDefault(d => Convert.ToInt64(d["id"]) == dispId.Value)
                    : null;
                if (chosen == null) chosen = displays.FirstOrDefault(d => Convert.ToBoolean(d["isMain"])) ?? displays.FirstOrDefault();
                if (chosen != null)
                {
                    var b = chosen["bounds"] as Dictionary<string, object>;
                    return new Rectangle(
                        (int)Math.Round(Convert.ToDouble(b["x"])),
                        (int)Math.Round(Convert.ToDouble(b["y"])),
                        Math.Max(100, (int)Math.Round(Convert.ToDouble(b["width"]))),
                        Math.Max(100, (int)Math.Round(Convert.ToDouble(b["height"])))
                    );
                }
                return System.Windows.Forms.Screen.PrimaryScreen.Bounds;
            }

            private static List<GuideMarkerItem> ParseMarkers(Dictionary<string, object> p)
            {
                var list = new List<GuideMarkerItem>();
                object raw;
                if (!p.TryGetValue("markers", out raw) || raw == null) return list;
                var items = raw as System.Collections.IEnumerable;
                if (items == null || raw is string) return list;
                foreach (var obj in items)
                {
                    var d = obj as Dictionary<string, object>;
                    if (d == null) continue;
                    var box = d.ContainsKey("box") ? d["box"] as Dictionary<string, object> : null;
                    if (box == null) continue;
                    list.Add(new GuideMarkerItem
                    {
                        X = Math.Max(0, Math.Min(1000, GetDouble(box, "x", 0))),
                        Y = Math.Max(0, Math.Min(1000, GetDouble(box, "y", 0))),
                        W = Math.Max(4, Math.Min(1000, GetDouble(box, "width", 80))),
                        H = Math.Max(4, Math.Min(1000, GetDouble(box, "height", 40))),
                        Step = SafeTrim(GetString(d, "step")),
                        Title = SafeTrim(GetString(d, "title")),
                        Instruction = SafeTrim(GetString(d, "instruction")),
                        Style = SafeTrim(GetString(d, "style")) ?? "action"
                    });
                }
                return list;
            }

            public static Dictionary<string, object> Show(Dictionary<string, object> p)
            {
                if (!IsInteractiveDesktopAccessible())
                {
                    return new Dictionary<string, object> { { "shown", false }, { "reason", "desktop_unavailable" } };
                }
                var bounds = ResolveTargetBounds(p);
                var markers = ParseMarkers(p);
                string banner = SafeTrim(GetString(p, "banner")) ?? "";
                lock (Sync)
                {
                    _markerCount = markers.Count;
                    if (_form != null && !_form.IsDisposed && _form.IsHandleCreated)
                    {
                        try { _form.BeginInvoke(new Action(() => _form.UpdateGuide(bounds, markers, banner))); } catch { }
                        return new Dictionary<string, object> { { "shown", true }, { "markerCount", _markerCount } };
                    }
                }
                // Create the form outside the lock: the worker thread must acquire Sync to publish
                // _form before Shown fires, so waiting while holding Sync would deadlock for the
                // full timeout and make the first guide appear one frame late.
                var ready = new ManualResetEventSlim(false);
                var t = new Thread(() =>
                {
                    GuideOverlayForm localFrm = null;
                    try
                    {
                        localFrm = new GuideOverlayForm(bounds, markers, banner);
                        localFrm.Shown += (s, e) => ready.Set();
                        lock (Sync) { _form = localFrm; }
                        System.Windows.Forms.Application.Run(localFrm);
                    }
                    catch
                    {
                        ready.Set();
                    }
                    finally
                    {
                        lock (Sync)
                        {
                            if (object.ReferenceEquals(_form, localFrm)) _form = null;
                        }
                    }
                });
                t.IsBackground = true;
                t.SetApartmentState(ApartmentState.STA);
                t.Start();
                ready.Wait(3000);
                lock (Sync)
                {
                    return new Dictionary<string, object> { { "shown", _form != null && !_form.IsDisposed }, { "markerCount", _markerCount } };
                }
            }

            public static Dictionary<string, object> Clear()
            {
                GuideOverlayForm target;
                lock (Sync)
                {
                    target = _form;
                    _markerCount = 0;
                }
                if (target != null && !target.IsDisposed && target.IsHandleCreated)
                {
                    var closed = new ManualResetEventSlim(false);
                    try
                    {
                        target.FormClosed += (s, e) => closed.Set();
                        target.BeginInvoke(new Action(() => target.Close()));
                        closed.Wait(800);
                    }
                    catch { }
                }
                return new Dictionary<string, object> { { "cleared", true } };
            }

            public static Dictionary<string, object> Status()
            {
                lock (Sync)
                {
                    return new Dictionary<string, object>
                    {
                        { "visible", _form != null && !_form.IsDisposed },
                        { "markerCount", _markerCount }
                    };
                }
            }
        }
    }
}
