/* The native foreground gate's logic: where it finds the interface description, which apps it maps to uuids, the
 * HMI's payloads (as an iDrive 7 HMI sent them), and which apps it reports in front and covered for the HMI's
 * events. */
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <sys/stat.h>
#include <unistd.h>
#include <vector>

#include "gate_core.hpp"

using namespace fg;

static int checks, fails;
#define CHECK(c, name) do { checks++; if (!(c)) { fails++; printf("FAIL %s (line %d)\n", name, __LINE__); } } while (0)

static std::string root;

static void mkdirs(const std::string &path)
{
    for (size_t i = 1; i <= path.size(); i++)
        if (i == path.size() || path[i] == '/')
            mkdir(path.substr(0, i).c_str(), 0755);
}

static void put(const std::string &file, const std::string &data)
{
    mkdirs(file.substr(0, file.rfind('/')));
    FILE *f = fopen(file.c_str(), "w");
    fwrite(data.data(), 1, data.size(), f);
    fclose(f);
}

static std::string desc(int n, const std::string &tag)
{
    std::string in;
    for (int i = 1; i <= n; i++)
        in += (i > 1 ? "," : "") + std::string("\"RemoteHmiApplicationInst") + std::to_string(i) + "\":" + std::to_string(127 + i);
    return "{\"name\":\"RemoteHmiApplication\",\"serviceId\":64680,\"tag\":\"" + tag + "\",\"instances\":{" + in + "}}";
}

static std::string found_tag(const std::vector<std::string> &files, const std::string &apps)
{
    std::string file;
    Json c;
    if (!find_interface(files, apps, file, c))
        return "none";
    const Json *tag = c.get("tag");
    return file + " " + (tag ? tag->s : "");
}

static std::string mapped(const std::map<std::string, uint32_t> &apps)
{
    std::string s;
    for (auto &a : apps)
        if (a.first != "x")
            s += a.first + "=" + std::to_string(a.second) + " ";
    return s;
}

/* ---- SOME/IP payloads ---- */
static void u32(std::vector<uint8_t> &b, uint32_t v)
{
    for (int i = 3; i >= 0; i--)
        b.push_back((uint8_t)(v >> (i * 8)));
}
static void utf8d(std::vector<uint8_t> &b, const std::string &s)
{
    u32(b, (uint32_t)s.size() + 4);
    b.insert(b.end(), {0xef, 0xbb, 0xbf});
    b.insert(b.end(), s.begin(), s.end());
    b.push_back(0);
}
/* applicationStack: { ROOT_APP: ids } or {} */
static std::vector<uint8_t> stack_payload(const std::vector<uint32_t> *ids)
{
    std::vector<uint8_t> entries, b;
    if (ids) {
        utf8d(entries, "ROOT_APP");
        u32(entries, (uint32_t)ids->size() * 4);
        for (uint32_t id : *ids)
            u32(entries, id);
    }
    u32(b, (uint32_t)entries.size());
    b.insert(b.end(), entries.begin(), entries.end());
    return b;
}
/* notify: eventType, sourceId, { 0: booleanValue } */
static std::vector<uint8_t> notify_payload(uint32_t type, uint32_t source, bool value)
{
    std::vector<uint8_t> b;
    u32(b, type);
    u32(b, source);
    u32(b, 13);
    u32(b, 0);
    u32(b, 1);
    u32(b, 5);
    b.push_back(value);
    return b;
}
static std::vector<uint8_t> hex(const char *s)
{
    std::vector<uint8_t> b;
    for (; *s; s += s[2] ? 3 : 2)
        b.push_back((uint8_t)strtoul(std::string(s, 2).c_str(), nullptr, 16));
    return b;
}

