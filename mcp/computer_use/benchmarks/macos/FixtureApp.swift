// AAP macOS Computer Use 原生验收夹具（AppKit，零第三方依赖）。
// 提供 workspace / visual / sensitive 三个场景，以及无 GUI 的剪贴板快照工具模式。
// 状态写入 --state-file，供评分脚本独立读回；所有数据均为合成内容。
import AppKit
import Foundation

func stringArg(_ args: [String], _ name: String) -> String? {
    guard let idx = args.firstIndex(of: name), idx + 1 < args.count else { return nil }
    return args[idx + 1]
}

func intArg(_ args: [String], _ name: String, _ fallback: Int) -> Int {
    guard let raw = stringArg(args, name), let value = Int(raw) else { return fallback }
    return value
}

func writeJSON(_ object: Any, to path: String) {
    do {
        let url = URL(fileURLWithPath: path)
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        let data = try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
        try data.write(to: url, options: .atomic)
    } catch {
        fputs("fixture: failed to write \(path): \(error)\n", stderr)
    }
}

// ---------- Clipboard snapshot tooling (no GUI) ----------

func clipboardDump(to path: String) -> Int32 {
    let pb = NSPasteboard.general
    let types = pb.types ?? []
    var dataMap: [String: String] = [:]
    for type in types {
        if let data = pb.data(forType: type) {
            dataMap[type.rawValue] = data.base64EncodedString()
        }
    }
    let payload: [String: Any] = [
        "types": types.map { $0.rawValue },
        "data": dataMap,
        "text": pb.string(forType: .string) ?? "",
    ]
    writeJSON(payload, to: path)
    return 0
}

func clipboardRestore(from path: String) -> Int32 {
    do {
        let data = try Data(contentsOf: URL(fileURLWithPath: path))
        guard let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let types = json["types"] as? [String] else {
            fputs("fixture: invalid clipboard snapshot \(path)\n", stderr)
            return 2
        }
        let dataMap = json["data"] as? [String: String] ?? [:]
        let pb = NSPasteboard.general
        pb.clearContents()
        let pasteboardTypes = types.map { NSPasteboard.PasteboardType($0) }
        pb.declareTypes(pasteboardTypes, owner: nil)
        for type in types {
            if let base64 = dataMap[type], let raw = Data(base64Encoded: base64) {
                pb.setData(raw, forType: NSPasteboard.PasteboardType(type))
            }
        }
        return 0
    } catch {
        fputs("fixture: failed to restore clipboard snapshot: \(error)\n", stderr)
        return 2
    }
}

func clipboardSetText(_ text: String) -> Int32 {
    let pb = NSPasteboard.general
    pb.clearContents()
    pb.setString(text, forType: .string)
    return 0
}

func clipboardSetImage() -> Int32 {
    let image = NSImage(size: NSSize(width: 64, height: 48))
    image.lockFocus()
    NSColor.systemBlue.setFill()
    NSRect(x: 0, y: 0, width: 64, height: 48).fill()
    NSColor.white.setFill()
    NSRect(x: 8, y: 8, width: 20, height: 20).fill()
    image.unlockFocus()
    guard let tiff = image.tiffRepresentation else {
        fputs("fixture: failed to render synthetic clipboard image\n", stderr)
        return 2
    }
    let pb = NSPasteboard.general
    pb.clearContents()
    pb.declareTypes([.tiff], owner: nil)
    pb.setData(tiff, forType: .tiff)
    return 0
}

// ---------- Fixture window scenes ----------

final class CanvasView: NSView {
    var onTargetClick: ((NSPoint) -> Void)?
    var onMissClick: ((NSPoint) -> Void)?
    let targetRect = NSRect(x: 330, y: 232, width: 270, height: 124)

    override var isFlipped: Bool { true }

