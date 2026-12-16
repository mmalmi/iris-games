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
extern void ig_mix(void *, float *, size_t);
extern char *ig_status(void *, bool);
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

// Incoming values are app-private paths, ASCII routes or invite fragments.
// Reject a truncated string or an invalid private API call.
static int copy(JNIEnv *env, jstring input, char *out, size_t capacity) {
    if (!input || (*env)->GetStringUTFLength(env, input) >= (jint)capacity) {
        fail(env, "Invalid input");
        return 0;
    }
    const char *s = (*env)->GetStringUTFChars(env, input, NULL);
    if (!s) return 0;
    strcpy(out, s);
    (*env)->ReleaseStringUTFChars(env, input, s);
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
    if (!p || limit < 2 || limit > 64) {
        fail(env, "Invalid hosting settings");
        return;
    }
    if (copy(env, action, name, sizeof name)) check(env, ig_host(p->game, name, (uint16_t)limit));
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

void API(close)(JNIEnv *env, jclass cls, jlong handle) {
    Player *p = (Player *)(intptr_t)handle;
    if (p) {
        char *error = ig_close(p->game);
        ANativeWindow_release(p->window);
        free(p);
        check(env, error);
    }
}
