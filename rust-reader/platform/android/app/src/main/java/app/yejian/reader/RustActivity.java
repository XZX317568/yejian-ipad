package app.yejian.reader;

import android.app.Activity;
import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.Insets;
import android.os.Build;
import android.os.Bundle;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.HapticFeedbackConstants;
import android.view.KeyEvent;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.window.OnBackInvokedDispatcher;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.TextView;

public final class RustActivity extends Activity {
    private static final int PAPER_LIGHT = Color.rgb(255, 252, 245);
    private static final int PAPER_NIGHT = Color.rgb(32, 34, 44);
    private int surfaceColor = PAPER_LIGHT;
    private FrameLayout root;
    private FrameLayout splashLayer;
    private TextView status;
    private WebView web;
    private WebFilePicker picker;
    private LocalPage page;
    private NativeUiBridge nativeBridge;
    private WebVerifyDialog activeVerifyDialog;
    private String homeUrl;
    private boolean statusBarHidden;
    private boolean readerActive;
    private boolean closed;
    private boolean backPending;
    private boolean pageLoaded;
    private int safeTopDp;
    private int safeBottomDp;
    private int safeLeftDp;
    private int safeRightDp;

    private boolean isSystemNight() {
        int mode = getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK;
        return mode == Configuration.UI_MODE_NIGHT_YES;
    }

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        surfaceColor = isSystemNight() ? PAPER_NIGHT : PAPER_LIGHT;
        root = new FrameLayout(this);
        root.setBackgroundColor(surfaceColor);
        root.setHapticFeedbackEnabled(true);

