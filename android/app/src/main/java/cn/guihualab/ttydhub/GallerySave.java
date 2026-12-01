package cn.guihualab.ttydhub;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.Looper;
import android.provider.MediaStore;
import android.util.Base64;
import android.webkit.WebMessage;
import android.webkit.WebMessagePort;
import android.webkit.WebView;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.util.function.Consumer;
import java.util.regex.Pattern;

final class GallerySave {
    static final String SCHEME = "ttydhub-gallery://save/";
    static final Pattern ACTION = Pattern.compile(SCHEME + "[a-f0-9]{64}\\.(png|jpeg|gif|webp)/[a-f0-9]{32}");
    private static final int CHUNK = 48 * 1024, LIMIT = 20 * 1024 * 1024;
    private final HandlerThread thread = new HandlerThread("gallery-save");
    private final Handler worker;
    private final WebMessagePort port;
    private final Context context;
    private final String id;
    private final Consumer<Boolean> result;
    private final Runnable timeout = () -> finish(false);
    private File temporary;
    private FileOutputStream stream;
    private MessageDigest digest;
    private int size;
    private boolean finished;

    GallerySave(Context context, WebView view, Uri origin, String action, Consumer<Boolean> result) {
        this.context = context.getApplicationContext();
        this.result = result;
        id = action.substring(SCHEME.length(), action.lastIndexOf('/'));
        WebMessagePort[] ports = view.createWebMessageChannel();
        port = ports[0];
        thread.start();
        worker = new Handler(thread.getLooper());
        port.setWebMessageCallback(new WebMessagePort.WebMessageCallback() {
            @Override public void onMessage(WebMessagePort ignored, WebMessage message) { receive(message.getData()); }
        }, worker);
        worker.postDelayed(timeout, 60000);
        try {
            view.postWebMessage(new WebMessage(action, new WebMessagePort[]{ports[1]}), origin);
            next();
        } catch (RuntimeException e) { cancel(); }
    }
    private void next() { port.postMessage(new WebMessage("next")); }
    void cancel() { worker.post(timeout); }

    private void receive(String data) {
        if (finished) return;
        try {
            worker.removeCallbacks(timeout);
            if ("end".equals(data)) {
                if (stream == null || !MessageDigest.isEqual(digest.digest(), expectedHash()))
                    throw new IOException("Incomplete image");
                stream.close();
                publish(context.getContentResolver(), temporary, id);
                finish(true);
                return;
            }
            if (data == null || data.isEmpty() || data.length() > CHUNK * 4 / 3 || "error".equals(data))
                throw new IOException("Invalid chunk");
            byte[] bytes = Base64.decode(data, Base64.NO_WRAP);
            if (bytes.length == 0 || bytes.length > CHUNK || size + bytes.length > LIMIT)
                throw new IOException("Invalid image size");
            if (stream == null) {
                temporary = File.createTempFile("hub-photo-", ".tmp", context.getCacheDir());
                stream = new FileOutputStream(temporary);
                digest = MessageDigest.getInstance("SHA-256");
            }
            stream.write(bytes);
            digest.update(bytes);
            size += bytes.length;
            worker.postDelayed(timeout, 60000);
            next();
        } catch (Exception e) { finish(false); }
    }
    private byte[] expectedHash() {
        byte[] hash = new byte[32];
        for (int i = 0; i < hash.length; i++)
            hash[i] = (byte) Integer.parseInt(id.substring(2 * i, 2 * i + 2), 16);
        return hash;
    }
    static void publish(ContentResolver resolver, File source, String id) throws IOException {
        ContentValues values = new ContentValues();
        String extension = id.substring(id.lastIndexOf('.') + 1);
        values.put(MediaStore.Images.Media.DISPLAY_NAME, "TTYd-" + id.substring(0, 12) + "." + extension);
        values.put(MediaStore.Images.Media.MIME_TYPE, "image/" + extension);
        if (Build.VERSION.SDK_INT >= 29) {
            values.put(MediaStore.Images.Media.RELATIVE_PATH, Environment.DIRECTORY_PICTURES + "/TTYd Hub");
            values.put(MediaStore.Images.Media.IS_PENDING, 1);
        }
        Uri item = resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values);
        if (item == null) throw new IOException("Album unavailable");
        boolean complete = false;
        try {
            try (OutputStream out = resolver.openOutputStream(item)) {
                if (out == null) throw new IOException("Album unavailable");
                Files.copy(source.toPath(), out);
            }
            if (Build.VERSION.SDK_INT >= 29) {
                values.clear();
                values.put(MediaStore.Images.Media.IS_PENDING, 0);
                if (resolver.update(item, values, null, null) != 1) throw new IOException("Album publish failed");
            }
            complete = true;
        } finally {
            if (!complete) resolver.delete(item, null, null);
        }
    }
    private void finish(boolean success) {
        if (finished) return;
        finished = true;
        worker.removeCallbacks(timeout);
        if (stream != null) try { stream.close(); } catch (IOException ignored) {}
        if (temporary != null) temporary.delete();
        port.close();
        thread.quitSafely();
        new Handler(Looper.getMainLooper()).post(() -> result.accept(success));
    }
}
