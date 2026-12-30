package to.iris.games;

import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.res.ColorStateList;
import android.graphics.Typeface;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.os.Build;
import android.text.*;
import android.view.*;
import android.view.inputmethod.EditorInfo;
import android.widget.*;
import java.text.DateFormat;
import java.util.Date;
import java.util.Locale;
import org.json.*;
import static to.iris.games.Ui.*;

// Owned by the Activity. Only mounted while the overlay is open.
final class GameOverlay extends FrameLayout {
    enum Page { MENU, CHAT, CONTROLS, MULTIPLAYER, PROFILE }
    private final Game game;
    private final Ui ui;
    private final JSONObject spec;
    private Page page;
    private final int limit;
    private int players;
    private String access = "link";
    private Button resume;
    private Button updateButton;
    private EditText code;
    private EditText profileNameInput;
    private EditText profilePictureInput;
    private String profileNameDraft;
    private String profilePictureDraft;
    private LinearLayout chatLog;
    private ScrollView chatScroll;
    private ProgressBar micMeter;
    private TextView micWarn;
    private TextView micErr;
    private final Runnable profilePoll = () -> {
        if (page == Page.PROFILE && isAttachedToWindow()) render();
    };

    static SharedPreferences prefs(Context app) {
        return app.getSharedPreferences("Game", Context.MODE_PRIVATE);
    }
    static Switch joinAlerts(Ui ui) {
        Switch toggle = new Switch(ui.context);
        toggle.setText("Show player join notifications");
        toggle.setTextColor(WHITE);
        toggle.setTextSize(15);
        toggle.setMinHeight(ui.dp(48));
        toggle.setSwitchPadding(ui.dp(10));
        SharedPreferences prefs = prefs(ui.context);
        toggle.setChecked(prefs.getBoolean("joinAlerts", true));
        toggle.setOnCheckedChangeListener((v, checked) -> prefs.edit().putBoolean("joinAlerts", checked).apply());
        return toggle;
    }

    GameOverlay(Game game, Ui ui, Page initial) {
        super(game);
        this.game = game;
        this.ui = ui;
        page = initial;
        JSONObject manifest;
        try { manifest = new JSONObject(game.getIntent().getStringExtra("spec")); }
        catch (JSONException e) { manifest = new JSONObject(); }
        spec = manifest;
        int cap = "mesh".equals(spec.optString("netMode")) ? 9 : 64;
        limit = Math.max(2, Math.min(cap, spec.optInt("maxPlayers", cap)));
        players = limit;
        setClickable(true);
        ui.safeArea(this, 14);
        render();
    }

    private LinearLayout.LayoutParams stretch() {
        return new LinearLayout.LayoutParams(0, WRAP, 1);
    }
    private Button action(String title, int icon, boolean primary, Runnable click) {
        Button b = ui.button(title, primary, click);
        b.setGravity(Gravity.START | Gravity.CENTER_VERTICAL);
        b.setTypeface(Typeface.DEFAULT_BOLD);
        b.setMinHeight(ui.dp(48));
        b.setStateListAnimator(null);
        b.setCompoundDrawablePadding(ui.dp(13));
        if (icon != 0) {
            Drawable glyph = game.getDrawable(icon).mutate();
            glyph.setTint(primary ? BG : WHITE);
            glyph.setBounds(0, 0, ui.dp(22), ui.dp(22));
            b.setCompoundDrawablesRelative(glyph, null, null, null);
        }
        if (!primary) b.setBackground(new RippleDrawable(ColorStateList.valueOf(0x55ffffff),
            ui.background(0x18ffffff, 999), null));
        return b;
    }
    private void icon(LinearLayout row, int glyph, String label, Runnable click) {
        Button b = action("",glyph,false,click);
        b.setContentDescription(label);
        b.setTooltipText(label);
        b.setPadding(ui.dp(13), 0, 0, 0);
        ui.gap(row, 6);
        row.addView(b, ui.dp(48), ui.dp(48));
    }
    private void go(Page next) {
        page = page == next ? Page.MENU : next;
        render();
    }
    boolean back() {
        if (page == Page.MENU) return false;
        go(Page.MENU);
        return true;
    }
    private ScrollView scroll(LinearLayout box) {
        ScrollView scroll = new ScrollView(game);
        scroll.setOverScrollMode(OVER_SCROLL_IF_CONTENT_SCROLLS);
        scroll.setFillViewport(true);
        scroll.addView(box, MATCH, WRAP);
        return scroll;
    }

