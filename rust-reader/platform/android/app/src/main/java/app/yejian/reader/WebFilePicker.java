package app.yejian.reader;

import android.app.Activity;
import android.content.ClipData;
import android.content.Intent;
import android.net.Uri;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebView;

import java.util.LinkedHashSet;

/** Keep WebView in browser mode so input.files and multipart uploads work unchanged. */
final class WebFilePicker extends WebChromeClient {
    private static final int PICK = 501;
    private final Activity activity;
    private final String home;
    private ValueCallback<Uri[]> pending;
    private boolean multiple;

    WebFilePicker(Activity activity, String home) {
        this.activity = activity;
        this.home = home;
    }

    @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                               FileChooserParams params) {
        int mode = params.getMode();
        if (pending != null || !home.equals(view.getUrl())
                || (mode != FileChooserParams.MODE_OPEN && mode != FileChooserParams.MODE_OPEN_MULTIPLE)) {
            callback.onReceiveValue(null);
            return true;
        }
        pending = callback;
        multiple = mode == FileChooserParams.MODE_OPEN_MULTIPLE;
        // Backup extensions often have no MIME registration. Do not filter on accept or filename.
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                .setType("*/*").putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        try {
            activity.startActivityForResult(intent, PICK);
        } catch (RuntimeException unavailable) {
            cancel();
        }
        return true;
    }

    void result(int requestCode, int resultCode, Intent result) {
        if (requestCode != PICK || pending == null) return;
        LinkedHashSet<Uri> files = new LinkedHashSet<>();
        if (resultCode == Activity.RESULT_OK && result != null) {
            ClipData clip = result.getClipData();
            if (clip != null) {
                for (int i = 0; i < clip.getItemCount(); ++i) add(files, clip.getItemAt(i).getUri());
            }
            add(files, result.getData());
        }
        finish(files.isEmpty() ? null : files.toArray(new Uri[0]));
    }

    private void add(LinkedHashSet<Uri> files, Uri uri) {
        if (uri != null && "content".equals(uri.getScheme()) && uri.getAuthority() != null
                && !FileShareProvider.AUTHORITY.equals(uri.getAuthority())
                && (multiple || files.isEmpty())) files.add(uri);
    }

    void cancel() { finish(null); }

    private void finish(Uri[] files) {
        ValueCallback<Uri[]> callback = pending;
        pending = null;
        if (callback != null) callback.onReceiveValue(files);
    }
}