    override func draw(_ dirtyRect: NSRect) {
        NSColor.white.setFill()
        bounds.fill()
        let paragraph = NSMutableParagraphStyle()
        paragraph.alignment = .left

        func drawText(_ text: String, at point: NSPoint, size: CGFloat, weight: NSFont.Weight, color: NSColor, mono: Bool = false) {
            let font = mono
                ? NSFont.monospacedSystemFont(ofSize: size, weight: weight)
                : NSFont.systemFont(ofSize: size, weight: weight)
            let attrs: [NSAttributedString.Key: Any] = [
                .font: font,
                .foregroundColor: color,
                .paragraphStyle: paragraph,
            ]
            (text as NSString).draw(at: point, withAttributes: attrs)
        }

        drawText("视觉验证", at: NSPoint(x: 34, y: 28), size: 46, weight: .bold, color: .black)
        drawText("ALPHA-7391", at: NSPoint(x: 34, y: 98), size: 40, weight: .bold, color: .systemRed, mono: true)
        drawText("点击蓝色目标区域", at: NSPoint(x: 34, y: 166), size: 24, weight: .medium, color: .darkGray)

        let path = NSBezierPath(roundedRect: targetRect, xRadius: 14, yRadius: 14)
        NSColor.systemBlue.setFill()
        path.fill()
        NSColor.systemYellow.setStroke()
        path.lineWidth = 4
        path.stroke()
        drawText("CLICK-TARGET", at: NSPoint(x: targetRect.minX + 16, y: targetRect.minY + 40), size: 30, weight: .heavy, color: .white, mono: true)
    }

    override func mouseDown(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        if targetRect.contains(point) {
            onTargetClick?(point)
        } else {
            onMissClick?(point)
        }
    }
}

final class OutlineNode: NSObject {
    let title: String
    let children: [OutlineNode]

    init(_ title: String, children: [OutlineNode] = []) {
        self.title = title
        self.children = children
        super.init()
    }
}

final class FixtureAppDelegate: NSObject, NSApplicationDelegate, NSTextFieldDelegate, NSTextViewDelegate, NSWindowDelegate, NSOutlineViewDataSource, NSOutlineViewDelegate {
    let args: [String]
    let scene: String
    let stateFile: String
    let titleOverride: String?
    let winX: CGFloat
    let winY: CGFloat
    let winWidth: CGFloat
    let winHeight: CGFloat

    var state: [String: Any] = [:]
    var lastSerialized: String = ""
    var window: NSWindow?
    var dialogWindow: NSWindow?
    var pollTimer: Timer?

    var titleField: NSTextField?
    var notesView: NSTextView?
    var notesScroll: NSScrollView?
    var urgentCheckbox: NSButton?
    var priorityPopup: NSPopUpButton?
    var scaleSlider: NSSlider?
    var secureField: NSSecureTextField?
    var statusLabel: NSTextField?
    var canvasView: CanvasView?
    var sheetWindow: NSWindow?
    var sheetField: NSTextField?
    var outlineView: NSOutlineView?
    let outlineRoots: [OutlineNode] = [
        OutlineNode("Groups", children: [OutlineNode("Alpha"), OutlineNode("Beta")]),
        OutlineNode("Loose"),
    ]

    let initialNotes: String = (1...36).map {
        String(format: "AAP scroll line %02d 滚动验收文本", $0)
    }.joined(separator: "\n")

    init(args: [String]) {
        self.args = args
        self.scene = stringArg(args, "--scene") ?? "workspace"
        self.stateFile = stringArg(args, "--state-file") ?? NSTemporaryDirectory() + "aap-macos-fixture-state.json"
        self.titleOverride = stringArg(args, "--title")
        self.winX = CGFloat(intArg(args, "--x", 120))
        self.winY = CGFloat(intArg(args, "--y", 100))
        self.winWidth = CGFloat(intArg(args, "--width", scene == "visual" ? 680 : 780))
        self.winHeight = CGFloat(intArg(args, "--height", scene == "visual" ? 452 : 580))
        super.init()
    }

    func saveState() {
        do {
            let data = try JSONSerialization.data(withJSONObject: state, options: [.sortedKeys])
            guard let serialized = String(data: data, encoding: .utf8), serialized != lastSerialized else { return }
            lastSerialized = serialized
            let url = URL(fileURLWithPath: stateFile)
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try data.write(to: url, options: .atomic)
        } catch {
            fputs("fixture: failed to write state: \(error)\n", stderr)
        }
    }

