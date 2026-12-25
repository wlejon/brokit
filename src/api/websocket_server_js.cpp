#include "api/api.h"
#include "api/node_natives.h"

namespace brokit::api {

void installWebSocketServerJS()
{
    deferNodeModule("websocket-server", "net websocket_deflate websocket_server", "WebSocketServer");
}

} // namespace brokit::api
