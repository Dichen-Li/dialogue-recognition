// Dialogue Recognition: a window around the local server. The page and all logic live in ../app; install.sh puts them in this bundle.
import AppKit
import AVFoundation
import UniformTypeIdentifiers
import WebKit

// "--self-test [folder]" checks the launch and, given an empty folder, saves one listening file there.
let selfTest = CommandLine.arguments.contains("--self-test")
let testFolder = CommandLine.arguments.last.flatMap { selfTest && $0.hasPrefix("/") && CommandLine.arguments.count > 2 ? URL(fileURLWithPath: $0) : nil }
let testSound = selfTest ? ProcessInfo.processInfo.environment["TRANSCRIBER_TEST_SOUND"].map { URL(fileURLWithPath: $0) } : nil

/// The system's title bar lies over the page's own bar and would keep its clicks. They go to the page, which asks back for a drag.
final class Window: NSWindow {
    weak var page: NSView?
    private(set) var press: NSEvent?
    private var passing = false

    override func sendEvent(_ event: NSEvent) {
        switch event.type {
        case .leftMouseDown:
            passing = isOverBar(event.locationInWindow)
            press = event
            if passing {
                if !isKeyWindow { makeKeyAndOrderFront(nil) }
                page?.mouseDown(with: event)
                return
            }
        case .leftMouseDragged where passing: page?.mouseDragged(with: event); return
        case .leftMouseUp where passing: passing = false; page?.mouseUp(with: event); return
        default: break
        }
        super.sendEvent(event)
    }

    /// In the title bar, but not on its three buttons nor on the edge that resizes the window.
    private func isOverBar(_ at: NSPoint) -> Bool {
        guard let page, !page.isHidden, attachedSheet == nil, !styleMask.contains(.fullScreen),
              at.y >= contentLayoutRect.maxY, at.y < frame.height - 4, at.x > 4, at.x < frame.width - 4 else { return false }
        return ![NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton].contains {
            standardWindowButton($0).map { $0.convert($0.bounds, to: nil).insetBy(dx: -4, dy: -4).contains(at) } ?? false
        }
    }
}

/// Notices fingers on the screen, which reach the page as a mouse. It only watches, and leaves every touch to the others.
final class Fingers: NSGestureRecognizer {
    var noticed: () -> Void = {}
    override func touchesBegan(with event: NSEvent) { noticed(); state = .failed }
    override func mouseDown(with event: NSEvent) { state = .failed }
    override func canPrevent(_ other: NSGestureRecognizer) -> Bool { false }
    override func canBePrevented(by other: NSGestureRecognizer) -> Bool { false }
}

final class App: NSObject, NSApplicationDelegate, NSWindowDelegate, NSMenuItemValidation, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate, WKScriptMessageHandlerWithReply {
    var window: Window!
    var web: WKWebView!
    let note = NSTextField(labelWithString: "Starting…")
    let resources = Bundle.main.resourceURL!
    let library = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/Dialogue Recognition")
    var base: URL?
    var server: Process?
    var quitting = false
    var waiting: [URL] = []
    var saved: [ObjectIdentifier: URL] = [:], parts: [ObjectIdentifier: URL] = [:]
    var report: [String: Any] = [:]
    var titles: NSKeyValueObservation?

