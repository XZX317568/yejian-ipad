import Foundation
import UIKit

/// Active local server session details returned by `yejian_v6_start_server`.
struct YejianServerInfo {
    let port: UInt16
    let token: String
    let baseURL: URL
    let entryURL: URL
}

enum YejianServerStartError: LocalizedError {
    case message(String)

    var errorDescription: String? {
        switch self {
        case .message(let text):
            return text
        }
    }
}

/// Shared filesystem paths and safe copy/import helpers for the iOS shell.
enum YejianStorage {
    static var appDataURL: URL {
        let base = FileManager.default.urls(
            for: .applicationSupportDirectory,
            in: .userDomainMask
        ).first ?? FileManager.default.temporaryDirectory
        return base.appendingPathComponent("Yejian", isDirectory: true)
    }

    static var inboxURL: URL {
        appDataURL.appendingPathComponent("inbox", isDirectory: true)
    }

    static var documentsURL: URL {
        FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
    }

    static var bundledWebUIURL: URL? {
        Bundle.main.resourceURL?.appendingPathComponent("web-ui", isDirectory: true)
    }

    static func ensureDirectories() throws {
        let fm = FileManager.default
        try fm.createDirectory(at: appDataURL, withIntermediateDirectories: true)
        try fm.createDirectory(at: inboxURL, withIntermediateDirectories: true)
    }

    static func isComicArchiveExtension(_ ext: String) -> Bool {
        switch ext.lowercased() {
        case "cbz", "cbr", "cbt", "zip", "rar", "tar":
            return true
        default:
            return false
        }
    }

    static func sanitizeFilename(_ raw: String) -> String {
        var name = raw
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "\\", with: "_")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if name.isEmpty || name == "." || name == ".." {
            name = "import-\(Int(Date().timeIntervalSince1970))"
        }
        if name.count > 180 {
            let nsName = name as NSString
            let ext = nsName.pathExtension
            let base = nsName.deletingPathExtension
            let limit = max(1, 180 - (ext.isEmpty ? 0 : ext.count + 1))
            name = String(base.prefix(limit)) + (ext.isEmpty ? "" : ".\(ext)")
        }
        return name
    }

    static func uniqueInboxURL(for filename: String) -> URL {
        let fm = FileManager.default
        let safe = sanitizeFilename(filename)
        let nsName = safe as NSString
        let base = nsName.deletingPathExtension
        let ext = nsName.pathExtension

        var candidate = safe
        var index = 2
        while fm.fileExists(atPath: inboxURL.appendingPathComponent(candidate).path) {
            candidate = ext.isEmpty ? "\(base) (\(index))" : "\(base) (\(index)).\(ext)"
            index += 1
        }
        return inboxURL.appendingPathComponent(candidate)
    }

    /// Safely copies external/security-scoped URLs into `Application Support/Yejian/inbox`.
    /// Original files outside `Documents/Inbox` are never modified or removed.
    static func copyIntoInbox(urls: [URL], removeIfInsideDocumentsInbox: Bool = false) -> [String] {
        let fm = FileManager.default
        do {
            try ensureDirectories()
        } catch {
            NSLog("YejianStorage: failed to create inbox directory: %@", error.localizedDescription)
            return []
        }

        let systemInboxPath = documentsURL
            .appendingPathComponent("Inbox", isDirectory: true)
            .standardizedFileURL
            .path

        var copiedPaths: [String] = []
        for url in urls {
            let scoped = url.startAccessingSecurityScopedResource()
            defer {
                if scoped {
                    url.stopAccessingSecurityScopedResource()
                }
            }

            let tempURL = inboxURL.appendingPathComponent(".import-\(UUID().uuidString).part")
            do {
                try fm.copyItem(at: url, to: tempURL)
                let destination = uniqueInboxURL(for: url.lastPathComponent)
                try fm.moveItem(at: tempURL, to: destination)
                copiedPaths.append(destination.path)

                if removeIfInsideDocumentsInbox {
                    let standardized = url.standardizedFileURL.path
                    if standardized.hasPrefix(systemInboxPath + "/") {
                        try? fm.removeItem(at: url)
                    }
                }
            } catch {
                try? fm.removeItem(at: tempURL)
                NSLog(
                    "YejianStorage: failed to copy %@ into inbox: %@",
                    url.lastPathComponent,
                    error.localizedDescription
                )
            }
        }
        return copiedPaths
    }
}

