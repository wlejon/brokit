// IndexedDB's bytes: the order-preserving key encoding, and the structured
// clone a record's value is stored as. Built on bronze's clone primitives
// (embed/embed_clone.h): a value's kind is a brand check, and a plain object's
// properties are read out of its slots.

#include "api/indexeddb_codec.h"
#include "api/arg_reader.h"
#include "api/crypto_subtle_key.h"

#include "embed/embed_clone.h"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <iterator>
#include <span>
#include <unordered_map>
#include <unordered_set>
#include <vector>

namespace brokit::api::idb {

namespace clone = bronze::embed::clone;

namespace {

// ---- keys --------------------------------------------------------------------
//
// A tag byte, then:
//   number, date   the double's bits, big-endian, the sign bit flipped (all of
//                  them for a negative), so that they sort as the numbers do
//   string, binary the units, each in one to three bytes that sort as the unit
//                  does and never start with 0, then a 0
//   array          the elements' keys, then a 0 (below every tag)

constexpr uint8_t kNumberKey = 0x10;
constexpr uint8_t kDateKey = 0x20;
constexpr uint8_t kStringKey = 0x30;
constexpr uint8_t kBinaryKey = 0x40;
constexpr uint8_t kArrayKey = 0x50;

constexpr int kMaxKeyDepth = 512;

void putDouble(std::string& out, double d) {
    if (d == 0) d = 0;  // -0 and 0 are one key
    uint64_t bits;
    std::memcpy(&bits, &d, 8);
    bits = (bits >> 63) ? ~bits : (bits | 0x8000000000000000ull);
    for (int shift = 56; shift >= 0; shift -= 8) out += static_cast<char>((bits >> shift) & 0xFF);
}

double takeDouble(const uint8_t* p) {
    uint64_t bits = 0;
    for (int i = 0; i < 8; ++i) bits = (bits << 8) | p[i];
    bits = (bits >> 63) ? (bits & 0x7FFFFFFFFFFFFFFFull) : ~bits;
    double d;
    std::memcpy(&d, &bits, 8);
    return d;
}

void putUnit(std::string& out, uint32_t c) {
    if (c < 0x7F) {
        out += static_cast<char>(c + 1);
    } else if (c < 0x407F) {
        c -= 0x7F;
        out += static_cast<char>(0x80 | (c >> 8));
        out += static_cast<char>(c & 0xFF);
    } else {
        out += static_cast<char>(0xC0);
        out += static_cast<char>(c >> 8);
        out += static_cast<char>(c & 0xFF);
    }
}

[[noreturn]] void corrupt() {
    throwDOMException("the database holds a record that cannot be read", "DataError");
    ev::throwError("the database holds a record that cannot be read");
}

// The units up to and over the terminating 0.
template <typename Unit>
std::vector<Unit> takeUnits(const uint8_t*& p, const uint8_t* end) {
    std::vector<Unit> units;
    for (;;) {
        if (p >= end) corrupt();
        const uint8_t lead = *p++;
        if (lead == 0) return units;
        if (lead < 0x80) {
            units.push_back(static_cast<Unit>(lead - 1));
        } else if (lead < 0xC0) {
            if (end - p < 1) corrupt();
            units.push_back(static_cast<Unit>((((lead & 0x3F) << 8) | p[0]) + 0x7F));
            p += 1;
        } else {
            if (end - p < 2) corrupt();
            units.push_back(static_cast<Unit>((p[0] << 8) | p[1]));
            p += 2;
        }
    }
}

bool putKey(Value v, std::string& out, std::vector<ev::Persistent>& seen);

void putBinary(std::string& out, const uint8_t* data, size_t n) {
    out += static_cast<char>(kBinaryKey);
    out.reserve(out.size() + n + 1);
    for (size_t i = 0; i < n; ++i) putUnit(out, data[i]);
    out += '\0';
}

bool putArrayKey(Value v, std::string& out, std::vector<ev::Persistent>& seen) {
    if (seen.size() >= kMaxKeyDepth) return false;
    for (const ev::Persistent& s : seen) {
        if (ev::toBits(s.get()) == ev::toBits(v)) return false;  // an array within itself
    }
    seen.emplace_back(v);
    const size_t at = seen.size() - 1;
    out += static_cast<char>(kArrayKey);
    const uint32_t length = clone::arrayLength(v);
    for (uint32_t i = 0; i < length; ++i) {
        // A hole reads as undefined, which is no key.
        if (!putKey(ev::getElement(seen[at].get(), i), out, seen)) return false;
    }
    out += '\0';
    seen.pop_back();
    return true;
}

bool putKey(Value v, std::string& out, std::vector<ev::Persistent>& seen) {
    if (ev::isNumber(v)) {
        const double d = ev::toDouble(v);
        if (std::isnan(d)) return false;
        out += static_cast<char>(kNumberKey);
        putDouble(out, d);
        return true;
    }
    if (ev::isString(v)) {
        const clone::Chars c = clone::stringChars(v);
        out += static_cast<char>(kStringKey);
        for (uint32_t i = 0; i < c.length; ++i) {
            putUnit(out, c.utf16 ? static_cast<const uint16_t*>(c.data)[i]
                                 : static_cast<const uint8_t*>(c.data)[i]);
        }
        out += '\0';
        return true;
    }
    if (!ev::isObject(v)) return false;
    switch (clone::classify(v)) {
        case clone::Kind::Date: {
            const double d = clone::dateValue(v);
            if (std::isnan(d)) return false;
            out += static_cast<char>(kDateKey);
            putDouble(out, d);
            return true;
        }
        case clone::Kind::ArrayBuffer: {
            if (ev::isSharedArrayBuffer(v) || ev::isDetachedArrayBuffer(v)) return false;
            const auto info = ev::arrayBufferInfo(v);
            putBinary(out, info.data, info.byteLength);
            return true;
        }
        case clone::Kind::TypedArray: {
            const ev::Persistent view(v);
            const Value buffer = ev::typedArrayBuffer(view.get());
            if (ev::isSharedArrayBuffer(buffer) || ev::isDetachedArrayBuffer(buffer)) return false;
            const auto info = ev::typedArrayInfo(view.get());
            putBinary(out, info.data, info.byteLength);
            return true;
        }
        case clone::Kind::DataView: {
            const ev::Persistent view(v);
            const ev::Persistent buffer(ev::getProperty(view.get(), "buffer"));
            if (ev::isSharedArrayBuffer(buffer.get()) || ev::isDetachedArrayBuffer(buffer.get())) return false;
            const uint32_t offset = saturateU32(ev::toDouble(ev::getProperty(view.get(), "byteOffset")));
            const uint32_t length = saturateU32(ev::toDouble(ev::getProperty(view.get(), "byteLength")));
            const auto info = ev::arrayBufferInfo(buffer.get());
            if (offset > info.byteLength || length > info.byteLength - offset) return false;
            putBinary(out, info.data + offset, length);
            return true;
        }
        case clone::Kind::Array:
            return putArrayKey(v, out, seen);
        default:
            return false;
    }
}

Value takeKey(const uint8_t*& p, const uint8_t* end, int depth) {
    if (p >= end || depth > kMaxKeyDepth) corrupt();
    const uint8_t tag = *p++;
    switch (tag) {
        case kNumberKey:
        case kDateKey: {
            if (end - p < 8) corrupt();
            const double d = takeDouble(p);
            p += 8;
            return tag == kNumberKey ? ev::fromDouble(d) : clone::newDate(d);
        }
        case kStringKey: {
            const std::vector<uint16_t> units = takeUnits<uint16_t>(p, end);
            const bool wide = std::any_of(units.begin(), units.end(), [](uint16_t u) { return u > 0xFF; });
            if (wide) return clone::makeString(units.data(), static_cast<uint32_t>(units.size()), true);
            const std::string narrow(units.begin(), units.end());
            return clone::makeString(narrow.data(), static_cast<uint32_t>(narrow.size()), false);
        }
        case kBinaryKey: {
            const std::vector<uint8_t> bytes = takeUnits<uint8_t>(p, end);
            return ev::createArrayBuffer(std::span<const uint8_t>(bytes));
        }
        case kArrayKey: {
            ev::Persistent arr(ev::makeArray(0));
            for (uint32_t i = 0;; ++i) {
                if (p >= end) corrupt();
                if (*p == 0) {
                    ++p;
                    return arr.get();
                }
                const Value item = takeKey(p, end, depth + 1);
                arr.set(ev::setElement(arr.get(), i, item));
            }
        }
        default:
            corrupt();
    }
}

// ---- values ------------------------------------------------------------------
//
// A format byte, then one value: a tag and a body, little-endian. Objects are
// numbered in the order written and Ref names an earlier one. A property key
// is an id; the first use of an id is followed by the key itself.

constexpr uint8_t kFormat = 1;

enum Tag : uint8_t {
    kUndefined, kNull, kTrue, kFalse, kNumber, kLatin1, kUtf16, kBigInt,
    kRef, kObject, kArray, kMap, kSet, kDate, kRegExp, kError, kDomException,
    kArrayBuffer, kTypedArray, kDataView, kBlob, kFile, kPlatform, kCryptoKey,
};

constexpr uint32_t kLiteralKey = 0xFFFFFFFFu;
constexpr int kMaxDepth = 512;

[[noreturn]] void refuse(const char* what) {
    throwDOMException(std::string(what) + " cannot be stored", "DataCloneError");
    ev::throwError(std::string(what) + " cannot be stored");
}

Value globalOf(const char* name) {
    const auto g = ev::globalValue(name);
    return g.found ? g.value : ev::undefined();
}

Value callOrThrow(Value fn, Value self, std::span<const Value> args) {
    const ev::CallResult r = ev::call(fn, self, args);
    return r.thrown ? ev::throwValue(r.value) : r.value;
}

Value constructOrThrow(const char* ctorName, std::span<const ev::Persistent> args) {
    const Value ctor = globalOf(ctorName);
    if (!ev::isFunction(ctor)) corrupt();
    std::vector<Value> raw;
    raw.reserve(args.size());
    for (const ev::Persistent& a : args) raw.push_back(a.get());
    const ev::CallResult r = ev::construct(ctor, std::span<const Value>(raw.data(), raw.size()));
    return r.thrown ? ev::throwValue(r.value) : r.value;
}

// Whether `v` is an instance of the global class `name`: its prototype chain,
// walked without running the program's code.
bool isInstance(Value v, const char* name) {
    const ev::Persistent root(v);
    const Value ctor = globalOf(name);
    if (!ev::isFunction(ctor)) return false;
    const ev::Persistent proto(ev::getProperty(ctor, "prototype"));
    if (!ev::isObject(proto.get())) return false;
    for (Value p = clone::prototypeOf(root.get()); ev::isObject(p); p = clone::prototypeOf(p)) {
        if (ev::toBits(p) == ev::toBits(proto.get())) return true;
    }
    return false;
}

// Every object written so far, in roots, with an index by address that is
// built again whenever the collector has moved objects.
class Memory {
public:
    int64_t find(Value v) {
        refresh();
        const auto it = index_.find(ev::toBits(v));
        return it == index_.end() ? -1 : static_cast<int64_t>(it->second);
    }
    uint32_t add(Value v) {
        refresh();
        const auto id = static_cast<uint32_t>(roots_.size());
        roots_.emplace_back(v);
        index_.emplace(ev::toBits(v), id);
        return id;
    }
    Value at(uint32_t id) const { return roots_[id].get(); }

private:
    void refresh() {
        const uint64_t epoch = ev::relocationEpoch();
        if (epoch == epoch_) return;
        epoch_ = epoch;
        index_.clear();
        for (uint32_t i = 0; i < roots_.size(); ++i) index_.emplace(ev::toBits(roots_[i].get()), i);
    }
    std::vector<ev::Persistent> roots_;
    std::unordered_map<uint64_t, uint32_t> index_;
    uint64_t epoch_ = ev::relocationEpoch();
};

class Writer {
public:
    std::string out;