    void render() {
        game.showingPlayers = page == Page.MULTIPLAYER;
        if (page == Page.CHAT) game.clearChatUnread();
        removeCallbacks(profilePoll);
        if (profileNameInput != null) profileNameDraft = profileNameInput.getText().toString();
        if (profilePictureInput != null) profilePictureDraft = profilePictureInput.getText().toString();
        removeAllViews();
        roster = null;
        resume = null;
        updateButton = null;
        code = null;
        profileNameInput = null;
        profilePictureInput = null;
        chatLog = null;
        chatScroll = null;
        micMeter = null;
        micWarn = null;
        micErr = null;
        boolean wide = getResources().getConfiguration().screenWidthDp >= 600;
        setBackground(new GradientDrawable(wide ? GradientDrawable.Orientation.LEFT_RIGHT :
            GradientDrawable.Orientation.TOP_BOTTOM, wide ?
            new int[]{0xfa0c0d1b,0xcd0c0d1b,0x740c0d1b} :
            new int[]{0xca0c0d1b,0xf20c0d1b,0xa20c0d1b}));
        LinearLayout shell = ui.box(false);
        addView(shell, MATCH, MATCH);
        LinearLayout header = ui.box(true);
        ImageView mark = new ImageView(game);
        mark.setImageDrawable(game.getApplicationInfo().loadIcon(game.getPackageManager()));
        header.addView(mark,ui.dp(34),ui.dp(34));
        ui.gap(header,4);
        header.addView(ui.label("Iris Games", 16, WHITE, true), stretch());
        header.addView(ui.button("Profile", page == Page.PROFILE, () -> go(Page.PROFILE)));
        ui.gap(header, 6);
        header.addView(ui.button("Friends",false,game::openFriends));
        icon(header, game.muted ? android.R.drawable.ic_lock_silent_mode : android.R.drawable.ic_lock_silent_mode_off,
            game.muted ? "Turn sound on" : "Mute sound", () -> {
                game.muted = !game.muted;
                prefs(game).edit().putBoolean("mute", game.muted).apply();
                render();
            });
        icon(header,android.R.drawable.ic_menu_close_clear_cancel,"Close overlay",game::resumeGame);
        shell.addView(header, MATCH, WRAP);
        if (game.hasAvailableUpdate()) {
            ui.gap(shell, 10);
            LinearLayout bar = ui.box(true);
            bar.setGravity(Gravity.CENTER_VERTICAL);
            bar.setBackground(ui.background(0xf618192d, 14));
            bar.setPadding(ui.dp(14), ui.dp(8), ui.dp(10), ui.dp(8));
            TextView copy = ui.label(
                game.isUpdatingGame() ? "↻ Updating game…" : "↻ New version available",
                14, WHITE, true);
            bar.addView(copy, stretch());
            ui.gap(bar, 10);
            updateButton = ui.button(game.updateActionLabel(), true, game::applyGameUpdate);
            updateButton.setEnabled(!game.isUpdatingGame());
            bar.addView(updateButton);
            shell.addView(bar, MATCH, WRAP);
        }
        ui.gap(shell, 10);
        LinearLayout body = ui.box(true);
        shell.addView(body, new LinearLayout.LayoutParams(MATCH, 0, 1));
        if (wide || page == Page.MENU) {
            int side = wide ? ui.dp(Math.min(320, getResources().getConfiguration().screenWidthDp * 39 / 100)) : MATCH;
            body.addView(scroll(menu()), side, MATCH);
        }
        if (page != Page.MENU) {
            if (wide) ui.gap(body,16);
            LinearLayout panel = ui.box(false);
            panel.setGravity(Gravity.TOP);
            panel.setPadding(ui.dp(16),ui.dp(14),ui.dp(16),ui.dp(14));
            LinearLayout bar = ui.box(true);
            String heading = page == Page.CONTROLS ? "Controls"
                : (page == Page.CHAT ? "Session chat"
                : (page == Page.PROFILE ? "Edit profile" : "Multiplayer"));
            bar.addView(ui.label(heading,21,WHITE,true),stretch());
            if (!wide) bar.addView(ui.button("Back",false,this::back));
            panel.addView(bar,MATCH,WRAP);
            ui.gap(panel, 12);
            if (page == Page.CONTROLS) controls(panel);
            else if (page == Page.CHAT) chat(panel);
            else if (page == Page.PROFILE) profile(panel);
            else multiplayer(panel);
            ScrollView detail = scroll(panel);
            detail.setBackground(ui.background(0xf618192d,20));
            detail.setClipToOutline(true);
            body.addView(detail, new LinearLayout.LayoutParams(0,WRAP,1));
        }
        if (resume != null && page == Page.MENU) resume.requestFocus();
    }

