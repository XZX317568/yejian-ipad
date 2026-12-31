package app.yejian.reader;

import android.content.ClipData;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.view.HapticFeedbackConstants;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.util.List;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Native UI bridge injected as {@code window.sumiNative} on the local WebView origin only.
 * Provides isolated web verification, immersive fullscreen status bars, keep-awake,
 * native haptic feedback, zero-permission gallery image saving, and reader volume-key routing.
 */
final class NativeUiBridge {
    private static final int MAX_IMAGE_BYTES = 32 * 1024 * 1024;
    private static final int MAX_BASE64_CHARS = 46 * 1024 * 1024;
    private static final String GALLERY_RELATIVE_PATH = Environment.DIRECTORY_PICTURES + "/Sumi";
    private static final String GALLERY_DISPLAY_LOCATION = "Pictures/Sumi";

    private final RustActivity activity;
    private final WebView web;
    private final ExecutorService io = Executors.newSingleThreadExecutor();

    NativeUiBridge(RustActivity activity, WebView web) {
        this.activity = activity;
        this.web = web;
    }

    @JavascriptInterface
    public void openWebVerify(String url, String userAgent, String sourceId, String callbackId) {
        String safeUrl = url == null ? "" : url.trim();
        if (!WebVerifyDialog.isAllowedHttpUrl(safeUrl)) {
            JSONObject payload = new JSONObject();
            putQuietly(payload, "cancelled", true);
            putQuietly(payload, "error", "仅支持 http:// 或 https:// 验证链接");
            dispatchCallback(callbackId, true, payload);
            return;
        }
        activity.runOnUiThread(() -> {
            if (activity.isClosedOrDestroyed() || !activity.isOnHomeOrigin()) {
                JSONObject payload = new JSONObject();
                putQuietly(payload, "cancelled", true);
                dispatchCallback(callbackId, true, payload);
                return;
            }
            activity.showWebVerifyDialog(safeUrl, userAgent, sourceId, new WebVerifyDialog.Callback() {
                @Override
                public void onComplete(String finalUrl, List<String> cookies, String actualUserAgent) {
                    JSONObject payload = new JSONObject();
                    JSONArray cookieArray = new JSONArray();
                    if (cookies != null) {
                        for (String item : cookies) {
                            if (item != null && !item.isEmpty()) cookieArray.put(item);
                        }
                    }
                    putQuietly(payload, "url", finalUrl);
                    putQuietly(payload, "cookies", cookieArray);
                    putQuietly(payload, "user_agent", actualUserAgent == null ? "" : actualUserAgent);
                    putQuietly(payload, "cancelled", false);
                    dispatchCallback(callbackId, true, payload);
                }

                @Override
                public void onCancel() {
                    JSONObject payload = new JSONObject();
                    putQuietly(payload, "cancelled", true);
                    dispatchCallback(callbackId, true, payload);
                }
            });
        });
    }

    // Origin ports change between launches. Keep this single UI choice in
    // private app preferences, not the library or a general-purpose KV bridge.
    @JavascriptInterface
    public String getUiSystem() {
        return activity.getPreferences(android.content.Context.MODE_PRIVATE)
                .getString("reader.uiSystem", "");
    }

    @JavascriptInterface
    public void setUiSystem(String value) {
        if (!"apple".equals(value) && !"google".equals(value)) return;
        activity.runOnUiThread(() -> {
            if (activity.isClosedOrDestroyed() || !activity.isOnHomeOrigin()) return;
            activity.getPreferences(android.content.Context.MODE_PRIVATE).edit()
                    .putString("reader.uiSystem", value).apply();
        });
    }

    private static final String SHELF_HABIT_KEY = "reader.shelfHabit";

    private static JSONObject shelfHabitValue(String raw) throws JSONException {
        if (raw == null || raw.isEmpty()) return null;
        if (raw.length() > 100) throw new JSONException("无效常用筛选");
        JSONObject value = new JSONObject(raw);
        Object filter = value.get("filter"), offline = value.get("offline");
        if (value.length() != 2 || !(filter instanceof String) || !(offline instanceof Boolean)
                || !("all".equals(filter) || "reading".equals(filter)
                || "unread".equals(filter) || "done".equals(filter))) {
            throw new JSONException("无效常用筛选");
        }
        return new JSONObject().put("filter", filter).put("offline", offline);
    }

    @JavascriptInterface
    public void getShelfHabit(String callbackId) {
        shelfHabitCall(null, false, callbackId);
    }

    @JavascriptInterface
    public void setShelfHabit(String raw, String callbackId) {
        shelfHabitCall(raw, true, callbackId);
    }

