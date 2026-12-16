package to.iris.games;

import android.app.Activity;
import android.content.Context;
import android.graphics.*;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.content.res.ColorStateList;
import android.os.Build;
import android.view.*;
import android.widget.*;

final class Ui {
    static final int BG = 0xff101125, CARD = 0xff20213c, DIM = 0xffb8b9d1;
    static final int MINT = 0xffd5ff78, WHITE = 0xfffafaff;
    static final int MATCH = ViewGroup.LayoutParams.MATCH_PARENT;
    static final int WRAP = ViewGroup.LayoutParams.WRAP_CONTENT;
    private static final java.util.regex.Pattern RAW_ID = java.util.regex.Pattern.compile(
        "(?i)(?:n(?:pub|hash|sec|profile|event|addr)1[a-z0-9]{12,}|[0-9a-f]{32,}|#(?:join|world|save)=)");
    static String visible(String value, String fallback) {
        return RAW_ID.matcher(value).find() ? fallback : value;
    }
    final Activity context;
    final float density;

    Ui(Activity context) {
        this.context = context;
        density = context.getResources().getDisplayMetrics().density;
    }
    int dp(int size) { return Math.round(density * size); }

    void safeArea(View view, int margin) {
        // Old Android versions inset content automatically. Android 15+ draws edge-to-edge.
        int m = dp(margin);
        view.setPadding(m, m, m, m);
        if (Build.VERSION.SDK_INT >= 35) {
            view.setOnApplyWindowInsetsListener((v, insets) -> {
                Insets safe = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                v.setPadding(m+safe.left, m+safe.top, m+safe.right, m+safe.bottom);
                return insets;
            });
        }
    }

    LinearLayout box(boolean horizontal) {
        LinearLayout row = new LinearLayout(context);
        row.setOrientation(horizontal ? LinearLayout.HORIZONTAL : LinearLayout.VERTICAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        return row;
    }
    GradientDrawable background(int color, int radius) {
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(color);
        shape.setCornerRadius(dp(radius));
        return shape;
    }
    TextView label(String name, int size, int color, boolean bold) {
        TextView text = new TextView(context);
        text.setText(name);
        text.setTextColor(color);
        text.setTextSize(size);
        text.setIncludeFontPadding(false);
        if (bold) text.setTypeface(Typeface.DEFAULT_BOLD);
        return text;
    }
    Button button(String name, boolean bright, Runnable action) {
        Button b = new Button(context);
        b.setAllCaps(false);
        b.setText(name);
        b.setTextSize(15);
        b.setMinWidth(0);
        b.setMinimumWidth(dp(46));
        b.setMinHeight(dp(46));
        b.setMinimumHeight(dp(46));
        b.setPadding(dp(13), 0, dp(13), 0);
        b.setTextColor(bright ? BG : WHITE);
        b.setBackground(new RippleDrawable(ColorStateList.valueOf(0x446a7299),
            background(bright ? MINT : CARD, 999), null));
        b.setOnClickListener(v -> action.run());
        return b;
    }
    void gap(LinearLayout row, int size) {
        row.addView(new Space(context), dp(size), dp(size));
    }
    void toast(String message) {
        Toast.makeText(context, message, Toast.LENGTH_LONG).show();
    }

    // Draw the bundled game's track and stars without a separate cover bitmap.
    static final class Stars extends View {
        final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        Stars(Context context) { super(context); }
        @Override public void onDraw(Canvas canvas) {
            float w = getWidth(), h = getHeight(), mid = h/2;
            paint.setShader(new LinearGradient(0,0,w,h,0xff29307e,0xff391e6e,Shader.TileMode.CLAMP));
            canvas.drawRoundRect(0,0,w,h,28,28,paint);
            paint.setShader(null);
            paint.setColor(0x88ffffff);
            for (int i=0; i<36; i++) {
                float y = h*((i*23+4)%97)/97;
                if (Math.abs(y-mid) > h*.13f)
                    canvas.drawCircle(w*((i*19+3)%89)/89,y,h*.004f*(1+i%3),paint);
            }
            paint.setColor(0x5588ffd8);
            canvas.drawRect(w*.07f,mid-2,w*.93f,mid+2,paint);
            paint.setColor(0x44a0ffd1);
            canvas.drawRect(w*.49f,h*.24f,w*.69f,h*.76f,paint);
            paint.setColor(MINT);
            for (float x : new float[]{w*.49f,w*.69f})
                canvas.drawRoundRect(x-3,h*.24f,x+3,h*.76f,3,3,paint);
            float x=w*.34f, r=h*.19f;
            paint.setColor(0x33ffda59);
            canvas.drawCircle(x,mid,r,paint);
            paint.setColor(0xffffdb61);
            canvas.drawRect(x-r*.14f,mid-r,x+r*.14f,mid+r,paint);
            canvas.drawRect(x-r,mid-r*.14f,x+r,mid+r*.14f,paint);
            canvas.drawRect(x-r*.42f,mid-r*.42f,x+r*.42f,mid+r*.42f,paint);
            paint.setColor(WHITE);
            canvas.drawRect(x-r*.2f,mid-r*.2f,x+r*.2f,mid+r*.2f,paint);
        }
    }
}
