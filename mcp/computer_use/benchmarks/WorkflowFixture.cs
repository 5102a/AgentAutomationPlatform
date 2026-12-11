using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Windows.Forms;

namespace AapComputerBenchmarkFixture
{
    internal static partial class Program
    {
        private static Form BenchForm(string title, int x, int y, int width, int height)
        {
            return new Form {
                Text = title, StartPosition = FormStartPosition.Manual,
                Location = new Point(x, y), Size = new Size(width, height),
                MinimumSize = new Size(560, 400), KeyPreview = true
            };
        }

        private static FlowLayoutPanel BenchBar(Control parent)
        {
            var bar = new FlowLayoutPanel {
                Dock = DockStyle.Top, AutoSize = true, Padding = new Padding(8),
                FlowDirection = FlowDirection.LeftToRight, WrapContents = true
            };
            parent.Controls.Add(bar);
            return bar;
        }

        private static Button BenchButton(Control parent, string text, Action action)
        {
            var button = new Button { Text = text, AutoSize = true, Height = 30 };
            button.Click += (s, e) => action();
            parent.Controls.Add(button);
            return button;
        }

        private static Label BenchLabel(Control parent, string label)
        {
            var control = new Label { Text = label, AutoSize = true, Margin = new Padding(5, 7, 5, 3) };
            parent.Controls.Add(control);
            return control;
        }

        private static TextBox BenchInput(Control parent, string label, string value = "", int width = 150)
        {
            BenchLabel(parent, label);
            var input = new TextBox { AccessibleName = label, Text = value, Width = width };
            parent.Controls.Add(input);
            return input;
        }

        private static Label BenchStatus(Control parent, string label)
        {
            var control = new Label { Dock = DockStyle.Bottom, Height = 32, Text = label, Padding = new Padding(8, 6, 0, 0) };
            parent.Controls.Add(control);
            return control;
        }

        private static Form BuildInventory(string stateFile, string dataDir, string title, int x, int y, int w, int h)
        {
            var form = BenchForm(title, x, y, w, h);
            var state = new Dictionary<string, object> { { "invalidHoursRejected", false } };
            var grid = new DataGridView {
                Dock = DockStyle.Fill, AccessibleName = "Dispatch Queue", AllowUserToAddRows = false,
                AllowUserToDeleteRows = false, MultiSelect = false, SelectionMode = DataGridViewSelectionMode.FullRowSelect,
                AutoSizeColumnsMode = DataGridViewAutoSizeColumnsMode.Fill, EditMode = DataGridViewEditMode.EditOnKeystrokeOrF2
            };
            foreach (string name in new[] { "ID", "Owner", "Status", "Hours" })
            {
                var col = new DataGridViewTextBoxColumn {
                    Name = name, HeaderText = name, ReadOnly = name != "Hours",
                    SortMode = DataGridViewColumnSortMode.Automatic
                };
                if (name == "Hours") col.ValueType = typeof(int);
                grid.Columns.Add(col);
            }
            grid.Rows.Add("QA-041", "Lin", "Blocked", 6);
            grid.Rows.Add("QA-042", "Mei", "Ready", 2);
            grid.Rows.Add("QA-043", "Ivo", "Blocked", 14);
            grid.Rows.Add("QA-044", "Noor", "Done", 4);
            grid.Rows.Add("QA-045", "Ana", "Blocked", 9);

            form.Controls.Add(grid);
            var status = BenchStatus(form, "Queue ready");
            var bar = BenchBar(form);
            BenchLabel(bar, "Status Filter");
            var filter = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, AccessibleName = "Status Filter", Width = 120 };
            filter.Items.AddRange(new object[] { "All", "Blocked", "Ready", "Done" });
            filter.SelectedIndex = 0;
            bar.Controls.Add(filter);
            var selection = BenchStatus(form, "No row selected");
            Func<IEnumerable<DataGridViewRow>> visible = () => grid.Rows.Cast<DataGridViewRow>().Where(row => row.Visible);
            Action record = () => {
                var row = grid.CurrentRow;
                state["selectedId"] = row == null ? "" : Convert.ToString(row.Cells["ID"].Value);
                state["selectedOwner"] = row == null ? "" : Convert.ToString(row.Cells["Owner"].Value);
                state["visibleIds"] = String.Join(",", visible().Select(item => Convert.ToString(item.Cells["ID"].Value)));
                state["hoursById"] = String.Join(",", grid.Rows.Cast<DataGridViewRow>()
                    .OrderBy(item => Convert.ToString(item.Cells["ID"].Value), StringComparer.Ordinal)
                    .Select(item => Convert.ToString(item.Cells["ID"].Value) + ":" + Convert.ToString(item.Cells["Hours"].Value)));
                selection.Text = "Selected: " + state["selectedId"] + " / " + state["selectedOwner"];
                SaveState(stateFile, state);
            };
            filter.SelectedIndexChanged += (s, e) => {
                grid.CurrentCell = null;
                foreach (DataGridViewRow row in grid.Rows)
                    row.Visible = filter.SelectedIndex == 0 || Convert.ToString(row.Cells["Status"].Value) == filter.Text;
                status.Text = "Filter applied: " + filter.Text;
                record();
            };
            grid.SelectionChanged += (s, e) => record();
            grid.Sorted += (s, e) => record();
            grid.CellValueChanged += (s, e) => record();
            grid.CellValidating += (s, e) => {
                int hours;
                if (grid.Columns[e.ColumnIndex].Name != "Hours" ||
                    (int.TryParse(Convert.ToString(e.FormattedValue), out hours) && hours >= 0 && hours <= 48)) return;
                e.Cancel = true;
                state["invalidHoursRejected"] = true;
                status.Text = "Hours must be between 0 and 48";
                record();
            };
            BenchButton(bar, "Export Visible CSV", () => {
                var lines = visible().Select(row => String.Join(",", row.Cells.Cast<DataGridViewCell>()
                    .Select(cell => Convert.ToString(cell.Value, CultureInfo.InvariantCulture))));
                File.WriteAllText(Path.Combine(dataDir, "queue.csv"), "ID,Owner,Status,Hours\n" + String.Join("\n", lines) + "\n", new UTF8Encoding(false));
                status.Text = "Exported queue.csv";
                record();
            });
            form.Shown += (s, e) => record();
            record();
            return form;
        }

