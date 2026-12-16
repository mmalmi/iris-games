package to.iris.games;

import android.app.*;
import android.content.*;
import android.content.res.Configuration;
import android.view.inputmethod.InputMethodManager;
import android.os.*;
import android.view.*;
import android.widget.*;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import org.json.*;
import static to.iris.games.Ui.*;

public final class Game extends Activity implements SurfaceHolder.Callback, Choreographer.FrameCallback {
    private Ui ui;
    private Controls controls;
    private TextView status;
    private String title, id;
    private volatile String mode;
    private FrameLayout root;
    private Button menuButton;
    private GameOverlay overlay;
    private TextView banner;
    private Runnable pendingMessage;
    private long lastJoin;
    private String hostCommand;
    private int hostLimit;
    private boolean changingSession;
    JSONObject session = new JSONObject();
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
        updatePacing();
    }
    private void updatePacing() {
        paused = (!foreground && !pinned) || (menu && !online());
        Choreographer.getInstance().removeFrameCallback(this);
        if (!paused) Choreographer.getInstance().postFrameCallback(this);
    }
    @Override public void onPause() {
        foreground = false;
        updatePacing();
        controls.reset();
        super.onPause();
    }
    String gameTitle() { return title; }
    boolean online() { return !mode.isEmpty(); }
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
    void disconnect() {
        if (changingSession) return;
        if (session.optBoolean("hosting")) host("stop",2);
        else restartWithMode("");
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
        return controls.key(key,true) || super.onKeyDown(key,event);
    }
    @Override public boolean onKeyUp(int key, KeyEvent event) {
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
                    String host = visible(item.optString("host"),"Player");
                    String label = "Join " + host + "  ·  " + item.optString("detail");
                    box.addView(ui.button(label, false, () -> {
                        if (changingSession) return;
                        if (item.optLong("expires") <= System.currentTimeMillis()/1000L) {
                            ui.toast("That session expired.");
                            return;
                        }
                        if (beforeJoin != null) beforeJoin.run();
                        restartWithMode(item.optString("token"));
                    }), MATCH, WRAP);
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
            box.addView(ui.button("Play solo", false, () -> { dialog.dismiss(); restartWithMode(""); }), MATCH, WRAP);
            ui.gap(box, 8);
            box.addView(ui.button("Back to library", false, () -> { dialog.dismiss(); finish(); }), MATCH, WRAP);
            dialog.show();
            if (multiplayer) loadSessions(sessionsBox,dialog::dismiss);
        });
    }
    private void gameLoop(Surface surface) {
        long handle = 0;
        try (Sound sound = new Sound()) {
            handle = Native.open(surface,getFilesDir().getAbsolutePath(),id,mode);
            long previous = 0, lastStatus = 0;
            boolean ready = false;
            String previousStatus = null;
            while (running) {
                long time;
                int w,h,limit;
                String command;
                synchronized (clock) {
                    while (running && hostCommand == null && (pending == 0 || paused || width < 1 || height < 1)) clock.wait();
                    if (!running) break;
                    command = hostCommand;
                    hostCommand = null;
                    limit = hostLimit;
                    time = pending;
                    pending = 0;
                    w = width;
                    h = height;
                }
                if (command != null) {
                    try {
                        Native.host(handle,command,limit);
                        mode = "stop".equals(command) ? "" : "host";
                        lastStatus = 0;
                        previousStatus = null;
                        runOnUiThread(() -> {
                            changingSession = false;
                            if (!online()) refresh(new JSONObject());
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
                sound.fill(handle,(flags & 2) != 0,muted || pinned);
                if (!ready && (flags & 1) != 0) {
                    ready = true;
                    runOnUiThread(() -> {
                        status.setVisibility(View.GONE);
                        controls.setContentDescription("Playing " + title);
                    });
                }
                if ((flags & 16) != 0 && foreground && !menu) {
                    running = false;
                    runOnUiThread(() -> {
                        if (!isDestroyed() && !isFinishing()) finish();
                    });
                    break;
                }
                if ((flags & 8) != 0 && !menu && foreground &&
                        getIntent().getBooleanExtra("multiplayer",false))
                    runOnUiThread(() -> showOverlay(GameOverlay.Page.MULTIPLAYER));
                if (!mode.isEmpty() && time-lastStatus >= 500000000L) {
                    lastStatus = time;
                    String next = new String(Native.status(handle, foreground && showingPlayers && !pinned),StandardCharsets.UTF_8);
                    if (!next.equals(previousStatus)) {
                        previousStatus = next;
                        JSONObject info = new JSONObject(next);
                        runOnUiThread(() -> refresh(info));
                    }
                    if (!ready) runOnUiThread(() -> status.setText("Connecting to players…"));
                }
            }
        } catch (Exception | LinkageError e) {
            if (mode != null && (mode.startsWith("#join=") || mode.startsWith("#world="))) {
                sessionFailed(safeReason(e));
            } else {
                failed("The game stopped. Check the game files or connection and try again.");
            }
        } finally {
            if (handle != 0) {
                try { Native.close(handle); }
                catch (RuntimeException e) { failed("Couldn’t save this game."); }
            }
        }
    }
}
