package to.iris.games;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.AudioTrack;
import android.media.MediaCodec;
import android.media.MediaFormat;
import android.media.MediaRecorder;
import android.media.audiofx.AcousticEchoCanceler;
import android.media.audiofx.NoiseSuppressor;
import android.os.Build;
import android.os.Process;
import android.os.SystemClock;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentLinkedQueue;

final class Voice implements AutoCloseable {
    static final int SAMPLE_RATE = 48000;
    static final int FRAME_SAMPLES = 960; // 20 ms mono
    static final int MAX_VOICE_BYTES = 600;
    private static final int VOICE_BITRATE = 24000;
    private static final float VAD_THRESHOLD = 0.0045f;
    private static final long VAD_HANGOVER_MS = 340L;
    private static final long PTT_HANGOVER_MS = 160L;
    private static final float SIGNAL_DETECT_RMS = 0.001f;
    private static final long PTT_SILENCE_WARN_MS = 1200L;
    private static final long OPEN_SILENCE_WARN_MS = 3000L;
    private static final long LEVEL_EMIT_MS = 65L;
    private static final long IDLE_PEER_MS = 5000L;

    static final class MicDevice {
        final int id;
        final String label;
        MicDevice(int id, String label) {
            this.id = id;
            this.label = label;
        }
        @Override public String toString() { return label; }
    }

    static final class OutPacket {
        final byte[] opus;
        final int seq;
        final int tsMs;
        OutPacket(byte[] opus, int seq, int tsMs) {
            this.opus = opus;
            this.seq = seq;
            this.tsMs = tsMs;
        }
    }

    private static final class InPacket {
        final int peerId;
        final int seq;
        final byte[] opus;
        InPacket(int peerId, int seq, byte[] opus) {
            this.peerId = peerId;
            this.seq = seq;
            this.opus = opus;
        }
    }

    private static final class PeerDecoder {
        MediaCodec codec;
        boolean hasLastSeq;
        int lastSeq;
        long lastPacketMs;
        void release() {
            if (codec != null) {
                try { codec.stop(); } catch (Exception ignored) {}
                try { codec.release(); } catch (Exception ignored) {}
                codec = null;
            }
        }
    }

    interface Listener {
        void onVoiceState(float level, boolean noSignal, boolean talking, String error);
    }

    static float normalizeRms(float rms) {
        if (!Float.isFinite(rms) || rms <= 0f) return 0f;
        return Math.min(1f, (float) Math.sqrt(rms / 0.12f));
    }

    static List<MicDevice> listInputs(Context context) {
        ArrayList<MicDevice> out = new ArrayList<>();
        out.add(new MicDevice(0, "System default"));
        AudioManager am = context.getSystemService(AudioManager.class);
        if (am == null) return out;
        AudioDeviceInfo[] devs = am.getDevices(AudioManager.GET_DEVICES_INPUTS);
        if (devs == null) return out;
        int unnamed = 1;
        for (AudioDeviceInfo dev : devs) {
            if (dev == null) continue;
            CharSequence prod = dev.getProductName();
            String base = prod != null && prod.length() > 0 ? prod.toString().trim() : ("Microphone " + (unnamed++));
            String kind = deviceTypeLabel(dev.getType());
            String label = kind.isEmpty() || base.toLowerCase().contains(kind.toLowerCase()) ? base : (base + " (" + kind + ")");
            out.add(new MicDevice(dev.getId(), label));
        }
        return out;
    }

    private static String deviceTypeLabel(int type) {
        switch (type) {
            case AudioDeviceInfo.TYPE_BUILTIN_MIC: return "Built-in";
            case AudioDeviceInfo.TYPE_WIRED_HEADSET: return "Headset";
            case AudioDeviceInfo.TYPE_USB_HEADSET:
            case AudioDeviceInfo.TYPE_USB_DEVICE: return "USB";
            case AudioDeviceInfo.TYPE_BLUETOOTH_SCO: return "Bluetooth";
            default: return "";
        }
    }

    private final Context context;
    private final Listener listener;
    private final ConcurrentLinkedQueue<OutPacket> outbound = new ConcurrentLinkedQueue<>();
    private final ConcurrentLinkedQueue<InPacket> inbound = new ConcurrentLinkedQueue<>();
    private final Object playLock = new Object();

