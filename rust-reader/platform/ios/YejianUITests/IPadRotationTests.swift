import XCTest

/// Real iPad simulator smoke & rotation tests for Yejian v6 (`WKWebView` + embedded `yejian-server`).
///
/// Verifies:
/// 1. Native `WKWebView` mounts cleanly, the embedded Rust HTTP/SSE server starts, and the
///    local `web-ui` renders real navigation elements without error overlays.
/// 2. Rotating the simulated iPad between portrait and landscape (and back) preserves the
///    live `WKWebView` session with zero crashes.
final class IPadRotationTests: XCTestCase {
    private let bundleIdentifier = "app.yejian.reader.rust"

    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    func test01LaunchAndWebViewReady() throws {
        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication(bundleIdentifier: bundleIdentifier)
        app.launch()
        defer {
            app.terminate()
            XCUIDevice.shared.orientation = .portrait
        }

        let webView = try waitForV6WebViewReady(app)
        let window = app.windows.firstMatch
        XCTAssertGreaterThan(
            window.frame.height,
            window.frame.width,
            "Expected portrait window dimensions, got \(window.frame)"
        )
        XCTAssertFalse(webView.frame.isEmpty, "WKWebView frame should be non-empty")

        let portraitShot = XCUIScreen.main.screenshot()
        attachScreenshot(portraitShot, name: "v6-portrait")
        try saveRunnerArtifact(portraitShot.pngRepresentation, filename: "v6-portrait.png")
    }

    func test02PortraitToLandscapeRotationAndBack() throws {
        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication(bundleIdentifier: bundleIdentifier)
        app.launch()
        defer {
            app.terminate()
            XCUIDevice.shared.orientation = .portrait
        }

        let webView = try waitForV6WebViewReady(app)
        let window = app.windows.firstMatch

        let portraitReady = XCTNSPredicateExpectation(
            predicate: NSPredicate { _, _ in window.frame.height > window.frame.width },
            object: window
        )
        XCTAssertEqual(
            XCTWaiter.wait(for: [portraitReady], timeout: 20),
            .completed,
            "Window did not settle in portrait orientation: \(window.frame)"
        )
        let portraitFrame = window.frame
        let portraitShot = XCUIScreen.main.screenshot()
        attachScreenshot(portraitShot, name: "v6-portrait")
        try saveRunnerArtifact(portraitShot.pngRepresentation, filename: "v6-portrait.png")

        // Rotate to landscape and verify live WKWebView remains healthy.
        XCUIDevice.shared.orientation = .landscapeRight
        let landscapeReady = XCTNSPredicateExpectation(
            predicate: NSPredicate { _, _ in window.frame.width > window.frame.height },
            object: window
        )
        XCTAssertEqual(
            XCTWaiter.wait(for: [landscapeReady], timeout: 30),
            .completed,
            "Window did not rotate to landscape: \(window.frame)"
        )
        XCTAssertEqual(app.state, .runningForeground, "App crashed or backgrounded after landscape rotation")
        XCTAssertTrue(webView.exists && !webView.frame.isEmpty, "WKWebView missing after landscape rotation")
        XCTAssertFalse(
            app.buttons["yejian.retry.button"].exists,
            "Error retry button should not appear after landscape rotation"
        )
        let landscapeFrame = window.frame
        let landscapeShot = XCUIScreen.main.screenshot()
        attachScreenshot(landscapeShot, name: "v6-landscape")
        try saveRunnerArtifact(landscapeShot.pngRepresentation, filename: "v6-landscape.png")

        // Rotate back to portrait to confirm round-trip stability.
        XCUIDevice.shared.orientation = .portrait
        let backToPortrait = XCTNSPredicateExpectation(
            predicate: NSPredicate { _, _ in window.frame.height > window.frame.width },
            object: window
        )
        XCTAssertEqual(
            XCTWaiter.wait(for: [backToPortrait], timeout: 30),
            .completed,
            "Window did not rotate back to portrait: \(window.frame)"
        )
        XCTAssertEqual(app.state, .runningForeground, "App crashed after returning to portrait")
        XCTAssertTrue(webView.exists && !webView.frame.isEmpty, "WKWebView missing after returning to portrait")

        let report: [String: Any] = [
            "arch": "v6-wkwebview",
            "webview_ready": true,
            "rotation_passed": true,
            "portrait_width": Double(portraitFrame.width),
            "portrait_height": Double(portraitFrame.height),
            "landscape_width": Double(landscapeFrame.width),
            "landscape_height": Double(landscapeFrame.height),
        ]
        let reportData = try JSONSerialization.data(
            withJSONObject: report,
            options: [.prettyPrinted, .sortedKeys]
        )
        try saveRunnerArtifact(reportData, filename: "v6-smoke.json")
    }

    // MARK: - Helpers

    private func waitForV6WebViewReady(
        _ app: XCUIApplication,
        file: StaticString = #filePath,
        line: UInt = #line
    ) throws -> XCUIElement {
        XCTAssertTrue(
            app.wait(for: .runningForeground, timeout: 30),
            "Yejian failed to reach foreground",
            file: file,
            line: line
        )
        XCTAssertTrue(
            app.windows.firstMatch.waitForExistence(timeout: 30),
            "Main window did not appear",
            file: file,
            line: line
        )

        let identifiedWebView = app.webViews["yejian.webview"].firstMatch
        let webView = identifiedWebView.waitForExistence(timeout: 20)
            ? identifiedWebView
            : app.webViews.firstMatch
        guard webView.waitForExistence(timeout: 20) else {
            failWithContext(app, "WKWebView did not mount within timeout", file: file, line: line)
            return webView
        }

        let overlay = app.otherElements["yejian.loading.overlay"].firstMatch
        if overlay.exists {
            let cleared = overlay.waitForNonExistence(timeout: 60)
            if !cleared {
                failWithContext(
                    app,
                    "Startup overlay did not clear (local yejian-server or web-ui may have failed)",
                    file: file,
                    line: line
                )
            }
        }

        let retryButton = app.buttons["yejian.retry.button"].firstMatch
        if retryButton.exists {
            failWithContext(
                app,
                "Startup fallback error overlay is visible (retry button shown)",
                file: file,
                line: line
            )
        }

        // Verify the bundled v6 web-ui actually rendered real navigation UI inside WKWebView.
        let navPredicate = NSPredicate(
            format: "label CONTAINS %@ OR label CONTAINS %@ OR label CONTAINS %@",
            "书库", "探索", "设置"
        )
        let renderedNav = app.descendants(matching: .any).matching(navPredicate).firstMatch
        if !renderedNav.waitForExistence(timeout: 30) {
            failWithContext(
                app,
                "Bundled v6 web-ui navigation elements did not render inside WKWebView",
                file: file,
                line: line
            )
        }

        return webView
    }

    private func attachScreenshot(_ screenshot: XCUIScreenshot, name: String) {
        let attachment = XCTAttachment(screenshot: screenshot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    private func saveRunnerArtifact(_ data: Data, filename: String) throws {
        let documents = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        try data.write(to: documents.appendingPathComponent(filename), options: .atomic)
    }

    private func failWithContext(
        _ app: XCUIApplication,
        _ message: String,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        let hierarchy = XCTAttachment(string: app.debugDescription)
        hierarchy.name = "app-debugDescription"
        hierarchy.lifetime = .keepAlways
        add(hierarchy)

        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = "failure-context"
        shot.lifetime = .keepAlways
        add(shot)

        XCTFail(message, file: file, line: line)
    }
}
