#pragma once
// What js/indexeddb.js and js/indexeddb_store.js need besides the store: turns
// of the event loop, events they dispatch themselves, and keys and values as
// bytes (indexeddb_turns.cpp).

#include "api/object_builder.h"

#include <cstdint>

namespace brokit::api::idb {

void addTurnFunctions(ObjectBuilder& native, uint64_t realm);
void forgetSettle(uint64_t realm);

// Clears all per-realm settle callbacks registered on this thread.
void dropTurns();

}  // namespace brokit::api::idb