    void value(Value v, int depth) {
        if (depth > kMaxDepth) refuse("a value nested this deeply");
        if (ev::isNumber(v)) {
            u8(kNumber);
            f64(ev::toDouble(v));
        } else if (ev::isString(v)) {
            string(v);
        } else if (ev::isUndefined(v)) {
            u8(kUndefined);
        } else if (ev::isNull(v)) {
            u8(kNull);
        } else if (ev::isBool(v)) {
            u8(ev::toBool(v) ? kTrue : kFalse);
        } else if (ev::isBigInt(v)) {
            u8(kBigInt);
            text(ev::toUtf8(v));
        } else if (ev::isSymbol(v)) {
            refuse("a symbol");
        } else {
            object(v, depth);
        }
    }

    void u8(uint8_t b) { out += static_cast<char>(b); }

private:
    void u32(uint32_t v) { out.append(reinterpret_cast<const char*>(&v), 4); }
    void f64(double v) { out.append(reinterpret_cast<const char*>(&v), 8); }
    void bytes(const void* p, size_t n) {
        if (n > 0xFFFFFFFFu) refuse("a buffer this large");
        u32(static_cast<uint32_t>(n));
        if (n) out.append(static_cast<const char*>(p), n);
    }
    void text(const std::string& s) { bytes(s.data(), s.size()); }
    void string(Value v) {
        const clone::Chars c = clone::stringChars(v);
        u8(c.utf16 ? kUtf16 : kLatin1);
        bytes(c.data, size_t(c.length) * (c.utf16 ? 2 : 1));
    }
    void chars(const clone::Chars& c) {
        u8(c.utf16 ? 1 : 0);
        bytes(c.data, size_t(c.length) * (c.utf16 ? 2 : 1));
    }
    void key(clone::Key k) {
        const auto [it, fresh] = keys_.try_emplace(k, static_cast<uint32_t>(keys_.size()));
        u32(it->second);
        if (fresh) chars(clone::keyChars(k));
    }
    std::string property(uint32_t m, const char* name) { return ev::toUtf8(ev::getProperty(mem_.at(m), name)); }

