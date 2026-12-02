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
        // 4. Windows UI Automation Accessibility Tree
        // =========================================================================

        private static Dictionary<string, object> HandleAccessibilityTree(Dictionary<string, object> p)
        {
            long? windowId = GetNullableLong(p, "windowId");
            int? pidParam = GetNullableInt(p, "pid");
            int maxDepth = Math.Max(1, Math.Min(12, GetInt(p, "maxDepth", 6)));
            int maxNodes = Math.Max(1, Math.Min(500, GetInt(p, "maxNodes", 120)));
            int maxMs = Math.Max(200, Math.Min(10000, GetInt(p, "maxMs", 2500)));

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

            long cacheWinKey = hwnd.ToInt64();
            var localCache = new Dictionary<string, AutomationElement>();
            var elements = new List<Dictionary<string, object>>();
            bool truncated = false;
            var walkWatch = Stopwatch.StartNew();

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
                    if (elements.Count >= maxNodes || walkWatch.ElapsedMilliseconds >= maxMs)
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
                        bool isOffscreen = cur.IsOffscreen;
                        var br = cur.BoundingRectangle;
                        bool hasBounds = !br.IsEmpty && !double.IsInfinity(br.Width) && !double.IsInfinity(br.Height)
                                         && br.Width >= 2 && br.Height >= 2;
                        // Many WPF/WinUI/Electron container nodes report IsOffscreen=true while their
                        // descendant buttons/inputs are fully visible; never skip child traversal on IsOffscreen.
                        if (depth > 0 && hasBounds && !isOffscreen)
                        {
                            string role = MapControlType(cur.ControlType);
                            string name = SafeTrim(cur.Name);
                            string help = SafeTrim(cur.HelpText);
                            string autoId = SafeTrim(cur.AutomationId);
                            string desc = !string.IsNullOrEmpty(help) ? help : autoId;
                            bool isPassword = cur.IsPassword;
                            string val = isPassword ? null : ReadElementValueForRole(el, role);

                            bool interesting = IsInteractiveRole(role)
                                || !string.IsNullOrEmpty(name)
                                || !string.IsNullOrEmpty(val);

                            if (interesting)
                            {
                                string eid = "e" + (elements.Count + 1);
                                localCache[eid] = el;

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
                                AttachSemanticPatternsForRole(el, role, node);
                                elements.Add(node);
                            }
                        }

                        if (depth < maxDepth)
                        {
                            AutomationElement child = walker.GetFirstChild(el);
                            int siblingGuard = 0;
                            while (child != null && siblingGuard < 200)
                            {
                                if (walkWatch.ElapsedMilliseconds >= maxMs)
                                {
                                    truncated = true;
                                    break;
                                }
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
            StoreA11yCache(cacheWinKey, localCache);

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

        private static string ReadElementValueForRole(AutomationElement el, string role)
        {
            if (role != "text_field" && role != "text_area" && role != "combo_box" && role != "slider" && role != "spinner" && role != "custom")
            {
                return null;
            }
            return ReadElementValue(el);
        }

        private static void AttachSemanticPatternsForRole(AutomationElement el, string role, Dictionary<string, object> node)
        {
            if (role == "check_box" || role == "radio_button" || role == "button" || role == "menu_item" || role == "custom")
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
            }

            if (role == "radio_button" || role == "tab" || role == "list_item" || role == "tree_item" || role == "dataitem")
            {
                try
                {
                    object pat;
                    if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pat))
                    {
                        node["isSelected"] = ((SelectionItemPattern)pat).Current.IsSelected;
                    }
                }
                catch { }
            }

            if (role == "combo_box" || role == "tree_item" || role == "menu_item" || role == "button" || role == "splitbutton")
            {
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
            }

            if (role == "slider" || role == "scroll_bar" || role == "spinner" || role == "progressbar")
            {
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
        }

    }
}
