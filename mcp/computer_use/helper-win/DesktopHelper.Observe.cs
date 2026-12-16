using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Threading;
using System.Windows.Automation;


namespace AapDesktopHelper
{
    internal static partial class Program
    {
        // =========================================================================
        // Dedicated MTA UIA Worker + Four-Partition Budgeted Search + observe_fused
        // =========================================================================

        private static readonly object MtaLock = new object();
        private static readonly object MtaRequestLock = new object();
        private static readonly ManualResetEventSlim MtaWorkReady = new ManualResetEventSlim(false);
        private static ManualResetEventSlim MtaWorkDone = null;
        private static Thread MtaWorkerThread = null;
        private static volatile bool MtaShutdown = false;
        private static Dictionary<string, object> MtaPendingParams = null;
        private static Dictionary<string, object> MtaPendingResult = null;
        private static Exception MtaPendingError = null;

        private sealed class A11yCandidate
        {
            public AutomationElement Element;
            public string Role;
            public string Name;
            public string Desc;
            public double Bx;
            public double By;
            public double Bw;
            public double Bh;
            public bool Focused;
            public bool Enabled;
            public bool IsPassword;
            public string AutoId;
            public int RawOrder;
            public int Partition; // 0: focus/near, 1: dirtyRegion, 2: interactive, 3: context
            public bool IsCached;
            public string CachedToggleState;
            public bool? CachedIsSelected;
            public string CachedExpandCollapseState;
        }

        private static bool IsPassiveRole(string role)
        {
            return role == "static_text"
                || role == "text"
                || role == "image"
                || role == "group"
                || role == "pane"
                || role == "separator"
                || role == "toolbar"
                || role == "window"
                || role == "document";
        }

        private static void EnsureMtaWorkerStarted()
        {
            lock (MtaLock)
            {
                if (MtaWorkerThread != null && MtaWorkerThread.IsAlive) return;
                MtaShutdown = false;
                var th = new Thread(MtaWorkerMain);
                th.IsBackground = true;
                th.SetApartmentState(ApartmentState.MTA);
                MtaWorkerThread = th;
                th.Start();
            }
        }

        private static void StopMtaA11yWorker()
        {
            Thread toJoin = null;
            lock (MtaLock)
            {
                MtaShutdown = true;
                MtaWorkReady.Set();
                toJoin = MtaWorkerThread;
                MtaWorkerThread = null;
            }
            if (toJoin != null && toJoin.IsAlive && !object.ReferenceEquals(toJoin, Thread.CurrentThread))
            {
                try { toJoin.Join(250); } catch { }
            }
        }

        private static void MtaWorkerMain()
        {
            while (!MtaShutdown)
            {
                MtaWorkReady.Wait();
                if (MtaShutdown) break;
                MtaWorkReady.Reset();

                Dictionary<string, object> p = null;
                ManualResetEventSlim done = null;
                lock (MtaLock)
                {
                    p = MtaPendingParams;
                    done = MtaWorkDone;
                }
                if (p == null || done == null) continue;

                Dictionary<string, object> res = null;
                Exception err = null;
                try
                {
                    res = WalkAccessibilityTreeCore(p);
                }
                catch (Exception ex)
                {
                    err = ex;
                }
                lock (MtaLock)
                {
                    MtaPendingResult = res;
                    MtaPendingError = err;
                }
                done.Set();
            }
        }

        private static ManualResetEventSlim DispatchAccessibilityTreeOnMtaAsync(Dictionary<string, object> p)
        {
            EnsureMtaWorkerStarted();
            var done = new ManualResetEventSlim(false);
            lock (MtaLock)
            {
                MtaPendingParams = p ?? new Dictionary<string, object>();
                MtaPendingResult = null;
                MtaPendingError = null;
                MtaWorkDone = done;
                MtaWorkReady.Set();
            }
            return done;
        }

        private static Dictionary<string, object> AwaitMtaAccessibilityResult(ManualResetEventSlim done, int timeoutMs)
        {
            if (!done.Wait(timeoutMs))
            {
                done.Dispose();
                throw new HelperException("A11Y_TIMEOUT", "UIAutomation MTA walk timed out after " + timeoutMs + "ms.");
            }
            done.Dispose();
            Dictionary<string, object> res;
            Exception err;
            lock (MtaLock)
            {
                res = MtaPendingResult;
                err = MtaPendingError;
            }
            if (err != null) throw err;
            return res;
        }