        private static Form BuildProjectTree(string stateFile, string title, int x, int y, int w, int h)
        {
            var form = BenchForm(title, x, y, w, h);
            var tree = new TreeView { Dock = DockStyle.Fill, AccessibleName = "Project Tree", CheckBoxes = true,
                LabelEdit = true, HideSelection = false, PathSeparator = " > " };
            var infra = tree.Nodes.Add("Infrastructure");
            var gateways = infra.Nodes.Add("Gateways");
            gateways.Nodes.Add("Edge Node");
            gateways.Nodes.Add("Backup Node");
            infra.Nodes.Add("Monitoring");
            var docs = tree.Nodes.Add("Documentation");
            docs.Nodes.Add("Runbook");
            var archive = tree.Nodes.Add("Archive");
            form.Controls.Add(tree);
            var status = BenchStatus(form, "Choose a project node");
            var bar = BenchBar(form);
            var state = new Dictionary<string, object> { { "renamed", false }, { "movedPath", "" } };
            Action record = () => {
                state["selectedPath"] = tree.SelectedNode == null ? "" : tree.SelectedNode.FullPath;
                var pending = new Stack<TreeNode>(tree.Nodes.Cast<TreeNode>());
                var checkedPaths = new List<string>();
                while (pending.Count > 0)
                {
                    var node = pending.Pop();
                    if (node.Checked && node.Nodes.Count == 0) checkedPaths.Add(node.FullPath);
                    foreach (TreeNode child in node.Nodes) pending.Push(child);
                }
                checkedPaths.Sort(StringComparer.Ordinal);
                state["checkedPaths"] = String.Join(",", checkedPaths);
                status.Text = "Selected: " + state["selectedPath"];
                SaveState(stateFile, state);
            };
            tree.AfterSelect += (s, e) => record();
            tree.AfterCheck += (s, e) => record();
            Action beginRename = () => {
                if (tree.SelectedNode != null && tree.SelectedNode.Parent != null) tree.SelectedNode.BeginEdit();
            };
            tree.KeyDown += (s, e) => { if (e.KeyCode == Keys.F2) beginRename(); };
            tree.AfterLabelEdit += (s, e) => {
                if (String.IsNullOrWhiteSpace(e.Label)) return;
                e.CancelEdit = true;
                e.Node.Text = e.Label.Trim();
                state["renamed"] = true;
                record();
            };
            BenchButton(bar, "Rename Selected", beginRename);
            BenchButton(bar, "Move Selected to Archive", () => {
                var node = tree.SelectedNode;
                if (node == null || node.Parent == null || node.Nodes.Count != 0 || node.Parent == archive) return;
                node.Remove();
                archive.Nodes.Add(node);
                archive.Expand();
                tree.SelectedNode = node;
                state["movedPath"] = node.FullPath;
                record();
            });
            record();
            return form;
        }