    void object(Value v, int depth);
    void plain(uint32_t m, int depth);
    void generic(uint32_t m, int depth);
    void collection(uint32_t m, bool map, int depth);
    void error(uint32_t m);
    void handle(uint32_t m, int depth);
    void platform(uint32_t m, int depth, const void* layout = nullptr);

    Memory mem_;
    std::unordered_set<const void*> ordinary_;
    std::unordered_map<clone::Key, uint32_t> keys_;
};

void Writer::object(Value v, int depth) {
    if (const int64_t seen = mem_.find(v); seen >= 0) {
        u8(kRef);
        u32(static_cast<uint32_t>(seen));
        return;
    }
    const clone::Kind kind = clone::classify(v);
    const uint32_t m = mem_.add(v);
    switch (kind) {
        case clone::Kind::Function: refuse("a function");
        case clone::Kind::Promise: refuse("a Promise");
        case clone::Kind::Weak: refuse("a weak collection");
        case clone::Kind::Plain: {
            // A layout fixes the prototype, and with it whether its objects
            // are some platform object: asked once for each.
            const void* const layout = clone::layoutToken(v);
            if (layout && ordinary_.count(layout)) {
                plain(m, depth);
                return;
            }
            platform(m, depth, layout);
            return;
        }
        case clone::Kind::Array: {
            const uint32_t length = clone::arrayLength(mem_.at(m));
            u8(kArray);
            u32(length);
            for (uint32_t i = 0; i < length; ++i) value(ev::getElement(mem_.at(m), i), depth + 1);
            return;
        }
        case clone::Kind::Map: collection(m, true, depth); return;
        case clone::Kind::Set: collection(m, false, depth); return;
        case clone::Kind::Date:
            u8(kDate);
            f64(clone::dateValue(v));
            return;
        case clone::Kind::RegExp: {
            const std::string source = property(m, "source");
            const std::string flags = property(m, "flags");
            u8(kRegExp);
            text(source);
            text(flags);
            return;
        }
        case clone::Kind::Error: error(m); return;
        case clone::Kind::ArrayBuffer: {
            if (ev::isSharedArrayBuffer(v)) refuse("a SharedArrayBuffer");
            if (ev::isDetachedArrayBuffer(v)) refuse("a detached ArrayBuffer");
            const auto info = ev::arrayBufferInfo(v);
            u8(kArrayBuffer);
            bytes(info.data, info.byteLength);
            return;
        }
        case clone::Kind::TypedArray: {
            const auto info = ev::typedArrayInfo(v);
            const uint32_t offset = ev::typedArrayByteOffset(v);
            const ev::Persistent buffer(ev::typedArrayBuffer(mem_.at(m)));  // allocates: `v` is stale
            if (ev::isDetachedArrayBuffer(buffer.get())) refuse("a view of a detached ArrayBuffer");
            u8(kTypedArray);
            u8(static_cast<uint8_t>(info.elementKind));
            u32(offset);
            u32(info.elementCount);
            value(buffer.get(), depth + 1);
            return;
        }
        case clone::Kind::DataView: {
            const ev::Persistent buffer(ev::getProperty(mem_.at(m), "buffer"));
            if (ev::isDetachedArrayBuffer(buffer.get())) refuse("a view of a detached ArrayBuffer");
            const uint32_t offset = saturateU32(ev::toDouble(ev::getProperty(mem_.at(m), "byteOffset")));
            const uint32_t length = saturateU32(ev::toDouble(ev::getProperty(mem_.at(m), "byteLength")));
            u8(kDataView);
            u32(offset);
            u32(length);
            value(buffer.get(), depth + 1);
            return;
        }
        case clone::Kind::Handle: handle(m, depth); return;
        default: platform(m, depth); return;
    }
}

void Writer::error(uint32_t m) {
    const std::string name = property(m, "name");
    const std::string message = property(m, "message");
    if (isInstance(mem_.at(m), "DOMException")) {
        u8(kDomException);
        text(name);
        text(message);
        return;
    }
    const std::string stack = property(m, "stack");
    static const char* const kNames[] = {"EvalError", "RangeError", "ReferenceError",
                                         "SyntaxError", "TypeError", "URIError"};
    const bool known = std::any_of(std::begin(kNames), std::end(kNames), [&](const char* n) { return name == n; });
    u8(kError);
    text(known ? name : "Error");
    text(message);
    text(stack);
}

void Writer::handle(uint32_t m, int depth) {
    const uint8_t* data = nullptr;
    size_t size = 0;
    std::string type;
    if (std::string cryptoKey; cryptoKeyToBytes(mem_.at(m), cryptoKey)) {
        u8(kCryptoKey);
        text(cryptoKey);
        return;
    }
    if (!blobBytes(mem_.at(m), &data, &size, &type)) {
        platform(m, depth);
        return;
    }
    FileFacts file;
    const bool isFile = fileFacts(mem_.at(m), file);
    u8(isFile ? kFile : kBlob);
    text(type);
    bytes(data, size);  // a blob's own bytes, which no collection moves
    if (isFile) {
        text(file.name);
        f64(file.lastModified);
        text(file.webkitRelativePath);
    }
}

// A kind of object the host registered (structuredclone.js), else its
// properties when it has the look of a plain object.
void Writer::platform(uint32_t m, int depth, const void* layout) {
    const ev::Persistent registry(ev::getProperty(globalOf("globalThis"), "__brokitPlatformObjects"));
    if (ev::isObject(registry.get())) {
        const Value describe = ev::getProperty(registry.get(), "describe");
        const Value arg = mem_.at(m);
        const ev::Persistent named(callOrThrow(describe, registry.get(), std::span<const Value>(&arg, 1)));
        if (ev::isObject(named.get())) {
            const std::string name = ev::toUtf8(ev::getElement(named.get(), 0));
            const std::string data = ev::toUtf8(ev::getElement(named.get(), 1));
            u8(kPlatform);
            text(name);
            text(data);
            return;
        }
    }
    const clone::Kind kind = clone::classify(mem_.at(m));
    if (kind == clone::Kind::Handle || isInstance(mem_.at(m), "Node") || isInstance(mem_.at(m), "Event") ||
        isInstance(mem_.at(m), "EventTarget")) {
        refuse("a platform object");
    }
    if (layout) ordinary_.insert(layout);
    if (kind == clone::Kind::Plain) plain(m, depth);
    else generic(m, depth);
}

void Writer::plain(uint32_t m, int depth) {
    std::vector<clone::PropSlot> own;
    if (!clone::ownDataLayout(mem_.at(m), own)) {
        generic(m, depth);
        return;
    }
    const void* const layout = clone::layoutToken(mem_.at(m));
    u8(kObject);
    u32(static_cast<uint32_t>(own.size()));
    for (const clone::PropSlot& p : own) {
        key(p.key);
        const Value obj = mem_.at(m);
        // A getter further down may have reshaped this object since.
        const bool same = layout != nullptr && clone::layoutToken(obj) == layout;
        value(same ? clone::slotValue(obj, p.slot) : ev::getProperty(obj, ev::toUtf8(clone::keyValue(p.key))),
              depth + 1);
    }
}

// Through the program's own operations: a Proxy, an object with an accessor.
void Writer::generic(uint32_t m, int depth) {
    const Value entriesFn = ev::getProperty(globalOf("Object"), "entries");
    const Value arg = mem_.at(m);
    const ev::Persistent entries(callOrThrow(entriesFn, ev::undefined(), std::span<const Value>(&arg, 1)));
    const uint32_t n = clone::arrayLength(entries.get());
    u8(kObject);
    u32(n);
    for (uint32_t i = 0; i < n; ++i) {
        const ev::Persistent entry(ev::getElement(entries.get(), i));
        u32(kLiteralKey);
        chars(clone::stringChars(ev::getElement(entry.get(), 0)));
        value(ev::getElement(entry.get(), 1), depth + 1);
    }
}

void Writer::collection(uint32_t m, bool map, int depth) {
    // The entries as they are now, before a getter among them can change them.
    std::vector<ev::Persistent> items;
    for (uint32_t i = 0; i < clone::collectionPositions(mem_.at(m)); ++i) {
        Value k, v;
        if (!clone::collectionEntry(mem_.at(m), i, k, v)) continue;
        items.emplace_back(k);
        if (map) items.emplace_back(v);
    }
    u8(map ? kMap : kSet);
    u32(static_cast<uint32_t>(map ? items.size() / 2 : items.size()));
    for (const ev::Persistent& item : items) value(item.get(), depth + 1);
}

class Reader {
public:
    Reader(const uint8_t* p, size_t n) : p_(p), end_(p + n) {}