    private LinearLayout menu() {
        LinearLayout box = ui.box(false);
        TextView title = ui.label(game.gameTitle(),30,WHITE,true);
        title.setMaxLines(2);
        title.setEllipsize(TextUtils.TruncateAt.END);
        box.addView(title,MATCH,WRAP);
        ui.gap(box, 4);
        box.addView(ui.label(game.sessionLabel(),14,game.online() ? MINT : DIM,true));
        ui.gap(box, 18);
        resume = action("Resume",android.R.drawable.ic_media_play,true,game::resumeGame);
        box.addView(resume, MATCH, WRAP);
        if (game.online()) {
            ui.gap(box, 6);
            String chatTitle = game.chatUnread > 0 ? "Session chat  •" : "Session chat";
            box.addView(action(chatTitle, android.R.drawable.stat_notify_chat, false,
                () -> go(Page.CHAT)), MATCH, WRAP);
        }
        if (game.invite() != null) {
            ui.gap(box, 6);
            box.addView(action(game.world() ? "Copy world link" : "Copy invite",
                android.R.drawable.ic_menu_share,false,game::copyInvite), MATCH, WRAP);
        }
        if (spec.optBoolean("multiplayer")) {
            ui.gap(box, 6);
            box.addView(action(game.online() ? "Players & session" : "Multiplayer",android.R.drawable.ic_menu_myplaces,false,
                () -> go(Page.MULTIPLAYER)), MATCH, WRAP);
        }
        ui.gap(box, 6);
        box.addView(action("Controls",android.R.drawable.ic_menu_manage,false,
            () -> go(Page.CONTROLS)), MATCH, WRAP);
        ui.gap(box, 12);
        View divider = new View(game);
        divider.setBackgroundColor(0x33ffffff);
        box.addView(divider,MATCH,ui.dp(1));
        ui.gap(box, 12);
        box.addView(action("Return to library",android.R.drawable.ic_menu_revert,false,game::leaveToLibrary),MATCH,WRAP);
        return box;
    }
    private String key(String raw) {
        switch (raw) {
            case "ShiftLeft": case "ShiftRight": return "Shift";
            case "ControlLeft": case "ControlRight": return "Ctrl";
            case "ArrowUp": return "↑";
            case "ArrowDown": return "↓";
            case "ArrowLeft": return "←";
            case "ArrowRight": return "→";
            case "Escape": return "Esc";
            case "Minus": return "−";
            case "Equal": return "=";
            case "BracketLeft": return "[";
            case "BracketRight": return "]";
            case "Backquote": return "`";
            case "Slash": return "/";
            case "Comma": return ",";
            case "Period": return ".";
        }
        if (raw.startsWith("Key") && raw.length() == 4) return raw.substring(3);
        if (raw.startsWith("Digit") && raw.length() == 6) return raw.substring(5);
        return visible(raw, "Key");
    }
    private void binding(LinearLayout box, String code, String label) {
        LinearLayout row = ui.box(true);
        TextView cap = ui.label(code, 13, WHITE, true);
        cap.setGravity(Gravity.CENTER);
        cap.setPadding(ui.dp(8),ui.dp(7),ui.dp(8),ui.dp(7));
        cap.setBackground(ui.background(0x22ffffff,999));
        row.addView(cap,ui.dp(94),WRAP);
        ui.gap(row,12);
        row.addView(ui.label(label,14,WHITE,false),stretch());
        box.addView(row,MATCH,WRAP);
        ui.gap(box,6);
    }
    private void controls(LinearLayout box) {
        String touch = spec.optString("touchControls");
        if ("dpad".equals(touch) || "fps".equals(touch)) {
            binding(box,"Left stick","Move");
            binding(box,"Jump","Jump");
            if ("fps".equals(touch)) binding(box,"Drag","Look around");
        } else {
            binding(box,"Tap","Primary action");
        }
        if (spec.optBoolean("pointerLock") || "fps".equals(touch)) {
            int value = Math.round(game.sensitivity * 20);
            slider(box,"Look sensitivity",value,2,60,true,n -> {
                game.sensitivity = n / 20f;
                prefs(game).edit().putFloat("sensitivity",game.sensitivity).apply();
            });
        }
        JSONArray bindings = spec.optJSONArray("controls");
        if (bindings != null && bindings.length() != 0) {
            ui.gap(box, 8);
            box.addView(ui.label("Keyboard", 14, DIM, true));
            ui.gap(box, 10);
            for (int i=0; i<bindings.length(); i++) {
                JSONObject binding = bindings.optJSONObject(i);
                if (binding != null)
                    binding(box,key(binding.optString("key")),visible(binding.optString("action"), "Action"));
            }
        }
        ui.gap(box, 8);
        binding(box, "Shift + Tab", "Toggle overlay");
        if (spec.optBoolean("multiplayer")) {
            binding(box, "T", "Session chat");
            binding(box, "V", "Push to talk");
        }
        binding(box, "Start", "Controller menu");
    }

