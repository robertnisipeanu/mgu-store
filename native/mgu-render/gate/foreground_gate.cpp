/*
 * Foreground gate for mgu-render: reports which apps' screens the HMI shows in front, so the renderer shows an
 * app's surface only then. The renderer starts it (foreground_gate) and reads its reports on the descriptor named
 * by MGU_RENDER_REPORT_FD (stdout without it, as when run by hand; the SOME/IP library logs on stdout); it exits
 * when its stdin, held open by the renderer, closes.
 *
 * The HMI serves every app's RHMI as an instance of de.bmw.infotainment.hmi.remote.RemoteHmiApplication (iDrive 7)
 * or remote2.RemoteHmiApplication2 (iDrive 8), described where the unit's app manager keeps it (INTERFACES, the
 * first there; some iDrive 7 firmware has none of them, and then the copy of the iDrive 7 one MainApp's installer
 * writes into <apps>/oap_<uid>/someipInterfaces/ for each app whose manifest names the interface, the one with the
 * most instances). Without any, it prints one line, "unavailable", and exits. It watches the instances the HMI
 * offers. An instance's uuid field is the app's RHMI uuid, and its applicationStack field has a ROOT_APP entry
 * while the app's screen is in front. Installed apps live in <apps>/oap_<uid>/, which only the app manager
 * creates, with the RHMI uuid in rhmiData/application.json. The app may rewrite that file, so a uuid that more
 * than one folder claims goes to the one the app manager has registered and is ignored without exactly one, and
 * the file is read only if it is a regular file of at most 64 KiB. Each change prints one line:
 *
 *   foreground [uid ...]
 *
 * An app in front is covered while the HMI shows something over it that takes the input: a popup, the header
 * menu, the voice assistant, or another screen opened from there. The HMI then takes the focus from the app's
 * states (its notify event: FOCUS false for the state's id; the states' ids are the ones in its applicationStack
 * and the ones the HMI sends VISIBLE for) and gives it back when that goes. The covered apps in front, on each
 * change:
 *
 *   covered [uid ...]
 *
 * A page opening in the app moves the focus from one of its states to the next in one burst, so an app counts as
 * covered only once no state of it has had the focus for COVER_SETTLE_MS; it is uncovered at once.
 *
 *   foreground_gate [--interface <RemoteHmiApplication interface json>] [--apps /var/opt/public/oap]
 *
 * Runs on the unit as root:root (the SOME/IP policy the HMI's service allows), as the vsomeip application
 * "oap-app" with the unit's vsomeip configuration, through the unit's libvsomeip3.so.3. Where that library is
 * missing or not vsomeip 3.1, the interface description is not one it reads, or vsomeip's application does not
 * start, it runs foreground_gate.js, beside it, on the unit's Node with the same arguments; the renderer runs that
 * one itself where this program cannot run at all (src/gate.c).
 */
#include <vsomeip/vsomeip.hpp>

#include <cerrno>
#include <climits>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <dlfcn.h>
#include <fcntl.h>
#include <map>
#include <mutex>
#include <poll.h>
#include <string>
#include <thread>
#include <unistd.h>
#include <vector>

#include "gate_core.hpp"

using namespace vsomeip_v3;

static void log_line(const std::string &s) { fprintf(stderr, "foreground gate: %s\n", s.c_str()); }

/* foreground_gate.js beside this binary, on the unit's Node, with this run's arguments */
static void run_node_gate(char **argv)
{
    char self[4096];
    ssize_t n = readlink("/proc/self/exe", self, sizeof self - 1);
    std::string js = "foreground_gate.js";
    if (n > 0) {
        self[n] = 0;
        char *slash = strrchr(self, '/');
        if (slash)
            js = std::string(self, (size_t)(slash + 1 - self)) + js;
    }
    std::vector<char *> args = {(char *)"node", (char *)js.c_str()};
    for (char **a = argv + 1; *a; a++)
        args.push_back(*a);
    args.push_back(nullptr);
    execv("/usr/bin/node", args.data());
    log_line("/usr/bin/node: " + std::string(strerror(errno)));
    _exit(127);
}

