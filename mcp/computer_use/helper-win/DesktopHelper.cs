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

        private static readonly Dictionary<string, AutomationElement> A11yCache = new Dictionary<string, AutomationElement>();

        private static readonly string[] SensitiveProcessNames = new[]
        {
            "consent", "credentialuibroker", "lockapp", "logonui", "secinit",
            "1password", "keepass", "keepassxc", "bitwarden", "lastpass", "dashlane", "enpass"
        };

        private static readonly string[] SensitiveTitleKeywords = new[]
        {
            "user account control", "用户帐户控制", "windows security", "windows 安全",
            "credential", "凭据", "enter password", "输入密码", "unlock vault", "解锁"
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

                Console.WriteLine(Json.Serialize(response));
                Console.Out.Flush();
            }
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
                if (mode == "window" && targetHwnd != IntPtr.Zero && region == null && (!compositeWindow || !isForeground))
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
                                if (!string.IsNullOrEmpty(val)) node["value"] = Truncate(val, 120);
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
            throw new HelperException("A11Y_ACTION_UNSUPPORTED", "Element does not support ValuePattern.");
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
            SetForegroundWindow(hwnd);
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

        private static void SendKeyEvent(ushort vk, bool keyUp)
        {
            uint flags = keyUp ? KEYEVENTF_KEYUP : 0;
            if (IsExtendedKey(vk)) flags |= KEYEVENTF_EXTENDEDKEY;
            var inp = KeyInput(vk, 0, flags);
            SendInput(1, new[] { inp }, Marshal.SizeOf(typeof(INPUT)));
        }

        private static void SendKeyTap(ushort vk)
        {
            SendKeyEvent(vk, false);
            SendKeyEvent(vk, true);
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
        private const int SW_RESTORE = 9;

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
        [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hWnd);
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
        [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);
        [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);
        [DllImport("shcore.dll")] private static extern int GetDpiForMonitor(IntPtr hmonitor, int dpiType, out uint dpiX, out uint dpiY);
    }
}