    private volatile boolean listenEnabled = true;
    private volatile boolean speakEnabled = false;
    private volatile boolean openMode = false;
    private volatile int deviceId = 0;
    private volatile boolean pttHeld = false;
    private volatile long pttPressedMs = 0L;
    private volatile long pttReleasedMs = 0L;
    private volatile float pttPeakRms = 0f;

    private volatile boolean capturing = false;
    private volatile boolean captureRunning = false;
    private volatile boolean playRunning = false;
    private volatile float micLevel = 0f;
    private volatile boolean micNoSignal = false;
    private volatile boolean localTalking = false;
    private volatile String lastError = null;
    private Thread captureThread;
    private Thread playThread;

    Voice(Context context, Listener listener) {
        this.context = context.getApplicationContext();
        this.listener = listener;
    }

    boolean isCapturing() { return capturing; }
    boolean isLocalTalking() { return localTalking; }
    float micLevel() { return micLevel; }
    boolean micNoSignal() { return micNoSignal; }
    String error() { return lastError; }

    void setPttHeld(boolean held) {
        long now = SystemClock.elapsedRealtime();
        boolean was = pttHeld;
        pttHeld = held;
        if (held && !was) {
            pttPressedMs = now;
            pttPeakRms = 0f;
        } else if (!held && was) {
            pttReleasedMs = now;
        }
    }

    synchronized void configure(boolean online, boolean listen, boolean speak, boolean open, int preferredDeviceId) {
        boolean modeChanged = openMode != open;
        boolean deviceChanged = deviceId != preferredDeviceId;
        listenEnabled = online && listen;
        speakEnabled = online && speak;
        openMode = open;
        deviceId = preferredDeviceId;
        if (modeChanged) {
            micNoSignal = false;
            emitState();
        }
        if (listenEnabled) {
            ensurePlaybackThread();
        } else {
            stopPlaybackThread();
        }
        if (speakEnabled) {
            if (!captureRunning || deviceChanged) {
                stopCaptureThread();
                startCaptureThread();
            }
        } else {
            stopCaptureThread();
        }
    }

    OutPacket pollOutbound() {
        return outbound.poll();
    }

    void receivePacket(int peerId, int seq, byte[] opus) {
        if (!listenEnabled || opus == null || opus.length == 0 || opus.length > MAX_VOICE_BYTES) return;
        if (inbound.size() >= 128) inbound.poll();
        inbound.offer(new InPacket(peerId, seq, opus));
        synchronized (playLock) {
            playLock.notifyAll();
        }
    }

    private void emitState() {
        if (listener != null) {
            listener.onVoiceState(micLevel, micNoSignal, localTalking, lastError);
        }
    }

    private AudioDeviceInfo findInputDevice(int targetId) {
        if (targetId <= 0) return null;
        AudioManager am = context.getSystemService(AudioManager.class);
        if (am == null) return null;
        AudioDeviceInfo[] devs = am.getDevices(AudioManager.GET_DEVICES_INPUTS);
        if (devs == null) return null;
        for (AudioDeviceInfo dev : devs) {
            if (dev != null && dev.getId() == targetId) return dev;
        }
        return null;
    }

    private void startCaptureThread() {
        lastError = null;
        captureRunning = true;
        final int targetDev = deviceId;
        captureThread = new Thread(() -> runCapture(targetDev), "Iris Voice Capture");
        captureThread.start();
    }

    private void stopCaptureThread() {
        captureRunning = false;
        Thread t = captureThread;
        captureThread = null;
        if (t != null) {
            t.interrupt();
            try { t.join(400); } catch (InterruptedException ignored) { Thread.currentThread().interrupt(); }
        }
        capturing = false;
        pttHeld = false;
        localTalking = false;
        micLevel = 0f;
        micNoSignal = false;
        outbound.clear();
        emitState();
    }