    boolean isChatOpen() { return page == Page.CHAT; }

    void updateGameUpdateUi() {
        boolean hasUpdate = game.hasAvailableUpdate();
        if (hasUpdate != (updateButton != null)) {
            render();
            return;
        }
        if (updateButton != null) {
            updateButton.setText(game.updateActionLabel());
            updateButton.setEnabled(!game.isUpdatingGame());
        }
    }

    private void chat(LinearLayout box) {
        SharedPreferences p = prefs(game);
        Switch hudToggle = new Switch(game);
        hudToggle.setText("Show latest messages in game HUD");
        hudToggle.setTextColor(WHITE);
        hudToggle.setTextSize(14);
        hudToggle.setMinHeight(ui.dp(42));
        hudToggle.setChecked(p.getBoolean("hudChat", true));
        hudToggle.setOnCheckedChangeListener((v, checked) -> {
            p.edit().putBoolean("hudChat", checked).apply();
            game.updateHudOverlays();
        });
        box.addView(hudToggle, MATCH, WRAP);
        ui.gap(box, 8);

        boolean speak = p.getBoolean("voiceSpeak", false);
        boolean listen = p.getBoolean("voiceListen", true);
        boolean open = "open".equals(p.getString("micMode", "ptt"));
        LinearLayout voiceRow = ui.box(true);
        Button micBtn = ui.button(speak ? (open ? "Mic on" : "Mic (hold)") : "Mic off", speak, () -> {
            game.toggleVoiceSpeak();
            render();
        });
        voiceRow.addView(micBtn, stretch());
        ui.gap(voiceRow, 6);
        Button listenBtn = ui.button(listen ? "Listening" : "Muted", false, () -> {
            game.toggleVoiceListen();
            render();
        });
        voiceRow.addView(listenBtn, stretch());
        ui.gap(voiceRow, 6);
        Button modeBtn = ui.button(open ? "Always on" : "Push to talk", false, () -> {
            game.toggleMicMode();
            render();
        });
        voiceRow.addView(modeBtn, stretch());
        box.addView(voiceRow, MATCH, WRAP);
        ui.gap(box, 8);

        java.util.List<Voice.MicDevice> devices = Voice.listInputs(game);
        int savedDev = p.getInt("micDeviceId", 0);
        int selectedIdx = 0;
        for (int i = 0; i < devices.size(); i++) {
            if (devices.get(i).id == savedDev) { selectedIdx = i; break; }
        }
        Spinner micSpinner = new Spinner(game);
        micSpinner.setAdapter(new ArrayAdapter<>(game, android.R.layout.simple_spinner_dropdown_item, devices));
        micSpinner.setContentDescription("Microphone");
        micSpinner.setSelection(selectedIdx);
        micSpinner.setOnItemSelectedListener(new AdapterView.OnItemSelectedListener() {
            public void onItemSelected(AdapterView<?> parent, View view, int pos, long id) {
                if (pos >= 0 && pos < devices.size()) game.selectMicDevice(devices.get(pos).id);
            }
            public void onNothingSelected(AdapterView<?> parent) {}
        });
        box.addView(micSpinner, MATCH, ui.dp(44));

        if (speak) {
            ui.gap(box, 6);
            micMeter = new ProgressBar(game, null, android.R.attr.progressBarStyleHorizontal);
            micMeter.setMax(100);
            micMeter.setProgress(Math.round(game.voice.micLevel() * 100f));
            micMeter.setProgressTintList(ColorStateList.valueOf(game.voice.micNoSignal() ? 0xfffbbf24 : MINT));
            box.addView(micMeter, MATCH, ui.dp(10));

            micWarn = ui.label("No mic signal — check microphone or mute", 12, 0xfffde68a, false);
            micWarn.setVisibility(game.voice.micNoSignal() ? View.VISIBLE : View.GONE);
            box.addView(micWarn, MATCH, WRAP);
        }
        micErr = ui.label("", 12, 0xffffa4a4, false);
        String err = game.voice.error();
        if (err != null && !err.isEmpty()) {
            micErr.setText(err);
            micErr.setVisibility(View.VISIBLE);
        } else {
            micErr.setVisibility(View.GONE);
        }
        box.addView(micErr, MATCH, WRAP);
        ui.gap(box, 8);

        chatLog = ui.box(false);
        chatLog.setPadding(ui.dp(10), ui.dp(10), ui.dp(10), ui.dp(10));
        chatScroll = new ScrollView(game);
        chatScroll.setBackground(ui.background(0x55000000, 14));
        chatScroll.addView(chatLog, MATCH, WRAP);
        box.addView(chatScroll, MATCH, ui.dp(165));
        updateChat(game.chatMessages);
        ui.gap(box, 8);

        LinearLayout sendRow = ui.box(true);
        EditText input = new EditText(game);
        input.setSingleLine(true);
        input.setHint("Message players in this game…");
        input.setTextColor(WHITE);
        input.setHintTextColor(DIM);
        input.setTextSize(14);
        input.setPadding(ui.dp(14), 0, ui.dp(14), 0);
        input.setBackground(ui.background(0x44000000, 999));
        input.setFilters(new InputFilter[] { new InputFilter.LengthFilter(240) });
        input.setImeOptions(EditorInfo.IME_ACTION_SEND | EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING);
        Runnable submit = () -> {
            String msg = input.getText().toString().trim();
            if (msg.isEmpty()) return;
            input.setText("");
            game.sendSessionChat(msg);
        };
        input.setOnEditorActionListener((v, act, ev) -> {
            if (act != EditorInfo.IME_ACTION_SEND) return false;
            submit.run();
            return true;
        });
        sendRow.addView(input, new LinearLayout.LayoutParams(0, ui.dp(44), 1));
        ui.gap(sendRow, 6);
        sendRow.addView(ui.button("Send", true, submit));
        box.addView(sendRow, MATCH, WRAP);
        ui.gap(box, 8);
        box.addView(ui.label("Private to current players in this game. Clears when the session ends.", 12, DIM, false), MATCH, WRAP);
    }