int main(int argc, char **argv)
{
    std::map<std::string, std::string> opt = {{"apps", "/var/opt/public/oap"}};
    for (int i = 1; i + 1 < argc; i += 2)
        opt[argv[i][0] == '-' && argv[i][1] == '-' ? argv[i] + 2 : argv[i]] = argv[i + 1];
    const char *fd_env = getenv("MGU_RENDER_REPORT_FD");
    int report_fd = fd_env && atoi(fd_env) > 0 ? atoi(fd_env) : 1;
    auto write_report = [report_fd](const std::string &s) {
        for (size_t done = 0; done < s.size();) {
            ssize_t n = write(report_fd, s.data() + done, s.size() - done);
            if (n < 0 && errno == EINTR)
                continue;
            if (n <= 0) {
                log_line("report: " + std::string(strerror(errno)));
                _exit(1);
            }
            done += (size_t)n;
        }
    };

    std::string file;
    fg::Json config;
    if (opt.count("interface")) {
        file = opt["interface"];
        if (!fg::read_json(file, fg::MAX_INTERFACE_JSON, config)) {
            log_line(file + ": cannot read it as JSON");
            return 1;
        }
    } else if (!fg::find_interface(fg::INTERFACES, opt["apps"], file, config)) {
        std::string where;
        for (auto &f : fg::INTERFACES)
            where += f + ", ";
        log_line("no RemoteHmiApplication interface description (" + where + opt["apps"] + "/oap_*/someipInterfaces/)");
        write_report("unavailable\n");
        return 0;
    }
    if (file != fg::INTERFACES[0])
        log_line("interface: " + file);

    void *lib = dlopen("libvsomeip3.so.3", RTLD_NOW | RTLD_GLOBAL);
    auto get_runtime = lib ? (std::shared_ptr<runtime> (*)())dlsym(lib, "_ZN10vsomeip_v37runtime3getEv") : nullptr;
    if (!get_runtime) {
        const char *e = dlerror();
        log_line(std::string(e ? e : "libvsomeip3.so.3: no vsomeip_v3::runtime::get") + "; running foreground_gate.js");
        run_node_gate(argv);
    }
    /* the calls go through the classes of vsomeip 3.1 (third_party/vsomeip): another version runs the Node gate */
    Dl_info info = {};
    char real[PATH_MAX];
    if (!dladdr((void *)get_runtime, &info) || !info.dli_fname || !realpath(info.dli_fname, real) ||
        std::string(real).find("/libvsomeip3.so.3.1.") == std::string::npos) {
        log_line(std::string("vsomeip ") + (info.dli_fname ? info.dli_fname : "?") + " is not 3.1; running foreground_gate.js");
        run_node_gate(argv);
    }

    /* the settle timer: the main loop waits for it; wake makes it look again */
    int wake[2];
    if (pipe2(wake, O_CLOEXEC | O_NONBLOCK)) {
        log_line("pipe: " + std::string(strerror(errno)));
        return 1;
    }
    std::mutex lock;
    bool armed = false;
    std::chrono::steady_clock::time_point due;
    auto arm = [&](int ms) {
        armed = ms >= 0;
        due = std::chrono::steady_clock::now() + std::chrono::milliseconds(ms < 0 ? 0 : ms);
        if (armed && write(wake[1], "", 1) < 0) {
            /* already woken */
        }
    };

    fg::Hmi hmi;
    std::string error;
    bool usable = hmi.load(config, error);
    fg::Gate gate(hmi, opt["apps"], write_report, log_line, arm);
    std::shared_ptr<runtime> rt;
    std::shared_ptr<application> app;
    /* nothing is reported until the description is read and vsomeip runs: otherwise the Node gate */
    if (!usable) {
        log_line(file + ": " + error + "; running foreground_gate.js");
        run_node_gate(argv);
    }
    {
        rt = get_runtime();
        app = rt ? rt->create_application("oap-app") : nullptr;
        if (!app || !app->init()) {
            log_line("vsomeip: the application does not start; running foreground_gate.js");
            run_node_gate(argv);
        }
        {
            std::lock_guard<std::mutex> g(lock);
            gate.start();
        }
        app->register_availability_handler(hmi.service, ANY_INSTANCE, [&](service_t, instance_t instance, bool up) {
            if (!hmi.instances.count(instance))
                return;
            if (up) {
                app->request_event(hmi.service, instance, hmi.stack_event, hmi.stack_groups, event_type_e::ET_FIELD);
                app->request_event(hmi.service, instance, hmi.notify_event, hmi.notify_groups, event_type_e::ET_EVENT);
                for (auto g : hmi.stack_groups)
                    app->subscribe(hmi.service, instance, g, hmi.major);
                for (auto g : hmi.notify_groups)
                    app->subscribe(hmi.service, instance, g, hmi.major);
                return;
            }
            std::lock_guard<std::mutex> g(lock);
            gate.unavailable(instance);
        }, hmi.major, hmi.minor);
        app->register_message_handler(hmi.service, ANY_INSTANCE, ANY_METHOD, [&](const std::shared_ptr<message> &m) {
            instance_t instance = m->get_instance();
            std::shared_ptr<payload> p = m->get_payload();
            if (!hmi.instances.count(instance) || !p)
                return;
            message_type_e type = m->get_message_type();
            method_t method = m->get_method();
            const byte_t *data = p->get_data();
            length_t len = p->get_length();
            bool read_uuid = false;
            {
                std::lock_guard<std::mutex> g(lock);
                if (type == message_type_e::MT_NOTIFICATION && method == hmi.stack_event)
                    read_uuid = gate.stack(instance, data, len);
                else if (type == message_type_e::MT_NOTIFICATION && method == hmi.notify_event)
                    gate.notify(instance, data, len);
                else if (type == message_type_e::MT_RESPONSE && method == hmi.uuid_getter &&
                         m->get_return_code() == return_code_e::E_OK)
                    gate.uuid(instance, data, len);
                else if (type == message_type_e::MT_ERROR || type == message_type_e::MT_RESPONSE)
                    log_line("instance " + std::to_string(instance) + ": method " + std::to_string(method) +
                             " answered with error " + std::to_string((int)m->get_return_code()));
            }
            if (read_uuid) {
                std::shared_ptr<message> r = rt->create_request();
                r->set_service(hmi.service);
                r->set_instance(instance);
                r->set_method(hmi.uuid_getter);
                r->set_interface_version(hmi.major);
                app->send(r);
            }
        });
        app->request_service(hmi.service, ANY_INSTANCE, hmi.major, hmi.minor);
        std::thread([app] { app->start(); }).detach();
    }

    for (;;) {
        int timeout = -1;
        {
            std::lock_guard<std::mutex> g(lock);
            if (armed) {
                auto left = std::chrono::duration_cast<std::chrono::milliseconds>(due - std::chrono::steady_clock::now());
                timeout = left.count() < 0 ? 0 : (int)left.count() + 1;
            }
        }
        struct pollfd pf[2] = {{STDIN_FILENO, POLLIN, 0}, {wake[0], POLLIN, 0}};
        if (poll(pf, 2, timeout) < 0 && errno != EINTR) {
            log_line("poll: " + std::string(strerror(errno)));
            _exit(1);
        }
        if (pf[0].revents) {
            char buf[256];
            ssize_t n = read(STDIN_FILENO, buf, sizeof buf);
            if (n == 0 || (n < 0 && errno != EINTR && errno != EAGAIN))
                _exit(0);
        }
        char buf[64];
        while (read(wake[0], buf, sizeof buf) > 0) {
        }
        std::lock_guard<std::mutex> g(lock);
        if (armed && std::chrono::steady_clock::now() >= due) {
            armed = false;
            gate.settled();
        }
    }
}
