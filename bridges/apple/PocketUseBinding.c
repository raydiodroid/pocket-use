// Compile into the same static Node host binding as Fish Pocket's other Apple APIs.
#include "PocketUseBinding.h"
#include <stdlib.h>
#include <string.h>

extern char *pocket_use_take_binding(void);
extern char *pocket_use_open_discovery(void);
extern char *pocket_use_open_device(const char *spec_json);
extern void pocket_use_release_binding(void);
extern char *pocket_use_saved_wifi(const char *request);

static napi_value consume_owned_text(napi_env env, char *text) {
    napi_value value;
    if (text == NULL) {
        if (napi_get_null(env, &value) != napi_ok) return NULL;
    } else {
        size_t length = strlen(text);
        napi_status status = napi_create_string_utf8(env, text, length, &value);
        memset_s(text, length + 1, 0, length + 1);
        free(text);
        if (status != napi_ok) return NULL;
    }
    return value;
}

static napi_value take(napi_env env, napi_callback_info info) {
    (void)info;
    return consume_owned_text(env, pocket_use_take_binding());
}

static napi_value open_discovery(napi_env env, napi_callback_info info) {
    (void)info;
    return consume_owned_text(env, pocket_use_open_discovery());
}

static napi_value json_operation(napi_env env, napi_callback_info info, char *(*operation)(const char *)) {
    size_t argc = 1;
    napi_value argv[1];
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
        return consume_owned_text(env, NULL);
    }
    size_t length = 0;
    if (napi_get_value_string_utf8(env, argv[0], NULL, 0, &length) != napi_ok || length == 0 || length > 4096) {
        return consume_owned_text(env, NULL);
    }
    char *buf = (char *)malloc(length + 1);
    if (buf == NULL) return consume_owned_text(env, NULL);
    size_t copied = 0;
    if (napi_get_value_string_utf8(env, argv[0], buf, length + 1, &copied) != napi_ok ||
        copied != length || memchr(buf, 0, copied) != NULL) {
        memset_s(buf, length + 1, 0, length + 1);
        free(buf);
        return consume_owned_text(env, NULL);
    }
    char *text = operation(buf);
    memset_s(buf, length + 1, 0, length + 1);
    free(buf);
    return consume_owned_text(env, text);
}

static napi_value open_device(napi_env env, napi_callback_info info) {
    return json_operation(env, info, pocket_use_open_device);
}

static napi_value saved_wifi(napi_env env, napi_callback_info info) {
    return json_operation(env, info, pocket_use_saved_wifi);
}

static napi_value release_binding(napi_env env, napi_callback_info info) {
    (void)info;
    pocket_use_release_binding();
    napi_value undefined;
    if (napi_get_undefined(env, &undefined) != napi_ok) return NULL;
    return undefined;
}

napi_status pocket_use_register(napi_env env, napi_value exports) {
    napi_property_descriptor descriptors[] = {
        {"takePocketUseBinding", NULL, take, NULL, NULL, NULL, napi_default, NULL},
        {"openDiscoverBinding", NULL, open_discovery, NULL, NULL, NULL, napi_default, NULL},
        {"pocketUseSavedWifi", NULL, saved_wifi, NULL, NULL, NULL, napi_default, NULL},
        {"openDeviceBinding", NULL, open_device, NULL, NULL, NULL, napi_default, NULL},
        {"releasePocketUseBinding", NULL, release_binding, NULL, NULL, NULL, napi_default, NULL},
    };
    return napi_define_properties(env, exports, sizeof(descriptors) / sizeof(descriptors[0]), descriptors);
}

static napi_value pocket_use_init(napi_env env, napi_value exports) {
    if (pocket_use_register(env, exports) != napi_ok) return NULL;
    return exports;
}

#ifdef POCKET_USE_LINKED_BINDING
// Linked into Fish Pocket iOS app: reachable via process._linkedBinding('pocket_use_native')
// from any Node thread or restarted Worker isolate.
static napi_module pocket_use_linked_module = {1, 0, __FILE__, pocket_use_init, "pocket_use_native", NULL, {0}};
__attribute__((constructor)) static void register_pocket_use_linked_module(void) {
    napi_module_register(&pocket_use_linked_module);
}
#endif

