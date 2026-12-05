/*
 * The gate's SOME/IP client, written once for both vsomeip APIs: vsomeip3.cpp (vsomeip_v3) and vsomeip2.cpp
 * (vsomeip 2) each include their API's headers and then this file, so the template below is built against that
 * API's classes; the calls it makes have the same names, arguments and vtable slots in both, except request_event,
 * which each passes in.
 */
#ifndef MGU_SOMEIP_CLIENT_HPP
#define MGU_SOMEIP_CLIENT_HPP

#include <cstdio>
#include <memory>
#include <mutex>
#include <pthread.h>
#include <string>
#include <unistd.h>

#include "gate_core.hpp"

namespace fg {

/* The client on the vsomeip library whose runtime::get is get_runtime: start_vsomeip3 for vsomeip 3.1's API,
 * start_vsomeip2 for vsomeip 2's (vsomeip_api). False when the application does not start. */
bool start_vsomeip3(void *get_runtime, const Hmi &hmi, Gate &gate, std::mutex &lock, const Log &log);
bool start_vsomeip2(void *get_runtime, const Hmi &hmi, Gate &gate, std::mutex &lock, const Log &log);

template <class App>
static void *run_application(void *held)
{
    std::shared_ptr<App> *app = static_cast<std::shared_ptr<App> *>(held);
    (*app)->start();
    /* it stopped (vsomeip's own SIGTERM handling, an error): the renderer starts another on our end */
    fprintf(stderr, "foreground gate: vsomeip: the application stopped\n");
    _exit(1);
}

/* As the application "oap-app": requests the HMI's service, subscribes to each of its instances' applicationStack
 * field and notify event, reads an instance's uuid when it comes to the front, and hands it all to gate under lock.
 * False when the application does not start. request_event(app, service, instance, event, groups, is_field). */
template <class Runtime, class RequestEvent>
bool start_client(std::shared_ptr<Runtime> (*get_runtime)(), const Hmi &hmi, Gate &gate, std::mutex &lock,
                  const Log &log, RequestEvent request_event)
{
    const uint16_t ANY = 0xffff;                            /* vsomeip's ANY_INSTANCE and ANY_METHOD */
    std::shared_ptr<Runtime> rt = get_runtime();
    auto app = rt ? rt->create_application("oap-app") : nullptr;
    if (!app || !app->init())
        return false;
    typedef typename decltype(app)::element_type App;
    typedef typename decltype(rt->create_request())::element_type Message;
    {
        std::lock_guard<std::mutex> g(lock);
        gate.start();
    }
    /* the handlers hold the application and the runtime: both live as long as the process */
    app->register_availability_handler(hmi.service, ANY, [app, &hmi, &gate, &lock, request_event](
                                                             uint16_t, uint16_t instance, bool up) {
        if (!hmi.instances.count(instance))
            return;
        if (up) {
            request_event(*app, hmi.service, instance, hmi.stack_event, hmi.stack_groups, true);
            if (hmi.notify_schema)
                request_event(*app, hmi.service, instance, hmi.notify_event, hmi.notify_groups, false);
            for (auto g : hmi.stack_groups)
                app->subscribe(hmi.service, instance, g, hmi.major);
            for (auto g : hmi.notify_groups)
                app->subscribe(hmi.service, instance, g, hmi.major);
            return;
        }
        std::lock_guard<std::mutex> g(lock);
        gate.unavailable(instance);
    }, hmi.major, hmi.minor);
    app->register_message_handler(hmi.service, ANY, ANY, [app, rt, &hmi, &gate, &lock, log](
                                                             const std::shared_ptr<Message> &m) {
        typedef decltype(m->get_message_type()) Type;
        typedef decltype(m->get_return_code()) Code;
        uint16_t instance = m->get_instance();
        auto p = m->get_payload();
        if (!hmi.instances.count(instance) || !p)
            return;
        Type type = m->get_message_type();
        uint16_t method = m->get_method();
        const uint8_t *data = p->get_data();
        size_t len = p->get_length();
        bool read_uuid = false;
        {
            std::lock_guard<std::mutex> g(lock);
            if (type == Type::MT_NOTIFICATION && method == hmi.stack_event)
                read_uuid = gate.stack(instance, data, len);
            else if (type == Type::MT_NOTIFICATION && hmi.notify_schema && method == hmi.notify_event)
                gate.notify(instance, data, len);
            else if (type == Type::MT_RESPONSE && method == hmi.uuid_getter && m->get_return_code() == Code::E_OK)
                gate.uuid(instance, data, len);
            else if (type == Type::MT_ERROR || type == Type::MT_RESPONSE)
                log("instance " + std::to_string(instance) + ": method " + std::to_string(method) +
                    " answered with error " + std::to_string((int)m->get_return_code()));
        }
        if (read_uuid) {
            auto q = rt->create_request();
            q->set_service(hmi.service);
            q->set_instance(instance);
            q->set_method(hmi.uuid_getter);
            q->set_interface_version(hmi.major);
            app->send(q);
        }
    });
    app->request_service(hmi.service, ANY, hmi.major, hmi.minor);
    pthread_t t;
    if (pthread_create(&t, nullptr, run_application<App>, new std::shared_ptr<App>(app))) {
        log("vsomeip: no thread for the application");
        return false;
    }
    pthread_detach(t);
    return true;
}

}  // namespace fg

#endif
