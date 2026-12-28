// Dialogue Recognition: a window around the local server. The page and all logic live in ../app.
import AppKit
import UniformTypeIdentifiers
import WebKit

// "--self-test [folder]" checks the launch and, given an empty folder, saves one listening file there.
let selfTest = CommandLine.arguments.contains("--self-test")
let testFolder = CommandLine.arguments.last.flatMap { selfTest && $0.hasPrefix("/") && CommandLine.arguments.count > 2 ? URL(fileURLWithPath: $0) : nil }

final class App: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    var window: NSWindow!
    var web: WKWebView!
    let note = NSTextField(labelWithString: "Starting…")
    var root = ""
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
        web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = self
        web.uiDelegate = self
        web.isHidden = true
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1240, height: 820),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.title = "Dialogue Recognition"
        window.contentMinSize = NSSize(width: 900, height: 620)
        window.isReleasedWhenClosed = false
        window.delegate = self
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
        window.setContentSize(NSSize(width: 1240, height: 820))
        window.center()
        window.setFrameAutosaveName("main")
        titles = web.observe(\.title) { [weak self] web, _ in
            DispatchQueue.main.async { self?.window.title = web.title.flatMap { $0.isEmpty ? nil : $0 } ?? "Dialogue Recognition" }
        }
        window.makeKeyAndOrderFront(nil)
        NSApp.activate()
        if findRoot() { start() } else { NSApp.terminate(nil) }
    }

    func valid(_ path: String) -> Bool {
        FileManager.default.isExecutableFile(atPath: path + "/.venv/bin/python")
            && FileManager.default.fileExists(atPath: path + "/app/server.py")
    }

    func findRoot() -> Bool {
        let built = Bundle.main.object(forInfoDictionaryKey: "ProjectRoot") as? String ?? ""
        root = [built, UserDefaults.standard.string(forKey: "root") ?? ""].first(where: valid) ?? ""
        while root.isEmpty {
            if selfTest { finish(["error": "project folder missing"]) }
            if ask("The Dialogue Recognition folder was not found", "It used to be at:\n\(built)\n\nIf you moved it, choose its new location.", ["Choose Folder…", "Quit"]) != 0 { return false }
            let panel = NSOpenPanel()
            panel.canChooseDirectories = true
            panel.canChooseFiles = false
            if panel.runModal() == .OK, let path = panel.url?.path, valid(path) {
                UserDefaults.standard.set(path, forKey: "root")
                root = path
            }
        }
        return true
    }

    func start() {
        note.stringValue = "Starting…"
        note.isHidden = false
        web.isHidden = true
        base = nil
        let process = Process(), pipe = Pipe()
        process.executableURL = URL(fileURLWithPath: root + "/.venv/bin/python")
        process.arguments = ["-u", "-m", "app.server", "--no-open", "--with-parent"]
        process.currentDirectoryURL = URL(fileURLWithPath: root)
        var environment = ProcessInfo.processInfo.environment
        environment["PATH"] = "/opt/homebrew/bin:/usr/local/bin:" + (environment["PATH"] ?? "/usr/bin:/bin")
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
                if !self.quitting && (self.base == nil || process.terminationStatus != 0) { self.failed() }
            }
        }
        do {
            server = process
            try process.run()
        } catch {
            server = nil
            return failed()
        }
        // On first launch macOS holds the server back until the user answers its folder prompt.
        DispatchQueue.main.asyncAfter(deadline: .now() + 4) {
            guard self.server === process && self.base == nil else { return }
            self.note.stringValue = "Your recordings are kept in the Documents folder.\nIf macOS asks for access, choose Allow."
        }
    }

    func failed() {
        if selfTest { finish(["error": "server failed"]) }
        web.isHidden = true
        note.stringValue = "Not running"
        note.isHidden = false
        let old = server
        server = nil
        old?.terminate()
        switch ask("Dialogue Recognition stopped working", "Finished transcripts and edits are safe.\n\nIf you declined access to the Documents folder, turn it on in System Settings › Privacy & Security › Files and Folders.", ["Restart", "Show Log", "Quit"]) {
        case 0: start()
        case 1:
            NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: root + "/jobs/server.log")])
            failed()
        default: NSApp.terminate(nil)
        }
    }

    // MARK: Page

    func webView(_ web: WKWebView, didFinish navigation: WKNavigation!) {
        web.isHidden = false
        note.isHidden = true
        window.makeFirstResponder(web)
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

    func webViewWebContentProcessDidTerminate(_ web: WKWebView) { web.reload() }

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

    func webView(_ web: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping @MainActor ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.message = "Choose one or more recordings. To reopen saved work, select a recording together with its transcript."
        panel.beginSheetModal(for: window) { completionHandler($0 == .OK ? panel.urls : nil) }
    }

    func webView(_ web: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping @MainActor () -> Void) {
        _ = ask(message, "", ["OK"])
        completionHandler()
    }

    func webView(_ web: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping @MainActor (Bool) -> Void) {
        completionHandler(ask(message, "", ["OK", "Cancel"]) == 0)
    }

    func webView(_ web: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor (String?) -> Void) {
        let field = NSTextField(string: defaultText ?? "")
        field.frame = NSRect(x: 0, y: 0, width: 320, height: 24)
        completionHandler(ask(prompt, "", ["Save", "Cancel"], field) == 0 ? field.stringValue : nil)
    }

    func ask(_ title: String, _ detail: String, _ buttons: [String], _ field: NSTextField? = nil) -> Int {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = detail
        for name in buttons {
            let button = alert.addButton(withTitle: name)
            if name == "Cancel" { button.keyEquivalent = "\u{1b}" }
        }
        alert.accessoryView = field
        alert.window.initialFirstResponder = field
        return alert.runModal().rawValue - NSApplication.ModalResponse.alertFirstButtonReturn.rawValue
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
            _ = ask("Could not save", error.localizedDescription, ["OK"])
            return
        }
        if selfTest {
            report["saved"] = url.lastPathComponent
            return finish(report)
        }
        if ask("Saved “\(url.lastPathComponent)”", "", ["OK", "Show in Finder"]) == 1 {
            NSWorkspace.shared.activateFileViewerSelecting([url])
        }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        let key = ObjectIdentifier(download)
        guard saved.removeValue(forKey: key) != nil else { return }   // The save panel was cancelled.
        if let part = parts.removeValue(forKey: key) { try? FileManager.default.removeItem(at: part) }
        _ = ask("Could not save", error.localizedDescription, ["OK"])
    }

    // MARK: Recordings opened from Finder

    func application(_ app: NSApplication, open urls: [URL]) {
        guard base != nil, web?.isHidden == false else { waiting += urls; return }
        window.makeKeyAndOrderFront(nil)
        send(urls)
    }

    func send(_ files: [URL]) {
        guard let base, let file = files.first else { return }
        var request = URLRequest(url: base.appendingPathComponent("api/jobs"), timeoutInterval: 3600)
        request.httpMethod = "POST"
        request.setValue("transcriber", forHTTPHeaderField: "X-Requested-With")
        request.setValue(file.lastPathComponent.addingPercentEncoding(withAllowedCharacters: .alphanumerics), forHTTPHeaderField: "X-Filename")
        URLSession.shared.uploadTask(with: request, fromFile: file) { _, response, _ in
            DispatchQueue.main.async {
                if (response as? HTTPURLResponse)?.statusCode == 201 { self.web.evaluateJavaScript("refresh()") }
                else { _ = self.ask("“\(file.lastPathComponent)” was not imported", "Check that the file opens, then try again.", ["OK"]) }
                self.send(Array(files.dropFirst()))
            }
        }.resume()
    }

    // MARK: Closing

    func applicationShouldHandleReopen(_ app: NSApplication, hasVisibleWindows: Bool) -> Bool {
        window.makeKeyAndOrderFront(nil)
        return true
    }

    func windowWillClose(_ notification: Notification) { web.evaluateJavaScript("audio.pause()") }

    func applicationShouldTerminate(_ app: NSApplication) -> NSApplication.TerminateReply {
        guard let base, let server, server.isRunning, !quitting else { return .terminateNow }
        var request = URLRequest(url: base.appendingPathComponent("api/ping"))
        request.timeoutInterval = 3
        URLSession.shared.dataTask(with: request) { data, _, _ in
            let reply = data.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any]
            DispatchQueue.main.async {
                if reply?["busy"] as? Bool == true, !selfTest,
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

    @objc func importFiles() { window.makeKeyAndOrderFront(nil); web.evaluateJavaScript("if ($('home').hidden) showHome(); $('files').click()") }
    @objc func find() { web.evaluateJavaScript("focusSearch()") }
    @objc func reloadPage() { web.reload() }
    @objc func zoomIn() { web.pageZoom = min(2, web.pageZoom + 0.1) }
    @objc func zoomOut() { web.pageZoom = max(0.7, web.pageZoom - 0.1) }
    @objc func zoomReset() { web.pageZoom = 1 }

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
        _ = add("File", [("Import…", #selector(importFiles), "o"), ("-", nil, ""),
                       ("Close Window", #selector(NSWindow.performClose(_:)), "w")])
        _ = add("Edit", [("Undo", Selector(("undo:")), "z"), ("Redo", Selector(("redo:")), "Z"), ("-", nil, ""),
                       ("Cut", #selector(NSText.cut(_:)), "x"), ("Copy", #selector(NSText.copy(_:)), "c"),
                       ("Paste", #selector(NSText.paste(_:)), "v"), ("Select All", #selector(NSText.selectAll(_:)), "a"),
                       ("-", nil, ""), ("Find", #selector(find), "f")])
        _ = add("View", [("Zoom In", #selector(zoomIn), "+"), ("Zoom Out", #selector(zoomOut), "-"), ("Actual Size", #selector(zoomReset), "0"),
                       ("-", nil, ""), ("Reload", #selector(reloadPage), "r")])
        NSApp.windowsMenu = add("Window", [("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m")])
        return bar
    }

    // MARK: Self-test: prints counts only, never any recording's text.

    func check() {
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
            let script = "JSON.stringify({page: !!document.getElementById('choose'), rows: document.querySelectorAll('.job').length, search: typeof focusSearch, m4a: document.createElement('audio').canPlayType('audio/mp4')})"
            self.web.evaluateJavaScript(script) { value, error in
                self.report = ["url": self.base?.absoluteString ?? "", "page": value ?? "\(String(describing: error))",
                               "ownServer": self.server?.isRunning ?? false]
                if testFolder == nil { return self.finish(self.report) }
                self.web.evaluateJavaScript("location.hash = document.querySelector('.job').dataset.job; setTimeout(() => document.querySelector('#export a').click(), 1500)")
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
