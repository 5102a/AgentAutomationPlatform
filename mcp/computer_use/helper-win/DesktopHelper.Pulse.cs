using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;


namespace AapDesktopHelper
{
    internal static partial class Program
    {
        // =========================================================================
        // Track B: Action-Windowed Local Luminance Burst (0 FPS during Thinking)
        // =========================================================================

        private const int PULSE_GRID_SIZE = 64;
        private const int PULSE_CELL_SIZE = 8; // 64 / 8 = 8x8 macro-blocks
        private static readonly object PulseSync = new object();
        private static readonly byte[] PulseBaselineBuf = new byte[PULSE_GRID_SIZE * PULSE_GRID_SIZE];
        private static readonly byte[] PulsePrevSampleBuf = new byte[PULSE_GRID_SIZE * PULSE_GRID_SIZE];
        private static readonly byte[] PulseCurSampleBuf = new byte[PULSE_GRID_SIZE * PULSE_GRID_SIZE];
        private static readonly byte[] PulseStrideRawBuf = new byte[PULSE_GRID_SIZE * 4 * PULSE_GRID_SIZE];
        private static long PulseFrameSeq = 0;
        private static bool PulseHasBaseline = false;
        private static int PulseBaseX = 0;
        private static int PulseBaseY = 0;
        private static int PulseBaseW = 0;
        private static int PulseBaseH = 0;
        private static IntPtr PulseBaseHwnd = IntPtr.Zero;

        private static void ResolvePulseRegion(Dictionary<string, object> p, out IntPtr targetHwnd, out int capX, out int capY, out int capW, out int capH)
        {
            targetHwnd = IntPtr.Zero;
            long? winId = GetNullableLong(p, "windowId");
            if (winId.HasValue && IsWindow(new IntPtr(winId.Value)))
            {
                targetHwnd = new IntPtr(winId.Value);
                RECT r;
                if (TryGetWindowBounds(targetHwnd, out r))
                {
                    capX = r.Left;
                    capY = r.Top;
                    capW = Math.Max(1, r.Right - r.Left);
                    capH = Math.Max(1, r.Bottom - r.Top);
                }
                else
                {
                    throw new HelperException("CAPTURE_FAILED", "Failed to read target window bounds for pulse.");
                }
            }
            else
            {
                var displays = EnumerateDisplays();
                if (displays.Count == 0) throw new HelperException("CAPTURE_FAILED", "No displays found.");
                long? dispId = GetNullableLong(p, "displayId");
                Dictionary<string, object> chosen = null;
                if (dispId.HasValue)
                {
                    for (int i = 0; i < displays.Count; i++)
                    {
                        if (Convert.ToInt64(displays[i]["id"]) == dispId.Value)
                        {
                            chosen = displays[i];
                            break;
                        }
                    }
                }
                if (chosen == null)
                {
                    for (int i = 0; i < displays.Count; i++)
                    {
                        if (Convert.ToBoolean(displays[i]["isMain"])) { chosen = displays[i]; break; }
                    }
                    if (chosen == null) chosen = displays[0];
                }
                var b = chosen["bounds"] as Dictionary<string, object>;
                capX = (int)Math.Round(Convert.ToDouble(b["x"]));
                capY = (int)Math.Round(Convert.ToDouble(b["y"]));
                capW = Math.Max(1, (int)Math.Round(Convert.ToDouble(b["width"])));
                capH = Math.Max(1, (int)Math.Round(Convert.ToDouble(b["height"])));
            }

            var region = p != null && p.ContainsKey("region") ? p["region"] as Dictionary<string, object> : null;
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
        }

        private static bool[] BuildOverlaySampleMask(int capX, int capY, int capW, int capH)
        {
            var mask = new bool[PULSE_GRID_SIZE * PULSE_GRID_SIZE];
            Rectangle ovRect;
            if (!StatusOverlayManager.TryGetScreenRect(out ovRect)) return mask;
            var targetRect = new Rectangle(capX, capY, capW, capH);
            if (!ovRect.IntersectsWith(targetRect)) return mask;

            int minPx = Math.Max(0, (int)Math.Floor(((double)(ovRect.Left - capX) / Math.Max(1, capW)) * PULSE_GRID_SIZE));
            int maxPx = Math.Min(PULSE_GRID_SIZE - 1, (int)Math.Ceiling(((double)(ovRect.Right - capX) / Math.Max(1, capW)) * PULSE_GRID_SIZE));
            int minPy = Math.Max(0, (int)Math.Floor(((double)(ovRect.Top - capY) / Math.Max(1, capH)) * PULSE_GRID_SIZE));
            int maxPy = Math.Min(PULSE_GRID_SIZE - 1, (int)Math.Ceiling(((double)(ovRect.Bottom - capY) / Math.Max(1, capH)) * PULSE_GRID_SIZE));

            for (int py = minPy; py <= maxPy; py++)
            {
                int row = py * PULSE_GRID_SIZE;
                for (int px = minPx; px <= maxPx; px++)
                {
                    mask[row + px] = true;
                }
            }
            return mask;
        }

