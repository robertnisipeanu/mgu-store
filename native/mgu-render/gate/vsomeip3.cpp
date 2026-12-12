/* The gate's SOME/IP client on vsomeip 3.1's API (third_party/vsomeip). */
#include <vsomeip/vsomeip.hpp>

#include "someip_client.hpp"

namespace fg {

bool start_vsomeip3(void *get_runtime, const Hmi &hmi, Gate &gate, std::mutex &lock, const Log &log)
{
    using namespace vsomeip_v3;
    return start_client((std::shared_ptr<runtime> (*)())get_runtime, hmi, gate, lock, log,
                        [](application &app, service_t s, instance_t i, event_t e, const std::set<eventgroup_t> &g,
                           bool field) {
                            app.request_event(s, i, e, g, field ? event_type_e::ET_FIELD : event_type_e::ET_EVENT);
                        });
}

}  // namespace fg