    private void runCapture(int targetDev) {
        Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO);
        AudioRecord record = null;
        AcousticEchoCanceler aec = null;
        NoiseSuppressor ns = null;
        MediaCodec encoder = null;
        try {
            int minBuf = AudioRecord.getMinBufferSize(
                SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
            int bufBytes = Math.max(minBuf, FRAME_SAMPLES * 2 * 4);
            record = new AudioRecord(
                MediaRecorder.AudioSource.VOICE_COMMUNICATION,
                SAMPLE_RATE,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
                bufBytes
            );
            if (record.getState() != AudioRecord.STATE_INITIALIZED) {
                lastError = "Could not open microphone.";
                emitState();
                return;
            }
            if (AcousticEchoCanceler.isAvailable()) {
                aec = AcousticEchoCanceler.create(record.getAudioSessionId());
                if (aec != null) aec.setEnabled(true);
            }
            if (NoiseSuppressor.isAvailable()) {
                ns = NoiseSuppressor.create(record.getAudioSessionId());
                if (ns != null) ns.setEnabled(true);
            }
            AudioDeviceInfo preferred = findInputDevice(targetDev);
            if (preferred != null) record.setPreferredDevice(preferred);

            if (Build.VERSION.SDK_INT >= 29) {
                try {
                    encoder = MediaCodec.createEncoderByType("audio/opus");
                    MediaFormat fmt = MediaFormat.createAudioFormat("audio/opus", SAMPLE_RATE, 1);
                    fmt.setInteger(MediaFormat.KEY_BIT_RATE, VOICE_BITRATE);
                    fmt.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, FRAME_SAMPLES * 4);
                    encoder.configure(fmt, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
                    encoder.start();
                } catch (Exception e) {
                    if (encoder != null) {
                        try { encoder.release(); } catch (Exception ignored) {}
                        encoder = null;
                    }
                    lastError = "Opus voice encoder unavailable on this device.";
                }
            } else {
                lastError = "Voice transmit requires Android 10 or newer.";
            }

            record.startRecording();
            capturing = true;
            emitState();

            short[] pcm = new short[FRAME_SAMPLES];
            byte[] pcmBytes = new byte[FRAME_SAMPLES * 2];
            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            long startedMs = SystemClock.elapsedRealtime();
            long lastEmitMs = 0L;
            long lastVoiceMs = 0L;
            boolean everHeardSignal = false;
            float smooth = 0f;
            boolean warn = false;
            boolean prevTalking = false;
            int outSeq = 0;

            int offset = 0;
            while (captureRunning && !Thread.currentThread().isInterrupted()) {
                int chunk = record.read(pcm, offset, FRAME_SAMPLES - offset, AudioRecord.READ_BLOCKING);
                if (chunk <= 0) continue;
                offset += chunk;
                if (offset < FRAME_SAMPLES) continue;
                int read = offset;
                offset = 0;
                double sum = 0.0;
                for (int i = 0; i < read; i++) {
                    float s = pcm[i] / 32768f;
                    sum += s * s;
                }
                float rms = (float) Math.sqrt(sum / read);
                long now = SystemClock.elapsedRealtime();
                float raw = normalizeRms(rms);
                smooth = raw >= smooth ? raw : (smooth * 0.72f + raw * 0.28f);
                if (rms >= SIGNAL_DETECT_RMS) {
                    everHeardSignal = true;
                    warn = false;
                }
                if (openMode) {
                    if (!everHeardSignal && now - startedMs >= OPEN_SILENCE_WARN_MS) {
                        warn = true;
                    }
                } else if (pttHeld) {
                    if (rms > pttPeakRms) pttPeakRms = rms;
                    if (pttPressedMs > 0 && now - pttPressedMs >= PTT_SILENCE_WARN_MS && pttPeakRms < SIGNAL_DETECT_RMS) {
                        warn = true;
                    }
                }

                boolean shouldSend;
                if (openMode) {
                    if (rms >= VAD_THRESHOLD) lastVoiceMs = now;
                    shouldSend = lastVoiceMs > 0 && now - lastVoiceMs <= VAD_HANGOVER_MS;
                } else {
                    shouldSend = pttHeld || (pttReleasedMs > 0 && now - pttReleasedMs <= PTT_HANGOVER_MS);
                }

                micLevel = smooth < 0.01f ? 0f : smooth;
                micNoSignal = warn;
                localTalking = shouldSend;
                if (now - lastEmitMs >= LEVEL_EMIT_MS || shouldSend != prevTalking) {
                    lastEmitMs = now;
                    prevTalking = shouldSend;
                    emitState();
                }

                if (!shouldSend || encoder == null || read != FRAME_SAMPLES) continue;

                int inIdx = encoder.dequeueInputBuffer(5000);
                if (inIdx >= 0) {
                    ByteBuffer inBuf = encoder.getInputBuffer(inIdx);
                    if (inBuf != null) {
                        inBuf.clear();
                        ByteBuffer.wrap(pcmBytes).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer().put(pcm);
                        inBuf.put(pcmBytes);
                        long ptsUs = (now - startedMs) * 1000L;
                        encoder.queueInputBuffer(inIdx, 0, pcmBytes.length, ptsUs, 0);
                    }
                }
                int outIdx;
                while ((outIdx = encoder.dequeueOutputBuffer(info, 0)) >= 0) {
                    if ((info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) == 0
                            && info.size > 0 && info.size <= MAX_VOICE_BYTES) {
                        ByteBuffer outBuf = encoder.getOutputBuffer(outIdx);
                        if (outBuf != null) {
                            byte[] opus = new byte[info.size];
                            outBuf.position(info.offset);
                            outBuf.get(opus, 0, info.size);
                            while (outbound.size() >= 16) outbound.poll();
                            outbound.offer(new OutPacket(opus, outSeq++, (int) Math.max(0L, now - startedMs)));
                        }
                    }
                    encoder.releaseOutputBuffer(outIdx, false);
                }
            }
        } catch (SecurityException sec) {
            lastError = "Microphone permission required.";
        } catch (Exception e) {
            lastError = "Microphone stopped.";
        } finally {
            capturing = false;
            localTalking = false;
            micLevel = 0f;
            if (aec != null) {
                try { aec.release(); } catch (Exception ignored) {}
            }
            if (ns != null) {
                try { ns.release(); } catch (Exception ignored) {}
            }
            if (record != null) {
                try { record.stop(); } catch (Exception ignored) {}
                try { record.release(); } catch (Exception ignored) {}
            }
            if (encoder != null) {
                try { encoder.stop(); } catch (Exception ignored) {}
                try { encoder.release(); } catch (Exception ignored) {}
            }
            emitState();
        }
    }