        private static void SampleRegionSignatureInto(IntPtr targetHwnd, int capX, int capY, int capW, int capH, byte[] dest)
        {
            Bitmap raw = null;
            try
            {
                if (targetHwnd != IntPtr.Zero && targetHwnd != GetForegroundWindow())
                {
                    raw = CaptureWindowDirect(targetHwnd, capX, capY, capW, capH);
                }
                if (raw == null)
                {
                    raw = CaptureScreenRegion(capX, capY, capW, capH);
                }
                using (var small = new Bitmap(PULSE_GRID_SIZE, PULSE_GRID_SIZE, PixelFormat.Format24bppRgb))
                {
                    using (var g = Graphics.FromImage(small))
                    {
                        g.InterpolationMode = InterpolationMode.Bilinear;
                        g.DrawImage(raw, 0, 0, PULSE_GRID_SIZE, PULSE_GRID_SIZE);
                    }
                    var rect = new Rectangle(0, 0, PULSE_GRID_SIZE, PULSE_GRID_SIZE);
                    var data = small.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
                    try
                    {
                        int stride = Math.Abs(data.Stride);
                        int needed = stride * PULSE_GRID_SIZE;
                        byte[] rawBytes = needed <= PulseStrideRawBuf.Length ? PulseStrideRawBuf : new byte[needed];
                        Marshal.Copy(data.Scan0, rawBytes, 0, needed);
                        int idx = 0;
                        for (int py = 0; py < PULSE_GRID_SIZE; py++)
                        {
                            int rowOffset = py * stride;
                            for (int px = 0; px < PULSE_GRID_SIZE; px++)
                            {
                                int off = rowOffset + px * 3;
                                byte b = rawBytes[off];
                                byte gVal = rawBytes[off + 1];
                                byte r = rawBytes[off + 2];
                                dest[idx++] = (byte)((r * 30 + gVal * 59 + b * 11) / 100);
                            }
                        }
                    }
                    finally
                    {
                        small.UnlockBits(data);
                    }
                }
            }
            finally
            {
                if (raw != null) raw.Dispose();
            }
        }

        private static double ComputeMaskedDiff(byte[] a, byte[] b, bool[] mask)
        {
            if (a == null || b == null || a.Length != b.Length) return 0;
            long sum = 0;
            int count = 0;
            for (int i = 0; i < a.Length; i++)
            {
                if (mask != null && mask[i]) continue;
                sum += Math.Abs(a[i] - b[i]);
                count++;
            }
            return count > 0 ? (double)sum / count : 0;
        }

        private static List<Dictionary<string, object>> ComputeDirtyGridRegions(byte[] baseline, byte[] current, bool[] mask, double cellThreshold, out double coverage)
        {
            const int G = PULSE_GRID_SIZE / PULSE_CELL_SIZE; // 8x8
            var dirtyGrid = new bool[G, G];
            int dirtyCells = 0;

            for (int gy = 0; gy < G; gy++)
            {
                for (int gx = 0; gx < G; gx++)
                {
                    long sum = 0;
                    int count = 0;
                    for (int dy = 0; dy < PULSE_CELL_SIZE; dy++)
                    {
                        int row = (gy * PULSE_CELL_SIZE + dy) * PULSE_GRID_SIZE + gx * PULSE_CELL_SIZE;
                        for (int dx = 0; dx < PULSE_CELL_SIZE; dx++)
                        {
                            int idx = row + dx;
                            if (mask != null && mask[idx]) continue;
                            sum += Math.Abs(baseline[idx] - current[idx]);
                            count++;
                        }
                    }
                    if (count > 0 && ((double)sum / count) >= cellThreshold)
                    {
                        dirtyGrid[gy, gx] = true;
                        dirtyCells++;
                    }
                }
            }

            coverage = Math.Round((double)dirtyCells / (G * G), 3);
            var visited = new bool[G, G];
            var rawRects = new List<int[]>();

            for (int y = 0; y < G; y++)
            {
                for (int x = 0; x < G; x++)
                {
                    if (!dirtyGrid[y, x] || visited[y, x]) continue;
                    int minX = x, maxX = x, minY = y, maxY = y;
                    var q = new Queue<int[]>();
                    q.Enqueue(new[] { x, y });
                    visited[y, x] = true;
                    while (q.Count > 0)
                    {
                        var cur = q.Dequeue();
                        int cx = cur[0], cy = cur[1];
                        if (cx < minX) minX = cx;
                        if (cx > maxX) maxX = cx;
                        if (cy < minY) minY = cy;
                        if (cy > maxY) maxY = cy;
                        int[,] dirs = new int[,] { { 1, 0 }, { -1, 0 }, { 0, 1 }, { 0, -1 } };
                        for (int d = 0; d < 4; d++)
                        {
                            int nx = cx + dirs[d, 0];
                            int ny = cy + dirs[d, 1];
                            if (nx >= 0 && nx < G && ny >= 0 && ny < G && dirtyGrid[ny, nx] && !visited[ny, nx])
                            {
                                visited[ny, nx] = true;
                                q.Enqueue(new[] { nx, ny });
                            }
                        }
                    }
                    rawRects.Add(new[] { minX, minY, maxX - minX + 1, maxY - minY + 1 });
                }
            }

            rawRects.Sort((a, b) => (b[2] * b[3]).CompareTo(a[2] * a[3]));
            var results = new List<Dictionary<string, object>>();
            int limit = Math.Min(8, rawRects.Count);
            for (int i = 0; i < limit; i++)
            {
                var r = rawRects[i];
                results.Add(new Dictionary<string, object>
                {
                    { "x", (int)Math.Round((r[0] * 1000.0) / G) },
                    { "y", (int)Math.Round((r[1] * 1000.0) / G) },
                    { "width", (int)Math.Round((r[2] * 1000.0) / G) },
                    { "height", (int)Math.Round((r[3] * 1000.0) / G) }
                });
            }
            return results;
        }