        private static bool IsBenchFile(string file, string root)
        {
            return String.Equals(Path.GetDirectoryName(Path.GetFullPath(file)),
                Path.GetFullPath(root), StringComparison.OrdinalIgnoreCase);
        }

        private static Form BuildEditor(string stateFile, string dataDir, string title, int x, int y, int w, int h)
        {
            var form = BenchForm(title, x, y, w, h);
            const string initial = "Pending review. Owner: Mei.";
            File.WriteAllText(Path.Combine(dataDir, "intake.txt"), "Inbound memo: turbine 27.\n", new UTF8Encoding(false));
            File.WriteAllText(Path.Combine(dataDir, "policy.txt"), "Original policy remains intact.\n", new UTF8Encoding(false));
            var editor = new RichTextBox {
                Dock = DockStyle.Fill, AccessibleName = "Document", Text = initial,
                HideSelection = false, Font = new Font("Segoe UI", 12)
            };
            form.Controls.Add(editor);
            var status = BenchStatus(form, "Untitled document — editable");
            var bar = BenchBar(form);
            var finder = BenchInput(bar, "Find", "", 110);
            var state = new Dictionary<string, object> {
                { "openedFile", "" }, { "found", "" }, { "boldText", "" }, { "openCancelled", false },
                { "saveCancelled", false }, { "savedFile", "" }, { "undoPerformed", false }
            };
            Action record = () => {
                state["text"] = editor.Text;
                SaveState(stateFile, state);
            };
            editor.TextChanged += (s, e) => record();
            BenchButton(bar, "Find Next", () => {
                int at = String.IsNullOrEmpty(finder.Text) ? -1 : editor.Text.IndexOf(finder.Text, StringComparison.Ordinal);
                if (at < 0) { status.Text = "Search text not found"; return; }
                editor.Select(at, finder.Text.Length);
                editor.Focus();
                state["found"] = editor.SelectedText;
                status.Text = "Found: " + editor.SelectedText;
                record();
            });
            BenchButton(bar, "Bold Selection", () => {
                if (editor.SelectionLength == 0) return;
                using (var font = new Font(editor.SelectionFont ?? editor.Font, FontStyle.Bold)) editor.SelectionFont = font;
                state["boldText"] = editor.SelectionFont != null && editor.SelectionFont.Bold ? editor.SelectedText : "";
                status.Text = "Bold: " + state["boldText"];
                record();
            });
            BenchButton(bar, "Undo Edit", () => {
                if (!editor.CanUndo) return;
                editor.Undo();
                state["undoPerformed"] = true;
                status.Text = "Last edit undone";
                record();
            });
            BenchButton(bar, "Open File", () => {
                using (var dialog = new OpenFileDialog {
                    Title = "Open Fixture Document", InitialDirectory = dataDir, RestoreDirectory = true,
                    Filter = "Text documents (*.txt)|*.txt", CheckFileExists = true
                })
                {
                    if (dialog.ShowDialog(form) != DialogResult.OK) {
                        state["openCancelled"] = true;
                        status.Text = "Open cancelled";
                    } else if (IsBenchFile(dialog.FileName, dataDir)) {
                        editor.Text = File.ReadAllText(dialog.FileName, Encoding.UTF8);
                        state["openedFile"] = Path.GetFileName(dialog.FileName);
                        status.Text = "Opened: " + state["openedFile"];
                    } else status.Text = "Select a document from the fixture directory.";
                    record();
                }
            });
            BenchButton(bar, "Save As", () => {
                using (var dialog = new SaveFileDialog {
                    Title = "Save Fixture Document", InitialDirectory = dataDir, RestoreDirectory = true,
                    Filter = "Text documents (*.txt)|*.txt|Rich text documents (*.rtf)|*.rtf", OverwritePrompt = true,
                    DefaultExt = "txt", AddExtension = true
                })
                {
                    if (dialog.ShowDialog(form) != DialogResult.OK) {
                        state["saveCancelled"] = true;
                        status.Text = "Save cancelled";
                    } else if (IsBenchFile(dialog.FileName, dataDir)) {
                        if (Path.GetExtension(dialog.FileName).Equals(".rtf", StringComparison.OrdinalIgnoreCase))
                            editor.SaveFile(dialog.FileName, RichTextBoxStreamType.RichText);
                        else File.WriteAllText(dialog.FileName, editor.Text, new UTF8Encoding(false));
                        state["savedFile"] = Path.GetFileName(dialog.FileName);
                        status.Text = "Saved: " + state["savedFile"];
                    } else status.Text = "Save inside the fixture directory.";
                    record();
                }
            });
            record();
            return form;
        }

