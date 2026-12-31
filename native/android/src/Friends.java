package to.iris.games;

import android.app.*;
import android.graphics.drawable.ColorDrawable;
import android.os.*;
import android.view.*;
import android.view.inputmethod.EditorInfo;
import android.widget.*;
import java.nio.charset.StandardCharsets;
import org.json.*;
import static to.iris.games.Ui.*;

// One online guest per process. Never connect in response to game content.
final class Friends implements Application.ActivityLifecycleCallbacks {
    private static final Handler handler = new Handler(Looper.getMainLooper());
    private static Application app;
    private static Activity foreground;
    private static Panel panel;
    private static JSONObject state = new JSONObject();
    private static long lastNotice;
    private static final Runnable poll = () -> update("poll");
    private static final Runnable offline = () -> {
        if (foreground == null && state.optBoolean("online")) update("presence");
    };

    static void attach(Activity activity) {
        if (app != null) return;
        app = activity.getApplication();
        app.registerActivityLifecycleCallbacks(new Friends());
    }
    static void open(Activity activity) { open(activity,null); }
    private static void open(Activity activity,String key) {
        if (activity.isDestroyed() || activity.isFinishing()) return;
        attach(activity);
        if (panel != null) panel.dialog.dismiss();
        panel = new Panel(activity);
        panel.selected = key;
        update("browse:on");
        panel.dialog.show();
        panel.dialog.getWindow().setLayout(MATCH,MATCH);
        if (key != null) update("focus:" + key);
        else panel.render();
    }
    static void playedWith(JSONArray roster) {
        if (roster == null || !state.optBoolean("online")) return;
        JSONArray keys = new JSONArray();
        for (int i=0; i<roster.length() && i<60; i++) {
            JSONObject peer = roster.optJSONObject(i);
            if (peer != null && peer.optString("pubkey").matches("[a-f0-9]{64}"))
                keys.put(peer.optString("pubkey"));
        }
        if (keys.length() != 0) update("played:"+keys);
    }
    private static boolean update(String command) {
        boolean ok = true;
        try {
            byte[] data = Native.request(app.getFilesDir().getAbsolutePath(), "friends", command);
            if (data.length == 4 && data[0] == 'n') return true;
            JSONObject next = new JSONObject(new String(data, StandardCharsets.UTF_8));
            if (!next.has("online")) {
                if (foreground != null) new Ui(foreground).toast(next.optString("error","Unable to update messages."));
                return false;
            }
            state = next;
            if (panel != null) panel.render();
            Activity activity = foreground;
            String key = next.optString("incoming","");
            long now = SystemClock.elapsedRealtime();
            if (activity != null && key.matches("[0-9a-f]{64}") && now-lastNotice>5000) {
                lastNotice = now;
                if (activity instanceof Game && panel == null)
                    ((Game)activity).showMessageNotice(() -> open(activity,key));
                else if (panel == null || !key.equals(panel.selected)) {
                    Ui ui = new Ui(activity);
                    Button banner = ui.button("New message   ·   Open", false, () -> open(activity,key));
                    FrameLayout root = (FrameLayout)(panel == null ? activity.getWindow() : panel.dialog.getWindow())
                        .findViewById(android.R.id.content);
                    FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(WRAP,WRAP,Gravity.TOP|Gravity.CENTER_HORIZONTAL);
                    lp.topMargin = ui.dp(32);
                    root.addView(banner,lp);
                    banner.postDelayed(() -> root.removeView(banner),4000);
                }
            }
        } catch (Exception e) {
            if (foreground != null && !command.equals("poll")) new Ui(foreground).toast("Friends unavailable.");
            ok=false;
        } finally {
            handler.removeCallbacks(poll);
            if (foreground != null && (panel != null || state.optBoolean("online"))) handler.postDelayed(poll,500);
        }
        return ok;
    }