    void updateVoiceUi(float level, boolean noSignal, boolean talking, String error) {
        if (micMeter != null) {
            micMeter.setProgress(Math.round(Math.max(0f, Math.min(1f, level)) * 100f));
            micMeter.setProgressTintList(ColorStateList.valueOf(noSignal ? 0xfffbbf24 : (talking ? 0xffff5c6c : MINT)));
        }
        if (micWarn != null) {
            micWarn.setVisibility(noSignal ? View.VISIBLE : View.GONE);
        }
        if (micErr != null) {
            if (error != null && !error.isEmpty()) {
                micErr.setText(error);
                micErr.setVisibility(View.VISIBLE);
            } else {
                micErr.setVisibility(View.GONE);
            }
        }
    }

    void updateChat(JSONArray messages) {
        if (chatLog == null) return;
        chatLog.removeAllViews();
        if (messages == null || messages.length() == 0) {
            chatLog.addView(ui.label("Say hello to players in this game.", 13, DIM, false), MATCH, WRAP);
            return;
        }
        DateFormat clockFmt = DateFormat.getTimeInstance(DateFormat.SHORT, Locale.getDefault());
        DateFormat fullFmt = DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.MEDIUM, Locale.getDefault());
        for (int i = 0; i < messages.length(); i++) {
            JSONObject m = messages.optJSONObject(i);
            if (m == null) continue;
            boolean mine = m.optBoolean("mine");
            String sender = visible(m.optString("name"), "Player");
            if (m.optBoolean("isHost")) sender = sender + " (Host)";
            String text = m.optString("text");
            long createdAt = m.optLong("createdAt", 0L);
            String clock = createdAt > 0 ? clockFmt.format(new Date(createdAt)) : "";
            String full = createdAt > 0 ? fullFmt.format(new Date(createdAt)) : null;
            SpannableStringBuilder line = new SpannableStringBuilder();
            line.append(sender).append(": ");
            line.setSpan(new android.text.style.StyleSpan(Typeface.BOLD), 0, line.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            line.setSpan(new android.text.style.ForegroundColorSpan(mine ? MINT : WHITE), 0, line.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            int start = line.length();
            line.append(text);
            line.setSpan(new android.text.style.ForegroundColorSpan(0xffe6ecff), start, line.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            LinearLayout row = ui.box(true);
            row.setGravity(Gravity.TOP);
            row.setPadding(0, ui.dp(2), 0, ui.dp(2));
            TextView tv = ui.label("", 13, WHITE, false);
            tv.setText(line);
            row.addView(tv, new LinearLayout.LayoutParams(0, WRAP, 1));
            if (!clock.isEmpty()) {
                TextView timeTv = ui.label(clock, 11, 0xff9ba0c2, false);
                timeTv.setPadding(ui.dp(8), ui.dp(1), 0, 0);
                row.addView(timeTv, WRAP, WRAP);
            }
            if (full != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                row.setTooltipText(full);
            }
            chatLog.addView(row, MATCH, WRAP);
        }
        if (chatScroll != null) {
            chatScroll.post(() -> chatScroll.fullScroll(View.FOCUS_DOWN));
        }
    }
    private void slider(LinearLayout box, String label, int value, int min, int max,
                        boolean scale, java.util.function.IntConsumer change) {
        LinearLayout row = ui.box(true);
        row.addView(ui.label(label,14,WHITE,true),stretch());
        TextView current = ui.label("",14,MINT,true);
        row.addView(current);
        box.addView(row, MATCH, WRAP);
        SeekBar slider = new SeekBar(game);
        slider.setContentDescription(label);
        slider.setMin(min);
        slider.setMax(max);
        slider.setProgressTintList(ColorStateList.valueOf(MINT));
        slider.setThumbTintList(ColorStateList.valueOf(MINT));
        slider.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            public void onProgressChanged(SeekBar s, int v, boolean user) {
                current.setText(scale ? String.format(Locale.ROOT,"%.2f×",v/20f) : Integer.toString(v));
                if (user) change.accept(v);
            }
            public void onStartTrackingTouch(SeekBar s) {}
            public void onStopTrackingTouch(SeekBar s) {}
        });
        slider.setProgress(value);
        current.setText(scale ? String.format(Locale.ROOT,"%.2f×",value/20f) : Integer.toString(value));
        box.addView(slider,MATCH,ui.dp(46));
    }
    private LinearLayout roster;