int main()
{
    char tmpl[] = "/tmp/gate-XXXXXX";
    root = mkdtemp(tmpl);
    const std::string ID7 = "de_bmw_infotainment_hmi_remote_RemoteHmiApplication.json";
    std::vector<std::string> files = {root + "/src-gen/" + ID7, root + "/id8/RemoteHmiApplication2.json",
                                      root + "/src-gen/someip/" + ID7};
    std::string apps = root + "/oap";
    auto app_copy = [&](int uid) { return apps + "/oap_" + std::to_string(uid) + "/someipInterfaces/" + ID7; };

    /* ---- the interface description ---- */
    CHECK(found_tag(files, apps) == "none", "none anywhere");
    mkdirs(apps);
    put(apps + "/oap_12203/rhmiData/application.json", "{\"application\":{\"uuid\":\"x\"}}");
    CHECK(found_tag(files, apps) == "none", "apps without copies");
    put(app_copy(12203), desc(256, "app 12203"));
    put(app_copy(12204), desc(512, "app 12204"));
    put(app_copy(12205), "{ not json");
    put(apps + "/not_an_app/someipInterfaces/" + ID7, desc(1024, "not an app"));
    CHECK(found_tag(files, apps) == app_copy(12204) + " app 12204", "an app's copy, the one with the most instances");
    put(files[2], desc(512, "src-gen/someip"));
    CHECK(found_tag(files, apps) == files[2] + " src-gen/someip", "src-gen/someip before the apps' copies");
    put(files[1], desc(512, "iDrive 8"));
    CHECK(found_tag(files, apps) == files[1] + " iDrive 8", "the iDrive 8 one before src-gen/someip");
    put(files[0], "");
    CHECK(found_tag(files, apps) == files[1] + " iDrive 8", "an empty src-gen file is passed over");
    put(files[0], "{\"name\":\"RemoteHmiApplication\",\"instances\":{}}");
    CHECK(found_tag(files, apps) == files[1] + " iDrive 8", "one without instances is passed over");
    put(files[0], desc(512, "src-gen"));
    CHECK(found_tag(files, apps) == files[0] + " src-gen", "src-gen first, as on current firmware");

    /* ---- which vsomeip classes a library takes ---- */
    CHECK(vsomeip_api("/usr/lib/libvsomeip3.so.3.1.34") == 3 && vsomeip_api("/usr/lib/libvsomeip3.so.3.1.37") == 3,
          "vsomeip 3.1: its classes");
    CHECK(vsomeip_api("/usr/lib/libvsomeip3.so.3.4.10") == 0 && vsomeip_api("/usr/lib/libvsomeip3.so.3") == 0,
          "another libvsomeip3: not");
    CHECK(vsomeip_api("/usr/lib/libvsomeip.so.2.10.17") == 2 && vsomeip_api("/usr/lib/libvsomeip.so.2.14.11") == 2 &&
          vsomeip_api("/usr/lib/libvsomeip.so.2.99.99") == 2, "vsomeip 2 from 2.10, and the layer over vsomeip 3");
    CHECK(vsomeip_api("/usr/lib/libvsomeip.so.2.9.5") == 0 && vsomeip_api("/usr/lib/libvsomeip.so.2") == 0 &&
          vsomeip_api("/usr/lib/libvsomeip.so.2.10") == 0 && vsomeip_api("/usr/lib/libvsomeip.so.3.1.1") == 0 &&
          vsomeip_api("/usr/lib/libvsomeip.so.2.1x.1") == 0, "an older vsomeip 2, or a name it cannot read: not");

    /* ---- JSON as JSON.parse reads it ---- */
    Json j;
    auto parse = [&](const char *s) { return Json::parse(s, strlen(s), j); };
    CHECK(parse("{\"a\":[1,-2.5e1,true,null,\"\\u00e9\\ud83d\\ude00\\n\"],\"a\":3}") && j.get("a")->n == 3,
          "a repeated key: the last");
    CHECK(parse("{\"a\":[1,-2.5e1,true,null,\"\\u00e9\\ud83d\\ude00\\n\"]}") &&
          j.get("a")->items[1].n == -25 && j.get("a")->items[4].s == "\xc3\xa9\xf0\x9f\x98\x80\n", "values");
    CHECK(!parse("\xef\xbb\xbf{}"), "a byte order mark is not JSON");
    CHECK(!parse("{} x") && !parse("[1,]") && !parse("01") && !parse("{\"a\" 1}") && !parse("\"\t\""), "not JSON");
    std::string deep(100000, '[');
    CHECK(!Json::parse(deep.data(), deep.size(), j), "too deep");

    /* ---- the RHMI uuid each app folder claims; a uuid claimed twice goes to the registered install ---- */
    auto claim = [&](int uid, const std::string &uuid) {
        put(apps + "/oap_" + std::to_string(uid) + "/rhmiData/application.json", "{\"application\":{\"uuid\":\"" + uuid + "\"}}");
    };
    auto reg = [&](const std::string &id, int uid) {
        put(apps + "/oap_12201/data/apps/" + id + ".json", "{\"appId\":\"" + id + "\",\"userId\":" + std::to_string(uid) + "}");
    };
    std::string logged;
    Log log = [&](const std::string &s) { logged += s + "\n"; };
    claim(12210, "store");
    claim(12211, "other");
    CHECK(mapped(read_apps(apps, log)) == "other=12211 store=12210 ", "one folder a uuid");
    claim(12246, "store");
    CHECK(mapped(read_apps(apps, log)) == "other=12211 ", "two folders, none registered: left out");
    CHECK(logged.find("uuid store in folders 12210, 12246; no registration found") != std::string::npos, "and logged");
    reg("robertn_store", 12246);
    reg("other", 12211);
    CHECK(mapped(read_apps(apps, log)) == "other=12211 store=12246 ", "two folders, one registered: the registered one");
    reg("robertn_store_copy", 12210);
    CHECK(mapped(read_apps(apps, log)) == "other=12211 ", "two folders, both registered: left out");
    unlink((apps + "/oap_12201/data/apps/robertn_store_copy.json").c_str());
    put(apps + "/oap_12201/data/apps/broken.json", "{ not json");
    CHECK(mapped(read_apps(apps, log)) == "other=12211 store=12246 ", "a broken registry entry is passed over");
    mkdirs(apps + "/oap_12212/rhmiData/application.json");
    CHECK(mapped(read_apps(apps, log)) == "other=12211 store=12246 ", "an application.json that is not a file");

    /* ---- the cached lookup refreshes on new or edited apps ---- */
    AppsReader get_apps(apps, log);
    CHECK(get_apps().count("store"), "cached read");
    for (int uid : {12231, 12242, 12253, 12265, 12269, 12274})
        claim(uid, "warmup");
    CHECK(!get_apps().count("warmup"), "six unregistered copies have no foreground owner");
    std::string registration = apps + "/oap_12201/data/apps/warmup.json";
    put(registration, "{");
    CHECK(!get_apps().count("warmup"), "incomplete registration");
    put(registration, R"({"userId":"12274"})");
    CHECK(get_apps().at("warmup") == 12274, "completed registration in place selects the current install");
    reg("warmup", 12231);
    CHECK(get_apps().at("warmup") == 12231, "ownership follows a reassigned registry entry");
    reg("another", 12242);
    CHECK(!get_apps().count("warmup") && logged.find("multiple registrations, hidden") != std::string::npos,
          "never pick between registered owners");
    put(registration, R"({"userId":"12231x"})");
    CHECK(get_apps().at("warmup") == 12242, "a partial number cannot claim a uid");
    claim(12250, "added-app");
    CHECK(get_apps().count("added-app") && get_apps().at("added-app") == 12250, "refreshed when an app folder is added");
    claim(12250, "renamed-app-uuid-longer");
    CHECK(get_apps().count("renamed-app-uuid-longer") && !get_apps().count("added-app"),
          "refreshed when application.json changes");
    CHECK(!system(("rm -rf " + apps + "/oap_12250").c_str()), "rm");

    /* ---- the HMI's payloads, as an iDrive 7 HMI sent them ---- */
    /* what the gate reads of the HMI's description, with the ids an iDrive 7 HMI uses */
    const char *rha = R"({"name":"RemoteHmiApplication","serviceId":64680,"version":{"major":1,"minor":0},
        "instances":{"RemoteHmiApplicationInst1":128,"RemoteHmiApplicationInst10":137},
        "fields":{"uuid":{"schema":{"t":"Utf8D"},"getter":{"id":1}},
            "applicationStack":{"schema":{"t":"Map","k":{"t":"Utf8D"},"v":{"t":"ArrayD","e":{"t":"UInt32"}}},
                "getter":{"id":3},"event":{"id":32769,"groups":[1]}}},
        "events":{"notify":{"id":32771,"groups":[3],"schema":{"t":"Struct","e":[
            {"n":"eventType","t":"Enum","e":{"ACTION":0,"FOCUS":1,"DATA_REQUEST":2,"VISIBLE":3}},
            {"n":"sourceId","t":"UInt32"},
            {"n":"parameterMap","t":"Map","k":{"t":"UInt32"},"v":{"t":"Union","e":[
                {"n":"signedInteger32Value","t":"Struct","e":[{"n":"value","t":"Int32"}]},
                {"n":"unsignedInteger32Value","t":"Struct","e":[{"n":"value","t":"UInt32"}]},
                {"n":"signedInteger64Value","t":"Struct","e":[{"n":"value","t":"Int64"}]},
                {"n":"unsignedInteger64Value","t":"Struct","e":[{"n":"value","t":"UInt64"}]},
                {"n":"booleanValue","t":"Bool"},
                {"n":"float32Value","t":"Struct","e":[{"n":"value","t":"Float"}]},
                {"n":"stringUtf8Value","t":"Utf8D"}]}}]}}}})";
    Json config;
    std::string error;
    CHECK(Json::parse(rha, strlen(rha), config), "the test's interface description");
    Hmi hmi;
    CHECK(hmi.load(config, error), "an iDrive 7 interface description");
    CHECK(hmi.service == 0xfca8 && hmi.major == 1 && hmi.uuid_getter == 1 && hmi.stack_event == 0x8001 &&
          hmi.notify_event == 0x8003 && hmi.stack_groups == std::set<uint16_t>{1} &&
          hmi.notify_groups == std::set<uint16_t>{3} && hmi.focus == 1 && hmi.visible == 3 &&
          hmi.instances.size() == 2 && hmi.instances.count(137), "its ids");
    {
        /* a description without the notify event: the app in front is still reported */
        std::string bare(rha);
        bare = bare.substr(0, bare.find(",\n        \"events\"")) + "}";
        Json nc;
        Hmi hn;
        std::string err;
        CHECK(Json::parse(bare.data(), bare.size(), nc) && hn.load(nc, err) && !hn.notify_schema && hn.stack_event == 0x8001,
              "no notify event: usable, without covered reports");
    }
    Value v;
    auto b = hex("00 00 00 18 00 00 00 0c ef bb bf 52 4f 4f 54 5f 41 50 50 00 00 00 00 04 00 00 00 36");
    CHECK(decode(*hmi.stack_schema, b.data(), b.size(), v) && v.type == Value::MAP && v.items.size() == 2 &&
          v.items[0].s == "ROOT_APP" && v.items[1].items.size() == 1 && v.items[1].items[0].n == 0x36, "applicationStack");
    b = hex("00 00 00 28 ef bb bf 37 62 36 39 65 32 36 35 2d 63 33 31 33 2d 34 32 38 64 2d 62 37 31 66 2d 38 63 39 39 32 "
            "38 62 34 35 38 61 31 00");
    CHECK(decode(*hmi.uuid_schema, b.data(), b.size(), v) && v.s == "7b69e265-c313-428d-b71f-8c9928b458a1", "uuid");
    b = hex("00 00 00 01 00 00 05 14 00 00 00 10 00 00 00 02 00 00 00 04 00 00 00 02 00 00 00 00");
    CHECK(decode(*hmi.notify_schema, b.data(), b.size(), v) && v.type == Value::STRUCT && v.items[0].n == 1 &&
          v.items[1].n == 0x514 && v.items[2].items[0].n == 2 && v.items[2].items[1].names[0] == "unsignedInteger32Value",
          "notify with a number");
    b = hex("00 00 00 03 00 00 00 36 00 00 00 0d 00 00 00 00 00 00 00 01 00 00 00 05 01");
    CHECK(decode(*hmi.notify_schema, b.data(), b.size(), v) && v.items[2].items[1].names[0] == "booleanValue" &&
          v.items[2].items[1].items[0].type == Value::BOOL && v.items[2].items[1].items[0].n == 1, "notify with a boolean");
    b.pop_back();
    CHECK(!decode(*hmi.notify_schema, b.data(), b.size(), v), "a payload cut short");

    /* ---- in front and covered (instance 137: the Store, uuid "store"; 128: an app without a folder) ---- */
    std::vector<std::string> lines;
    int armed = -1;
    Gate gate(hmi, apps, [&](const std::string &l) { lines.push_back(l.substr(0, l.size() - 1)); }, log,
              [&](int ms) { armed = ms; });
    auto since = [&]() { std::string s; for (auto &l : lines) s += l + "|"; lines.clear(); return s; };
    auto settle = [&]() { if (armed >= 0) { armed = -1; gate.settled(); } };
    auto store_uuid = [&]() { std::vector<uint8_t> u; utf8d(u, "store"); gate.uuid(137, u.data(), u.size()); };
    auto stack = [&](std::vector<uint32_t> ids) {
        auto p = stack_payload(ids.empty() ? nullptr : &ids);
        if (gate.stack(137, p.data(), p.size()))
            store_uuid();
    };
    auto ev = [&](uint32_t type, uint32_t source, bool value) {
        auto p = notify_payload(type, source, value);
        gate.notify(137, p.data(), p.size());
    };
    const uint32_t FOCUS = 1, VISIBLE = 3;

    gate.start();
    CHECK(since() == "foreground|", "nothing in front at start");
    ev(VISIBLE, 54, true); ev(FOCUS, 54, true); stack({54});
    settle();
    CHECK(since() == "foreground 12246|", "the Store opened");
    ev(FOCUS, 54, false); ev(VISIBLE, 55, true); ev(FOCUS, 55, true); stack({54, 55});
    settle();
    CHECK(since() == "", "a page opening in it does not cover it");
    ev(FOCUS, 1300, false);
    ev(FOCUS, 55, false);
    CHECK(since() == "" && armed == COVER_SETTLE_MS, "a popup: not yet");
    settle();
    CHECK(since() == "covered 12246|", "a popup covers it once it stays");
    ev(FOCUS, 55, true);
    CHECK(since() == "covered|", "the popup gone: uncovered at once");
    ev(FOCUS, 55, false); ev(FOCUS, 55, true);
    settle();
    CHECK(since() == "", "focus back within the settle time: no report");
    ev(FOCUS, 55, false);
    settle();
    since();
    ev(VISIBLE, 55, false); ev(VISIBLE, 54, false); stack({55}); stack({});
    settle();
    CHECK(since() == "foreground|covered|", "it leaves while covered: neither in front nor covered");
    ev(VISIBLE, 54, true); ev(FOCUS, 54, true); stack({54});
    settle();
    CHECK(since() == "foreground 12246|", "back again, not covered");
    gate.unavailable(137);
    CHECK(since() == "foreground|", "its instance withdrawn");
    auto p = stack_payload(nullptr);
    std::vector<uint32_t> ids = {54};
    p = stack_payload(&ids);
    CHECK(gate.stack(128, p.data(), p.size()), "another instance in front");
    std::vector<uint8_t> u;
    utf8d(u, "no-such-app");
    gate.uuid(128, u.data(), u.size());
    CHECK(since() == "", "an app without a folder is not reported");

    CHECK(!system(("rm -rf " + root).c_str()), "rm");
    printf("test_foreground_gate: %d checks, %d failed\n", checks, fails);
    return fails != 0;
}