    uint8_t u8() { return *take(1); }

    Value value(int depth) {
        if (depth > kMaxDepth + 1) corrupt();
        const uint8_t tag = u8();
        switch (tag) {
            case kUndefined: return ev::undefined();
            case kNull: return ev::null();
            case kTrue: return ev::fromBool(true);
            case kFalse: return ev::fromBool(false);
            case kNumber: return ev::fromDouble(f64());
            case kLatin1: {
                const uint32_t n = u32();
                return clone::makeString(take(n), n, false);
            }
            case kUtf16: return wide(u32());
            case kBigInt: {
                const ev::Persistent digits(ev::fromUtf8(text()));
                const Value ctor = globalOf("BigInt");
                const Value arg = digits.get();
                return callOrThrow(ctor, ev::undefined(), std::span<const Value>(&arg, 1));
            }
            case kRef: {
                const uint32_t id = u32();
                if (id >= made_.size()) corrupt();
                return made_[id].get();
            }
            default: break;
        }
        // Numbered before its children are read, as the writer numbered it.
        const size_t slot = made_.size();
        made_.emplace_back();
        const Value v = object(tag, slot, depth);
        made_[slot].set(v);
        return v;
    }

private:
    const uint8_t* take(size_t n) {
        if (n > static_cast<size_t>(end_ - p_)) corrupt();
        const uint8_t* at = p_;
        p_ += n;
        return at;
    }
    uint32_t u32() {
        uint32_t v;
        std::memcpy(&v, take(4), 4);
        return v;
    }
    double f64() {
        double v;
        std::memcpy(&v, take(8), 8);
        return v;
    }
    std::string text() {
        const uint32_t n = u32();
        return std::string(reinterpret_cast<const char*>(take(n)), n);
    }
    // `n` bytes of UTF-16, copied to where they are aligned.
    Value wide(uint32_t n) {
        std::vector<uint16_t> units(n / 2);
        const uint8_t* p = take(n);
        if (!units.empty()) std::memcpy(units.data(), p, units.size() * 2);
        return clone::makeString(units.data(), static_cast<uint32_t>(units.size()), true);
    }
    clone::Key key() {
        const uint32_t id = u32();
        if (id != kLiteralKey && id < keys_.size()) return keys_[id];
        if (id != kLiteralKey && id != keys_.size()) corrupt();
        const bool utf16 = u8() != 0;
        const uint32_t n = u32();
        const uint8_t* p = take(n);
        clone::Key k;
        if (utf16) {
            std::vector<uint16_t> units(n / 2);
            if (!units.empty()) std::memcpy(units.data(), p, units.size() * 2);
            k = clone::internKey(units.data(), static_cast<uint32_t>(units.size()), true);
        } else {
            k = clone::internKey(p, n, false);
        }
        if (id != kLiteralKey) keys_.push_back(k);
        return k;
    }

