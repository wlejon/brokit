// Time zones for js/calendar_zone.js, from the database bronze's own `Intl`
// and Temporal use.

#include "api/api.h"
#include "api/arg_reader.h"
#include "api/node_natives.h"

#include "embed/embed.h"
#include "embed/embed_time.h"

#include <span>
#include <string>

namespace brokit::api {

namespace {

// __brokit_zone_default() → "Europe/Paris"
Value js_zone_default(Value, std::span<const Value>)
{
    return ev::fromUtf8(ev::defaultTimeZone());
}

// __brokit_zone_resolve(name) → the zone's name as the others take it, or null
Value js_zone_resolve(Value, std::span<const Value> args)
{
    std::string name;
    if (!ev::resolveTimeZone(strAt(args, 0), name)) return ev::null();
    return ev::fromUtf8(name);
}

// __brokit_zone_offset(ms, name) → what to add to UTC for the zone's clocks
Value js_zone_offset(Value, std::span<const Value> args)
{
    const double ms = args.empty() ? 0.0 : ev::toDouble(args[0]);
    return ev::fromDouble(ev::timeZoneOffsetMs(ms, strAt(args, 1)));
}

} // namespace

void installCalendarNatives()
{
    ev::registerFunction("__brokit_zone_default", js_zone_default, 0);
    ev::registerFunction("__brokit_zone_resolve", js_zone_resolve, 1);
    ev::registerFunction("__brokit_zone_offset", js_zone_offset, 2);
}

} // namespace brokit::api