    // MARK: Launch

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.mainMenu = menus()
        let config = WKWebViewConfiguration()
        config.mediaTypesRequiringUserActionForPlayback = []
        config.preferences.inactiveSchedulingPolicy = .none
        for name in ["recorder", "files", "window"] { config.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: name) }
        config.userContentController.addUserScript(WKUserScript(source: symbols(), injectionTime: .atDocumentStart, forMainFrameOnly: true))
        web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = self
        web.uiDelegate = self
        web.isHidden = true
        window = Window(contentRect: NSRect(x: 0, y: 0, width: 1240, height: 820),
                        styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
        window.title = "Dialogue Recognition"
        window.contentMinSize = NSSize(width: 900, height: 620)
        window.isReleasedWhenClosed = false
        // The page draws its own bar up to the top edge. The empty toolbar gives that bar the system's height, with the three buttons centred in it.
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.toolbar = NSToolbar()
        window.toolbar?.displayMode = .iconOnly
        window.toolbar?.allowsUserCustomization = false
        window.toolbarStyle = .unified
        window.titlebarSeparatorStyle = .none
        window.delegate = self
        window.page = web
        let content = NSView()
        for view in [note, web!] as [NSView] {
            view.translatesAutoresizingMaskIntoConstraints = false
            content.addSubview(view)
        }
        note.textColor = .secondaryLabelColor
        note.alignment = .center
        NSLayoutConstraint.activate([
            web.topAnchor.constraint(equalTo: content.topAnchor), web.bottomAnchor.constraint(equalTo: content.bottomAnchor),
            web.leadingAnchor.constraint(equalTo: content.leadingAnchor), web.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            note.centerXAnchor.constraint(equalTo: content.centerXAnchor), note.centerYAnchor.constraint(equalTo: content.centerYAnchor)])
        window.contentView = content
        let fingers = Fingers()
        fingers.allowedTouchTypes = .direct
        fingers.noticed = { [weak self] in self?.web.evaluateJavaScript("touched()") }
        (content.superview ?? content).addGestureRecognizer(fingers)   // The title bar lies over the page, beside it.
        window.setContentSize(NSSize(width: 1240, height: 820))
        window.center()
        window.setFrameAutosaveName("main")
        titles = web.observe(\.title) { [weak self] web, _ in
            DispatchQueue.main.async { self?.window.title = web.title.flatMap { $0.isEmpty ? nil : $0 } ?? "Dialogue Recognition" }
        }
        window.makeKeyAndOrderFront(nil)
        NSApp.activate()
        start()
    }

    func start() {
        note.stringValue = "Starting…"
        note.isHidden = false
        web.isHidden = true
        base = nil
        let process = Process(), pipe = Pipe()
        process.executableURL = resources.appendingPathComponent("python/bin/python3")
        process.arguments = ["-u", "-m", "app.server", "--no-open", "--with-parent"]
        process.currentDirectoryURL = resources
        var environment = ProcessInfo.processInfo.environment
        environment["PATH"] = "/opt/homebrew/bin:/usr/local/bin:" + (environment["PATH"] ?? "/usr/bin:/bin")
        environment["PYTHONDONTWRITEBYTECODE"] = "1"   // Writing into the bundle would break its signature.
        environment["PYTHONNOUSERSITE"] = "1"
        environment["PYTHONHOME"] = nil
        environment["PYTHONPATH"] = nil
        process.environment = environment
        process.standardOutput = pipe
        process.standardInput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice   // The server keeps its own log.
        var text = ""
        pipe.fileHandleForReading.readabilityHandler = { handle in
            let data = handle.availableData
            if data.isEmpty { handle.readabilityHandler = nil }
            DispatchQueue.main.async {
                text += String(decoding: data, as: UTF8.self)
                guard self.base == nil, self.server === process, let end = text.firstIndex(of: "\n"),
                      let url = URL(string: String(text[..<end])), url.host == "127.0.0.1" else { return }
                self.base = url
                self.web.load(URLRequest(url: url))
            }
        }
        // It exits at once, after printing the address, when another copy already serves the page.
        process.terminationHandler = { process in
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
                guard self.server === process else { return }
                self.server = nil
                if !self.quitting && (self.base == nil || process.terminationStatus != 0) { return self.failed() }
                self.keepAlive()
            }
        }
        do {
            server = process
            try process.run()
        } catch {
            server = nil
            return failed()
        }
        // macOS checks a newly installed app the first time it runs.
        DispatchQueue.main.asyncAfter(deadline: .now() + 4) {
            guard self.server === process && self.base == nil else { return }
            self.note.stringValue = "Starting… The first launch takes a little longer."
        }
    }

    /// A command line run owns the server here. Regular calls keep it running; if it ends anyway, start our own.
    func keepAlive() {
        guard server == nil, !quitting, let base else { return }
        URLSession.shared.dataTask(with: URLRequest(url: base.appendingPathComponent("api/ping"), timeoutInterval: 5)) { _, response, _ in
            DispatchQueue.main.async {
                guard self.server == nil, !self.quitting else { return }
                if response == nil { return self.start() }
                DispatchQueue.main.asyncAfter(deadline: .now() + 5) { self.keepAlive() }
            }
        }.resume()
    }

    func failed() {
        if selfTest { finish(["error": "server failed"]) }
        web.isHidden = true
        note.stringValue = "Not running"
        note.isHidden = false
        let old = server
        server = nil
        old?.terminate()
        switch ask("Dialogue Recognition stopped working", "Finished transcripts and edits are safe.", ["Restart", "Show Log", "Quit"]) {
        case 0: start()
        case 1:
            NSWorkspace.shared.activateFileViewerSelecting([library.appendingPathComponent("jobs/server.log")])
            failed()
        default: NSApp.terminate(nil)
        }
    }

    // MARK: Page

    func webView(_ web: WKWebView, didFinish navigation: WKNavigation!) {
        web.isHidden = false
        note.isHidden = true
        window.makeFirstResponder(web)
        fit()
        if selfTest { return check() }
        let files = waiting
        waiting = []
        send(files)
    }

    func webView(_ web: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let code = (error as NSError).code
        // Cancelled, or turned into a download: the page itself is still there.
        if code != NSURLErrorCancelled && code != 102 { failed() }
    }

    func webViewWebContentProcessDidTerminate(_ web: WKWebView) { silence(); web.reload() }

    /// Tells the page how much room the window's three buttons take, and the zoom, which its bar does not follow.
    func fit() {
        let full = window.styleMask.contains(.fullScreen), last = window.standardWindowButton(.zoomButton)
        let room = full ? 0 : last.map { $0.convert($0.bounds, to: nil).maxX } ?? 0
        web.evaluateJavaScript("fitWindow(\(room), \(web.pageZoom))")
    }
    // In full screen the toolbar would be a bar of its own, above the page.
    func windowWillEnterFullScreen(_ notification: Notification) { window.toolbar?.isVisible = false }
    func windowDidEnterFullScreen(_ notification: Notification) { fit() }
    func windowDidExitFullScreen(_ notification: Notification) { window.toolbar?.isVisible = true; fit() }

    /// Whether the page shows its sidebar; nil where it has none.
    var sidebar: Bool?
    func bar(_ ask: [String: Any]) {
        switch ask["do"] as? String {
        case "sidebar": sidebar = ask["shown"] as? Bool
        case "drag":
            guard NSEvent.pressedMouseButtons & 1 == 1, let press = window.press else { return }
            window.performDrag(with: press)
        case "double":   // What a double click on a title bar does is a system setting.
            switch UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick") {
            case "Minimize": window.performMiniaturize(nil)
            case "None": break
            default: window.performZoom(nil)
            }
        default: break
        }
    }

    func inside(_ url: URL?) -> Bool {
        guard let url, let base else { return false }
        return url.scheme == "http" && url.host == base.host && url.port == base.port
    }

    func webView(_ web: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        let url = action.request.url
        if inside(url) { return decisionHandler(action.shouldPerformDownload ? .download : .allow) }
        if action.navigationType == .linkActivated, let url, ["http", "https"].contains(url.scheme) { NSWorkspace.shared.open(url) }
        decisionHandler(.cancel)
    }

    func webView(_ web: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping @MainActor (WKNavigationResponsePolicy) -> Void) {
        let head = (response.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition") ?? ""
        decisionHandler(head.hasPrefix("attachment") ? .download : .allow)
    }

    /// The page's icons as the system draws them. They are made on this Mac each time and not kept with the app;
    /// a browser shows the page's own drawings instead.
    func symbols() -> String {
        let names = ["up": "chevron.up", "down": "chevron.down", "search": "magnifyingglass", "plus": "plus", "close": "xmark",
                     "trash": "trash", "pencil": "pencil", "export": "square.and.arrow.up", "info": "info.circle", "filter": "line.3.horizontal.decrease",
                     "sound": "speaker.wave.2.fill", "split": "arrow.triangle.branch", "retry": "arrow.clockwise", "words": "character.book.closed",
                     "play": "play.fill", "pause": "pause.fill", "mic": "mic.fill", "rewind": "gobackward.5", "forward": "goforward.5",
                     "wave": "waveform", "check": "checkmark", "sidebar": "sidebar.left", "sort": "arrow.up.arrow.down",
                     "mp4": "film", "srt": "captions.bubble", "m4a": "waveform", "docx": "w.square", "txt": "doc.plaintext", "md": "m.square", "html": "globe"]
        let side = 128.0, formats = ["mp4", "srt", "m4a", "docx", "txt", "md", "html"]
        var css = ""
        for (name, symbol) in names.sorted(by: { $0.key < $1.key }) {
            guard let image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)?
                    .withSymbolConfiguration(.init(pointSize: side * 0.74, weight: name == "check" ? .bold : name == "wave" ? .light : formats.contains(name) ? .regular : .medium)),
                  let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(side), pixelsHigh: Int(side), bitsPerSample: 8, samplesPerPixel: 4,
                                                hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0) else { continue }
            let fit = min(1, side / max(image.size.width, image.size.height)), size = NSSize(width: image.size.width * fit, height: image.size.height * fit)
            NSGraphicsContext.saveGraphicsState()
            NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
            image.draw(in: NSRect(x: (side - size.width) / 2, y: (side - size.height) / 2, width: size.width, height: size.height))
            NSGraphicsContext.restoreGraphicsState()
            guard let data = bitmap.representation(using: .png, properties: [:]) else { continue }
            css += "svg:has(>use[href=\"#i-\(name)\"]){background:currentColor;-webkit-mask:url(data:image/png;base64,\(data.base64EncodedString())) center/contain no-repeat}"
                + "svg>use[href=\"#i-\(name)\"]{display:none}"
        }
        return "{const s=new CSSStyleSheet();s.replaceSync('\(css)');document.adoptedStyleSheets=[...document.adoptedStyleSheets,s]}"
    }

    // MARK: Recording

    var microphone: Microphone?, wave: WaveView?, feed: Timer?
    /// True from the start of a recording to its end, pauses included.
    var recording: Bool { microphone != nil }

    /// The page asks here for the microphone; it receives the sound and only says where the waveform goes.
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping @MainActor (Any?, String?) -> Void) {
        guard inside(message.frameInfo.request.url), let ask = message.body as? [String: Any] else { return replyHandler(nil, "Not allowed") }
        if message.name == "files" { return saveSeveral(ask, replyHandler) }
        if message.name == "window" {
            switch ask["do"] as? String {
            case "ask": question(ask, replyHandler)
            case "menu": menu(ask, replyHandler)
            default: bar(ask); replyHandler(nil, nil)
            }
            return
        }
        switch ask["do"] as? String {
        case "start":
            if let testSound { return record(testSound, replyHandler) }
            if selfTest { return replyHandler(nil, "The self-test never uses the microphone") }
            AVCaptureDevice.requestAccess(for: .audio) { allowed in
                DispatchQueue.main.async { allowed ? self.record(nil, replyHandler) : replyHandler(nil, "NotAllowed") }
            }
        case "place":
            let zoom = web.pageZoom, at = ["x", "y", "width", "height", "split"].map { (ask[$0] as? Double ?? 0) * zoom }
            wave?.split = at[4].rounded()
            wave?.zoom = zoom
            wave?.frame = web.backingAlignedRect(NSRect(x: at[0], y: web.isFlipped ? at[1] : web.bounds.height - at[1] - at[3], width: at[2], height: at[3]), options: .alignAllEdgesNearest)
            replyHandler(nil, nil)
        case "again":
            do { try microphone?.again(); replyHandler(nil, nil) } catch { replyHandler(nil, "NotFound") }
        case "pause":
            microphone?.pause(ask["on"] as? Bool ?? true)
            pass()
            replyHandler(nil, nil)
        case "stop":
            pass()
            silence()
            replyHandler(nil, nil)
        default: replyHandler(nil, "Unknown request")
        }
    }

    func record(_ test: URL?, _ reply: @MainActor (Any?, String?) -> Void) {
        silence()
        let source = Microphone()
        do { try source.start(test: test) } catch { return reply(nil, "NotFound") }
        source.lost = { [weak self] in self?.web.evaluateJavaScript("microphoneLost()") }
        microphone = source
        let view = WaveView(source)
        web.addSubview(view)
        wave = view
        let timer = Timer(timeInterval: 0.1, repeats: true) { [weak self] _ in self?.pass() }
        RunLoop.main.add(timer, forMode: .common)
        feed = timer
        reply(["rate": Int(Microphone.rate), "device": source.device], nil)
    }

    /// Hands the newest sound to the page, which stores it. A slow page delays nothing here.
    func pass() {
        guard let microphone else { return }
        let meter = microphone.read()
        if !meter.paused, CACurrentMediaTime() - meter.arrived > 3 { microphone.pause(true); microphone.lost() }
        let sound = microphone.drain()
        guard !sound.isEmpty else { return }
        web.evaluateJavaScript("receive('\(sound.base64EncodedString())')")
    }

    func silence() {
        feed?.invalidate()
        microphone?.stop()
        wave?.removeFromSuperview()
        microphone = nil
        wave = nil
    }

    func webView(_ web: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping @MainActor ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.message = "Choose one or more recordings. To reopen saved work, select a recording together with its transcript."
        panel.beginSheetModal(for: window) { completionHandler($0 == .OK ? panel.urls : nil) }
    }

    /// For when the window may be gone or the app is about to quit.
    func ask(_ title: String, _ detail: String, _ buttons: [String]) -> Int {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = detail
        for name in buttons {
            let button = alert.addButton(withTitle: name)
            if name == "Cancel" { button.keyEquivalent = "\u{1b}" }
        }
        return alert.runModal().rawValue - NSApplication.ModalResponse.alertFirstButtonReturn.rawValue
    }

    /// A question on a sheet of the window. Replies with true, the new text or the new date; with nothing if the answer is no.
    func question(_ ask: [String: Any], _ reply: @escaping @MainActor (Any?, String?) -> Void) {
        guard window.attachedSheet == nil else { return reply(nil, nil) }
        let alert = NSAlert()
        alert.messageText = ask["title"] as? String ?? ""
        alert.informativeText = ask["detail"] as? String ?? ""
        let go = alert.addButton(withTitle: ask["action"] as? String ?? "OK")
        go.hasDestructiveAction = ask["danger"] as? Bool ?? false
        alert.addButton(withTitle: "Cancel")
        var field: NSTextField?, picker: NSDatePicker?
        if let text = ask["text"] as? String {
            let input = NSTextField(string: text)
            input.frame = NSRect(x: 0, y: 0, width: 260, height: 24)
            input.cell?.isScrollable = true
            input.cell?.wraps = false
            field = input
        } else if let date = ask["date"] as? Double {
            let input = NSDatePicker()
            input.datePickerStyle = .textFieldAndStepper
            input.datePickerElements = [.yearMonthDay, .hourMinute]
            input.presentsCalendarOverlay = true
            input.minDate = Date(timeIntervalSince1970: 0)
            input.dateValue = Date(timeIntervalSince1970: date / 1000)
            input.sizeToFit()
            picker = input
        }
        alert.accessoryView = field ?? picker
        alert.layout()
        alert.window.initialFirstResponder = field ?? picker
        alert.beginSheetModal(for: window) { answer in
            self.window.makeFirstResponder(self.web)
            guard answer == .alertFirstButtonReturn else { return reply(nil, nil) }
            reply(field?.stringValue ?? picker.map { $0.dateValue.timeIntervalSince1970 * 1000 } ?? true, nil)
        }
        go.keyEquivalent = "\r"   // The system takes Return away from a red button, but everything here can be undone.
    }

    /// Says something that needs no decision, on a sheet of the window where that is possible.
    func tell(_ title: String, _ detail: String = "", show files: [URL] = []) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = detail
        alert.addButton(withTitle: "OK")
        if !files.isEmpty { alert.addButton(withTitle: "Show in Finder") }
        let done = { (answer: NSApplication.ModalResponse) in
            if answer == .alertSecondButtonReturn { NSWorkspace.shared.activateFileViewerSelecting(files) }
        }
        if window.isVisible, window.attachedSheet == nil { alert.beginSheetModal(for: window, completionHandler: done) } else { done(alert.runModal()) }
    }

    // MARK: The menu of a recording in the list

    var picked: String?
    @objc func pick(_ item: NSMenuItem) { picked = item.representedObject as? String }

    func build(_ items: [Any]) -> NSMenu {
        let menu = NSMenu()
        for entry in items {
            guard let entry = entry as? [String: Any] else { menu.addItem(.separator()); continue }
            let item = NSMenuItem(title: entry["title"] as? String ?? "", action: #selector(pick), keyEquivalent: "")
            item.target = self
            item.representedObject = entry["id"]
            if let symbol = entry["symbol"] as? String { item.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil) }
            if let more = entry["items"] as? [Any] { item.submenu = build(more) }
            menu.addItem(item)
            if entry["off"] as? Bool == true { item.action = nil }
        }
        return menu
    }

    func menu(_ ask: [String: Any], _ reply: @escaping @MainActor (Any?, String?) -> Void) {
        let x = (ask["x"] as? Double ?? 0) * web.pageZoom, y = (ask["y"] as? Double ?? 0) * web.pageZoom
        let menu = build(ask["items"] as? [Any] ?? [])
        DispatchQueue.main.async {
            self.picked = nil
            menu.popUp(positioning: nil, at: NSPoint(x: x, y: self.web.isFlipped ? y : self.web.bounds.height - y), in: self.web)
            DispatchQueue.main.async { reply(self.picked, nil) }
        }
    }

    // MARK: Saving files

    func webView(_ web: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { download.delegate = self }
    func webView(_ web: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
                  completionHandler: @escaping @MainActor (URL?) -> Void) {
        func save(_ url: URL) {
            // WebKit will not overwrite, so load beside the target and swap it in when complete.
            let part = url.deletingLastPathComponent().appendingPathComponent("." + UUID().uuidString + ".download")
            saved[ObjectIdentifier(download)] = url
            parts[ObjectIdentifier(download)] = part
            completionHandler(part)
        }
        if let testFolder { return save(testFolder.appendingPathComponent(suggestedFilename)) }
        let panel = NSSavePanel()
        panel.nameFieldStringValue = suggestedFilename
        panel.isExtensionHidden = false
        if suggestedFilename.hasSuffix(".html") || suggestedFilename.hasSuffix(".srt") {
            panel.message = "Save it in the same folder as the recording and keep the file name."
        }
        panel.beginSheetModal(for: window) { answer in
            if answer == .OK, let url = panel.url { save(url) } else { completionHandler(nil) }
        }
    }

    func downloadDidFinish(_ download: WKDownload) {
        let key = ObjectIdentifier(download)
        guard let url = saved.removeValue(forKey: key), let part = parts.removeValue(forKey: key) else { return }
        do {
            if FileManager.default.fileExists(atPath: url.path) { _ = try FileManager.default.replaceItemAt(url, withItemAt: part) }
            else { try FileManager.default.moveItem(at: part, to: url) }
        } catch {
            try? FileManager.default.removeItem(at: part)
            if selfTest { return finish(["error": "\(error)"]) }
            return tell("The file could not be saved", error.localizedDescription)
        }
        if selfTest {
            report["saved"] = url.lastPathComponent
            return finish(report)
        }
        tell("The file was saved", "“\(url.lastPathComponent)” is in “\(url.deletingLastPathComponent().lastPathComponent)”.", show: [url])
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        let key = ObjectIdentifier(download)
        guard saved.removeValue(forKey: key) != nil else { return }   // The save panel was cancelled.
        if let part = parts.removeValue(forKey: key) { try? FileManager.default.removeItem(at: part) }
        tell("The file could not be saved", error.localizedDescription)
    }

    // MARK: Saving several recordings into one folder

    var folder: URL?, together: [URL] = []

    func saveSeveral(_ ask: [String: Any], _ reply: @escaping @MainActor (Any?, String?) -> Void) {
        switch ask["do"] as? String {
        case "folder":
            together = []
            if let testFolder { folder = testFolder; return reply(true, nil) }
            let panel = NSOpenPanel()
            panel.canChooseFiles = false
            panel.canChooseDirectories = true
            panel.canCreateDirectories = true
            panel.message = "Choose a folder for the files"
            panel.prompt = "Save Here"
            panel.beginSheetModal(for: window) { answer in
                self.folder = answer == .OK ? panel.url : nil
                reply(self.folder != nil, nil)
            }
        case "save":
            guard let folder, let link = ask["link"] as? String, let url = URL(string: link, relativeTo: base), inside(url.absoluteURL) else { return reply(nil, "Not allowed") }
            URLSession.shared.downloadTask(with: URLRequest(url: url, timeoutInterval: 3600)) { file, response, error in
                // The file is only there until this block ends.
                let result = Result { () throws -> URL in
                    guard let file, (response as? HTTPURLResponse)?.statusCode == 200 else { throw error ?? CocoaError(.fileReadUnknown) }
                    return try self.place(file, in: folder, named: response?.suggestedFilename ?? "Recording")
                }
                DispatchQueue.main.async {
                    switch result {
                    case .success(let url): self.together.append(url); reply(url.lastPathComponent, nil)
                    case .failure(let error): reply(nil, error.localizedDescription)
                    }
                }
            }.resume()
        case "done":
            reply(nil, nil)
            guard let folder, !together.isEmpty, !selfTest else { return }
            let one = together.count == 1
            tell(one ? "The file was saved" : "\(together.count) files were saved",
                 (one ? "“\(together[0].lastPathComponent)” is" : "They are") + " in “\(folder.lastPathComponent)”.", show: together)
        default: reply(nil, "Unknown request")
        }
    }

    /// Never replaces a file: a second one of the same name gets a number, as in Finder.
    nonisolated func place(_ file: URL, in folder: URL, named name: String) throws -> URL {
        let files = FileManager.default, plain = name.replacingOccurrences(of: "/", with: "-") as NSString
        let part = folder.appendingPathComponent("." + UUID().uuidString + ".download")
        do {
            try files.moveItem(at: file, to: part)
            for number in 1... {
                let stem = plain.deletingPathExtension + (number > 1 ? " \(number)" : "")
                let target = folder.appendingPathComponent(plain.pathExtension.isEmpty ? stem : stem + "." + plain.pathExtension)
                if files.fileExists(atPath: target.path) { continue }
                try files.moveItem(at: part, to: target)
                return target
            }
        } catch {
            try? files.removeItem(at: part)
            throw error
        }
        throw CocoaError(.fileWriteUnknown)
    }

    // MARK: Recordings opened from Finder

    func application(_ app: NSApplication, open urls: [URL]) {
        guard base != nil, web?.isHidden == false else { waiting += urls; return }
        window.makeKeyAndOrderFront(nil)
        send(urls)
    }

    /// Asks in the page how many people speak in each file, then imports them.
    func send(_ files: [URL]) {
        guard !files.isEmpty else { return }
        web.callAsyncJavaScript("return await askVoices(names)", arguments: ["names": files.map(\.lastPathComponent)], in: nil, in: .page) { result in
            guard case .success(let answer) = result else { return self.send(files, []) }
            if let voices = answer as? [Int] { self.send(files, voices) }
        }
    }

    func send(_ files: [URL], _ voices: [Int]) {
        guard let base, let file = files.first else { return }
        var request = URLRequest(url: base.appendingPathComponent("api/jobs"), timeoutInterval: 3600)
        request.httpMethod = "POST"
        request.setValue("transcriber", forHTTPHeaderField: "X-Requested-With")
        request.setValue(file.lastPathComponent.addingPercentEncoding(withAllowedCharacters: .alphanumerics), forHTTPHeaderField: "X-Filename")
        request.setValue(String(voices.first ?? 0), forHTTPHeaderField: "X-Voices")
        URLSession.shared.uploadTask(with: request, fromFile: file) { _, response, _ in
            DispatchQueue.main.async {
                if (response as? HTTPURLResponse)?.statusCode == 201 { self.web.evaluateJavaScript("refresh()") }
                else { self.tell("“\(file.lastPathComponent)” was not imported", "Check that the file opens, then try again.") }
                self.send(Array(files.dropFirst()), Array(voices.dropFirst()))
            }
        }.resume()
    }

    // MARK: Closing

    func applicationShouldHandleReopen(_ app: NSApplication, hasVisibleWindows: Bool) -> Bool {
        window.makeKeyAndOrderFront(nil)
        return true
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if recording { window.miniaturize(nil) }   // Recording goes on in the Dock.
        return !recording
    }

    func windowWillClose(_ notification: Notification) { web.evaluateJavaScript("audio.pause()") }

    func applicationShouldTerminate(_ app: NSApplication) -> NSApplication.TerminateReply {
        guard let base, let server, server.isRunning, !quitting else { return .terminateNow }
        var request = URLRequest(url: base.appendingPathComponent("api/ping"))
        request.timeoutInterval = 3
        URLSession.shared.dataTask(with: request) { data, _, _ in
            let reply = data.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any]
            DispatchQueue.main.async {
                if reply?["recording"] as? Bool == true, !selfTest,
                   self.ask("A recording is in progress", "Quitting ends it. What you recorded is kept, and transcribed the next time you open the app.", ["Quit", "Cancel"]) != 0 {
                    return app.reply(toApplicationShouldTerminate: false)
                }
                if reply?["busy"] as? Bool == true, reply?["recording"] as? Bool != true, !selfTest,
                   self.ask("A recording is still being transcribed", "Quitting pauses it. It continues the next time you open the app.", ["Quit", "Cancel"]) != 0 {
                    return app.reply(toApplicationShouldTerminate: false)
                }
                self.quitting = true
                server.terminate()
                DispatchQueue.global().async {
                    let deadline = Date().addingTimeInterval(10)
                    while server.isRunning && Date() < deadline { usleep(50_000) }
                    if server.isRunning { kill(server.processIdentifier, SIGKILL) }
                    DispatchQueue.main.async { app.reply(toApplicationShouldTerminate: true) }
                }
            }
        }.resume()
        return .terminateLater
    }

    // MARK: Menus

    @objc func newRecording() { window.makeKeyAndOrderFront(nil); web.evaluateJavaScript("$('record').click()") }
    @objc func importFiles() { if recording { return NSSound.beep() }; window.makeKeyAndOrderFront(nil); web.evaluateJavaScript("$('files').click()") }
    @objc func showLibrary() { NSWorkspace.shared.open(library) }
    @objc func find() { web.evaluateJavaScript("focusSearch()") }
    @objc func findAll() { web.evaluateJavaScript("focusSearch(true)") }
    @objc func reloadPage() { if recording { NSSound.beep() } else { web.reload() } }
    @objc func zoomIn() { web.pageZoom = min(2, web.pageZoom + 0.1); fit() }
    @objc func zoomOut() { web.pageZoom = max(0.7, web.pageZoom - 0.1); fit() }
    @objc func zoomReset() { web.pageZoom = 1; fit() }
    @objc func toggleSidebar() { web.evaluateJavaScript("toggleSidebar()") }

    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        guard item.action == #selector(toggleSidebar) else { return true }
        item.title = sidebar == true ? "Hide Sidebar" : "Show Sidebar"
        return sidebar != nil
    }

    func menus() -> NSMenu {
        let bar = NSMenu()
        func add(_ title: String, _ items: [(String, Selector?, String)]) -> NSMenu {
            let menu = NSMenu(title: title), holder = NSMenuItem()
            for (name, action, key) in items {
                if name == "-" { menu.addItem(.separator()); continue }
                let item = NSMenuItem(title: name, action: action, keyEquivalent: key)
                if let action, responds(to: action) { item.target = self }
                menu.addItem(item)
            }
            holder.submenu = menu
            bar.addItem(holder)
            return menu
        }
        _ = add("Dialogue Recognition", [("About Dialogue Recognition", #selector(NSApplication.orderFrontStandardAboutPanel(_:)), ""), ("-", nil, ""),
                         ("Hide Dialogue Recognition", #selector(NSApplication.hide(_:)), "h"), ("-", nil, ""),
                         ("Quit Dialogue Recognition", #selector(NSApplication.terminate(_:)), "q")])
        _ = add("File", [("New Recording", #selector(newRecording), "n"), ("Import…", #selector(importFiles), "o"), ("Show Library in Finder", #selector(showLibrary), ""), ("-", nil, ""),
                       ("Close Window", #selector(NSWindow.performClose(_:)), "w")])
        _ = add("Edit", [("Undo", Selector(("undo:")), "z"), ("Redo", Selector(("redo:")), "Z"), ("-", nil, ""),
                       ("Cut", #selector(NSText.cut(_:)), "x"), ("Copy", #selector(NSText.copy(_:)), "c"),
                       ("Paste", #selector(NSText.paste(_:)), "v"), ("Select All", #selector(NSText.selectAll(_:)), "a"),
                       ("-", nil, ""), ("Find", #selector(find), "f"), ("Find in All Recordings", #selector(findAll), "F")])
        let view = add("View", [("Hide Sidebar", #selector(toggleSidebar), "s"), ("-", nil, ""), ("Zoom In", #selector(zoomIn), "+"), ("Zoom Out", #selector(zoomOut), "-"), ("Actual Size", #selector(zoomReset), "0"),
                       ("-", nil, ""), ("Reload", #selector(reloadPage), "r")])
        view.items[0].keyEquivalentModifierMask = [.control, .command]
        NSApp.windowsMenu = add("Window", [("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m")])
        return bar
    }

    // MARK: Self-test: prints counts only, never any recording's text.

    func check() {
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
            let script = "JSON.stringify({page: !!document.getElementById('choose'), rows: document.querySelectorAll('#list .entry').length, search: typeof focusSearch, mic: !!(window.webkit && webkit.messageHandlers.recorder), m4a: document.createElement('audio').canPlayType('audio/mp4')})"
            self.web.evaluateJavaScript(script) { value, error in
                self.report = ["url": self.base?.absoluteString ?? "", "page": value ?? "\(String(describing: error))",
                               "ownServer": self.server?.isRunning ?? false]
                if testSound != nil { return self.checkRecording() }
                if testFolder == nil { return self.finish(self.report) }
                self.web.evaluateJavaScript("open(document.querySelector('#list .entry').dataset.job); setTimeout(() => document.querySelector('#export a').click(), 1500)")
            }
        }
    }

    /// Records the test sound for a while and reports how steadily the waveform was drawn.
    func checkRecording() {
        web.evaluateJavaScript("$('record').click()")
        // The page hangs for three seconds, then there is a pause of two: the waveform must not notice the first.
        for (at, script) in [(4.0, "{ const end = Date.now() + 3000; while (Date.now() < end); }"), (9.0, "pause(true)"), (11.0, "pause(false)")] {
            DispatchQueue.main.asyncAfter(deadline: .now() + at) { self.web.evaluateJavaScript(script) }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 15) {
            guard let wave = self.wave, let testFolder else { return self.finish(["error": "no recording"]) }
            let gaps = wave.gaps.sorted(), behind = wave.behind.sorted()
            self.report["seconds"] = wave.microphone.read().seconds
            self.report["frames"] = gaps.count
            self.report["gapMedianMax"] = [gaps[gaps.count / 2], gaps.last!].map { ($0 * 10000).rounded() / 10 }
            self.report["behindMedianMax"] = [behind[behind.count / 2], behind.last!].map { ($0 * 10000).rounded() / 10 }
            if let picture = self.window.contentView!.bitmapImageRepForCachingDisplay(in: self.window.contentView!.bounds) {
                self.web.takeSnapshot(with: nil) { page, _ in
                    NSGraphicsContext.saveGraphicsState()
                    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: picture)
                    page?.draw(in: self.web.bounds)
                    let at = wave.convert(wave.bounds, to: self.window.contentView!)
                    if let part = wave.bitmapImageRepForCachingDisplay(in: wave.bounds) { wave.cacheDisplay(in: wave.bounds, to: part); part.draw(in: at, from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil) }
                    NSGraphicsContext.restoreGraphicsState()
                    try? picture.representation(using: .png, properties: [:])?.write(to: testFolder.appendingPathComponent("recording.png"))
                    self.web.callAsyncJavaScript("const before = [$('elapsed').textContent, $('draft').textContent.length, $('error').textContent].join('|'); await finishRecording(); return before + '|' + $('keep').open", in: nil, in: .page) { result in
                        self.report["page"] = "\(result)"
                        self.finish(self.report)
                    }
                }
            }
        }
    }

    func finish(_ result: [String: Any]) {
        print(String(decoding: try! JSONSerialization.data(withJSONObject: result, options: .sortedKeys), as: UTF8.self))
        fflush(stdout)
        if server == nil { exit(0) }
        NSApp.terminate(nil)
    }
}

let app = NSApplication.shared
let delegate = App()
app.setActivationPolicy(.regular)
app.delegate = delegate
app.run()