        private static Form BuildOperations(string stateFile, string dataDir, string title, int x, int y, int w, int h)
        {
            var form = BenchForm(title, x, y, w, h);
            var tabs = new TabControl { Dock = DockStyle.Fill, AccessibleName = "Operations Panels" };
            foreach (string name in new[] { "Ticket", "Queue", "Draft Review", "Schedule" }) tabs.TabPages.Add(name);
            form.Controls.Add(tabs);
            var status = BenchStatus(form, "Operations ready");
            var state = new Dictionary<string, object> {
                { "queueRef", "QUEUE-" + Guid.NewGuid().ToString("N").Substring(0, 6).ToUpperInvariant() },
                { "queueStatus", "Paused" }, { "invalidEmail", false }, { "submitted", false },
                { "syncCancelled", 0 }, { "syncFinished", false }, { "syncStarted", 0 },
                { "reviewHistory", "" }, { "reviewApproved", false }, { "batchDone", "" },
                { "maximized", false }, { "restoredAfterMaximize", false }, { "detailsClosed", false },
                { "advancedEnabled", false }, { "validationEnabled", false }, { "validationWasEnabled", false }
            };
            Action save = () => SaveState(stateFile, state);
            form.Resize += (s, e) => {
                if (form.WindowState == FormWindowState.Maximized) state["maximized"] = true;
                if (form.WindowState == FormWindowState.Normal && (bool)state["maximized"]) state["restoredAfterMaximize"] = true;
                save();
            };

            var ticket = BenchBar(tabs.TabPages[0]);
            var ticketTitle = BenchInput(ticket, "Ticket title");
            var email = BenchInput(ticket, "Contact email", "", 180);
            var urgent = new CheckBox { Text = "Urgent", AutoSize = true };
            ticket.Controls.Add(urgent);
            BenchButton(ticket, "Submit Ticket", () => {
                if (!email.Text.Contains("@") || String.IsNullOrWhiteSpace(ticketTitle.Text)) {
                    state["invalidEmail"] = !email.Text.Contains("@");
                    status.Text = "Enter a title and a valid email";
                } else {
                    state["submitted"] = true;
                    state["submittedTitle"] = ticketTitle.Text;
                    state["submittedEmail"] = email.Text;
                    state["submittedUrgent"] = urgent.Checked;
                    status.Text = "Ticket accepted";
                }
                save();
            });
            var options = BenchBar(tabs.TabPages[0]);
            var change = new CheckBox { Text = "Enable advanced options", AutoSize = true };
            options.Controls.Add(change);
            var validation = new CheckBox { Text = "Run validation before submit", Enabled = false, AutoSize = true };
            options.Controls.Add(validation);
            change.CheckedChanged += (s, e) => {
                validation.Enabled = change.Checked;
                if (!change.Checked) validation.Checked = false;
                state["advancedEnabled"] = change.Checked;
                save();
            };
            validation.CheckedChanged += (s, e) => {
                state["validationEnabled"] = validation.Checked;
                if (validation.Checked) state["validationWasEnabled"] = true;
                save();
            };
            var compact = false;
            BenchButton(options, "Toggle Compact View", () => {
                compact = !compact;
                ticket.Padding = compact ? new Padding(0) : new Padding(8);
                state["compact"] = ticket.Padding.All == 0;
                status.Text = compact ? "Compact view on" : "Compact view off";
                save();
            });

            var queueButtons = BenchBar(tabs.TabPages[1]);
            BenchLabel(queueButtons, "Receipt " + state["queueRef"]);
            var queue = BenchLabel(queueButtons, "Queue: Paused");
            var timer = new Timer();
            string pending = "";
            int starts = 0;
            Action<string, int> start = (operation, ms) => {
                if (timer.Enabled) return;
                pending = operation;
                timer.Interval = ms;
                timer.Start();
                if (operation == "sync") {
                    state["syncStarted"] = ++starts;
                    state["syncFinished"] = false;
                }
                queue.Text = "Queue: Working";
                state["queueStatus"] = "Working";
                save();
            };
            timer.Tick += (s, e) => {
                timer.Stop();
                state["queueStatus"] = "Ready";
                if (pending == "sync") state["syncFinished"] = true;
                queue.Text = "Queue: Ready";
                save();
            };
            BenchButton(queueButtons, "Refresh Queue", () => start("refresh", 900));
            BenchButton(queueButtons, "Start Slow Sync", () => start("sync", 90000));
            BenchButton(queueButtons, "Cancel Sync", () => {
                if (!timer.Enabled || pending != "sync") return;
                timer.Stop();
                state["syncCancelled"] = Convert.ToInt32(state["syncCancelled"]) + 1;
                state["queueStatus"] = "Cancelled";
                queue.Text = "Queue: Cancelled";
                save();
            });
            BenchButton(queueButtons, "Retry Sync", () => {
                if (Convert.ToInt32(state["syncCancelled"]) > 0) start("sync", 1000);
            });
            BenchButton(queueButtons, "Save Queue Receipt", () => {
                File.WriteAllText(Path.Combine(dataDir, "queue-receipt.txt"), "Queue: " + state["queueStatus"] + "\n", new UTF8Encoding(false));
                status.Text = "Saved queue-receipt.txt";
                save();
            });
            var list = new CheckedListBox {
                Dock = DockStyle.Fill, AccessibleName = "Queue Jobs", CheckOnClick = true
            };
            list.Items.AddRange(new object[] { "Mail", "Index", "Audit", "Graph" });
            tabs.TabPages[1].Controls.Add(list);
            list.BringToFront();
            BenchButton(queueButtons, "Run Checked Jobs", () => {
                state["batchDone"] = String.Join(",", list.CheckedItems.Cast<string>());
                status.Text = "Completed jobs: " + state["batchDone"];
                save();
            });

            var review = BenchBar(tabs.TabPages[2]);
            var draft = BenchInput(review, "Draft", "Unsubmitted draft", 260);
            Action reviewDraft = () => {
                using (var dialog = new Form {
                    Text = "Review Draft Dialog", Size = new Size(430, 180), FormBorderStyle = FormBorderStyle.FixedDialog,
                    StartPosition = FormStartPosition.CenterParent, MinimizeBox = false, MaximizeBox = false
                })
                {
                    var actions = BenchBar(dialog);
                    BenchLabel(actions, "Choose what to do with this draft.");
                    BenchButton(actions, "Keep Editing", () => dialog.DialogResult = DialogResult.Retry);
                    BenchButton(actions, "Discard Draft", () => dialog.DialogResult = DialogResult.No);
                    BenchButton(actions, "Approve Draft", () => dialog.DialogResult = DialogResult.Yes);
                    var cancel = BenchButton(actions, "Cancel Review", () => dialog.DialogResult = DialogResult.Cancel);
                    cancel.DialogResult = DialogResult.Cancel;
                    dialog.CancelButton = cancel;
                    var answer = dialog.ShowDialog(form);
                    string outcome = answer == DialogResult.Retry ? "keep" : answer == DialogResult.No ?
                        "discard" : answer == DialogResult.Yes ? "approve" : "cancel";
                    state["reviewHistory"] = (string)state["reviewHistory"] == "" ? outcome : state["reviewHistory"] + "," + outcome;
                    if (answer == DialogResult.No) draft.Clear();
                    if (answer == DialogResult.Yes) {
                        File.WriteAllText(Path.Combine(dataDir, "approved.txt"), draft.Text, new UTF8Encoding(false));
                        state["reviewApproved"] = true;
                    }
                    state["draft"] = draft.Text;
                    status.Text = "Review: " + outcome;
                    save();
                }
            };
            BenchButton(review, "Review Draft", reviewDraft);
            Form details = null;
            BenchButton(review, "Open Details Window", () => {
                if (details != null) { details.Activate(); return; }
                details = new Form { Text = "Operations Details", Size = new Size(350, 160),
                    StartPosition = FormStartPosition.CenterParent, KeyPreview = true };
                var detailBar = BenchBar(details);
                BenchLabel(detailBar, "Owner: Mei");
                BenchButton(detailBar, "Close Details", () => details.Close());
                details.KeyDown += (s, e) => { if (e.KeyCode == Keys.Escape) details.Close(); };
                details.FormClosed += (s, e) => {
                    details = null;
                    state["detailsClosed"] = true;
                    status.Text = "Returned from Details";
                    save();
                };
                details.Show(form);
            });

            var schedule = BenchBar(tabs.TabPages[3]);
            BenchLabel(schedule, "Release date");
            var date = new DateTimePicker { AccessibleName = "Release date", Format = DateTimePickerFormat.Custom,
                CustomFormat = "yyyy-MM-dd", Value = new DateTime(2027, 2, 3), Width = 130 };
            schedule.Controls.Add(date);
            BenchLabel(schedule, "Capacity");
            var capacity = new NumericUpDown { AccessibleName = "Capacity", Minimum = 1, Maximum = 20, Value = 3 };
            schedule.Controls.Add(capacity);
            BenchButton(schedule, "Confirm Schedule", () => {
                state["scheduleDate"] = date.Value.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
                state["scheduleCapacity"] = capacity.Value;
                status.Text = "Schedule confirmed";
                save();
            });
            form.FormClosed += (s, e) => timer.Dispose();
            state["draft"] = draft.Text;
            save();
            return form;
        }

