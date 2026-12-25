#pragma once

#include <optional>
#include <string>
#include <string_view>

namespace brokit::api {

// The URL Standard's domain to ASCII with beStrict false: UTS 46 ToASCII,
// nontransitional, with CheckBidi and CheckJoiners. `domain` is valid UTF-8.
// Nothing for a domain that is not one; an empty result is left to the caller.
std::optional<std::string> domainToAscii(std::string_view domain);

// UTS 46 ToUnicode, as UTF-8. Nothing where domainToAscii has nothing.
std::optional<std::string> domainToUnicode(std::string_view domain);

} // namespace brokit::api