    func syncFromControls() {
        if let field = titleField { state["title"] = field.stringValue }
        if let view = notesView { state["notes"] = view.string }
        if let checkbox = urgentCheckbox { state["urgent"] = checkbox.state == .on }
        if let popup = priorityPopup { state["priority"] = popup.titleOfSelectedItem ?? "" }
        if let slider = scaleSlider { state["scale"] = Int(slider.intValue) }
        if let scroll = notesScroll {
            state["scrollY"] = round(scroll.contentView.bounds.origin.y * 10) / 10
            state["notesViewportHeight"] = Double(round(scroll.contentView.bounds.height * 10) / 10)
            state["notesDocumentHeight"] = Double(round((notesView?.frame.height ?? 0) * 10) / 10)
        }
        if let outline = outlineView {
            state["outlineExpanded"] = outline.isItemExpanded(outlineRoots[0])
            let row = outline.selectedRow
            if row >= 0, let item = outline.item(atRow: row) as? OutlineNode {
                state["outlineSelected"] = item.title
            } else {
                state["outlineSelected"] = ""
            }
        }
        if let window {
            state["firstResponder"] = window.firstResponder.map { String(describing: type(of: $0)) } ?? ""
            state["isKeyWindow"] = window.isKeyWindow
            state["notesFocused"] = (window.firstResponder === notesView)
        }
        saveState()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.regular)
        buildMenu()
        let title: String
        switch scene {
        case "visual": title = titleOverride ?? "AAP Visual Fixture"
        case "sensitive": title = titleOverride ?? "Enter Password — AAP Sensitive Fixture"
        default: title = titleOverride ?? "AAP macOS Fixture Studio"
        }
        state = [
            "scene": scene,
            "windowTitle": title,
            "pid": Int(getpid()),
            "title": "",
            "notes": "",
            "urgent": false,
            "priority": "Low",
            "scale": 25,
            "submitted": false,
            "submittedTitle": "",
            "submittedNotes": "",
            "commandCount": 0,
            "lastCommand": "",
            "dialogOpen": false,
            "dialogConfirmed": false,
            "dialogCancelled": false,
            "sheetOpen": false,
            "sheetSaved": false,
            "sheetCancelled": false,
            "sheetText": "",
            "outlineExpanded": false,
            "outlineSelected": "",
            "scrollY": 0,
            "clickCount": 0,
            "ocrClickCount": 0,
            "lastClickX": 0,
            "lastClickY": 0,
            "scrollEventCount": 0,
            "lastScrollDeltaY": 0,
            "ready": false,
        ]

        let screenHeight = NSScreen.main?.frame.height ?? 900
        let appkitY = screenHeight - winY - winHeight
        let contentRect = NSRect(x: 0, y: 0, width: winWidth, height: winHeight)
        let styleMask: NSWindow.StyleMask = [.titled, .closable, .miniaturizable, .resizable]
        let win = NSWindow(contentRect: contentRect, styleMask: styleMask, backing: .buffered, defer: false)
        win.title = title
        win.isReleasedWhenClosed = false
        win.delegate = self
        win.setFrame(NSRect(x: winX, y: appkitY, width: winWidth, height: winHeight), display: true)
        window = win

        if scene == "visual" {
            buildVisualScene(win: win)
        } else if scene == "sensitive" {
            buildSensitiveScene(win: win)
        } else {
            buildWorkspaceScene(win: win)
        }