        private static Dictionary<string, object> RunAccessibilityTreeOnMta(Dictionary<string, object> p)
        {
            int maxMs = Math.Max(500, Math.Min(12000, GetInt(p, "maxMs", 2500) + 1500));
            lock (MtaRequestLock)
            {
                var done = DispatchAccessibilityTreeOnMtaAsync(p);
                return AwaitMtaAccessibilityResult(done, maxMs);
            }
        }

        private static List<RectangleF> ParseDirtyRegionsNormalized(Dictionary<string, object> p)
        {
            var list = new List<RectangleF>();
            if (p == null || !p.ContainsKey("dirtyRegions")) return list;
            var arr = p["dirtyRegions"] as System.Collections.IEnumerable;
            if (arr == null) return list;
            foreach (var raw in arr)
            {
                var d = raw as Dictionary<string, object>;
                if (d == null) continue;
                float x = (float)Math.Max(0, Math.Min(1000, GetDouble(d, "x", 0)));
                float y = (float)Math.Max(0, Math.Min(1000, GetDouble(d, "y", 0)));
                float w = (float)Math.Max(1, Math.Min(1000 - x, GetDouble(d, "width", 0)));
                float h = (float)Math.Max(1, Math.Min(1000 - y, GetDouble(d, "height", 0)));
                list.Add(new RectangleF(x, y, w, h));
            }
            return list;
        }

        private static bool OverlapsAnyDirtyRegion(double nx, double ny, List<RectangleF> dirty)
        {
            for (int i = 0; i < dirty.Count; i++)
            {
                if (dirty[i].Contains((float)nx, (float)ny)) return true;
            }
            return false;
        }