    private static String linkStat(JSONObject obj) {
        boolean hasRtt = obj.has("rttMs") && !obj.isNull("rttMs");
        boolean hasDirect = obj.has("direct") && !obj.isNull("direct");
        if (!hasRtt && !hasDirect) return null;
        StringBuilder sb = new StringBuilder();
        if (hasRtt) sb.append(obj.optInt("rttMs")).append(" ms");
        if (hasRtt && hasDirect) sb.append(" · ");
        if (hasDirect) sb.append(obj.optBoolean("direct") ? "Direct" : "Relay");
        return sb.toString();
    }

    private static int linkColor(JSONObject obj) {
        if (obj.has("rttMs") && !obj.isNull("rttMs")) {
            int rtt = obj.optInt("rttMs");
            if (rtt < 50) return 0xffa8f5a2;
            if (rtt <= 120) return 0xfffbbf24;
            return 0xfff87171;
        }
        if (obj.has("direct") && !obj.isNull("direct") && !obj.optBoolean("direct")) {
            return 0xfffbbf24;
        }
        return 0xffa8f5a2;
    }

    void updatePlayers(JSONObject session) {
        if (roster == null) return;
        roster.removeAllViews();
        JSONArray rows = session.optJSONArray("playerRows");
        if (rows == null || rows.length() == 0) return;
        ui.gap(roster,12);
        roster.addView(ui.label("Players",14,DIM,true));
        for (int i = 0; i < rows.length(); i++) {
            JSONObject player = rows.optJSONObject(i);
            if (player == null) continue;
            LinearLayout row = ui.box(true);
            row.setMinimumHeight(ui.dp(42));
            FrameLayout avatar = new FrameLayout(game);
            ImageView photo = new ImageView(game);
            if (!player.isNull("avatar")) {
                // Supplied by the host as a decoded, bounded and re-encoded PNG.
                byte[] png = android.util.Base64.decode(player.optString("avatar"),android.util.Base64.DEFAULT);
                photo.setImageBitmap(android.graphics.BitmapFactory.decodeByteArray(png,0,png.length));
            } else {
                photo.setImageResource(android.R.drawable.ic_menu_myplaces);
                photo.setColorFilter(DIM);
            }
            avatar.addView(photo,ui.dp(30),ui.dp(30));
            if (player.optBoolean("checked")) {
                TextView check = ui.label("✓",10,WHITE,true);
                check.setGravity(Gravity.CENTER);
                check.setContentDescription("Your profile");
                check.setBackground(ui.background(0xff2677ec,8));
                avatar.addView(check,new FrameLayout.LayoutParams(ui.dp(14),ui.dp(14),Gravity.BOTTOM|Gravity.END));
            }
            row.addView(avatar,ui.dp(32),ui.dp(32));
            String name = visible(player.optString("name"),"Player");
            TextView label = ui.label(name,15,WHITE,false);
            label.setPadding(ui.dp(10),0,ui.dp(8),0);
            label.setSingleLine();
            label.setEllipsize(TextUtils.TruncateAt.END);
            row.addView(label,stretch());
            if (player.optBoolean("isSelf") && !name.equals("You")) row.addView(ui.label("You  ",13,MINT,true));
            if (player.optBoolean("speaking") || (player.optBoolean("isSelf") && game.voice.isLocalTalking())) {
                row.addView(ui.label("MIC  ", 12, MINT, true));
            }
            String stat = linkStat(player);
            if (stat != null) row.addView(ui.label(stat + (player.optBoolean("isHost") ? "  " : ""),12,linkColor(player),true));
            if (player.optBoolean("isHost")) row.addView(ui.label("Host",13,DIM,true));
            roster.addView(row,MATCH,WRAP);
        }
    }

