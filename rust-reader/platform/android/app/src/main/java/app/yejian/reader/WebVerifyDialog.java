package app.yejian.reader;

import android.app.Dialog;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.Insets;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Isolated full-screen native WebView dialog for Cloudflare / site login verification.
 * Exposes zero JavaScript interfaces and allows third-party cookies only for this
 * temporary verification WebView instance.
 */
final class WebVerifyDialog {
    interface Callback {
        void onComplete(String finalUrl, List<String> cookies, String userAgent);
        void onCancel();
    }

    private final RustActivity activity;
    private final String initialUrl;
    private final Callback callback;
    private final Runnable onClosed;
    private Dialog dialog;
    private WebView verifyWeb;
    private TextView hostLabel;
    private ProgressBar progressBar;
    private boolean settled;

    private WebVerifyDialog(RustActivity activity, String initialUrl, Callback callback, Runnable onClosed) {
        this.activity = activity;
        this.initialUrl = initialUrl;
        this.callback = callback;
        this.onClosed = onClosed;
    }

    static boolean isAllowedHttpUrl(String raw) {
        if (raw == null) return false;
        String trimmed = raw.trim();
        if (trimmed.isEmpty() || trimmed.length() > 4096) return false;
        Uri uri = Uri.parse(trimmed);
        String scheme = uri.getScheme();
        String host = uri.getHost();
        if (scheme == null || host == null) return false;
        boolean httpScheme = "http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme);
        return httpScheme && !host.trim().isEmpty();
    }

    static WebVerifyDialog show(
            RustActivity activity,
            String url,
            String userAgent,
            String sourceId,
            Callback callback,
            Runnable onClosed) {
        String safeUrl = url == null ? "" : url.trim();
        if (!isAllowedHttpUrl(safeUrl) || activity.isClosedOrDestroyed()) {
            if (callback != null) callback.onCancel();
            if (onClosed != null) onClosed.run();
            return null;
        }
        WebVerifyDialog instance = new WebVerifyDialog(activity, safeUrl, callback, onClosed);
        instance.open(userAgent);
        return instance;
    }

    private boolean isNight() {
        int mode = activity.getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK;
        return mode == Configuration.UI_MODE_NIGHT_YES;
    }

