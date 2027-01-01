package to.iris.games;

import android.app.*;
import android.content.*;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.net.Uri;
import android.os.*;
import android.text.*;
import android.util.Base64;
import android.view.*;
import android.widget.*;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.Date;
import java.util.HashMap;
import java.util.Locale;
import java.io.*;
import java.util.concurrent.*;
import org.json.*;

import static to.iris.games.Ui.*;

public final class Library extends Activity {
    // Keep at most one network lookup. Local play remains available while it runs.
    private static final ExecutorService NETWORK = new ThreadPoolExecutor(0, 1, 15, TimeUnit.SECONDS,
        new SynchronousQueue<Runnable>());
    // Folder staging is private to this process and has a single writer.
    private static final ExecutorService LOCAL = new ThreadPoolExecutor(1, 1, 15, TimeUnit.SECONDS,
        new ArrayBlockingQueue<Runnable>(1));
    private static final class NavEntry {
        final boolean browse;
        final JSONObject data;
        String filter;
        int scrollY;
        NavEntry(boolean browse, JSONObject data, String filter) {
            this.browse = browse;
            this.data = data;
            this.filter = filter;
            this.scrollY = 0;
        }
    }
    private final ArrayList<View> cards = new ArrayList<>();
    private View featuredView;
    private int featuredIndex = 0;
    private final ArrayList<NavEntry> history = new ArrayList<>();
    private int historyIndex = -1;
    private JSONObject cachedStore;
    private JSONObject cachedLibrary;
    private final HashMap<String, JSONObject> cachedPages = new HashMap<>();
    private TextView noMatch;
    private String filter = "";
    private Ui ui;
    private LinearLayout list;
    private ScrollView scroll;
    private String starter;
    private int generation;
    private boolean store;
    private boolean checkAutostart;
    private int listingRefreshGen;
    private String lastListingRefreshPath = "";
    private long lastListingRefreshMs;
    private TextView singleListingTitle;
    private TextView singleListingMeta;
    private TextView singleListingDesc;
    private static final int PICK_FOLDER = 1;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        ui = new Ui(this);
        Friends.attach(this);
        scroll = new ScrollView(this);
        scroll.setBackgroundColor(BG);
        scroll.setClipToPadding(false);
        ui.safeArea(scroll, 4);
        list = ui.box(false);
        list.setPadding(ui.dp(16), ui.dp(14), ui.dp(16), ui.dp(24));
        scroll.addView(list, MATCH, WRAP);
        setContentView(scroll);
        if (Build.VERSION.SDK_INT >= 33)
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(0, this::back);
        boolean hasLink = state == null
            && Intent.ACTION_VIEW.equals(getIntent().getAction())
            && getIntent().getDataString() != null;
        checkAutostart = state == null && !hasLink;
        loadLibrary();
        if (state == null) handleLink(getIntent());
    }
    @Override protected void onResume() {
        super.onResume();
        if (historyIndex >= 0 && historyIndex < history.size()) {
            NavEntry cur = history.get(historyIndex);
            refreshVisibleListing(cur.browse, cur.data);
        }
    }
    private void stopListingWatch() {
        listingRefreshGen++;
    }
    private void syncListingWatch(boolean browse, JSONObject data) {
        refreshVisibleListing(browse, data);
    }
    private void refreshVisibleListing(boolean browse, JSONObject data) {
        String path = (browse && data != null) ? data.optString("path", "") : "";
        if (!path.contains("/")) {
            listingRefreshGen++;
            return;
        }
        long now = SystemClock.uptimeMillis();
        if (path.equals(lastListingRefreshPath) && now - lastListingRefreshMs < 1500L) {
            return;
        }
        lastListingRefreshPath = path;
        lastListingRefreshMs = now;
        listingRefreshGen++;
        final int gen = listingRefreshGen;
        new Thread(() -> {
            try {
                JSONObject fresh = Imports.request(this, "resolve", path);
                runOnUiThread(() -> {
                    if (gen != listingRefreshGen || isDestroyed() || isFinishing()) return;
                    JSONArray games = fresh.optJSONArray("games");
                    if (games != null && games.length() > 0) {
                        JSONObject item = games.optJSONObject(0);
                        if (item != null && path.equals(item.optString("path", ""))) {
                            JSONObject update = new JSONObject();
                            try {
                                update.put("path", path);
                                update.put("removed", false);
                                update.put("images", item.optJSONArray("images"));
                                update.put("cover", item.opt("cover"));
                                update.put("title", item.optString("title", ""));
                                update.put("objective", item.optString("objective", ""));
                                update.put("version", item.optString("version", ""));
                                update.put("updatedAt", item.optLong("updatedAt", 0L));
                                applyListingUpdate(update);
                            } catch (JSONException ignored) {}
                        }
                    } else if (games != null && games.length() == 0) {
                        JSONObject update = new JSONObject();
                        try {
                            update.put("path", path);
                            update.put("removed", true);
                            applyListingUpdate(update);
                        } catch (JSONException ignored) {}
                    }
                });
            } catch (Exception ignored) {}
        }, "Iris Listing Refresh").start();
    }
    private static boolean updateGamesArray(JSONObject container, JSONObject update) {
        if (container == null) return false;
        JSONArray games = container.optJSONArray("games");
        if (games == null) return false;
        String path = update.optString("path", "");
        boolean removed = update.optBoolean("removed", false);
        boolean changed = false;
        if (removed) {
            JSONArray next = new JSONArray();
            for (int i = 0; i < games.length(); i++) {
                JSONObject item = games.optJSONObject(i);
                if (item != null && path.equals(item.optString("path", ""))) {
                    changed = true;
                } else if (item != null) {
                    next.put(item);
                }
            }
            if (changed) {
                try {
                    container.put("games", next);
                    container.remove("featured");
                } catch (JSONException ignored) {}
            }
            return changed;
        }
        String nextTitle = update.optString("title", "");
        String nextObjective = update.optString("objective", "");
        String nextVersion = update.optString("version", "");
        long nextUpdatedAt = update.optLong("updatedAt", 0L);
        for (int i = 0; i < games.length(); i++) {
            JSONObject item = games.optJSONObject(i);
            if (item == null || !path.equals(item.optString("path", ""))) continue;
            long prevUpdatedAt = item.optLong("updatedAt", 0L);
            if (prevUpdatedAt > 0L && nextUpdatedAt > 0L && nextUpdatedAt < prevUpdatedAt) {
                continue;
            }
            try {
                if (update.has("images") && !update.optString("images").equals(item.optString("images"))) {
                    item.put("images", update.getJSONArray("images"));
                    item.put("cover", update.opt("cover"));
                    changed = true;
                }
                if (!nextTitle.isEmpty() && !nextTitle.equals(item.optString("title", ""))) {
                    item.put("title", nextTitle);
                    changed = true;
                }
                if (!nextObjective.equals(item.optString("objective", ""))) {
                    item.put("objective", nextObjective);
                    changed = true;
                }
                if (!nextVersion.isEmpty() && !nextVersion.equals(item.optString("version", ""))) {
                    item.put("version", nextVersion);
                    changed = true;
                }
                if (nextUpdatedAt > 0L && nextUpdatedAt != item.optLong("updatedAt", 0L)) {
                    item.put("updatedAt", nextUpdatedAt);
                    changed = true;
                }
            } catch (JSONException ignored) {}
        }
        return changed;
    }
    private void applyListingUpdate(JSONObject update) {
        String path = update.optString("path", "");
        if (path.isEmpty()) return;
        boolean removed = update.optBoolean("removed", false);
        NavEntry active = historyIndex >= 0 && historyIndex < history.size() ? history.get(historyIndex) : null;
        boolean refreshArt = active != null && path.equals(active.data.optString("path"))
            && update.has("images") && updateGamesArray(active.data, update);
        updateGamesArray(cachedStore, update);
        if (removed) {
            cachedPages.remove(path);
        }
        for (JSONObject page : cachedPages.values()) {
            updateGamesArray(page, update);
        }
        for (NavEntry entry : history) {
            updateGamesArray(entry.data, update);
        }
        if (historyIndex >= 0 && historyIndex < history.size()) {
            NavEntry cur = history.get(historyIndex);
            if (cur.browse && path.equals(cur.data.optString("path", ""))) {
                if (removed || refreshArt) {
                    renderEntry(cur);
                    return;
                }
                String nextTitle = update.optString("title", "");
                if (singleListingTitle != null && !nextTitle.isEmpty()) {
                    singleListingTitle.setText(Ui.visible(nextTitle, "Iris Game"));
                }
                if (singleListingMeta != null) {
                    String meta = formatReleaseMeta(update.optString("version", ""), update.optLong("updatedAt", 0L));
                    singleListingMeta.setText(meta);
                    singleListingMeta.setVisibility(meta.isEmpty() ? View.GONE : View.VISIBLE);
                }
                if (singleListingDesc != null) {
                    String desc = Ui.visible(update.optString("objective", ""), "");
                    singleListingDesc.setText(desc);
                    singleListingDesc.setVisibility(desc.isEmpty() ? View.GONE : View.VISIBLE);
                }
            }
        }
    }
    private boolean canGoBack() { return historyIndex > 0; }
    private boolean canGoForward() { return historyIndex >= 0 && historyIndex + 1 < history.size(); }
    private void saveCurrentNav() {
        if (historyIndex >= 0 && historyIndex < history.size()) {
            NavEntry cur = history.get(historyIndex);
            cur.filter = filter;
            cur.scrollY = scroll != null ? Math.max(0, scroll.getScrollY()) : 0;
        }
    }
    private void pushNav(boolean browse, JSONObject data) {
        saveCurrentNav();
        if (historyIndex >= 0 && historyIndex + 1 < history.size()) {
            history.subList(historyIndex + 1, history.size()).clear();
        }
        NavEntry entry = new NavEntry(browse, data, "");
        history.add(entry);
        if (history.size() > 40) history.remove(0);
        historyIndex = history.size() - 1;
        filter = "";
        renderEntry(entry);
    }
    private void renderEntry(NavEntry entry) {
        generation++;
        filter = entry.filter;
        try {
            renderList(entry.browse, entry.data);
            final int y = entry.scrollY;
            scroll.post(() -> scroll.scrollTo(0, y));
        } catch (Exception e) {
            error(entry.browse, "Couldn’t read this view.");
        }
    }
    private void goBack() {
        if (!canGoBack()) return;
        saveCurrentNav();
        historyIndex--;
        renderEntry(history.get(historyIndex));
    }
    private void goForward() {
        if (!canGoForward()) return;
        saveCurrentNav();
        historyIndex++;
        renderEntry(history.get(historyIndex));
    }
    private void back() {
        if (canGoBack()) goBack();
        else if (store) loadLibrary();
        else finish();
    }
    @Override public void onBackPressed() { back(); }
    @Override public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_FORWARD) {
            if (canGoForward()) { goForward(); return true; }
        }
        return super.onKeyDown(keyCode, event);
    }
    @Override public boolean dispatchGenericMotionEvent(MotionEvent event) {
        if (event.getActionMasked() == MotionEvent.ACTION_BUTTON_PRESS) {
            int btn = event.getActionButton();
            if (btn == MotionEvent.BUTTON_BACK) {
                if (canGoBack()) goBack();
                return true;
            }
            if (btn == MotionEvent.BUTTON_FORWARD) {
                if (canGoForward()) goForward();
                return true;
            }
        }
        return super.dispatchGenericMotionEvent(event);
    }
    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        handleLink(intent);
    }
    private void handleLink(Intent intent) {
        String link = intent.getDataString();
        if (!Intent.ACTION_VIEW.equals(intent.getAction()) || link == null) return;
        String prefix = "iris-games://open/";
        if (!link.startsWith(prefix) || link.length() > 1024 || link.length() == prefix.length()
            || link.startsWith(prefix + "/")) {
            ui.toast("This game link is invalid."); return;
        }
        // Never echo a link or its private invitation in a handoff dialog.
        new AlertDialog.Builder(this).setTitle("Open in Iris Games?")
            .setMessage("Fetch this game or publisher from the Iris Games network?")
            .setNegativeButton("Cancel",null).setPositiveButton("Open",(d,w) -> lookup(link)).show();
    }

    private void header(boolean browse) {
        store = browse;
        cards.clear();
        noMatch = null;
        list.removeAllViews();
        LinearLayout row = ui.box(true);
        LinearLayout brand = ui.box(true);
        brand.setClickable(true);
        brand.setContentDescription("Iris Games — Home");
        brand.setOnClickListener(v -> openLibrary());
        ImageView mark = new ImageView(this);
        mark.setImageDrawable(getApplicationInfo().loadIcon(getPackageManager()));
        brand.addView(mark, ui.dp(46), ui.dp(46));
        ui.gap(brand, 6);
        brand.addView(ui.label("Iris Games", 25, WHITE, true), new LinearLayout.LayoutParams(WRAP, WRAP));
        row.addView(brand, new LinearLayout.LayoutParams(0, WRAP, 1));
        if (canGoBack() || canGoForward()) {
            Button backBtn = ui.button("‹", false, this::goBack);
            backBtn.setEnabled(canGoBack());
            backBtn.setAlpha(canGoBack() ? 1f : 0.35f);
            backBtn.setContentDescription("Back");
            row.addView(backBtn);
            ui.gap(row, 4);
            Button fwdBtn = ui.button("›", false, this::goForward);
            fwdBtn.setEnabled(canGoForward());
            fwdBtn.setAlpha(canGoForward() ? 1f : 0.35f);
            fwdBtn.setContentDescription("Forward");
            row.addView(fwdBtn);
            ui.gap(row, 6);
        }
        row.addView(ui.button("Add game", false, this::add));
        list.addView(row, MATCH, WRAP);
        ui.gap(list, 12);
        row = ui.box(true);
        row.addView(ui.button("Library", !browse, this::openLibrary), new LinearLayout.LayoutParams(0, WRAP, 1));
        ui.gap(row, 8);
        row.addView(ui.button("Store", browse, this::openStore), new LinearLayout.LayoutParams(0, WRAP, 1));
        list.addView(row, MATCH, WRAP);
        ui.gap(list, 12);
        EditText search = new EditText(this);
        search.setHint("Search games");
        search.setSingleLine(true);
        search.setImeOptions(EditorInfo.IME_ACTION_GO | EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING);
        search.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        search.setFilters(new InputFilter[] { new InputFilter.LengthFilter(1024) });
        search.setTextColor(WHITE);
        search.setHintTextColor(DIM);
        search.setTextSize(16);
        search.setPadding(ui.dp(15),0,ui.dp(15),0);
        search.setBackground(ui.background(CARD,14));
        search.setText(filter);
        search.addTextChangedListener(new TextWatcher() {
            public void beforeTextChanged(CharSequence s,int start,int count,int after) {}
            public void onTextChanged(CharSequence s,int start,int before,int count) {}
            public void afterTextChanged(Editable s) { filter = s.toString(); filterCards(); }
        });
        search.setOnEditorActionListener((view,action,key) -> {
            if (action != EditorInfo.IME_ACTION_GO && (key == null || key.getKeyCode() != KeyEvent.KEYCODE_ENTER))
                return false;
            if (key != null && key.getAction() != KeyEvent.ACTION_DOWN) return true;
            String value = search.getText().toString().trim();
            getSystemService(InputMethodManager.class).hideSoftInputFromWindow(view.getWindowToken(),0);
            search.clearFocus();
            if (isAddress(value)) lookup(value);
            else filterCards();
            return true;
        });
        list.addView(search,MATCH,ui.dp(48));
        ui.gap(list, 14);
        scroll.scrollTo(0,0);
    }
    private static boolean isAddress(String value) {
        return value.startsWith("iris-games://open/") || value.startsWith("https://games.iris.to/")
            || value.startsWith("games.iris.to/") || value.startsWith("#/") || value.startsWith("?game=")
            || value.startsWith("?listing=") || value.startsWith("npub1") || value.startsWith("nhash1");
    }
    private void filterCards() {
        String query = filter.trim().toLowerCase(Locale.ROOT);
        if (featuredView != null) {
            featuredView.setVisibility(query.isEmpty() ? View.VISIBLE : View.GONE);
        }
        int matches = 0;
        for (View card : cards) {
            boolean show = ((String)card.getTag()).contains(query);
            card.setVisibility(show ? View.VISIBLE : View.GONE);
            if (show) matches++;
        }
        if (noMatch != null) noMatch.setVisibility(matches == 0 ? View.VISIBLE : View.GONE);
    }
    private void loading(boolean browse) {
        stopListingWatch();
        header(browse);
        ProgressBar spinner = new ProgressBar(this);
        list.addView(spinner, MATCH, ui.dp(36));
    }
    private void error(boolean browse, String message) {
        stopListingWatch();
        header(browse);
        list.addView(ui.label(message == null ? "Couldn’t open this game." : message, 17, WHITE, false));
        ui.gap(list, 14);
        list.addView(ui.button("Back to library", true, this::loadLibrary));
    }
    private void run(boolean browse, String failure, Callable<JSONObject> task) {
        int job = ++generation;
        filter = "";
        loading(browse);
        Runnable request = () -> {
            try {
                JSONObject result = task.call();
                runOnUiThread(() -> {
                    if (job != generation || isDestroyed() || isFinishing()) return;
                    try { content(browse, result); }
                    catch (Exception e) { error(browse, "Couldn’t read this game."); }
                });
            } catch (Exception | LinkageError e) {
                runOnUiThread(() -> {
                    if (job == generation && !isDestroyed() && !isFinishing()) error(browse, failure);
                });
            }
        };
        try {
            (browse ? NETWORK : LOCAL).execute(request);
        } catch (RejectedExecutionException busy) {
            error(browse, "A request is already in progress. Try again shortly.");
        }
    }
    private void openLibrary() {
        if (!store && historyIndex >= 0 && historyIndex < history.size() && !history.get(historyIndex).browse) {
            if (scroll != null) scroll.scrollTo(0, 0);
            return;
        }
        if (cachedLibrary != null) {
            pushNav(false, cachedLibrary);
            return;
        }
        loadLibrary();
    }
    private void refreshStoreInBackground() {
        final int job = generation;
        try {
            NETWORK.execute(() -> {
                try {
                    JSONObject fresh = Imports.request(this, "resolve", "");
                    JSONArray games = fresh.optJSONArray("games");
                    if (games == null || games.length() == 0) return;
                    runOnUiThread(() -> {
                        if (isDestroyed() || isFinishing()) return;
                        cachedStore = fresh;
                        for (NavEntry entry : history) {
                            if (entry.browse && entry.data.optString("path", "").isEmpty()) {
                                entry.data = fresh;
                            }
                        }
                        if (job == generation && store && historyIndex >= 0 && historyIndex < history.size()
                                && history.get(historyIndex).data == fresh) {
                            try { renderEntry(history.get(historyIndex)); } catch (Exception ignored) {}
                        }
                    });
                } catch (Exception | LinkageError ignored) {}
            });
        } catch (RejectedExecutionException ignored) {}
    }
    private void openStore() {
        if (cachedStore != null) {
            pushNav(true, cachedStore);
            return;
        }
        try {
            JSONObject disk = Imports.request(this, "resolve-cached", "");
            JSONArray games = disk.optJSONArray("games");
            if (games != null && games.length() > 0) {
                cachedStore = disk;
                pushNav(true, disk);
                refreshStoreInBackground();
                return;
            }
        } catch (Exception | LinkageError ignored) {}
        lookup("");
    }
    private void loadLibrary() {
        final boolean probeAutostart = checkAutostart;
        run(false, "Couldn’t open your library.", () -> {
            if (starter == null) starter = new Imports(this, null).install().getString("id");
            JSONObject data = Imports.request(this, "library", "");
            if (probeAutostart) {
                String autoId = Imports.request(this, "autostart", "").optString("id", "");
                if (!autoId.isEmpty()) data.put("autostartId", autoId);
            }
            return data;
        });
    }
    private void openListing(JSONObject item) {
        String path = item.optString("path");
        try {
            JSONObject page = new JSONObject().put("path", path).put("title", "Game details")
                .put("games", new JSONArray().put(item));
            pushNav(true, page);
        } catch (JSONException e) {
            lookup(path);
        }
    }

    private void lookup(String address) {
        if (address.length() > 1024) { ui.toast("Address too long"); return; }
        if (!address.isEmpty() && !address.endsWith("/play") && !address.contains("#")) {
            JSONObject cached = cachedPages.get(address);
            if (cached != null) {
                pushNav(true, cached);
                return;
            }
        }
        run(true, address.isEmpty() ? "Couldn’t load the store. Check your connection." :
            "Couldn’t open this game link. Check the link and try again.",
            () -> Imports.request(this, "resolve", address));
    }
    private void openDialog() {
        EditText text = new EditText(this);
        text.setInputType(android.text.InputType.TYPE_CLASS_TEXT | android.text.InputType.TYPE_TEXT_VARIATION_URI);
        text.setSingleLine(true);
        text.setFilters(new InputFilter[] { new InputFilter.LengthFilter(1024) });
        text.setHint("Paste a game or publisher link");
        text.setSelectAllOnFocus(true);
        new AlertDialog.Builder(this).setTitle("Open game link")
            .setMessage("Fetch this game or publisher from the Iris Games network?")
            .setView(text).setNegativeButton("Cancel", null)
            .setPositiveButton("Open", (d, w) -> {
                String query = text.getText().toString().trim();
                if (!query.isEmpty()) lookup(query);
            }).show();
    }
    private void add() {
        new AlertDialog.Builder(this).setTitle("Add game")
            .setItems(new String[]{"Open game link","Import game folder"}, (d, i) -> {
                if (i == 0) openDialog();
                else try {
                    startActivityForResult(new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE), PICK_FOLDER);
                } catch (ActivityNotFoundException e) { ui.toast("Folder picker not available"); }
            }).show();
    }
    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request != PICK_FOLDER || result != RESULT_OK || data == null || data.getData() == null) return;
        Uri folder = data.getData();
        if ("content".equals(folder.getScheme()))
            run(false, "Select a folder with a supported game and all its assets.",
                () -> new Imports(this, folder).install());
    }
    private void content(boolean browse, JSONObject data) throws Exception {
        if (data.has("id")) {
            cachedLibrary = null;
            if (historyIndex >= 0 && historyIndex < history.size() && history.get(historyIndex).browse) {
                renderEntry(history.get(historyIndex));
            } else {
                loadLibrary();
            }
            details(data);
            return;
        }
        if (!browse) cachedLibrary = data;
        else {
            String path = data.optString("path", "");
            if (path.isEmpty()) cachedStore = data;
            else {
                if (cachedPages.size() >= 40) cachedPages.clear();
                cachedPages.put(path, data);
            }
        }
        pushNav(browse, data);
        if (!browse && checkAutostart) {
            checkAutostart = false;
            String autoId = data.optString("autostartId", "");
            if (!autoId.isEmpty()) {
                JSONArray games = data.optJSONArray("games");
                if (games != null) {
                    for (int i = 0; i < games.length(); i++) {
                        JSONObject item = games.optJSONObject(i);
                        if (item != null && autoId.equals(item.optString("id"))) {
                            play(item, "");
                            break;
                        }
                    }
                }
            }
        }
    }
    private void renderList(boolean browse, JSONObject data) throws Exception {
        header(browse);
        featuredView = null;
        singleListingTitle = null;
        singleListingMeta = null;
        singleListingDesc = null;
        syncListingWatch(browse, data);
        JSONArray games = data.getJSONArray("games");
        if (games.length() == 0) {
            list.addView(ui.label("No games found. Check your connection or try a game link.", 16, DIM, false));
        }
        boolean storeRoot = browse && data.optString("path", "").isEmpty();
        if (storeRoot) {
            JSONArray featuredIdx = data.optJSONArray("featured");
            ArrayList<JSONObject> featuredGames = new ArrayList<>();
            if (featuredIdx != null) {
                for (int i = 0; i < featuredIdx.length(); i++) {
                    int idx = featuredIdx.optInt(i, -1);
                    if (idx >= 0 && idx < games.length()) {
                        JSONObject fg = games.optJSONObject(idx);
                        if (fg != null) featuredGames.add(fg);
                    }
                }
            }
            if (!featuredGames.isEmpty()) {
                featuredHero(featuredGames);
            }
        }
        boolean singleListing = browse && data.optString("path", "").contains("/");
        for (int i = 0; i < games.length(); i++) card(games.getJSONObject(i), singleListing);
        if (games.length() > 0) {
            noMatch = ui.label("No matching games",16,DIM,false);
            list.addView(noMatch);
            filterCards();
        }
        if (!browse) {
            list.addView(ui.label("Play offline or browse the store to find more games.", 14, DIM, false));
            ui.gap(list, 12);
            LinearLayout actions = ui.box(true);
            actions.addView(ui.button("Friends", false, () -> Friends.open(this)),
                new LinearLayout.LayoutParams(0, WRAP, 1));
            ui.gap(actions, 8);
            actions.addView(ui.button("Settings", false, this::settings),
                new LinearLayout.LayoutParams(0, WRAP, 1));
            list.addView(actions, MATCH, WRAP);
        }
    }
    private void settings() {
        LinearLayout box = ui.box(false);
        box.setPadding(ui.dp(22), ui.dp(8), ui.dp(22), 0);
        box.addView(GameOverlay.joinAlerts(ui), MATCH, WRAP);
        ui.gap(box, 12);
        box.addView(ui.button("Presence & messages", false, () -> Friends.open(this)), MATCH, WRAP);
        new AlertDialog.Builder(this).setTitle("Settings").setView(box)
            .setPositiveButton("Done", null)
            .setNeutralButton("About Iris Games", (d,w) -> about()).show();
    }
    private void about() {
        new AlertDialog.Builder(this).setTitle("Iris Games")
            .setMessage("Your games and solo saves stay on this device. The store uses public relays and peer connections. Multiplayer starts when you choose Host or Join.")
            .setPositiveButton("Close", null)
            .setNeutralButton("Licenses", (d,w) -> startActivity(new Intent(this, Notices.class))).show();
    }
    private static String formatReleaseMeta(String version, long updatedAt) {
        String ver = Ui.visible(version, "");
        String updated = formatUpdatedDate(updatedAt, System.currentTimeMillis() / 1000L);
        if (!ver.isEmpty() && !updated.isEmpty()) return "v" + ver + " · " + updated;
        if (!ver.isEmpty()) return "v" + ver;
        return updated;
    }
    private static String formatUpdatedDate(long unixSec, long nowSec) {
        if (unixSec <= 0) return "";
        long delta = nowSec - unixSec;
        if (delta >= -300 && delta < 60) return "Updated just now";
        if (delta >= 60 && delta < 3600) return "Updated " + (delta / 60) + "m ago";
        if (delta >= 3600 && delta < 86_400) return "Updated " + (delta / 3600) + "h ago";
        if (delta >= 86_400 && delta < 86_400L * 14) return "Updated " + (delta / 86_400) + "d ago";
        Date date = new Date(unixSec * 1000L);
        Calendar cal = Calendar.getInstance();
        cal.setTime(date);
        Calendar nowCal = Calendar.getInstance();
        nowCal.setTimeInMillis(nowSec * 1000L);
        String pattern = cal.get(Calendar.YEAR) == nowCal.get(Calendar.YEAR) ? "MMM d" : "MMM d, yyyy";
        return "Updated " + new SimpleDateFormat(pattern, Locale.getDefault()).format(date);
    }
    private void featuredHero(final ArrayList<JSONObject> featuredGames) {
        final int count = featuredGames.size();
        if (count == 0) return;
        featuredIndex = ((featuredIndex % count) + count) % count;

        LinearLayout hero = ui.box(false);
        hero.setBackground(ui.background(CARD, 22));
        int pad = ui.dp(16);
        hero.setPadding(pad, pad, pad, pad);

        LinearLayout topRow = ui.box(true);
        topRow.setGravity(Gravity.CENTER_VERTICAL);
        TextView badge = ui.label("★ FEATURED GAME", 12, MINT, true);
        topRow.addView(badge, new LinearLayout.LayoutParams(0, WRAP, 1));
        final TextView counter = ui.label(count > 1 ? ((featuredIndex + 1) + " / " + count) : "", 12, DIM, false);
        if (count > 1) {
            topRow.addView(counter);
            ui.gap(topRow, 8);
        }
        hero.addView(topRow, MATCH, WRAP);
        ui.gap(hero, 10);

        final ImageView cover = new ImageView(this);
        cover.setScaleType(ImageView.ScaleType.CENTER_CROP);
        cover.setBackground(ui.background(BG, 14));
        cover.setClipToOutline(true);
        hero.addView(cover, MATCH, ui.dp(168));
        ui.gap(hero, 12);

        final TextView titleView = ui.label("", 24, WHITE, true);
        titleView.setMaxLines(2);
        titleView.setEllipsize(TextUtils.TruncateAt.END);
        hero.addView(titleView);

        final TextView pubView = ui.label("", 14, MINT, false);
        hero.addView(pubView);
        ui.gap(hero, 6);

        final TextView descView = ui.label("", 15, DIM, false);
        descView.setMaxLines(3);
        descView.setEllipsize(TextUtils.TruncateAt.END);
        descView.setLineSpacing(0, 1.15f);
        hero.addView(descView);
        ui.gap(hero, 14);

        LinearLayout actions = ui.box(true);
        actions.setGravity(Gravity.CENTER_VERTICAL);
        final Button playBtn = ui.button("Play now", true, () -> {
            JSONObject cur = featuredGames.get(((featuredIndex % count) + count) % count);
            String path = cur.optString("path");
            if (!path.isEmpty()) lookup(path + "/play");
        });
        actions.addView(playBtn, new LinearLayout.LayoutParams(0, WRAP, 1));
        if (count > 1) {
            ui.gap(actions, 8);
            actions.addView(ui.button("‹", false, () -> {
                featuredIndex = (featuredIndex - 1 + count) % count;
                bindFeaturedHero(featuredGames, cover, titleView, pubView, descView, counter, playBtn);
            }));
            ui.gap(actions, 6);
            actions.addView(ui.button("›", false, () -> {
                featuredIndex = (featuredIndex + 1) % count;
                bindFeaturedHero(featuredGames, cover, titleView, pubView, descView, counter, playBtn);
            }));
        }
        hero.addView(actions, MATCH, WRAP);

        hero.setOnClickListener(v -> {
            JSONObject cur = featuredGames.get(((featuredIndex % count) + count) % count);
            String path = cur.optString("path");
            if (!path.isEmpty()) openListing(cur);
        });
        bindFeaturedHero(featuredGames, cover, titleView, pubView, descView, counter, playBtn);

        featuredView = hero;
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(MATCH, WRAP);
        params.bottomMargin = ui.dp(18);
        list.addView(hero, params);
    }

    private void bindFeaturedHero(
        ArrayList<JSONObject> featuredGames,
        ImageView cover,
        TextView titleView,
        TextView pubView,
        TextView descView,
        TextView counter,
        Button playBtn
    ) {
        int count = featuredGames.size();
        int idx = ((featuredIndex % count) + count) % count;
        JSONObject item = featuredGames.get(idx);
        String title = Ui.visible(item.optString("title"), "Iris Game");
        titleView.setText(title);
        pubView.setText(Ui.visible(item.optString("publisher"), "Publisher"));
        String desc = Ui.visible(item.optString("objective"), "");
        descView.setText(desc);
        descView.setVisibility(desc.isEmpty() ? View.GONE : View.VISIBLE);
        if (count > 1) counter.setText((idx + 1) + " / " + count);
        playBtn.setContentDescription("Play " + title);
        if (!item.isNull("cover")) {
            try {
                byte[] data = Base64.decode(item.getString("cover"), Base64.DEFAULT);
                cover.setImageBitmap(BitmapFactory.decodeByteArray(data, 0, data.length));
                cover.setVisibility(View.VISIBLE);
            } catch (Exception e) {
                cover.setVisibility(View.GONE);
            }
        } else {
            cover.setVisibility(View.GONE);
        }
    }

    private static final ExecutorService ARTWORK = new ThreadPoolExecutor(0, 1, 15, TimeUnit.SECONDS,
        new ArrayBlockingQueue<Runnable>(1), new ThreadPoolExecutor.DiscardOldestPolicy());

    private void screenshots(LinearLayout card, JSONObject item, Bitmap cover) {
        LinearLayout section = ui.box(false);
        card.addView(section, MATCH, WRAP);
        ui.gap(section, 16);
        section.addView(ui.label("Screenshots", 18, WHITE, true));
        ui.gap(section, 10);
        HorizontalScrollView scroll = new HorizontalScrollView(this);
        LinearLayout strip = ui.box(true);
        scroll.addView(strip);
        section.addView(scroll, MATCH, WRAP);
        ArrayList<Bitmap> initial = new ArrayList<>();
        if (cover != null) initial.add(cover);
        bindScreenshots(section, strip, initial);
        JSONArray urls = item.optJSONArray("images");
        if (urls == null || urls.length() == 0) return;
        ARTWORK.execute(() -> {
            try {
                JSONArray data = Imports.request(this, "gallery", urls.toString()).getJSONArray("screenshots");
                ArrayList<Bitmap> shots = new ArrayList<>();
                for (int i = 0; i < data.length(); i++) {
                    Bitmap shot = i == 0 ? cover : null;
                    if (!data.isNull(i)) {
                        byte[] bytes = Base64.decode(data.getString(i), Base64.DEFAULT);
                        shot = BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
                    }
                    if (shot != null) shots.add(shot);
                }
                runOnUiThread(() -> {
                    if (section.isAttachedToWindow() && !shots.isEmpty()) bindScreenshots(section, strip, shots);
                });
            } catch (Exception ignored) { /* Keep the cached cover offline. */ }
        });
    }

    private void bindScreenshots(View section, LinearLayout strip, ArrayList<Bitmap> shots) {
        strip.removeAllViews();
        section.setVisibility(shots.isEmpty() ? View.GONE : View.VISIBLE);
        for (int i = 0; i < shots.size(); i++) {
            final int index = i;
            ImageView image = new ImageView(this);
            image.setImageBitmap(shots.get(i));
            image.setAdjustViewBounds(true);
            image.setMaxWidth(ui.dp(260));
            image.setContentDescription("Screenshot " + (i + 1) + " of " + shots.size());
            image.setOnClickListener(v -> preview(shots, index));
            if (i > 0) ui.gap(strip, 10);
            strip.addView(image, WRAP, ui.dp(136));
        }
    }

    private void preview(ArrayList<Bitmap> shots, int start) {
        Dialog dialog = new Dialog(this, android.R.style.Theme_Material_NoActionBar_Fullscreen);
        LinearLayout page = ui.box(false);
        page.setBackgroundColor(BG);
        ui.safeArea(page, 8);
        ImageView image = new ImageView(this);
        page.addView(image, new LinearLayout.LayoutParams(MATCH, 0, 1));
        LinearLayout controls = ui.box(true);
        controls.setGravity(Gravity.CENTER);
        TextView count = ui.label("", 16, WHITE, true);
        class Viewer extends GestureDetector.SimpleOnGestureListener {
            int index = start;
            void move(int delta) {
                index = (index + delta + shots.size()) % shots.size();
                image.setImageBitmap(shots.get(index));
                count.setText((index + 1) + " / " + shots.size());
            }
            public boolean onDown(MotionEvent e) { return true; }
            public boolean onFling(MotionEvent a, MotionEvent b, float vx, float vy) {
                if (Math.abs(vx) <= Math.abs(vy)) return false;
                move(vx < 0 ? 1 : -1);
                return true;
            }
        }
        Viewer viewer = new Viewer();
        viewer.move(0);
        GestureDetector gestures = new GestureDetector(this, viewer);
        image.setOnTouchListener((v, e) -> gestures.onTouchEvent(e));
        if (shots.size() > 1) {
            Button prev = ui.button("‹", false, () -> viewer.move(-1));
            Button next = ui.button("›", false, () -> viewer.move(1));
            prev.setContentDescription("Previous screenshot");
            next.setContentDescription("Next screenshot");
            controls.addView(prev);
            controls.addView(count);
            controls.addView(next);
        }
        controls.addView(ui.button("Done", false, dialog::dismiss));
        page.addView(controls, MATCH, WRAP);
        dialog.setContentView(page);
        dialog.show();
    }

    private void card(JSONObject item, boolean singleListing) throws Exception {
        String title = Ui.visible(item.getString("title"),"Iris Game");
        JSONObject info = item.optJSONObject("manifest");
        boolean local = info != null;
        LinearLayout card = ui.box(false);
        card.setBackground(ui.background(CARD, 20));
        int pad = ui.dp(16);
        card.setPadding(pad,pad,pad,pad);
        Bitmap coverBitmap = null;
        if (local && item.optString("id").equals(starter)) {
            card.addView(new Ui.Stars(this), MATCH, ui.dp(114));
            ui.gap(card, 15);
        } else if (!item.isNull("cover")) {
            byte[] data = Base64.decode(item.getString("cover"), Base64.DEFAULT);
            ImageView image = new ImageView(this);
            coverBitmap = BitmapFactory.decodeByteArray(data, 0, data.length);
            image.setImageBitmap(coverBitmap);
            image.setScaleType(ImageView.ScaleType.CENTER_CROP);
            image.setBackground(ui.background(BG, 12));
            image.setClipToOutline(true);
            card.addView(image, MATCH, ui.dp(146));
            ui.gap(card, 15);
        }
        LinearLayout heading = ui.box(true);
        TextView name = ui.label(title, 22, WHITE, true);
        name.setMaxLines(2);
        name.setEllipsize(TextUtils.TruncateAt.END);
        if (singleListing && !local) singleListingTitle = name;
        heading.addView(name, new LinearLayout.LayoutParams(0, WRAP, 1));
        ui.gap(heading, 10);
        Button action = ui.button("Play", true, () -> {
            if (!local) lookup(item.optString("path") + "/play");
            else if (info.optBoolean("multiplayer")) details(item);
            else play(item,"");
        });
        action.setContentDescription("Play " + title);
        heading.addView(action);
        card.addView(heading, MATCH, WRAP);
        if (!local) {
            TextView pub = ui.label(Ui.visible(item.optString("publisher"),"Publisher"), 14, MINT, false);
            String path = item.optString("path");
            if (path.startsWith("npub1") && path.length() >= 63) {
                String npub = path.substring(0, 63);
                pub.setOnClickListener(v -> lookup(npub));
            }
            card.addView(pub);
            if (singleListing) {
                String releaseMeta = formatReleaseMeta(item.optString("version", ""), item.optLong("updatedAt", 0));
                ui.gap(card, 4);
                TextView metaView = ui.label(releaseMeta, 13, DIM, false);
                metaView.setVisibility(releaseMeta.isEmpty() ? View.GONE : View.VISIBLE);
                singleListingMeta = metaView;
                LinearLayout release = ui.box(true);
                release.addView(metaView, new LinearLayout.LayoutParams(0, WRAP, 1));
                release.addView(ui.button("Share", false, () -> {
                    Intent share = new Intent(Intent.ACTION_SEND).setType("text/plain")
                        .putExtra(Intent.EXTRA_TEXT, "https://games.iris.to/" + path);
                    startActivity(Intent.createChooser(share, "Share game"));
                }));
                card.addView(release, MATCH, WRAP);
            }
        }
        card.setOnClickListener(v -> {
            if (!local) {
                String path = item.optString("path");
                if (!singleListing && !path.isEmpty()) openListing(item);
            } else if (info.optBoolean("multiplayer")) {
                details(item);
            } else {
                play(item, "");
            }
        });
        String description = Ui.visible((local ? info : item).optString("objective"), "");
        if (!description.isEmpty() || (singleListing && !local)) {
            ui.gap(card, 8);
            TextView desc = ui.label(description, 15, DIM, false);
            desc.setMaxLines(4);
            desc.setEllipsize(TextUtils.TruncateAt.END);
            desc.setLineSpacing(0, 1.15f);
            desc.setVisibility(description.isEmpty() ? View.GONE : View.VISIBLE);
            if (singleListing && !local) singleListingDesc = desc;
            card.addView(desc);
        }
        if (singleListing && !local) screenshots(card, item, coverBitmap);
        card.setTag(title.toLowerCase(Locale.ROOT));
        cards.add(card);
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(MATCH,WRAP);
        params.bottomMargin = ui.dp(16);
        list.addView(card,params);
    }
    private void details(JSONObject item) {
        JSONObject spec = item.optJSONObject("manifest");
        if (spec == null) return;
        String link = item.isNull("session") ? "" : item.optString("session");
        AlertDialog.Builder dialog = new AlertDialog.Builder(this).setTitle(Ui.visible(spec.optString("title"),"Iris Game"))
            .setMessage(Ui.visible(spec.optString("objective"),""))
            .setPositiveButton("Play solo", (d,w) -> play(item,"solo"));
        if (spec.optBoolean("multiplayer")) {
            dialog.setNeutralButton("Host", (d,w) -> confirm(item,"host"))
                .setNegativeButton("Join", (d,w) -> {
                    if (link.startsWith("#join=") || link.startsWith("#world=")) confirm(item,link);
                    else {
                        EditText code = new EditText(this);
                        code.setHint("Invitation from another player");
                        code.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
                        code.setSingleLine(true);
                        code.setFilters(new InputFilter[]{new InputFilter.LengthFilter(1024)});
                        new AlertDialog.Builder(this).setTitle("Paste an invite").setView(code)
                            .setNegativeButton("Cancel",null).setPositiveButton("Continue",
                            (a,b) -> confirm(item, code.getText().toString().trim())).show();
                    }
                });
        } else dialog.setNegativeButton("Close",null);
        dialog.show();
    }
    private void confirm(JSONObject item, String mode) {
        boolean host = "host".equals(mode);
        String validated;
        try {
            validated = host ? "host" : Imports.request(this, "invite", item.optString("id") + "\n" + mode).getString("token");
        } catch (Exception e) { ui.toast("Expected an invite for this game."); return; }
        play(item, validated);
    }
    private void play(JSONObject item, String mode) {
        JSONObject spec = item.optJSONObject("manifest");
        if (spec == null) return;
        startActivity(new Intent(this, Game.class).putExtra("id", item.optString("id"))
            .putExtra("title", Ui.visible(item.optString("title"),"Iris Game")).putExtra("mode",mode)
            .putExtra("multiplayer", spec.optBoolean("multiplayer"))
            .putExtra("pointerLock",spec.optBoolean("pointerLock"))
            .putExtra("spec",spec.toString())
            .putExtra("listedGame",item.optString("link").startsWith("https://games.iris.to/npub1"))
            .putExtra("touch",spec.optString("touchControls")));
    }
}
