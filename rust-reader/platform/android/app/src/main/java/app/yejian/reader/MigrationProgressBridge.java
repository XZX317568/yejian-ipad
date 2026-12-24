package app.yejian.reader;

import android.content.Context;
import android.content.SharedPreferences;
import android.webkit.JavascriptInterface;

import org.json.JSONObject;

/** Only the bundled WebView uses this journal; its loopback port changes on restart. */
final class MigrationProgressBridge {
    private final SharedPreferences pending;

    MigrationProgressBridge(Context context) {
        pending = context.getSharedPreferences("migration_progress", Context.MODE_PRIVATE);
    }

    private static boolean isEntry(String key) {
        return key != null && key.startsWith("sumi.migration-progress.v1:") && key.length() <= 96;
    }

    @JavascriptInterface public String read() {
        return new JSONObject(pending.getAll()).toString();
    }

    @JavascriptInterface public boolean write(String key, String value) {
        return isEntry(key) && value != null && value.length() <= 128 * 1024
                && pending.edit().putString(key, value).commit();
    }

    @JavascriptInterface public boolean remove(String key) {
        return isEntry(key) && pending.edit().remove(key).commit();
    }
}
