package app.yejian.reader;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.res.AssetManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;

import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Serialize installation and FFI lifetime across Activity recreation and rapid relaunch. */
final class EmbeddedServer {
    private static final ExecutorService IO = Executors.newSingleThreadExecutor();
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static Session running;
    private static int clients;
    private static File installed;

    private static native byte[] start(String data, String ui);
    private static native void stop();

    static File dataDir(Context context) {
        return new File(context.getFilesDir(), "server");
    }

    static final class Session {
        final String origin;
        final String cookie;

        Session(byte[] reply) throws Exception {
            JSONObject json = new JSONObject(new String(reply, StandardCharsets.UTF_8));
            int port = json.getInt("port");
            String token = json.getString("token");
            origin = "http://127.0.0.1:" + port;
            if (!Boolean.TRUE.equals(json.get("ok")) || !json.isNull("error")
                    || port < 1 || port > 65535 || !token.matches("[0-9a-f]{64}")
                    || !origin.equals(json.getString("base_url"))
                    || !(origin + "/?token=" + token).equals(json.getString("url"))) {
                throw new IOException("Invalid server response");
            }
            cookie = "yejian_token=" + token + "; Path=/; HttpOnly; SameSite=Strict";
        }
    }

    interface Callback { void ready(Session session); }

    static void acquire(Context app, Callback callback) {
        IO.execute(() -> {
            clients++;
            if (running == null) {
                boolean loaded = false;
                try {
                    System.loadLibrary("yejian_android");
                    loaded = true;
                    File data = dataDir(app);
                    ensureDirectory(data);
                    if (installed == null) installed = installUi(app);
                    running = new Session(start(data.getAbsolutePath(), installed.getAbsolutePath()));
                } catch (Exception | LinkageError ignored) {
                    // Never forward FFI payloads, paths or exception details to logs or the UI.
                    if (loaded) shutdown();
                }
            }
            Session session = running;
            MAIN.post(() -> callback.ready(session));
        });
    }

    static void release() {
        IO.execute(() -> {
            if (--clients == 0 && running != null) shutdown();
        });
    }

    private static void shutdown() {
        running = null;
        try { stop(); } catch (LinkageError ignored) { }
    }

    private static void ensureDirectory(File dir) throws IOException {
        if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException();
    }

    private static final String UI_STAMP_FILE = ".web-ui-stamp";

    // Only APK assets go in this dedicated directory. Reuse extracted assets across
    // cold launches when the installed APK stamp matches, and refresh cleanly on
    // version upgrades or same-version debug reinstalls.
    private static File installUi(Context app) throws IOException {
        File ui = new File(app.getNoBackupFilesDir(), "web-ui");
        String expectedStamp = buildUiStamp(app);
        if (isUiStampValid(ui, expectedStamp)) {
            return ui;
        }
        if (ui.exists()) removeAssets(ui);
        copyAssets(app.getAssets(), "web-ui", ui, new byte[65536]);
        if (!new File(ui, "index.html").isFile() || !new File(ui, "sources").isDirectory()) {
            throw new IOException();
        }
        if (expectedStamp != null) {
            writeStamp(new File(ui, UI_STAMP_FILE), expectedStamp);
        }
        return ui;
    }

    private static String buildUiStamp(Context app) {
        try {
            PackageManager pm = app.getPackageManager();
            String pkg = app.getPackageName();
            PackageInfo info = Build.VERSION.SDK_INT >= 33
                    ? pm.getPackageInfo(pkg, PackageManager.PackageInfoFlags.of(0))
                    : pm.getPackageInfo(pkg, 0);
            long versionCode = Build.VERSION.SDK_INT >= 28
                    ? info.getLongVersionCode()
                    : info.versionCode;
            long lastUpdate = info.lastUpdateTime;
            long apkModified = 0L;
            long apkLength = 0L;
            String sourceDir = app.getApplicationInfo() != null ? app.getApplicationInfo().sourceDir : null;
            if (sourceDir != null && !sourceDir.isEmpty()) {
                File apk = new File(sourceDir);
                if (apk.isFile()) {
                    apkModified = apk.lastModified();
                    apkLength = apk.length();
                }
            }
            return versionCode + ":" + lastUpdate + ":" + apkModified + ":" + apkLength;
        } catch (Exception ignored) {
            return null;
        }
    }

    private static boolean isUiStampValid(File ui, String expectedStamp) {
        if (expectedStamp == null || !ui.isDirectory()) return false;
        if (!new File(ui, "index.html").isFile() || !new File(ui, "sources").isDirectory()) return false;
        File stampFile = new File(ui, UI_STAMP_FILE);
        if (!stampFile.isFile()) return false;
        long len = stampFile.length();
        if (len <= 0 || len > 512) return false;
        try (FileInputStream in = new FileInputStream(stampFile)) {
            byte[] buf = new byte[(int) len];
            int offset = 0;
            while (offset < buf.length) {
                int n = in.read(buf, offset, buf.length - offset);
                if (n < 0) break;
                offset += n;
            }
            String actual = new String(buf, 0, offset, StandardCharsets.UTF_8).trim();
            return expectedStamp.equals(actual);
        } catch (IOException ignored) {
            return false;
        }
    }

    private static void writeStamp(File stampFile, String stamp) throws IOException {
        try (FileOutputStream out = new FileOutputStream(stampFile)) {
            out.write(stamp.getBytes(StandardCharsets.UTF_8));
        }
    }

    private static void removeAssets(File file) throws IOException {
        File[] children = file.listFiles();
        if (children != null) for (File child : children) removeAssets(child);
        if (!file.delete()) throw new IOException();
    }

    private static void copyAssets(AssetManager assets, String path, File dest, byte[] buffer)
            throws IOException {
        String[] entries = assets.list(path);
        if (entries == null) throw new IOException();
        if (entries.length > 0) {
            ensureDirectory(dest);
            for (String entry : entries) {
                copyAssets(assets, path + "/" + entry, new File(dest, entry), buffer);
            }
        } else {
            try (InputStream in = assets.open(path); FileOutputStream out = new FileOutputStream(dest)) {
                for (int n; (n = in.read(buffer)) != -1;) out.write(buffer, 0, n);
            }
        }
    }
}