    private void ensurePlaybackThread() {
        if (playRunning) return;
        playRunning = true;
        playThread = new Thread(this::runPlayback, "Iris Voice Playback");
        playThread.start();
    }

    private void stopPlaybackThread() {
        playRunning = false;
        synchronized (playLock) {
            playLock.notifyAll();
        }
        Thread t = playThread;
        playThread = null;
        if (t != null) {
            t.interrupt();
            try { t.join(400); } catch (InterruptedException ignored) { Thread.currentThread().interrupt(); }
        }
        inbound.clear();
    }

    private static MediaCodec createOpusDecoder() throws Exception {
        MediaCodec dec = MediaCodec.createDecoderByType("audio/opus");
        MediaFormat fmt = MediaFormat.createAudioFormat("audio/opus", SAMPLE_RATE, 1);
        byte[] opusHead = new byte[] {
            'O','p','u','s','H','e','a','d',
            1, 1,
            0x38, 0x01, // 312 samples pre-skip LE
            (byte) 0x80, (byte) 0xbb, 0x00, 0x00, // 48000 Hz LE
            0, 0, 0
        };
        ByteBuffer csd1 = ByteBuffer.allocate(8).order(ByteOrder.nativeOrder()).putLong(6500000L);
        csd1.flip();
        ByteBuffer csd2 = ByteBuffer.allocate(8).order(ByteOrder.nativeOrder()).putLong(80000000L);
        csd2.flip();
        fmt.setByteBuffer("csd-0", ByteBuffer.wrap(opusHead));
        fmt.setByteBuffer("csd-1", csd1);
        fmt.setByteBuffer("csd-2", csd2);
        dec.configure(fmt, null, null, 0);
        dec.start();
        return dec;
    }

