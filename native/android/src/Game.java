package to.iris.games;

import android.Manifest;
import android.app.*;
import android.content.*;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Typeface;
import android.net.Uri;
import android.text.SpannableStringBuilder;
import android.text.Spanned;
import android.view.inputmethod.InputMethodManager;
import android.os.*;
import android.view.*;
import android.widget.*;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashSet;
import org.json.*;
import static to.iris.games.Ui.*;

public final class Game extends Activity implements SurfaceHolder.Callback, Choreographer.FrameCallback {
    private static final int REQ_MIC = 11;
    private static final int PICK_PROFILE_IMAGE = 74;
    private static final int MAX_PROFILE_IMAGE_BYTES = 10 * 1024 * 1024;
    String pickedProfileImagePath;
    String pickedProfileImageName;
    private Ui ui;
    private Controls controls;
    private TextView status;
    private String title, id;
    private volatile String mode;
    private FrameLayout root;
    private Button menuButton;
    private LinearLayout hudChatBox;
    private TextView hudMicPill;
    private LinearLayout hudUpdateBox;
    private TextView hudUpdateBtn;
    private TextView hudUpdateDismiss;
    private GameOverlay overlay;
    private TextView banner;
    private LinearLayout slowBanner;
    private long slowSnoozeUntil;
    private JSONObject availableUpdate;
    private String dismissedUpdateKey = "";
    private volatile boolean updatingGame;
    private Runnable pendingMessage;
    private long lastJoin;
    private long lastChatNotice;
    private String hostCommand;
    private int hostLimit;
    private volatile String pendingChatText;
    private boolean changingSession;
    JSONObject session = new JSONObject();
    JSONArray chatMessages = new JSONArray();
    private long chatSeq = 0;
    int chatUnread = 0;
    Voice voice;
    volatile float sensitivity;
    volatile boolean muted;
    // ART’s default Java thread stack is too small for the native interpreter
    // and shader compiler on larger 3D games. Reserve space on this thread only.
    private static final long GAME_STACK_BYTES = 8L << 20;
    private Thread worker;
    private final Object clock = new Object();
    private volatile boolean running, paused, pinned;
    private int width, height;
    private long pending;
    private volatile boolean menu, foreground;
    private volatile boolean clearAutostartOnClose;
    volatile boolean showingPlayers;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        ui = new Ui(this);
        Friends.attach(this);
        title = getIntent().getStringExtra("title");
        mode = getIntent().getStringExtra("mode");
        id = getIntent().getStringExtra("id");
        muted = GameOverlay.prefs(this).getBoolean("mute",false);
        sensitivity = GameOverlay.prefs(this).getFloat("sensitivity",1f);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        root = new FrameLayout(this);
        root.setBackgroundColor(BG);
        SurfaceView surface = new SurfaceView(this);
        surface.getHolder().addCallback(this);
        root.addView(surface,MATCH,MATCH);
        controls = new Controls(
            this,
            getIntent().getStringExtra("touch"),
            getIntent().getBooleanExtra("multiplayer", false),
            getIntent().getBooleanExtra("pointerLock", false),
            ui.density);
        root.addView(controls,MATCH,MATCH);
        status = ui.label("Starting " + title + "…",16,WHITE,true);
        status.setGravity(Gravity.CENTER);
        root.addView(status,new FrameLayout.LayoutParams(MATCH,WRAP,Gravity.CENTER));
        menuButton = ui.button("⋯",false,this::menu);
        menuButton.setContentDescription("Game menu");
        FrameLayout.LayoutParams position = new FrameLayout.LayoutParams(ui.dp(48),ui.dp(46),Gravity.END|Gravity.TOP);
        position.topMargin = position.rightMargin = ui.dp(14);
        root.addView(menuButton,position);

        hudChatBox = ui.box(false);
        hudChatBox.setClickable(true);
        hudChatBox.setOnClickListener(v -> showOverlay(GameOverlay.Page.CHAT));
        FrameLayout.LayoutParams chatPos = new FrameLayout.LayoutParams(WRAP, WRAP, Gravity.START | Gravity.TOP);
        chatPos.topMargin = chatPos.leftMargin = ui.dp(14);
        hudChatBox.setVisibility(View.GONE);
        root.addView(hudChatBox, chatPos);

        hudMicPill = ui.label("", 12, WHITE, true);
        hudMicPill.setPadding(ui.dp(12), ui.dp(8), ui.dp(12), ui.dp(8));
        hudMicPill.setClickable(true);
        hudMicPill.setOnTouchListener((v, ev) -> {
            boolean open = "open".equals(GameOverlay.prefs(this).getString("micMode", "ptt"));
            if (!open) {
                int act = ev.getActionMasked();
                if (act == MotionEvent.ACTION_DOWN) {
                    voice.setPttHeld(true);
                    return true;
                } else if (act == MotionEvent.ACTION_UP || act == MotionEvent.ACTION_CANCEL) {
                    voice.setPttHeld(false);
                    return true;
                }
                return true;
            }
            if (ev.getActionMasked() == MotionEvent.ACTION_UP) {
                showOverlay(GameOverlay.Page.CHAT);
            }
            return true;
        });
        FrameLayout.LayoutParams micPos = new FrameLayout.LayoutParams(WRAP, WRAP, Gravity.END | Gravity.TOP);
        micPos.topMargin = ui.dp(14);
        micPos.rightMargin = ui.dp(70);
        hudMicPill.setVisibility(View.GONE);
        root.addView(hudMicPill, micPos);

