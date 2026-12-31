import Foundation
import CoreFoundation
import UIKit
import UniformTypeIdentifiers
import WebKit

/// JS <-> Swift bridge registered as `window.webkit.messageHandlers.yejianNative`.
///
/// Native capabilities declared in `rust-reader/web-ui/js/bridge.js`:
/// - `getAppIcon` / `setAppIcon`
/// - `getUiSystem` / `setUiSystem` (device-local appearance)
/// - `pickFiles`
/// - `shareFile`
/// - `openWebVerify`
/// - `setKeepAwake`
/// - `setStatusBarHidden`
/// - `haptic`
final class NativeBridge: NSObject, WKScriptMessageHandler, UIDocumentPickerDelegate {
    private weak var webView: WKWebView?
    private let presenterProvider: () -> UIViewController?
    private let serverInfoProvider: () -> YejianServerInfo?
    private let onSetKeepAwake: (Bool) -> Void
    private let onSetStatusBarHidden: (Bool) -> Void

    private let fileQueue = DispatchQueue(
        label: "app.yejian.reader.rust.bridge.files",
        qos: .userInitiated
    )
    private var pendingPickerCallbackId: String?
    private weak var activePicker: UIDocumentPickerViewController?
    private var changingIcon = false

    init(
        presenterProvider: @escaping () -> UIViewController?,
        serverInfoProvider: @escaping () -> YejianServerInfo?,
        onSetKeepAwake: @escaping (Bool) -> Void,
        onSetStatusBarHidden: @escaping (Bool) -> Void
    ) {
        self.presenterProvider = presenterProvider
        self.serverInfoProvider = serverInfoProvider
        self.onSetKeepAwake = onSetKeepAwake
        self.onSetStatusBarHidden = onSetStatusBarHidden
        super.init()
    }

    func attach(webView: WKWebView) {
        self.webView = webView
    }

    // MARK: - WKScriptMessageHandler

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        guard let body = message.body as? [String: Any],
              let action = body["action"] as? String else {
            return
        }
        let params = body["params"] as? [String: Any] ?? [:]
        let callbackId = body["callbackId"] as? String

