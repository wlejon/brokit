#include "api/api.h"
#include "api/node_natives.h"

namespace brokit::api {

void installNetJS()
{
    deferNodeModule("net", "net");
    deferNodeModule("dgram", "net dgram");
}

} // namespace brokit::api
