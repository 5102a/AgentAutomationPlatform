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
    internal static partial class Program
    {
        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer
        {
            MaxJsonLength = 64 * 1024 * 1024
        };

        private static readonly object StdoutLock = new object();
        private sealed class A11yCacheBucket
        {
            public long Generation;
            public long WindowId;
            public Dictionary<string, AutomationElement> Elements;
        }

        private static readonly Dictionary<long, A11yCacheBucket> A11yCacheByWindow = new Dictionary<long, A11yCacheBucket>();
        private static readonly LinkedList<long> A11yCacheOrder = new LinkedList<long>();
        private static long LastA11yWindowId = 0;
        private static long GlobalA11yGeneration = 0;
        private static readonly object TaskStateLock = new object();
        private static string ActiveTaskId = null;
        private static volatile bool TaskRevoked = false;
        private static string TaskRevokedReason = null;

        private static long StoreA11yCache(long windowId, Dictionary<string, AutomationElement> map)
        {
            long generation = Interlocked.Increment(ref GlobalA11yGeneration);
            A11yCacheByWindow[windowId] = new A11yCacheBucket
            {
                Generation = generation,
                WindowId = windowId,
                Elements = map
            };
            A11yCacheOrder.Remove(windowId);
            A11yCacheOrder.AddLast(windowId);
            while (A11yCacheOrder.Count > 16)
            {
                long oldest = A11yCacheOrder.First.Value;
                A11yCacheOrder.RemoveFirst();
                A11yCacheByWindow.Remove(oldest);
            }
            LastA11yWindowId = windowId;
            return generation;
        }

        private static AutomationElement ResolveCachedA11yElement(long? windowId, string eid, long? expectedGeneration, out string rejectCode, out string rejectReason)
        {
            rejectCode = null;
            rejectReason = null;
            if (string.IsNullOrEmpty(eid))
            {
                rejectCode = "A11Y_ELEMENT_NOT_FOUND";
                rejectReason = "Accessibility element ID is required.";
                return null;
            }
            A11yCacheBucket bucket = null;
            if (windowId.HasValue)
            {
                // Explicit windowId must never cross-resolve against another window's cache.
                if (!A11yCacheByWindow.TryGetValue(windowId.Value, out bucket))
                {
                    rejectCode = "A11Y_ELEMENT_NOT_FOUND";
                    rejectReason = "No cached accessibility tree for windowId " + windowId.Value + ".";
                    return null;
                }
            }
            else if (LastA11yWindowId == 0 || !A11yCacheByWindow.TryGetValue(LastA11yWindowId, out bucket))
            {
                rejectCode = "A11Y_ELEMENT_NOT_FOUND";
                rejectReason = "No cached accessibility tree is available.";
                return null;
            }
            AutomationElement el;
            if (bucket == null || bucket.Elements == null || !bucket.Elements.TryGetValue(eid, out el))
            {
                rejectCode = "A11Y_ELEMENT_NOT_FOUND";
                rejectReason = "Cached accessibility element not found: " + eid;
                return null;
            }
            if (expectedGeneration.HasValue && expectedGeneration.Value != bucket.Generation)
            {
                rejectCode = "A11Y_TARGET_STALE";
                rejectReason = "Accessibility tree generation mismatch (expected " + expectedGeneration.Value + ", current " + bucket.Generation + ").";
                return null;
            }
            return el;
        }

        private static Dictionary<string, object> HandleTaskBegin(Dictionary<string, object> p)
        {
            string requestedTaskId = GetString(p, "taskId");
            if (string.IsNullOrEmpty(requestedTaskId))
            {
                requestedTaskId = Guid.NewGuid().ToString("N");
            }
            lock (TaskStateLock)
            {
                ActiveTaskId = requestedTaskId;
                TaskRevoked = false;
                TaskRevokedByHuman = false;
                TaskRevokedReason = null;
            }
            ResetActionInterruptIfOpen();
            SafetyMonitorStart(requestedTaskId, GetBool(p, "safetyMonitor", false));
            return new Dictionary<string, object>
            {
                { "taskId", requestedTaskId },
                { "active", true },
                { "revoked", false }
            };
        }

        private static Dictionary<string, object> HandleTaskRevoke(Dictionary<string, object> p)
        {
            string requestedTaskId = GetString(p, "taskId");
            string reason = GetString(p, "reason") ?? "revoked";
            bool humanTakeover = GetBool(p, "humanTakeover", false) || reason.IndexOf("human", StringComparison.OrdinalIgnoreCase) >= 0;
            string resolvedTaskId;
            bool revokedNow = false;
            lock (TaskStateLock)
            {
                resolvedTaskId = ActiveTaskId;
                if (string.IsNullOrEmpty(requestedTaskId) || string.IsNullOrEmpty(ActiveTaskId) || requestedTaskId == ActiveTaskId)
                {
                    TaskRevoked = true;
                    if (humanTakeover) TaskRevokedByHuman = true;
                    TaskRevokedReason = reason;
                    revokedNow = true;
                }
            }
            if (revokedNow)
            {
                SafetyMonitorStop();
                SignalActionInterrupt("revoke:" + reason);
            }
            return new Dictionary<string, object>
            {
                { "taskId", resolvedTaskId ?? requestedTaskId },
                { "revoked", TaskRevoked },
                { "reason", TaskRevokedReason }
            };
        }

        private static Dictionary<string, object> HandleTaskEnd(Dictionary<string, object> p)
        {
            string requestedTaskId = GetString(p, "taskId");
            bool wasRevoked;
            lock (TaskStateLock)
            {
                if (string.IsNullOrEmpty(requestedTaskId) || requestedTaskId == ActiveTaskId)
                {
                    ActiveTaskId = null;
                }
                wasRevoked = TaskRevoked;
            }
            SafetyMonitorStop();
            return new Dictionary<string, object>
            {
                { "ended", true },
                { "revoked", wasRevoked }
            };
        }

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
            "user account control", "用户帐户控制", "用户账户控制", "windows security", "windows 安全",
            "windows credential", "unlock vault", "解锁保管库",
            "password manager", "1password", "bitwarden", "keepass", "master password"
        };

        private static readonly ManualResetEventSlim ActionInterrupt = new ManualResetEventSlim(false);
        private static readonly object StdinQueueLock = new object();
        private static readonly Queue<string> StdinQueue = new Queue<string>();
        private static volatile bool StdinClosed = false;

        private static void SignalActionInterrupt(string reason)
        {
            if (!string.IsNullOrEmpty(reason)
                && (reason == "stdin_eof" || reason.StartsWith("abort:") || reason.StartsWith("revoke:")))
            {
                lock (TaskStateLock)
                {
                    TaskRevoked = true;
                    TaskRevokedReason = reason;
                }
            }
            ActionInterrupt.Set();
            SignalVisualWaitInterrupt(reason);
        }

        private static void ResetActionInterruptIfOpen()
        {
            if (!StdinClosed && !TaskRevoked) ActionInterrupt.Reset();
        }

        [STAThread]
        private static int Main(string[] args)
        {
            EnableDpiAwareness();
            EnsureMtaWorkerStarted();
            Console.InputEncoding = new UTF8Encoding(false);
            Console.OutputEncoding = new UTF8Encoding(false);

            var readerThread = new Thread(() =>
            {
                try
                {
                    string rawLine;
                    while ((rawLine = Console.ReadLine()) != null)
                    {
                        string t = rawLine.Trim();
                        if (t.Length == 0) continue;
                        if (t.Contains("\"cancel\"") && t.Contains("\"method\""))
                        {
                            try
                            {
                                var cancelObj = Json.DeserializeObject(t) as Dictionary<string, object>;
                                if (cancelObj != null && string.Equals(GetString(cancelObj, "method"), "cancel", StringComparison.Ordinal))
                                {
                                    SignalActionInterrupt("rpc_cancel");
                                    continue;
                                }
                            }
                            catch { }
                        }
                        lock (StdinQueueLock)
                        {
                            StdinQueue.Enqueue(t);
                            Monitor.Pulse(StdinQueueLock);
                        }
                    }
                }
                catch { }
                finally
                {
                    StdinClosed = true;
                    SignalActionInterrupt("stdin_eof");
                    lock (StdinQueueLock)
                    {
                        Monitor.PulseAll(StdinQueueLock);
                    }
                }
            });
            readerThread.IsBackground = true;
            readerThread.Start();

            while (true)
            {
                string trimmed;
                lock (StdinQueueLock)
                {
                    while (StdinQueue.Count == 0 && !StdinClosed)
                    {
                        Monitor.Wait(StdinQueueLock);
                    }
                    if (StdinQueue.Count == 0 && StdinClosed) break;
                    trimmed = StdinQueue.Dequeue();
                }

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
            SafetyMonitorStop();
            StopMtaA11yWorker();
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
                    case "observe_fused":
                        result = HandleObserveFused(p);
                        break;
                    case "pulse_baseline":
                        result = HandlePulseBaseline(p);
                        break;
                    case "pulse_burst":
                        result = HandlePulseBurst(p);
                        break;
                    case "perform_action":
                        result = HandlePerformAction(p);
                        break;
                    case "task_begin":
                        result = HandleTaskBegin(p);
                        break;
                    case "task_revoke":
                        result = HandleTaskRevoke(p);
                        break;
                    case "task_end":
                        result = HandleTaskEnd(p);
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
                { "hints", hints },
                { "capabilities", new Dictionary<string, object>
                    {
                        { "generationLock", true },
                        { "taskRevocation", true },
                        { "uipiGuard", true },
                        { "a11yCache", true },
                        { "observeFused", true },
                        { "safetyMonitor", true },
                        { "actionBurst", true },
                        { "mtaA11y", true },
                        { "backgroundRoiDirect", true }
                    }
                }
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
            var pidNameCache = new Dictionary<int, string>();
            string focusedApp = null;
            object focusedPid = null;
            object focusedWindowId = null;

            EnumWindows((IntPtr hwnd, IntPtr lParam) =>
            {
                if (!IsWindowVisible(hwnd)) return true;
                if (IsWindowCloaked(hwnd)) return true;

                int style = GetWindowLong(hwnd, GWL_EXSTYLE);
                IntPtr owner = GetWindow(hwnd, GW_OWNER);
                if ((style & WS_EX_TOOLWINDOW) != 0 && (hwnd != foreground || owner == IntPtr.Zero)) return true;

                RECT rect;
                if (!TryGetWindowBounds(hwnd, out rect)) return true;
                int w = rect.Right - rect.Left;
                int h = rect.Bottom - rect.Top;
                if (w < 20 || h < 20) return true;

                string title = GetWindowTitle(hwnd);
                uint pidVal;
                GetWindowThreadProcessId(hwnd, out pidVal);
                int pid = (int)pidVal;
                string appName;
                if (!pidNameCache.TryGetValue(pid, out appName))
                {
                    appName = GetProcessNameSafe(pid);
                    pidNameCache[pid] = appName;
                }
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
                if (owner != IntPtr.Zero) entry["ownerWindowId"] = (ulong)owner.ToInt64();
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
            if (pid > 0)
            {
                IntPtr hProcess = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, (uint)pid);
                if (hProcess != IntPtr.Zero)
                {
                    try
                    {
                        var sb = new StringBuilder(512);
                        int size = sb.Capacity;
                        if (QueryFullProcessImageName(hProcess, 0, sb, ref size) && size > 0)
                        {
                            return Path.GetFileNameWithoutExtension(sb.ToString(0, size)) ?? "";
                        }
                    }
                    catch { }
                    finally
                    {
                        CloseHandle(hProcess);
                    }
                }
            }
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

    }
}
