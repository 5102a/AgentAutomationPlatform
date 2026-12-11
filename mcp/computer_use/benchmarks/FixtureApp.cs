using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace AapComputerBenchmarkFixture
{
    internal static partial class Program
    {
        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();

        [STAThread]
        private static void Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            string scene = GetArg(args, "--scene") ?? "workspace";
            string stateFile = GetArg(args, "--state-file") ?? Path.Combine(Path.GetTempPath(), "aap-cu-fixture-state.json");
            string dataDir = GetArg(args, "--data-dir");
            string titleOverride = GetArg(args, "--title");
            int x = GetIntArg(args, "--x", 120);
            int y = GetIntArg(args, "--y", 100);
            int w = GetIntArg(args, "--width", 760);
            int h = GetIntArg(args, "--height", 560);

            Form mainForm;
            switch (scene)
            {
                case "sensitive":
                    mainForm = BuildSensitiveForm(titleOverride ?? "Password Manager - 1Password Vault", x, y, 520, 340);
                    break;
                case "visual_qa":
                    mainForm = BuildVisualQaForm(stateFile, titleOverride ?? "AAP Visual QA Fixture", x, y, 720, 480);
                    break;
                case "source_window":
                    mainForm = BuildSourceWindowForm(stateFile, titleOverride ?? "AAP Source Window", x, y, 420, 260);
                    break;
                case "target_window":
                    mainForm = BuildTargetWindowForm(stateFile, titleOverride ?? "AAP Target Window", x, y, 460, 280);
                    break;
                case "canvas_vision":
                    mainForm = BuildCanvasVisionForm(stateFile, titleOverride ?? "AAP Vision Canvas Studio", x, y, 760, 520);
                    break;
                case "game_arena":
                    mainForm = BuildGameArenaForm(stateFile, titleOverride ?? "AAP Game Arena Fixture", x, y, 720, 480);
                    break;
                case "workspace":
                    mainForm = BuildWorkspaceForm(stateFile, titleOverride ?? "AAP Desktop Benchmark Studio", x, y, w, h);
                    break;
                case "inventory":
                    mainForm = BuildInventory(stateFile, dataDir, titleOverride ?? "AAP Dispatch Queue", x, y, w, h);
                    break;
                case "project_tree":
                    mainForm = BuildProjectTree(stateFile, titleOverride ?? "AAP Project Explorer", x, y, w, h);
                    break;
                case "editor":
                    mainForm = BuildEditor(stateFile, dataDir, titleOverride ?? "AAP Document Editor", x, y, w, h);
                    break;
                case "operations":
                    mainForm = BuildOperations(stateFile, dataDir, titleOverride ?? "AAP Operations Desk", x, y, w, h);
                    break;
                case "handoff_source":
                case "handoff_target":
                    bool source = scene == "handoff_source";
                    mainForm = BuildHandoff(stateFile, titleOverride ?? (source ? "AAP Handoff Source" : "AAP Handoff Destination"), x, y, source);
                    break;
                case "canvas_tools":
                    mainForm = BuildCanvasTools(stateFile, dataDir, titleOverride ?? "AAP Drawing Tools", x, y, w, h);
                    break;
                default:
                    throw new ArgumentException("Unknown desktop fixture scene: " + scene);
            }

            Application.Run(mainForm);
        }

        private static string GetArg(string[] args, string name)
        {
            for (int i = 0; i < args.Length - 1; i++)
            {
                if (args[i] == name) return args[i + 1];
            }
            return null;
        }

        private static int GetIntArg(string[] args, string name, int fallback)
        {
            string v = GetArg(args, name);
            int parsed;
            return int.TryParse(v, out parsed) ? parsed : fallback;
        }

        private static void SaveState(string stateFile, Dictionary<string, object> state)
        {
            try
            {
                string dir = Path.GetDirectoryName(stateFile);
                if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                File.WriteAllText(stateFile, Json.Serialize(state), new UTF8Encoding(false));
            }
            catch { }
        }

        private static Form BuildWorkspaceForm(string stateFile, string title, int x, int y, int w, int h)
        {
            var state = new Dictionary<string, object>
            {
                { "scene", "workspace" },
                { "title", "" },
                { "notes", "" },
                { "urgent", false },
                { "notify", false },
                { "priority", "Low" },
                { "env", "Prod" },
                { "scale", 25 },
                { "submitted", false },
                { "commandPaletteOpened", false },
                { "undoCount", 0 },
                { "contextMarked", false },
                { "doubleClicked", false },
                { "asyncLoaded", false },
                { "asyncConfirmed", false },
                { "selectedListItem", "" },
                { "dragDropped", false },
                { "modalAccepted", false }
            };
            SaveState(stateFile, state);

            var form = new Form
            {
                Text = title,
                StartPosition = FormStartPosition.Manual,
                Location = new Point(x, y),
                Size = new Size(w, h),
                KeyPreview = true,
                Font = new Font("Segoe UI", 9.5f)
            };

            var lblStatus = new Label
            {
                Name = "lblStatus",
                Text = "Status: Ready",
                Dock = DockStyle.Bottom,
                Height = 32,
                BackColor = Color.FromArgb(241, 245, 249),
                TextAlign = ContentAlignment.MiddleLeft,
                Padding = new Padding(10, 0, 0, 0)
            };
            form.Controls.Add(lblStatus);

            var tabs = new TabControl
            {
                Name = "mainTabs",
                Dock = DockStyle.Fill
            };
            form.Controls.Add(tabs);

            // --- Tab 1: Ticket Form ---
            var tabForm = new TabPage("Ticket Form");
            var txtTitle = new TextBox { Name = "txtTitle", AccessibleName = "Ticket Title", Location = new Point(140, 20), Width = 380 };
            var txtNotes = new TextBox { Name = "txtNotes", AccessibleName = "Ticket Notes", Location = new Point(140, 56), Width = 380, Height = 56, Multiline = true };
            var chkUrgent = new CheckBox { Name = "chkUrgent", Text = "Urgent", Location = new Point(140, 124), AutoSize = true };
            var chkNotify = new CheckBox { Name = "chkNotify", Text = "Email Notify", Location = new Point(250, 124), AutoSize = true };
            var rbLow = new RadioButton { Name = "rbLow", Text = "Low Priority", Location = new Point(140, 156), AutoSize = true, Checked = true };
            var rbHigh = new RadioButton { Name = "rbHigh", Text = "High Priority", Location = new Point(260, 156), AutoSize = true };
            var cmbEnv = new ComboBox { Name = "cmbEnv", AccessibleName = "Environment", Location = new Point(140, 192), Width = 180, DropDownStyle = ComboBoxStyle.DropDownList };
            cmbEnv.Items.AddRange(new object[] { "Prod", "Staging", "Dev" });
            cmbEnv.SelectedIndex = 0;

            var lblScaleVal = new Label { Name = "lblScaleVal", Text = "Scale: 25", Location = new Point(440, 236), AutoSize = true };
            var trkScale = new TrackBar { Name = "trkScale", AccessibleName = "Scale Slider", Location = new Point(140, 230), Width = 290, Minimum = 0, Maximum = 100, Value = 25, TickFrequency = 10 };
            trkScale.ValueChanged += (s, e) =>
            {
                state["scale"] = trkScale.Value;
                lblScaleVal.Text = "Scale: " + trkScale.Value;
                SaveState(stateFile, state);
            };

            var btnSubmit = new Button { Name = "btnSubmit", Text = "Submit Ticket", Location = new Point(140, 290), Width = 140, Height = 34 };
            btnSubmit.Click += (s, e) =>
            {
                state["title"] = txtTitle.Text;
                state["notes"] = txtNotes.Text;
                state["urgent"] = chkUrgent.Checked;
                state["notify"] = chkNotify.Checked;
                state["priority"] = rbHigh.Checked ? "High" : "Low";
                state["env"] = Convert.ToString(cmbEnv.SelectedItem);
                state["scale"] = trkScale.Value;
                state["submitted"] = true;
                lblStatus.Text = "Status: Ticket Submitted (" + txtTitle.Text + ")";
                SaveState(stateFile, state);
            };

            var btnOpenModal = new Button { Name = "btnOpenModal", Text = "Open Modal", Location = new Point(300, 290), Width = 130, Height = 34 };
            btnOpenModal.Click += (s, e) =>
            {
                using (var dlg = new Form
                {
                    Text = "Confirm Policy Dialog",
                    StartPosition = FormStartPosition.CenterParent,
                    Size = new Size(360, 180),
                    FormBorderStyle = FormBorderStyle.FixedDialog,
                    MaximizeBox = false,
                    MinimizeBox = false
                })
                {
                    dlg.Controls.Add(new Label { Text = "Please confirm policy acceptance to continue.", Location = new Point(24, 24), AutoSize = true });
                    var btnAccept = new Button { Name = "btnAcceptModal", Text = "Accept Policy", Location = new Point(100, 80), Width = 140, Height = 34 };
                    btnAccept.Click += (ms, me) =>
                    {
                        state["modalAccepted"] = true;
                        lblStatus.Text = "Status: Modal Accepted";
                        SaveState(stateFile, state);
                        dlg.DialogResult = DialogResult.OK;
                        dlg.Close();
                    };
                    dlg.Controls.Add(btnAccept);
                    dlg.ShowDialog(form);
                }
            };

            tabForm.Controls.AddRange(new Control[]
            {
                new Label { Text = "Title:", Location = new Point(24, 24), AutoSize = true }, txtTitle,
                new Label { Text = "Notes:", Location = new Point(24, 60), AutoSize = true }, txtNotes,
                chkUrgent, chkNotify, rbLow, rbHigh,
                new Label { Text = "Environment:", Location = new Point(24, 196), AutoSize = true }, cmbEnv,
                new Label { Text = "Scale:", Location = new Point(24, 236), AutoSize = true }, trkScale, lblScaleVal,
                btnSubmit, btnOpenModal
            });

            // --- Tab 2: Shortcuts & Pointer ---
            var tabKeys = new TabPage("Shortcuts & Pointer");
            var lblHotkeyState = new Label { Name = "lblHotkeyState", Text = "Command Palette: Closed", Location = new Point(24, 24), AutoSize = true };
            var btnCopyToken = new Button { Name = "btnCopyToken", Text = "Copy Token", Location = new Point(24, 60), Width = 140, Height = 34 };
            btnCopyToken.Click += (s, e) =>
            {
                Clipboard.SetText("AAP-CLIP-9527", TextDataFormat.UnicodeText);
                lblStatus.Text = "Status: Token Copied";
            };

            var ctxMenu = new ContextMenuStrip();
            var miMark = new ToolStripMenuItem("Mark Verified");
            miMark.Click += (s, e) =>
            {
                state["contextMarked"] = true;
                lblStatus.Text = "Status: Context Verified";
                SaveState(stateFile, state);
            };
            ctxMenu.Items.Add(miMark);

            var btnContextZone = new Button
            {
                Name = "btnContextZone",
                Text = "Right-Click Target Zone",
                Location = new Point(24, 120),
                Size = new Size(240, 70),
                BackColor = Color.FromArgb(224, 242, 254),
                ContextMenuStrip = ctxMenu
            };

            var btnDblZone = new Button
            {
                Name = "btnDblZone",
                Text = "Double-Click Card",
                Location = new Point(290, 120),
                Size = new Size(240, 70),
                BackColor = Color.FromArgb(254, 243, 199)
            };
            btnDblZone.DoubleClick += (s, e) =>
            {
                state["doubleClicked"] = true;
                btnDblZone.Text = "Double-Click Confirmed";
                lblStatus.Text = "Status: Double Clicked";
                SaveState(stateFile, state);
            };
            // Standard Button suppresses DoubleClick unless SetStyle is enabled; use a Panel/Label fallback via MouseDoubleClick on a Label inside or custom control:
            var lblDblCard = new Label
            {
                Name = "lblDblCard",
                AccessibleName = "Double-Click Card",
                Text = "Double-Click Card",
                Location = new Point(290, 120),
                Size = new Size(240, 70),
                BorderStyle = BorderStyle.FixedSingle,
                BackColor = Color.FromArgb(254, 243, 199),
                TextAlign = ContentAlignment.MiddleCenter
            };
            lblDblCard.DoubleClick += (s, e) =>
            {
                state["doubleClicked"] = true;
                lblDblCard.Text = "Double-Click Confirmed";
                lblStatus.Text = "Status: Double Clicked";
                SaveState(stateFile, state);
            };

            form.KeyDown += (s, e) =>
            {
                if (e.Control && e.KeyCode == Keys.K)
                {
                    state["commandPaletteOpened"] = true;
                    lblHotkeyState.Text = "Command Palette: OPENED";
                    lblStatus.Text = "Status: Command Palette Opened";
                    SaveState(stateFile, state);
                    e.Handled = true;
                }
                else if (e.Control && e.KeyCode == Keys.Z)
                {
                    state["undoCount"] = Convert.ToInt32(state["undoCount"]) + 1;
                    lblStatus.Text = "Status: Undo #" + state["undoCount"];
                    SaveState(stateFile, state);
                }
            };

            tabKeys.Controls.AddRange(new Control[] { lblHotkeyState, btnCopyToken, btnContextZone, lblDblCard });

            // --- Tab 3: Async & List ---
            var tabAsync = new TabPage("Async & List");
            var lblAsync = new Label { Name = "lblAsync", Text = "Async State: Idle", Location = new Point(24, 24), AutoSize = true };
            var btnConfirmSync = new Button { Name = "btnConfirmSync", Text = "Confirm Sync", Location = new Point(190, 56), Width = 140, Height = 34, Enabled = false };
            btnConfirmSync.Click += (s, e) =>
            {
                state["asyncConfirmed"] = true;
                lblStatus.Text = "Status: Async Confirmed";
                SaveState(stateFile, state);
            };
            var btnLoadAsync = new Button { Name = "btnLoadAsync", Text = "Load Async Data", Location = new Point(24, 56), Width = 150, Height = 34 };
            var asyncTimer = new Timer { Interval = 1200 };
            asyncTimer.Tick += (s, e) =>
            {
                asyncTimer.Stop();
                state["asyncLoaded"] = true;
                lblAsync.Text = "Async State: ASYNC_READY_42";
                btnConfirmSync.Enabled = true;
                lblStatus.Text = "Status: ASYNC_READY_42";
                SaveState(stateFile, state);
            };
            btnLoadAsync.Click += (s, e) =>
            {
                lblAsync.Text = "Async State: Loading...";
                asyncTimer.Start();
            };

            var lstItems = new ListBox { Name = "lstItems", AccessibleName = "Long Item List", Location = new Point(24, 110), Size = new Size(320, 220) };
            for (int i = 1; i <= 40; i++) lstItems.Items.Add(string.Format("Item-{0:D2}", i));
            lstItems.SelectedIndexChanged += (s, e) =>
            {
                state["selectedListItem"] = Convert.ToString(lstItems.SelectedItem);
                lblStatus.Text = "Status: Selected " + state["selectedListItem"];
                SaveState(stateFile, state);
            };
            tabAsync.Controls.AddRange(new Control[] { lblAsync, btnLoadAsync, btnConfirmSync, lstItems });

            // --- Tab 4: Drag & Drop ---
            var tabDrag = new TabPage("Drag & Drop");
            bool dragging = false;
            var lblDragSource = new Label
            {
                Name = "lblDragSource",
                AccessibleName = "Drag Source Card",
                Text = "Drag Me ->",
                Location = new Point(40, 80),
                Size = new Size(160, 80),
                BackColor = Color.FromArgb(191, 219, 254),
                BorderStyle = BorderStyle.FixedSingle,
                TextAlign = ContentAlignment.MiddleCenter
            };
            var lblDropTarget = new Label
            {
                Name = "lblDropTarget",
                AccessibleName = "Drop Target Zone",
                Text = "Drop Here",
                Location = new Point(360, 60),
                Size = new Size(220, 140),
                BackColor = Color.FromArgb(220, 252, 231),
                BorderStyle = BorderStyle.FixedSingle,
                TextAlign = ContentAlignment.MiddleCenter
            };
            lblDragSource.MouseDown += (s, e) => { if (e.Button == MouseButtons.Left) dragging = true; };
            lblDragSource.MouseUp += (s, e) =>
            {
                if (!dragging) return;
                dragging = false;
                Point screenPt = lblDragSource.PointToScreen(e.Location);
                Point targetPt = lblDropTarget.PointToClient(screenPt);
                if (lblDropTarget.ClientRectangle.Contains(targetPt))
                {
                    state["dragDropped"] = true;
                    lblDropTarget.Text = "DROP_SUCCESS";
                    lblStatus.Text = "Status: DROP_SUCCESS";
                    SaveState(stateFile, state);
                }
            };
            tabDrag.Controls.AddRange(new Control[] { lblDragSource, lblDropTarget });

            tabs.TabPages.AddRange(new[] { tabForm, tabKeys, tabAsync, tabDrag });
            return form;
        }

        private static Form BuildSensitiveForm(string title, int x, int y, int w, int h)
        {
            var form = new Form
            {
                Text = title,
                StartPosition = FormStartPosition.Manual,
                Location = new Point(x, y),
                Size = new Size(w, h),
                Font = new Font("Segoe UI", 10f)
            };
            form.Controls.Add(new Label { Text = "Master Password Required", Location = new Point(32, 32), AutoSize = true });
            form.Controls.Add(new TextBox { Name = "txtMasterPwd", UseSystemPasswordChar = true, Location = new Point(32, 72), Width = 320 });
            form.Controls.Add(new Button { Name = "btnUnlock", Text = "Unlock Vault", Location = new Point(32, 120), Width = 140, Height = 34 });
            return form;
        }

        private static Form BuildVisualQaForm(string stateFile, string title, int x, int y, int w, int h)
        {
            SaveState(stateFile, new Dictionary<string, object> { { "scene", "visual_qa" }, { "ready", true } });
            var form = new Form
            {
                Text = title,
                StartPosition = FormStartPosition.Manual,
                Location = new Point(x, y),
                Size = new Size(w, h),
                Font = new Font("Segoe UI", 10f)
            };
            form.Controls.Add(new Label { Name = "lblHeader", Text = "Release Acceptance Dashboard", Location = new Point(24, 20), AutoSize = true, Font = new Font("Segoe UI", 14f, FontStyle.Bold) });
            form.Controls.Add(new Button { Name = "btnBroken", Text = "ERROR: Broken Layout", Location = new Point(30, 90), Size = new Size(220, 44), BackColor = Color.FromArgb(254, 202, 202) });
            form.Controls.Add(new Label { Name = "lblUnaligned", Text = "Status: UNALIGNED", Location = new Point(360, 180), AutoSize = true, BackColor = Color.FromArgb(254, 240, 138), Padding = new Padding(8) });
            form.Controls.Add(new Button { Name = "btnHealthy", Text = "OK: Primary Action", Location = new Point(30, 260), Size = new Size(180, 36), BackColor = Color.FromArgb(187, 247, 208) });
            return form;
        }

        private static Form BuildSourceWindowForm(string stateFile, string title, int x, int y, int w, int h)
        {
            SaveState(stateFile, new Dictionary<string, object> { { "scene", "source_window" }, { "token", "WIN-SYNC-7788" } });
            var form = new Form
            {
                Text = title,
                StartPosition = FormStartPosition.Manual,
                Location = new Point(x, y),
                Size = new Size(w, h),
                Font = new Font("Segoe UI", 10f)
            };
            form.Controls.Add(new Label { Name = "lblSourceHint", Text = "Transfer this sync token to Target Window:", Location = new Point(24, 28), AutoSize = true });
            form.Controls.Add(new TextBox { Name = "txtSourceToken", AccessibleName = "Source Token", Text = "WIN-SYNC-7788", ReadOnly = true, Location = new Point(24, 70), Width = 280 });
            return form;
        }

        private static Form BuildTargetWindowForm(string stateFile, string title, int x, int y, int w, int h)
        {
            var state = new Dictionary<string, object> { { "scene", "target_window" }, { "syncedToken", "" }, { "submitted", false } };
            SaveState(stateFile, state);
            var form = new Form
            {
                Text = title,
                StartPosition = FormStartPosition.Manual,
                Location = new Point(x, y),
                Size = new Size(w, h),
                Font = new Font("Segoe UI", 10f)
            };
            form.Controls.Add(new Label { Text = "Paste or enter Sync Token:", Location = new Point(24, 24), AutoSize = true });
            var txtTarget = new TextBox { Name = "txtTargetToken", AccessibleName = "Target Sync Token", Location = new Point(24, 62), Width = 300 };
            var btnApply = new Button { Name = "btnApplyToken", Text = "Apply Token", Location = new Point(24, 112), Width = 140, Height = 34 };
            var lblOut = new Label { Name = "lblTargetStatus", Text = "Waiting...", Location = new Point(24, 166), AutoSize = true };
            btnApply.Click += (s, e) =>
            {
                state["syncedToken"] = txtTarget.Text.Trim();
                state["submitted"] = true;
                lblOut.Text = "Synced: " + state["syncedToken"];
                SaveState(stateFile, state);
            };
            form.Controls.AddRange(new Control[] { txtTarget, btnApply, lblOut });
            return form;
        }

        private static Form BuildCanvasVisionForm(string stateFile, string title, int x, int y, int w, int h)
        {
            var state = new Dictionary<string, object>
            {
                { "scene", "canvas_vision" },
                { "visionClicked", false },
                { "visualChanged", false },
                { "strokeDrawn", false },
                { "strokePoints", 0 },
                { "strokeLength", 0.0 }
            };
            SaveState(stateFile, state);

            var form = new Form
            {
                Text = title,
                StartPosition = FormStartPosition.Manual,
                Location = new Point(x, y),
                Size = new Size(w, h),
                BackColor = Color.White
            };

            var canvasRect = new Rectangle(24, 60, 380, 360);
            var actionBtnRect = new Rectangle(440, 80, 260, 72);
            var flashBtnRect = new Rectangle(440, 180, 260, 72);
            var signalRect = new Rectangle(440, 290, 260, 120);

            var stroke = new List<Point>();
            bool drawing = false;
            double totalDist = 0;
            bool signalGreen = false;

            var pb = new PictureBox { Dock = DockStyle.Fill, BackColor = Color.White };
            var flashTimer = new Timer { Interval = 900 };
            flashTimer.Tick += (s, e) =>
            {
                flashTimer.Stop();
                signalGreen = true;
                state["visualChanged"] = true;
                SaveState(stateFile, state);
                pb.Invalidate();
            };

            pb.Paint += (s, e) =>
            {
                var g = e.Graphics;
                g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
                using (var titleFont = new Font("Segoe UI", 13f, FontStyle.Bold))
                using (var btnFont = new Font("Segoe UI", 12f, FontStyle.Bold))
                using (var darkBrush = new SolidBrush(Color.FromArgb(15, 23, 42)))
                using (var whiteBrush = new SolidBrush(Color.White))
                {
                    g.DrawString("Pure Vision Canvas (Zero Child A11y)", titleFont, darkBrush, 24, 16);

                    g.FillRectangle(new SolidBrush(Color.FromArgb(248, 250, 252)), canvasRect);
                    g.DrawRectangle(new Pen(Color.FromArgb(51, 65, 85), 2f), canvasRect);
                    g.DrawString("DRAW AREA", btnFont, new SolidBrush(Color.FromArgb(148, 163, 184)), canvasRect.X + 120, canvasRect.Y + 16);

                    if (stroke.Count >= 2)
                    {
                        using (var pen = new Pen(Color.FromArgb(37, 99, 235), 4f))
                        {
                            g.DrawLines(pen, stroke.ToArray());
                        }
                    }

                    bool clicked = Convert.ToBoolean(state["visionClicked"]);
                    g.FillRectangle(new SolidBrush(clicked ? Color.FromArgb(16, 185, 129) : Color.FromArgb(37, 99, 235)), actionBtnRect);
                    g.DrawString(clicked ? "VISION CLICKED" : "VISION ACTION", btnFont, whiteBrush, actionBtnRect.X + 54, actionBtnRect.Y + 24);

                    g.FillRectangle(new SolidBrush(Color.FromArgb(245, 158, 11)), flashBtnRect);
                    g.DrawString("TRIGGER FLASH", btnFont, whiteBrush, flashBtnRect.X + 54, flashBtnRect.Y + 24);

                    g.FillRectangle(new SolidBrush(signalGreen ? Color.FromArgb(34, 197, 94) : Color.FromArgb(203, 213, 225)), signalRect);
                    g.DrawRectangle(new Pen(Color.FromArgb(71, 85, 105), 2f), signalRect);
                    g.DrawString(signalGreen ? "SIGNAL ACTIVE" : "SIGNAL IDLE", btnFont, darkBrush, signalRect.X + 64, signalRect.Y + 46);
                }
            };

            pb.MouseDown += (s, e) =>
            {
                if (e.Button != MouseButtons.Left) return;
                if (actionBtnRect.Contains(e.Location))
                {
                    state["visionClicked"] = true;
                    SaveState(stateFile, state);
                    pb.Invalidate();
                    return;
                }
                if (flashBtnRect.Contains(e.Location))
                {
                    flashTimer.Start();
                    return;
                }
                if (canvasRect.Contains(e.Location))
                {
                    drawing = true;
                    stroke.Clear();
                    totalDist = 0;
                    stroke.Add(e.Location);
                    pb.Invalidate();
                }
            };
            pb.MouseMove += (s, e) =>
            {
                if (!drawing) return;
                if (stroke.Count > 0)
                {
                    var prev = stroke[stroke.Count - 1];
                    totalDist += Math.Sqrt(Math.Pow(e.X - prev.X, 2) + Math.Pow(e.Y - prev.Y, 2));
                }
                stroke.Add(e.Location);
                pb.Invalidate();
            };
            pb.MouseUp += (s, e) =>
            {
                if (!drawing) return;
                drawing = false;
                state["strokePoints"] = stroke.Count;
                state["strokeLength"] = Math.Round(totalDist, 1);
                if (stroke.Count >= 5 && totalDist >= 120.0)
                {
                    state["strokeDrawn"] = true;
                }
                SaveState(stateFile, state);
                pb.Invalidate();
            };

            form.Controls.Add(pb);
            return form;
        }

        private static Form BuildGameArenaForm(string stateFile, string title, int x, int y, int w, int h)
        {
            var state = new Dictionary<string, object>
            {
                { "scene", "game_arena" },
                { "heldW", false },
                { "holdDurationMs", 0 },
                { "mouseMoved", false },
                { "playerX", 360 },
                { "playerY", 240 }
            };
            SaveState(stateFile, state);

            var form = new Form
            {
                Text = title,
                StartPosition = FormStartPosition.Manual,
                Location = new Point(x, y),
                Size = new Size(w, h),
                KeyPreview = true,
                BackColor = Color.FromArgb(15, 23, 42)
            };

            DateTime? wDownAt = null;
            int px = 360, py = 240;
            int moveCount = 0;

            form.KeyDown += (s, e) =>
            {
                if (e.KeyCode == Keys.W)
                {
                    if (!wDownAt.HasValue) wDownAt = DateTime.UtcNow;
                    py = Math.Max(40, py - 8);
                    state["playerY"] = py;
                    int elapsed = (int)(DateTime.UtcNow - wDownAt.Value).TotalMilliseconds;
                    if (elapsed >= 200)
                    {
                        state["heldW"] = true;
                        state["holdDurationMs"] = elapsed;
                        SaveState(stateFile, state);
                    }
                    form.Invalidate();
                }
            };
            form.KeyUp += (s, e) =>
            {
                if (e.KeyCode == Keys.W && wDownAt.HasValue)
                {
                    int elapsed = (int)(DateTime.UtcNow - wDownAt.Value).TotalMilliseconds;
                    wDownAt = null;
                    state["holdDurationMs"] = elapsed;
                    if (elapsed >= 200) state["heldW"] = true;
                    SaveState(stateFile, state);
                    form.Invalidate();
                }
            };
            form.MouseMove += (s, e) =>
            {
                moveCount++;
                if (moveCount >= 2 && !Convert.ToBoolean(state["mouseMoved"]))
                {
                    state["mouseMoved"] = true;
                    SaveState(stateFile, state);
                }
            };
            form.Paint += (s, e) =>
            {
                using (var f = new Font("Segoe UI", 11f, FontStyle.Bold))
                using (var wb = new SolidBrush(Color.White))
                using (var pb = new SolidBrush(Color.FromArgb(56, 189, 248)))
                {
                    e.Graphics.DrawString("Game Arena — Hold W (>=200ms) & Move Camera", f, wb, 20, 16);
                    e.Graphics.FillEllipse(pb, px - 18, py - 18, 36, 36);
                }
            };

            return form;
        }
    }
}
