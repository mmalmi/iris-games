package to.iris.games;

import android.content.Context;
import android.graphics.*;
import android.view.*;
import java.nio.*;
import static android.view.KeyEvent.*;

// UI thread owns gestures. The game thread consumes a snapshot once per frame.
final class Controls extends View {
    private static final int[] KEY = {
        KEYCODE_W,KEYCODE_A,KEYCODE_S,KEYCODE_D,KEYCODE_SPACE,KEYCODE_SHIFT_LEFT,KEYCODE_CTRL_LEFT,
        KEYCODE_E,KEYCODE_Q,KEYCODE_F,KEYCODE_R,KEYCODE_C,KEYCODE_G,KEYCODE_B,KEYCODE_I,KEYCODE_TAB,
        KEYCODE_DPAD_UP,KEYCODE_DPAD_DOWN,KEYCODE_DPAD_LEFT,KEYCODE_DPAD_RIGHT,KEYCODE_ENTER,KEYCODE_ESCAPE,
        KEYCODE_1,KEYCODE_2,KEYCODE_3,KEYCODE_4,KEYCODE_5,KEYCODE_6,KEYCODE_7,KEYCODE_8,KEYCODE_9,KEYCODE_0,
        KEYCODE_X,KEYCODE_Z,KEYCODE_V,KEYCODE_H,KEYCODE_M,KEYCODE_N,KEYCODE_K,KEYCODE_L,KEYCODE_O,KEYCODE_U,
        KEYCODE_Y,KEYCODE_LEFT_BRACKET,KEYCODE_RIGHT_BRACKET,KEYCODE_MINUS,KEYCODE_EQUALS,KEYCODE_DEL,
        KEYCODE_J,KEYCODE_P,KEYCODE_T,KEYCODE_SLASH,KEYCODE_PERIOD,KEYCODE_COMMA,KEYCODE_GRAVE
    };
    private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final boolean pad, multiplayer, look;
    private final float scale;
    private int stick = -1, pointer = -1, jump = -1;
    private long held, pressed, direction, hat;
    private int buttons, clicks, padButtons, padClicks;
    private float dx,dy,x,y,moveX,moveY;
    final ByteBuffer packet = ByteBuffer.allocateDirect(128).order(ByteOrder.LITTLE_ENDIAN);

