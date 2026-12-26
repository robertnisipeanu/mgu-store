/*
 * A stand-in for the HMI's RemoteHmiApplication service on COVESA vsomeip (test/test_vsomeip.sh): it offers the
 * instances of test/RemoteHmiApplication.json, answers their uuid getter, and sends their applicationStack field
 * and notify event as the commands on its stdin say, with payloads as an iDrive 7 HMI sends them. Built against
 * vsomeip 3 with -DVSOMEIP_V3, else against vsomeip 2. Prints "subscribed <instance> <eventgroup>" for each
 * subscription it accepts and "ok" after each command.
 *
 *   uuid <instance> <uuid>          the instance's uuid field
 *   stack <instance> [<id>...]      applicationStack: { ROOT_APP: ids }, or {} without ids
 *   event <instance> <type> <id> <0|1>   notify: eventType, sourceId, { 0: booleanValue }
 *   stop <instance>                 stops offering it
 */
#include <vsomeip/vsomeip.hpp>
#include "hmi_payloads.hpp"

#include <cstdio>
#include <iostream>
#include <map>
#include <mutex>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

#ifdef VSOMEIP_V3
using namespace vsomeip_v3;
#else
using namespace vsomeip;
#endif

static const service_t SERVICE = 0xfca8;
static const major_version_t MAJOR = 1;
static const method_t UUID_GETTER = 1;
static const event_t STACK = 0x8001, NOTIFY = 0x8003;
static const eventgroup_t STACK_GROUP = 1, NOTIFY_GROUP = 3;
static const instance_t INSTANCES[] = {128, 137};

static std::mutex out_lock;
static void say(const std::string &s)
{
    std::lock_guard<std::mutex> g(out_lock);
    printf("%s\n", s.c_str());
    fflush(stdout);
}

int main()
{
    std::shared_ptr<runtime> rt = runtime::get();
    std::shared_ptr<application> app = rt->create_application("hmi");
    if (!app->init())
        return 1;
    std::mutex lock;
    std::map<instance_t, std::string> uuids;
    for (instance_t i : INSTANCES) {
        std::set<eventgroup_t> stack = {STACK_GROUP}, notify = {NOTIFY_GROUP};
#ifdef VSOMEIP_V3
        app->offer_event(SERVICE, i, STACK, stack, event_type_e::ET_FIELD, std::chrono::milliseconds::zero(), false,
                         true, nullptr, reliability_type_e::RT_UNRELIABLE);
        app->offer_event(SERVICE, i, NOTIFY, notify, event_type_e::ET_EVENT, std::chrono::milliseconds::zero(), false,
                         true, nullptr, reliability_type_e::RT_UNRELIABLE);
#else
        app->offer_event(SERVICE, i, STACK, stack, true);
        app->offer_event(SERVICE, i, NOTIFY, notify, false);
#endif
        for (eventgroup_t group : {STACK_GROUP, NOTIFY_GROUP}) {
#ifdef VSOMEIP_V3
            app->register_subscription_handler(SERVICE, i, group, [i, group](client_t, uid_t, gid_t, bool on) {
#else
            app->register_subscription_handler(SERVICE, i, group, [i, group](client_t, bool on) {
#endif
                if (on) say("subscribed " + std::to_string(i) + " " + std::to_string(group));
                return true;
            });
        }
        app->offer_service(SERVICE, i, MAJOR, 0);
    }
    app->register_message_handler(SERVICE, ANY_INSTANCE, UUID_GETTER, [&](const std::shared_ptr<message> &m) {
        std::vector<byte_t> b;
        {
            std::lock_guard<std::mutex> g(lock);
            utf8d(b, uuids[m->get_instance()]);
        }
        std::shared_ptr<message> r = rt->create_response(m);
        r->set_payload(rt->create_payload(b));
        app->send(r);
    });
    std::thread([app] { app->start(); }).detach();

    std::string line;
    while (std::getline(std::cin, line)) {
        std::istringstream in(line);
        std::string cmd;
        unsigned instance;
        in >> cmd >> instance;
        if (cmd == "uuid") {
            std::string u;
            in >> u;
            std::lock_guard<std::mutex> g(lock);
            uuids[(instance_t)instance] = u;
        } else if (cmd == "stack") {
            std::vector<uint32_t> ids;
            uint32_t id;
            while (in >> id)
                ids.push_back(id);
            app->notify(SERVICE, (instance_t)instance, STACK, rt->create_payload(stack_payload(ids)));
        } else if (cmd == "event") {
            uint32_t type, id, value;
            in >> type >> id >> value;
            app->notify(SERVICE, (instance_t)instance, NOTIFY, rt->create_payload(notify_payload(type, id, value)));
        } else if (cmd == "stop") {
            app->stop_offer_service(SERVICE, (instance_t)instance, MAJOR, 0);
        } else {
            say("unknown command: " + line);
            continue;
        }
        say("ok");
    }
    app->stop();
    return 0;
}