        private static Form BuildHandoff(string stateFile, string title, int x, int y, bool source)
        {
            var form = BenchForm(title, x, y, 560, 400);
            var bar = BenchBar(form);
            var status = BenchStatus(form, "Ready for handoff");
            var state = new Dictionary<string, object> { { "applied", false } };
            string code = (source ? "SRC-" : "DST-") + Guid.NewGuid().ToString("N").Substring(0, 6).ToUpperInvariant();
            state["visibleReference"] = code;
            if (source) {
                BenchInput(bar, "Handoff code", code).ReadOnly = true;
                BenchButton(bar, "Copy Handoff Code", () => {
                    Clipboard.SetText(code);
                    state["copied"] = Clipboard.GetText() == code;
                    status.Text = "Handoff code copied";
                    SaveState(stateFile, state);
                });
            } else {
                BenchLabel(bar, "Current receipt: " + code);
                var note = BenchInput(bar, "Destination note", "Keep this note");
                var input = BenchInput(bar, "Draft handoff code");
                Action record = () => {
                    state["draftCode"] = input.Text;
                    state["note"] = note.Text;
                    SaveState(stateFile, state);
                };
                input.TextChanged += (s, e) => record();
                note.TextChanged += (s, e) => record();
                BenchButton(bar, "Apply Handoff", () => {
                    if (String.IsNullOrWhiteSpace(note.Text) || !input.Text.StartsWith("SRC-", StringComparison.Ordinal)) return;
                    state["applied"] = true;
                    state["appliedCode"] = input.Text;
                    status.Text = "Handoff accepted";
                    record();
                });
                record();
            }
            SaveState(stateFile, state);
            return form;
        }

