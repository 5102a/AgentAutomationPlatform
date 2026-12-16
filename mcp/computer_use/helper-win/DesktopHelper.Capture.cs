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
                if (IsIconic(targetHwnd))
                {
                    if (!GetBool(p, "restoreIfMinimized", false))
                    {
                        throw new HelperException("WINDOW_MINIMIZED", "Target window is minimized; pass restoreIfMinimized=true or restore_window explicitly.");
                    }
                    ShowWindow(targetHwnd, SW_RESTORE);
                    Thread.Sleep(120);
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

            int fullX = capX, fullY = capY, fullW = capW, fullH = capH;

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
                if (mode == "window" && targetHwnd != IntPtr.Zero && !forceScreen && (!compositeWindow || !isForeground))
                {
                    if (region == null)
                    {
                        rawBmp = CaptureWindowDirect(targetHwnd, fullX, fullY, fullW, fullH);
                    }
                    else
                    {
                        using (var fullBmp = CaptureWindowDirect(targetHwnd, fullX, fullY, fullW, fullH))
                        {
                            if (fullBmp != null)
                            {
                                int relX = Math.Max(0, Math.Min(fullBmp.Width - 1, capX - fullX));
                                int relY = Math.Max(0, Math.Min(fullBmp.Height - 1, capY - fullY));
                                int relW = Math.Max(1, Math.Min(fullBmp.Width - relX, capW));
                                int relH = Math.Max(1, Math.Min(fullBmp.Height - relY, capH));
                                rawBmp = fullBmp.Clone(new Rectangle(relX, relY, relW, relH), fullBmp.PixelFormat);
                            }
                        }
                    }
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

                int effectiveDivisions = gridDivisions > 0 ? gridDivisions : (drawGrid ? 10 : 0);
                object rawAnnotations = null;
                bool hasAnnotations = p.TryGetValue("annotations", out rawAnnotations) && rawAnnotations != null;
                int annotationCount = 0;
                object rawOverlay = null;
                bool hasOverlay = p.TryGetValue("cursorOverlay", out rawOverlay) && rawOverlay is Dictionary<string, object>;
                bool needsRedraw = outW != rawBmp.Width || outH != rawBmp.Height || effectiveDivisions > 0 || hasAnnotations || hasOverlay;

                byte[] bytes;
                if (!needsRedraw)
                {
                    bytes = EncodeImage(rawBmp, format);
                }
                else
                {
                    using (var finalBmp = new Bitmap(outW, outH, PixelFormat.Format24bppRgb))
                    {
                        using (var g = Graphics.FromImage(finalBmp))
                        {
                            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                            g.CompositingQuality = CompositingQuality.HighQuality;
                            g.SmoothingMode = SmoothingMode.AntiAlias;
                            g.DrawImage(rawBmp, 0, 0, outW, outH);

                            if (effectiveDivisions > 0)
                            {
                                DrawCoordinateGrid(g, outW, outH, effectiveDivisions);
                            }

                            if (hasAnnotations)
                            {
                                annotationCount = DrawAnnotations(g, outW, outH, rawAnnotations);
                            }

                            if (hasOverlay)
                            {
                                DrawCursorOverlay(g, outW, outH, (Dictionary<string, object>)rawOverlay);
                            }
                        }
                        bytes = EncodeImage(finalBmp, format);
                    }
                }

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
                if (hasAnnotations) res["annotationCount"] = annotationCount;
                if (includeBase64) res["base64"] = Convert.ToBase64String(bytes);
                bool includeOcr = GetBool(p, "includeOcr", false);
                if (includeOcr)
                {
                    res["ocrElements"] = RunNativeOcr(rawBmp, capX, capY, capW, capH);
                }
                return res;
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

        private static Bitmap CaptureWindowDirect(IntPtr hwnd, int capX, int capY, int capW, int capH)
        {
            Bitmap fullBmp = null;
            try
            {
                RECT winRect;
                bool hasWinRect = GetWindowRect(hwnd, out winRect);
                int fullW = hasWinRect ? Math.Max(1, winRect.Right - winRect.Left) : capW;
                int fullH = hasWinRect ? Math.Max(1, winRect.Bottom - winRect.Top) : capH;
                fullBmp = new Bitmap(fullW, fullH, PixelFormat.Format32bppArgb);
                using (var g = Graphics.FromImage(fullBmp))
                {
                    IntPtr hdc = g.GetHdc();
                    bool hdcReleased = false;
                    try
                    {
                        bool ok = PrintWindow(hwnd, hdc, PW_RENDERFULLCONTENT);
                        if (!ok) ok = PrintWindow(hwnd, hdc, 0);
                        g.ReleaseHdc(hdc);
                        hdcReleased = true;
                        if (!ok)
                        {
                            fullBmp.Dispose();
                            fullBmp = null;
                            return null;
                        }
                    }
                    finally
                    {
                        if (!hdcReleased)
                        {
                            try { g.ReleaseHdc(hdc); } catch { }
                        }
                    }
                }
                if (!hasWinRect) return fullBmp;
                double dpiRatio = 1.0;
                int srcW = fullW;
                int srcH = fullH;
                try
                {
                    uint winDpi = 0;
                    try { winDpi = GetDpiForWindow(hwnd); } catch { winDpi = 0; }
                    IntPtr hMon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
                    uint monDpiX = 0, monDpiY = 0;
                    if (hMon != IntPtr.Zero)
                    {
                        try { GetDpiForMonitor(hMon, 0, out monDpiX, out monDpiY); } catch { monDpiX = 0; }
                    }
                    if (winDpi > 0 && monDpiX > winDpi)
                    {
                        double candidateRatio = (double)winDpi / (double)monDpiX;
                        int paintedW = Math.Max(1, Math.Min(fullW, (int)Math.Round(fullW * candidateRatio)));
                        int paintedH = Math.Max(1, Math.Min(fullH, (int)Math.Round(fullH * candidateRatio)));
                        if (fullW - paintedW >= 16 && fullH - paintedH >= 16)
                        {
                            int marginW = fullW - paintedW;
                            int marginH = fullH - paintedH;
                            int[] sx = new[] { paintedW + Math.Max(1, marginW / 4), paintedW + Math.Max(1, marginW / 2), fullW - 4 };
                            int[] sy = new[] { paintedH + Math.Max(1, marginH / 4), paintedH + Math.Max(1, marginH / 2), fullH - 4 };
                            bool outerUntouched = true;
                            for (int ix = 0; ix < sx.Length && outerUntouched; ix++)
                            {
                                for (int iy = 0; iy < sy.Length; iy++)
                                {
                                    int pxX = Math.Max(0, Math.Min(fullW - 1, sx[ix]));
                                    int pxY = Math.Max(0, Math.Min(fullH - 1, sy[iy]));
                                    Color px = fullBmp.GetPixel(pxX, pxY);
                                    if (px.A != 0 || px.R != 0 || px.G != 0 || px.B != 0)
                                    {
                                        outerUntouched = false;
                                        break;
                                    }
                                }
                            }
                            if (outerUntouched)
                            {
                                var unscaled = new Bitmap(paintedW, paintedH, PixelFormat.Format32bppArgb);
                                using (var ug = Graphics.FromImage(unscaled))
                                {
                                    ug.DrawImage(fullBmp, new Rectangle(0, 0, paintedW, paintedH), new Rectangle(0, 0, paintedW, paintedH), GraphicsUnit.Pixel);
                                }
                                fullBmp.Dispose();
                                fullBmp = unscaled;
                                srcW = paintedW;
                                srcH = paintedH;
                                dpiRatio = candidateRatio;
                            }
                        }
                    }
                }
                catch { }

                int offX = Math.Max(0, Math.Min(srcW - 1, (int)Math.Round((capX - winRect.Left) * dpiRatio)));
                int offY = Math.Max(0, Math.Min(srcH - 1, (int)Math.Round((capY - winRect.Top) * dpiRatio)));
                int cropW = Math.Max(1, Math.Min(srcW - offX, (int)Math.Round(capW * dpiRatio)));
                int cropH = Math.Max(1, Math.Min(srcH - offY, (int)Math.Round(capH * dpiRatio)));
                if (offX == 0 && offY == 0 && cropW == srcW && cropH == srcH)
                {
                    var ret = fullBmp;
                    fullBmp = null;
                    return ret;
                }
                var cropped = new Bitmap(cropW, cropH, PixelFormat.Format32bppArgb);
                using (var cg = Graphics.FromImage(cropped))
                {
                    cg.DrawImage(fullBmp, new Rectangle(0, 0, cropW, cropH), new Rectangle(offX, offY, cropW, cropH), GraphicsUnit.Pixel);
                }
                fullBmp.Dispose();
                fullBmp = null;
                return cropped;
            }
            catch
            {
                if (fullBmp != null) { try { fullBmp.Dispose(); } catch { } }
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

        private static int DrawAnnotations(Graphics g, int width, int height, object rawAnnotations)
        {
            var items = rawAnnotations as System.Collections.IEnumerable;
            if (items == null || rawAnnotations is string) return 0;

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
                        using (var lblBorderPen = new Pen(baseColor, 1f))
                        {
                            g.DrawRectangle(lblBorderPen, lblX, tagY, lblW, lblH);
                        }
                        g.DrawString(label, labelFont, whiteBrush, new RectangleF(lblX + 4f, tagY + 1f, lblW - 6f, lblH));
                    }
                }
            }
            return index;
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

        private static readonly ManualResetEventSlim VisualWaitInterrupt = new ManualResetEventSlim(false);
        private static volatile string VisualWaitInterruptReason = null;

        private static void SignalVisualWaitInterrupt(string reason)
        {
            VisualWaitInterruptReason = reason;
            VisualWaitInterrupt.Set();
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
                var rect = new Rectangle(0, 0, S, S);
                var data = small.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
                try
                {
                    int stride = Math.Abs(data.Stride);
                    var rawBytes = new byte[stride * S];
                    Marshal.Copy(data.Scan0, rawBytes, 0, rawBytes.Length);
                    int idx = 0;
                    for (int py = 0; py < S; py++)
                    {
                        int rowOffset = py * stride;
                        for (int px = 0; px < S; px++)
                        {
                            int off = rowOffset + px * 3;
                            byte b = rawBytes[off];
                            byte gVal = rawBytes[off + 1];
                            byte r = rawBytes[off + 2];
                            sig[idx++] = (byte)((r * 30 + gVal * 59 + b * 11) / 100);
                        }
                    }
                }
                finally
                {
                    small.UnlockBits(data);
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
            VisualWaitInterruptReason = null;
            VisualWaitInterrupt.Reset();
            // Give a freshly shown guide overlay / action HUD one paint cycle to settle before
            // taking the baseline; otherwise the overlay's own first paint is reported as a
            // human action and copilot steps advance without the user clicking.
            if (mode == "change" && VisualWaitInterrupt.Wait(600))
            {
                return "interrupted_by_user=" + (VisualWaitInterruptReason ?? "user");
            }
            byte[] prev = SampleRegionSignature(capX, capY, capW, capH);
            bool sawChange = false;
            int stableCount = 0;

            while (sw.ElapsedMilliseconds < timeoutMs)
            {
                if (VisualWaitInterrupt.Wait(180))
                {
                    return "interrupted_by_user=" + (VisualWaitInterruptReason ?? "user");
                }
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
        private static readonly object OcrEngineLock = new object();
        private static Windows.Media.Ocr.OcrEngine CachedOcrEngine;
        private static bool OcrEngineInitialized;

        private static Windows.Media.Ocr.OcrEngine GetCachedOcrEngine()
        {
            if (OcrEngineInitialized) return CachedOcrEngine;
            lock (OcrEngineLock)
            {
                if (!OcrEngineInitialized)
                {
                    CachedOcrEngine = Windows.Media.Ocr.OcrEngine.TryCreateFromUserProfileLanguages();
                    OcrEngineInitialized = true;
                }
                return CachedOcrEngine;
            }
        }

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
                var engine = GetCachedOcrEngine();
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

    }
}
