package to.iris.games;

import android.media.*;
import java.nio.ByteBuffer;

// One short nonblocking write per frame. Silent games never start an audio device.
final class Sound implements AutoCloseable {
    private static final int TARGET = 1920;
    private AudioTrack track;
    private ByteBuffer pcm;
    private int written;
    private boolean unavailable;

    void fill(long handle, boolean audible, boolean muted) {
        if (muted) { close(); return; }
        if (unavailable || (!audible && track == null)) return;
        try {
            if (track == null) {
                int minimum = AudioTrack.getMinBufferSize(48000,AudioFormat.CHANNEL_OUT_STEREO,AudioFormat.ENCODING_PCM_FLOAT);
                track = new AudioTrack.Builder().setAudioAttributes(new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_GAME).build())
                    .setAudioFormat(new AudioFormat.Builder().setSampleRate(48000)
                        .setChannelMask(AudioFormat.CHANNEL_OUT_STEREO).setEncoding(AudioFormat.ENCODING_PCM_FLOAT).build())
                    .setBufferSizeInBytes(Math.max(TARGET*8,minimum)).build();
                pcm = ByteBuffer.allocateDirect(TARGET*8);
                written = 0;
                track.play();
            }
            int frames = TARGET - Math.max(0, written - track.getPlaybackHeadPosition());
            if (frames <= 0) return;
            Native.mix(handle,pcm,frames);
            pcm.clear();
            int bytes = track.write(pcm, frames*8, AudioTrack.WRITE_NON_BLOCKING);
            if (bytes < 0) close();
            else written += bytes/8;
        } catch (IllegalStateException | IllegalArgumentException e) {
            unavailable = true;
            close();
        }
    }
    @Override public void close() {
        if (track != null) {
            track.release();
            track = null;
            pcm = null;
        }
    }
}
