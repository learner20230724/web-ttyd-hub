package cn.guihualab.ttydhub;

import static org.junit.Assert.*;
import android.content.ContentProvider;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.database.Cursor;
import android.content.pm.ProviderInfo;
import android.webkit.WebMessage;
import android.webkit.WebView;
import android.os.Looper;
import org.robolectric.Shadows;
import org.robolectric.fakes.RoboWebMessagePort;
import java.util.concurrent.atomic.AtomicReference;
import android.net.Uri;
import android.os.Build;
import android.os.ParcelFileDescriptor;
import android.provider.MediaStore;
import java.io.*;
import java.nio.file.Files;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;
import org.robolectric.shadows.ShadowContentResolver;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = {28, 35}, manifest = Config.NONE)
public class GallerySaveTest {
    private static final String ID = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef.gif";
    private static final byte[] BYTES = java.util.Base64.getDecoder().decode("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==");
    private final Album provider = new Album();
    private ContentResolver resolver;
    private File source;
    public static class Album extends ContentProvider {
        ContentValues values;
        File file;
        boolean visible, deleted, failWrite, failPublish;
        @Override public boolean onCreate() { return true; }
        @Override public Uri insert(Uri uri, ContentValues data) {
            assertEquals(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, uri);
            values = new ContentValues(data);
            return Uri.withAppendedPath(uri, "35");
        }
        @Override public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
            if (failWrite) throw new FileNotFoundException();
            return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_WRITE_ONLY | ParcelFileDescriptor.MODE_TRUNCATE);
        }
        @Override public int update(Uri uri, ContentValues values, String selection, String[] args) {
            if (failPublish) return 0;
            visible = values.getAsInteger(MediaStore.Images.Media.IS_PENDING) == 0;
            return 1;
        }
        @Override public int delete(Uri uri, String selection, String[] args) { deleted = true; return 1; }
        @Override public String getType(Uri uri) { return "image/gif"; }
        @Override public Cursor query(Uri u, String[] p, String s, String[] a, String sort) { return null; }
    }
    @Before public void setup() throws IOException {
        resolver = RuntimeEnvironment.getApplication().getContentResolver();
        source = File.createTempFile("gallery-source", ".gif");
        Files.write(source.toPath(), BYTES);
        provider.file = File.createTempFile("gallery-saved", ".gif");
        ProviderInfo info = new ProviderInfo();
        info.authority = "media";
        provider.attachInfo(RuntimeEnvironment.getApplication(), info);
        ShadowContentResolver.registerProviderInternal("media", provider);
    }
    @Test @Config(sdk = 35) public void transfersSelectedOriginalAndRejectsMismatchedImage() throws Exception {
        Uri origin = Uri.parse("https://example.test");
        WebView page = new WebView(RuntimeEnvironment.getApplication()) {
            @Override public void postWebMessage(WebMessage message, Uri target) {
                assertEquals(origin, target);
                assertTrue(GallerySave.ACTION.matcher(message.getData()).matches());
            }
        };
        StringBuilder hash = new StringBuilder();
        for (byte b : java.security.MessageDigest.getInstance("SHA-256").digest(BYTES))
            hash.append(String.format("%02x", b));
        for (boolean matches : new boolean[]{false, true}) {
            AtomicReference<Boolean> saved = new AtomicReference<>();
            String action = GallerySave.SCHEME + (matches ? hash + ".gif" : ID) + "/0123456789abcdef0123456789abcdef";
            new GallerySave(RuntimeEnvironment.getApplication(), page, origin, action, saved::set);
            java.util.List<RoboWebMessagePort[]> channels = Shadows.shadowOf(page).getCreatedPorts();
            RoboWebMessagePort sender = channels.get(channels.size() - 1)[1];
            assertEquals("next", sender.getReceivedMessages().get(0));
            sender.postMessage(new WebMessage(java.util.Base64.getEncoder().encodeToString(BYTES)));
            sender.postMessage(new WebMessage("end"));
            Shadows.shadowOf(Looper.getMainLooper()).idle();
            assertEquals(matches, saved.get());
            assertEquals(matches, provider.values != null);
        }
        assertArrayEquals(BYTES, Files.readAllBytes(provider.file.toPath()));
        page.destroy();
    }
    @Test public void publishesOriginalAndFinishesRow() throws IOException {
        GallerySave.publish(resolver, source, ID);
        assertArrayEquals(BYTES, Files.readAllBytes(provider.file.toPath()));
        assertEquals("image/gif", provider.values.getAsString(MediaStore.Images.Media.MIME_TYPE));
        assertEquals("TTYd-0123456789ab.gif", provider.values.getAsString(MediaStore.Images.Media.DISPLAY_NAME));
        assertFalse(provider.deleted);
        if (Build.VERSION.SDK_INT >= 29) {
            assertEquals("Pictures/TTYd Hub", provider.values.getAsString(MediaStore.Images.Media.RELATIVE_PATH));
            assertEquals(Integer.valueOf(1), provider.values.getAsInteger(MediaStore.Images.Media.IS_PENDING));
            assertTrue(provider.visible);
        } else assertFalse(provider.values.containsKey(MediaStore.Images.Media.RELATIVE_PATH));
    }
    @Test public void removesRowWhenOutputCannotBeOpened() {
        provider.failWrite = true;
        assertThrows(IOException.class, () -> GallerySave.publish(resolver, source, ID));
        assertTrue(provider.deleted);
        assertFalse(provider.visible);
    }
    @Test @Config(sdk = 35) public void removesRowWhenPublishFails() {
        provider.failPublish = true;
        assertThrows(IOException.class, () -> GallerySave.publish(resolver, source, ID));
        assertTrue(provider.deleted);
    }
}
