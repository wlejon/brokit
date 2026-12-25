#include "api/api.h"
#include "api/arg_reader.h"
#include "api/web_natives.h"
#include "embed/embed.h"

#include <array>
#include <mutex>
#include <thread>
#include <unordered_map>

extern "C" void bronze_url_object_main();

// The blob: URLs of URL.createObjectURL (js/url_object.js), in one table for
// the process: one made in a worker is read by the page, and by other workers.
// Their names are random ones, which nobody finds who was not told.

namespace brokit::api {

namespace {

struct Entry {
    std::shared_ptr<const BlobSnapshot> blob;
    const void* owner = nullptr;  // the RealmUrls it goes with
    std::thread::id thread = std::this_thread::get_id();
};

struct Table {
    std::mutex mutex;
    std::unordered_map<std::string, Entry> urls;
};

// Never freed: a thread may end after the process's statics have.
Table& table() {
    static auto* all = new Table();
    return *all;
}

// What a realm holds for as long as it is there; its URLs end with it. (A
// thread's heap ends without this: dropThreadObjectURLs.)
struct RealmUrls {
    ~RealmUrls() {
        Table& all = table();
        const std::lock_guard lock(all.mutex);
        std::erase_if(all.urls, [this](const auto& e) { return e.second.owner == this; });
    }
};

// (Not const: a linker may fold two constants into one address.)
int kRealmUrlsBrand = 0;

} // namespace

std::shared_ptr<const BlobSnapshot> objectURLSnapshot(const std::string& url) {
    Table& all = table();
    const std::lock_guard lock(all.mutex);
    const auto it = all.urls.find(url);
    return it == all.urls.end() ? nullptr : it->second.blob;
}

void dropThreadObjectURLs() {
    Table& all = table();
    const std::lock_guard lock(all.mutex);
    std::erase_if(all.urls, [](const auto& e) { return e.second.thread == std::this_thread::get_id(); });
}

void installURLObject() {
    // blobUrls() -> what this realm's URLs are held by
    defineWebNative("blobUrls", [](Value, std::span<const Value>) {
        return ev::makeBrandedHandle(new RealmUrls(), [](void* p) { delete static_cast<RealmUrls*>(p); }, &kRealmUrlsBrand);
    }, 0);
    // blobUrlAdd(blobUrls, url, blob) -> whether `blob` was a Blob, which `url` names now
    defineWebNative("blobUrlAdd", [](Value, std::span<const Value> a) {
        const void* owner = ev::handleDataWithBrand(argAt(a, 0), &kRealmUrlsBrand);
        std::shared_ptr<const BlobSnapshot> blob = blobSnapshot(argAt(a, 2));
        if (!owner || !blob) return ev::fromBool(false);
        const std::string url = strAt(a, 1);
        Table& all = table();
        const std::lock_guard lock(all.mutex);
        all.urls.insert_or_assign(url, Entry{std::move(blob), owner});
        return ev::fromBool(true);
    }, 3);
    // blobUrlKnown(url)
    defineWebNative("blobUrlKnown", [](Value, std::span<const Value> a) {
        return ev::fromBool(objectURLSnapshot(strAt(a, 0)) != nullptr);
    }, 1);
    // blobUrlRead(url) -> a new Blob of this realm, or null
    defineWebNative("blobUrlRead", [](Value, std::span<const Value> a) {
        const std::shared_ptr<const BlobSnapshot> blob = objectURLSnapshot(strAt(a, 0));
        return blob ? blobOfSnapshot(*blob) : ev::null();
    }, 1);
    // blobUrlDrop(url)
    defineWebNative("blobUrlDrop", [](Value, std::span<const Value> a) {
        const std::string url = strAt(a, 0);
        std::shared_ptr<const BlobSnapshot> dropped;  // let go outside the lock
        Table& all = table();
        const std::lock_guard lock(all.mutex);
        if (const auto it = all.urls.find(url); it != all.urls.end()) {
            dropped = std::move(it->second.blob);
            all.urls.erase(it);
        }
        return ev::undefined();
    }, 1);
    bronze::embed::runEntry(bronze_url_object_main);
}

bool blobByObjectURL(const std::string& url, Value* outBlob)
{
    ev::Persistent lookup(ev::getGlobal("__brokit_getBlobByURL"));
    if (!ev::isFunction(lookup.get())) return false;

    Value arg = ev::fromUtf8(url);
    ev::CallResult r = ev::call(lookup.get(), ev::undefined(), std::array<Value, 1>{arg});
    if (r.thrown || !ev::isObject(r.value)) return false;

    const uint8_t* data = nullptr;
    size_t len = 0;
    if (!blobBytes(r.value, &data, &len)) return false;

    if (outBlob) *outBlob = r.value;
    return true;
}

} // namespace brokit::api
