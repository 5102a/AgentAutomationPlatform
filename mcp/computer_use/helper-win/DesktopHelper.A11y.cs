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
            return RunAccessibilityTreeOnMta(p);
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
                case "dataitem":
                case "headeritem":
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
            if (role != "text_field" && role != "text_area" && role != "combo_box" && role != "slider" && role != "spinner" && role != "custom" && role != "dataitem" && role != "list_item" && role != "tree_item")
            {
                return null;
            }
            return ReadElementValue(el);
        }

        private static void AttachSemanticPatternsForRole(AutomationElement el, string role, Dictionary<string, object> node, bool rangeOnly = false)
        {
            if (!rangeOnly)
            {
                if (!node.ContainsKey("toggleState") && (role == "check_box" || role == "radio_button" || role == "button" || role == "menu_item" || role == "custom" || role == "list_item" || role == "tree_item" || role == "dataitem"))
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

                if (!node.ContainsKey("isSelected") && (role == "radio_button" || role == "tab" || role == "list_item" || role == "tree_item" || role == "dataitem"))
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

                if (!node.ContainsKey("expandCollapseState") && (role == "combo_box" || role == "tree_item" || role == "menu_item" || role == "button" || role == "splitbutton"))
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
