#pragma once
// What js/indexeddb.js and js/indexeddb_store.js need besides the store: turns
// of the event loop, events they dispatch themselves, and keys and values as
// bytes (indexeddb_turns.cpp).

#include "api/object_builder.h"

namespace brokit::api::idb {

void addTurnFunctions(ObjectBuilder& native);

// Drops what waits for this thread's next microtask checkpoint.
void dropTurns();

}  // namespace brokit::api::idb