    private void shelfHabitCall(String raw, boolean write, String callbackId) {
        activity.runOnUiThread(() -> {
            if (activity.isClosedOrDestroyed() || !activity.isOnHomeOrigin() || io.isShutdown()) {
                dispatchCallback(callbackId, false, new JSONObject());
                return;
            }
            io.execute(() -> {
                try {
                    android.content.SharedPreferences prefs = activity.getPreferences(android.content.Context.MODE_PRIVATE);
                    if (write) {
                        JSONObject value = shelfHabitValue(raw);
                        android.content.SharedPreferences.Editor editor = prefs.edit();
                        if (value == null) editor.remove(SHELF_HABIT_KEY);
                        else editor.putString(SHELF_HABIT_KEY, value.toString());
                        if (!editor.commit()) throw new IOException("常用筛选未落盘");
                    }
                    JSONObject actual = shelfHabitValue(prefs.getString(SHELF_HABIT_KEY, ""));
                    JSONObject payload = new JSONObject().put("value", actual == null ? JSONObject.NULL : actual);
                    if (write) payload.put("saved", true);
                    dispatchCallback(callbackId, true, payload);
                } catch (JSONException | IOException | RuntimeException error) {
                    JSONObject payload = new JSONObject();
                    putQuietly(payload, "error", "常用筛选存储失败，请重试");
                    dispatchCallback(callbackId, false, payload);
                }
            });
        });
    }

    @JavascriptInterface
    public void setStatusBarHidden(boolean hidden) {
        activity.runOnUiThread(() -> {
            if (activity.isClosedOrDestroyed() || !activity.isOnHomeOrigin()) return;
            activity.setStatusBarHidden(hidden);
        });
    }

    @JavascriptInterface
    public void setKeepAwake(boolean awake) {
        activity.runOnUiThread(() -> {
            if (activity.isClosedOrDestroyed() || !activity.isOnHomeOrigin()) return;
            activity.setKeepAwake(awake);
        });
    }

    @JavascriptInterface
    public void haptic(String style) {
        final int constant = resolveHapticConstant(style);
        activity.runOnUiThread(() -> {
            if (activity.isClosedOrDestroyed() || !activity.isOnHomeOrigin()) return;
            activity.performHaptic(constant);
        });
    }

    @JavascriptInterface
    public void setReaderActive(boolean active) {
        activity.runOnUiThread(() -> {
            if (activity.isClosedOrDestroyed() || !activity.isOnHomeOrigin()) return;
            activity.setReaderActive(active);
        });
    }

    @JavascriptInterface
    public void saveImageToGallery(String base64Data, String mimeType, String filename, String callbackId) {
        if (io.isShutdown() || activity.isClosedOrDestroyed()) {
            dispatchSaveError(callbackId, "原生存储服务不可用");
            return;
        }
        if (base64Data == null || base64Data.isEmpty()) {
            dispatchSaveError(callbackId, "图片数据为空");
            return;
        }
        if (base64Data.length() > MAX_BASE64_CHARS) {
            dispatchSaveError(callbackId, "图片体积超过 32 MiB 限制");
            return;
        }

        activity.runOnUiThread(() -> {
            if (activity.isClosedOrDestroyed() || !activity.isOnHomeOrigin() || io.isShutdown()) {
                dispatchSaveError(callbackId, "原生存储服务不可用");
                return;
            }
            io.execute(() -> processSaveImageToGallery(base64Data, mimeType, filename, callbackId));
        });
    }

