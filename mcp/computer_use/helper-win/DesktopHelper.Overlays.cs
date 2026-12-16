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
        private sealed class StatusOverlayForm : System.Windows.Forms.Form
        {
            private readonly System.Windows.Forms.Label _titleLbl;
            private readonly System.Windows.Forms.Label _detailLbl;
            private readonly Font _titleFont;
            private readonly Font _detailFont;
            private readonly Font _btnFont;
            private readonly Action<string> _onAbort;
            private readonly Action<string> _onNext;
            private const int HOTKEY_ID = 9001;
            private const int HOTKEY_NEXT_ID = 9002;
            public bool AbortHotkeyRegistered { get; private set; }
            public bool NextHotkeyRegistered { get; private set; }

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
                _titleFont = new Font("Segoe UI", 9.5f, FontStyle.Bold);
                _detailFont = new Font("Segoe UI", 8f);
                _btnFont = new Font("Segoe UI", 8.5f, FontStyle.Bold);
                _titleLbl = new System.Windows.Forms.Label
                {
                    Text = title ?? "AAP Computer Use 运行中",
                    ForeColor = Color.FromArgb(248, 250, 252),
                    Font = _titleFont,
                    Location = new Point(28, 5),
                    Size = new Size(305, 18),
                    AutoEllipsis = true
                };
                _detailLbl = new System.Windows.Forms.Label
                {
                    Text = detail ?? "按 Ctrl+Alt+F12 或点击右侧按钮随时退出",
                    ForeColor = Color.FromArgb(148, 163, 184),
                    Font = _detailFont,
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
                    Font = _btnFont,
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
                try { AbortHotkeyRegistered = RegisterHotKey(Handle, HOTKEY_ID, MOD_CONTROL | MOD_ALT, VK_F12); } catch { AbortHotkeyRegistered = false; }
                try { NextHotkeyRegistered = RegisterHotKey(Handle, HOTKEY_NEXT_ID, MOD_CONTROL | MOD_ALT, VK_N); } catch { NextHotkeyRegistered = false; }
            }

            protected override void OnHandleDestroyed(EventArgs e)
            {
                try { UnregisterHotKey(Handle, HOTKEY_ID); } catch { }
                try { UnregisterHotKey(Handle, HOTKEY_NEXT_ID); } catch { }
                base.OnHandleDestroyed(e);
            }

            protected override void Dispose(bool disposing)
            {
                if (disposing)
                {
                    try { _titleFont.Dispose(); } catch { }
                    try { _detailFont.Dispose(); } catch { }
                    try { _btnFont.Dispose(); } catch { }
                }
                base.Dispose(disposing);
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
                ManualResetEventSlim ready;
                lock (Sync)
                {
                    _aborted = false;
                    _abortReason = null;
                    if (_form != null && !_form.IsDisposed && _form.IsHandleCreated)
                    {
                        try { _form.BeginInvoke(new Action(() => _form.SetTexts(title, detail))); } catch { }
                        return new Dictionary<string, object>
                        {
                            { "shown", true },
                            { "hotkey", "Ctrl+Alt+F12" },
                            { "hotkeyRegistered", _form.AbortHotkeyRegistered },
                            { "nextHotkeyRegistered", _form.NextHotkeyRegistered }
                        };
                    }
                    ready = new ManualResetEventSlim(false);
                    StatusOverlayForm ownForm = null;
                    _uiThread = new Thread(() =>
                    {
                        try
                        {
                            var frm = new StatusOverlayForm(title, detail, reason =>
                            {
                                _aborted = true;
                                _abortReason = reason;
                                SignalActionInterrupt("abort:" + reason);
                                EmitEvent("user_abort", new Dictionary<string, object> { { "reason", reason } });
                                try { if (_form != null && !_form.IsDisposed) _form.BeginInvoke(new Action(() => _form.Close())); } catch { }
                            }, reason =>
                            {
                                SignalVisualWaitInterrupt("next:" + reason);
                                EmitEvent("user_next", new Dictionary<string, object> { { "reason", reason } });
                            });
                            frm.Shown += (s, e) => ready.Set();
                            lock (Sync)
                            {
                                _form = frm;
                                ownForm = frm;
                            }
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
                }
                ready.Wait(1500);
                StatusOverlayForm curForm;
                lock (Sync) { curForm = _form; }
                return new Dictionary<string, object>
                {
                    { "shown", curForm != null && !curForm.IsDisposed },
                    { "hotkey", "Ctrl+Alt+F12" },
                    { "hotkeyRegistered", curForm != null && curForm.AbortHotkeyRegistered },
                    { "nextHotkeyRegistered", curForm != null && curForm.NextHotkeyRegistered }
                };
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

            public static bool TryGetScreenRect(out Rectangle rect)
            {
                StatusOverlayForm form;
                lock (Sync)
                {
                    form = _form;
                }
                if (form != null && !form.IsDisposed && form.Visible)
                {
                    try
                    {
                        rect = form.Bounds;
                        return rect.Width > 0 && rect.Height > 0;
                    }
                    catch { }
                }
                rect = Rectangle.Empty;
                return false;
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
