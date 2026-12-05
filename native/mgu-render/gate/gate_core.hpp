/*
 * The foreground gate's logic (foreground_gate.cpp runs it on the unit's vsomeip): the HMI's
 * RemoteHmiApplication description, its SOME/IP payloads, the installed apps' RHMI uuids, and the
 * "foreground" and "covered" reports (foreground_gate.cpp describes them).
 */
#ifndef MGU_GATE_CORE_HPP
#define MGU_GATE_CORE_HPP

#include <cstddef>
#include <cstdint>
#include <functional>
#include <map>
#include <set>
#include <string>
#include <utility>
#include <vector>

namespace fg {

typedef std::function<void(const std::string &)> Log;

/* A JSON value, as JSON.parse reads it. */
struct Json {
    enum Type { NUL, BOOL, NUM, STR, ARR, OBJ } type = NUL;
    bool b = false;
    double n = 0;
    std::string s;
    std::vector<Json> items;                              /* ARR */
    std::vector<std::pair<std::string, Json>> members;    /* OBJ, in order; the last of a repeated key counts */

    const Json *get(const std::string &key) const;        /* nullptr unless an object with key */
    bool is_int() const;
    static bool parse(const char *p, size_t len, Json &out);
};

/* The JSON of a regular file of at most max bytes; false otherwise. */
bool read_json(const std::string &file, size_t max, Json &out);

extern const size_t MAX_APP_JSON, MAX_INTERFACE_JSON;
extern const int COVER_SETTLE_MS;
extern const std::vector<std::string> INTERFACES;

/* The interface description: the first of files with instances, else the copy in <apps>/oap_<uid>/someipInterfaces/
 * with the most. */
bool find_interface(const std::vector<std::string> &files, const std::string &apps_dir, std::string &file, Json &config);

/* The vsomeip API of a library, by its real path: 3 for libvsomeip3.so.3.1.*, whose classes are vsomeip 3.1's
 * (third_party/vsomeip); 2 for libvsomeip.so.2.<minor>.* from 2.10 on (COVESA's 2.10 to 2.14, and the 2.99 layer
 * over vsomeip 3 that units with vsomeip 3 carry), whose classes begin as vsomeip 2.14's (third_party/vsomeip2);
 * 0 for any other. */
int vsomeip_api(const std::string &path);

/* RHMI uuid -> uid of the installed apps. A uuid more than one folder claims goes to the one the app manager has
 * registered (<apps>/oap_12201/data/apps/<appId>.json), when exactly one of them is; else it is left out. */
std::map<std::string, uint32_t> read_apps(const std::string &dir, const Log &log);

/* read_apps(), read again only when the apps folder, the registry folder or an app's application.json changed. */
class AppsReader {
public:
    AppsReader(const std::string &dir, const Log &log) : dir(dir), log(log) {}
    const std::map<std::string, uint32_t> &operator()();
private:
    std::string dir;
    Log log;
    std::string dir_key, reg_key;
    bool read = false;
    std::vector<std::pair<std::string, std::string>> file_keys;   /* oap_<uid>, its application.json's stat */
    std::map<std::string, uint32_t> apps;
};

/* A SOME/IP value as the interface's schema describes it. */
struct Value {
    enum Type { NUM, BOOL, STR, LIST, MAP, STRUCT, UNION } type = NUM;
    double n = 0;
    std::string s;
    std::vector<Value> items;          /* LIST: the elements; MAP: key, value, key, value...; STRUCT: the members; UNION: one */
    std::vector<std::string> names;    /* STRUCT: the members' names; UNION: the member's */
};
bool decode(const Json &schema, const uint8_t *data, size_t len, Value &out);

/* What the gate uses of a RemoteHmiApplication description. */
struct Hmi {
    uint16_t service = 0;
    uint8_t major = 0;
    uint32_t minor = 0;
    std::set<uint16_t> instances;
    uint16_t uuid_getter = 0, stack_event = 0, notify_event = 0;
    std::set<uint16_t> stack_groups, notify_groups;
    double focus = -1, visible = -1;                   /* the notify event's eventType values */
    const Json *uuid_schema = nullptr, *stack_schema = nullptr, *notify_schema = nullptr;
    bool load(const Json &config, std::string &error);  /* config outlives this */
};

/* The reports. Not thread-safe: the caller serialises the calls. */
class Gate {
public:
    typedef std::function<void(const std::string &)> Write;
    typedef std::function<void(int ms)> Arm;           /* call settled() in ms; -1: don't */
    Gate(const Hmi &hmi, const std::string &apps_dir, Write write, Log log, Arm arm)
        : hmi(hmi), get_apps(apps_dir, log), write(write), log(log), arm(arm) {}

    void start();                                      /* the first report */
    void unavailable(uint16_t instance);
    bool stack(uint16_t instance, const uint8_t *data, size_t len);  /* true: read the instance's uuid */
    void uuid(uint16_t instance, const uint8_t *data, size_t len);
    void notify(uint16_t instance, const uint8_t *data, size_t len);
    void settled();

private:
    struct Focus { std::set<uint32_t> states, focused; bool lost = false; };
    const Hmi &hmi;
    AppsReader get_apps;
    std::map<std::string, uint32_t> apps;
    Write write;
    Log log;
    Arm arm;
    std::map<uint16_t, bool> front;            /* instance -> its stack has ROOT_APP */
    std::map<uint16_t, std::string> shown;     /* instance in front -> its uuid */
    std::map<uint16_t, Focus> focus;
    bool reported = false;
    std::string last, last_covered = "covered";
    std::set<uint32_t> last_covered_set;

    std::set<uint32_t> uids_of(const std::vector<uint16_t> &instances) const;
    void leave(uint16_t instance);
    void report();
    void report_covered(bool settled);
};

}  // namespace fg

#endif
