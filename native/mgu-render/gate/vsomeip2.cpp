/* The gate's SOME/IP client on vsomeip 2's API (third_party/vsomeip2). */
#include <vsomeip/vsomeip.hpp>

#include "someip_client.hpp"

namespace fg {

bool start_vsomeip2(void *get_runtime, const Hmi &hmi, Gate &gate, std::mutex &lock, const Log &log)
{
    using namespace vsomeip;
    return start_client((std::shared_ptr<runtime> (*)())get_runtime, hmi, gate, lock, log,
                        [](application &app, service_t s, instance_t i, event_t e, const std::set<eventgroup_t> &g,
                           bool field) { app.request_event(s, i, e, g, field); });
}

}  // namespace fg
