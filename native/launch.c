// One-shot scriptc FFI. execv replaces the driver, keeping the action's
// timeout, exit status, stdio capture and restricted environment intact.
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <unistd.h>
#ifdef __linux__
#include <sys/prctl.h>
#endif

static char *args[32] = {"/bin/sh"};
static size_t count = 1;

int push_argument(const char *value, size_t length) {
    if (count >= sizeof(args) / sizeof(*args) - 1 ||
        !length || memchr(value, 0, length)) return -1;
    char *arg = strndup(value, length);
    if (!arg) return -1;
    args[count++] = arg;
    return 0;
}

int launch_rhun(void) {
    const struct rlimit limit = {0, 0};
    if (count < 2 || setrlimit(RLIMIT_CORE, &limit)) return -1;
#ifdef __linux__
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)) return -1;
#endif
    return execv(args[0], args);
}