        splashLayer = new FrameLayout(this);
        splashLayer.setBackgroundColor(surfaceColor);
        ImageView iconView = new ImageView(this);
        int iconRes = new AppIconBridge(getApplicationContext()).activeLauncherResId();
        if (iconRes != 0) iconView.setImageResource(iconRes);
        int iconPx = Math.round(TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP, 104, getResources().getDisplayMetrics()));
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(iconPx, iconPx, Gravity.CENTER);
        splashLayer.addView(iconView, lp);
        root.addView(splashLayer);

        status = new TextView(this);
        status.setGravity(Gravity.CENTER);
        status.setTextColor(isSystemNight() ? Color.LTGRAY : Color.DKGRAY);
        status.setVisibility(View.GONE);
        root.addView(status);

        setContentView(root);
        configureWindow();
        if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::back);
        }
        EmbeddedServer.acquire(getApplicationContext(), this::open);
    }

    private void configureWindow() {
        boolean night = isSystemNight();
        if (Build.VERSION.SDK_INT >= 28 && Build.VERSION.SDK_INT < 35) {
            WindowManager.LayoutParams lp = getWindow().getAttributes();
            lp.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            getWindow().setAttributes(lp);
        }
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            getWindow().setStatusBarColor(Color.TRANSPARENT);
            getWindow().setNavigationBarColor(Color.TRANSPARENT);
            WindowInsetsController controller = getWindow().getInsetsController();
            if (controller != null) {
                int light = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                        | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                controller.setSystemBarsAppearance(night ? 0 : light, light);
            }
            root.setOnApplyWindowInsetsListener((view, insets) -> {
                applyRootInsets(view, insets);
                return WindowInsets.CONSUMED;
            });
            root.requestApplyInsets();
        } else {
            // API 24–29 uses decor fitting + adjustResize, including cutouts.
            applyLegacySystemUi(false);
        }
    }

    private void applyRootInsets(View view, WindowInsets insets) {
        if (Build.VERSION.SDK_INT < 30 || view == null || insets == null) return;
        // Keep WebView full-bleed with zero top/bottom system-bar padding toggles so
        // entering/exiting immersive reader mode never causes a layout jump.
        // Only apply IME padding while the soft keyboard is visible.
        Insets ime = insets.getInsets(WindowInsets.Type.ime());
        if (view.getPaddingLeft() != ime.left || view.getPaddingTop() != 0
                || view.getPaddingRight() != ime.right || view.getPaddingBottom() != ime.bottom) {
            view.setPadding(ime.left, 0, ime.right, ime.bottom);
        }

        // Compute stable safe-area insets (ignoring transient status/nav bar hiding)
        // and mirror them to CSS --safe-* variables so headers/HUDs never jump.
        Insets bars = insets.getInsetsIgnoringVisibility(WindowInsets.Type.systemBars());
        Insets cutout = insets.getInsets(WindowInsets.Type.displayCutout());
        float density = Math.max(1f, getResources().getDisplayMetrics().density);
        int topDp = Math.round(Math.max(bars.top, cutout.top) / density);
        int bottomDp = Math.round(Math.max(bars.bottom, cutout.bottom) / density);
        int leftDp = Math.round(Math.max(bars.left, cutout.left) / density);
        int rightDp = Math.round(Math.max(bars.right, cutout.right) / density);
        if (topDp != safeTopDp || bottomDp != safeBottomDp
                || leftDp != safeLeftDp || rightDp != safeRightDp) {
            safeTopDp = topDp;
            safeBottomDp = bottomDp;
            safeLeftDp = leftDp;
            safeRightDp = rightDp;
            syncCssSafeArea();
        }
    }

    private void syncCssSafeArea() {
        if (Build.VERSION.SDK_INT < 30 || !pageLoaded || web == null || isClosedOrDestroyed()) return;
        String script = "(function(){var s=document.documentElement&&document.documentElement.style;"
                + "if(!s)return;"
                + "s.setProperty('--safe-top','" + safeTopDp + "px');"
                + "s.setProperty('--safe-bottom','" + safeBottomDp + "px');"
                + "s.setProperty('--safe-left','" + safeLeftDp + "px');"
                + "s.setProperty('--safe-right','" + safeRightDp + "px');"
                + "})();";
        try {
            web.evaluateJavascript(script, null);
        } catch (RuntimeException ignored) { }
    }

    @SuppressWarnings("deprecation")
    private void applyLegacySystemUi(boolean hidden) {
        if (hidden) {
            int flags = View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                    | View.SYSTEM_UI_FLAG_FULLSCREEN
                    | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                    | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                    | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                    | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION;
            getWindow().getDecorView().setSystemUiVisibility(flags);
        } else {
            boolean night = isSystemNight();
            getWindow().setStatusBarColor(surfaceColor);
            int flags = night ? 0 : View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
            if (Build.VERSION.SDK_INT >= 26) {
                getWindow().setNavigationBarColor(surfaceColor);
                if (!night) flags |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
            }
            getWindow().getDecorView().setSystemUiVisibility(flags);
        }
    }

    boolean isClosedOrDestroyed() {
        return closed || isFinishing() || isDestroyed();
    }

    boolean isOnHomeOrigin() {
        return web != null && homeUrl != null && homeUrl.equals(web.getUrl());
    }

    void setStatusBarHidden(boolean hidden) {
        if (isClosedOrDestroyed()) return;
        statusBarHidden = hidden;
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController controller = getWindow().getInsetsController();
            if (controller != null) {
                if (hidden) {
                    controller.setSystemBarsBehavior(
                            WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
                    controller.hide(WindowInsets.Type.systemBars());
                } else {
                    controller.show(WindowInsets.Type.systemBars());
                    int light = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                            | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                    controller.setSystemBarsAppearance(isSystemNight() ? 0 : light, light);
                }
            }
        } else {
            applyLegacySystemUi(hidden);
        }
    }

    void setKeepAwake(boolean awake) {
        if (isClosedOrDestroyed()) return;
        if (awake) {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        } else {
            getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        }
    }

    void performHaptic(int feedbackConstant) {
        if (isClosedOrDestroyed() || root == null) return;
        root.performHapticFeedback(feedbackConstant, HapticFeedbackConstants.FLAG_IGNORE_VIEW_SETTING);
    }

    void setReaderActive(boolean active) {
        readerActive = active;
    }

    void showWebVerifyDialog(String url, String userAgent, String sourceId, WebVerifyDialog.Callback callback) {
        if (isClosedOrDestroyed()) {
            if (callback != null) callback.onCancel();
            return;
        }
        if (activeVerifyDialog != null) {
            WebVerifyDialog previous = activeVerifyDialog;
            activeVerifyDialog = null;
            previous.cancelAndDismiss();
        }
        final WebVerifyDialog[] holder = new WebVerifyDialog[1];
        holder[0] = WebVerifyDialog.show(this, url, userAgent, sourceId, callback, () -> {
            if (activeVerifyDialog == holder[0]) {
                activeVerifyDialog = null;
            }
        });
        activeVerifyDialog = holder[0];
    }

    private void open(EmbeddedServer.Session session) {
        if (closed || isFinishing()) return;
        if (session == null) {
            failed();
            return;
        }
        try {
            web = new WebView(this);
            WebView.setWebContentsDebuggingEnabled(false);
            web.setSaveEnabled(false);
            web.setBackgroundColor(surfaceColor);
            WebSettings settings = web.getSettings();
            settings.setJavaScriptEnabled(true);
            settings.setDomStorageEnabled(true);
            settings.setAllowFileAccess(false);
            settings.setAllowContentAccess(false);
            settings.setAllowFileAccessFromFileURLs(false);
            settings.setAllowUniversalAccessFromFileURLs(false);
            settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
            settings.setJavaScriptCanOpenWindowsAutomatically(false);
            // No onCreateWindow implementation: reject target=_blank, including user gestures.
            settings.setSupportMultipleWindows(true);
            settings.setUseWideViewPort(true);
            settings.setLoadWithOverviewMode(false);
            settings.setTextZoom(100);
            homeUrl = session.origin + "/";
            page = new LocalPage(this, session.origin);
            picker = new WebFilePicker(this, homeUrl);
            nativeBridge = new NativeUiBridge(this, web);
            web.addJavascriptInterface(new AppIconBridge(getApplicationContext()), "sumiAndroid");
            web.addJavascriptInterface(new MigrationProgressBridge(getApplicationContext()), "sumiMigrationProgress");
            web.addJavascriptInterface(nativeBridge, "sumiNative");
            web.setWebViewClient(page);
            web.setWebChromeClient(picker);
            root.addView(web, 0);
            CookieManager cookies = CookieManager.getInstance();
            cookies.setAcceptCookie(true);
            cookies.setAcceptThirdPartyCookies(web, false);
            cookies.setCookie(session.origin + "/", session.cookie, ok -> {
                if (closed || isFinishing()) return;
                if (Boolean.TRUE.equals(ok)) web.loadUrl(session.origin + "/");
                else failed();
            });
        } catch (RuntimeException unavailable) {
            failed();
        }
    }

    void loaded() {
        pageLoaded = true;
        syncCssSafeArea();
        status.setVisibility(View.GONE);
        if (splashLayer != null && splashLayer.getVisibility() == View.VISIBLE) {
            splashLayer.animate().alpha(0f).setDuration(100L).withEndAction(() -> {
                if (splashLayer != null) splashLayer.setVisibility(View.GONE);
            }).start();
        }
    }

    void failed() {
        if (splashLayer != null) splashLayer.setVisibility(View.GONE);
        status.setText("无法打开 " + getTitle() + "，请重新启动应用\n并检查系统 WebView 是否可用");
        status.setVisibility(View.VISIBLE);
    }

    @Override protected void onActivityResult(int request, int code, Intent data) {
        super.onActivityResult(request, code, data);
        if (picker != null) picker.result(request, code, data);
    }

    @Override public void onBackPressed() { back(); }

    private void back() {
        if (web == null || status.getVisibility() == View.VISIBLE) {
            finish();
            return;
        }
        if (backPending) return;
        backPending = true;
        web.evaluateJavascript(LocalPage.BACK, handled -> {
            backPending = false;
            if (closed || "true".equals(handled)) return;
            if (web.canGoBack()) web.goBack();
            else finish();
        });
    }

    @Override public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus && statusBarHidden && !isClosedOrDestroyed()) {
            setStatusBarHidden(true);
        }
    }

    @Override public boolean dispatchKeyEvent(KeyEvent event) {
        if (event != null && readerActive && activeVerifyDialog == null
                && web != null && status != null && status.getVisibility() != View.VISIBLE) {
            int keyCode = event.getKeyCode();
            if (keyCode == KeyEvent.KEYCODE_VOLUME_DOWN || keyCode == KeyEvent.KEYCODE_VOLUME_UP) {
                int action = event.getAction();
                if (action == KeyEvent.ACTION_DOWN) {
                    int delta = (keyCode == KeyEvent.KEYCODE_VOLUME_DOWN) ? 1 : -1;
                    web.evaluateJavascript(
                            "window.dispatchEvent(new CustomEvent('sumi-volume-page',{detail:{delta:" + delta + "}}));",
                            null);
                }
                if (action == KeyEvent.ACTION_DOWN || action == KeyEvent.ACTION_UP) {
                    return true;
                }
            }
        }
        return super.dispatchKeyEvent(event);
    }

    @Override protected void onPause() {
        if (web != null) web.onPause();
        super.onPause();
    }

    @Override protected void onResume() {
        super.onResume();
        if (web != null) web.onResume();
    }

    @Override protected void onDestroy() {
        closed = true;
        readerActive = false;
        if (activeVerifyDialog != null) {
            activeVerifyDialog.cancelAndDismiss();
            activeVerifyDialog = null;
        }
        if (nativeBridge != null) {
            nativeBridge.close();
            nativeBridge = null;
        }
        if (picker != null) picker.cancel();
        if (page != null) page.close();
        if (web != null) {
            root.removeView(web);
            web.stopLoading();
            web.destroy();
            web = null;
        }
        EmbeddedServer.release();
        super.onDestroy();
    }
}