        private static Dictionary<string, object> HandlePulseBaseline(Dictionary<string, object> p)
        {
            IntPtr hwnd;
            int capX, capY, capW, capH;
            ResolvePulseRegion(p, out hwnd, out capX, out capY, out capW, out capH);

            long seq;
            lock (PulseSync)
            {
                SampleRegionSignatureInto(hwnd, capX, capY, capW, capH, PulseBaselineBuf);
                Buffer.BlockCopy(PulseBaselineBuf, 0, PulsePrevSampleBuf, 0, PulseBaselineBuf.Length);
                PulseBaseHwnd = hwnd;
                PulseBaseX = capX;
                PulseBaseY = capY;
                PulseBaseW = capW;
                PulseBaseH = capH;
                PulseHasBaseline = true;
                PulseFrameSeq++;
                seq = PulseFrameSeq;
            }
            return new Dictionary<string, object>
            {
                { "ok", true },
                { "frameSeq", seq },
                { "bounds", RectObj(capX, capY, capW, capH) }
            };
        }

        private static Dictionary<string, object> HandlePulseBurst(Dictionary<string, object> p)
        {
            int maxMs = Math.Max(60, Math.Min(350, GetInt(p, "maxMs", 240)));
            double threshold = GetDouble(p, "threshold", 1.8);
            IntPtr hwnd;
            int capX, capY, capW, capH;
            lock (PulseSync)
            {
                if (PulseHasBaseline && (p == null || !p.ContainsKey("windowId")))
                {
                    hwnd = PulseBaseHwnd;
                    capX = PulseBaseX;
                    capY = PulseBaseY;
                    capW = PulseBaseW;
                    capH = PulseBaseH;
                }
                else
                {
                    ResolvePulseRegion(p, out hwnd, out capX, out capY, out capW, out capH);
                    if (!PulseHasBaseline)
                    {
                        SampleRegionSignatureInto(hwnd, capX, capY, capW, capH, PulseBaselineBuf);
                        Buffer.BlockCopy(PulseBaselineBuf, 0, PulsePrevSampleBuf, 0, PulseBaselineBuf.Length);
                        PulseHasBaseline = true;
                        PulseFrameSeq++;
                    }
                }
            }

            var mask = BuildOverlaySampleMask(capX, capY, capW, capH);
            var sw = Stopwatch.StartNew();
            bool sawChange = false;
            int stableFrames = 0;
            int framesSampled = 0;
            double meanDiff = 0;
            double coverage = 0;
            List<Dictionary<string, object>> dirtyRegions = new List<Dictionary<string, object>>();
            long seq = 0;

            while (true)
            {
                if (ActionInterrupt.Wait(30)) break;
                lock (PulseSync)
                {
                    SampleRegionSignatureInto(hwnd, capX, capY, capW, capH, PulseCurSampleBuf);
                    PulseFrameSeq++;
                    seq = PulseFrameSeq;
                    framesSampled++;

                    double baseDiff = ComputeMaskedDiff(PulseBaselineBuf, PulseCurSampleBuf, mask);
                    double stepDiff = ComputeMaskedDiff(PulsePrevSampleBuf, PulseCurSampleBuf, mask);
                    Buffer.BlockCopy(PulseCurSampleBuf, 0, PulsePrevSampleBuf, 0, PulseCurSampleBuf.Length);
                    meanDiff = Math.Round(baseDiff, 2);

                    if (baseDiff >= threshold) sawChange = true;
                    if (stepDiff < 0.8) stableFrames++;
                    else stableFrames = 0;
                }

                if ((sawChange && stableFrames >= 2) || sw.ElapsedMilliseconds >= maxMs)
                {
                    break;
                }
            }

            lock (PulseSync)
            {
                dirtyRegions = ComputeDirtyGridRegions(PulseBaselineBuf, PulsePrevSampleBuf, mask, Math.Max(threshold, 2.2), out coverage);
                if (seq == 0) seq = PulseFrameSeq;
            }

            return new Dictionary<string, object>
            {
                { "changed", sawChange },
                { "settled", stableFrames >= 2 },
                { "frameSeq", seq },
                { "framesSampled", framesSampled },
                { "waitedMs", (int)sw.ElapsedMilliseconds },
                { "meanDiff", meanDiff },
                { "dirtyCoverage", coverage },
                { "dirtyRegions", dirtyRegions }
            };
        }
    }
}