        private static Dictionary<string, object> WalkAccessibilityTreeCore(Dictionary<string, object> p)
        {
            long? windowId = GetNullableLong(p, "windowId");
            int? pidParam = GetNullableInt(p, "pid");
            int maxDepth = Math.Max(1, Math.Min(12, GetInt(p, "maxDepth", 6)));
            int maxNodes = Math.Max(1, Math.Min(500, GetInt(p, "maxNodes", 120)));
            int maxMs = Math.Max(200, Math.Min(10000, GetInt(p, "maxMs", 2500)));
            var dirtyRegions = ParseDirtyRegionsNormalized(p);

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

            int candidatePoolCap = Math.Max(maxNodes, Math.Min(260, maxNodes * 2));
            var candidates = new List<A11yCandidate>();
            if (root != null)
            {
                var cacheReq = new CacheRequest
                {
                    TreeFilter = Automation.ControlViewCondition,
                    TreeScope = TreeScope.Element | TreeScope.Children,
                    AutomationElementMode = AutomationElementMode.Full
                };
                cacheReq.Add(AutomationElement.BoundingRectangleProperty);
                cacheReq.Add(AutomationElement.IsOffscreenProperty);
                cacheReq.Add(AutomationElement.ControlTypeProperty);
                cacheReq.Add(AutomationElement.NameProperty);
                cacheReq.Add(AutomationElement.HelpTextProperty);
                cacheReq.Add(AutomationElement.AutomationIdProperty);
                cacheReq.Add(AutomationElement.HasKeyboardFocusProperty);
                cacheReq.Add(AutomationElement.IsEnabledProperty);
                cacheReq.Add(AutomationElement.IsPasswordProperty);
                cacheReq.Add(TogglePattern.ToggleStateProperty);
                cacheReq.Add(SelectionItemPattern.IsSelectedProperty);
                cacheReq.Add(ExpandCollapsePattern.ExpandCollapseStateProperty);

                var walker = TreeWalker.ControlViewWalker;
                var queue = new Queue<Tuple<AutomationElement, int, bool>>();
                try
                {
                    var cachedRoot = root.GetUpdatedCache(cacheReq);
                    queue.Enqueue(Tuple.Create(cachedRoot, 0, true));
                }
                catch
                {
                    queue.Enqueue(Tuple.Create(root, 0, false));
                }

                while (queue.Count > 0)
                {
                    if (candidates.Count >= candidatePoolCap || walkWatch.ElapsedMilliseconds >= maxMs)
                    {
                        truncated = true;
                        break;
                    }
                    var item = queue.Dequeue();
                    var el = item.Item1;
                    int depth = item.Item2;
                    bool isCached = item.Item3;

                    try
                    {
                        var info = isCached ? el.Cached : el.Current;
                        System.Windows.Rect br = info.BoundingRectangle;
                        bool isOffscreen = info.IsOffscreen;
                        bool hasBounds = !br.IsEmpty && !double.IsInfinity(br.Width) && !double.IsInfinity(br.Height)
                                         && br.Width >= 2 && br.Height >= 2;
                        string role = null;
                        string name = null;

                        if (depth > 0 && hasBounds && !isOffscreen)
                        {
                            role = MapControlType(info.ControlType);
                            name = SafeTrim(info.Name);
                            string help = SafeTrim(info.HelpText);
                            string autoId = SafeTrim(info.AutomationId);
                            string desc = !string.IsNullOrEmpty(help) ? help : autoId;
                            bool hasFocus = info.HasKeyboardFocus;
                            bool interactive = IsInteractiveRole(role);

                            if (interactive || !string.IsNullOrEmpty(name) || hasFocus)
                            {
                                double cx = br.X + br.Width / 2.0;
                                double cy = br.Y + br.Height / 2.0;
                                int nx = Math.Max(0, Math.Min(1000, (int)Math.Round(((cx - winX) / winW) * 1000.0)));
                                int ny = Math.Max(0, Math.Min(1000, (int)Math.Round(((cy - winY) / winH) * 1000.0)));
                                int partition;
                                if (hasFocus) partition = 0;
                                else if (dirtyRegions.Count > 0 && OverlapsAnyDirtyRegion(nx, ny, dirtyRegions)) partition = 1;
                                else if (interactive) partition = 2;
                                else partition = 3;

                                string cachedToggle = null;
                                bool? cachedSelected = null;
                                string cachedExpand = null;
                                if (isCached)
                                {
                                    try
                                    {
                                        object tv = el.GetCachedPropertyValue(TogglePattern.ToggleStateProperty, true);
                                        if (tv != null && tv != AutomationElement.NotSupported && (tv is ToggleState || tv is int))
                                        {
                                            var ts = (ToggleState)Convert.ToInt32(tv);
                                            cachedToggle = ts == ToggleState.On ? "on" : (ts == ToggleState.Off ? "off" : "indeterminate");
                                        }
                                    }
                                    catch { }
                                    try
                                    {
                                        object sv = el.GetCachedPropertyValue(SelectionItemPattern.IsSelectedProperty, true);
                                        if (sv != null && sv != AutomationElement.NotSupported && sv is bool)
                                        {
                                            cachedSelected = (bool)sv;
                                        }
                                    }
                                    catch { }
                                    try
                                    {
                                        object ev = el.GetCachedPropertyValue(ExpandCollapsePattern.ExpandCollapseStateProperty, true);
                                        if (ev != null && ev != AutomationElement.NotSupported && (ev is ExpandCollapseState || ev is int))
                                        {
                                            var ec = (ExpandCollapseState)Convert.ToInt32(ev);
                                            cachedExpand = ec == ExpandCollapseState.Expanded
                                                ? "expanded"
                                                : (ec == ExpandCollapseState.Collapsed
                                                    ? "collapsed"
                                                    : (ec == ExpandCollapseState.PartiallyExpanded ? "partially_expanded" : "leaf"));
                                        }
                                    }
                                    catch { }
                                }

                                candidates.Add(new A11yCandidate
                                {
                                    Element = el,
                                    Role = role,
                                    Name = name,
                                    Desc = desc,
                                    Bx = br.X,
                                    By = br.Y,
                                    Bw = br.Width,
                                    Bh = br.Height,
                                    Focused = hasFocus,
                                    Enabled = info.IsEnabled,
                                    IsPassword = info.IsPassword,
                                    AutoId = autoId,
                                    RawOrder = candidates.Count,
                                    Partition = partition,
                                    IsCached = isCached,
                                    CachedToggleState = cachedToggle,
                                    CachedIsSelected = cachedSelected,
                                    CachedExpandCollapseState = cachedExpand
                                });
                            }
                        }

                        bool skipLeafChildren = depth > 0 && (role == "scroll_bar" || role == "thumb" || role == "separator" || role == "image");
                        if (depth < maxDepth && !skipLeafChildren)
                        {
                            bool expandedViaCache = false;
                            try
                            {
                                var holder = (depth == 0 && isCached) ? el : el.GetUpdatedCache(cacheReq);
                                var children = holder.CachedChildren;
                                if (children != null)
                                {
                                    int count = Math.Min(children.Count, 300);
                                    for (int cIdx = 0; cIdx < count; cIdx++)
                                    {
                                        if (walkWatch.ElapsedMilliseconds >= maxMs)
                                        {
                                            truncated = true;
                                            break;
                                        }
                                        queue.Enqueue(Tuple.Create(children[cIdx], depth + 1, true));
                                    }
                                    expandedViaCache = true;
                                }
                            }
                            catch
                            {
                                expandedViaCache = false;
                            }

                            if (!expandedViaCache)
                            {
                                AutomationElement child = walker.GetFirstChild(el);
                                int siblingGuard = 0;
                                while (child != null && siblingGuard < 300)
                                {
                                    if (walkWatch.ElapsedMilliseconds >= maxMs)
                                    {
                                        truncated = true;
                                        break;
                                    }
                                    queue.Enqueue(Tuple.Create(child, depth + 1, false));
                                    child = walker.GetNextSibling(child);
                                    siblingGuard++;
                                }
                            }
                        }
                    }
                    catch
                    {
                    }
                }
            }

            // Four-partition budget allocation: focus(25%), dirtyRegion(35%), interactive(25%), context(15%), redistributing slack.
            var buckets = new List<A11yCandidate>[]
            {
                new List<A11yCandidate>(),
                new List<A11yCandidate>(),
                new List<A11yCandidate>(),
                new List<A11yCandidate>()
            };
            for (int i = 0; i < candidates.Count; i++)
            {
                buckets[candidates[i].Partition].Add(candidates[i]);
            }

            int q0 = Math.Max(1, (int)Math.Floor(maxNodes * 0.25));
            int q1 = dirtyRegions.Count > 0 ? Math.Max(1, (int)Math.Floor(maxNodes * 0.35)) : 0;
            int q2 = Math.Max(1, (int)Math.Floor(maxNodes * 0.25));
            int q3 = Math.Max(0, maxNodes - (q0 + q1 + q2));
            int[] quotas = new[] { q0, q1, q2, q3 };

            var selected = new List<A11yCandidate>();
            var usedFlags = new bool[candidates.Count];
            var candidateIndexMap = new Dictionary<A11yCandidate, int>();
            for (int i = 0; i < candidates.Count; i++) candidateIndexMap[candidates[i]] = i;

            int[] partitionCounts = new int[4];
            for (int pIdx = 0; pIdx < 4; pIdx++)
            {
                int take = Math.Min(quotas[pIdx], buckets[pIdx].Count);
                for (int k = 0; k < take && selected.Count < maxNodes; k++)
                {
                    var cand = buckets[pIdx][k];
                    selected.Add(cand);
                    usedFlags[candidateIndexMap[cand]] = true;
                    partitionCounts[pIdx]++;
                }
            }
            // Redistribute remaining capacity prioritizing interactive & dirty candidates before passive text.
            for (int pass = 0; pass < 4 && selected.Count < maxNodes; pass++)
            {
                int[] order = new[] { 1, 2, 0, 3 };
                int bIdx = order[pass];
                for (int k = 0; k < buckets[bIdx].Count && selected.Count < maxNodes; k++)
                {
                    var cand = buckets[bIdx][k];
                    int rawIdx = candidateIndexMap[cand];
                    if (usedFlags[rawIdx]) continue;
                    usedFlags[rawIdx] = true;
                    selected.Add(cand);
                    partitionCounts[bIdx]++;
                }
            }
            selected.Sort(delegate(A11yCandidate a, A11yCandidate b) { return a.RawOrder.CompareTo(b.RawOrder); });

            if (candidates.Count > selected.Count) truncated = true;

            var localCache = new Dictionary<string, AutomationElement>();
            var elements = new List<Dictionary<string, object>>();
            for (int i = 0; i < selected.Count; i++)
            {
                var c = selected[i];
                string val = c.IsPassword ? null : ReadElementValueForRole(c.Element, c.Role);
                bool interesting = IsInteractiveRole(c.Role)
                    || !string.IsNullOrEmpty(c.Name)
                    || !string.IsNullOrEmpty(val)
                    || c.Focused;
                if (!interesting) continue;

                string eid = "e" + (elements.Count + 1);
                localCache[eid] = c.Element;

                double cx = c.Bx + c.Bw / 2.0;
                double cy = c.By + c.Bh / 2.0;
                int nx = Math.Max(0, Math.Min(1000, (int)Math.Round(((cx - winX) / winW) * 1000.0)));
                int ny = Math.Max(0, Math.Min(1000, (int)Math.Round(((cy - winY) / winH) * 1000.0)));

                var node = new Dictionary<string, object>
                {
                    { "id", eid },
                    { "role", c.Role },
                    { "bounds", RectObj(c.Bx, c.By, c.Bw, c.Bh) },
                    { "center", PointObj(cx, cy) },
                    { "normX", nx },
                    { "normY", ny },
                    { "enabled", c.Enabled },
                    { "focused", c.Focused },
                    { "sensitive", c.IsPassword }
                };
                if (!string.IsNullOrEmpty(c.Name)) node["title"] = Truncate(c.Name, 120);
                if (!string.IsNullOrEmpty(c.Desc)) node["description"] = Truncate(c.Desc, 120);
                if (!string.IsNullOrEmpty(c.AutoId)) node["automationId"] = Truncate(c.AutoId, 80);
                if (!string.IsNullOrEmpty(val)) node["value"] = Truncate(val, 120);
                if (!IsPassiveRole(c.Role))
                {
                    if (c.IsCached)
                    {
                        if (!string.IsNullOrEmpty(c.CachedToggleState)) node["toggleState"] = c.CachedToggleState;
                        if (c.CachedIsSelected.HasValue) node["isSelected"] = c.CachedIsSelected.Value;
                        if (!string.IsNullOrEmpty(c.CachedExpandCollapseState)) node["expandCollapseState"] = c.CachedExpandCollapseState;
                    }
                    AttachSemanticPatternsForRole(c.Element, c.Role, node, false);
                }
                elements.Add(node);
            }

            long cacheGeneration = StoreA11yCache(cacheWinKey, localCache);

            return new Dictionary<string, object>
            {
                { "pid", pid },
                { "windowId", cacheWinKey },
                { "generation", cacheGeneration },
                { "appName", appName },
                { "windowTitle", windowTitle },
                { "windowBounds", RectObj(winX, winY, winW, winH) },
                { "truncated", truncated },
                { "partitionCounts", new Dictionary<string, object>
                    {
                        { "focus", partitionCounts[0] },
                        { "dirty", partitionCounts[1] },
                        { "interactive", partitionCounts[2] },
                        { "context", partitionCounts[3] }
                    }
                },
                { "elements", elements }
            };
        }