@objc(YejianAppDelegate)
final class YejianAppDelegate: UIResponder, UIApplicationDelegate {
    var window: UIWindow?
    private(set) var mainViewController: MainViewController?

    private let stateLock = NSLock()
    private var serverInfo: YejianServerInfo?
    private var pendingImportPaths: [String] = []
    private var wantsKeepAwake = false

    private let importQueue = DispatchQueue(
        label: "app.yejian.reader.rust.import",
        qos: .userInitiated
    )

    static var shared: YejianAppDelegate? {
        UIApplication.shared.delegate as? YejianAppDelegate
    }

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        try? YejianStorage.ensureDirectories()

        let rootVC = MainViewController(appDelegate: self)
        self.mainViewController = rootVC

        let mainWindow = UIWindow(frame: UIScreen.main.bounds)
        mainWindow.rootViewController = rootVC
        mainWindow.makeKeyAndVisible()
        self.window = mainWindow

        if let launchURL = launchOptions?[.url] as? URL {
            handleIncomingFileURLs([launchURL])
        }

        // Adopt leftover files placed by "Copy to 页间" (`Documents/Inbox`) or Finder file sharing.
        importQueue.async { [weak self] in
            self?.adoptDocumentsInbox()
        }

        return true
    }

    func application(
        _ app: UIApplication,
        open url: URL,
        options: [UIApplication.OpenURLOptionsKey: Any] = [:]
    ) -> Bool {
        guard url.isFileURL else {
            return false
        }
        handleIncomingFileURLs([url])
        return true
    }

    func applicationWillResignActive(_ application: UIApplication) {
        application.isIdleTimerDisabled = false
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
        application.isIdleTimerDisabled = false
    }

    func applicationDidBecomeActive(_ application: UIApplication) {
        applyKeepAwakeToApplication()
    }

    func applicationWillEnterForeground(_ application: UIApplication) {
        applyKeepAwakeToApplication()
    }

    func applicationWillTerminate(_ application: UIApplication) {
        application.isIdleTimerDisabled = false
        yejianStopEmbeddedServer()
    }

    // MARK: - Keep Awake

    func setKeepAwake(_ enabled: Bool) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.wantsKeepAwake = enabled
            self.applyKeepAwakeToApplication()
        }
    }

    private func applyKeepAwakeToApplication() {
        let shouldKeep = wantsKeepAwake && UIApplication.shared.applicationState != .background
        UIApplication.shared.isIdleTimerDisabled = shouldKeep
    }

    // MARK: - Server Lifecycle & Auto-Import

    func didStartServer(_ info: YejianServerInfo) {
        stateLock.lock()
        serverInfo = info
        let queued = pendingImportPaths
        pendingImportPaths.removeAll()
        stateLock.unlock()

        if !queued.isEmpty {
            importQueue.async { [weak self] in
                self?.postImportPaths(queued, server: info)
            }
        }
    }

    func currentServerInfo() -> YejianServerInfo? {
        stateLock.lock()
        defer { stateLock.unlock() }
        return serverInfo
    }

    private func handleIncomingFileURLs(_ urls: [URL]) {
        importQueue.async { [weak self] in
            guard let self else { return }
            let archiveURLs = urls.filter { url in
                let supported = YejianStorage.isComicArchiveExtension(url.pathExtension)
                if !supported {
                    NSLog(
                        "YejianAppDelegate: skipping non-archive incoming file: %@",
                        url.lastPathComponent
                    )
                }
                return supported
            }
            guard !archiveURLs.isEmpty else { return }
            let copied = YejianStorage.copyIntoInbox(urls: archiveURLs, removeIfInsideDocumentsInbox: true)
            guard !copied.isEmpty else { return }
            self.enqueueOrImport(paths: copied)
        }
    }

    private func adoptDocumentsInbox() {
        let fm = FileManager.default
        do {
            try YejianStorage.ensureDirectories()
        } catch {
            return
        }

        let systemInbox = YejianStorage.documentsURL.appendingPathComponent("Inbox", isDirectory: true)
        var sources: [URL] = []

        if let inboxEntries = try? fm.contentsOfDirectory(
            at: systemInbox,
            includingPropertiesForKeys: [.isRegularFileKey],
            options: [.skipsHiddenFiles]
        ) {
            sources.append(
                contentsOf: inboxEntries.filter {
                    isRegularFile($0) && YejianStorage.isComicArchiveExtension($0.pathExtension)
                }
            )
        }

        // Also adopt comic archives dropped directly into Documents via Finder / Files sharing.
        if let docEntries = try? fm.contentsOfDirectory(
            at: YejianStorage.documentsURL,
            includingPropertiesForKeys: [.isRegularFileKey],
            options: [.skipsHiddenFiles]
        ) {
            sources.append(
                contentsOf: docEntries.filter {
                    isRegularFile($0) && YejianStorage.isComicArchiveExtension($0.pathExtension)
                }
            )
        }

        guard !sources.isEmpty else { return }

        var adoptedPaths: [String] = []
        for src in sources {
            let dest = YejianStorage.uniqueInboxURL(for: src.lastPathComponent)
            do {
                try fm.moveItem(at: src, to: dest)
                adoptedPaths.append(dest.path)
            } catch {
                // Fallback to copy + delete across volumes if moveItem fails.
                let tempURL = YejianStorage.inboxURL.appendingPathComponent(".adopt-\(UUID().uuidString).part")
                do {
                    try fm.copyItem(at: src, to: tempURL)
                    try fm.moveItem(at: tempURL, to: dest)
                    try? fm.removeItem(at: src)
                    adoptedPaths.append(dest.path)
                } catch {
                    try? fm.removeItem(at: tempURL)
                    NSLog(
                        "YejianAppDelegate: failed to adopt %@: %@",
                        src.lastPathComponent,
                        error.localizedDescription
                    )
                }
            }
        }

        if !adoptedPaths.isEmpty {
            enqueueOrImport(paths: adoptedPaths)
        }
    }

    private func isRegularFile(_ url: URL) -> Bool {
        (try? url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) ?? false
    }

    private func enqueueOrImport(paths: [String]) {
        stateLock.lock()
        let activeServer = serverInfo
        if activeServer == nil {
            pendingImportPaths.append(contentsOf: paths)
        }
        stateLock.unlock()

        if let activeServer {
            postImportPaths(paths, server: activeServer)
        }
    }

    private func postImportPaths(_ paths: [String], server: YejianServerInfo) {
        let endpoint = server.baseURL.appendingPathComponent("api/library/import")
        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"
        request.timeoutInterval = 120
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(server.token, forHTTPHeaderField: "X-Yejian-Token")

        let payload: [String: Any] = ["paths": paths]
        guard let body = try? JSONSerialization.data(withJSONObject: payload, options: []) else {
            return
        }
        request.httpBody = body

        let task = URLSession.shared.dataTask(with: request) { _, response, error in
            if let error {
                NSLog("YejianAppDelegate: auto-import request failed: %@", error.localizedDescription)
                return
            }
            if let httpResp = response as? HTTPURLResponse, !(200...299).contains(httpResp.statusCode) {
                NSLog("YejianAppDelegate: auto-import returned HTTP %d", httpResp.statusCode)
            }
        }
        task.resume()
    }
}
