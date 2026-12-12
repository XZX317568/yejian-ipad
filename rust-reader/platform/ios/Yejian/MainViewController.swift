import Foundation
import UIKit
import WebKit

/// Breaks the retain cycle between `WKUserContentController` and `NativeBridge`.
private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?

    init(target: WKScriptMessageHandler) {
        self.target = target
        super.init()
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        target?.userContentController(userContentController, didReceive: message)
    }
}

/// Full-screen edge-to-edge `WKWebView` host for Yejian v6 on iPad.
final class MainViewController: UIViewController, WKNavigationDelegate, WKUIDelegate {
    private static let bridgeHandlerName = "yejianNative"
    /// Lightweight dedicated haptic channel (fire-and-forget, no callback round-trip).
    /// JS side: `window.webkit?.messageHandlers?.yejianHaptic?.postMessage({ style })`.
    private static let hapticHandlerName = "yejianHaptic"

    private weak var appDelegate: YejianAppDelegate?
    private let serverQueue = DispatchQueue(
        label: "app.yejian.reader.rust.server",
        qos: .userInitiated
    )

    private var webView: WKWebView!
    private var nativeBridge: NativeBridge!
    private var hapticBridge: HapticBridge!
    private var serverInfo: YejianServerInfo?
    private var statusBarHiddenState = false
    private var isStartingServer = false
    private var hasLoadedMainPage = false

    // Minimalist Apple Books-inspired splash / retry fallback overlay.
    private let overlayView = UIView()
    private let titleLabel = UILabel()
    private let messageLabel = UILabel()
    private let spinner = UIActivityIndicatorView(style: .medium)
    private let retryButton = UIButton(type: .system)

    private static var adaptivePaperBackground: UIColor {
        UIColor { trait in
            if trait.userInterfaceStyle == .dark {
                return UIColor.black
            }
            return UIColor(red: 250.0 / 255.0, green: 247.0 / 255.0, blue: 242.0 / 255.0, alpha: 1.0)
        }
    }

    private static var adaptiveInkColor: UIColor {
        UIColor { trait in
            if trait.userInterfaceStyle == .dark {
                return UIColor(red: 235.0 / 255.0, green: 235.0 / 255.0, blue: 240.0 / 255.0, alpha: 1.0)
            }
            return UIColor(red: 44.0 / 255.0, green: 38.0 / 255.0, blue: 33.0 / 255.0, alpha: 1.0)
        }
    }

    private static var adaptiveSecondaryInkColor: UIColor {
        UIColor { trait in
            if trait.userInterfaceStyle == .dark {
                return UIColor(red: 156.0 / 255.0, green: 156.0 / 255.0, blue: 164.0 / 255.0, alpha: 1.0)
            }
            return UIColor(red: 120.0 / 255.0, green: 109.0 / 255.0, blue: 98.0 / 255.0, alpha: 1.0)
        }
    }

    private static var adaptiveAccentColor: UIColor {
        UIColor(red: 170.0 / 255.0, green: 94.0 / 255.0, blue: 24.0 / 255.0, alpha: 1.0)
    }

    init(appDelegate: YejianAppDelegate) {
        self.appDelegate = appDelegate
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) {
        nil
    }

    deinit {
        webView?.configuration.userContentController.removeScriptMessageHandler(
            forName: Self.bridgeHandlerName
        )
        webView?.configuration.userContentController.removeScriptMessageHandler(
            forName: Self.hapticHandlerName
        )
    }

    override var prefersStatusBarHidden: Bool {
        statusBarHiddenState
    }

    override var preferredStatusBarUpdateAnimation: UIStatusBarAnimation {
        .fade
    }

    override var preferredScreenEdgesDeferringSystemGestures: UIRectEdge {
        [.bottom]
    }

    override var prefersHomeIndicatorAutoHidden: Bool {
        statusBarHiddenState
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Self.adaptivePaperBackground

        setupWebView()
        setupOverlay()
        startServerAndLoad()
    }

    // MARK: - Setup