    Value object(uint8_t tag, size_t slot, int depth);
    Value blob(bool file);

    const uint8_t* p_;
    const uint8_t* end_;
    std::vector<ev::Persistent> made_;
    std::vector<clone::Key> keys_;
};

Value Reader::blob(bool file) {
    const std::string type = text();
    const uint32_t n = u32();
    const uint8_t* bytes = take(n);
    const std::span<const uint8_t> data(bytes, n);
    if (!file) return makeBlob(data, type);
    FileFacts facts;
    facts.name = text();
    facts.lastModified = f64();
    facts.webkitRelativePath = text();
    return makeFile(data, type, facts);
}

Value Reader::object(uint8_t tag, size_t slot, int depth) {
    switch (tag) {
        case kObject: {
            const uint32_t n = u32();
            made_[slot].set(ev::createObject());
            for (uint32_t i = 0; i < n; ++i) {
                const clone::Key k = key();
                const Value v = value(depth + 1);
                made_[slot].set(clone::defineOwn(made_[slot].get(), k, v, nullptr));
            }
            return made_[slot].get();
        }
        case kArray: {
            const uint32_t n = u32();
            if (n > static_cast<size_t>(end_ - p_)) corrupt();
            made_[slot].set(clone::newArray(n));
            for (uint32_t i = 0; i < n; ++i) {
                const Value v = value(depth + 1);
                made_[slot].set(clone::arrayPut(made_[slot].get(), i, v));
            }
            return made_[slot].get();
        }
        case kMap:
        case kSet: {
            const uint32_t n = u32();
            made_[slot].set(tag == kMap ? clone::newMap() : clone::newSet());
            for (uint32_t i = 0; i < n; ++i) {
                const ev::Persistent k(value(depth + 1));
                const Value v = tag == kMap ? value(depth + 1) : k.get();
                made_[slot].set(clone::collectionPut(made_[slot].get(), k.get(), v));
            }
            return made_[slot].get();
        }
        case kDate: return clone::newDate(f64());
        case kRegExp: {
            std::vector<ev::Persistent> args;
            args.emplace_back(ev::fromUtf8(text()));
            args.emplace_back(ev::fromUtf8(text()));
            return constructOrThrow("RegExp", args);
        }
        case kDomException: {
            const std::string name = text();
            std::vector<ev::Persistent> args;
            args.emplace_back(ev::fromUtf8(text()));
            args.emplace_back(ev::fromUtf8(name));
            return constructOrThrow("DOMException", args);
        }
        case kError: {
            const std::string name = text();
            std::vector<ev::Persistent> args;
            args.emplace_back(ev::fromUtf8(text()));
            ev::Persistent err(constructOrThrow(name.c_str(), args));
            const ev::Persistent stack(ev::fromUtf8(text()));
            err.set(ev::setProperty(err.get(), "stack", stack.get()));
            return err.get();
        }
        case kArrayBuffer: {
            const uint32_t n = u32();
            const uint8_t* p = take(n);
            return ev::createArrayBuffer(std::span<const uint8_t>(p, n));
        }
        case kTypedArray: {
            const uint8_t kind = u8();
            const uint32_t offset = u32();
            const uint32_t length = u32();
            if (kind > 11) corrupt();
            const Value buffer = value(depth + 1);
            if (!ev::isArrayBuffer(buffer)) corrupt();
            return ev::createTypedArrayView(static_cast<bronze::ElementKind>(kind), buffer, offset, length);
        }
        case kDataView: {
            const uint32_t offset = u32();
            const uint32_t length = u32();
            std::vector<ev::Persistent> args;
            args.emplace_back(value(depth + 1));
            args.emplace_back(ev::fromDouble(offset));
            args.emplace_back(ev::fromDouble(length));
            return constructOrThrow("DataView", args);
        }
        case kBlob: return blob(false);
        case kFile: return blob(true);
        case kCryptoKey: {
            const uint32_t n = u32();
            const Value made = cryptoKeyFromBytes(std::span<const uint8_t>(take(n), n));
            if (ev::isUndefined(made)) corrupt();
            return made;
        }
        case kPlatform: {
            const ev::Persistent name(ev::fromUtf8(text()));
            const ev::Persistent data(ev::fromUtf8(text()));
            const ev::Persistent registry(ev::getProperty(globalOf("globalThis"), "__brokitPlatformObjects"));
            if (!ev::isObject(registry.get())) corrupt();
            const Value revive = ev::getProperty(registry.get(), "revive");
            const Value args[2] = {name.get(), data.get()};
            return callOrThrow(revive, registry.get(), std::span<const Value>(args, 2));
        }
        default: corrupt();
    }
}

}  // namespace

bool keyFromValue(Value v, std::string& out) {
    std::vector<ev::Persistent> seen;
    out.clear();
    return putKey(v, out, seen);
}

Value keyToValue(std::string_view bytes) {
    const auto* p = reinterpret_cast<const uint8_t*>(bytes.data());
    const uint8_t* const end = p + bytes.size();
    return takeKey(p, end, 0);
}

std::string serialize(Value v) {
    Writer w;
    w.u8(kFormat);
    w.value(v, 0);
    return std::move(w.out);
}

Value deserialize(const uint8_t* data, size_t size) {
    Reader r(data, size);
    if (r.u8() != kFormat) corrupt();
    return r.value(0);
}

Value bytesToString(std::string_view bytes) {
    return clone::makeString(bytes.data(), static_cast<uint32_t>(bytes.size()), false);
}

std::string bytesOfString(Value v) {
    if (!ev::isString(v)) return {};
    const clone::Chars c = clone::stringChars(v);
    if (!c.utf16) return std::string(static_cast<const char*>(c.data), c.length);
    std::string out(c.length, '\0');
    for (uint32_t i = 0; i < c.length; ++i) out[i] = static_cast<char>(static_cast<const uint16_t*>(c.data)[i]);
    return out;
}

}  // namespace brokit::api::idb
