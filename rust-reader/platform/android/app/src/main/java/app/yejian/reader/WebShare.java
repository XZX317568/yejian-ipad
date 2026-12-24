package app.yejian.reader;

import android.content.ClipData;
import android.content.Intent;
import android.net.Uri;
import android.util.Base64;
import android.widget.Toast;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Only already-exported backup names and browser image downloads can be shared. */
final class WebShare {
    private final RustActivity activity;
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private File image;
    private FileOutputStream output;
    private int remaining;

    WebShare(RustActivity activity) { this.activity = activity; }

    void receive(String message) {
        if (message == null || message.length() > 131072 || io.isShutdown()) return;
        io.execute(() -> {
            try {
                if (FileShareProvider.isBackup(message)) {
                    File backup = new File(EmbeddedServer.dataDir(activity), "backups/" + message);
                    if (!backup.isFile() || !backup.equals(backup.getCanonicalFile())) throw new IOException();
                    send(backup);
                } else if (message.matches("image:(jpeg|png|webp|gif)")) {
                    discard();
                    File dir = new File(activity.getCacheDir(), "share");
                    if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException();
                    image = new File(dir, "yejian-" + UUID.randomUUID() + "." + message.substring(6));
                    output = new FileOutputStream(image);
                    remaining = 32 * 1024 * 1024;
                } else if (output != null && message.startsWith("chunk:")) {
                    byte[] chunk = Base64.decode(message.substring(6), Base64.NO_WRAP);
                    remaining -= chunk.length;
                    if (remaining < 0) throw new IOException();
                    output.write(chunk);
                } else if (output != null && message.equals("end")) {
                    output.close();
                    output = null;
                    send(image);
                    image = null;
                } else if (message.equals("error")) {
                    throw new IOException();
                }
            } catch (IOException | IllegalArgumentException error) {
                discard();
                activity.runOnUiThread(this::failed);
            }
        });
    }

    private void send(File file) {
        Uri uri = FileShareProvider.uriFor(file);
        activity.runOnUiThread(() -> {
            if (activity.isDestroyed() || activity.isFinishing()) return;
            try {
                Intent share = new Intent(Intent.ACTION_SEND)
                        .setType(activity.getContentResolver().getType(uri))
                        .putExtra(Intent.EXTRA_STREAM, uri)
                        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                share.setClipData(ClipData.newRawUri(activity.getTitle(), uri));
                activity.startActivity(Intent.createChooser(share, "分享文件"));
            } catch (RuntimeException unavailable) { failed(); }
        });
    }

    private void failed() {
        if (!activity.isDestroyed()) Toast.makeText(activity, "无法分享此文件", Toast.LENGTH_SHORT).show();
    }

    private void discard() {
        if (output != null) try { output.close(); } catch (IOException ignored) { }
        output = null;
        if (image != null) image.delete();
        image = null;
    }

    void close() {
        io.execute(this::discard);
        io.shutdown();
    }

    // Keep the normal browser File API. Observe the existing export result and
    // capture download clicks before WebView drops the temporary blob URL.
    static final String CONNECT = """
            (() => {
              window.addEventListener('message', function connect(e) {
                if (e.data !== 'yejian-share' || !e.ports[0]) return;
                window.removeEventListener('message', connect);
                const post = value => e.ports[0].postMessage(value);
                let busy = false;
                let previousExport;
                document.addEventListener('click', async event => {
                  if (event.target.closest('#backup-export-btn') && event.isTrusted) {
                    const result = document.getElementById('backup-export-result');
                    if (!result) return;
                    const observer = new MutationObserver(() => {
                      const title = result.querySelector('.diag-title')?.textContent || '';
                      const name = title.match(/yejian-backup-[0-9]{8}-[0-9]{6}-[0-9a-f]{4}[.]zip/);
                      if (name) { observer.disconnect(); post(name[0]); }
                    });
                    previousExport?.disconnect();
                    previousExport = observer;
                    observer.observe(result, {childList:true, subtree:true});
                    setTimeout(() => observer.disconnect(), 120000);
                    return;
                  }
                  const link = event.target.closest('a[download]');
                  if (!link || !(link.href.startsWith('blob:' + location.origin + '/') ||
                      link.href.startsWith('data:image/') || link.href.startsWith(location.origin + '/'))) return;
                  event.preventDefault();
                  if (busy) return;
                  busy = true;
                  try {
                    const blob = await (await fetch(link.href)).blob();
                    if (!/^image[/](jpeg|png|webp|gif)$/.test(blob.type) || blob.size > 33554432) throw Error();
                    post('image:' + blob.type.slice(6));
                    for (let pos = 0; pos < blob.size; pos += 49152) {
                      const data = new Uint8Array(await blob.slice(pos, pos+49152).arrayBuffer());
                      post('chunk:' + btoa(String.fromCharCode(...data)));
                    }
                    post('end');
                  } catch { post('error'); } finally { busy = false; }
                }, true);
              });
            })()
            """;
}
