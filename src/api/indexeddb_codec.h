#pragma once
// What IndexedDB writes to its database file (indexeddb_codec.cpp): keys whose
// bytes sort as the keys do, and structured clones of values.

#include "api/api.h"

#include <cstddef>
#include <cstdint>
#include <string>
#include <string_view>

namespace brokit::api::idb {

/// "Convert a value to a key", as bytes that memcmp orders the way "compare
/// two keys" does (number < Date < string < binary < Array). False when the
/// value is no valid key. Throws what a getter of the value threw.
bool keyFromValue(Value v, std::string& out);

/// The key those bytes are, as a fresh value.
Value keyToValue(std::string_view bytes);

/// StructuredSerializeForStorage. Throws a DataCloneError for what cannot be
/// stored, and what a getter of the value threw.
std::string serialize(Value v);

/// StructuredDeserialize of serialize()'s bytes. Throws for bytes that are not.
Value deserialize(const uint8_t* data, size_t size);

/// Bytes as the string that carries them through the JavaScript half: one
/// code unit a byte, so `<` on two of them orders them as memcmp does.
Value bytesToString(std::string_view bytes);
std::string bytesOfString(Value v);

}  // namespace brokit::api::idb
