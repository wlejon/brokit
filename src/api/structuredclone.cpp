#include "api/api.h"
#include "api/crypto_subtle_key.h"
#include "embed/embed.h"

extern "C" void bronze_structuredclone_main();

namespace brokit::api {

void installStructuredClone() {
    bronze::embed::runEntry(bronze_structuredclone_main);
    registerCryptoKeyClone();
}

} // namespace brokit::api