        hudUpdateBox = ui.box(true);
        hudUpdateBox.setGravity(Gravity.CENTER_VERTICAL);
        hudUpdateBtn = ui.label("", 12, WHITE, true);
        hudUpdateBtn.setPadding(ui.dp(12), ui.dp(7), ui.dp(10), ui.dp(7));
        hudUpdateBtn.setBackground(ui.background(0xde10152a, 999));
        hudUpdateBtn.setClickable(true);
        hudUpdateBtn.setOnClickListener(v -> applyGameUpdate());
        hudUpdateDismiss = ui.label("×", 14, DIM, true);
        hudUpdateDismiss.setPadding(ui.dp(9), ui.dp(6), ui.dp(9), ui.dp(6));
        hudUpdateDismiss.setBackground(ui.background(0xd010152a, 999));
        hudUpdateDismiss.setContentDescription("Dismiss update");
        hudUpdateDismiss.setClickable(true);
        hudUpdateDismiss.setOnClickListener(v -> dismissGameUpdate());
        hudUpdateBox.addView(hudUpdateBtn, WRAP, WRAP);
        ui.gap(hudUpdateBox, 4);
        hudUpdateBox.addView(hudUpdateDismiss, WRAP, WRAP);
        FrameLayout.LayoutParams updatePos = new FrameLayout.LayoutParams(WRAP, WRAP, Gravity.END | Gravity.TOP);
        updatePos.topMargin = ui.dp(68);
        updatePos.rightMargin = ui.dp(14);
        hudUpdateBox.setVisibility(View.GONE);
        root.addView(hudUpdateBox, updatePos);

        slowBanner = ui.box(true);
        slowBanner.setGravity(Gravity.CENTER_VERTICAL);
        slowBanner.setPadding(ui.dp(14), ui.dp(6), ui.dp(8), ui.dp(6));
        slowBanner.setBackground(ui.background(CARD, 24));
        slowBanner.addView(ui.label("Game is taking a while…", 13, WHITE, true));
        ui.gap(slowBanner, 8);
        slowBanner.addView(ui.button("Wait", false, () -> {
            slowSnoozeUntil = SystemClock.elapsedRealtime() + 15000L;
            slowBanner.setVisibility(View.GONE);
        }));
        ui.gap(slowBanner, 6);
        slowBanner.addView(ui.button("Stop", false, () -> {
            clearAutostartOnClose = true;
            synchronized (clock) {
                running = false;
                clock.notifyAll();
            }
            finish();
        }));
        FrameLayout.LayoutParams slowPos = new FrameLayout.LayoutParams(WRAP, WRAP, Gravity.CENTER_HORIZONTAL | Gravity.TOP);
        slowPos.topMargin = ui.dp(14);
        slowBanner.setVisibility(View.GONE);
        root.addView(slowBanner, slowPos);