    private func setupWebView() {
        nativeBridge = NativeBridge(
            presenterProvider: { [weak self] in self },
            serverInfoProvider: { [weak self] in self?.serverInfo },
            onSetKeepAwake: { [weak self] enabled in
                self?.appDelegate?.setKeepAwake(enabled)
            },
            onSetStatusBarHidden: { [weak self] hidden in
                self?.setStatusBarHidden(hidden)
            }
        )

        hapticBridge = HapticBridge()

        let userContentController = WKUserContentController()
        userContentController.add(
            WeakScriptMessageHandler(target: nativeBridge),
            name: Self.bridgeHandlerName
        )
        userContentController.add(
            WeakScriptMessageHandler(target: hapticBridge),
            name: Self.hapticHandlerName
        )

        let configuration = WKWebViewConfiguration()
        configuration.userContentController = userContentController
        configuration.websiteDataStore = .default()
        configuration.allowsInlineMediaPlayback = true
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true

        let wv = WKWebView(frame: view.bounds, configuration: configuration)
        wv.translatesAutoresizingMaskIntoConstraints = false
        wv.accessibilityIdentifier = "yejian.webview"
        wv.navigationDelegate = self
        wv.uiDelegate = self
        wv.isOpaque = false
        wv.backgroundColor = Self.adaptivePaperBackground
        wv.scrollView.backgroundColor = Self.adaptivePaperBackground
        wv.scrollView.contentInsetAdjustmentBehavior = .never
        wv.scrollView.bounces = false
        wv.scrollView.showsHorizontalScrollIndicator = false
        wv.scrollView.showsVerticalScrollIndicator = false
        wv.allowsBackForwardNavigationGestures = false
        wv.allowsLinkPreview = false
        #if DEBUG
        if #available(iOS 16.4, *) {
            wv.isInspectable = true
        }
        #endif

        view.addSubview(wv)
        NSLayoutConstraint.activate([
            wv.topAnchor.constraint(equalTo: view.topAnchor),
            wv.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            wv.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            wv.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])

