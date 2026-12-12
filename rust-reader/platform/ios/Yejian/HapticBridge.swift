import Foundation
#if canImport(UIKit) && !os(macOS)
import UIKit
#endif
import WebKit

/// Lightweight JS -> Swift haptic bridge registered as
/// `window.webkit.messageHandlers.yejianHaptic`.
///
/// JS contract (fire-and-forget, no callback):
/// ```js
/// window.webkit?.messageHandlers?.yejianHaptic?.postMessage({ style: 'light' })
/// ```
/// Also tolerates a plain-string body `"light"` for maximum compatibility.
///
/// Supported styles:
/// - impact:   `light` / `medium` / `heavy` / `soft` / `rigid`  -> UIImpactFeedbackGenerator
/// - `selection`                                                 -> UISelectionFeedbackGenerator
/// - notify:   `success` / `warning` / `error`                   -> UINotificationFeedbackGenerator
///
/// Everything runs on the main thread, generators are reused (Apple recommends
/// preparing ahead of time rather than constructing per-impact), and a tiny
/// throttle collapses pathological bursts. Unknown styles degrade to `light`.
/// The class always compiles (even for a macOS target) — without UIKit the
/// implementation degrades to a pure no-op instead of breaking the build.
final class HapticBridge: NSObject, WKScriptMessageHandler {
    /// Minimum interval between two distinct haptic firings. JS already
    /// debounces ~40ms; this is only a defensive backstop for bursts of
    /// *different* styles arriving in the same frame.
    private static let minInterval: TimeInterval = 0.024

    #if canImport(UIKit) && !os(macOS)
    private var impactGenerators: [UIImpactFeedbackGenerator.FeedbackStyle: UIImpactFeedbackGenerator] = [:]
    private var selectionGenerator: UISelectionFeedbackGenerator?
    private var notificationGenerator: UINotificationFeedbackGenerator?
    #endif

    private var lastFireAt: TimeInterval = 0

    // MARK: - WKScriptMessageHandler

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        var style = "light"
        if let body = message.body as? [String: Any],
           let raw = body["style"] as? String,
           !raw.isEmpty {
            style = raw
        } else if let raw = message.body as? String, !raw.isEmpty {
            style = raw
        }

        let now = Date.timeIntervalSinceReferenceDate
        if now - lastFireAt < Self.minInterval { return }
        lastFireAt = now

        #if canImport(UIKit) && !os(macOS)
        if Thread.isMainThread {
            fire(style: style)
        } else {
            DispatchQueue.main.async { [weak self] in self?.fire(style: style) }
        }
        #else
        _ = style // no UIKit haptics on this platform — silent no-op
        #endif
    }

    // MARK: - Haptic dispatch

    #if canImport(UIKit) && !os(macOS)
    private func impactGenerator(for style: UIImpactFeedbackGenerator.FeedbackStyle) -> UIImpactFeedbackGenerator {
        if let existing = impactGenerators[style] { return existing }
        let generator = UIImpactFeedbackGenerator(style: style)
        impactGenerators[style] = generator
        return generator
    }

    private func fire(style rawStyle: String) {
        switch rawStyle.lowercased() {
        case "light":
            fireImpact(.light)
        case "medium":
            fireImpact(.medium)
        case "heavy":
            fireImpact(.heavy)
        case "soft":
            fireImpact(.soft)
        case "rigid":
            fireImpact(.rigid)
        case "selection":
            let generator: UISelectionFeedbackGenerator
            if let existing = selectionGenerator {
                generator = existing
            } else {
                let fresh = UISelectionFeedbackGenerator()
                selectionGenerator = fresh
                generator = fresh
            }
            generator.prepare()
            generator.selectionChanged()
        case "success", "warning", "error":
            let generator: UINotificationFeedbackGenerator
            if let existing = notificationGenerator {
                generator = existing
            } else {
                let fresh = UINotificationFeedbackGenerator()
                notificationGenerator = fresh
                generator = fresh
            }
            generator.prepare()
            switch rawStyle.lowercased() {
            case "success":
                generator.notificationOccurred(.success)
            case "warning":
                generator.notificationOccurred(.warning)
            default:
                generator.notificationOccurred(.error)
            }
        default:
            // Unknown style: degrade to a gentle impact instead of silence.
            fireImpact(.light)
        }
    }

    private func fireImpact(_ feedbackStyle: UIImpactFeedbackGenerator.FeedbackStyle) {
        let generator = impactGenerator(for: feedbackStyle)
        generator.prepare()
        generator.impactOccurred()
    }
    #endif
}