        voice = new Voice(this, this::onVoiceState);
        syncVoice();
        updateHudOverlays();
        setContentView(root);
        if (Build.VERSION.SDK_INT >= 33)
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(0,this::back);
    }
    private void fullscreen() {
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController c = getWindow().getInsetsController();
            if (c != null) {
                c.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
                c.hide(WindowInsets.Type.systemBars());
            }
        } else getWindow().getDecorView().setSystemUiVisibility(
            View.SYSTEM_UI_FLAG_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY);
    }
    @Override public void onBackPressed() { back(); }
    private void back() {
        if (overlay == null || !overlay.back()) menu();
    }
    @Override public void onResume() {
        super.onResume();
        fullscreen();
        foreground = true;
        updateMulticast();
        updatePacing();
    }
    private void updatePacing() {
        paused = (!foreground && !pinned) || (menu && !online());
        Choreographer.getInstance().removeFrameCallback(this);
        if (!paused) Choreographer.getInstance().postFrameCallback(this);
    }
    @Override public void onPause() {
        foreground = false;
        updateMulticast();
        updatePacing();
        controls.reset();
        if (voice != null) voice.setPttHeld(false);
        super.onPause();
    }
    @Override protected void onDestroy() {
        if (voice != null) voice.close();
        super.onDestroy();
    }

    boolean hasAvailableUpdate() {
        return availableUpdate != null;
    }

    boolean isUpdatingGame() {
        return updatingGame;
    }

    String updateActionLabel() {
        if (updatingGame) return "Updating…";
        String label = availableUpdate != null ? availableUpdate.optString("label", "") : "";
        return label.isEmpty() ? "New update" : label;
    }

    private void syncGameUpdate(JSONObject next) {
        if (isDestroyed() || isFinishing()) return;
        String prevKey = availableUpdate != null ? availableUpdate.optString("releaseKey", "") : "";
        String nextKey = next != null ? next.optString("releaseKey", "") : "";
        if (prevKey.equals(nextKey) && ((availableUpdate == null) == (next == null))) return;
        availableUpdate = next;
        if (next == null) {
            dismissedUpdateKey = "";
        } else if (!dismissedUpdateKey.isEmpty() && !dismissedUpdateKey.equals(nextKey)) {
            dismissedUpdateKey = "";
        }
        updateHudOverlays();
        if (overlay != null) overlay.updateGameUpdateUi();
    }

    void applyGameUpdate() {
        JSONObject target = availableUpdate;
        if (target == null || updatingGame) return;
        String link = target.optString("link", "");
        if (link.isEmpty()) return;
        updatingGame = true;
        updateHudOverlays();
        if (overlay != null) overlay.updateGameUpdateUi();
        new Thread(() -> {
            try {
                JSONObject resolved = Imports.request(this, "resolve", link);
                runOnUiThread(() -> {
                    updatingGame = false;
                    if (isDestroyed() || isFinishing()) return;
                    if (resolved.has("id") && resolved.optJSONObject("manifest") != null) {
                        restartWithInstalledUpdate(resolved);
                    } else {
                        updateHudOverlays();
                        if (overlay != null) overlay.updateGameUpdateUi();
                        notice("Couldn’t load update. Try again.", null);
                    }
                });
            } catch (Exception e) {
                runOnUiThread(() -> {
                    updatingGame = false;
                    if (isDestroyed() || isFinishing()) return;
                    updateHudOverlays();
                    if (overlay != null) overlay.updateGameUpdateUi();
                    notice("Couldn’t load update. Try again.", null);
                });
            }
        }, "Iris Game Update").start();
    }

    void dismissGameUpdate() {
        if (availableUpdate == null || updatingGame) return;
        dismissedUpdateKey = availableUpdate.optString("releaseKey", "");
        updateHudOverlays();
    }

    private void restartWithInstalledUpdate(JSONObject installed) {
        JSONObject spec = installed.optJSONObject("manifest");
        String nextId = installed.optString("id", "");
        if (spec == null || nextId.isEmpty()) return;
        String nextMode = (mode != null && (mode.startsWith("#join=") || mode.startsWith("#world=") || "solo".equals(mode)))
            ? mode : "";
        clearAutostartOnClose = true;
        Intent next = new Intent(this, Game.class)
            .putExtra("id", nextId)
            .putExtra("title", visible(installed.optString("title"), "Iris Game"))
            .putExtra("mode", nextMode)
            .putExtra("multiplayer", spec.optBoolean("multiplayer"))
            .putExtra("pointerLock", spec.optBoolean("pointerLock"))
            .putExtra("spec", spec.toString())
            .putExtra("listedGame", installed.optString("link", "").startsWith("https://games.iris.to/npub1"))
            .putExtra("touch", spec.optString("touchControls"));
        startActivity(next);
        finish();
    }
    @Override public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_MIC) {
            boolean granted = grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
            if (granted) {
                GameOverlay.prefs(this).edit().putBoolean("voiceSpeak", true).apply();
                syncVoice();
                updateHudOverlays();
                if (overlay != null) overlay.render();
            } else {
                GameOverlay.prefs(this).edit().putBoolean("voiceSpeak", false).apply();
                notice("Microphone permission denied.", null);
            }
        }
    }
    void clearChatUnread() {
        chatUnread = 0;
        updateHudOverlays();
    }
    void toggleVoiceSpeak() {
        SharedPreferences p = GameOverlay.prefs(this);
        boolean next = !p.getBoolean("voiceSpeak", false);
        if (!next) {
            p.edit().putBoolean("voiceSpeak", false).apply();
            syncVoice();
            updateHudOverlays();
            return;
        }
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            p.edit().putBoolean("voiceSpeak", true).apply();
            syncVoice();
            updateHudOverlays();
        } else {
            requestPermissions(new String[] { Manifest.permission.RECORD_AUDIO }, REQ_MIC);
        }
    }
    void toggleVoiceListen() {
        SharedPreferences p = GameOverlay.prefs(this);
        p.edit().putBoolean("voiceListen", !p.getBoolean("voiceListen", true)).apply();
        syncVoice();
    }
    void toggleMicMode() {
        SharedPreferences p = GameOverlay.prefs(this);
        boolean open = "open".equals(p.getString("micMode", "ptt"));
        p.edit().putString("micMode", open ? "ptt" : "open").apply();
        syncVoice();
        updateHudOverlays();
    }
    void selectMicDevice(int deviceId) {
        GameOverlay.prefs(this).edit().putInt("micDeviceId", deviceId).apply();
        syncVoice();
    }
    void sendSessionChat(String text) {
        if (!online() || text == null || text.trim().isEmpty()) return;
        synchronized (clock) {
            pendingChatText = text.trim();
            clock.notifyAll();
        }
    }
    private void syncVoice() {
        if (voice == null) return;
        SharedPreferences p = GameOverlay.prefs(this);
        boolean listen = p.getBoolean("voiceListen", true);
        boolean speak = p.getBoolean("voiceSpeak", false)
            && checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
        boolean open = "open".equals(p.getString("micMode", "ptt"));
        int devId = p.getInt("micDeviceId", 0);
        voice.configure(online(), listen, speak, open, devId);
    }
    private void onVoiceState(float level, boolean noSignal, boolean talking, String error) {
        runOnUiThread(() -> {
            if (isDestroyed() || isFinishing()) return;
            if (overlay != null) overlay.updateVoiceUi(level, noSignal, talking, error);
            updateHudOverlays();
        });
    }
    void updateHudOverlays() {
        if (hudChatBox == null || hudMicPill == null) return;
        SharedPreferences p = GameOverlay.prefs(this);
        boolean showHud = online() && !menu && !pinned;
        boolean showChat = showHud && p.getBoolean("hudChat", true);
        if (!showChat) {
            hudChatBox.setVisibility(View.GONE);
        } else {
            hudChatBox.removeAllViews();
            int count = chatMessages.length();
            int start = Math.max(0, count - 3);
            boolean hasLines = count > 0;
            hudChatBox.setBackground(ui.background(0xcc10152a, hasLines ? 18 : 999));
            hudChatBox.setPadding(ui.dp(12), ui.dp(hasLines ? 8 : 6), ui.dp(12), ui.dp(hasLines ? 8 : 6));
            int maxW = Math.min(ui.dp(240), Math.max(ui.dp(150), getResources().getDisplayMetrics().widthPixels - ui.dp(160)));
            for (int i = start; i < count; i++) {
                JSONObject m = chatMessages.optJSONObject(i);
                if (m == null) continue;
                String name = visible(m.optString("name"), "Player");
                String text = m.optString("text");
                SpannableStringBuilder line = new SpannableStringBuilder();
                line.append(name).append(": ");
                line.setSpan(new android.text.style.StyleSpan(Typeface.BOLD), 0, line.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                line.setSpan(new android.text.style.ForegroundColorSpan(m.optBoolean("mine") ? MINT : WHITE), 0, line.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                int s = line.length();
                line.append(text);
                line.setSpan(new android.text.style.ForegroundColorSpan(0xffe6ecff), s, line.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                TextView tv = ui.label("", 12, WHITE, false);
                tv.setMaxLines(2);
                tv.setMaxWidth(maxW);
                tv.setText(line);
                hudChatBox.addView(tv, WRAP, WRAP);
            }
            String chip = (hasLines ? "Reply" : "Chat") + (chatUnread > 0 ? "  •" : "");
            hudChatBox.addView(ui.label(chip, 11, MINT, true), WRAP, WRAP);
            hudChatBox.setVisibility(View.VISIBLE);
        }
        boolean showMic = showHud && voice != null && voice.isCapturing();
        if (!showMic) {
            hudMicPill.setVisibility(View.GONE);
        } else {
            boolean open = "open".equals(p.getString("micMode", "ptt"));
            if (voice.micNoSignal()) {
                hudMicPill.setText("No mic signal");
                hudMicPill.setTextColor(0xfffde68a);
                hudMicPill.setBackground(ui.background(0xee3b2810, 999));
            } else if (voice.isLocalTalking()) {
                hudMicPill.setText("TALKING");
                hudMicPill.setTextColor(BG);
                hudMicPill.setBackground(ui.background(MINT, 999));
            } else {
                hudMicPill.setText(open ? "Mic on" : "Hold to talk");
                hudMicPill.setTextColor(WHITE);
                hudMicPill.setBackground(ui.background(0xcc10152a, 999));
            }
            hudMicPill.setVisibility(View.VISIBLE);
        }
        if (hudUpdateBox != null && hudUpdateBtn != null && hudUpdateDismiss != null) {
            String key = availableUpdate != null ? availableUpdate.optString("releaseKey", "") : "";
            boolean showUpdate = !menu && !pinned && availableUpdate != null
                && (updatingGame || !key.equals(dismissedUpdateKey));
            if (!showUpdate) {
                hudUpdateBox.setVisibility(View.GONE);
            } else {
                hudUpdateBtn.setText("↻ " + updateActionLabel());
                hudUpdateBtn.setTextColor(updatingGame ? WHITE : MINT);
                hudUpdateBtn.setEnabled(!updatingGame);
                hudUpdateDismiss.setVisibility(updatingGame ? View.GONE : View.VISIBLE);
                hudUpdateBox.setVisibility(View.VISIBLE);
            }
        }
    }
    private void refreshChat(long nextSeq, JSONArray messages) {
        if (isDestroyed() || isFinishing()) return;
        HashSet<String> oldIds = new HashSet<>();
        for (int i = 0; i < chatMessages.length(); i++) {
            JSONObject old = chatMessages.optJSONObject(i);
            if (old != null) oldIds.add(old.optString("id"));
        }
        int remoteNew = 0;
        for (int i = 0; i < messages.length(); i++) {
            JSONObject m = messages.optJSONObject(i);
            if (m != null && !m.optBoolean("mine") && !oldIds.contains(m.optString("id"))) {
                remoteNew++;
            }
        }
        chatSeq = nextSeq;
        chatMessages = messages;
        boolean chatOpen = overlay != null && overlay.isChatOpen();
        if (remoteNew > 0 && !chatOpen) {
            chatUnread += remoteNew;
            long now = SystemClock.elapsedRealtime();
            if (!GameOverlay.prefs(this).getBoolean("hudChat", true) && now - lastChatNotice >= 5000L) {
                lastChatNotice = now;
                notice("New chat message", () -> showOverlay(GameOverlay.Page.CHAT));
            }
        }
        if (overlay != null) overlay.updateChat(chatMessages);
        updateHudOverlays();
    }
    String gameTitle() { return title; }
    void leaveToLibrary() {
        clearAutostartOnClose = true;
        finish();
    }
    boolean online() { return !mode.isEmpty() && !"solo".equals(mode); }
    boolean world() { return session.optBoolean("world"); }
    String invite() { return session.isNull("invite") ? null : session.optString("invite"); }
    String sessionLabel() {
        if (!online()) return "Paused";
        if (!session.optBoolean("connected")) return "Connecting…";
        int n = session.optInt("players", 1);
        if (session.optBoolean("hosting"))
            return "Hosting  ·  " + n + " / " + session.optInt("maxPlayers", 2) + " players";
        return (world() ? "Shared world" : "Online") + "  ·  " + n + (n == 1 ? " player" : " players");
    }

    private void menu() {
        if (overlay != null) resumeGame();
        else showOverlay(GameOverlay.Page.MENU);
    }
    private void showOverlay(GameOverlay.Page page) {
        if (menu || pinned || !foreground || isFinishing() || isDestroyed()) return;
        menu = true;
        updatePacing();
        controls.reset();
        controls.setVisibility(View.GONE);
        menuButton.setVisibility(View.GONE);
        updateHudOverlays();
        clearBanner();
        overlay = new GameOverlay(this,ui,page);
        root.addView(overlay,MATCH,MATCH);
        if (pendingMessage != null) showMessageNotice(pendingMessage);
    }
    void resumeGame() {
        if (overlay == null) return;
        getSystemService(InputMethodManager.class).hideSoftInputFromWindow(root.getWindowToken(),0);
        root.removeView(overlay);
        overlay = null;
        clearBanner();
        showingPlayers = false;
        menu = false;
        controls.reset();
        controls.setVisibility(pinned ? View.GONE : View.VISIBLE);
        menuButton.setVisibility(pinned ? View.GONE : View.VISIBLE);
        updateHudOverlays();
        updatePacing();
        if (foreground && !isFinishing() && !pinned) fullscreen();
    }

    void pin() {
        if (!online() || !session.optBoolean("connected")) return;
        try {
            PictureInPictureParams params = new PictureInPictureParams.Builder()
                .setAspectRatio(new android.util.Rational(16, 9)).build();
            if (enterPictureInPictureMode(params)) {
                pinChanged(true);
                return;
            }
        } catch (IllegalStateException | IllegalArgumentException ignored) {}
        ui.toast("Picture-in-picture is unavailable.");
    }
    @Override public void onPictureInPictureModeChanged(boolean active, Configuration config) {
        super.onPictureInPictureModeChanged(active, config);
        pinChanged(active);
    }
    private void pinChanged(boolean active) {
        pinned = active;
        if (active) resumeGame();
        controls.reset();
        controls.setVisibility(active || menu ? View.GONE : View.VISIBLE);
        menuButton.setVisibility(active || menu ? View.GONE : View.VISIBLE);
        updateHudOverlays();
        updatePacing();
    }
    @Override public void onConfigurationChanged(Configuration config) {
        super.onConfigurationChanged(config);
        if (overlay != null) overlay.render();
    }

    void copyInvite() {
        String invite = invite();
        if (invite == null) return;
        ClipData clip = ClipData.newPlainText("Iris Games invite",invite);
        PersistableBundle extras = new PersistableBundle();
        extras.putBoolean("android.content.extra.IS_SENSITIVE", true);
        clip.getDescription().setExtras(extras);
        getSystemService(ClipboardManager.class).setPrimaryClip(clip);
        notice(world() ? "World link copied" : "Invite copied",null);
    }
    private void clearBanner() {
        if (banner != null) root.removeView(banner);
        banner = null;
    }
    private void notice(String label, Runnable action) {
        if (isDestroyed() || isFinishing() || pinned || !foreground) return;
        clearBanner();
        TextView view = ui.label(label, 14, WHITE, true);
        view.setBackground(ui.background(0xfa20213c, 14));
        view.setPadding(ui.dp(16),ui.dp(14),ui.dp(16),ui.dp(14));
        view.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        if (action != null && menu) view.setOnClickListener(v -> {
            clearBanner();
            action.run();
        });
        FrameLayout.LayoutParams pos = new FrameLayout.LayoutParams(WRAP,WRAP,Gravity.CENTER_HORIZONTAL|Gravity.TOP);
        pos.topMargin = ui.dp(14);
        banner = view;
        root.addView(view,pos);
        view.postDelayed(() -> { if (banner == view) clearBanner(); },3000);
    }
    void showMessageNotice(Runnable open) {
        pendingMessage = open;
        menuButton.setText("•••");
        menuButton.setTextColor(MINT);
        notice(menu ? "New message   ·   Open" : "New message",this::openFriends);
    }
    void openFriends() {
        Runnable action = pendingMessage;
        pendingMessage = null;
        menuButton.setText("⋯");
        menuButton.setTextColor(WHITE);
        if (action != null) action.run();
        else Friends.open(this);
    }
    JSONObject profileRequest(String input) {
        try {
            byte[] raw = Native.request(getFilesDir().getAbsolutePath(), "profile", input);
            return new JSONObject(new String(raw, StandardCharsets.UTF_8));
        } catch (Exception e) {
            JSONObject err = new JSONObject();
            try { err.put("error", "Profile unavailable."); } catch (JSONException ignored) {}
            return err;
        }
    }
    void pickProfileImage() {
        try {
            Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.setType("image/*");
            startActivityForResult(intent, PICK_PROFILE_IMAGE);
        } catch (Exception e) {
            ui.toast("Could not open photo picker.");
        }
    }
    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request != PICK_PROFILE_IMAGE || result != RESULT_OK || data == null) return;
        Uri uri = data.getData();
        if (uri == null) return;
        try (InputStream in = getContentResolver().openInputStream(uri)) {
            if (in == null) {
                ui.toast("Could not read selected image.");
                return;
            }
            String mime = getContentResolver().getType(uri);
            String ext = ".png";
            if ("image/jpeg".equalsIgnoreCase(mime)) ext = ".jpg";
            else if ("image/webp".equalsIgnoreCase(mime)) ext = ".webp";
            else if ("image/gif".equalsIgnoreCase(mime)) ext = ".gif";
            else if ("image/avif".equalsIgnoreCase(mime)) ext = ".avif";
            File outFile = new File(getCacheDir(), "iris-profile-upload" + ext);
            byte[] buf = new byte[16384];
            int total = 0;
            try (FileOutputStream out = new FileOutputStream(outFile)) {
                int n;
                while ((n = in.read(buf)) > 0) {
                    total += n;
                    if (total > MAX_PROFILE_IMAGE_BYTES) {
                        out.close();
                        outFile.delete();
                        ui.toast("Image must be 10 MB or smaller.");
                        return;
                    }
                    out.write(buf, 0, n);
                }
            }
            if (total == 0) {
                outFile.delete();
                ui.toast("Selected image file is empty.");
                return;
            }
            pickedProfileImagePath = outFile.getAbsolutePath();
            String last = uri.getLastPathSegment();
            pickedProfileImageName = (last != null && !last.trim().isEmpty()) ? last.trim() : ("photo" + ext);
            if (overlay != null) overlay.render();
        } catch (Exception e) {
            ui.toast("Could not load selected image.");
        }
    }

    // All network transitions originate in an explicit user action. The player
    // stays on the game thread, including when a solo game is paused.
    void host(String action, int limit) {
        if (changingSession || !running || overlay == null) return;
        changingSession = true;
        synchronized (clock) {
            hostCommand = action;
            hostLimit = limit;
            clock.notifyAll();
        }
    }
    void createWorld() {
        if (!changingSession) restartWithMode("world");
    }
    boolean join(String value) {
        if (changingSession || value.isEmpty()) return false;
        try {
            String token = Imports.request(this, "invite", id + "\n" + value).getString("token");
            restartWithMode(token);
            return true;
        } catch (Exception e) { return false; }
    }
    void playSolo() {
        if (changingSession) return;
        if (session.optBoolean("hosting") && !world()) host("solo",2);
        else restartWithMode("solo");
    }
    private void refresh(JSONObject info) {
        if (isDestroyed() || isFinishing() || !running) return;
        // An avatar arriving mid-drag must not rebuild the max-player slider.
        boolean profilesOnly = session.optBoolean("connected") && info.optBoolean("connected") &&
            session.optInt("maxPlayers") == info.optInt("maxPlayers") &&
            session.optInt("players") == info.optInt("players") &&
            session.optBoolean("listed") == info.optBoolean("listed") &&
            session.optBoolean("hosting") == info.optBoolean("hosting") &&
            session.optString("invite").equals(info.optString("invite")) &&
            session.optString("roster").equals(info.optString("roster"));
        int previous = session.optInt("players", 1);
        boolean connected = session.optBoolean("connected");
        session = info;
        updateMulticast();
        if (profilesOnly) {
            if (overlay != null) overlay.updatePlayers(info);
            return;
        }
        if (info.optBoolean("connected")) {
            Friends.playedWith(info.optJSONArray("roster"));
            long now = SystemClock.elapsedRealtime();
            if (connected && info.optInt("players",1) > previous && now - lastJoin >= 6000 &&
                    GameOverlay.prefs(this).getBoolean("joinAlerts",true)) {
                lastJoin = now;
                notice("A player joined   ·   " + info.optInt("players") + " players",null);
            }
        }
        if (overlay != null) overlay.render();
    }

    @Override public boolean dispatchKeyEvent(KeyEvent event) {
        int key = event.getKeyCode();
        boolean toggle = key == KeyEvent.KEYCODE_BUTTON_START || key == KeyEvent.KEYCODE_MENU ||
            (key == KeyEvent.KEYCODE_TAB && event.isShiftPressed());
        boolean close = menu && (key == KeyEvent.KEYCODE_ESCAPE || key == KeyEvent.KEYCODE_BUTTON_B);
        if (toggle || close) {
            if (event.getAction() == KeyEvent.ACTION_DOWN && event.getRepeatCount() == 0) menu();
            return true;
        }
        return super.dispatchKeyEvent(event);
    }
    @Override public boolean onKeyDown(int key, KeyEvent event) {
        if (menu || pinned || event.getRepeatCount() != 0) return super.onKeyDown(key,event);
        if (online() && key == KeyEvent.KEYCODE_T && !event.isShiftPressed() && !event.isCtrlPressed() && !event.isAltPressed()) {
            showOverlay(GameOverlay.Page.CHAT);
            return true;
        }
        if (online() && key == KeyEvent.KEYCODE_V && voice != null && voice.isCapturing()
                && !"open".equals(GameOverlay.prefs(this).getString("micMode", "ptt"))) {
            voice.setPttHeld(true);
            return true;
        }
        return controls.key(key,true) || super.onKeyDown(key,event);
    }
    @Override public boolean onKeyUp(int key, KeyEvent event) {
        if (key == KeyEvent.KEYCODE_V && voice != null) voice.setPttHeld(false);
        if (menu || pinned) return super.onKeyUp(key,event);
        return controls.key(key,false) || super.onKeyUp(key,event);
    }
    @Override public boolean onGenericMotionEvent(MotionEvent event) {
        if (!menu && !pinned && event.isFromSource(InputDevice.SOURCE_JOYSTICK)) {
            controls.joystick(event); return true;
        }
        return super.onGenericMotionEvent(event);
    }

    @Override public void surfaceCreated(SurfaceHolder holder) {
        running = true;
        session = new JSONObject();
        updateMulticast();
        Surface surface = holder.getSurface();
        worker = new Thread(null, () -> gameLoop(surface), "Iris Game", GAME_STACK_BYTES);
        worker.start();
    }
    @Override public void surfaceChanged(SurfaceHolder holder, int format, int w, int h) {
        synchronized (clock) { width = w; height = h; }
    }
    @Override public void surfaceDestroyed(SurfaceHolder holder) {
        synchronized (clock) {
            running = false;
            pending = 0;
            width = height = 0;
            clock.notifyAll();
        }
        updateMulticast();
        // Do not return this Surface to Android until its renderer has dropped.
        boolean interrupted = false;
        while (worker != null && worker.isAlive()) {
            try { worker.join(); } catch (InterruptedException e) { interrupted = true; }
        }
        if (interrupted) Thread.currentThread().interrupt();
        worker = null;
        hostCommand = null;
        changingSession = false;
    }
    @Override public void doFrame(long nanos) {
        if (running && !paused) synchronized (clock) {
            // At most one frame waiting. Never enqueue a backlog behind a slow game.
            pending = nanos;
            clock.notifyAll();
        }
        if (!paused) Choreographer.getInstance().postFrameCallback(this);
    }
    private void failed(String reason) {
        runOnUiThread(() -> {
            if (isDestroyed() || isFinishing()) return;
            ui.toast(reason);
            finish();
        });
    }
    private void restartWithMode(String nextMode) {
        Intent next = new Intent(getIntent());
        next.putExtra("mode", nextMode);
        startActivity(next);
        finish();
    }
    private String safeReason(Throwable e) {
        String raw = e.getMessage();
        if (raw == null || raw.trim().isEmpty()) {
            return "The game stopped. Check the game files or connection and try again.";
        }
        return raw.trim();
    }
    private static String failedPeer(String value) {
        if (value == null || !value.startsWith("#join=")) return null;
        String body = value.substring(6);
        return body.length() >= 66 ? body.substring(0, 44) : null;
    }

    private Lan multicast;
    private void updateMulticast() {
        boolean joining = mode != null && mode.startsWith("#join=") && !session.optBoolean("connected");
        boolean needed = foreground && running && (session.optBoolean("hosting") || joining);
        if (needed && multicast == null) {
            multicast = new Lan(this);
        } else if (!needed && multicast != null) {
            multicast.close();
            multicast = null;
        }
    }

    private boolean loadingSessions;
    void loadSessions(LinearLayout box, Runnable beforeJoin) {
        if (loadingSessions) {
            ui.toast("A session check is in progress.");
            return;
        }
        loadingSessions = true;
        box.removeAllViews();
        box.addView(ui.label("Looking for open sessions…", 13, DIM, false), MATCH, WRAP);
        String excluded = failedPeer(mode);
        new Thread(() -> {
            ArrayList<JSONObject> found = new ArrayList<>();
            boolean failed = false;
            try {
                JSONArray items = Imports.request(this, "resolve", "#/activity").optJSONArray("activity");
                long now = System.currentTimeMillis() / 1000L;
                if (items != null) {
                    for (int i = 0; i < items.length() && found.size() < 4; i++) {
                        JSONObject item = items.optJSONObject(i);
                        if (item == null || !"session".equals(item.optString("kind"))) continue;
                        if (item.optLong("expires", 0) <= now) continue;
                        if (!title.equalsIgnoreCase(item.optString("title"))) continue;
                        String url = item.optString("url");
                        if (!url.startsWith("https://games.iris.to/")) continue;
                        if (excluded != null && (url.contains("#join=" + excluded) || url.contains("join=" + excluded))) continue;
                        try {
                            // Validate both the session code and the game route in the shared parser.
                            String token = Imports.request(this, "invite", id + "\n" + url).getString("token");
                            found.add(item.put("token", token));
                        } catch (Exception invalidInvite) { /* Another title can share the same name. */ }
                    }
                }
            } catch (Exception e) { failed = true; }
            boolean offline = failed;
            runOnUiThread(() -> {
                loadingSessions = false;
                if (isDestroyed() || isFinishing() || !box.isAttachedToWindow()) return;
                box.removeAllViews();
                if (found.isEmpty()) {
                    box.addView(ui.label(offline ? "Couldn’t load open sessions." :
                        "No open sessions right now.", 13, DIM, false), MATCH, WRAP);
                    return;
                }
                for (JSONObject item : found) {
                    String host = visible(item.optString("host").trim(), "Player");
                    if (host.isEmpty()) host = "Guest";
                    LinearLayout row = ui.box(true);
                    android.graphics.Bitmap bmp = null;
                    String encodedAvatar = item.optString("hostAvatar");
                    if (!encodedAvatar.isEmpty()) {
                        try {
                            byte[] png = android.util.Base64.decode(encodedAvatar, android.util.Base64.DEFAULT);
                            bmp = android.graphics.BitmapFactory.decodeByteArray(png, 0, png.length);
                        } catch (Exception ignored) { }
                    }
                    if (bmp != null) {
                        ImageView photo = new ImageView(this);
                        photo.setImageBitmap(bmp);
                        photo.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
                        row.addView(photo, ui.dp(30), ui.dp(30));
                    } else {
                        TextView avatar = ui.label(host.substring(0, host.offsetByCodePoints(0, 1)), 14, MINT, true);
                        avatar.setGravity(Gravity.CENTER);
                        avatar.setBackground(ui.background(CARD, 16));
                        avatar.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
                        row.addView(avatar, ui.dp(30), ui.dp(30));
                    }
                    ui.gap(row, 8);
                    String badge = item.optString("hostBadge");
                    String label = "Join " + host + (badge.isEmpty() ? "" : " ✓") + "  ·  " + item.optString("detail");
                    Button join = ui.button(label, false, () -> {
                        if (changingSession) return;
                        if (item.optLong("expires") <= System.currentTimeMillis()/1000L) {
                            ui.toast("That session expired.");
                            return;
                        }
                        if (beforeJoin != null) beforeJoin.run();
                        restartWithMode(item.optString("token"));
                    });
                    if (!badge.isEmpty()) {
                        join.setContentDescription("Join " + host + ", " + badge + ", " + item.optString("detail"));
                    }
                    row.addView(join, new LinearLayout.LayoutParams(0, WRAP, 1));
                    box.addView(row, MATCH, WRAP);
                    ui.gap(box, 6);
                }
            });
        }, "Iris Open Sessions").start();
    }
    private void sessionFailed(String reason) {
        runOnUiThread(() -> {
            if (isDestroyed() || isFinishing()) return;
            menu = true;
            updatePacing();
            controls.reset();
            boolean multiplayer = getIntent().getBooleanExtra("multiplayer", false);
            LinearLayout box = ui.box(false);
            box.setPadding(ui.dp(20), ui.dp(14), ui.dp(20), ui.dp(16));
            box.addView(ui.label(reason, 15, DIM, false), MATCH, WRAP);
            ui.gap(box, 12);
            LinearLayout sessionsBox = ui.box(false);
            if (multiplayer) {
                box.addView(sessionsBox, MATCH, WRAP);
                ui.gap(box, 12);
            }
            AlertDialog dialog = new AlertDialog.Builder(this)
                .setTitle(title != null ? title : "Iris Games")
                .setView(box)
                .setOnCancelListener(d -> finish())
                .create();
            if (multiplayer) {
                boolean listed = getIntent().getBooleanExtra("listedGame",false);
                box.addView(ui.button(listed ? "Host open game" : "Host privately", true, () -> {
                    dialog.dismiss();
                    restartWithMode(listed ? "host-open" : "host");
                }), MATCH, WRAP);
                ui.gap(box, 8);
            }
            box.addView(ui.button("Try again", !multiplayer, () -> { dialog.dismiss(); restartWithMode(mode); }), MATCH, WRAP);
            ui.gap(box, 8);
            box.addView(ui.button("Play solo", false, () -> { dialog.dismiss(); restartWithMode("solo"); }), MATCH, WRAP);
            ui.gap(box, 8);
            box.addView(ui.button("Back to library", false, () -> { dialog.dismiss(); leaveToLibrary(); }), MATCH, WRAP);
            dialog.show();
            if (multiplayer) loadSessions(sessionsBox,dialog::dismiss);
        });
    }
    private void gameLoop(Surface surface) {
        long handle = 0;
        android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_DISPLAY);
        try (Sound sound = new Sound()) {
            handle = Native.open(surface,getFilesDir().getAbsolutePath(),id,mode);
            if (mode.isEmpty()) {
                byte[] initialBytes = Native.status(handle, false);
                String initial = initialBytes != null ? new String(initialBytes, StandardCharsets.UTF_8).trim() : "";
                if (initial.startsWith("{")) {
                    JSONObject initialInfo = new JSONObject(initial);
                    if (initialInfo.optBoolean("hosting")) {
                        mode = "host";
                        runOnUiThread(() -> {
                            refresh(initialInfo);
                            syncVoice();
                            updateHudOverlays();
                            updatePacing();
                        });
                    }
                }
            }
            long previous = 0, lastStatus = 0;
            long lastChatSeq = 0;
            int[] voiceMeta = new int[3];
            byte[] voiceBuf = new byte[Voice.MAX_VOICE_BYTES];
            boolean ready = false;
            boolean reportedSlow = false;
            String previousStatus = null;
            while (running) {
                long time;
                int w,h,limit;
                String command;
                String chatToSend;
                synchronized (clock) {
                    boolean waitedPaused = paused;
                    if (paused) Native.setPaused(handle, true);
                    while (running && hostCommand == null && pendingChatText == null
                            && (pending == 0 || paused || width < 1 || height < 1)) {
                        if (paused) {
                            waitedPaused = true;
                            Native.setPaused(handle, true);
                        }
                        clock.wait();
                    }
                    if (!running) break;
                    if (waitedPaused) {
                        Native.setPaused(handle, false);
                        previous = 0;
                    }
                    command = hostCommand;
                    hostCommand = null;
                    chatToSend = pendingChatText;
                    pendingChatText = null;
                    limit = hostLimit;
                    time = pending;
                    pending = 0;
                    w = width;
                    h = height;
                }
                if (chatToSend != null && online()) {
                    Native.sendChat(handle, chatToSend, "");
                    byte[] rawChat = Native.chatMessages(handle);
                    if (rawChat != null) {
                        JSONObject snap = new JSONObject(new String(rawChat, StandardCharsets.UTF_8));
                        long seq = snap.optLong("seq", lastChatSeq);
                        JSONArray msgs = snap.optJSONArray("messages");
                        if (msgs != null) {
                            lastChatSeq = seq;
                            runOnUiThread(() -> refreshChat(seq, msgs));
                        }
                    }
                    if (time == 0) continue;
                }
                if (command != null) {
                    try {
                        Native.host(handle,command,limit);
                        if ("solo".equals(command)) {
                            runOnUiThread(() -> restartWithMode("solo"));
                            continue;
                        }
                        mode = "stop".equals(command) ? "" : "host";
                        lastStatus = 0;
                        lastChatSeq = 0;
                        previousStatus = null;
                        runOnUiThread(() -> {
                            changingSession = false;
                            if (!online()) {
                                chatMessages = new JSONArray();
                                chatSeq = 0;
                                chatUnread = 0;
                                refresh(new JSONObject());
                            }
                            syncVoice();
                            updateHudOverlays();
                            updatePacing();
                        });
                    } catch (RuntimeException e) {
                        runOnUiThread(() -> {
                            changingSession = false;
                            notice(visible(safeReason(e),"Couldn’t change session settings."),null);
                        });
                    }
                    continue;
                }
                float dt = previous == 0 ? 16.67f : Math.min(100f,(time-previous)/1e6f);
                previous = time;
                controls.snapshot(w,h,time,menu || pinned,sensitivity);
                int flags = Native.frame(handle,controls.packet,dt,w,h,ui.density);
                boolean slow = Native.busyMs(handle) >= 4000;
                if (slow != reportedSlow) {
                    reportedSlow = slow;
                    runOnUiThread(() -> {
                        if (isDestroyed() || isFinishing() || slowBanner == null) return;
                        if (!slow) {
                            slowSnoozeUntil = 0;
                            slowBanner.setVisibility(View.GONE);
                        } else if (SystemClock.elapsedRealtime() >= slowSnoozeUntil && !menu) {
                            slowBanner.setVisibility(View.VISIBLE);
                        }
                    });
                } else if (slow && slowSnoozeUntil != 0 && SystemClock.elapsedRealtime() >= slowSnoozeUntil) {
                    runOnUiThread(() -> {
                        if (!isDestroyed() && !isFinishing() && slowBanner != null && !menu) {
                            slowSnoozeUntil = 0;
                            slowBanner.setVisibility(View.VISIBLE);
                        }
                    });
                }
                sound.fill(handle,(flags & 2) != 0,muted || pinned);
                if (online() && voice != null) {
                    Voice.OutPacket outPkt;
                    int sent = 0;
                    while (sent < 8 && (outPkt = voice.pollOutbound()) != null) {
                        Native.sendVoice(handle, outPkt.opus, outPkt.opus.length, outPkt.seq, outPkt.tsMs);
                        sent++;
                    }
                    int popped = 0;
                    while (popped < 16) {
                        int n = Native.popVoice(handle, voiceMeta, voiceBuf);
                        if (n <= 0) break;
                        byte[] copy = new byte[n];
                        System.arraycopy(voiceBuf, 0, copy, 0, n);
                        voice.receivePacket(voiceMeta[0], voiceMeta[1], copy);
                        popped++;
                    }
                }
                if (!ready && (flags & 1) != 0) {
                    ready = true;
                    runOnUiThread(() -> {
                        status.setVisibility(View.GONE);
                        controls.setContentDescription("Playing " + title);
                        updateHudOverlays();
                    });
                }
                if ((flags & 16) != 0 && foreground && !menu) {
                    clearAutostartOnClose = true;
                    running = false;
                    runOnUiThread(() -> {
                        if (!isDestroyed() && !isFinishing()) finish();
                    });
                    break;
                }
                if ((flags & 8) != 0 && !menu && foreground &&
                        getIntent().getBooleanExtra("multiplayer",false))
                    runOnUiThread(() -> showOverlay(GameOverlay.Page.MULTIPLAYER));
                if (time - lastStatus >= (online() ? 300000000L : 500000000L)) {
                    lastStatus = time;
                    byte[] statusBytes = Native.status(handle, online() && foreground && showingPlayers && !pinned);
                    String next = statusBytes != null ? new String(statusBytes, StandardCharsets.UTF_8) : "null";
                    if (!next.equals(previousStatus)) {
                        previousStatus = next;
                        if (next.startsWith("{")) {
                            JSONObject info = new JSONObject(next);
                            final JSONObject nextUpdate = info.optJSONObject("gameUpdate");
                            runOnUiThread(() -> syncGameUpdate(nextUpdate));
                            if (online() && info.has("connected")) {
                                long remoteChatSeq = info.optLong("chatSeq", 0);
                                if (remoteChatSeq != lastChatSeq) {
                                    byte[] rawChat = Native.chatMessages(handle);
                                    if (rawChat != null) {
                                        JSONObject snap = new JSONObject(new String(rawChat, StandardCharsets.UTF_8));
                                        long seq = snap.optLong("seq", remoteChatSeq);
                                        JSONArray msgs = snap.optJSONArray("messages");
                                        if (msgs != null) {
                                            lastChatSeq = seq;
                                            runOnUiThread(() -> refreshChat(seq, msgs));
                                        }
                                    }
                                }
                                runOnUiThread(() -> refresh(info));
                            }
                        } else {
                            runOnUiThread(() -> syncGameUpdate(null));
                        }
                    }
                    if (online() && !ready) runOnUiThread(() -> status.setText("Connecting to players…"));
                }
            }
        } catch (Exception | LinkageError e) {
            if (mode != null && mode.startsWith("#join=")
                    && "Host restarted. Reconnecting…".equals(safeReason(e))) {
                final String rejoinMode = mode;
                runOnUiThread(() -> {
                    if (!isDestroyed() && !isFinishing()) restartWithMode(rejoinMode);
                });
            } else if (mode != null && (mode.startsWith("#join=") || mode.startsWith("#world="))) {
                sessionFailed(safeReason(e));
            } else {
                failed("The game stopped. Check the game files or connection and try again.");
            }
        } finally {
            if (handle != 0) {
                if (clearAutostartOnClose) {
                    try { Native.host(handle, "deactivate", 0); }
                    catch (RuntimeException ignored) {}
                }
                try { Native.close(handle); }
                catch (RuntimeException e) { failed("Couldn’t save this game."); }
            }
        }
    }
}