    private void processSaveImageToGallery(String base64Data, String mimeType, String filename, String callbackId) {
            try {
                String rawPayload = base64Data.trim();
                String detectedMime = mimeType;
                if (rawPayload.startsWith("data:")) {
                    int comma = rawPayload.indexOf(',');
                    if (comma <= 5) {
                        dispatchSaveError(callbackId, "无效的图片 Data URL");
                        return;
                    }
                    String meta = rawPayload.substring(5, comma);
                    int semi = meta.indexOf(';');
                    if (semi > 0) {
                        detectedMime = meta.substring(0, semi);
                    }
                    rawPayload = rawPayload.substring(comma + 1);
                }

                byte[] bytes = Base64.decode(rawPayload, Base64.DEFAULT);
                if (bytes.length == 0 || bytes.length > MAX_IMAGE_BYTES) {
                    dispatchSaveError(callbackId, "图片体积超出 32 MiB 限制");
                    return;
                }

                String normalizedMime = normalizeImageMime(detectedMime, bytes);
                if (normalizedMime == null) {
                    dispatchSaveError(callbackId, "不支持的图片格式");
                    return;
                }

                String safeName = sanitizeFilename(filename, extensionForMime(normalizedMime));

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    saveViaMediaStore(bytes, normalizedMime, safeName, callbackId);
                } else {
                    shareFallbackLegacy(bytes, normalizedMime, safeName, callbackId);
                }
            } catch (IllegalArgumentException badBase64) {
                dispatchSaveError(callbackId, "图片编码解析失败");
            } catch (IOException | RuntimeException err) {
                dispatchSaveError(callbackId, "保存图片失败");
            }
    }

    private void saveViaMediaStore(byte[] bytes, String mimeType, String filename, String callbackId)
            throws IOException {
        ContentResolver resolver = activity.getContentResolver();
        ContentValues values = new ContentValues();
        values.put(MediaStore.MediaColumns.DISPLAY_NAME, filename);
        values.put(MediaStore.MediaColumns.MIME_TYPE, mimeType);
        values.put(MediaStore.MediaColumns.RELATIVE_PATH, GALLERY_RELATIVE_PATH);
        values.put(MediaStore.MediaColumns.IS_PENDING, 1);

        Uri uri = resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values);
        if (uri == null) {
            throw new IOException("MediaStore insert returned null");
        }
        try {
            try (OutputStream out = resolver.openOutputStream(uri)) {
                if (out == null) throw new IOException("MediaStore output stream unavailable");
                out.write(bytes);
                out.flush();
            }
            ContentValues done = new ContentValues();
            done.put(MediaStore.MediaColumns.IS_PENDING, 0);
            resolver.update(uri, done, null, null);
        } catch (IOException | RuntimeException writeErr) {
            try {
                resolver.delete(uri, null, null);
            } catch (RuntimeException ignored) { }
            throw writeErr;
        }

        JSONObject payload = new JSONObject();
        putQuietly(payload, "ok", true);
        putQuietly(payload, "saved", true);
        putQuietly(payload, "location", GALLERY_DISPLAY_LOCATION);
        putQuietly(payload, "filename", filename);
        dispatchCallback(callbackId, true, payload);
    }

    private void shareFallbackLegacy(byte[] bytes, String mimeType, String filename, String callbackId)
            throws IOException {
        File dir = new File(activity.getCacheDir(), "share");
        if (!dir.isDirectory() && !dir.mkdirs()) {
            throw new IOException("Unable to create cache share directory");
        }
        // Match FileShareProvider's strict allowlist: yejian-<uuid>.(jpeg|png|webp|gif)
        String providerExt = shareExtForMime(mimeType);
        File file = new File(dir, "yejian-" + UUID.randomUUID() + "." + providerExt);
        try (FileOutputStream out = new FileOutputStream(file)) {
            out.write(bytes);
            out.flush();
        }
        Uri uri = FileShareProvider.uriFor(file);
        activity.runOnUiThread(() -> {
            if (activity.isClosedOrDestroyed()) {
                file.delete();
                return;
            }
            try {
                Intent share = new Intent(Intent.ACTION_SEND)
                        .setType(mimeType)
                        .putExtra(Intent.EXTRA_STREAM, uri)
                        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                share.setClipData(ClipData.newRawUri(filename, uri));
                activity.startActivity(Intent.createChooser(share, "保存或分享图片"));
                JSONObject payload = new JSONObject();
                putQuietly(payload, "ok", true);
                putQuietly(payload, "saved", false);
                putQuietly(payload, "shared", true);
                putQuietly(payload, "location", "share");
                putQuietly(payload, "filename", filename);
                dispatchCallback(callbackId, true, payload);
            } catch (RuntimeException unavailable) {
                file.delete();
                dispatchSaveError(callbackId, "系统无法打开图片分享面板");
            }
        });
    }

    private void dispatchSaveError(String callbackId, String message) {
        JSONObject payload = new JSONObject();
        putQuietly(payload, "ok", false);
        putQuietly(payload, "saved", false);
        putQuietly(payload, "error", message);
        dispatchCallback(callbackId, true, payload);
    }

    private void dispatchCallback(String callbackId, boolean ok, JSONObject payload) {
        if (callbackId == null || !callbackId.matches("[A-Za-z0-9_.:-]{1,128}")) return;
        String jsonPayload = payload == null ? "null" : payload.toString()
                .replace("\u2028", "\\u2028")
                .replace("\u2029", "\\u2029");
        String script = "(function(){if(typeof window.__yejianNativeCallback==='function'){"
                + "window.__yejianNativeCallback("
                + JSONObject.quote(callbackId) + ","
                + (ok ? "true" : "false") + ","
                + jsonPayload
                + ");}})();";
        activity.runOnUiThread(() -> {
            if (activity.isClosedOrDestroyed() || !activity.isOnHomeOrigin()) return;
            try {
                web.evaluateJavascript(script, null);
            } catch (RuntimeException ignored) { }
        });
    }

    static int resolveHapticConstant(String style) {
        String key = style == null ? "light" : style.trim().toLowerCase(Locale.ROOT);
        switch (key) {
            case "selection":
            case "soft":
                return HapticFeedbackConstants.CLOCK_TICK;
            case "medium":
            case "rigid":
                return HapticFeedbackConstants.VIRTUAL_KEY;
            case "heavy":
                return HapticFeedbackConstants.LONG_PRESS;
            case "success":
                return Build.VERSION.SDK_INT >= 30
                        ? HapticFeedbackConstants.CONFIRM
                        : HapticFeedbackConstants.VIRTUAL_KEY;
            case "error":
            case "warning":
                return Build.VERSION.SDK_INT >= 30
                        ? HapticFeedbackConstants.REJECT
                        : HapticFeedbackConstants.LONG_PRESS;
            case "light":
            default:
                return HapticFeedbackConstants.KEYBOARD_TAP;
        }
    }

    private static String normalizeImageMime(String rawMime, byte[] bytes) {
        if (bytes == null || bytes.length == 0) return null;
        // Magic-byte sniffing takes precedence so spoofed MIME cannot write non-image files.
        String sniffed = null;
        if (bytes.length >= 3
                && (bytes[0] & 0xFF) == 0xFF
                && (bytes[1] & 0xFF) == 0xD8
                && (bytes[2] & 0xFF) == 0xFF) {
            sniffed = "image/jpeg";
        } else if (bytes.length >= 8
                && (bytes[0] & 0xFF) == 0x89
                && bytes[1] == 'P' && bytes[2] == 'N' && bytes[3] == 'G'
                && (bytes[4] & 0xFF) == 0x0D && (bytes[5] & 0xFF) == 0x0A
                && (bytes[6] & 0xFF) == 0x1A && (bytes[7] & 0xFF) == 0x0A) {
            sniffed = "image/png";
        } else if (bytes.length >= 12
                && bytes[0] == 'R' && bytes[1] == 'I' && bytes[2] == 'F' && bytes[3] == 'F'
                && bytes[8] == 'W' && bytes[9] == 'E' && bytes[10] == 'B' && bytes[11] == 'P') {
            sniffed = "image/webp";
        } else if (bytes.length >= 6
                && bytes[0] == 'G' && bytes[1] == 'I' && bytes[2] == 'F' && bytes[3] == '8'
                && (bytes[4] == '7' || bytes[4] == '9') && bytes[5] == 'a') {
            sniffed = "image/gif";
        }
        return sniffed;
    }

    private static String extensionForMime(String mimeType) {
        if ("image/png".equals(mimeType)) return "png";
        if ("image/webp".equals(mimeType)) return "webp";
        if ("image/gif".equals(mimeType)) return "gif";
        return "jpg";
    }

    private static String shareExtForMime(String mimeType) {
        if ("image/png".equals(mimeType)) return "png";
        if ("image/webp".equals(mimeType)) return "webp";
        if ("image/gif".equals(mimeType)) return "gif";
        return "jpeg";
    }

    private static String sanitizeFilename(String rawName, String ext) {
        String name = rawName == null ? "" : rawName.trim();
        int slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
        if (slash >= 0) name = name.substring(slash + 1);
        // Strip traversal sequences and disallowed path/control characters
        name = name.replace("..", "")
                .replaceAll("[<>:\"/\\\\|?*\\x00-\\x1F]", "_")
                .replaceAll("\\s+", " ")
                .trim();
        while (name.startsWith(".")) {
            name = name.substring(1).trim();
        }
        // Strip existing image extension so final extension matches MIME
        name = name.replaceFirst("(?i)\\.(jpe?g|png|webp|gif)$", "").trim();
        if (name.length() > 72) {
            name = name.substring(0, 72).trim();
        }
        if (name.isEmpty()) {
            name = "Sumi-" + System.currentTimeMillis();
        }
        return name + "." + ext;
    }

    private static void putQuietly(JSONObject obj, String key, Object value) {
        try {
            obj.put(key, value);
        } catch (JSONException ignored) { }
    }

    void close() {
        io.shutdownNow();
    }
}
