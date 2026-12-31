// The private Player activity owns one handle on its render thread. A package
// never sees a JNI environment, an address, or a reference to the Android view.
#include <android/native_window_jni.h>
#include <jni.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern void ig_free(char *);
extern char *ig_request(const char *, const char *, const char *);
extern void *ig_open(void *, const char *, const char *, const char *, char **);
extern char *ig_host(void *, const char *, uint16_t);
extern char *ig_frame(void *, const uint8_t *, float, uint32_t, uint32_t, float, uint32_t *);
extern uint32_t ig_busy_ms(const void *);
extern void ig_set_paused(const void *, bool);
extern void ig_mix(void *, float *, size_t);
extern char *ig_status(void *, bool);
extern char *ig_chat_messages(void *);
extern char *ig_send_chat(void *, const char *, const char *);
extern void ig_send_voice(void *, const uint8_t *, uint32_t, uint32_t, uint32_t);
extern int32_t ig_pop_voice(void *, int32_t *, uint8_t *, uint32_t);
extern char *ig_close(void *);

typedef struct {
    ANativeWindow *window;
    void *game;
} Player;

#define API(name) JNIEXPORT JNICALL Java_to_iris_games_Native_##name

static void fail(JNIEnv *env, const char *reason) {
    if (!(*env)->ExceptionCheck(env)) {
        jclass exception = (*env)->FindClass(env, "java/lang/IllegalStateException");
        if (exception) (*env)->ThrowNew(env, exception, reason);
    }
}

static void check(JNIEnv *env, char *error) {
    if (!error) return;
    fail(env, error);
    ig_free(error);
}

// Convert JNI UTF-16 directly to standard UTF-8 (handling non-BMP surrogate pairs
// such as emoji, and rejecting embedded NUL or unpaired surrogates).
static int copy(JNIEnv *env, jstring input, char *out, size_t capacity) {
    if (!input || capacity == 0) {
        fail(env, "Invalid input");
        return 0;
    }
    jsize len = (*env)->GetStringLength(env, input);
    const jchar *chars = (*env)->GetStringChars(env, input, NULL);
    if (!chars) return 0;
    size_t pos = 0;
    int ok = 1;
    for (jsize i = 0; i < len; i++) {
        uint32_t cp = chars[i];
        if (cp == 0) {
            ok = 0;
            break;
        }
        if (cp >= 0xD800 && cp <= 0xDBFF) {
            if (i + 1 >= len) {
                ok = 0;
                break;
            }
            uint32_t lo = chars[++i];
            if (lo < 0xDC00 || lo > 0xDFFF) {
                ok = 0;
                break;
            }
            cp = 0x10000 + (((cp - 0xD800) << 10) | (lo - 0xDC00));
        } else if (cp >= 0xDC00 && cp <= 0xDFFF) {
            ok = 0;
            break;
        }
        size_t need = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
        if (pos + need >= capacity) {
            ok = 0;
            break;
        }
        if (need == 1) {
            out[pos++] = (char)cp;
        } else if (need == 2) {
            out[pos++] = (char)(0xC0 | (cp >> 6));
            out[pos++] = (char)(0x80 | (cp & 0x3F));
        } else if (need == 3) {
            out[pos++] = (char)(0xE0 | (cp >> 12));
            out[pos++] = (char)(0x80 | ((cp >> 6) & 0x3F));
            out[pos++] = (char)(0x80 | (cp & 0x3F));
        } else {
            out[pos++] = (char)(0xF0 | (cp >> 18));
            out[pos++] = (char)(0x80 | ((cp >> 12) & 0x3F));
            out[pos++] = (char)(0x80 | ((cp >> 6) & 0x3F));
            out[pos++] = (char)(0x80 | (cp & 0x3F));
        }
    }
    (*env)->ReleaseStringChars(env, input, chars);
    if (!ok) {
        fail(env, "Invalid input");
        return 0;
    }
    out[pos] = '\0';
    return 1;
}

// Ordinary UTF-8 bytes support non-BMP game titles without modified UTF-8.
static jbyteArray result(JNIEnv *env, char *text) {
    size_t size = strlen(text);
    jbyteArray bytes = NULL;
    if (size > 16 * 1024 * 1024) {
        fail(env, "Response too large");
    } else {
        bytes = (*env)->NewByteArray(env, (jsize)size);
        if (bytes) (*env)->SetByteArrayRegion(env, bytes, 0, (jsize)size, (const jbyte *)text);
    }
    ig_free(text);
    return bytes;
}

jbyteArray API(request)(JNIEnv *env, jclass cls, jstring root, jstring op, jstring arg) {
    char dir[1024], key[32], input[4096];
    if (!copy(env, root, dir, sizeof dir) || !copy(env, op, key, sizeof key)
        || !copy(env, arg, input, sizeof input)) return NULL;
    return result(env, ig_request(dir, key, input));
}

jlong API(open)(JNIEnv *env, jclass cls, jobject surface, jstring root, jstring id, jstring mode) {
    char dir[1024], name[65], session[256];
    if (!copy(env, root, dir, sizeof dir) || !copy(env, id, name, sizeof name)
        || !copy(env, mode, session, sizeof session)) return 0;
    Player *p = calloc(1, sizeof *p);
    if (!p || !(p->window = ANativeWindow_fromSurface(env, surface))) {
        free(p);
        fail(env, "Window unavailable");
        return 0;
    }
    char *error = NULL;
    p->game = ig_open(p->window, dir, name, session, &error);
    if (!p->game) {
        ANativeWindow_release(p->window);
        free(p);
        check(env, error);
        return 0;
    }
    return (jlong)(intptr_t)p;
}