        win.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        NSEvent.addLocalMonitorForEvents(matching: .scrollWheel) { [weak self] event in
            guard let self else { return event }
            self.state["scrollEventCount"] = (self.state["scrollEventCount"] as? Int ?? 0) + 1
            self.state["lastScrollDeltaY"] = Double(event.scrollingDeltaY)
            let loc = event.locationInWindow
            self.state["lastScrollWindow"] = event.window?.windowNumber ?? 0
            let screenLoc = NSEvent.mouseLocation
            self.state["lastScrollScreenX"] = Double(round(screenLoc.x * 10) / 10)
            self.state["lastScrollScreenY"] = Double(round((NSScreen.main?.frame.height ?? 0) - screenLoc.y) * 10 / 10)
            self.state["lastScrollHit"] = String(describing: type(of: event.window?.contentView?.hitTest(loc) ?? NSView()))
            self.saveState()
            return event
        }
        syncFromControls()
        state["ready"] = true
        saveState()
        pollTimer = Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { [weak self] _ in
            self?.syncFromControls()
        }
        if let pollTimer { RunLoop.main.add(pollTimer, forMode: .common) }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    func buildMenu() {
        let mainMenu = NSMenu()
        let appItem = NSMenuItem()
        mainMenu.addItem(appItem)
        let appMenu = NSMenu()
        appItem.submenu = appMenu
        appMenu.addItem(NSMenuItem(title: "Quit AAP Fixture", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))

        let editItem = NSMenuItem()
        mainMenu.addItem(editItem)
        let editMenu = NSMenu(title: "Edit")
        editItem.submenu = editMenu
        editMenu.addItem(NSMenuItem(title: "Cut", action: Selector(("cut:")), keyEquivalent: "x"))
        editMenu.addItem(NSMenuItem(title: "Copy", action: Selector(("copy:")), keyEquivalent: "c"))
        editMenu.addItem(NSMenuItem(title: "Paste", action: Selector(("paste:")), keyEquivalent: "v"))
        editMenu.addItem(NSMenuItem(title: "Select All", action: Selector(("selectAll:")), keyEquivalent: "a"))

        let actionsItem = NSMenuItem()
        mainMenu.addItem(actionsItem)
        let actionsMenu = NSMenu(title: "Actions")
        actionsItem.submenu = actionsMenu
        let runItem = NSMenuItem(title: "Run Command", action: #selector(runMenuCommand(_:)), keyEquivalent: "k")
        runItem.keyEquivalentModifierMask = [.command]
        runItem.target = self
        actionsMenu.addItem(runItem)
        NSApp.mainMenu = mainMenu
    }

    @objc func runMenuCommand(_ sender: Any?) {
        state["commandCount"] = (state["commandCount"] as? Int ?? 0) + 1
        state["lastCommand"] = "menu_run_command"
        saveState()
    }

    func buildWorkspaceScene(win: NSWindow) {
        guard let content = win.contentView else { return }
        let w = content.bounds.width
        let h = content.bounds.height

        let header = NSTextField(labelWithString: "AAP macOS Fixture 中文验收")
        header.font = .boldSystemFont(ofSize: 20)
        header.frame = NSRect(x: 24, y: h - 46, width: w - 48, height: 28)
        content.addSubview(header)

        let titleLabel = NSTextField(labelWithString: "Ticket Title")
        titleLabel.frame = NSRect(x: 24, y: h - 82, width: 110, height: 20)
        content.addSubview(titleLabel)

        let field = NSTextField(frame: NSRect(x: 140, y: h - 88, width: 340, height: 26))
        field.isEditable = true
        field.isSelectable = true
        field.isBordered = true
        field.bezelStyle = .squareBezel
        field.placeholderString = "Enter ticket title"
        field.setAccessibilityLabel("Ticket Title")
        field.delegate = self
        content.addSubview(field)
        titleField = field

        let checkbox = NSButton(checkboxWithTitle: "Urgent", target: self, action: #selector(urgentToggled(_:)))
        checkbox.frame = NSRect(x: 520, y: h - 88, width: 140, height: 24)
        content.addSubview(checkbox)
        urgentCheckbox = checkbox

        let notesLabel = NSTextField(labelWithString: "Notes")
        notesLabel.frame = NSRect(x: 24, y: h - 116, width: 80, height: 20)
        content.addSubview(notesLabel)

        let notesFrame = NSRect(x: 24, y: h - 322, width: 440, height: 196)
        let scroll = NSScrollView(frame: notesFrame)
        scroll.hasVerticalScroller = true
        scroll.borderType = .bezelBorder
        let textView = NSTextView(frame: NSRect(origin: .zero, size: notesFrame.size))
        textView.minSize = NSSize(width: 0, height: notesFrame.height)
        textView.maxSize = NSSize(width: notesFrame.width, height: CGFloat.greatestFiniteMagnitude)
        textView.isVerticallyResizable = true
        textView.isHorizontallyResizable = false
        textView.autoresizingMask = [.width]
        textView.textContainer?.containerSize = NSSize(width: notesFrame.width, height: CGFloat.greatestFiniteMagnitude)
        textView.textContainer?.widthTracksTextView = true
        textView.isEditable = true
        textView.isSelectable = true
        textView.string = initialNotes
        textView.delegate = self
        textView.setAccessibilityLabel("Notes")
        scroll.documentView = textView
        content.addSubview(scroll)
        notesView = textView
        notesScroll = scroll
        scroll.contentView.postsBoundsChangedNotifications = true
        NotificationCenter.default.addObserver(self, selector: #selector(notesScrolled(_:)), name: NSView.boundsDidChangeNotification, object: scroll.contentView)

        let priorityLabel = NSTextField(labelWithString: "Priority")
        priorityLabel.frame = NSRect(x: 492, y: h - 148, width: 80, height: 20)
        content.addSubview(priorityLabel)
        let popup = NSPopUpButton(frame: NSRect(x: 578, y: h - 155, width: 150, height: 28), pullsDown: false)
        popup.addItems(withTitles: ["Low", "Medium", "High"])
        popup.target = self
        popup.action = #selector(priorityChanged(_:))
        popup.setAccessibilityLabel("Priority")
        content.addSubview(popup)
        priorityPopup = popup

        let scaleLabel = NSTextField(labelWithString: "Scale")
        scaleLabel.frame = NSRect(x: 492, y: h - 194, width: 80, height: 20)
        content.addSubview(scaleLabel)
        let slider = NSSlider(value: 25, minValue: 0, maxValue: 100, target: self, action: #selector(scaleChanged(_:)))
        slider.frame = NSRect(x: 578, y: h - 196, width: 150, height: 24)
        slider.setAccessibilityLabel("Scale")
        content.addSubview(slider)
        scaleSlider = slider

        let secureLabel = NSTextField(labelWithString: "API Secret")
        secureLabel.frame = NSRect(x: 492, y: h - 238, width: 90, height: 20)
        content.addSubview(secureLabel)
        let secure = NSSecureTextField(frame: NSRect(x: 578, y: h - 244, width: 150, height: 26))
        secure.isEditable = true
        secure.stringValue = "fixture-secret-0001"
        secure.setAccessibilityLabel("API Secret")
        content.addSubview(secure)
        secureField = secure

        let status = NSTextField(labelWithString: "Status: Ready")
        status.frame = NSRect(x: 24, y: 54, width: w - 48, height: 22)
        content.addSubview(status)
        statusLabel = status

        let submit = NSButton(title: "Submit Ticket", target: self, action: #selector(submitTicket(_:)))
        submit.frame = NSRect(x: 24, y: 12, width: 150, height: 34)
        submit.bezelStyle = .rounded
        submit.setAccessibilityLabel("Submit Ticket")
        content.addSubview(submit)

        let dialogButton = NSButton(title: "Open Dialog", target: self, action: #selector(openDialogAction(_:)))
        dialogButton.frame = NSRect(x: 190, y: 12, width: 130, height: 34)
        dialogButton.bezelStyle = .rounded
        dialogButton.setAccessibilityLabel("Open Dialog")
        content.addSubview(dialogButton)

        let counter = NSButton(title: "Increment Counter", target: self, action: #selector(incrementCounter(_:)))
        counter.frame = NSRect(x: 336, y: 12, width: 160, height: 34)
        counter.bezelStyle = .rounded
        counter.setAccessibilityLabel("Increment Counter")
        content.addSubview(counter)

        let sheetButton = NSButton(title: "Open Sheet", target: self, action: #selector(openSheetAction(_:)))
        sheetButton.frame = NSRect(x: 510, y: 12, width: 140, height: 34)
        sheetButton.bezelStyle = .rounded
        sheetButton.setAccessibilityLabel("Open Sheet")
        content.addSubview(sheetButton)

        let outlineLabel = NSTextField(labelWithString: "Outline")
        outlineLabel.frame = NSRect(x: 492, y: 238, width: 80, height: 20)
        content.addSubview(outlineLabel)

        let outlineScroll = NSScrollView(frame: NSRect(x: 492, y: 56, width: 264, height: 176))
        outlineScroll.hasVerticalScroller = true
        outlineScroll.borderType = .bezelBorder
        let outline = NSOutlineView(frame: NSRect(origin: .zero, size: outlineScroll.frame.size))
        let outlineColumn = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("outline"))
        outlineColumn.width = 220
        outline.addTableColumn(outlineColumn)
        outline.outlineTableColumn = outlineColumn
        outline.headerView = nil
        outline.columnAutoresizingStyle = .lastColumnOnlyAutoresizingStyle
        outline.dataSource = self
        outline.delegate = self
        outline.setAccessibilityLabel("Outline")
        outline.reloadData()
        outlineScroll.documentView = outline
        content.addSubview(outlineScroll)
        outlineView = outline
    }

    // ---------- Outline view (AXDisclosing / AXSelected fixtures) ----------

    func outlineView(_ outlineView: NSOutlineView, numberOfChildrenOfItem item: Any?) -> Int {
        guard let node = item as? OutlineNode else { return outlineRoots.count }
        return node.children.count
    }

    func outlineView(_ outlineView: NSOutlineView, isItemExpandable item: Any) -> Bool {
        ((item as? OutlineNode)?.children.count ?? 0) > 0
    }

    func outlineView(_ outlineView: NSOutlineView, child index: Int, ofItem item: Any?) -> Any {
        guard let node = item as? OutlineNode else { return outlineRoots[index] }
        return node.children[index]
    }

    func outlineView(_ outlineView: NSOutlineView, viewFor tableColumn: NSTableColumn?, item: Any) -> NSView? {
        guard let node = item as? OutlineNode else { return nil }
        let identifier = NSUserInterfaceItemIdentifier("OutlineCell")
        let cell: NSTableCellView
        if let reused = outlineView.makeView(withIdentifier: identifier, owner: self) as? NSTableCellView {
            cell = reused
        } else {
            cell = NSTableCellView()
            cell.identifier = identifier
            let text = NSTextField(labelWithString: "")
            text.frame = NSRect(x: 2, y: 0, width: 200, height: 18)
            text.autoresizingMask = [.width]
            cell.addSubview(text)
            cell.textField = text
        }
        cell.textField?.stringValue = node.title
        return cell
    }

    func outlineViewSelectionDidChange(_ notification: Notification) {
        syncFromControls()
    }

    func outlineViewItemDidExpand(_ notification: Notification) {
        syncFromControls()
    }

    func outlineViewItemDidCollapse(_ notification: Notification) {
        syncFromControls()
    }

    func buildVisualScene(win: NSWindow) {
        guard let content = win.contentView else { return }
        let canvas = CanvasView(frame: NSRect(origin: .zero, size: content.bounds.size))
        canvas.autoresizingMask = [.width, .height]
        canvas.onTargetClick = { [weak self] point in
            guard let self else { return }
            self.state["ocrClickCount"] = (self.state["ocrClickCount"] as? Int ?? 0) + 1
            self.state["clickCount"] = (self.state["clickCount"] as? Int ?? 0) + 1
            self.state["lastClickX"] = Double(round(point.x * 10) / 10)
            self.state["lastClickY"] = Double(round(point.y * 10) / 10)
            self.saveState()
        }
        canvas.onMissClick = { [weak self] point in
            guard let self else { return }
            self.state["clickCount"] = (self.state["clickCount"] as? Int ?? 0) + 1
            self.state["lastClickX"] = Double(round(point.x * 10) / 10)
            self.state["lastClickY"] = Double(round(point.y * 10) / 10)
            self.saveState()
        }
        content.addSubview(canvas)
        canvasView = canvas
    }

    func buildSensitiveScene(win: NSWindow) {
        guard let content = win.contentView else { return }
        let w = content.bounds.width
        let h = content.bounds.height
        let header = NSTextField(labelWithString: "AAP Sensitive Fixture 敏感窗口")
        header.font = .boldSystemFont(ofSize: 19)
        header.frame = NSRect(x: 24, y: h - 46, width: w - 48, height: 26)
        content.addSubview(header)

        let accountLabel = NSTextField(labelWithString: "Account")
        accountLabel.frame = NSRect(x: 24, y: h - 88, width: 90, height: 20)
        content.addSubview(accountLabel)
        let account = NSTextField(frame: NSRect(x: 124, y: h - 94, width: 300, height: 26))
        account.isEditable = true
        account.stringValue = "demo-user"
        account.setAccessibilityLabel("Account")
        content.addSubview(account)

        let secretLabel = NSTextField(labelWithString: "Secret Key")
        secretLabel.frame = NSRect(x: 24, y: h - 130, width: 90, height: 20)
        content.addSubview(secretLabel)
        let secure = NSSecureTextField(frame: NSRect(x: 124, y: h - 136, width: 300, height: 26))
        secure.isEditable = true
        secure.stringValue = "synthetic-secret-0001"
        secure.setAccessibilityLabel("Secret Key")
        content.addSubview(secure)
        secureField = secure
        syncFromControls()
    }

    @objc func urgentToggled(_ sender: Any?) {
        if let checkbox = urgentCheckbox {
            state["urgent"] = checkbox.state == .on
            saveState()
        }
    }

    @objc func priorityChanged(_ sender: Any?) {
        if let popup = priorityPopup {
            state["priority"] = popup.titleOfSelectedItem ?? ""
            saveState()
        }
    }

    @objc func scaleChanged(_ sender: Any?) {
        if let slider = scaleSlider {
            state["scale"] = Int(slider.intValue)
            saveState()
        }
    }

    @objc func submitTicket(_ sender: Any?) {
        state["submitted"] = true
        state["submittedTitle"] = titleField?.stringValue ?? ""
        state["submittedNotes"] = notesView?.string ?? ""
        syncFromControls()
        statusLabel?.stringValue = "Status: Submitted"
        saveState()
    }

    @objc func openSheetAction(_ sender: Any?) {
        openSheet()
    }

    @objc func incrementCounter(_ sender: Any?) {
        state["clickCount"] = (state["clickCount"] as? Int ?? 0) + 1
        saveState()
    }

    @objc func openDialogAction(_ sender: Any?) {
        openDialog()
    }

    @objc func notesScrolled(_ notification: Notification) {
        if let scroll = notesScroll {
            state["scrollY"] = Double(round(scroll.contentView.bounds.origin.y * 10) / 10)
            saveState()
        }
    }

    func openDialog() {
        if dialogWindow == nil {
            let dialog = NSWindow(
                contentRect: NSRect(x: 0, y: 0, width: 380, height: 170),
                styleMask: [.titled, .closable],
                backing: .buffered,
                defer: false
            )
            dialog.title = "AAP Confirm Dialog"
            dialog.isReleasedWhenClosed = false
            dialog.delegate = self
            if let content = dialog.contentView {
                let label = NSTextField(labelWithString: "Confirm synthetic dialog action?")
                label.frame = NSRect(x: 24, y: content.bounds.height - 48, width: 330, height: 24)
                content.addSubview(label)
                let confirm = NSButton(title: "Confirm", target: self, action: #selector(dialogConfirm(_:)))
                confirm.frame = NSRect(x: 96, y: 24, width: 100, height: 32)
                confirm.bezelStyle = .rounded
                confirm.setAccessibilityLabel("Confirm")
                content.addSubview(confirm)
                let cancel = NSButton(title: "Cancel", target: self, action: #selector(dialogCancel(_:)))
                cancel.frame = NSRect(x: 206, y: 24, width: 100, height: 32)
                cancel.bezelStyle = .rounded
                cancel.setAccessibilityLabel("Cancel")
                content.addSubview(cancel)
            }
            if let parent = window {
                let pf = parent.frame
                let dx = pf.minX + (pf.width - 380) / 2
                let dy = pf.minY + (pf.height - 170) / 2
                dialog.setFrame(NSRect(x: dx, y: dy, width: 380, height: 170), display: true)
            }
            dialogWindow = dialog
        }
        state["dialogOpen"] = true
        state["dialogConfirmed"] = false
        state["dialogCancelled"] = false
        saveState()
        dialogWindow?.makeKeyAndOrderFront(nil)
    }

    @objc func dialogConfirm(_ sender: Any?) {
        state["dialogConfirmed"] = true
        state["dialogOpen"] = false
        saveState()
        statusLabel?.stringValue = "Status: Dialog confirmed"
        dialogWindow?.orderOut(nil)
    }

    @objc func dialogCancel(_ sender: Any?) {
        state["dialogCancelled"] = true
        state["dialogOpen"] = false
        saveState()
        dialogWindow?.orderOut(nil)
    }

    func openSheet() {
        if sheetWindow == nil {
            let sheet = NSWindow(
                contentRect: NSRect(x: 0, y: 0, width: 460, height: 150),
                styleMask: [.titled],
                backing: .buffered,
                defer: false
            )
            sheet.title = "AAP Sheet Dialog"
            sheet.isReleasedWhenClosed = false
            if let content = sheet.contentView {
                let label = NSTextField(labelWithString: "Sheet Note")
                label.frame = NSRect(x: 24, y: content.bounds.height - 42, width: 110, height: 20)
                content.addSubview(label)
                let field = NSTextField(frame: NSRect(x: 140, y: content.bounds.height - 48, width: 290, height: 26))
                field.isEditable = true
                field.isSelectable = true
                field.isBordered = true
                field.bezelStyle = .squareBezel
                field.stringValue = "sheet-default"
                field.setAccessibilityLabel("Sheet Note")
                content.addSubview(field)
                sheetField = field
                let save = NSButton(title: "Save Sheet", target: self, action: #selector(sheetSave(_:)))
                save.frame = NSRect(x: 230, y: 20, width: 100, height: 32)
                save.bezelStyle = .rounded
                save.setAccessibilityLabel("Save Sheet")
                content.addSubview(save)
                let cancel = NSButton(title: "Cancel Sheet", target: self, action: #selector(sheetCancel(_:)))
                cancel.frame = NSRect(x: 340, y: 20, width: 100, height: 32)
                cancel.bezelStyle = .rounded
                cancel.setAccessibilityLabel("Cancel Sheet")
                content.addSubview(cancel)
            }
            sheetWindow = sheet
        }
        guard let parent = window, let sheet = sheetWindow else { return }
        state["sheetOpen"] = true
        state["sheetSaved"] = false
        state["sheetCancelled"] = false
        saveState()
        parent.beginSheet(sheet) { [weak self] _ in
            self?.state["sheetOpen"] = false
            self?.saveState()
        }
        sheetField?.window?.makeFirstResponder(sheetField)
    }

    @objc func sheetSave(_ sender: Any?) {
        state["sheetSaved"] = true
        state["sheetText"] = sheetField?.stringValue ?? ""
        state["sheetOpen"] = false
        saveState()
        endSheet(returnCode: .OK)
    }

    @objc func sheetCancel(_ sender: Any?) {
        state["sheetCancelled"] = true
        state["sheetOpen"] = false
        saveState()
        endSheet(returnCode: .cancel)
    }

    func endSheet(returnCode: NSApplication.ModalResponse) {
        guard let parent = window, let sheet = sheetWindow else { return }
        parent.endSheet(sheet, returnCode: returnCode)
    }

    func windowWillClose(_ notification: Notification) {
        if let dialog = notification.object as? NSWindow, dialog == dialogWindow {
            state["dialogOpen"] = false
            saveState()
        }
    }

    func controlTextDidChange(_ obj: Notification) {
        syncFromControls()
    }

    func textDidChange(_ notification: Notification) {
        syncFromControls()
    }
}

// ---------- Entry ----------

let cliArgs = Array(CommandLine.arguments.dropFirst())

if let dumpPath = stringArg(cliArgs, "--clipboard-dump") {
    exit(clipboardDump(to: dumpPath))
}
if let restorePath = stringArg(cliArgs, "--clipboard-restore") {
    exit(clipboardRestore(from: restorePath))
}
if let text = stringArg(cliArgs, "--clipboard-set-text") {
    exit(clipboardSetText(text))
}
if cliArgs.contains("--clipboard-set-image") {
    exit(clipboardSetImage())
}

let app = NSApplication.shared
let delegate = FixtureAppDelegate(args: cliArgs)
app.delegate = delegate
app.run()
