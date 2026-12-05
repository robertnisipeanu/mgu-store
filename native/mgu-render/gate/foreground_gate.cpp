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
 * "oap-app" with the unit's vsomeip configuration, through the unit's own vsomeip library: libvsomeip3.so.3 where
 * it is vsomeip 3.1, else libvsomeip.so.2 where it is vsomeip 2 from 2.10 on (units with vsomeip 3 carry it as a
 * layer over libvsomeip3; the unit's someip.node is built against it). Without either, or without a description
 * it can read, it reports "unavailable"; where vsomeip's application does not start, it exits, and the renderer
 * starts it again later.
 */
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
#include <unistd.h>
#include <vector>

#include "gate_core.hpp"
#include "someip_client.hpp"

static void log_line(const std::string &s) { fprintf(stderr, "foreground gate: %s\n", s.c_str()); }

/* runtime::get (symbol) of the library soname, and the library's real path; nullptr when it has none, or when
 * the library does not take std::string as this program passes it (the C++11 string layout: string_symbol) */
static void *runtime_get(const char *soname, const char *symbol, const char *string_symbol, std::string &path)
{
    void *lib = dlopen(soname, RTLD_NOW | RTLD_GLOBAL);
    void *get = lib && dlsym(lib, string_symbol) ? dlsym(lib, symbol) : nullptr;
    Dl_info info = {};
    char real[PATH_MAX];
    path = get && dladdr(get, &info) && info.dli_fname && realpath(info.dli_fname, real) ? real : "";
    return path.empty() ? nullptr : get;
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

    fg::Hmi hmi;
    std::string error;
    if (!hmi.load(config, error)) {
        log_line(file + ": " + error);
        write_report("unavailable\n");
        return 0;
    }
    /* the calls go through vsomeip 3.1's classes or vsomeip 2's (fg::vsomeip_api) */
    std::string v3_path, v2_path;
    void *get = runtime_get("libvsomeip3.so.3", "_ZN10vsomeip_v37runtime3getEv",
                            "_ZN10vsomeip_v37runtime12get_propertyERKNSt7__cxx1112basic_stringIcSt11char_traitsIcESaIcEEE", v3_path);
    int api = get && fg::vsomeip_api(v3_path) == 3 ? 3 : 0;
    if (!api) {
        get = runtime_get("libvsomeip.so.2", "_ZN7vsomeip7runtime3getEv",
                          "_ZN7vsomeip7runtime12get_propertyERKNSt7__cxx1112basic_stringIcSt11char_traitsIcESaIcEEE", v2_path);
        api = get && fg::vsomeip_api(v2_path) == 2 ? 2 : 0;
    }
    if (!api) {
        log_line("no vsomeip 3.1 or vsomeip 2 it can use (libvsomeip3.so.3: " + (v3_path.empty() ? "none" : v3_path) +
                 ", libvsomeip.so.2: " + (v2_path.empty() ? "none" : v2_path) + ")");
        write_report("unavailable\n");
        return 0;
    }
    if (api == 2)
        log_line("vsomeip: " + v2_path);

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
    fg::Gate gate(hmi, opt["apps"], write_report, log_line, arm);
    if (!(api == 3 ? fg::start_vsomeip3(get, hmi, gate, lock, log_line)
                   : fg::start_vsomeip2(get, hmi, gate, lock, log_line))) {
        log_line("vsomeip: the application does not start");
        _exit(1);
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
