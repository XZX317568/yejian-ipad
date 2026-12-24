package app.yejian.reader;

import android.net.Uri;
import android.webkit.WebMessage;
import android.webkit.WebMessagePort;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.util.HashMap;
import java.util.Map;

/** One document, with access to just this instance of the local API and Web UI. */
final class LocalPage extends WebViewClient {
    private final RustActivity activity;
    private final String origin;
    private final String home;
    private final WebShare share;
    private WebMessagePort port;
    private boolean failed;

    LocalPage(RustActivity activity, String origin) {
        this.activity = activity;
        this.origin = origin;
        home = origin + "/";
        share = new WebShare(activity);
    }

    @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
        return !request.isForMainFrame() || !home.equals(request.getUrl().toString());
    }

    @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
        String url = request.getUrl().toString();
        if (!request.isForMainFrame() && url.startsWith(home)) return null;
        if (home.equals(url) && "GET".equals(request.getMethod())) {
            // Serve the identical bundled HTML at the server origin, adding a policy
            // before scripts run. This also confines WebSockets, frames and redirects.
            Map<String, String> headers = new HashMap<>();
            headers.put("Cache-Control", "no-store");
            headers.put("Referrer-Policy", "no-referrer");
            headers.put("Content-Security-Policy", "default-src 'self'; script-src 'self'; "
                    // Only allow the two existing inline cover-fallback handlers.
                    + "script-src-attr 'unsafe-hashes' 'sha256-ZVN+kZrV+oZEU3NekP6gHdgoA8MHCcb33bsbJOuiE0c=' "
                    + "'sha256-8WXftGVkz4JSG3CHrYnx7breQrOEUVO043VKPw4Q/Jk='; "
                    + "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; "
                    + "connect-src 'self' blob: data:; frame-src 'none'; object-src 'none'; "
                    + "base-uri 'none'; form-action 'none'; worker-src 'none'");
            try {
                return new WebResourceResponse("text/html", "UTF-8", 200, "OK", headers,
                        activity.getAssets().open("web-ui/index.html"));
            } catch (IOException ignored) { }
        }
        return new WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden", null,
                new ByteArrayInputStream(new byte[0]));
    }

    @Override public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError error) {
        if (req.isForMainFrame()) fail();
    }

    @Override public void onReceivedHttpError(WebView view, WebResourceRequest req, WebResourceResponse resp) {
        if (req.isForMainFrame()) fail();
    }

    private void fail() {
        failed = true;
        activity.failed();
    }

    @Override public void onPageFinished(WebView view, String url) {
        if (failed || !home.equals(url) || !home.equals(view.getUrl()) || activity.isDestroyed()) return;
        activity.loaded();
        if (port != null) port.close();
        WebMessagePort[] channel = view.createWebMessageChannel();
        port = channel[0];
        port.setWebMessageCallback(new WebMessagePort.WebMessageCallback() {
            @Override public void onMessage(WebMessagePort from, WebMessage message) {
                // Android may wrap the callback's port in a new Java object.
                if (port == channel[0] && home.equals(view.getUrl())) share.receive(message.getData());
            }
        });
        view.evaluateJavascript(WebShare.CONNECT, ignored -> {
            if (port == channel[0] && home.equals(view.getUrl())) {
                view.postWebMessage(new WebMessage("yejian-share", new WebMessagePort[]{channel[1]}),
                        Uri.parse(origin));
            }
        });
    }

    void close() {
        if (port != null) port.close();
        port = null;
        share.close();
    }

    // The UI is a single-page app. Reuse its existing Escape handlers and tab buttons.
    static final String BACK = """
            (() => {
              const q = s => document.querySelector(s);
              const sendEscape = () => {
                document.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true, cancelable:true}));
                return true;
              };
              const popClose = q('dialog.sumi-pop[open] .sumi-close');
              if (popClose) { popClose.click(); return true; }
              const openPop = q('dialog.sumi-pop[open]');
              if (openPop) { openPop.close?.(); return true; }
              if (q('#modal-root > :not(.is-closing)') || q('.cmd-palette-overlay[role="dialog"]')) {
                return sendEscape();
              }
              const reader = q('#reader-root:not([hidden])');
              if (reader) {
                const errClose = reader.querySelector('#reader-err-close, #reader-empty-close');
                if (errClose) { errClose.click(); return true; }
                return sendEscape();
              }
              const clearSearch = q('#sumi-lookup:not([hidden]) [data-action="clear-search"]');
              if (clearSearch) { clearSearch.click(); return true; }
              const leaveSource = q('[data-action="leave-source"]');
              if (leaveSource) { leaveSource.click(); return true; }
              const viewBack = q('#view-root [data-action="back"]');
              if (viewBack) { viewBack.click(); return true; }
              const navHomeCandidates = [
                q('#bottom-nav [data-nav="home"][aria-selected="false"]'),
                q('#sidebar-links [data-nav="home"][aria-selected="false"]'),
              ].filter(Boolean);
              const navHome = navHomeCandidates.find(el => el.offsetParent !== null) || navHomeCandidates[0];
              if (navHome) { navHome.click(); return true; }
              return false;
            })()
            """;
}