        switch action {
        case "getAppIcon", "setAppIcon", "getUiSystem", "setUiSystem":
            guard let callbackId else { return }
            let origin = message.frameInfo.securityOrigin
            guard message.frameInfo.isMainFrame, let server = serverInfoProvider(),
                  origin.protocol == server.entryURL.scheme, origin.host == server.entryURL.host,
                  origin.port == Int(server.port) else {
                sendCallback(callId: callbackId, ok: false, payload: ["error": "请在页间中设置外观"])
                return
            }
            if action == "getAppIcon" {
                sendIconState(callbackId)
            } else if action == "setAppIcon" {
                changeIcon(params["id"] as? String, callbackId: callbackId)
            } else {
                // WKWebView storage is scoped to the ephemeral server port.
                let key = "reader.uiSystem"
                if action == "setUiSystem" {
                    guard let value = params["value"] as? String, ["apple", "google"].contains(value) else {
                        sendCallback(callId: callbackId, ok: false, payload: ["error": "未知界面风格"])
                        return
                    }
                    UserDefaults.standard.set(value, forKey: key)
                }
                let saved = UserDefaults.standard.string(forKey: key) ?? ""
                sendCallback(callId: callbackId, ok: true, payload: ["value": saved])
            }
        case "getShelfHabit", "setShelfHabit":
            guard let callbackId else { return }
            let origin = message.frameInfo.securityOrigin
            guard message.frameInfo.isMainFrame, let server = serverInfoProvider(),
                  origin.protocol == server.entryURL.scheme, origin.host == server.entryURL.host,
                  origin.port == Int(server.port) else {
                sendCallback(callId: callbackId, ok: false, payload: ["error": "请在页间书架中操作"])
                return
            }
            let key = "reader.shelfHabit"
            let prefs = UserDefaults.standard
            if action == "setShelfHabit" {
                if params["value"] is NSNull {
                    prefs.removeObject(forKey: key)
                } else {
                    guard let value = validShelfHabit(params["value"]) else {
                        sendCallback(callId: callbackId, ok: false, payload: ["error": "无效的常用筛选"])
                        return
                    }
                    prefs.set(value, forKey: key)
                }
                guard prefs.synchronize() else {
                    sendCallback(callId: callbackId, ok: false, payload: ["error": "常用筛选未落盘，请重试"])
                    return
                }
            }
            let raw = prefs.object(forKey: key)
            guard raw == nil || validShelfHabit(raw) != nil else {
                sendCallback(callId: callbackId, ok: false, payload: ["error": "无效的常用筛选"])
                return
            }
            var payload: [String: Any] = ["value": validShelfHabit(raw) as Any? ?? NSNull()]
            if action == "setShelfHabit" { payload["saved"] = true }
            sendCallback(callId: callbackId, ok: true, payload: payload)
        case "pickFiles":
            handlePickFiles(params: params, callbackId: callbackId)
        case "shareFile":
            handleShareFile(params: params, callbackId: callbackId)
        case "openWebVerify":
            handleOpenWebVerify(params: params, callbackId: callbackId)
        case "setKeepAwake":
            let enabled = params["enabled"] as? Bool ?? false
            onSetKeepAwake(enabled)
            if let callbackId {
                sendCallback(callId: callbackId, ok: true, payload: ["ok": true])
            }
        case "setStatusBarHidden":
            let hidden = params["hidden"] as? Bool ?? false
            onSetStatusBarHidden(hidden)
            if let callbackId {
                sendCallback(callId: callbackId, ok: true, payload: ["ok": true])
            }
        case "haptic":
            let style = params["style"] as? String ?? "light"
            triggerHaptic(style: style)
            if let callbackId {
                sendCallback(callId: callbackId, ok: true, payload: ["ok": true])
            }
        default:
            if let callbackId {
                sendCallback(
                    callId: callbackId,
                    ok: false,
                    payload: ["error": "不支持的原生操作：\(action)"]
                )
            }
        }
    }

    private func validShelfHabit(_ raw: Any?) -> [String: Any]? {
        guard let value = raw as? [String: Any], value.count == 2,
              let filter = value["filter"] as? String,
              ["all", "reading", "unread", "done"].contains(filter),
              let offline = value["offline"] as? NSNumber,
              CFGetTypeID(offline) == CFBooleanGetTypeID() else { return nil }
        return ["filter": filter, "offline": offline.boolValue]
    }

    // MARK: - App icon (UIKit owns the per-install choice, including across server restarts)

    private func sendIconState(_ callbackId: String) {
        let app = UIApplication.shared
        sendCallback(callId: callbackId, ok: true, payload: [
            "id": app.alternateIconName ?? "Cosmos",
            "supported": app.supportsAlternateIcons,
        ] as [String: Any])
    }

    private func changeIcon(_ id: String?, callbackId: String) {
        let app = UIApplication.shared
        guard let id, !id.isEmpty, app.supportsAlternateIcons, !changingIcon else {
            sendCallback(callId: callbackId, ok: false, payload: ["error": "暂时无法更换主屏幕图标"])
            return
        }
        let requested: String? = id == "Cosmos" ? nil : id
        if let requested {
            // actool writes these dictionaries from the target's alternate icon sets.
            let info = Bundle.main.infoDictionary
            let ipad = UIDevice.current.userInterfaceIdiom == .pad
            let icons = (ipad ? info?["CFBundleIcons~ipad"] : nil) ?? info?["CFBundleIcons"]
            let names = (icons as? [String: Any])?["CFBundleAlternateIcons"] as? [String: Any]
            guard names?[requested] != nil else {
                sendCallback(callId: callbackId, ok: false, payload: ["error": "当前安装包没有这款图标"])
                return
            }
        }
        guard requested != app.alternateIconName else { sendIconState(callbackId); return }
        changingIcon = true
        app.setAlternateIconName(requested) { [weak self] error in
            DispatchQueue.main.async {
                guard let self else { return }
                self.changingIcon = false
                if let error {
                    self.sendCallback(callId: callbackId, ok: false, payload: ["error": error.localizedDescription])
                } else {
                    self.sendIconState(callbackId)
                }
            }
        }
    }

    // MARK: - 1. pickFiles

    private func handlePickFiles(params: [String: Any], callbackId: String?) {
        let mode = (params["mode"] as? String ?? "archives").lowercased()
        let allowsMultiple = params["multiple"] as? Bool ?? (mode == "archives")

        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            guard let presenter = self.topPresenter() else {
                if let callbackId {
                    self.sendCallback(callId: callbackId, ok: true, payload: ["paths": []])
                }
                return
            }

            if let staleCallback = self.pendingPickerCallbackId {
                self.pendingPickerCallbackId = nil
                self.sendCallback(callId: staleCallback, ok: true, payload: ["paths": []])
            }
            if let existing = self.activePicker {
                existing.dismiss(animated: false)
                self.activePicker = nil
            }

            let contentTypes = self.contentTypes(for: mode)
            let picker = UIDocumentPickerViewController(
                forOpeningContentTypes: contentTypes,
                asCopy: true
            )
            picker.allowsMultipleSelection = allowsMultiple
            picker.delegate = self

            self.pendingPickerCallbackId = callbackId
            self.activePicker = picker
            presenter.present(picker, animated: true)
        }
    }

    private func contentTypes(for mode: String) -> [UTType] {
        var types: [UTType] = []

        func appendUnique(_ type: UTType?) {
            guard let type, !types.contains(type) else { return }
            types.append(type)
        }

        switch mode {
        case "js":
            appendUnique(.javaScript)
            appendUnique(UTType(filenameExtension: "js"))
            appendUnique(UTType(filenameExtension: "mjs"))
            appendUnique(.sourceCode)
            appendUnique(.plainText)

        case "backup":
            appendUnique(.json)
            appendUnique(.zip)
            appendUnique(UTType(filenameExtension: "yejian"))
            appendUnique(.archive)
            appendUnique(.data)

        case "aix":
            appendUnique(UTType(filenameExtension: "aix"))
            appendUnique(.zip)
            appendUnique(.archive)
            appendUnique(.data)

        default: // "archives"
            for id in ["org.yejian.cbz", "org.yejian.cbr", "org.yejian.cbt", "org.yejian.rar"] {
                appendUnique(UTType(id))
            }
            for ext in ["cbz", "cbr", "cbt", "zip", "rar", "tar", "gz"] {
                appendUnique(UTType(filenameExtension: ext))
            }
            appendUnique(.zip)
            appendUnique(.gzip)
            appendUnique(.archive)
            appendUnique(.data)
        }

        return types.isEmpty ? [.data] : types
    }

    func documentPicker(
        _ controller: UIDocumentPickerViewController,
        didPickDocumentsAt urls: [URL]
    ) {
        let callbackId = pendingPickerCallbackId
        pendingPickerCallbackId = nil
        activePicker = nil

        guard let callbackId else { return }
        guard !urls.isEmpty else {
            sendCallback(callId: callbackId, ok: true, payload: ["paths": []])
            return
        }

        fileQueue.async { [weak self] in
            guard let self else { return }
            let copied = YejianStorage.copyIntoInbox(urls: urls)
            self.sendCallback(callId: callbackId, ok: true, payload: ["paths": copied])
        }
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        let callbackId = pendingPickerCallbackId
        pendingPickerCallbackId = nil
        activePicker = nil

        if let callbackId {
            sendCallback(callId: callbackId, ok: true, payload: ["paths": []])
        }
    }

    // MARK: - 2. shareFile

    private func handleShareFile(params: [String: Any], callbackId: String?) {
        var callbackSent = false
        let resolveShare: (Bool, [String: Any]) -> Void = { [weak self] ok, payload in
            guard !callbackSent else { return }
            callbackSent = true
            if let callbackId {
                self?.sendCallback(callId: callbackId, ok: ok, payload: payload)
            }
        }

        guard let rawPath = (params["path"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !rawPath.isEmpty else {
            resolveShare(false, ["error": "缺少分享文件路径"])
            return
        }

        let requestedFilename = (params["filename"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)

        let sourceURL: URL
        if rawPath.lowercased().hasPrefix("file://"), let parsed = URL(string: rawPath) {
            sourceURL = parsed
        } else {
            sourceURL = URL(fileURLWithPath: rawPath)
        }

        fileQueue.async { [weak self] in
            guard let self else {
                resolveShare(false, ["error": "分享服务已释放"])
                return
            }

            let fm = FileManager.default
            var isDir: ObjCBool = false
            guard fm.fileExists(atPath: sourceURL.path, isDirectory: &isDir), !isDir.boolValue else {
                resolveShare(false, ["error": "待分享的文件不存在"])
                return
            }

            var itemURL = sourceURL
            var cleanupTempURL: URL?

            if let requestedFilename,
               !requestedFilename.isEmpty,
               requestedFilename != sourceURL.lastPathComponent {
                let safeName = YejianStorage.sanitizeFilename(requestedFilename)
                let tempDir = fm.temporaryDirectory
                    .appendingPathComponent("yejian-share-\(UUID().uuidString)", isDirectory: true)
                let stagedURL = tempDir.appendingPathComponent(safeName)
                do {
                    try fm.createDirectory(at: tempDir, withIntermediateDirectories: true)
                    try fm.copyItem(at: sourceURL, to: stagedURL)
                    itemURL = stagedURL
                    cleanupTempURL = tempDir
                } catch {
                    // Fall back to sharing the original file URL directly.
                }
            }

            DispatchQueue.main.async { [weak self] in
                guard let self, let presenter = self.topPresenter() else {
                    if let cleanupTempURL {
                        try? FileManager.default.removeItem(at: cleanupTempURL)
                    }
                    resolveShare(false, ["error": "当前无法弹出分享面板"])
                    return
                }

                let activity = UIActivityViewController(
                    activityItems: [itemURL],
                    applicationActivities: nil
                )
                activity.completionWithItemsHandler = { _, completed, _, error in
                    if let cleanupTempURL {
                        try? FileManager.default.removeItem(at: cleanupTempURL)
                    }
                    if let error {
                        resolveShare(false, ["error": error.localizedDescription])
                    } else {
                        resolveShare(true, [
                            "ok": completed,
                            "completed": completed,
                            "cancelled": !completed,
                        ])
                    }
                }

                if let popover = activity.popoverPresentationController {
                    popover.sourceView = presenter.view
                    popover.sourceRect = CGRect(
                        x: presenter.view.bounds.midX,
                        y: presenter.view.bounds.midY,
                        width: 1,
                        height: 1
                    )
                    popover.permittedArrowDirections = []
                }

                presenter.present(activity, animated: true)
            }
        }
    }

    // MARK: - 3. openWebVerify

    private func handleOpenWebVerify(params: [String: Any], callbackId: String?) {
        let rawURL = (params["url"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let userAgent = (params["userAgent"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let sourceId = (params["sourceId"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)

        guard let targetURL = URL(string: rawURL),
              let scheme = targetURL.scheme?.lowercased(),
              scheme == "http" || scheme == "https" else {
            if let callbackId {
                sendCallback(
                    callId: callbackId,
                    ok: true,
                    payload: ["cancelled": true, "error": "无效的验证链接"]
                )
            }
            return
        }

        let server = serverInfoProvider()

        DispatchQueue.main.async { [weak self] in
            guard let self, let presenter = self.topPresenter() else {
                if let callbackId {
                    self?.sendCallback(
                        callId: callbackId,
                        ok: true,
                        payload: ["cancelled": true, "error": "无法打开验证页面"]
                    )
                }
                return
            }

            let verifyVC = YejianWebVerifyViewController(
                targetURL: targetURL,
                userAgent: userAgent,
                sourceId: sourceId,
                serverInfo: server
            ) { [weak self] result in
                guard let self, let callbackId else { return }
                switch result {
                case .cancelled:
                    self.sendCallback(
                        callId: callbackId,
                        ok: true,
                        payload: ["cancelled": true]
                    )
                case .completed(let cookieCount, let finalURL):
                    self.sendCallback(
                        callId: callbackId,
                        ok: true,
                        payload: [
                            "ok": true,
                            "cookieCount": cookieCount,
                            "url": finalURL,
                        ]
                    )
                case .failed(let message):
                    self.sendCallback(
                        callId: callbackId,
                        ok: false,
                        payload: ["error": message]
                    )
                }
            }

            let nav = UINavigationController(rootViewController: verifyVC)
            nav.modalPresentationStyle = .fullScreen
            presenter.present(nav, animated: true)
        }
    }

    // MARK: - 4. haptic

    private func triggerHaptic(style: String) {
        DispatchQueue.main.async {
            switch style.lowercased() {
            case "light":
                let gen = UIImpactFeedbackGenerator(style: .light)
                gen.prepare()
                gen.impactOccurred()
            case "medium":
                let gen = UIImpactFeedbackGenerator(style: .medium)
                gen.prepare()
                gen.impactOccurred()
            case "heavy":
                let gen = UIImpactFeedbackGenerator(style: .heavy)
                gen.prepare()
                gen.impactOccurred()
            case "selection":
                let gen = UISelectionFeedbackGenerator()
                gen.prepare()
                gen.selectionChanged()
            case "success":
                let gen = UINotificationFeedbackGenerator()
                gen.prepare()
                gen.notificationOccurred(.success)
            case "warning":
                let gen = UINotificationFeedbackGenerator()
                gen.prepare()
                gen.notificationOccurred(.warning)
            case "error":
                let gen = UINotificationFeedbackGenerator()
                gen.prepare()
                gen.notificationOccurred(.error)
            default:
                let gen = UIImpactFeedbackGenerator(style: .light)
                gen.prepare()
                gen.impactOccurred()
            }
        }
    }

    // MARK: - Safe JSON-Serialized JS Callback

    private func sendCallback(callId: String, ok: Bool, payload: Any) {
        let envelope: [String: Any] = [
            "id": callId,
            "ok": ok,
            "payload": payload,
        ]
        guard JSONSerialization.isValidJSONObject(envelope),
              let data = try? JSONSerialization.data(withJSONObject: envelope, options: []),
              var jsonLiteral = String(data: data, encoding: .utf8) else {
            return
        }

        jsonLiteral = jsonLiteral
            .replacingOccurrences(of: "\u{2028}", with: "\\u2028")
            .replacingOccurrences(of: "\u{2029}", with: "\\u2029")

        let script = """
        (function() {
            var msg = \(jsonLiteral);
            if (typeof window.__yejianNativeCallback === 'function') {
                window.__yejianNativeCallback(msg.id, msg.ok, msg.payload);
            }
        })();
        """

        DispatchQueue.main.async { [weak self] in
            self?.webView?.evaluateJavaScript(script, completionHandler: nil)
        }
    }

    private func topPresenter() -> UIViewController? {
        guard var current = presenterProvider(), current.view.window != nil else {
            return nil
        }
        while let presented = current.presentedViewController {
            if presented.isBeingDismissed {
                return nil
            }
            current = presented
        }
        if current.isBeingPresented || current.isBeingDismissed {
            return nil
        }
        return current
    }
}

// MARK: - Full-Screen Modal Web Verification & Cookie Sync Controller

private enum WebVerifyOutcome {
    case completed(cookieCount: Int, finalURL: String)
    case cancelled
    case failed(String)
}

private final class YejianWebVerifyViewController: UIViewController, WKNavigationDelegate {
    private let targetURL: URL
    private let userAgent: String
    private let sourceId: String
    private let serverInfo: YejianServerInfo?
    private let completion: (WebVerifyOutcome) -> Void

    private let webView: WKWebView
    private let progressView = UIProgressView(progressViewStyle: .bar)
    private var progressObservation: NSKeyValueObservation?
    private var doneItem: UIBarButtonItem?
    private var finished = false

    init(
        targetURL: URL,
        userAgent: String,
        sourceId: String,
        serverInfo: YejianServerInfo?,
        completion: @escaping (WebVerifyOutcome) -> Void
    ) {
        self.targetURL = targetURL
        self.userAgent = userAgent
        self.sourceId = sourceId
        self.serverInfo = serverInfo
        self.completion = completion

        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        self.webView = WKWebView(frame: .zero, configuration: configuration)
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) {
        nil
    }

    deinit {
        progressObservation?.invalidate()
        if !finished {
            let cb = completion
            DispatchQueue.main.async {
                cb(.cancelled)
            }
        }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground

        navigationItem.title = "完成验证或登录后点「完成」"
        navigationItem.leftBarButtonItem = UIBarButtonItem(
            title: "取消",
            style: .plain,
            target: self,
            action: #selector(handleCancel)
        )

        let doneButton = UIBarButtonItem(
            title: "完成",
            style: .done,
            target: self,
            action: #selector(handleDone)
        )
        let reloadButton = UIBarButtonItem(
            barButtonSystemItem: .refresh,
            target: self,
            action: #selector(handleReload)
        )
        self.doneItem = doneButton
        navigationItem.rightBarButtonItems = [doneButton, reloadButton]

        if !userAgent.isEmpty {
            webView.customUserAgent = userAgent
        }
        webView.navigationDelegate = self
        webView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(webView)

        progressView.translatesAutoresizingMaskIntoConstraints = false
        progressView.isHidden = true
        view.addSubview(progressView)

        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            webView.bottomAnchor.constraint(equalTo: view.bottomAnchor),

            progressView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            progressView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            progressView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            progressView.heightAnchor.constraint(equalToConstant: 2),
        ])

        progressObservation = webView.observe(\.estimatedProgress, options: [.new]) { [weak self] wv, _ in
            guard let self else { return }
            let progress = Float(wv.estimatedProgress)
            self.progressView.isHidden = progress >= 1.0
            self.progressView.setProgress(progress, animated: progress > self.progressView.progress)
        }

        webView.load(URLRequest(url: targetURL))
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if let title = webView.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
            navigationItem.title = title
        } else if let host = webView.url?.host {
            navigationItem.title = host
        }
    }

    @objc private func handleReload() {
        webView.reload()
    }

    @objc private func handleCancel() {
        finish(with: .cancelled, shouldDismiss: true)
    }

    @objc private func handleDone() {
        guard !finished else { return }
        doneItem?.isEnabled = false
        navigationItem.title = "正在同步 Cookie…"

        let effectiveURL = webView.url ?? targetURL
        let hosts = collectMatchHosts(primary: targetURL, current: webView.url)

        webView.configuration.websiteDataStore.httpCookieStore.getAllCookies { [weak self] allCookies in
            guard let self else { return }
            let matched = allCookies.filter { cookie in
                Self.cookieDomain(cookie.domain, matchesAnyOf: hosts)
            }

            // Deduplicate by cookie name (later match wins).
            var orderedNames: [String] = []
            var byName: [String: String] = [:]
            for cookie in matched {
                let name = cookie.name.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !name.isEmpty else { continue }
                if byName[name] == nil {
                    orderedNames.append(name)
                }
                byName[name] = cookie.value
            }

            let cookieItems: [[String: String]] = orderedNames.compactMap { name in
                guard let value = byName[name] else { return nil }
                return ["name": name, "value": value]
            }

            self.resolveEffectiveUserAgent { resolvedUA in
                self.syncCookiesToRust(
                    url: effectiveURL,
                    cookies: cookieItems,
                    userAgent: resolvedUA
                )
            }
        }
    }

    private func resolveEffectiveUserAgent(_ callback: @escaping (String) -> Void) {
        if !userAgent.isEmpty {
            callback(userAgent)
            return
        }
        webView.evaluateJavaScript("navigator.userAgent") { result, _ in
            let ua = (result as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            callback(ua)
        }
    }

    private func syncCookiesToRust(
        url: URL,
        cookies: [[String: String]],
        userAgent: String
    ) {
        guard !cookies.isEmpty else {
            finish(
                with: .completed(cookieCount: 0, finalURL: url.absoluteString),
                shouldDismiss: true
            )
            return
        }

        guard let server = serverInfo else {
            finish(with: .failed("本地核心服务尚未就绪，无法写入 Cookie"), shouldDismiss: true)
            return
        }

        let endpoint = server.baseURL.appendingPathComponent("api/sources/cookies")
        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"
        request.timeoutInterval = 20
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(server.token, forHTTPHeaderField: "X-Yejian-Token")

        var payload: [String: Any] = [
            "url": url.absoluteString,
            "cookies": cookies,
        ]
        if !userAgent.isEmpty {
            payload["user_agent"] = userAgent
        }
        if !sourceId.isEmpty {
            payload["source_id"] = sourceId
        }

        guard let body = try? JSONSerialization.data(withJSONObject: payload, options: []) else {
            finish(with: .failed("Cookie 数据序列化失败"), shouldDismiss: true)
            return
        }
        request.httpBody = body

        let task = URLSession.shared.dataTask(with: request) { [weak self] data, response, error in
            guard let self else { return }
            if let error {
                self.finish(
                    with: .failed("写入 Cookie 失败：\(error.localizedDescription)"),
                    shouldDismiss: true
                )
                return
            }

            if let http = response as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
                var detail = "HTTP \(http.statusCode)"
                if let data,
                   let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                   let msg = obj["error"] as? String ?? obj["message"] as? String,
                   !msg.isEmpty {
                    detail = msg
                }
                self.finish(with: .failed("写入 Cookie 失败：\(detail)"), shouldDismiss: true)
                return
            }

            self.finish(
                with: .completed(cookieCount: cookies.count, finalURL: url.absoluteString),
                shouldDismiss: true
            )
        }
        task.resume()
    }

    private func finish(with outcome: WebVerifyOutcome, shouldDismiss: Bool) {
        let deliver = { [weak self] in
            guard let self, !self.finished else { return }
            self.finished = true
            let deliverOutcome = {
                self.completion(outcome)
            }
            if shouldDismiss {
                self.dismiss(animated: true, completion: deliverOutcome)
            } else {
                deliverOutcome()
            }
        }

        if Thread.isMainThread {
            deliver()
        } else {
            DispatchQueue.main.async(execute: deliver)
        }
    }

    private func collectMatchHosts(primary: URL, current: URL?) -> [String] {
        var hosts: [String] = []
        for candidate in [primary.host, current?.host] {
            if let host = candidate?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
               !host.isEmpty,
               !hosts.contains(host) {
                hosts.append(host)
            }
        }
        return hosts
    }

    private static func cookieDomain(_ rawDomain: String, matchesAnyOf hosts: [String]) -> Bool {
        let cleaned = rawDomain.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let bare = cleaned.hasPrefix(".") ? String(cleaned.dropFirst()) : cleaned
        guard !bare.isEmpty else { return false }
        return hosts.contains { host in
            host == bare || host.hasSuffix("." + bare)
        }
    }
}
