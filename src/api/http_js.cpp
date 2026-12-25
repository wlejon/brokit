#include "api/api.h"
#include "api/node_natives.h"

namespace brokit::api {

void installHttpJS()
{
    deferNodeModule("http", "http http_server http_client");
    deferNodeModule("http-serve", "http_serve");
}

} // namespace brokit::api