    private void runPlayback() {
        Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO);
        AudioTrack track = null;
        HashMap<Integer, PeerDecoder> peers = new HashMap<>();
        MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
        long lastPrune = SystemClock.elapsedRealtime();
        try {
            int minBuf = AudioTrack.getMinBufferSize(
                SAMPLE_RATE, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT);
            track = new AudioTrack.Builder()
                .setAudioAttributes(new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_GAME)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build())
                .setAudioFormat(new AudioFormat.Builder()
                    .setSampleRate(SAMPLE_RATE)
                    .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                    .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                    .build())
                .setBufferSizeInBytes(Math.max(minBuf, FRAME_SAMPLES * 2 * 4))
                .setTransferMode(AudioTrack.MODE_STREAM)
                .build();
            track.play();
            byte[] pcmOut = new byte[FRAME_SAMPLES * 2 * 3];

            while (playRunning && !Thread.currentThread().isInterrupted()) {
                InPacket pkt = inbound.poll();
                if (pkt == null) {
                    long now = SystemClock.elapsedRealtime();
                    if (now - lastPrune >= 2000L) {
                        lastPrune = now;
                        Iterator<Map.Entry<Integer, PeerDecoder>> it = peers.entrySet().iterator();
                        while (it.hasNext()) {
                            Map.Entry<Integer, PeerDecoder> e = it.next();
                            if (now - e.getValue().lastPacketMs > IDLE_PEER_MS) {
                                e.getValue().release();
                                it.remove();
                            }
                        }
                    }
                    synchronized (playLock) {
                        if (playRunning && inbound.isEmpty()) {
                            try { playLock.wait(250); } catch (InterruptedException e) { break; }
                        }
                    }
                    continue;
                }
                if (!listenEnabled) continue;
                long now = SystemClock.elapsedRealtime();
                PeerDecoder peer = peers.get(pkt.peerId);
                if (peer == null) {
                    try {
                        peer = new PeerDecoder();
                        peer.codec = createOpusDecoder();
                        peers.put(pkt.peerId, peer);
                    } catch (Exception e) {
                        continue;
                    }
                }
                if (peer.hasLastSeq && pkt.seq <= peer.lastSeq) {
                    int gap = peer.lastSeq - pkt.seq;
                    if (gap > 8 || now - peer.lastPacketMs > 1500L) {
                        try { peer.codec.flush(); } catch (Exception ignored) {}
                    } else {
                        continue;
                    }
                }
                peer.hasLastSeq = true;
                peer.lastSeq = pkt.seq;
                peer.lastPacketMs = now;
                try {
                    int inIdx = peer.codec.dequeueInputBuffer(5000);
                    if (inIdx >= 0) {
                        ByteBuffer inBuf = peer.codec.getInputBuffer(inIdx);
                        if (inBuf != null) {
                            inBuf.clear();
                            inBuf.put(pkt.opus);
                            peer.codec.queueInputBuffer(inIdx, 0, pkt.opus.length, now * 1000L, 0);
                        }
                    }
                    int outIdx;
                    while ((outIdx = peer.codec.dequeueOutputBuffer(info, 2000)) >= 0) {
                        if (info.size > 0) {
                            ByteBuffer outBuf = peer.codec.getOutputBuffer(outIdx);
                            if (outBuf != null) {
                                int n = Math.min(info.size, pcmOut.length);
                                outBuf.position(info.offset);
                                outBuf.get(pcmOut, 0, n);
                                track.write(pcmOut, 0, n, AudioTrack.WRITE_NON_BLOCKING);
                            }
                        }
                        peer.codec.releaseOutputBuffer(outIdx, false);
                    }
                } catch (Exception e) {
                    peer.release();
                    peers.remove(pkt.peerId);
                }
            }
        } catch (Exception ignored) {
        } finally {
            for (PeerDecoder p : peers.values()) p.release();
            peers.clear();
            if (track != null) {
                try { track.stop(); } catch (Exception ignored) {}
                try { track.release(); } catch (Exception ignored) {}
            }
        }
    }

    @Override public void close() {
        listenEnabled = false;
        speakEnabled = false;
        stopCaptureThread();
        stopPlaybackThread();
    }
}
