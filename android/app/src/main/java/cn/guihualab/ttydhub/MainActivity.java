package cn.guihualab.ttydhub;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.Insets;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;
import android.text.InputType;
import android.view.View;
import android.view.WindowInsets;
import android.view.inputmethod.InputMethodManager;
import android.webkit.CookieManager;
import android.webkit.HttpAuthHandler;
import android.webkit.SslErrorHandler;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.ValueCallback;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import java.util.LinkedHashSet;
import java.util.Set;

public class MainActivity extends Activity {
    private LinearLayout root;
    private WebView web;
    private WebView browserLink;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final Runnable closeBrowserLink = this::destroyBrowserLink;
    private TextView status;
    private ProgressBar progress;
    private SharedPreferences preferences;
    private String server = "";
    private AlertDialog loginDialog;
    private boolean pageFailed;
    private boolean activityVisible;
    private static final int GALLERY_PERMISSION = 30;
    private GallerySave gallerySave;
    private String pendingGallery;
    private int pickerRequest = 42;
    private int interruptedPicker = -1;
    private ValueCallback<Uri[]> fileCallback;
    private LoginVault loginVault;
    private SavedServers savedServers;
    private HttpAuthSession httpAuth;

    @Override public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        if (savedInstanceState != null) {
            interruptedPicker = savedInstanceState.getInt("pendingImagePicker", -1);
            if (interruptedPicker >= 0) pickerRequest = interruptedPicker;
        }
        loginVault = new LoginVault(this);
        httpAuth = new HttpAuthSession(loginVault, this::promptLogin);
        preferences = getSharedPreferences("connection", MODE_PRIVATE);
        server = preferences.getString("server", "");
        savedServers = new SavedServers(preferences.getString("servers", null), server);
        saveServerList();
        if (server.isEmpty()) showConnection(); else openServer(server);
    }
    private int dp(int value) { return Math.round(value * getResources().getDisplayMetrics().density); }
    private LinearLayout column() {
        LinearLayout view = new LinearLayout(this);
        view.setOrientation(LinearLayout.VERTICAL);
        return view;
    }
    private void setRoot(LinearLayout view) {
        root = view;
        root.setBackgroundColor(Color.rgb(15, 23, 42));
        setContentView(root);
        if (Build.VERSION.SDK_INT >= 30) {
            root.setOnApplyWindowInsetsListener((v, insets) -> {
                Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                Insets ime = insets.getInsets(WindowInsets.Type.ime());
                v.setPadding(bars.left, bars.top, bars.right, Math.max(bars.bottom, ime.bottom));
                return WindowInsets.CONSUMED;
            });
            getWindow().setDecorFitsSystemWindows(false);
            root.requestApplyInsets();
        } else root.setFitsSystemWindows(true);
    }
    private TextView label(String text, int size) {
        TextView v = new TextView(this);
        v.setText(text); v.setTextSize(size); v.setTextColor(Color.rgb(226,232,240));
        return v;
    }
    private Button button(String text, View.OnClickListener action) {
        Button v = new Button(this); v.setText(text); v.setAllCaps(false);
        v.setMinHeight(dp(48)); v.setMinimumWidth(dp(48)); v.setOnClickListener(action);
        return v;
    }
    private EditText input(String hint, boolean password) {
        EditText v = new EditText(this); v.setHint(hint); v.setSingleLine(true);
        v.setTextSize(16);
        v.setInputType(password ? InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD :
                InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        v.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        return v;
    }
    private void destroyWeb() {
        cancelGallery();
        destroyBrowserLink();
        finishFilePicker(null);
        if (loginDialog != null) { loginDialog.dismiss(); loginDialog = null; }
        httpAuth.cancel();
        if (web != null) {
            WebView previous = web;
            web = null;
            if (previous.getParent() != null) ((android.view.ViewGroup) previous.getParent()).removeView(previous);
            previous.stopLoading(); previous.destroy();
        }
    }
    private void saveServerList() { preferences.edit().putString("servers", savedServers.encode()).apply(); }
    private void rememberConnected(String address) {
        savedServers.remember(address);
        preferences.edit().putString("servers", savedServers.encode()).putString("server", address).apply();
    }
    private void addSavedServers(LinearLayout parent, AlertDialog menu) {
        if (savedServers.entries().isEmpty()) return;
        TextView heading = label("已保存的服务器", 14);
        heading.setPadding(0, dp(20), 0, dp(8));
        parent.addView(heading);
        for (String address : savedServers.entries()) {
            LinearLayout row = new LinearLayout(this);
            row.setGravity(android.view.Gravity.CENTER_VERTICAL);
            boolean current = web != null && SavedServers.sameServer(server, address);
            Button connect = button((current ? "当前 · " : "") + address, v -> {
                if (menu != null) menu.dismiss();
                if (!current) openServer(address);
            });
            connect.setGravity(android.view.Gravity.START | android.view.Gravity.CENTER_VERTICAL);
            connect.setTextSize(14);
            if (current) connect.setTextColor(Color.rgb(96, 165, 250));
            row.addView(connect, new LinearLayout.LayoutParams(0, -2, 1));
            Button more = button("⋯", v -> {
                android.widget.PopupMenu actions = new android.widget.PopupMenu(this, v);
                actions.getMenu().add("从列表移除");
                actions.setOnMenuItemClickListener(item -> {
                    new AlertDialog.Builder(this).setTitle("移除保存的地址？")
                        .setMessage(address + "\n\n只从本机列表移除，不退出登录，也不终止服务器任务。")
                        .setPositiveButton("移除", (dialog, which) -> {
                            savedServers.remove(address); saveServerList();
                            if (SavedServers.sameServer(preferences.getString("server", ""), address))
                                preferences.edit().remove("server").apply();
                            parent.removeView(row);
                            if (savedServers.entries().isEmpty()) parent.removeView(heading);
                        }).setNegativeButton("取消", null).show();
                    return true;
                });
                actions.show();
            });
            more.setContentDescription("管理服务器 " + address);
            row.addView(more, new LinearLayout.LayoutParams(dp(48), -2));
            parent.addView(row);
        }
    }
    private void showConnection() {
        destroyWeb();
        LinearLayout outer = column(); setRoot(outer);
        LinearLayout form = column(); form.setPadding(dp(24),dp(28),dp(24),dp(16));
        android.widget.ScrollView scroll = new android.widget.ScrollView(this);
        scroll.setFillViewport(true); scroll.addView(form); outer.addView(scroll,new LinearLayout.LayoutParams(-1,-1));
        form.addView(label("TTYd Hub", 30));
        TextView intro = label("把终端放进口袋\n连接你的服务器，继续电脑上的工作。", 16);
        intro.setPadding(0, dp(12), 0, dp(28)); form.addView(intro);
        EditText address = input("https://你的服务器地址", false);
        form.addView(address);
        TextView explanation = label("支持域名或 IP:端口。建议使用 HTTPS；HTTP 连接不加密。账号密码在本机加密保存，下次自动登录。", 13);
        explanation.setPadding(0,dp(12),0,dp(18)); form.addView(explanation);
        Button connect = button("连接服务器", v -> {
            try {
                String target = ServerAddress.normalize(address.getText().toString());
                ((InputMethodManager)getSystemService(INPUT_METHOD_SERVICE)).hideSoftInputFromWindow(address.getWindowToken(),0);
                openServer(target);
            } catch (IllegalArgumentException e) { address.setError(e.getMessage()); }
        });
        form.addView(connect);
        addSavedServers(form, null);
        TextView tip = label("使用提示\n• 上下滑动历史，长按选择复制\n• 长按输入框粘贴，点击发送\n• 点击输入框调出输入法；返回键打开连接选项\n• 关闭应用不会主动终止服务器任务", 14);
        tip.setPadding(0,dp(24),0,0); form.addView(tip);
    }
    @SuppressLint("SetJavaScriptEnabled")
    private void openServer(String address) {
        destroyWeb();
        server = address;
        LinearLayout outer = column(); setRoot(outer);
        progress = new ProgressBar(this,null,android.R.attr.progressBarStyleHorizontal);
        outer.addView(progress,new LinearLayout.LayoutParams(-1,dp(3)));
        status = label("",13); status.setPadding(dp(12),dp(6),dp(12),dp(6)); status.setVisibility(View.GONE); outer.addView(status);
        web = new WebView(this); web.setBackgroundColor(Color.BLACK);
        outer.addView(web,new LinearLayout.LayoutParams(-1,0,1));
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true); settings.setDomStorageEnabled(true);
        settings.setUserAgentString(settings.getUserAgentString() + " TTYdHub TTYdHubGallery/1");
        settings.setAllowFileAccess(false); settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setSupportMultipleWindows(true);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setUseWideViewPort(true); settings.setLoadWithOverviewMode(true);
        settings.setBuiltInZoomControls(true); settings.setDisplayZoomControls(false);
        settings.setTextZoom(100);
        settings.setMinimumFontSize(1); settings.setMinimumLogicalFontSize(1);
        CookieManager.getInstance().setAcceptThirdPartyCookies(web,false);
        web.setDownloadListener((url, userAgent, disposition, mimeType, length) -> openInBrowser(url));
        web.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, Message result) {
                if (view != web || !canControl() || isDialog || !isUserGesture || browserLink != null) return false;
                return forwardBrowserLink(result);
            }
            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (view != web || !canControl()) return false;
                finishFilePicker(null);
                fileCallback = callback;
                Intent intent = filePickerIntent(params.getAcceptTypes(), params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE);
                pickerRequest = pickerRequest >= 65535 ? 42 : pickerRequest + 1;
                try { startActivityForResult(intent, pickerRequest); }
                catch (android.content.ActivityNotFoundException error) {
                    finishFilePicker(null);
                    Toast.makeText(MainActivity.this, "没有可用的系统文件选择器", Toast.LENGTH_SHORT).show();
                }
                return true;
            }
            @Override public void onProgressChanged(WebView view,int value) {
                if (view != web) return;
                progress.setProgress(value); progress.setVisibility(value == 100 ? View.GONE : View.VISIBLE);
            }
        });
        web.setWebViewClient(new WebViewClient() {
            @Override public void onPageStarted(WebView v,String url,android.graphics.Bitmap icon) {
                if (v != web) return;
                cancelGallery();
                pageFailed = false; status.setVisibility(View.GONE);
            }
            @Override public void onPageFinished(WebView v,String url) {
                if (v != web) return;
                if (!pageFailed && ServerAddress.sameOrigin(address, url)) {
                    status.setVisibility(View.GONE);
                    rememberConnected(address);
                }
                notifyPageVisibility();
                CookieManager.getInstance().flush();
            }
            @Override public boolean shouldOverrideUrlLoading(WebView v,WebResourceRequest request) {
                if (v != web) return true;
                String url = request.getUrl().toString();
                if (url.startsWith(GallerySave.SCHEME)) {
                    if (request.isForMainFrame() && request.hasGesture() && canControl() && GallerySave.ACTION.matcher(url).matches())
                        requestGallerySave(url);
                    return true;
                }
                if (request.isForMainFrame() && request.hasGesture() && ServerAddress.isApkDownload(url)) {
                    openInBrowser(url); return true;
                }
                if (ServerAddress.sameOrigin(address,url)) return false;
                if (request.isForMainFrame() && request.hasGesture()) openInBrowser(url);
                return true;
            }
            @Override public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest request) {
                String url = request.getUrl().toString();
                if ((url.startsWith("https://") || url.startsWith("http://")) && !ServerAddress.sameOrigin(address, url)) {
                    return new WebResourceResponse("text/plain", "UTF-8", 403, "Blocked", java.util.Collections.emptyMap(), new java.io.ByteArrayInputStream(new byte[0]));
                }
                return null;
            }
            @Override public void onReceivedHttpAuthRequest(WebView v,HttpAuthHandler handler,String host,String realm) {
                if (v != web || !Uri.parse(address).getHost().equalsIgnoreCase(host) || !ServerAddress.sameOrigin(address, v.getUrl())) { handler.cancel(); return; }
                String scope = ServerAddress.authScope(address, realm);
                httpAuth.challenge(scope, handler.useHttpAuthUsernamePassword(), new HttpAuthSession.Request() {
                    @Override public void proceed(String user, String pass) { handler.proceed(user, pass); }
                    @Override public void cancel() { handler.cancel(); }
                });
            }
            @Override public void onReceivedSslError(WebView v,SslErrorHandler handler,SslError error) {
                handler.cancel();
                if (v == web) connectionError("服务器证书无法验证。请检查地址或证书后重试。");
            }
            @Override public void onReceivedError(WebView v,WebResourceRequest request,WebResourceError error) {
                if (v == web && request.isForMainFrame()) connectionError("连接失败，请检查网络和服务器地址。可在返回键菜单重试或更换服务器。");
            }
            @Override public void onReceivedHttpError(WebView v,WebResourceRequest request,WebResourceResponse response) {
                if (v == web && request.isForMainFrame() && response.getStatusCode() >= 400) connectionError("服务器返回 " + response.getStatusCode() + "，可在返回键菜单重试。");
            }
        });
        web.loadUrl(address);
    }
    private void cancelGallery() {
        pendingGallery = null;
        if (gallerySave != null) { gallerySave.cancel(); gallerySave = null; }
    }
    private void requestGallerySave(String action) {
        if (gallerySave != null || pendingGallery != null) { notice("正在保存图片"); return; }
        if (Build.VERSION.SDK_INT < 29 && checkSelfPermission(android.Manifest.permission.WRITE_EXTERNAL_STORAGE)
                != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            pendingGallery = action;
            requestPermissions(new String[]{android.Manifest.permission.WRITE_EXTERNAL_STORAGE}, GALLERY_PERMISSION);
        } else startGallerySave(action);
    }
    @Override public void onRequestPermissionsResult(int request, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(request, permissions, results);
        if (request != GALLERY_PERMISSION || pendingGallery == null) return;
        String action = pendingGallery;
        pendingGallery = null;
        if (results.length > 0 && results[0] == android.content.pm.PackageManager.PERMISSION_GRANTED && canControl())
            startGallerySave(action);
        else notice("未保存图片，需要相册写入权限");
    }
    private void startGallerySave(String action) {
        pendingGallery = action;
        Uri origin = Uri.parse(web.getUrl()).buildUpon().encodedPath(null).clearQuery().fragment(null).build();
        gallerySave = new GallerySave(this, web, origin, action, success -> {
            if (!action.equals(pendingGallery)) return;
            pendingGallery = null;
            gallerySave = null;
            notice(success ? "已保存到相册" : "图片保存失败，请重试");
        });
    }
    private boolean forwardBrowserLink(Message result) {
        // Receive the new window's destination without loading it in the app.
        browserLink = new WebView(this);
        WebSettings settings = browserLink.getSettings();
        settings.setBlockNetworkLoads(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        browserLink.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                if (request.isForMainFrame()) {
                    String url = request.getUrl().toString();
                    mainHandler.post(() -> {
                        if (view != browserLink) return;
                        destroyBrowserLink();
                        if (canControl()) openInBrowser(url);
                    });
                }
                return true;
            }
        });
        ((WebView.WebViewTransport) result.obj).setWebView(browserLink);
        result.sendToTarget();
        mainHandler.postDelayed(closeBrowserLink, 5000);
        return true;
    }
    private void destroyBrowserLink() {
        mainHandler.removeCallbacks(closeBrowserLink);
        if (browserLink == null) return;
        browserLink.destroy();
        browserLink = null;
    }
    private void openInBrowser(String url) {
        if (!ServerAddress.isWebUrl(url)) { notice("无法打开此链接"); return; }
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            intent.addCategory(Intent.CATEGORY_BROWSABLE);
            startActivity(intent);
        } catch (android.content.ActivityNotFoundException e) { notice("没有可用的浏览器"); }
    }
    private void promptLogin(String scope, boolean rejected) {
        LinearLayout form = column(); form.setPadding(dp(20),dp(8),dp(20),0);
        form.addView(label(Uri.parse(server).getAuthority(),14));
        if (rejected) form.addView(label("服务器未接受这组账号密码，请检查后重新输入。",13));
        EditText username = input("用户名",false), password = input("密码",true);
        username.setInputType(InputType.TYPE_CLASS_TEXT); form.addView(username); form.addView(password);
        loginDialog = new AlertDialog.Builder(this).setTitle("服务器登录").setView(form)
            .setPositiveButton("登录",(dialog,which)-> {
                String user = username.getText().toString(), pass = password.getText().toString();
                loginDialog = null;
                if (!httpAuth.submit(user, pass)) notice("本次可登录，但无法保存密码，下次需要重新输入");
                password.setText("");
            }).setNegativeButton("取消",(dialog,which)->cancelLogin()).setOnCancelListener(dialog->cancelLogin()).create();
        loginDialog.show();
    }
    private void cancelLogin() {
        httpAuth.cancel(); loginDialog = null;
        connectionError("已取消登录，可在返回键菜单重新加载或更换服务器。");
    }
    private void connectionError(String text) { pageFailed = true; status.setText(text); status.setVisibility(View.VISIBLE); }
    private void notice(String message) { Toast.makeText(this,message,Toast.LENGTH_SHORT).show(); }
    private boolean canControl() { return web != null && ServerAddress.sameOrigin(server,web.getUrl()); }
    private void connectionMenu() {
        LinearLayout content = column(); content.setPadding(dp(20), 0, dp(20), dp(8));
        android.widget.ScrollView scroll = new android.widget.ScrollView(this); scroll.addView(content);
        AlertDialog menu = new AlertDialog.Builder(this).setTitle("连接选项")
            .setView(scroll).setNegativeButton("关闭", null).create();
        TextView current = label(server, 13); current.setPadding(0, dp(4), 0, dp(12)); content.addView(current);
        content.addView(button("重新加载", v -> {
            menu.dismiss();
            if (web != null) web.reload();
        }));
        content.addView(button("添加服务器", v -> { menu.dismiss(); showConnection(); }));
        addSavedServers(content, menu);
        Button clear = button("清除当前服务器登录", v -> {
            new AlertDialog.Builder(this).setTitle("清除当前服务器登录？")
                .setMessage(server + "\n\n删除本机为此服务器保存的用户名和密码，其他服务器的登录保持不变。")
                .setPositiveButton("清除", (dialog, which) -> {
                    loginVault.removeServer(server);
                    android.webkit.WebViewDatabase.getInstance(this).clearHttpAuthUsernamePassword();
                    menu.dismiss(); showConnection(); notice("已清除当前服务器保存的登录");
                }).setNegativeButton("取消", null).show();
        });
        LinearLayout.LayoutParams clearLayout = new LinearLayout.LayoutParams(-1, -2);
        clearLayout.topMargin = dp(16); content.addView(clear, clearLayout);
        content.addView(button("返回桌面", v -> { menu.dismiss(); moveTaskToBack(true); }));
        menu.show();
    }
    @Override public void onBackPressed() {
        if (web == null) { super.onBackPressed(); return; }
        if (!canControl()) { connectionMenu(); return; }
        web.evaluateJavascript("(()=>{const b=document.querySelector('[data-action=close-history]');if(b){b.click();return true;}return false;})()",value->{
            if (!"true".equals(value)) connectionMenu();
        });
    }
    @Override protected void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        state.putInt("pendingImagePicker", fileCallback == null ? interruptedPicker : pickerRequest);
    }
    static Intent filePickerIntent(String[] accepted, boolean multiple) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple);
        Set<String> types = new LinkedHashSet<>();
        if (accepted != null) for (String group : accepted) {
            if (group == null) continue;
            for (String value : group.split(",")) {
                String type = value.trim();
                if (type.contains("/")) types.add(type);
            }
        }
        String base = "*/*";
        if (!types.isEmpty() && !types.contains("*/*")) {
            if (types.size() == 1) base = types.iterator().next();
            else {
                if (types.stream().allMatch(type -> type.startsWith("image/"))) base = "image/*";
                intent.putExtra(Intent.EXTRA_MIME_TYPES, types.toArray(new String[0]));
            }
        }
        intent.setType(base);
        return intent;
    }
    private void finishFilePicker(Uri[] files) {
        ValueCallback<Uri[]> callback = fileCallback;
        fileCallback = null;
        if (callback != null) callback.onReceiveValue(files);
    }
    @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == interruptedPicker) {
            interruptedPicker = -1;
            if (resultCode == RESULT_OK) Toast.makeText(this, "页面已重新打开，请重新选择附件", Toast.LENGTH_SHORT).show();
            return;
        }
        if (requestCode != pickerRequest || fileCallback == null) return;
        if (resultCode != RESULT_OK || !canControl()) { finishFilePicker(null); return; }
        Uri[] files = selectedFiles(data);
        if (files == null) Toast.makeText(this, "未能读取所选附件，请重新选择", Toast.LENGTH_SHORT).show();
        finishFilePicker(files);
    }
    static Uri[] selectedFiles(Intent data) {
        Set<Uri> selected = new LinkedHashSet<>();
        if (data != null) {
            addSelectedFile(selected, data.getData());
            ClipData clip = data.getClipData();
            if (clip != null) for (int i = 0; i < clip.getItemCount(); i++) {
                addSelectedFile(selected, clip.getItemAt(i).getUri());
            }
        }
        return selected.isEmpty() ? null : selected.toArray(new Uri[0]);
    }
    private static void addSelectedFile(Set<Uri> selected, Uri uri) {
        if (uri != null && "content".equals(uri.getScheme()) && uri.getAuthority() != null) selected.add(uri);
    }
    private void notifyPageVisibility() {
        if (canControl()) web.evaluateJavascript("window.dispatchEvent(new CustomEvent('hub:visibility',{detail:{visible:" + activityVisible + "}}))", null);
    }
    @Override protected void onPause() { activityVisible = false; notifyPageVisibility(); if (web != null) web.onPause(); super.onPause(); }
    @Override protected void onResume() { super.onResume(); activityVisible = true; if (web != null) web.onResume(); notifyPageVisibility(); }
    @Override protected void onDestroy() { destroyWeb(); super.onDestroy(); }
}