void API(host)(JNIEnv *env, jclass cls, jlong handle, jstring action, jint limit) {
    Player *p = (Player *)(intptr_t)handle;
    char name[16];
    if (!p) {
        fail(env, "Invalid hosting settings");
        return;
    }
    if (!copy(env, action, name, sizeof name)) return;
    int needs_limit = strcmp(name, "deactivate") != 0
        && strcmp(name, "stop") != 0
        && strcmp(name, "solo") != 0;
    if (needs_limit && (limit < 2 || limit > 64)) {
        fail(env, "Invalid hosting settings");
        return;
    }
    uint16_t clamped = limit < 0 ? 0 : (limit > 64 ? 64 : (uint16_t)limit);
    check(env, ig_host(p->game, name, clamped));
}

jint API(frame)(JNIEnv *env, jclass cls, jlong handle, jobject input, jfloat dt, jint w, jint h, jfloat scale) {
    Player *p = (Player *)(intptr_t)handle;
    uint8_t *bytes = (*env)->GetDirectBufferAddress(env, input);
    if (!p || !bytes || (*env)->GetDirectBufferCapacity(env, input) != 128 || w <= 0 || h <= 0) {
        fail(env, "Invalid game frame");
        return 0;
    }
    uint32_t flags = 0;
    check(env, ig_frame(p->game, bytes, dt, w, h, scale, &flags));
    return (jint)flags;
}

jint API(busyMs)(JNIEnv *env, jclass cls, jlong handle) {
    Player *p = (Player *)(intptr_t)handle;
    return p ? (jint)ig_busy_ms(p->game) : 0;
}

void API(setPaused)(JNIEnv *env, jclass cls, jlong handle, jboolean paused) {
    Player *p = (Player *)(intptr_t)handle;
    if (p) ig_set_paused(p->game, paused != 0);
}

void API(mix)(JNIEnv *env, jclass cls, jlong handle, jobject pcm, jint frames) {
    Player *p = (Player *)(intptr_t)handle;
    float *out = (*env)->GetDirectBufferAddress(env, pcm);
    if (!p || !out || (uintptr_t)out % sizeof(float) || frames < 1 || frames > 4096 ||
        (*env)->GetDirectBufferCapacity(env, pcm) < (jlong)frames * 8) {
        fail(env, "Invalid audio buffer");
        return;
    }
    ig_mix(p->game, out, (size_t)frames);
}

jbyteArray API(status)(JNIEnv *env, jclass cls, jlong handle, jboolean players) {
    Player *p = (Player *)(intptr_t)handle;
    return p ? result(env, ig_status(p->game, players != 0)) : NULL;
}

jbyteArray API(chatMessages)(JNIEnv *env, jclass cls, jlong handle) {
    Player *p = (Player *)(intptr_t)handle;
    return p ? result(env, ig_chat_messages(p->game)) : NULL;
}

jbyteArray API(sendChat)(JNIEnv *env, jclass cls, jlong handle, jstring text, jstring name) {
    Player *p = (Player *)(intptr_t)handle;
    char body[1024], sender[128];
    if (!p || !copy(env, text, body, sizeof body) || !copy(env, name, sender, sizeof sender)) {
        return NULL;
    }
    return result(env, ig_send_chat(p->game, body, sender));
}

void API(sendVoice)(JNIEnv *env, jclass cls, jlong handle, jbyteArray opus, jint len, jint seq, jint tsMs) {
    Player *p = (Player *)(intptr_t)handle;
    if (!p || !opus || len <= 0 || len > 600) return;
    uint8_t buf[600];
    (*env)->GetByteArrayRegion(env, opus, 0, len, (jbyte *)buf);
    if ((*env)->ExceptionCheck(env)) return;
    ig_send_voice(p->game, buf, (uint32_t)len, (uint32_t)seq, (uint32_t)tsMs);
}

jint API(popVoice)(JNIEnv *env, jclass cls, jlong handle, jintArray meta, jbyteArray out) {
    Player *p = (Player *)(intptr_t)handle;
    if (!p || !meta || !out) return 0;
    jsize cap = (*env)->GetArrayLength(env, out);
    if (cap <= 0 || (*env)->GetArrayLength(env, meta) < 3) return 0;
    uint8_t buf[600];
    uint32_t lim = cap > 600 ? 600 : (uint32_t)cap;
    int32_t header[3] = {0, 0, 0};
    int32_t n = ig_pop_voice(p->game, header, buf, lim);
    if (n <= 0 || n > (int32_t)lim) return 0;
    (*env)->SetIntArrayRegion(env, meta, 0, 3, (const jint *)header);
    (*env)->SetByteArrayRegion(env, out, 0, n, (const jbyte *)buf);
    return (jint)n;
}

void API(close)(JNIEnv *env, jclass cls, jlong handle) {
    Player *p = (Player *)(intptr_t)handle;
    if (p) {
        char *error = ig_close(p->game);
        ANativeWindow_release(p->window);
        free(p);
        check(env, error);
    }
}
