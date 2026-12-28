package to.iris.games;

import android.view.Surface;
import java.nio.ByteBuffer;

final class Native {
    static { System.loadLibrary("iris_games"); }
    static native byte[] request(String root, String op, String input);
    static native long open(Surface surface, String root, String id, String mode);
    static native void host(long handle, String action, int limit);
    static native int frame(long handle, ByteBuffer input, float dt, int width, int height, float scale);
    static native int busyMs(long handle);
    static native void setPaused(long handle, boolean paused);
    static native void mix(long handle, ByteBuffer pcm, int frames);
    static native byte[] status(long handle, boolean players);
    static native byte[] chatMessages(long handle);
    static native byte[] sendChat(long handle, String text, String name);
    static native void sendVoice(long handle, byte[] opus, int len, int seq, int tsMs);
    static native int popVoice(long handle, int[] meta, byte[] buf);
    static native void close(long handle);
}
