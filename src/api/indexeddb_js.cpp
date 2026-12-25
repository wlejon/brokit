#include "api/api.h"
#include "embed/embed.h"

extern "C" void bronze_indexeddb_main();
extern "C" void bronze_indexeddb_store_main();

namespace brokit::api {

void installIndexedDBJS()
{
    // The two halves find each other, and the store (indexeddb.cpp), on
    // __brokit_idb, which the second one takes away again.
    bronze::embed::runEntry(bronze_indexeddb_main);
    bronze::embed::runEntry(bronze_indexeddb_store_main);
}

} // namespace brokit::api