        private static Form BuildCanvasTools(string stateFile, string dataDir, string title, int x, int y, int w, int h)
        {
            var form = BenchForm(title, x, y, w, h);
            var canvas = new PictureBox { Dock = DockStyle.Fill, BackColor = Color.White, AccessibleName = "Drawing canvas" };
            var image = new Bitmap(580, 340);
            var strokes = new List<Tuple<Color, List<Point>>>();
            List<Point> points = null;
            Color ink = Color.Navy;
            int zoom = 100;
            var state = new Dictionary<string, object> {
                { "undone", 0 }, { "stamp", "INK-" + Guid.NewGuid().ToString("N").Substring(0, 6).ToUpperInvariant() }
            };
            form.Controls.Add(canvas);
            var status = BenchStatus(form, "Blank canvas");
            var bar = BenchBar(form);
            Action render = () => {
                using (var g = Graphics.FromImage(image)) {
                    g.Clear(Color.White);
                    foreach (var stroke in strokes) {
                        var pts = stroke.Item2.ToArray();
                        if (pts.Length == 0) continue;
                        using (var brush = new SolidBrush(stroke.Item1)) g.FillEllipse(brush, pts[0].X - 3, pts[0].Y - 3, 6, 6);
                        if (pts.Length > 1)
                            using (var pnt = new Pen(stroke.Item1, 5)) g.DrawLines(pnt, pts);
                    }
                }
                canvas.Invalidate();
            };
            Action record = () => {
                var last = strokes.Count > 0 ? strokes[strokes.Count - 1] : null;
                state["strokes"] = strokes.Count;
                state["lastColor"] = last == null ? "" : last.Item1.Name;
                state["hasLine"] = last != null && last.Item2.Count >= 3 &&
                    (last.Item2.Max(pt => pt.X) - last.Item2.Min(pt => pt.X) >= 20 ||
                     last.Item2.Max(pt => pt.Y) - last.Item2.Min(pt => pt.Y) >= 20);
                state["zoom"] = zoom;
                SaveState(stateFile, state);
            };
            Func<Point, Point> toImage = pt => new Point(pt.X * 100 / zoom, pt.Y * 100 / zoom);
            canvas.Paint += (s, e) => {
                e.Graphics.DrawImage(image, new Rectangle(0, 0, image.Width * zoom / 100, image.Height * zoom / 100));
                using (var font = new Font("Segoe UI", 14, FontStyle.Bold))
                    e.Graphics.DrawString("Canvas stamp: " + state["stamp"], font, Brushes.Black, 20, 18);
            };
            canvas.MouseDown += (s, e) => {
                if (e.Button != MouseButtons.Left) return;
                points = new List<Point> { toImage(e.Location) };
                strokes.Add(Tuple.Create(ink, points));
                canvas.Capture = true;
                render();
            };
            canvas.MouseMove += (s, e) => {
                if (points == null || e.Button != MouseButtons.Left) return;
                points.Add(toImage(e.Location));
                render();
            };
            canvas.MouseUp += (s, e) => {
                if (points == null) return;
                if (points.Count > 1) points.Add(toImage(e.Location));
                points = null;
                canvas.Capture = false;
                render();
                record();
                status.Text = "Strokes: " + state["strokes"] + " — Ink: " + state["lastColor"];
            };
            BenchButton(bar, "Red Ink", () => { ink = Color.Red; status.Text = "Ink: Red"; });
            BenchButton(bar, "Blue Ink", () => { ink = Color.Blue; status.Text = "Ink: Blue"; });
            BenchButton(bar, "Undo Stroke", () => {
                if (strokes.Count == 0) return;
                strokes.RemoveAt(strokes.Count - 1);
                state["undone"] = Convert.ToInt32(state["undone"]) + 1;
                status.Text = "Stroke undone";
                render();
                record();
            });
            BenchButton(bar, "Zoom In", () => {
                zoom = Math.Min(200, zoom + 25);
                status.Text = "Zoom: " + zoom + "%";
                canvas.Invalidate();
                record();
            });
            BenchButton(bar, "Export Canvas PNG", () => {
                image.Save(Path.Combine(dataDir, "drawing.png"), ImageFormat.Png);
                status.Text = "Exported drawing.png";
                record();
            });
            form.FormClosed += (s, e) => image.Dispose();
            render();
            record();
            return form;
        }
    }
}
