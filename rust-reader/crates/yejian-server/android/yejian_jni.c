#include <jni.h>
#include <stdint.h>
#include <string.h>

extern char *yejian_server_start(const char *data_dir, const char *ui_dir, uint16_t port);
extern void yejian_server_free_string(char *json);
extern void yejian_server_stop(void);

JNIEXPORT jbyteArray JNICALL
Java_app_yejian_reader_EmbeddedServer_start(JNIEnv *env, jclass cls, jstring data, jstring ui) {
    (void)cls;
    // Android-generated private paths are ASCII. The reply can contain arbitrary
    // UTF-8 (including errors), so don't pass it through JNI modified UTF-8.
    const char *data_dir = (*env)->GetStringUTFChars(env, data, NULL);
    if (!data_dir) return NULL;
    const char *ui_dir = (*env)->GetStringUTFChars(env, ui, NULL);
    char *json = NULL;
    if (ui_dir) {
        json = yejian_server_start(data_dir, ui_dir, 0);
        (*env)->ReleaseStringUTFChars(env, ui, ui_dir);
    }
    (*env)->ReleaseStringUTFChars(env, data, data_dir);
    if (!json) return NULL;

    size_t len = strlen(json);
    jbyteArray result = NULL;
    if (len <= INT32_MAX) {
        result = (*env)->NewByteArray(env, (jsize)len);
        if (result) (*env)->SetByteArrayRegion(env, result, 0, (jsize)len, (const jbyte *)json);
    }
    yejian_server_free_string(json);
    return result;
}

JNIEXPORT void JNICALL
Java_app_yejian_reader_EmbeddedServer_stop(JNIEnv *env, jclass cls) {
    (void)env;
    (void)cls;
    yejian_server_stop();
}