        self.webView = wv
        nativeBridge.attach(webView: wv)
    }

    private func setupOverlay() {
        overlayView.translatesAutoresizingMaskIntoConstraints = false
        overlayView.backgroundColor = Self.adaptivePaperBackground
        overlayView.accessibilityIdentifier = "yejian.loading.overlay"

        let stack = UIStackView()
        stack.translatesAutoresizingMaskIntoConstraints = false
        stack.axis = .vertical
        stack.alignment = .center
        stack.spacing = 14

        titleLabel.text = "页间"
        titleLabel.font = UIFont.systemFont(ofSize: 30, weight: .semibold)
        titleLabel.textColor = Self.adaptiveInkColor

        messageLabel.text = "正在唤醒本地书房…"
        messageLabel.font = UIFont.systemFont(ofSize: 15, weight: .regular)
        messageLabel.textColor = Self.adaptiveSecondaryInkColor
        messageLabel.textAlignment = .center
        messageLabel.numberOfLines = 0

        spinner.color = Self.adaptiveSecondaryInkColor
        spinner.hidesWhenStopped = true

        var retryConfig = UIButton.Configuration.filled()
        retryConfig.title = "重新连接"
        retryConfig.baseBackgroundColor = Self.adaptiveAccentColor
        retryConfig.baseForegroundColor = .white
        retryConfig.cornerStyle = .capsule
        retryConfig.contentInsets = NSDirectionalEdgeInsets(top: 10, leading: 26, bottom: 10, trailing: 26)
        retryConfig.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { incoming in
            var outgoing = incoming
            outgoing.font = UIFont.systemFont(ofSize: 16, weight: .medium)
            return outgoing
        }
        retryButton.configuration = retryConfig
        retryButton.accessibilityIdentifier = "yejian.retry.button"
        retryButton.isHidden = true
        retryButton.addTarget(self, action: #selector(handleRetryTapped), for: .touchUpInside)

        stack.addArrangedSubview(titleLabel)
        stack.addArrangedSubview(spinner)
        stack.addArrangedSubview(messageLabel)
        stack.addArrangedSubview(retryButton)

        overlayView.addSubview(stack)
        view.addSubview(overlayView)

        NSLayoutConstraint.activate([
            overlayView.topAnchor.constraint(equalTo: view.topAnchor),
            overlayView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            overlayView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            overlayView.bottomAnchor.constraint(equalTo: view.bottomAnchor),

            stack.centerXAnchor.constraint(equalTo: overlayView.centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: overlayView.centerYAnchor),
            stack.leadingAnchor.constraint(greaterThanOrEqualTo: overlayView.leadingAnchor, constant: 36),
            stack.trailingAnchor.constraint(lessThanOrEqualTo: overlayView.trailingAnchor, constant: -36),
        ])
    }

    // MARK: - Server Boot & Loading

    private func startServerAndLoad() {
        guard !isStartingServer else { return }
        isStartingServer = true
        showLoadingOverlay(message: "正在启动本地核心服务…")

        let dataDirURL = YejianStorage.appDataURL
        let uiDirURL = YejianStorage.bundledWebUIURL

        serverQueue.async { [weak self] in
            guard let self else { return }

            do {
                try YejianStorage.ensureDirectories()
            } catch {
                self.finishStartOnMain(.failure(.message("无法准备数据目录：\(error.localizedDescription)")))
                return
            }

            guard let uiDirURL else {
                self.finishStartOnMain(.failure(.message("应用资源目录不可用，请重新安装页间")))
                return
            }

            let indexFile = uiDirURL.appendingPathComponent("index.html")
            guard FileManager.default.fileExists(atPath: indexFile.path) else {
                self.finishStartOnMain(.failure(.message("应用包内缺少内置界面资源 web-ui/index.html")))
                return
            }

            let result = yejianStartEmbeddedServer(
                dataDir: dataDirURL.path,
                uiDir: uiDirURL.path,
                port: 0
            )
            self.finishStartOnMain(result)
        }
    }

    private func finishStartOnMain(_ result: Result<YejianServerInfo, YejianServerStartError>) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.isStartingServer = false

            switch result {
            case .success(let info):
                self.serverInfo = info
                self.appDelegate?.didStartServer(info)
                var request = URLRequest(url: info.entryURL)
                request.cachePolicy = .reloadIgnoringLocalCacheData
                self.webView.load(request)

            case .failure(let error):
                self.showErrorOverlay(message: error.localizedDescription)
            }
        }
    }

    @objc private func handleRetryTapped() {
        if let info = serverInfo {
            showLoadingOverlay(message: "正在重新载入界面…")
            var request = URLRequest(url: info.entryURL)
            request.cachePolicy = .reloadIgnoringLocalCacheData
            webView.load(request)
        } else {
            startServerAndLoad()
        }
    }

    // MARK: - Overlay & System Chrome

    private func showLoadingOverlay(message: String) {
        overlayView.isHidden = false
        overlayView.alpha = 1
        messageLabel.text = message
        retryButton.isHidden = true
        spinner.startAnimating()
    }

    private func showErrorOverlay(message: String) {
        overlayView.isHidden = false
        overlayView.alpha = 1
        spinner.stopAnimating()
        messageLabel.text = message
        retryButton.isHidden = false
    }

    private func hideOverlaySmoothly() {
        guard !overlayView.isHidden else { return }
        spinner.stopAnimating()
        UIView.animate(
            withDuration: 0.24,
            delay: 0,
            options: [.curveEaseOut, .beginFromCurrentState]
        ) {
            self.overlayView.alpha = 0
        } completion: { _ in
            if self.overlayView.alpha == 0 {
                self.overlayView.isHidden = true
            }
        }
    }

    func setStatusBarHidden(_ hidden: Bool) {
        DispatchQueue.main.async { [weak self] in
            guard let self, self.statusBarHiddenState != hidden else { return }
            self.statusBarHiddenState = hidden
            UIView.animate(withDuration: 0.22) {
                self.setNeedsStatusBarAppearanceUpdate()
            }
            self.setNeedsUpdateOfHomeIndicatorAutoHidden()
        }
    }

    // MARK: - WKNavigationDelegate

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        hasLoadedMainPage = true
        hideOverlaySmoothly()
    }

    func webView(
        _ webView: WKWebView,
        didFailProvisionalNavigation navigation: WKNavigation!,
        withError error: Error
    ) {
        handleNavigationFailure(error)
    }

    func webView(
        _ webView: WKWebView,
        didFail navigation: WKNavigation!,
        withError error: Error
    ) {
        handleNavigationFailure(error)
    }

    private func handleNavigationFailure(_ error: Error) {
        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled {
            return
        }
        if !hasLoadedMainPage {
            showErrorOverlay(message: "无法连接到本地书房页面：\(error.localizedDescription)")
        }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if let info = serverInfo {
            var request = URLRequest(url: info.entryURL)
            request.cachePolicy = .reloadIgnoringLocalCacheData
            webView.load(request)
        } else {
            startServerAndLoad()
        }
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }

        let scheme = (url.scheme ?? "").lowercased()
        if scheme == "about" || scheme == "data" || scheme == "blob" {
            decisionHandler(.allow)
            return
        }

        if let host = url.host?.lowercased(), host == "127.0.0.1" || host == "localhost" {
            decisionHandler(.allow)
            return
        }

        if (scheme == "http" || scheme == "https"), navigationAction.navigationType == .linkActivated {
            UIApplication.shared.open(url, options: [:], completionHandler: nil)
            decisionHandler(.cancel)
            return
        }

        decisionHandler(.allow)
    }

    // MARK: - WKUIDelegate

    /// Returns the topmost view controller safe to present a JavaScript alert on,
    /// or `nil` when presenting would be ignored by UIKit (not in window, active transition,
    /// or a system modal sheet/picker already covering the scene).
    private func topMostPresenter() -> UIViewController? {
        guard view.window != nil else { return nil }
        var current: UIViewController = self
        while let presented = current.presentedViewController {
            if presented.isBeingDismissed {
                return nil
            }
            current = presented
        }
        if current.isBeingPresented || current.isBeingDismissed {
            return nil
        }
        if current is UIAlertController
            || current is UIDocumentPickerViewController
            || current is UIActivityViewController {
            return nil
        }
        return current
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url,
           let scheme = url.scheme?.lowercased(),
           scheme == "http" || scheme == "https" {
            UIApplication.shared.open(url, options: [:], completionHandler: nil)
        }
        return nil
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        var settled = false
        let finishOnce = {
            guard !settled else { return }
            settled = true
            completionHandler()
        }

        guard let presenter = topMostPresenter() else {
            finishOnce()
            return
        }
        let alert = UIAlertController(title: "页间", message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "确定", style: .default) { _ in finishOnce() })
        presenter.present(alert, animated: true)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        var settled = false
        let finishOnce: (Bool) -> Void = { confirmed in
            guard !settled else { return }
            settled = true
            completionHandler(confirmed)
        }

        guard let presenter = topMostPresenter() else {
            finishOnce(false)
            return
        }
        let alert = UIAlertController(title: "页间", message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in finishOnce(false) })
        alert.addAction(UIAlertAction(title: "确定", style: .default) { _ in finishOnce(true) })
        presenter.present(alert, animated: true)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (String?) -> Void
    ) {
        var settled = false
        let finishOnce: (String?) -> Void = { text in
            guard !settled else { return }
            settled = true
            completionHandler(text)
        }

        guard let presenter = topMostPresenter() else {
            finishOnce(nil)
            return
        }
        let alert = UIAlertController(title: "页间", message: prompt, preferredStyle: .alert)
        alert.addTextField { field in
            field.text = defaultText
        }
        alert.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in finishOnce(nil) })
        alert.addAction(UIAlertAction(title: "确定", style: .default) { _ in
            finishOnce(alert.textFields?.first?.text)
        })
        presenter.present(alert, animated: true)
    }
}
