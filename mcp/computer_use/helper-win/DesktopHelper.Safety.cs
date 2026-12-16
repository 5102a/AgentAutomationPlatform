using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Threading;


namespace AapDesktopHelper
{
    internal static partial class Program
    {
        // =========================================================================
        // Track A: Zero-GDI 20ms SafetyMonitor (Human Takeover & Sensitive Window)
        // =========================================================================

        private static readonly object SafetySync = new object();
        private static readonly Stopwatch SafetyClock = Stopwatch.StartNew();
        private static ManualResetEventSlim SafetyStopEvent = null;
        private static Thread SafetyMonitorThread = null;
        private static volatile bool SafetyMonitorActive = false;
        private static volatile bool SafetyCursorBorrowed = false;
        private static volatile bool TaskRevokedByHuman = false;
        private static int ExpectedCursorX = 0;
        private static int ExpectedCursorY = 0;
        private static long ExpectedCursorUpdatedMs = 0;
        private static string SafetyTaskId = null;

        private static void RecordExpectedCursor(double x, double y, bool isRestore)
        {
            if (isRestore || string.IsNullOrEmpty(ActiveTaskId))
            {
                ClearExpectedCursor();
                return;
            }
            lock (SafetySync)
            {
                SafetyCursorBorrowed = true;
                ExpectedCursorX = (int)Math.Round(x);
                ExpectedCursorY = (int)Math.Round(y);
                ExpectedCursorUpdatedMs = SafetyClock.ElapsedMilliseconds;
            }
        }

        private static void ClearExpectedCursor()
        {
            lock (SafetySync)
            {
                SafetyCursorBorrowed = false;
                ExpectedCursorUpdatedMs = SafetyClock.ElapsedMilliseconds;
            }
        }

        private static void SafetyMonitorStart(string taskId, bool enabled)
        {
            SafetyMonitorStop();
            lock (SafetySync)
            {
                SafetyCursorBorrowed = false;
                ExpectedCursorX = 0;
                ExpectedCursorY = 0;
                ExpectedCursorUpdatedMs = 0;
                SafetyTaskId = taskId;
                if (!enabled)
                {
                    SafetyMonitorActive = false;
                    return;
                }
                SafetyStopEvent = new ManualResetEventSlim(false);
                SafetyMonitorActive = true;
                var stopSignal = SafetyStopEvent;
                var th = new Thread(() => SafetyMonitorLoop(taskId, stopSignal));
                th.IsBackground = true;
                SafetyMonitorThread = th;
                th.Start();
            }
        }

        private static void SafetyMonitorStop()
        {
            Thread toJoin = null;
            ManualResetEventSlim stopEv = null;
            lock (SafetySync)
            {
                SafetyMonitorActive = false;
                SafetyCursorBorrowed = false;
                toJoin = SafetyMonitorThread;
                stopEv = SafetyStopEvent;
                SafetyMonitorThread = null;
                SafetyStopEvent = null;
            }
            if (stopEv != null)
            {
                try { stopEv.Set(); } catch { }
            }
            if (toJoin != null && toJoin.IsAlive && !object.ReferenceEquals(toJoin, Thread.CurrentThread))
            {
                try { toJoin.Join(200); } catch { }
            }
            if (stopEv != null)
            {
                try { stopEv.Dispose(); } catch { }
            }
        }

        private static void SafetyMonitorLoop(string taskId, ManualResetEventSlim stopSignal)
        {
            IntPtr lastFgHwnd = IntPtr.Zero;
            bool lastSensitive = false;
            int outOfRangePolls = 0;

            while (SafetyMonitorActive && !stopSignal.IsSet && !TaskRevoked && !StdinClosed)
            {
                try
                {
                    IntPtr fgHwnd = GetForegroundWindow();
                    if (fgHwnd != IntPtr.Zero && fgHwnd != lastFgHwnd)
                    {
                        lastFgHwnd = fgHwnd;
                        uint fgPidVal;
                        GetWindowThreadProcessId(fgHwnd, out fgPidVal);
                        string appName = GetProcessNameSafe((int)fgPidVal);
                        string title = GetWindowTitle(fgHwnd);
                        lastSensitive = IsSensitiveWindow(appName, title);
                        if (lastSensitive)
                        {
                            TriggerSafetyRevocation("sensitive_window:" + appName, false, new POINT { X = 0, Y = 0 });
                            return;
                        }
                    }
                    else if (lastSensitive && fgHwnd != IntPtr.Zero)
                    {
                        TriggerSafetyRevocation("sensitive_window", false, new POINT { X = 0, Y = 0 });
                        return;
                    }

                    bool borrowed;
                    int expX;
                    int expY;
                    long expMs;
                    lock (SafetySync)
                    {
                        borrowed = SafetyCursorBorrowed;
                        expX = ExpectedCursorX;
                        expY = ExpectedCursorY;
                        expMs = ExpectedCursorUpdatedMs;
                    }

                    if (borrowed && (SafetyClock.ElapsedMilliseconds - expMs) >= 250)
                    {
                        POINT pt;
                        if (GetCursorPos(out pt))
                        {
                            int manhattan = Math.Abs(pt.X - expX) + Math.Abs(pt.Y - expY);
                            if (manhattan >= 180)
                            {
                                outOfRangePolls++;
                                if (outOfRangePolls >= 3)
                                {
                                    TriggerSafetyRevocation("human_cursor_takeover", true, pt);
                                    return;
                                }
                            }
                            else
                            {
                                outOfRangePolls = 0;
                            }
                        }
                    }
                    else
                    {
                        outOfRangePolls = 0;
                    }
                }
                catch
                {
                    // Transient query failure must not tear down monitor until explicitly stopped.
                }

                if (stopSignal.Wait(20)) break;
            }
        }

        private static void TriggerSafetyRevocation(string reason, bool humanTakeover, POINT cursorPt)
        {
            lock (TaskStateLock)
            {
                TaskRevoked = true;
                if (humanTakeover) TaskRevokedByHuman = true;
                TaskRevokedReason = reason;
            }
            SafetyMonitorActive = false;
            SignalActionInterrupt("abort:" + reason);
            EmitEvent("safety_revoked", new Dictionary<string, object>
            {
                { "taskId", SafetyTaskId ?? ActiveTaskId },
                { "reason", reason },
                { "humanTakeover", humanTakeover },
                { "cursor", PointObj(cursorPt.X, cursorPt.Y) }
            });
        }
    }
}