    private static final class Panel {
        final Dialog dialog;
        final Ui ui;
        final LinearLayout body;
        final Lan multicast;
        String selected;
        EditText draft;
        Panel(Activity activity) {
            ui=new Ui(activity);
            multicast=new Lan(activity);
            dialog=new Dialog(activity,android.R.style.Theme_Material_NoActionBar);
            Window window=dialog.getWindow();
            window.setBackgroundDrawable(new ColorDrawable(0xfa101125));
            window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
            body=ui.box(false);
            ui.safeArea(body,18);
            dialog.setContentView(body);
            dialog.setOnDismissListener(d -> {
                multicast.close();
                if (panel == this) {
                    panel=null;
                    update("focus:");
                    update("browse:off");
                }
            });
            dialog.setOnKeyListener((d,key,event) -> {
                if (key!=KeyEvent.KEYCODE_BACK || selected==null) return false;
                if (event.getAction()==KeyEvent.ACTION_UP) back();
                return true;
            });
        }
        void back(){selected=null;draft=null;update("focus:");}
        TextView lanBadge(){
            TextView badge=ui.label("LAN",11,MINT,true);
            badge.setPadding(ui.dp(7),ui.dp(2),ui.dp(7),ui.dp(2));
            badge.setBackground(ui.background(0x28d5ff78,999));
            return badge;
        }
        View personRow(String name,String subtitle,boolean accent,boolean onLan,Runnable action){
            LinearLayout row=ui.box(true);
            row.setPadding(ui.dp(14),ui.dp(10),ui.dp(14),ui.dp(10));
            row.setBackground(ui.background(CARD,14));
            LinearLayout text=ui.box(false);
            text.setGravity(Gravity.START);
            text.addView(ui.label(name,15,WHITE,true));
            ui.gap(text,3);
            text.addView(ui.label(subtitle,12,accent?MINT:DIM,false));
            row.addView(text,new LinearLayout.LayoutParams(0,WRAP,1));
            if(onLan){
                ui.gap(row,8);
                row.addView(lanBadge());
            }
            row.setOnClickListener(v->action.run());
            return row;
        }
        void render(){
            String input=draft==null?"":draft.getText().toString();
            boolean focused=draft!=null && draft.hasFocus();
            body.removeAllViews();
            JSONArray rows=state.optJSONArray("threads");
            JSONObject current=null;
            if(rows!=null && selected!=null)for(int i=0;i<rows.length();i++){
                JSONObject row=rows.optJSONObject(i);
                if(row!=null && selected.equals(row.optString("key")))current=row;
            }
            if(current==null){selected=null;draft=null;}
            LinearLayout header=ui.box(true);
            header.addView(ui.label(current==null?"Friends & messages":current.optString("name"),19,WHITE,true),
                new LinearLayout.LayoutParams(0,WRAP,1));
            if(current!=null && current.optBoolean("lan")){
                ui.gap(header,8);
                header.addView(lanBadge());
                ui.gap(header,8);
            }
            header.addView(ui.button(selected==null?"Done":"Back",false,()->{
                if(selected==null)dialog.dismiss();else back();
            }));
            body.addView(header,MATCH,WRAP);
            ui.gap(body,12);
            ScrollView scroll=new ScrollView(ui.context);
            LinearLayout content=ui.box(false);
            scroll.addView(content,MATCH,WRAP);
            body.addView(scroll,new LinearLayout.LayoutParams(MATCH,0,1));
            if(current==null){
                boolean online=state.optBoolean("online");
                boolean lanEnabled=state.optBoolean("lan_enabled",true);
                boolean lanVisible=state.optBoolean("lan_visible",true);
                content.addView(ui.label(online ? (state.optBoolean("connected")?"Online · Friends only":"Connecting…"):"Invisible",16,MINT,true));
                ui.gap(content,8);
                content.addView(ui.label("Only accepted friends see when you’re online. Visible on local network lets people on the same network find and message you directly. Leaving the app turns online status off.",14,DIM,false));
                ui.gap(content,10);
                content.addView(ui.button(online?"Appear invisible":"Go online",!online,()->update("presence")),MATCH,WRAP);
                if (lanEnabled) {
                    ui.gap(content,10);
                    content.addView(ui.button("Visible on local network   ·   "+(lanVisible?"On":"Off"),
                        false,()->update("lan_presence")),MATCH,WRAP);
                }
                ui.gap(content,10);
                String mode=state.optString("requests");
                String label="off".equals(mode)?"Off":"recent".equals(mode)?"Recent players":"Everyone";
                content.addView(ui.button("Friend requests   ·   "+label,false,()->update("requests")),MATCH,WRAP);
                ui.gap(content,6);
                content.addView(ui.label("off".equals(mode)?"Incoming friend requests are turned off.":
                    ("recent".equals(mode)?"Only verified players from the last 7 days can send a friend request. ":"Anyone can send a private friend request. ")+
                    "Up to 20 pending requests, one per player per week.",13,DIM,false));
                ui.gap(content,10);
                content.addView(ui.button("Message alerts   ·   "+(state.optBoolean("notify")?"On":"Off"),
                    false,()->update("messages")),MATCH,WRAP);
                if(!state.isNull("error"))content.addView(ui.label(state.optString("error"),13,DIM,false));
                boolean hasLanThread=false;
                if (rows!=null) for(int j=0;j<2;j++){
                    boolean first=true;
                    for(int i=0;i<rows.length();i++){
                        JSONObject row=rows.optJSONObject(i);
                        if(row==null)continue;
                        boolean isReq=row.optBoolean("request");
                        boolean isFriend=row.optBoolean("friend",!isReq);
                        if(j==0 && (!isFriend || isReq))continue;
                        if(j==1 && !isReq)continue;
                        if(first){ui.gap(content,20);content.addView(ui.label(j==1?"Friend requests":"Players",16,WHITE,true));first=false;}
                        ui.gap(content,7);
                        boolean onLan=row.optBoolean("lan");
                        if(onLan)hasLanThread=true;
                        boolean rowOnline=row.optBoolean("online");
                        String rawStatus=row.optString("status","");
                        String info;
                        if(row.optInt("unread")>0)info="New message";
                        else if(j==1)info="Friend request";
                        else if(rowOnline)info=rawStatus.isEmpty()?"Online":rawStatus;
                        else info="Offline";
                        boolean accent=j==0 && (rowOnline || row.optInt("unread")>0);
                        String rowKey=row.optString("key");
                        content.addView(personRow(row.optString("name"),info,accent,onLan,()->{
                            selected=rowKey;update("focus:"+selected);
                        }),MATCH,WRAP);
                    }
                }
                if (lanEnabled) {
                    ui.gap(content,20);
                    LinearLayout lanHeader=ui.box(true);
                    lanHeader.addView(ui.label("Local network",16,WHITE,true),
                        new LinearLayout.LayoutParams(0,WRAP,1));
                    lanHeader.addView(ui.button("Refresh",false,()->update("lan:refresh")));
                    content.addView(lanHeader,MATCH,WRAP);
                    int shown=0;
                    if (rows!=null) for(int i=0;i<rows.length();i++){
                        JSONObject row=rows.optJSONObject(i);
                        if(row==null)continue;
                        if(row.optBoolean("friend")||row.optBoolean("request"))continue;
                        ui.gap(content,7);
                        String info;
                        if(row.optInt("unread")>0)info="New message";
                        else if(row.optBoolean("outgoing"))info="Request sent";
                        else if(row.optBoolean("lan"))info="On local network";
                        else info="Offline";
                        String peerKey=row.optString("key");
                        boolean onLan=row.optBoolean("lan");
                        content.addView(personRow(row.optString("name"),info,onLan && !row.optBoolean("outgoing"),onLan,()->{
                            selected=peerKey;update("focus:"+selected);
                        }),MATCH,WRAP);
                        shown++;
                    }
                    if(shown==0){
                        ui.gap(content,6);
                        content.addView(ui.label(
                            hasLanThread?"Everyone nearby is already in your list.":"No one else on your local network yet.",
                            13,DIM,false));
                    }
                }
                return;
            }
            boolean isFriend=current.optBoolean("friend",!current.optBoolean("request"));
            boolean signedIn=state.optBoolean("signed_in");
            boolean onlineMode=state.optBoolean("online");
            String peerKey=current.optString("key");
            if(!isFriend && !current.optBoolean("request")){
                LinearLayout bar=ui.box(true);
                bar.addView(ui.label(current.optBoolean("lan")?"On your local network":"Offline",14,MINT,true),
                    new LinearLayout.LayoutParams(0,WRAP,1));
                if(signedIn){
                    if(current.optBoolean("outgoing"))
                        bar.addView(ui.button("Cancel request",false,()->update("friend:cancel:"+peerKey)));
                    else
                        bar.addView(ui.button("Add friend",false,()->update("friend:add:"+peerKey)));
                }
                content.addView(bar,MATCH,WRAP);
                ui.gap(content,10);
            }
            JSONArray messages=current.optJSONArray("messages");
            if(messages!=null)for(int i=0;i<messages.length();i++){
                JSONObject msg=messages.optJSONObject(i);
                if(msg==null)continue;
                boolean mine=msg.optBoolean("mine");
                TextView text=ui.label(visible(msg.optString("text"),"Private link"),15,mine?MINT:WHITE,false);
                text.setPadding(ui.dp(12),ui.dp(10),ui.dp(12),ui.dp(10));
                text.setBackground(ui.background(CARD,12));
                content.addView(text,new LinearLayout.LayoutParams(WRAP,WRAP){{gravity=mine?Gravity.END:Gravity.START;}});
                if (msg.optBoolean("failed")) {
                    TextView status=ui.label("Delivery unconfirmed",12,WHITE,false);
                    status.setGravity(Gravity.END);
                    content.addView(status,MATCH,WRAP);
                }
                ui.gap(content,8);
            }
            scroll.post(()->scroll.fullScroll(View.FOCUS_DOWN));
            if(!signedIn){
                body.addView(ui.label("Go online to chat directly on your local network.",14,DIM,false));
                ui.gap(body,8);
                body.addView(ui.button("Go online",true,()->update("presence:online")),MATCH,WRAP);
            }else if(current.optBoolean("request")){
                body.addView(ui.label("Accept this friend request to save them in your friends list.",14,DIM,false));
                ui.gap(body,8);
                LinearLayout actions=ui.box(true);
                actions.addView(ui.button("Decline",false,()->update("decline:"+selected)),new LinearLayout.LayoutParams(0,WRAP,1));
                ui.gap(actions,10);
                actions.addView(ui.button("Accept",true,()->update("accept:"+selected)),new LinearLayout.LayoutParams(0,WRAP,1));
                body.addView(actions,MATCH,WRAP);
            }else{
                boolean lanVisible=state.optBoolean("lan_visible",true);
                boolean needsLanVisible=!isFriend && !lanVisible;
                boolean canSend=current.optBoolean("online") && onlineMode && !needsLanVisible;
                LinearLayout actions=ui.box(true);
                draft=new EditText(ui.context);
                draft.setHint(canSend?"Message":(!onlineMode?"Appear online to send":(needsLanVisible?"Turn on Visible on local network to message":"Offline")));
                draft.setEnabled(canSend);
                draft.setSingleLine(true);
                draft.setText(input);
                draft.setSelection(input.length());
                draft.setImeOptions(EditorInfo.IME_ACTION_SEND|EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING);
                draft.setOnEditorActionListener((v,a,e)->{if(a!=EditorInfo.IME_ACTION_SEND)return false; send();return true;});
                actions.addView(draft,new LinearLayout.LayoutParams(0,WRAP,1));
                Button send=ui.button("Send",true,this::send);
                send.setEnabled(canSend);
                actions.addView(send);
                body.addView(actions,MATCH,WRAP);
                if(focused)draft.requestFocus();
            }
        }
        void send() {
            if(draft==null||selected==null)return;
            String text=draft.getText().toString().trim();
            if(text.isEmpty())return;
            String quoted=JSONObject.quote(text);
            StringBuilder ascii=new StringBuilder();
            for(int i=0;i<quoted.length();i++){
                char c=quoted.charAt(i);
                if(c>127)ascii.append(String.format(java.util.Locale.ROOT,"\\u%04x",(int)c));else ascii.append(c);
            }
            if(ascii.length()>4000){ui.toast("Shorten your message.");return;}
            if(update("send:"+selected+":"+ascii) && draft!=null)draft.setText("");
        }
    }

    @Override public void onActivityResumed(Activity a){
        foreground=a;
        handler.removeCallbacks(offline);
        if(panel!=null || state.optBoolean("online"))update(panel!=null && panel.selected!=null?"focus:"+panel.selected:"poll");
    }
    @Override public void onActivityPaused(Activity a){
        if(foreground!=a)return;
        foreground=null;
        if(panel!=null && panel.selected!=null)update("focus:");
        handler.removeCallbacks(poll);
        handler.postDelayed(offline,4000);
    }
    @Override public void onActivityDestroyed(Activity a){
        if(panel!=null && panel.ui.context==a)panel.dialog.dismiss();
    }
    @Override public void onActivityCreated(Activity a,Bundle b){}
    @Override public void onActivityStarted(Activity a){}
    @Override public void onActivityStopped(Activity a){}
    @Override public void onActivitySaveInstanceState(Activity a,Bundle b){}
}