    private void multiplayer(LinearLayout box) {
        if (game.online()) {
            JSONObject session = game.session;
            box.addView(ui.label(game.sessionLabel(),16,MINT,true));
            String sessionStat = session.optBoolean("connected") ? linkStat(session) : null;
            if (sessionStat != null) {
                ui.gap(box,4);
                box.addView(ui.label(sessionStat,13,linkColor(session),true));
            }
            ui.gap(box,8);
            box.addView(ui.label("The game continues while the overlay is open.",14,DIM,false));
            if (session.optBoolean("listed")) box.addView(ui.label("Listed in open sessions",14,DIM,false));
            ui.gap(box,10);
            if (game.invite() != null && resume == null) {
                box.addView(ui.button(game.world() ? "Copy world link" : "Copy invite",true,game::copyInvite),MATCH,WRAP);
                ui.gap(box,8);
            }
            if (session.optBoolean("connected") && game.getPackageManager()
                    .hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)) {
                box.addView(ui.button("Pin session",false,game::pin),MATCH,WRAP);
                ui.gap(box,8);
            }
            if (session.optBoolean("hosting") && limit > 2) {
                players = session.optInt("maxPlayers",limit);
                slider(box,"Max players", players, 2, limit, false, n -> players = n);
                box.addView(ui.button("Apply limit",false,() -> game.host("limit",players)),MATCH,WRAP);
                ui.gap(box,8);
            }
            boolean host = session.optBoolean("hosting") && !game.world();
            if (host) {
                Button stop = ui.button("Stop hosting",false,() -> game.host("stop",2));
                stop.setTextColor(0xffffa4a4);
                box.addView(stop,MATCH,WRAP);
                ui.gap(box,8);
            }
            box.addView(ui.button("Play solo",false,game::playSolo),MATCH,WRAP);
            if (host) box.addView(ui.label("Play solo ends hosting and reopens your solo game.",14,DIM,false));
            roster = ui.box(false);
            box.addView(roster,MATCH,WRAP);
            updatePlayers(session);
        } else {
            boolean host = "host".equals(spec.optString("netMode","host"));
            if (host) {
                if (game.getIntent().getBooleanExtra("listedGame",false)) {
                    String[] accessModes = {"link","open","follows","fof"};
                    String[] labels = {"Private invite link","Open listing","People you follow","Friends of friends"};
                    Spinner spinner = new Spinner(game);
                    spinner.setAdapter(new ArrayAdapter<>(game,android.R.layout.simple_spinner_dropdown_item,labels));
                    spinner.setContentDescription("Who can join");
                    spinner.setSelection(java.util.Arrays.asList(accessModes).indexOf(access));
                    spinner.setOnItemSelectedListener(new AdapterView.OnItemSelectedListener() {
                        public void onItemSelected(AdapterView<?> v, View item, int i, long id) { access = accessModes[i]; }
                        public void onNothingSelected(AdapterView<?> v) {}
                    });
                    box.addView(spinner,MATCH,ui.dp(48));
                }
                if (limit > 2) slider(box,"Max players",players,2,limit,false,n -> players = n);
                box.addView(ui.button("Host online", true, () -> game.host(access,players)),MATCH,WRAP);
                ui.gap(box, 8);
            }
            box.addView(ui.button("Create shared world",!host,game::createWorld),MATCH,WRAP);
            ui.gap(box,8);
            LinearLayout sessions = ui.box(false);
            box.addView(ui.button("Find open sessions",false,() -> game.loadSessions(sessions,null)),MATCH,WRAP);
            ui.gap(box, 8);
            box.addView(sessions,MATCH,WRAP);
            code = new EditText(game);
            code.setSingleLine(true);
            code.setHint("Paste an invite or room code");
            code.setTextSize(14);
            code.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
            code.setImeOptions(EditorInfo.IME_ACTION_DONE | EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING);
            code.setFilters(new InputFilter[] { new InputFilter.LengthFilter(1024) });
            code.setImportantForAutofill(IMPORTANT_FOR_AUTOFILL_NO);
            code.setOnEditorActionListener((v,action,e) -> {
                if (action != EditorInfo.IME_ACTION_DONE) return false;
                join();
                return true;
            });
            box.addView(code,MATCH,ui.dp(50));
            box.addView(ui.button("Join",false,this::join),MATCH,WRAP);
        }
        ui.gap(box, 10);
        box.addView(joinAlerts(ui), MATCH, WRAP);
    }

    private void profile(LinearLayout box) {
        JSONObject state = game.profileRequest("poll");
        boolean saving = state.optBoolean("saving");
        String currentName = state.optString("name", "");
        String currentPicture = state.optString("picture", "");
        if (profileNameDraft == null) profileNameDraft = currentName;
        if (profilePictureDraft == null) profilePictureDraft = currentPicture;

        box.addView(ui.label(
            "Set your display name and picture for multiplayer games and chat.",
            13, DIM, false));
        ui.gap(box, 10);

        LinearLayout picActions = ui.box(true);
        Button choose = ui.button(
            game.pickedProfileImagePath == null ? "Choose photo" : "Change photo",
            false, game::pickProfileImage);
        choose.setEnabled(!saving);
        picActions.addView(choose);
        if (game.pickedProfileImagePath != null || !profilePictureDraft.trim().isEmpty()) {
            ui.gap(picActions, 8);
            Button clear = ui.button("Clear", false, () -> {
                game.pickedProfileImagePath = null;
                game.pickedProfileImageName = null;
                profilePictureDraft = "";
                if (profilePictureInput != null) profilePictureInput.setText("");
                render();
            });
            clear.setEnabled(!saving);
            picActions.addView(clear);
        }
        box.addView(picActions, MATCH, WRAP);
        if (game.pickedProfileImageName != null) {
            ui.gap(box, 4);
            box.addView(ui.label("Selected: " + game.pickedProfileImageName, 12, MINT, false));
        }

        ui.gap(box, 12);
        box.addView(ui.label("Display name", 13, DIM, true));
        profileNameInput = new EditText(game);
        profileNameInput.setSingleLine(true);
        profileNameInput.setHint("Display name");
        profileNameInput.setText(profileNameDraft);
        profileNameInput.setSelection(profileNameDraft.length());
        profileNameInput.setEnabled(!saving);
        profileNameInput.setFilters(new InputFilter[] { new InputFilter.LengthFilter(64) });
        profileNameInput.setImeOptions(EditorInfo.IME_ACTION_DONE | EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING);
        box.addView(profileNameInput, MATCH, ui.dp(48));

        ui.gap(box, 8);
        box.addView(ui.label("Picture URL", 13, DIM, true));
        profilePictureInput = new EditText(game);
        profilePictureInput.setSingleLine(true);
        profilePictureInput.setHint("https://…");
        profilePictureInput.setText(profilePictureDraft);
        profilePictureInput.setSelection(profilePictureDraft.length());
        profilePictureInput.setEnabled(!saving);
        profilePictureInput.setFilters(new InputFilter[] { new InputFilter.LengthFilter(2048) });
        profilePictureInput.setImeOptions(EditorInfo.IME_ACTION_DONE | EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING);
        box.addView(profilePictureInput, MATCH, ui.dp(48));

        ui.gap(box, 12);
        Button save = ui.button(saving ? "Saving…" : "Save profile", true, () -> {
            String nextName = profileNameInput != null ? profileNameInput.getText().toString() : "";
            String nextPic = profilePictureInput != null ? profilePictureInput.getText().toString() : "";
            profileNameDraft = nextName;
            profilePictureDraft = nextPic;
            try {
                JSONObject payload = new JSONObject();
                payload.put("name", nextName);
                payload.put("picture", nextPic);
                if (game.pickedProfileImagePath != null) {
                    payload.put("image_path", game.pickedProfileImagePath);
                }
                JSONObject reply = game.profileRequest("save:" + payload);
                if (reply.isNull("error") || reply.optString("error").isEmpty()) {
                    game.pickedProfileImagePath = null;
                    game.pickedProfileImageName = null;
                    if (!reply.optBoolean("saving")) {
                        profileNameDraft = reply.optString("name", nextName);
                        profilePictureDraft = reply.optString("picture", nextPic);
                    }
                }
            } catch (JSONException ignored) {}
            render();
        });
        save.setEnabled(!saving);
        box.addView(save, MATCH, WRAP);

        String err = state.optString("error", "");
        String msg = state.optString("status", "");
        if (!err.isEmpty()) {
            ui.gap(box, 8);
            box.addView(ui.label(err, 13, 0xfffca5a5, false));
        } else if (!msg.isEmpty()) {
            ui.gap(box, 8);
            box.addView(ui.label(msg, 13, MINT, false));
        }
        if (saving) {
            postDelayed(profilePoll, 300);
        }
    }

    private void join() {
        if (!game.join(code.getText().toString().trim())) code.setError("Expected an invite for this game.");
    }
}
