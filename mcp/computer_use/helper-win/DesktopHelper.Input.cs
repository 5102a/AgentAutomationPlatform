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
        // =========================================================================
        // 5. Actions (SendInput + UIAutomation Background Patterns)
        // =========================================================================

        private static volatile bool CurrentActionIsRestore = false;

        private static Dictionary<string, object> HandlePerformAction(Dictionary<string, object> p)
        {
            string action = GetString(p, "action") ?? "";
            bool isRestore = GetBool(p, "isRestore", false);
            if (TaskRevokedByHuman)
            {
                throw new HelperException("TASK_REVOKED", "Task was revoked by human takeover (" + (TaskRevokedReason ?? "human") + "); refusing action: " + action);
            }
            if (TaskRevoked && !isRestore)
            {
                throw new HelperException("TASK_REVOKED", "Task has been revoked (" + (TaskRevokedReason ?? "aborted") + "); refusing action: " + action);
            }
            bool restoreCursor = GetBool(p, "restoreCursor", false);
            POINT prevCursor;
            GetCursorPos(out prevCursor);
            string note = null;
            CurrentActionIsRestore = isRestore;
            try
            {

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
                        ClearExpectedCursor();
                        break;
                    }
                case "drag":
                    {
                        double x = RequireDouble(p, "x");
                        double y = RequireDouble(p, "y");
                        double ex = RequireDouble(p, "endX");
                        double ey = RequireDouble(p, "endY");
                        int duration = Math.Max(80, Math.Min(5000, GetInt(p, "durationMs", 250)));
                        ResetActionInterruptIfOpen();
                        MoveMouseAbsolute(x, y);
                        SendMouseButton(MOUSEEVENTF_LEFTDOWN);
                        try
                        {
                            int steps = Math.Max(8, duration / 16);
                            for (int i = 1; i <= steps; i++)
                            {
                                if (ActionInterrupt.IsSet) break;
                                double t = (double)i / steps;
                                MoveMouseAbsolute(x + (ex - x) * t, y + (ey - y) * t);
                                if (ActionInterrupt.Wait(Math.Max(5, duration / steps))) break;
                            }
                        }
                        finally
                        {
                            try { SendMouseButton(MOUSEEVENTF_LEFTUP); } catch { }
                        }
                        if (restoreCursor) MoveMouseAbsolute(prevCursor.X, prevCursor.Y);
                        ClearExpectedCursor();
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
                        // 契约约定正 deltaY 向下滚动（像素），而 Win32 MOUSEEVENTF_WHEEL 负值向下、正值向上；
                        // 水平滚轮 MOUSEEVENTF_HWHEEL 正值向右、负值向左。按 ~40px/格 规范换算并限幅防爆炸。
                        if (dy != 0) SendMouseWheel(MOUSEEVENTF_WHEEL, NormalizeWheelDelta(dy, true));
                        if (dx != 0) SendMouseWheel(MOUSEEVENTF_HWHEEL, NormalizeWheelDelta(dx, false));
                        if (restoreCursor) MoveMouseAbsolute(prevCursor.X, prevCursor.Y);
                        ClearExpectedCursor();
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
                        var pressed = new List<ushort>(vks.Count);
                        try
                        {
                            foreach (ushort vk in vks)
                            {
                                SendKeyEvent(vk, false);
                                pressed.Add(vk);
                            }
                        }
                        finally
                        {
                            for (int i = pressed.Count - 1; i >= 0; i--) SendKeyEvent(pressed[i], true);
                        }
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
                        string rejectCode;
                        string rejectReason;
                        var targetEl = ResolveCachedA11yElement(GetNullableLong(p, "windowId"), eid, GetNullableLong(p, "generation"), out rejectCode, out rejectReason);
                        if (targetEl == null)
                        {
                            throw new HelperException(rejectCode ?? "A11Y_ELEMENT_NOT_FOUND", rejectReason ?? ("Cached accessibility element not found: " + eid));
                        }
                        note = PerformAxPress(targetEl);
                        break;
                    }
                case "ax_set_value":
                    {
                        string eid = GetString(p, "elementId");
                        string text = GetString(p, "text") ?? "";
                        string rejectCode;
                        string rejectReason;
                        var targetEl = ResolveCachedA11yElement(GetNullableLong(p, "windowId"), eid, GetNullableLong(p, "generation"), out rejectCode, out rejectReason);
                        if (targetEl == null)
                        {
                            throw new HelperException(rejectCode ?? "A11Y_ELEMENT_NOT_FOUND", rejectReason ?? ("Cached accessibility element not found: " + eid));
                        }
                        note = PerformAxSetValue(targetEl, text);
                        break;
                    }
                case "ax_expand":
                case "ax_collapse":
                    {
                        string eid = GetString(p, "elementId");
                        string rejectCode;
                        string rejectReason;
                        var targetEl = ResolveCachedA11yElement(GetNullableLong(p, "windowId"), eid, GetNullableLong(p, "generation"), out rejectCode, out rejectReason);
                        if (targetEl == null)
                        {
                            throw new HelperException(rejectCode ?? "A11Y_ELEMENT_NOT_FOUND", rejectReason ?? ("Cached accessibility element not found: " + eid));
                        }
                        note = PerformAxExpandCollapse(targetEl, action == "ax_expand");
                        break;
                    }
                case "ax_toggle":
                    {
                        string eid = GetString(p, "elementId");
                        string targetState = GetString(p, "targetState");
                        string rejectCode;
                        string rejectReason;
                        var targetEl = ResolveCachedA11yElement(GetNullableLong(p, "windowId"), eid, GetNullableLong(p, "generation"), out rejectCode, out rejectReason);
                        if (targetEl == null)
                        {
                            throw new HelperException(rejectCode ?? "A11Y_ELEMENT_NOT_FOUND", rejectReason ?? ("Cached accessibility element not found: " + eid));
                        }
                        note = PerformAxToggle(targetEl, targetState);
                        break;
                    }
                case "ax_select":
                    {
                        string eid = GetString(p, "elementId");
                        string rejectCode;
                        string rejectReason;
                        var targetEl = ResolveCachedA11yElement(GetNullableLong(p, "windowId"), eid, GetNullableLong(p, "generation"), out rejectCode, out rejectReason);
                        if (targetEl == null)
                        {
                            throw new HelperException(rejectCode ?? "A11Y_ELEMENT_NOT_FOUND", rejectReason ?? ("Cached accessibility element not found: " + eid));
                        }
                        note = PerformAxSelect(targetEl);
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
                        DispatchSendInput(new[] { rel });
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

                        ResetActionInterruptIfOpen();
                        MoveMouseAbsolute(pts[0].X, pts[0].Y);
                        if (ActionInterrupt.Wait(15)) break;
                        SendMouseButton(downFlag);
                        try
                        {
                            bool aborted = false;
                            for (int s = 0; s < segCount && !aborted; s++)
                            {
                                var a = pts[s];
                                var b = pts[s + 1];
                                int subSteps = Math.Max(2, segDuration / 12);
                                for (int i = 1; i <= subSteps; i++)
                                {
                                    if (ActionInterrupt.IsSet) { aborted = true; break; }
                                    double t = (double)i / subSteps;
                                    MoveMouseAbsolute(a.X + (b.X - a.X) * t, a.Y + (b.Y - a.Y) * t);
                                    if (ActionInterrupt.Wait(Math.Max(4, segDuration / subSteps))) { aborted = true; break; }
                                }
                            }
                        }
                        finally
                        {
                            try { SendMouseButton(upFlag); } catch { }
                        }
                        if (restoreCursor) MoveMouseAbsolute(prevCursor.X, prevCursor.Y);
                        ClearExpectedCursor();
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
                        ResetActionInterruptIfOpen();
                        ushort vk = MapVirtualKey(key);
                        SendKeyEvent(vk, false, scan);
                        try { ActionInterrupt.Wait(holdMs); }
                        finally { try { SendKeyEvent(vk, true, scan); } catch { } }
                        note = "held:" + holdMs + "ms";
                        break;
                    }
                case "show_desktop":
                    {
                        SendKeyEvent(0x5B, false, false); // LWIN
                        try
                        {
                            SendKeyEvent(0x44, false, false); // D
                        }
                        finally
                        {
                            try { SendKeyEvent(0x44, true, false); } catch { }
                            try { SendKeyEvent(0x5B, true, false); } catch { }
                        }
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
            }
            finally
            {
                CurrentActionIsRestore = false;
            }
            if (TaskRevokedByHuman)
            {
                throw new HelperException("TASK_REVOKED", "Task was revoked by human takeover; refusing post-action response.");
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
                return PerformAxToggle(el, null);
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

        private static string PerformAxExpandCollapse(AutomationElement el, bool expand)
        {
            object pat;
            if (!el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pat))
            {
                throw new HelperException("A11Y_ACTION_UNSUPPORTED", "Element does not support ExpandCollapsePattern.");
            }
            var ec = (ExpandCollapsePattern)pat;
            var cur = ec.Current.ExpandCollapseState;
            if (cur == ExpandCollapseState.LeafNode)
            {
                throw new HelperException("A11Y_ACTION_UNSUPPORTED", "Element is a leaf node and cannot be expanded or collapsed.");
            }
            if (expand)
            {
                if (cur == ExpandCollapseState.Expanded) return "uia:ExpandCollapsePattern:already_expanded";
                ec.Expand();
                return "uia:ExpandCollapsePattern:expanded";
            }
            if (cur == ExpandCollapseState.Collapsed) return "uia:ExpandCollapsePattern:already_collapsed";
            ec.Collapse();
            return "uia:ExpandCollapsePattern:collapsed";
        }

        private static string PerformAxToggle(AutomationElement el, string targetState)
        {
            object pat = null;
            AutomationElement toggleEl = el;
            if (!toggleEl.TryGetCurrentPattern(TogglePattern.Pattern, out pat))
            {
                try
                {
                    var childCheck = toggleEl.FindFirst(TreeScope.Children, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.CheckBox));
                    if (childCheck != null && childCheck.TryGetCurrentPattern(TogglePattern.Pattern, out pat))
                    {
                        toggleEl = childCheck;
                    }
                }
                catch { pat = null; }
            }
            if (pat == null)
            {
                throw new HelperException("A11Y_ACTION_UNSUPPORTED", "Element does not support TogglePattern.");
            }
            var tp = (TogglePattern)pat;
            var beforeState = tp.Current.ToggleState;
            string desired = string.IsNullOrEmpty(targetState) ? null : targetState.Trim().ToLowerInvariant();
            if (desired == "on" || desired == "off")
            {
                bool isOn = beforeState == ToggleState.On;
                if ((desired == "on" && isOn) || (desired == "off" && beforeState == ToggleState.Off))
                {
                    return "uia:TogglePattern:already_" + desired;
                }
            }
            bool preSelected = false;
            try
            {
                var preCt = el.Current.ControlType;
                if (preCt == ControlType.ListItem || preCt == ControlType.TreeItem)
                {
                    object preSelPat;
                    if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out preSelPat))
                    {
                        ((SelectionItemPattern)preSelPat).Select();
                        Thread.Sleep(15);
                        preSelected = true;
                    }
                }
            }
            catch { }
            tp.Toggle();
            var afterState = tp.Current.ToggleState;
            if (afterState == beforeState)
            {
                Thread.Sleep(15);
                afterState = tp.Current.ToggleState;
            }
            if (afterState == beforeState && !preSelected)
            {
                try
                {
                    object selPat;
                    if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out selPat))
                    {
                        ((SelectionItemPattern)selPat).Select();
                        Thread.Sleep(15);
                        tp.Toggle();
                        Thread.Sleep(15);
                        afterState = tp.Current.ToggleState;
                    }
                }
                catch { }
            }
            if (afterState == beforeState)
            {
                try
                {
                    object invPat;
                    if (toggleEl.TryGetCurrentPattern(InvokePattern.Pattern, out invPat))
                    {
                        ((InvokePattern)invPat).Invoke();
                        Thread.Sleep(15);
                        afterState = tp.Current.ToggleState;
                    }
                }
                catch { }
            }
            if (afterState == beforeState)
            {
                try
                {
                    object selPat;
                    bool hasSel = el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out selPat);
                    var ct = el.Current.ControlType;
                    if (hasSel || ct == ControlType.ListItem || ct == ControlType.TreeItem)
                    {
                        if (hasSel) ((SelectionItemPattern)selPat).Select();
                        IntPtr hostHwnd = IntPtr.Zero;
                        AutomationElement cur = el;
                        for (int hop = 0; hop < 6 && cur != null; hop++)
                        {
                            int h = 0;
                            try { h = cur.Current.NativeWindowHandle; } catch { h = 0; }
                            if (h != 0)
                            {
                                hostHwnd = new IntPtr(h);
                                break;
                            }
                            cur = TreeWalker.RawViewWalker.GetParent(cur);
                        }
                        if (hostHwnd != IntPtr.Zero)
                        {
                            PostMessage(hostHwnd, WM_KEYDOWN, (IntPtr)VK_SPACE, IntPtr.Zero);
                            PostMessage(hostHwnd, WM_KEYUP, (IntPtr)VK_SPACE, IntPtr.Zero);
                            Thread.Sleep(25);
                            afterState = tp.Current.ToggleState;
                        }
                    }
                }
                catch { }
            }
            if (afterState == beforeState)
            {
                throw new HelperException("A11Y_ACTION_UNSUPPORTED", "TogglePattern.Toggle() did not change ToggleState.");
            }
            string beforeStr = beforeState == ToggleState.On ? "on" : (beforeState == ToggleState.Off ? "off" : "indeterminate");
            string afterStr = afterState == ToggleState.On ? "on" : (afterState == ToggleState.Off ? "off" : "indeterminate");
            return "uia:TogglePattern:toggled:" + beforeStr + "->" + afterStr;
        }

        private static string PerformAxSelect(AutomationElement el)
        {
            object pat;
            if (!el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pat))
            {
                throw new HelperException("A11Y_ACTION_UNSUPPORTED", "Element does not support SelectionItemPattern.");
            }
            var sp = (SelectionItemPattern)pat;
            if (sp.Current.IsSelected) return "uia:SelectionItemPattern:already_selected";
            sp.Select();
            return "uia:SelectionItemPattern:selected";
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
                if (needle.EndsWith(".exe")) needle = needle.Substring(0, needle.Length - 4).Trim();
                IntPtr exact = IntPtr.Zero;
                IntPtr partial = IntPtr.Zero;
                bool allowPartial = needle.Length >= 3 || needle.Any(c => c >= '\u4e00' && c <= '\u9fff');
                EnumWindows((IntPtr hwnd, IntPtr lParam) =>
                {
                    if (!IsWindowVisible(hwnd)) return true;
                    uint p;
                    GetWindowThreadProcessId(hwnd, out p);
                    string proc = GetProcessNameSafe((int)p).ToLowerInvariant();
                    string title = GetWindowTitle(hwnd).ToLowerInvariant();
                    if (proc == needle) { exact = hwnd; return false; }
                    if (partial == IntPtr.Zero && allowPartial && (proc.Contains(needle) || title.Contains(needle))) { partial = hwnd; }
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

        private static bool IsProcessElevated(uint pid)
        {
            if (pid == 0) return false;
            IntPtr hProcess = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (hProcess == IntPtr.Zero)
            {
                // Access denied when opening a process token on Windows typically indicates
                // a higher-integrity / elevated / protected process under UIPI.
                return Marshal.GetLastWin32Error() == ERROR_ACCESS_DENIED;
            }
            try
            {
                IntPtr hToken;
                if (!OpenProcessToken(hProcess, TOKEN_QUERY, out hToken))
                {
                    return Marshal.GetLastWin32Error() == ERROR_ACCESS_DENIED;
                }
                try
                {
                    uint elevation = 0;
                    uint retLen = 0;
                    if (GetTokenInformation(hToken, TokenElevation, out elevation, (uint)Marshal.SizeOf(typeof(uint)), out retLen))
                    {
                        return elevation != 0;
                    }
                    return false;
                }
                finally
                {
                    CloseHandle(hToken);
                }
            }
            finally
            {
                CloseHandle(hProcess);
            }
        }

        private static string TryGetProcessName(uint pid)
        {
            if (pid == 0) return "unknown";
            try
            {
                using (var proc = Process.GetProcessById((int)pid))
                {
                    return proc.ProcessName ?? "unknown";
                }
            }
            catch
            {
                return "pid:" + pid;
            }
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

            if (GetForegroundWindow() != hwnd)
            {
                IntPtr curFg = GetForegroundWindow();
                uint curFgPid = 0;
                if (curFg != IntPtr.Zero) GetWindowThreadProcessId(curFg, out curFgPid);
                if (curFgPid != 0 && IsProcessElevated(curFgPid))
                {
                    string procName = TryGetProcessName(curFgPid);
                    throw new HelperException(
                        "FOREGROUND_LOCKED_BY_ELEVATED_WINDOW",
                        "Foreground is held by elevated process '" + procName + "' (pid=" + curFgPid + "); Windows UIPI prevents non-elevated focus switch."
                    );
                }
            }
        }

        // =========================================================================
        // 6. SendInput Helpers (Multi-Monitor Virtual Desktop + Unicode + VK Map)
        // =========================================================================

        private static void DispatchSendInput(INPUT[] inputs)
        {
            if (inputs == null || inputs.Length == 0) return;
            uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
            if (sent < (uint)inputs.Length)
            {
                int err = Marshal.GetLastWin32Error();
                if (err == ERROR_ACCESS_DENIED)
                {
                    throw new HelperException("FOREGROUND_LOCKED_BY_ELEVATED_WINDOW", "Windows UIPI blocked SendInput (ERROR_ACCESS_DENIED) because foreground is held by an elevated window.");
                }
                IntPtr curFg = GetForegroundWindow();
                uint curFgPid = 0;
                if (curFg != IntPtr.Zero) GetWindowThreadProcessId(curFg, out curFgPid);
                if (curFgPid != 0 && IsProcessElevated(curFgPid))
                {
                    string procName = TryGetProcessName(curFgPid);
                    throw new HelperException("FOREGROUND_LOCKED_BY_ELEVATED_WINDOW", "Windows UIPI blocked SendInput (" + sent + "/" + inputs.Length + ") while foreground is held by elevated process '" + procName + "'.");
                }
                throw new HelperException("SEND_INPUT_BLOCKED", "Windows SendInput injected only " + sent + " of " + inputs.Length + " event(s) (win32=" + err + ").");
            }
        }

        private static void MoveMouseAbsolute(double x, double y)
        {
            RecordExpectedCursor(x, y, CurrentActionIsRestore);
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
            DispatchSendInput(new[] { input });
        }

        private static void SendMouseButton(uint flag)
        {
            var input = new INPUT
            {
                type = INPUT_MOUSE,
                U = new InputUnion { mi = new MOUSEINPUT { dwFlags = flag } }
            };
            DispatchSendInput(new[] { input });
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

        private static int NormalizeWheelDelta(int pixelDelta, bool invertSign)
        {
            if (pixelDelta == 0) return 0;
            int notches = Math.Max(1, Math.Min(50, (int)Math.Round(Math.Abs((double)pixelDelta) / 40.0)));
            int sign = invertSign ? -Math.Sign(pixelDelta) : Math.Sign(pixelDelta);
            return sign * notches * 120;
        }

        private static void SendMouseWheel(uint flag, int delta)
        {
            var input = new INPUT
            {
                type = INPUT_MOUSE,
                U = new InputUnion { mi = new MOUSEINPUT { mouseData = unchecked((uint)delta), dwFlags = flag } }
            };
            DispatchSendInput(new[] { input });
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
            const int ChunkInputs = 128; // 64 chars * 2 events per chunk prevents SendInput queue overflow on long strings
            var inputs = new List<INPUT>(Math.Min(text.Length * 2, ChunkInputs));
            foreach (char ch in text)
            {
                if (ch == '\r') continue;
                if (ch == '\n')
                {
                    inputs.Add(KeyInput(0x0D, 0, 0));
                    inputs.Add(KeyInput(0x0D, 0, KEYEVENTF_KEYUP));
                }
                else
                {
                    inputs.Add(KeyInput(0, ch, KEYEVENTF_UNICODE));
                    inputs.Add(KeyInput(0, ch, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
                }
                if (inputs.Count >= ChunkInputs)
                {
                    DispatchSendInput(inputs.ToArray());
                    inputs.Clear();
                    Thread.Sleep(5);
                }
            }
            if (inputs.Count > 0)
            {
                DispatchSendInput(inputs.ToArray());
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
                    DispatchSendInput(new[] { scInp });
                    return;
                }
            }
            var inp = KeyInput(vk, 0, flags);
            DispatchSendInput(new[] { inp });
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

    }
}