    Controls(Context app, String touch, boolean multiplayer, boolean pointerLock, float scale) {
        super(app);
        this.scale = scale;
        this.multiplayer = multiplayer;
        look = pointerLock || "fps".equals(touch);
        pad = "dpad".equals(touch) || "fps".equals(touch);
        setWillNotDraw(!pad);
        setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_YES);
    }

    synchronized boolean key(int key, boolean down) {
        switch (key) {
            case KEYCODE_BUTTON_A: key = KEYCODE_SPACE; break;
            case KEYCODE_BUTTON_B: key = KEYCODE_ESCAPE; break;
            case KEYCODE_BUTTON_X: key = KEYCODE_E; break;
            case KEYCODE_BUTTON_Y: key = KEYCODE_F; break;
            case KEYCODE_BUTTON_L1: key = KEYCODE_SHIFT_LEFT; break;
            case KEYCODE_BUTTON_R1: key = KEYCODE_ENTER; break;
            case KEYCODE_BUTTON_SELECT: key = KEYCODE_TAB; break;
            case KEYCODE_BUTTON_THUMBL: key = KEYCODE_CTRL_LEFT; break;
            case KEYCODE_BUTTON_THUMBR: key = KEYCODE_R; break;
            case KEYCODE_CTRL_RIGHT: key = KEYCODE_CTRL_LEFT; break;
            case KEYCODE_SHIFT_RIGHT: key = KEYCODE_SHIFT_LEFT; break;
        }
        for (int i=0; i<KEY.length; i++) {
            if (KEY[i] != key) continue;
            long mask = 1L << i;
            if (down && (held & mask) == 0) pressed |= mask;
            held = down ? held | mask : held & ~mask;
            return true;
        }
        return false;
    }
    synchronized void reset() {
        stick = pointer = jump = -1;
        held = pressed = direction = hat = 0;
        buttons = clicks = padButtons = padClicks = 0;
        dx = dy = moveX = moveY = 0;
        if (pad) invalidate();
    }
    private static float deadzone(float raw) {
        if (!Float.isFinite(raw)) return 0f;
        float c = Math.max(-1f, Math.min(1f, raw));
        float mag = Math.abs(c);
        if (mag <= 0.18f) return 0f;
        float scaled = (mag - 0.18f) / 0.82f;
        return c < 0f ? -scaled : scaled;
    }
    private void move(float mx, float my) {
        float length = Math.max(1f, (float)Math.hypot(mx,my));
        moveX = mx / length;
        moveY = my / length;
        long next = (moveY > .4 ? 1 : moveY < -.4 ? 4 : 0) | (moveX > .4 ? 8 : moveX < -.4 ? 2 : 0);
        pressed |= next & ~direction;
        direction = next;
        if (pad) invalidate();
    }
    synchronized void joystick(MotionEvent event) {
        move(deadzone(event.getAxisValue(MotionEvent.AXIS_X)), -deadzone(event.getAxisValue(MotionEvent.AXIS_Y)));
        dx += 12 * deadzone(event.getAxisValue(MotionEvent.AXIS_Z));
        dy += 12 * deadzone(event.getAxisValue(MotionEvent.AXIS_RZ));
        float hx = event.getAxisValue(MotionEvent.AXIS_HAT_X);
        float hy = event.getAxisValue(MotionEvent.AXIS_HAT_Y);
        long nextHat = (hy < -.5f ? 1L << 16 : hy > .5f ? 1L << 17 : 0L)
            | (hx < -.5f ? 1L << 18 : hx > .5f ? 1L << 19 : 0L);
        pressed |= nextHat & ~hat;
        hat = nextHat;
        float rt = Math.max(event.getAxisValue(MotionEvent.AXIS_RTRIGGER), event.getAxisValue(MotionEvent.AXIS_GAS));
        float lt = Math.max(event.getAxisValue(MotionEvent.AXIS_LTRIGGER), event.getAxisValue(MotionEvent.AXIS_BRAKE));
        int nextPadButtons = (rt > 0.25f ? 1 : 0) | (lt > 0.25f ? 2 : 0);
        padClicks |= nextPadButtons & ~padButtons;
        padButtons = nextPadButtons;
    }
    @Override public synchronized boolean onTouchEvent(MotionEvent event) {
        int action = event.getActionMasked(), index = event.getActionIndex();
        if (action == MotionEvent.ACTION_CANCEL) { reset(); return true; }
        if (action == MotionEvent.ACTION_DOWN || action == MotionEvent.ACTION_POINTER_DOWN) {
            float px = event.getX(index), py = event.getY(index);
            if (pad && stick < 0 && px < scale*160 && py > getHeight()-scale*160) {
                stick = event.getPointerId(index);
            } else if (pad && jump < 0 && Math.hypot(getWidth()-px-scale*82,getHeight()-py-scale*82) < scale*44) {
                jump = event.getPointerId(index);
                key(KEYCODE_SPACE,true);
            } else if (pointer < 0) {
                pointer = event.getPointerId(index);
                x = px/scale;
                y = py/scale;
                buttons = clicks = 1;
            }
        }
        for (int i=0; i<event.getPointerCount(); i++) {
            int id = event.getPointerId(i);
            boolean up = i == index && (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_POINTER_UP);
            float px = event.getX(i)/scale, py = event.getY(i)/scale;
            if (jump == id && up) {
                jump = -1;
                key(KEYCODE_SPACE,false);
            }
            if (stick == id) {
                if (up) { stick = -1; move(0,0); }
                else move((px-82)/46, (getHeight()/scale-82-py)/46);
            }
            if (pointer == id) {
                dx += px-x; dy += py-y;
                x = px; y = py;
                if (up) { pointer = -1; buttons = 0; }
            }
        }
        return true;
    }
    @Override public void onDraw(Canvas c) {
        if (!pad) return;
        float px=scale*82, py=getHeight()-px;
        paint.setColor(0x35ffffff);
        c.drawCircle(px,py,scale*58,paint);
        paint.setColor(0xccd5ff78);
        c.drawCircle(px+scale*46*moveX,py-scale*46*moveY,scale*21,paint);
        paint.setColor(0x65ffffff);
        c.drawCircle(getWidth()-px,py,scale*36,paint);
        paint.setColor(Ui.BG);
        paint.setTextSize(scale*12);
        paint.setTextAlign(Paint.Align.CENTER);
        c.drawText("Jump",getWidth()-px,py+4*scale,paint);
    }
    synchronized void snapshot(int width, int height, long nanos, boolean blocked, float sensitivity) {
        if (!look) sensitivity = 1f;
        packet.putInt(0,Math.round(width/scale)).putInt(4,Math.round(height/scale))
              .putFloat(8,scale).putInt(12,(blocked ? 0 : 38) | (multiplayer ? 16 : 0))
              .putLong(16,blocked ? 0 : held|direction|hat).putLong(24,blocked ? 0 : pressed)
              .putFloat(32,blocked ? 0 : dx*sensitivity).putFloat(36,blocked ? 0 : dy*sensitivity)
              .putFloat(40,blocked ? 0 : x).putFloat(44,blocked ? 0 : y)
              .putInt(52,blocked ? 0 : (buttons | padButtons) | ((clicks | padClicks) << 8))
              .putFloat(56,blocked ? 0 : moveX).putFloat(60,blocked ? 0 : moveY)
              .putDouble(80,nanos/1e6);
        pressed = 0;
        clicks = 0;
        padClicks = 0;
        dx = dy = 0;
    }
}
