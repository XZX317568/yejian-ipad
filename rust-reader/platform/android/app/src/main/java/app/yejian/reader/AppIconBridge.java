package app.yejian.reader;

import android.content.ComponentName;
import android.content.Context;
import android.content.pm.PackageManager;
import android.webkit.JavascriptInterface;

/**
 * Exposes native Android launcher icon switching across the 12 Milk Frog covers
 * using manifest activity-alias components. Only bound to the local WebView origin.
 */
final class AppIconBridge {
    private static final String[] COVERS = {
        "Cosmos", "Bunny", "Whale", "Daisy",
        "Moon", "Cat", "Berry", "Peak",
        "Pudding", "Ghost", "Egg", "Letter"
    };

    private final Context appContext;

    AppIconBridge(Context context) {
        this.appContext = context.getApplicationContext();
    }

    private static boolean isAllowed(String id) {
        if (id == null) return false;
        for (String cover : COVERS) {
            if (cover.equals(id)) return true;
        }
        return false;
    }

    private ComponentName aliasFor(String id) {
        return new ComponentName(appContext.getPackageName(), "app.yejian.reader.Icon" + id);
    }

    private String currentId() {
        PackageManager pm = appContext.getPackageManager();
        for (String cover : COVERS) {
            int state = pm.getComponentEnabledSetting(aliasFor(cover));
            if (state == PackageManager.COMPONENT_ENABLED_STATE_ENABLED) {
                return cover;
            }
        }
        return COVERS[0];
    }

    int activeLauncherResId() {
        String id = currentId();
        String name = "Cosmos".equals(id) ? "ic_launcher" : ("ic_launcher_" + id.toLowerCase(java.util.Locale.ROOT));
        int res = appContext.getResources().getIdentifier(name, "mipmap", appContext.getPackageName());
        return res != 0 ? res : appContext.getResources().getIdentifier("ic_launcher", "mipmap", appContext.getPackageName());
    }

    @JavascriptInterface
    public synchronized String getAppIcon() {
        String id = currentId();
        return "{\"id\":\"" + id + "\",\"supported\":true,\"platform\":\"android\"}";
    }

    @JavascriptInterface
    public synchronized String setAppIcon(String id) {
        if (!isAllowed(id)) {
            return "{\"ok\":false,\"error\":\"不支持的图标封面\"}";
        }
        try {
            PackageManager pm = appContext.getPackageManager();
            // Enable the target alias first so the launcher always retains a valid entry.
            ComponentName target = aliasFor(id);
            if (pm.getComponentEnabledSetting(target) != PackageManager.COMPONENT_ENABLED_STATE_ENABLED) {
                pm.setComponentEnabledSetting(
                        target,
                        PackageManager.COMPONENT_ENABLED_STATE_ENABLED,
                        PackageManager.DONT_KILL_APP);
            }
            for (String cover : COVERS) {
                if (cover.equals(id)) continue;
                ComponentName other = aliasFor(cover);
                int state = pm.getComponentEnabledSetting(other);
                if (state != PackageManager.COMPONENT_ENABLED_STATE_DISABLED) {
                    pm.setComponentEnabledSetting(
                            other,
                            PackageManager.COMPONENT_ENABLED_STATE_DISABLED,
                            PackageManager.DONT_KILL_APP);
                }
            }
            return "{\"ok\":true,\"id\":\"" + id + "\",\"supported\":true,\"platform\":\"android\"}";
        } catch (RuntimeException err) {
            return "{\"ok\":false,\"error\":\"系统拒绝更换桌面图标\"}";
        }
    }
}