    private int dp(int value) {
        return Math.round(TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP, value, activity.getResources().getDisplayMetrics()));
    }

    private void open(String requestedUserAgent) {
        boolean night = isNight();
        int themeRes = night
                ? android.R.style.Theme_Material_NoActionBar
                : android.R.style.Theme_Material_Light_NoActionBar;
        int surfaceBg = night ? Color.rgb(28, 30, 38) : Color.rgb(255, 252, 245);
        int headerBg = night ? Color.rgb(36, 39, 49) : Color.rgb(248, 244, 234);
        int dividerColor = night ? Color.argb(48, 255, 255, 255) : Color.argb(28, 0, 0, 0);
        int textPrimary = night ? Color.rgb(242, 242, 247) : Color.rgb(28, 28, 30);
        int textSecondary = night ? Color.rgb(174, 174, 184) : Color.rgb(92, 92, 102);
        int accentBg = night ? Color.rgb(90, 148, 245) : Color.rgb(32, 98, 224);

        dialog = new Dialog(activity, themeRes);
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE);
        dialog.setCancelable(true);
        dialog.setCanceledOnTouchOutside(false);

        LinearLayout container = new LinearLayout(activity);
        container.setOrientation(LinearLayout.VERTICAL);
        container.setBackgroundColor(surfaceBg);

        // Top header bar (row 1: Cancel | Host | Reload, row 2: Complete & Sync button)
        LinearLayout header = new LinearLayout(activity);
        header.setOrientation(LinearLayout.VERTICAL);
        header.setBackgroundColor(headerBg);

        LinearLayout topRow = new LinearLayout(activity);
        topRow.setOrientation(LinearLayout.HORIZONTAL);
        topRow.setGravity(Gravity.CENTER_VERTICAL);
        topRow.setPadding(dp(8), dp(6), dp(8), dp(4));

        Button cancelBtn = createTextButton("取消", textSecondary);
        cancelBtn.setOnClickListener(v -> cancelAndDismiss());

        hostLabel = new TextView(activity);
        hostLabel.setText(extractHost(initialUrl));
        hostLabel.setTextColor(textPrimary);
        hostLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f);
        hostLabel.setTypeface(Typeface.DEFAULT_BOLD);
        hostLabel.setSingleLine(true);
        hostLabel.setEllipsize(TextUtils.TruncateAt.END);
        hostLabel.setGravity(Gravity.CENTER);
        hostLabel.setPadding(dp(8), 0, dp(8), 0);

        Button reloadBtn = createTextButton("刷新", accentBg);
        reloadBtn.setOnClickListener(v -> {
            if (verifyWeb != null) verifyWeb.reload();
        });

        topRow.addView(cancelBtn, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, dp(44)));
        LinearLayout.LayoutParams hostParams = new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        topRow.addView(hostLabel, hostParams);
        topRow.addView(reloadBtn, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, dp(44)));
        header.addView(topRow, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        LinearLayout actionRow = new LinearLayout(activity);
        actionRow.setOrientation(LinearLayout.HORIZONTAL);
        actionRow.setGravity(Gravity.CENTER);
        actionRow.setPadding(dp(12), dp(2), dp(12), dp(10));

        Button syncBtn = new Button(activity, null, 0);
        syncBtn.setText("完成验证并同步 Cookie");
        syncBtn.setAllCaps(false);
        syncBtn.setTextColor(Color.WHITE);
        syncBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
        syncBtn.setTypeface(Typeface.DEFAULT_BOLD);
        syncBtn.setGravity(Gravity.CENTER);
        syncBtn.setMinimumHeight(dp(44));
        syncBtn.setPadding(dp(16), dp(8), dp(16), dp(8));
        GradientDrawable syncBg = new GradientDrawable();
        syncBg.setColor(accentBg);
        syncBg.setCornerRadius(dp(12));
        syncBtn.setBackground(syncBg);
        syncBtn.setOnClickListener(v -> completeAndDismiss());
        actionRow.addView(syncBtn, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(44)));
        header.addView(actionRow, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        progressBar = new ProgressBar(activity, null, android.R.attr.progressBarStyleHorizontal);
        progressBar.setMax(100);
        progressBar.setProgress(0);
        progressBar.setVisibility(View.INVISIBLE);
        header.addView(progressBar, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(2)));

        View divider = new View(activity);
        divider.setBackgroundColor(dividerColor);
        header.addView(divider, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, Math.max(1, dp(1))));

        container.addView(header, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        try {
            verifyWeb = new WebView(activity);
        } catch (RuntimeException unavailable) {
            cancelAndDismiss();
            return;
        }
        verifyWeb.setBackgroundColor(surfaceBg);
        configureVerifyWebView(verifyWeb, requestedUserAgent);
        container.addView(verifyWeb, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        dialog.setContentView(container);
        dialog.setOnCancelListener(d -> notifyCancelOnce());
        dialog.setOnDismissListener(d -> {
            notifyCancelOnce();
            cleanupWebView();
            if (onClosed != null) onClosed.run();
        });

        Window window = dialog.getWindow();
        if (window != null) {
            configureDialogWindow(window, container, night, headerBg, surfaceBg);
        }

        dialog.show();

        if (window != null && Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController controller = window.getInsetsController();
            if (controller != null) {
                int light = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                        | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                controller.setSystemBarsAppearance(night ? 0 : light, light);
            }
            container.requestApplyInsets();
        }

        verifyWeb.loadUrl(initialUrl);
    }

    private Button createTextButton(String label, int textColor) {
        Button button = new Button(activity, null, 0);
        button.setText(label);
        button.setAllCaps(false);
        button.setTextColor(textColor);
        button.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
        button.setBackgroundColor(Color.TRANSPARENT);
        button.setMinimumWidth(dp(56));
        button.setMinimumHeight(dp(44));
        button.setPadding(dp(12), dp(8), dp(12), dp(8));
        button.setGravity(Gravity.CENTER);
        return button;
    }

    @SuppressWarnings("deprecation")
    private void configureDialogWindow(
            Window window, LinearLayout container, boolean night, int headerBg, int surfaceBg) {
        window.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
        window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        if (Build.VERSION.SDK_INT >= 30) {
            window.setDecorFitsSystemWindows(false);
            window.setStatusBarColor(Color.TRANSPARENT);
            window.setNavigationBarColor(Color.TRANSPARENT);
            container.setOnApplyWindowInsetsListener((view, insets) -> {
                Insets safe = insets.getInsets(WindowInsets.Type.systemBars()
                        | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                view.setPadding(safe.left, safe.top, safe.right, safe.bottom);
                return WindowInsets.CONSUMED;
            });
        } else {
            window.setStatusBarColor(headerBg);
            int flags = night ? 0 : View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
            if (Build.VERSION.SDK_INT >= 26) {
                window.setNavigationBarColor(surfaceBg);
                if (!night) flags |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
            }
            window.getDecorView().setSystemUiVisibility(flags);
        }
    }

    @SuppressWarnings("deprecation")
    private void configureVerifyWebView(WebView web, String requestedUserAgent) {
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setAllowFileAccessFromFileURLs(false);
        settings.setAllowUniversalAccessFromFileURLs(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(true);
        settings.setSupportZoom(true);
        settings.setBuiltInZoomControls(true);
        settings.setDisplayZoomControls(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setSupportMultipleWindows(false);

        if (requestedUserAgent != null) {
            String cleanUa = requestedUserAgent.trim();
            if (!cleanUa.isEmpty() && cleanUa.indexOf('\r') < 0 && cleanUa.indexOf('\n') < 0) {
                settings.setUserAgentString(cleanUa);
            }
        }

        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);
        // Allow third-party cookies strictly on this verification WebView (Cloudflare Turnstile).
        cookies.setAcceptThirdPartyCookies(web, true);

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri target = request == null ? null : request.getUrl();
                return target == null || !isAllowedHttpUrl(target.toString());
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                if (hostLabel != null && isAllowedHttpUrl(url)) {
                    hostLabel.setText(extractHost(url));
                }
                if (progressBar != null) {
                    progressBar.setVisibility(View.INVISIBLE);
                }
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int newProgress) {
                if (progressBar == null) return;
                if (newProgress >= 100) {
                    progressBar.setProgress(100);
                    progressBar.setVisibility(View.INVISIBLE);
                } else {
                    progressBar.setVisibility(View.VISIBLE);
                    progressBar.setProgress(Math.max(5, newProgress));
                }
            }
        });
    }

    private void completeAndDismiss() {
        if (settled) return;
        settled = true;

        String currentUrl = verifyWeb != null ? verifyWeb.getUrl() : null;
        String finalUrl = isAllowedHttpUrl(currentUrl) ? currentUrl.trim() : initialUrl;
        String actualUa = verifyWeb != null ? verifyWeb.getSettings().getUserAgentString() : "";

        CookieManager cm = CookieManager.getInstance();
        cm.flush();

        // Merge cookies from initial URL and final URL so final URL's latest values win.
        LinkedHashMap<String, String> merged = new LinkedHashMap<>();
        collectCookies(cm.getCookie(initialUrl), merged);
        if (!finalUrl.equals(initialUrl)) {
            collectCookies(cm.getCookie(finalUrl), merged);
        }

        List<String> cookieList = new ArrayList<>(merged.size());
        for (Map.Entry<String, String> entry : merged.entrySet()) {
            cookieList.add(entry.getKey() + "=" + entry.getValue());
        }

        dismissSilently();
        if (callback != null) {
            callback.onComplete(finalUrl, cookieList, actualUa == null ? "" : actualUa);
        }
    }

    private static void collectCookies(String rawHeader, Map<String, String> out) {
        if (rawHeader == null || rawHeader.trim().isEmpty()) return;
        String[] parts = rawHeader.split(";");
        for (String part : parts) {
            int eq = part.indexOf('=');
            if (eq <= 0) continue;
            String name = part.substring(0, eq).trim();
            String value = part.substring(eq + 1).trim();
            if (!name.isEmpty()) {
                out.put(name, value);
            }
        }
    }

    private static String extractHost(String url) {
        Uri uri = Uri.parse(url);
        String host = uri.getHost();
        return (host == null || host.isEmpty()) ? url : host;
    }

    void cancelAndDismiss() {
        notifyCancelOnce();
        dismissSilently();
    }

    private void notifyCancelOnce() {
        if (settled) return;
        settled = true;
        if (callback != null) callback.onCancel();
    }

    private void dismissSilently() {
        Dialog d = dialog;
        dialog = null;
        if (d != null && d.isShowing()) {
            try {
                d.dismiss();
            } catch (RuntimeException ignored) { }
        } else {
            cleanupWebView();
        }
    }

    private void cleanupWebView() {
        WebView w = verifyWeb;
        verifyWeb = null;
        if (w != null) {
            try {
                ViewGroup parent = (ViewGroup) w.getParent();
                if (parent != null) parent.removeView(w);
            } catch (RuntimeException ignored) { }
            try {
                w.stopLoading();
                w.loadUrl("about:blank");
                w.destroy();
            } catch (RuntimeException ignored) { }
        }
    }
}
