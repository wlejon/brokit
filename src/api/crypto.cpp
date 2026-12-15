#include "api/api.h"
#include "api/arg_reader.h"
#include "api/object_builder.h"

#include <cstdio>
#include <cstring>
#include <vector>

#ifdef _WIN32
#include <windows.h>
#include <bcrypt.h>
#pragma comment(lib, "bcrypt.lib")
#else
#include <cerrno>
#include <fcntl.h>
#include <unistd.h>
#endif

namespace brokit::api {

// Fill buffer with cryptographically secure random bytes.
// Windows: BCryptGenRandom. Linux: /dev/urandom.
static bool fillRandom(uint8_t* buf, size_t len)
{
    if (len == 0) return true;
#ifdef _WIN32
    NTSTATUS status = BCryptGenRandom(nullptr, buf, static_cast<ULONG>(len),
                                       BCRYPT_USE_SYSTEM_PREFERRED_RNG);
    return BCRYPT_SUCCESS(status);
#else
    static const int fd = open("/dev/urandom", O_RDONLY | O_CLOEXEC);
    if (fd < 0) return false;
    size_t total = 0;
    while (total < len) {
        ssize_t n = read(fd, buf + total, len - total);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return false;
        total += static_cast<size_t>(n);
    }
    return true;
#endif
}

static uint64_t getRandomValuesDirect(uint64_t, uint64_t, uint32_t argc, const uint64_t* argv)
{
    if (argc == 0) return ev::throwTypeError("crypto.getRandomValues: expected TypedArray").rawBits();
    // Root arg0 across potential "_u8" property read.
    ev::Persistent arg0(Value::fromRawBits(argv[0]));
    bronze::Value arg = arg0.get();
    if (!ev::typedArrayInfo(arg) && ev::isObject(arg)) {
        bronze::Value u8 = ev::getProperty(arg, "_u8");
        arg = ev::isObject(u8) ? u8 : arg0.get();
    }
    auto info = ev::typedArrayInfo(arg);
    if (!info) return ev::throwTypeError("crypto.getRandomValues: expected TypedArray").rawBits();
    // WebCrypto: only integer arrays (TypeMismatchError), at most 65536 bytes
    // (QuotaExceededError).
    if (info.elementKind == elements::Float16 || info.elementKind == elements::Float32 ||
        info.elementKind == elements::Float64) {
        return throwDOMException("crypto.getRandomValues: the array must be an integer TypedArray",
                                 "TypeMismatchError").rawBits();
    }
    if (info.byteLength > 65536) {
        return throwDOMException("crypto.getRandomValues: quota exceeded (max 65536 bytes)",
                                 "QuotaExceededError").rawBits();
    }

    if (info.byteLength > 0 && !fillRandom(info.data, info.byteLength)) {
        return ev::throwTypeError("crypto.getRandomValues: OS RNG failed").rawBits();
    }

    return arg0.get().rawBits();
}

static uint64_t randomUUIDDirect(uint64_t, uint64_t, uint32_t, const uint64_t*)
{
    uint8_t bytes[16];
    if (!fillRandom(bytes, 16)) {
        return ev::throwTypeError("crypto.randomUUID: OS RNG failed").rawBits();
    }

    bytes[6] = (bytes[6] & 0x0F) | 0x40;
    bytes[8] = (bytes[8] & 0x3F) | 0x80;

    char uuid[37];
    snprintf(uuid, sizeof(uuid),
             "%02x%02x%02x%02x-%02x%02x-%02x%02x-%02x%02x-%02x%02x%02x%02x%02x%02x",
             bytes[0], bytes[1], bytes[2], bytes[3],
             bytes[4], bytes[5],
             bytes[6], bytes[7],
             bytes[8], bytes[9],
             bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15]);

    return ev::fromUtf8(uuid).rawBits();
}

void installCrypto()
{
    // An object of brokit's own, inheriting the runtime's Crypto.prototype
    // where there is one (`crypto instanceof Crypto` holds): a runtime's own
    // `crypto` (bronze's) is a frozen builtin, on which these methods and
    // installSubtleCrypto's `subtle` could not be defined.
    ev::Persistent base{ev::createObject()};
    ev::Persistent cryptoCtor{ev::getGlobal("Crypto")};
    if (ev::isObject(cryptoCtor.get())) {
        ev::Persistent proto{ev::getProperty(cryptoCtor.get(), "prototype")};
        ev::Persistent create{ev::getProperty(ev::getGlobal("Object"), "create")};
        const bronze::Value arg = proto.get();
        ev::CallResult made = ev::call(create.get(), ev::undefined(), std::span<const bronze::Value>(&arg, 1));
        if (!made.thrown && ev::isObject(made.value)) base.set(made.value);
    }
    ObjectBuilder b(base.get());
    b.defDirect("getRandomValues", 1, getRandomValuesDirect);
    b.defDirect("randomUUID", 0, randomUUIDDirect);
    ev::setGlobalValue("crypto", b.get(), ev::GlobalKind::Readonly);  // readonly attribute
}

} // namespace brokit::api