        private static Dictionary<string, object> HandleObserveFused(Dictionary<string, object> p)
        {
            string capturePolicy = (GetString(p, "capturePolicy") ?? "always").ToLowerInvariant();
            bool includeA11y = GetBool(p, "includeA11y", true);
            int maxMs = Math.Max(500, Math.Min(12000, GetInt(p, "maxMs", 2500) + 1500));

            var totalWatch = Stopwatch.StartNew();
            ManualResetEventSlim mtaDone = null;
            var a11yWatch = Stopwatch.StartNew();
            int a11yMs = 0;
            int captureMs = 0;

            lock (MtaRequestLock)
            {
                if (includeA11y)
                {
                    mtaDone = DispatchAccessibilityTreeOnMtaAsync(p);
                }

                Dictionary<string, object> capRes = null;
                if (capturePolicy != "metadata_only")
                {
                    var capWatch = Stopwatch.StartNew();
                    capRes = HandleCapture(p);
                    captureMs = (int)capWatch.ElapsedMilliseconds;
                }

                Dictionary<string, object> a11yRes = null;
                if (mtaDone != null)
                {
                    try
                    {
                        a11yRes = AwaitMtaAccessibilityResult(mtaDone, maxMs);
                    }
                    catch
                    {
                        a11yRes = null;
                    }
                    a11yMs = (int)a11yWatch.ElapsedMilliseconds;
                }

                int wallMs = (int)totalWatch.ElapsedMilliseconds;
                int overlapMs = Math.Max(0, (a11yMs + captureMs) - wallMs);

                return new Dictionary<string, object>
                {
                    { "a11y", a11yRes },
                    { "capture", capRes },
                    { "capturePolicy", capturePolicy },
                    { "timings", new Dictionary<string, object>
                        {
                            { "wallMs", wallMs },
                            { "a11yMs", a11yMs },
                            { "captureMs", captureMs },
                            { "overlapMs", overlapMs }
                        }
                    }
                };
            }
        }
    }
}
