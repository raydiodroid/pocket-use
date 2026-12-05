// Compile into the same static Node host binding as Fish Pocket's other Apple APIs.
#include "OpenPocketBinding.h"
#include <stdlib.h>
#include <string.h>

extern char *openpocket_take_binding(void);

static napi_value take(napi_env env, napi_callback_info info) {
    (void)info;
    char *text = openpocket_take_binding();
    napi_value value;
    if (text == NULL) {
        if (napi_get_null(env, &value) != napi_ok) return NULL;
    } else {
        size_t length = strlen(text);
        napi_status status = napi_create_string_utf8(env, text, length, &value);
        memset(text, 0, length);
        free(text);
        if (status != napi_ok) return NULL;
    }
    return value;
}

napi_status openpocket_register(napi_env env, napi_value exports) {
    napi_property_descriptor descriptor = {"takeOpenPocketBinding", NULL, take, NULL, NULL, NULL, napi_default, NULL};
    return napi_define_properties(env, exports, 1, &descriptor);
}

