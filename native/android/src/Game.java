package to.iris.games;

import android.app.*;
import android.content.*;
import android.os.*;
import android.view.*;
import android.widget.*;
import java.nio.charset.StandardCharsets;
import org.json.*;
import static to.iris.games.Ui.*;

public final class Game extends Activity implements SurfaceHolder.Callback, Choreographer.FrameCallback {
    private Ui ui;
    private Controls controls;
    private TextView status;
    private String title, mode, id;
    private volatile String invite;
    // ART’s default Java thread stack is too small for the native interpreter
    // and shader compiler on larger 3D games. Reserve space on this thread only.
    private static final long GAME_STACK_BYTES = 8L << 20;
    private Thread worker;
    private final Object clock = new Object();
    private volatile boolean running, paused, muted;
    private int width, height;
    private long pending;
    private volatile boolean menu, foreground;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        ui = new Ui(this);
        title = getIntent().getStringExtra("title");
        mode = getIntent().getStringExtra("mode");
        id = getIntent().getStringExtra("id");
        muted = getPreferences(MODE_PRIVATE).getBoolean("mute",false);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(BG);
        SurfaceView surface = new SurfaceView(this);
        surface.getHolder().addCallback(this);
        root.addView(surface,MATCH,MATCH);
        controls = new Controls(
            this,
            getIntent().getStringExtra("touch"),
            getIntent().getBooleanExtra("multiplayer", false),
            ui.density);
        root.addView(controls,MATCH,MATCH);
        status = ui.label("Starting " + title + "…",16,WHITE,true);
        status.setGravity(Gravity.CENTER);
        root.addView(status,new FrameLayout.LayoutParams(MATCH,WRAP,Gravity.CENTER));
        Button button = ui.button("⋯",false,this::menu);
        button.setContentDescription("Game menu");
        FrameLayout.LayoutParams position = new FrameLayout.LayoutParams(ui.dp(48),ui.dp(46),Gravity.END|Gravity.TOP);
        position.topMargin = position.rightMargin = ui.dp(14);
        root.addView(button,position);
        setContentView(root);
        if (Build.VERSION.SDK_INT >= 33)
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(0,this::menu);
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
    @Override public void onBackPressed() { menu(); }
    @Override public void onResume() {
        super.onResume();
        fullscreen();
        foreground = true;
        updatePacing();
    }
    private void updatePacing() {
        paused = !foreground || (menu && mode.isEmpty());
        Choreographer.getInstance().removeFrameCallback(this);
        if (!paused) Choreographer.getInstance().postFrameCallback(this);
    }
    @Override public void onPause() {
        foreground = false;
        updatePacing();
        controls.reset();
        super.onPause();
    }
    private void menu() {
        if (menu || isFinishing() || isDestroyed()) return;
        menu = true;
        updatePacing();
        controls.reset();
        String audio = muted ? "Turn sound on" : "Mute sound";
        String[] actions = invite == null ? new String[]{"Resume",audio,"Exit game"} :
            new String[]{"Resume",audio,"Exit game","Copy invite"};
        AlertDialog dialog = new AlertDialog.Builder(this).setTitle(title).setItems(actions,(d,i) -> {
            if (i == 1) {
                muted = !muted;
                getPreferences(MODE_PRIVATE).edit().putBoolean("mute",muted).apply();
            } else if (i == 2) finish();
            else if (i == 3 && invite != null) {
                ClipData clip = ClipData.newPlainText("Iris Games invite",invite);
                PersistableBundle extras = new PersistableBundle();
                extras.putBoolean("android.content.extra.IS_SENSITIVE", true);
                clip.getDescription().setExtras(extras);
                getSystemService(ClipboardManager.class).setPrimaryClip(clip);
                ui.toast("Invite copied. Share it only with people you trust.");
            }
        }).create();
        dialog.setOnDismissListener(d -> {
            menu = false;
            updatePacing();
            if (foreground && !isFinishing()) fullscreen();
        });
        dialog.show();
    }
    @Override public boolean onKeyDown(int key, KeyEvent event) {
        if (key == KeyEvent.KEYCODE_BUTTON_START || key == KeyEvent.KEYCODE_MENU) { menu(); return true; }
        return controls.key(key,true) || super.onKeyDown(key,event);
    }
    @Override public boolean onKeyUp(int key, KeyEvent event) {
        return controls.key(key,false) || super.onKeyUp(key,event);
    }
    @Override public boolean onGenericMotionEvent(MotionEvent event) {
        if (event.isFromSource(InputDevice.SOURCE_JOYSTICK)) {
            controls.joystick(event); return true;
        }
        return super.onGenericMotionEvent(event);
    }

    @Override public void surfaceCreated(SurfaceHolder holder) {
        running = true;
        invite = null;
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
    private void gameLoop(Surface surface) {
        long handle = 0;
        try (Sound sound = new Sound()) {
            handle = Native.open(surface,getFilesDir().getAbsolutePath(),id,mode);
            long previous = 0, lastStatus = 0;
            boolean ready = false;
            while (running) {
                long time;
                int w,h;
                synchronized (clock) {
                    while (running && (pending == 0 || paused || width < 1 || height < 1)) clock.wait();
                    if (!running) break;
                    time = pending;
                    pending = 0;
                    w = width;
                    h = height;
                }
                float dt = previous == 0 ? 16.67f : Math.min(100f,(time-previous)/1e6f);
                previous = time;
                controls.snapshot(w,h,time);
                int flags = Native.frame(handle,controls.packet,dt,w,h,ui.density);
                sound.fill(handle,(flags & 2) != 0,muted);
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
                if ((flags & 8) != 0) runOnUiThread(this::menu);
                if (!mode.isEmpty() && time-lastStatus >= 500000000L) {
                    lastStatus = time;
                    JSONObject info = new JSONObject(new String(Native.status(handle),StandardCharsets.UTF_8));
                    invite = info.optString("invite",null);
                    if (!ready) runOnUiThread(() -> status.setText("Connecting to players…"));
                }
            }
        } catch (Exception | LinkageError e) {
            failed("The game stopped. Check the game files or connection and try again.");
        } finally {
            if (handle != 0) {
                try { Native.close(handle); }
                catch (RuntimeException e) { failed("Couldn’t save this game."); }
            }
        }
    }
}
