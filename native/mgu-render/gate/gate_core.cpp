/* The foreground gate's logic (gate_core.hpp). */
#include "gate_core.hpp"

#include <algorithm>
#include <cerrno>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <dirent.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>

namespace fg {

const size_t MAX_APP_JSON = 65536, MAX_INTERFACE_JSON = 4 << 20;
const int COVER_SETTLE_MS = 150;

static const char ID7_INTERFACE[] = "de_bmw_infotainment_hmi_remote_RemoteHmiApplication.json";
const std::vector<std::string> INTERFACES = {
    std::string("/usr/lib/oap-mainapp/src-gen/") + ID7_INTERFACE,
    "/usr/lib/oap-mainapp21/src-gen/someip/de_bmw_infotainment_hmi_remote2_RemoteHmiApplication2.json",
    std::string("/usr/lib/oap-mainapp/src-gen/someip/") + ID7_INTERFACE,
};

/* ---------------- JSON ---------------- */

const Json *Json::get(const std::string &key) const
{
    if (type != OBJ)
        return nullptr;
    for (auto it = members.rbegin(); it != members.rend(); ++it)
        if (it->first == key)
            return &it->second;
    return nullptr;
}

bool Json::is_int() const { return type == NUM && std::isfinite(n) && n == std::floor(n); }

namespace {

struct Parser {
    const char *p, *e;
    int depth = 0;

    void ws() { while (p < e && (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r')) p++; }
    bool lit(const char *w)
    {
        size_t n = strlen(w);
        if ((size_t)(e - p) < n || memcmp(p, w, n))
            return false;
        p += n;
        return true;
    }
    static void utf8(std::string &s, uint32_t c)
    {
        if (c < 0x80) {
            s += (char)c;
        } else if (c < 0x800) {
            s += (char)(0xc0 | c >> 6);
            s += (char)(0x80 | (c & 0x3f));
        } else if (c < 0x10000) {
            s += (char)(0xe0 | c >> 12);
            s += (char)(0x80 | (c >> 6 & 0x3f));
            s += (char)(0x80 | (c & 0x3f));
        } else {
            s += (char)(0xf0 | c >> 18);
            s += (char)(0x80 | (c >> 12 & 0x3f));
            s += (char)(0x80 | (c >> 6 & 0x3f));
            s += (char)(0x80 | (c & 0x3f));
        }
    }
    bool hex4(uint32_t &c)
    {
        if (e - p < 4)
            return false;
        c = 0;
        for (int i = 0; i < 4; i++, p++) {
            int d = *p >= '0' && *p <= '9' ? *p - '0' : *p >= 'a' && *p <= 'f' ? *p - 'a' + 10
                  : *p >= 'A' && *p <= 'F' ? *p - 'A' + 10 : -1;
            if (d < 0)
                return false;
            c = c << 4 | (uint32_t)d;
        }
        return true;
    }
    bool string(std::string &s)
    {
        p++;
        while (p < e && *p != '"') {
            unsigned char ch = (unsigned char)*p;
            if (ch < 0x20)
                return false;
            if (ch != '\\') {
                s += *p++;
                continue;
            }
            if (++p >= e)
                return false;
            char x = *p++;
            uint32_t c;
            switch (x) {
            case '"': case '\\': case '/': s += x; break;
            case 'b': s += '\b'; break;
            case 'f': s += '\f'; break;
            case 'n': s += '\n'; break;
            case 'r': s += '\r'; break;
            case 't': s += '\t'; break;
            case 'u':
                if (!hex4(c))
                    return false;
                if (c >= 0xd800 && c < 0xdc00 && e - p >= 6 && p[0] == '\\' && p[1] == 'u') {
                    const char *back = p;
                    uint32_t lo;
                    p += 2;
                    if (hex4(lo) && lo >= 0xdc00 && lo < 0xe000)
                        c = 0x10000 + ((c - 0xd800) << 10) + (lo - 0xdc00);
                    else
                        p = back;
                }
                utf8(s, c);
                break;
            default:
                return false;
            }
        }
        if (p >= e)
            return false;
        p++;
        return true;
    }
    bool number(Json &v)
    {
        const char *s = p;
        if (p < e && *p == '-')
            p++;
        if (p < e && *p == '0')
            p++;
        else if (p < e && *p >= '1' && *p <= '9')
            while (p < e && *p >= '0' && *p <= '9') p++;
        else
            return false;
        if (p < e && *p == '.') {
            p++;
            if (p >= e || *p < '0' || *p > '9')
                return false;
            while (p < e && *p >= '0' && *p <= '9') p++;
        }
        if (p < e && (*p == 'e' || *p == 'E')) {
            p++;
            if (p < e && (*p == '+' || *p == '-'))
                p++;
            if (p >= e || *p < '0' || *p > '9')
                return false;
            while (p < e && *p >= '0' && *p <= '9') p++;
        }
        v.type = Json::NUM;
        v.n = strtod(std::string(s, p).c_str(), nullptr);
        return true;
    }
    bool value(Json &v)
    {
        if (++depth > 512)
            return false;
        ws();
        bool ok = false;
        if (p >= e)
            return false;
        if (*p == '{') {
            v.type = Json::OBJ;
            p++;
            ws();
            if (p < e && *p == '}') {
                p++;
                ok = true;
            } else {
                for (;;) {
                    ws();
                    if (p >= e || *p != '"')
                        break;
                    v.members.emplace_back();
                    if (!string(v.members.back().first))
                        break;
                    ws();
                    if (p >= e || *p++ != ':' || !value(v.members.back().second))
                        break;
                    ws();
                    if (p < e && *p == ',') {
                        p++;
                        continue;
                    }
                    ok = p < e && *p++ == '}';
                    break;
                }
            }
        } else if (*p == '[') {
            v.type = Json::ARR;
            p++;
            ws();
            if (p < e && *p == ']') {
                p++;
                ok = true;
            } else {
                for (;;) {
                    v.items.emplace_back();
                    if (!value(v.items.back()))
                        break;
                    ws();
                    if (p < e && *p == ',') {
                        p++;
                        continue;
                    }
                    ok = p < e && *p++ == ']';
                    break;
                }
            }
        } else if (*p == '"') {
            v.type = Json::STR;
            ok = string(v.s);
        } else if (lit("true")) {
            v.type = Json::BOOL;
            v.b = ok = true;
        } else if (lit("false")) {
            v.type = Json::BOOL;
            ok = true;
        } else if (lit("null")) {
            ok = true;
        } else {
            ok = number(v);
        }
        depth--;
        return ok;
    }
};

}  // namespace

bool Json::parse(const char *p, size_t len, Json &out)
{
    Parser ps{p, p + len};
    out = Json();
    if (!ps.value(out))
        return false;
    ps.ws();
    return ps.p == ps.e;
}

bool read_json(const std::string &file, size_t max, Json &out)
{
    int fd = open(file.c_str(), O_RDONLY | O_NONBLOCK | O_CLOEXEC);
    if (fd < 0)
        return false;
    struct stat st;
    bool ok = false;
    if (!fstat(fd, &st) && S_ISREG(st.st_mode) && (size_t)st.st_size <= max) {
        std::string buf((size_t)st.st_size, '\0');
        size_t got = 0;
        while (got < buf.size()) {
            ssize_t n = read(fd, &buf[got], buf.size() - got);
            if (n < 0 && errno == EINTR)
                continue;
            if (n <= 0)
                break;
            got += (size_t)n;
        }
        ok = got == buf.size() && Json::parse(buf.data(), buf.size(), out);
    }
    close(fd);
    return ok;
}

/* ---------------- interface description and apps ---------------- */

static size_t instance_count(const Json &config)
{
    const Json *in = config.get("instances");
    if (!in || in->type != Json::OBJ)
        return 0;               /* Hmi::load takes only an object of instances */
    std::set<std::string> keys;
    for (auto &m : in->members)
        keys.insert(m.first);
    return keys.size();
}

/* the oap_<uid> entries of dir, sorted; false when it cannot be read */
static bool app_folders(const std::string &dir, std::vector<std::string> &names, std::string *error)
{
    names.clear();
    DIR *d = opendir(dir.c_str());
    if (!d) {
        if (error)
            *error = strerror(errno);
        return false;
    }
    while (struct dirent *de = readdir(d)) {
        const char *n = de->d_name;
        size_t len = strlen(n);
        if (len > 4 && !strncmp(n, "oap_", 4) && strspn(n + 4, "0123456789") == len - 4)
            names.push_back(n);
    }
    closedir(d);
    std::sort(names.begin(), names.end());
    return true;
}

/* the uid of an oap_<uid> folder; false when it is not a uid */
static bool folder_uid(const std::string &name, uint32_t &uid)
{
    if (name.size() - 4 > 10)
        return false;
    unsigned long long v = strtoull(name.c_str() + 4, nullptr, 10);
    if (v > 0xffffffffull)
        return false;
    uid = (uint32_t)v;
    return true;
}

bool find_interface(const std::vector<std::string> &files, const std::string &apps_dir, std::string &file, Json &config)
{
    for (auto &f : files) {
        Json c;
        if (read_json(f, MAX_INTERFACE_JSON, c) && instance_count(c)) {
            file = f;
            config = std::move(c);
            return true;
        }
    }
    std::vector<std::string> names;
    app_folders(apps_dir, names, nullptr);
    size_t best = 0;
    for (auto &n : names) {
        std::string f = apps_dir + "/" + n + "/someipInterfaces/" + ID7_INTERFACE;
        Json c;
        if (read_json(f, MAX_INTERFACE_JSON, c) && instance_count(c) > best) {
            best = instance_count(c);
            file = f;
            config = std::move(c);
        }
    }
    return best > 0;
}

int vsomeip_api(const std::string &path)
{
    std::string name = path.substr(path.rfind('/') + 1);
    const std::string v3 = "libvsomeip3.so.3.1.", v2 = "libvsomeip.so.2.";
    if (!name.compare(0, v3.size(), v3))
        return 3;
    if (name.compare(0, v2.size(), v2))
        return 0;
    size_t digits = strspn(name.c_str() + v2.size(), "0123456789");
    return digits >= 2 && digits <= 3 && name[v2.size() + digits] == '.' &&
           atoi(name.c_str() + v2.size()) >= 10 ? 2 : 0;
}

static std::string stat_key(const std::string &file)
{
    struct stat st;
    if (stat(file.c_str(), &st))
        return "";
    char k[160];
    snprintf(k, sizeof k, "%llu:%lld:%llu:%lld.%09ld:%lld.%09ld", (unsigned long long)st.st_ino,
             (long long)st.st_size, (unsigned long long)st.st_nlink, (long long)st.st_mtim.tv_sec,
             st.st_mtim.tv_nsec, (long long)st.st_ctim.tv_sec, st.st_ctim.tv_nsec);
    return k;
}

using FileKeys = std::vector<std::pair<std::string, std::string>>;

/* the uids the app manager has registered: its registry, <apps>/oap_12201/data/apps/<appId>.json (its own folder:
 * an app cannot write there), each with the app's userId */
static std::set<uint32_t> registered_uids(const std::string &dir, FileKeys &keys)
{
    std::set<uint32_t> out;
    std::string reg = dir + "/oap_12201/data/apps";
    DIR *d = opendir(reg.c_str());
    if (!d)
        return out;
    std::vector<std::string> names;
    while (struct dirent *de = readdir(d)) {
        size_t len = strlen(de->d_name);
        if (len >= 5 && !strcmp(de->d_name + len - 5, ".json"))
            names.push_back(de->d_name);
    }
    closedir(d);
    for (auto &n : names) {
        Json entry;
        const Json *uid;
        std::string path = reg + "/" + n;
        keys.emplace_back(path, stat_key(path));
        if (!read_json(path, MAX_APP_JSON, entry) || !(uid = entry.get("userId")))
            continue;
        if (uid->is_int() && uid->n > 0 && uid->n <= 0xffffffffu)
            out.insert((uint32_t)uid->n);
        else if (uid->type == Json::STR && !uid->s.empty() && uid->s.find_first_not_of("0123456789") == std::string::npos) {
            uint32_t id;
            if (folder_uid("oap_" + uid->s, id) && id)
                out.insert(id);
        }
    }
    return out;
}

static std::map<std::string, uint32_t> read_apps(const std::string &dir, const Log &log,
                                                 const std::vector<std::string> &names, FileKeys &keys)
{
    std::map<std::string, std::vector<uint32_t>> claims;
    for (auto &n : names) {
        uint32_t uid;
        Json desc;
        const Json *app, *uuid;
        if (folder_uid(n, uid) && read_json(dir + "/" + n + "/rhmiData/application.json", MAX_APP_JSON, desc) &&
            (app = desc.get("application")) && (uuid = app->get("uuid")) && uuid->type == Json::STR)
            claims[uuid->s].push_back(uid);
    }
    std::map<std::string, uint32_t> apps;
    bool have_registered = false;
    std::set<uint32_t> registered;
    for (auto &c : claims) {
        std::vector<uint32_t> live = c.second;
        if (c.second.size() > 1) {
            if (!have_registered) {
                registered = registered_uids(dir, keys);
                have_registered = true;
            }
            live.clear();
            for (uint32_t uid : c.second)
                if (registered.count(uid))
                    live.push_back(uid);
        }
        if (live.size() == 1)
            apps[c.first] = live[0];
        if (c.second.size() > 1) {
            std::string uids;
            for (uint32_t uid : c.second)
                uids += (uids.empty() ? "" : ", ") + std::to_string(uid) + (registered.count(uid) ? " registered" : "");
            log("uuid " + c.first + " in folders " + uids + (live.empty() ? "; no registration found" :
                live.size() == 1 ? "; using registered uid " + std::to_string(live[0]) : "; multiple registrations, hidden"));
        }
    }
    return apps;
}

std::map<std::string, uint32_t> read_apps(const std::string &dir, const Log &log)
{
    return AppsReader(dir, log)();
}

const std::map<std::string, uint32_t> &AppsReader::operator()()
{
    std::string dk = stat_key(dir), rk = stat_key(dir + "/oap_12201/data/apps");
    bool dirty = !read || dk.empty() || dk != dir_key || rk != reg_key;
    for (size_t i = 0; !dirty && i < file_keys.size(); i++)
        dirty = stat_key(file_keys[i].first) != file_keys[i].second;
    if (!dirty)
        return apps;
    read = true;
    dir_key = dk;
    reg_key = rk;
    file_keys.clear();
    std::vector<std::string> names;
    std::string error;
    if (!app_folders(dir, names, &error)) {
        log("apps: " + error);
        apps.clear();
        return apps;
    }
    for (auto &n : names) {
        std::string path = dir + "/" + n + "/rhmiData/application.json";
        file_keys.emplace_back(path, stat_key(path));
    }
    apps = read_apps(dir, log, names, file_keys);
    return apps;
}

/* ---------------- SOME/IP payloads ---------------- */

namespace {

struct Reader {
    const uint8_t *p, *e;
    bool take(size_t n, uint64_t &v)
    {
        if ((size_t)(e - p) < n)
            return false;
        v = 0;
        for (size_t i = 0; i < n; i++)
            v = v << 8 | *p++;
        return true;
    }
    bool u32(uint32_t &v)
    {
        uint64_t x;
        if (!take(4, x))
            return false;
        v = (uint32_t)x;
        return true;
    }
    /* a sub-reader over the next n bytes, which this one skips */
    bool sub(uint32_t n, Reader &r)
    {
        if ((size_t)(e - p) < n)
            return false;
        r = Reader{p, p + n};
        p += n;
        return true;
    }
};

bool decode(const Json &schema, Reader &r, Value &v, int depth)
{
    const Json *t = schema.get("t");
    if (!t || t->type != Json::STR || depth > 64)
        return false;
    const std::string &ty = t->s;
    static const struct { const char *name; int size; bool sign; } ints[] = {
        {"UInt8", 1, false}, {"UInt16", 2, false}, {"UInt32", 4, false}, {"UInt64", 8, false},
        {"Int8", 1, true}, {"Int16", 2, true}, {"Int32", 4, true}, {"Int64", 8, true},
        {"Enum", 4, false},
    };
    for (auto &i : ints) {
        if (ty != i.name)
            continue;
        uint64_t x;
        if (!r.take((size_t)i.size, x))
            return false;
        v.type = Value::NUM;
        if (i.sign && i.size < 8 && (x >> (i.size * 8 - 1)))
            x |= ~0ull << (i.size * 8);
        v.n = i.sign ? (double)(int64_t)x : (double)x;
        return true;
    }
    uint64_t x;
    uint32_t len;
    Reader in;
    if (ty == "Bool") {
        if (!r.take(1, x))
            return false;
        v.type = Value::BOOL;
        v.n = x != 0;
        return true;
    }
    if (ty == "Float" || ty == "Double") {
        size_t n = ty == "Float" ? 4 : 8;
        if (!r.take(n, x))
            return false;
        v.type = Value::NUM;
        if (n == 4) {
            uint32_t b = (uint32_t)x;
            float f;
            memcpy(&f, &b, 4);
            v.n = f;
        } else {
            memcpy(&v.n, &x, 8);
        }
        return true;
    }
    if (ty == "Utf8D") {
        if (!r.u32(len) || !r.sub(len, in))
            return false;
        if (in.e - in.p >= 3 && in.p[0] == 0xef && in.p[1] == 0xbb && in.p[2] == 0xbf)
            in.p += 3;
        const uint8_t *nul = (const uint8_t *)memchr(in.p, 0, (size_t)(in.e - in.p));
        v.type = Value::STR;
        v.s.assign((const char *)in.p, (size_t)((nul ? nul : in.e) - in.p));
        return true;
    }
    const Json *e = schema.get("e");
    if (ty == "Struct") {
        if (!e || e->type != Json::ARR)
            return false;
        v.type = Value::STRUCT;
        for (auto &m : e->items) {
            const Json *n = m.get("n");
            v.items.emplace_back();
            v.names.push_back(n && n->type == Json::STR ? n->s : "");
            if (!decode(m, r, v.items.back(), depth + 1))
                return false;
        }
        return true;
    }
    if (ty == "ArrayD" || ty == "Map") {
        const Json *k = schema.get("k"), *val = ty == "Map" ? schema.get("v") : e;
        if (!val || (ty == "Map" && !k) || !r.u32(len) || !r.sub(len, in))
            return false;
        v.type = ty == "Map" ? Value::MAP : Value::LIST;
        while (in.p < in.e) {
            const uint8_t *at = in.p;
            if (k) {
                v.items.emplace_back();
                if (!decode(*k, in, v.items.back(), depth + 1))
                    return false;
            }
            v.items.emplace_back();
            if (!decode(*val, in, v.items.back(), depth + 1))
                return false;
            if (in.p == at)
                return false;   /* an element of no bytes: the schema cannot be right */
        }
        return true;
    }
    if (ty == "Union") {
        uint32_t which;
        if (!e || e->type != Json::ARR || !r.u32(len) || !r.u32(which) || !r.sub(len, in) || which < 1 ||
            which > e->items.size())
            return false;
        const Json &m = e->items[which - 1];
        const Json *n = m.get("n");
        v.type = Value::UNION;
        v.names.push_back(n && n->type == Json::STR ? n->s : "");
        v.items.emplace_back();
        return decode(m, in, v.items.back(), depth + 1);
    }
    return false;
}

}  // namespace

bool decode(const Json &schema, const uint8_t *data, size_t len, Value &out)
{
    Reader r{data, data + len};
    out = Value();
    return decode(schema, r, out, 0);
}

/* ---------------- the HMI's description ---------------- */

static bool get_id(const Json *j, uint32_t max, uint32_t &out)
{
    if (!j || !j->is_int() || j->n < 0 || j->n > max)
        return false;
    out = (uint32_t)j->n;
    return true;
}

static const Json *path(const Json &j, std::initializer_list<const char *> keys)
{
    const Json *p = &j;
    for (const char *k : keys)
        if (!p || !(p = p->get(k)))
            return nullptr;
    return p;
}

static bool groups(const Json *g, std::set<uint16_t> &out)
{
    if (!g || g->type != Json::ARR || g->items.empty())
        return false;
    for (auto &i : g->items) {
        uint32_t v;
        if (!get_id(&i, 0xffff, v))
            return false;
        out.insert((uint16_t)v);
    }
    return true;
}

bool Hmi::load(const Json &c, std::string &error)
{
    uint32_t v;
    if (!get_id(c.get("serviceId"), 0xffff, v)) {
        error = "no serviceId";
        return false;
    }
    service = (uint16_t)v;
    if (!get_id(path(c, {"version", "major"}), 0xff, v)) {
        error = "no version.major";
        return false;
    }
    major = (uint8_t)v;
    minor = 0;
    if (path(c, {"version", "minor"}) && !get_id(path(c, {"version", "minor"}), 0xffffffffu, minor)) {
        error = "bad version.minor";
        return false;
    }
    const Json *in = c.get("instances");
    if (!in || in->type != Json::OBJ) {
        error = "no instances";
        return false;
    }
    for (auto &m : in->members) {
        if (!get_id(c.get("instances")->get(m.first), 0xffff, v)) {
            error = "bad instance " + m.first;
            return false;
        }
        instances.insert((uint16_t)v);
    }
    uuid_schema = path(c, {"fields", "uuid", "schema"});
    stack_schema = path(c, {"fields", "applicationStack", "schema"});
    notify_schema = path(c, {"events", "notify", "schema"});
    if (!get_id(path(c, {"fields", "uuid", "getter", "id"}), 0xffff, v) || !uuid_schema) {
        error = "no uuid field";
        return false;
    }
    uuid_getter = (uint16_t)v;
    if (!get_id(path(c, {"fields", "applicationStack", "event", "id"}), 0xffff, v) || !stack_schema ||
        !groups(path(c, {"fields", "applicationStack", "event", "groups"}), stack_groups)) {
        error = "no applicationStack event";
        return false;
    }
    stack_event = (uint16_t)v;
    /* without a notify event the app in front is still reported; what covers it is not */
    if (!path(c, {"events", "notify"})) {
        notify_schema = nullptr;
        return true;
    }
    if (!get_id(path(c, {"events", "notify", "id"}), 0xffff, v) || !notify_schema ||
        !groups(path(c, {"events", "notify", "groups"}), notify_groups)) {
        error = "no notify event";
        return false;
    }
    notify_event = (uint16_t)v;
    const Json *members = notify_schema->get("e");
    for (size_t i = 0; members && members->type == Json::ARR && i < members->items.size(); i++) {
        const Json &m = members->items[i];
        const Json *n = m.get("n"), *values = m.get("e");
        if (n && n->type == Json::STR && n->s == "eventType" && values) {
            const Json *f = values->get("FOCUS"), *vis = values->get("VISIBLE");
            if (f && f->type == Json::NUM)
                focus = f->n;
            if (vis && vis->type == Json::NUM)
                visible = vis->n;
        }
    }
    if (focus < 0 || visible < 0) {
        error = "no FOCUS and VISIBLE in notify's eventType";
        return false;
    }
    return true;
}

/* ---------------- the reports ---------------- */

std::set<uint32_t> Gate::uids_of(const std::vector<uint16_t> &instances) const
{
    std::set<uint32_t> uids;
    for (uint16_t i : instances) {
        auto s = shown.find(i);
        auto a = s == shown.end() ? apps.end() : apps.find(s->second);
        if (a != apps.end())
            uids.insert(a->second);
    }
    return uids;
}

static std::string line(const char *word, const std::set<uint32_t> &uids)
{
    std::string l = word;
    for (uint32_t uid : uids)
        l += " " + std::to_string(uid);
    return l;
}

void Gate::report()
{
    std::vector<uint16_t> in;
    for (auto &s : shown)
        in.push_back(s.first);
    std::string l = line("foreground", uids_of(in));
    if (!reported || l != last) {
        reported = true;
        last = l;
        write(l + "\n");
    }
    report_covered(false);
}

/* An app newly covered is reported once it has stayed so for COVER_SETTLE_MS since the last change; uncovered at
 * once. */
void Gate::report_covered(bool settled)
{
    std::vector<uint16_t> covered;
    for (auto &s : shown) {
        auto f = focus.find(s.first);
        if (f != focus.end() && f->second.lost && f->second.focused.empty())
            covered.push_back(s.first);
    }
    std::set<uint32_t> uids = uids_of(covered);
    std::string l = line("covered", uids);
    arm(-1);
    if (l == last_covered)
        return;
    if (!settled)
        for (uint32_t uid : uids)
            if (!last_covered_set.count(uid)) {
                arm(COVER_SETTLE_MS);
                return;
            }
    last_covered = l;
    last_covered_set = uids;
    write(l + "\n");
}

void Gate::start()
{
    apps = get_apps();
    report();
}

void Gate::leave(uint16_t instance)
{
    front[instance] = false;
    focus.erase(instance);
    if (shown.erase(instance))
        report();
}

void Gate::unavailable(uint16_t instance) { leave(instance); }

bool Gate::stack(uint16_t instance, const uint8_t *data, size_t len)
{
    Value v;
    if (!decode(*hmi.stack_schema, data, len, v) || v.type != Value::MAP) {
        log("instance " + std::to_string(instance) + ": an applicationStack it cannot read");
        return false;
    }
    bool root = false;
    for (size_t i = 0; i + 1 < v.items.size(); i += 2)
        root = root || (v.items[i].type == Value::STR && v.items[i].s == "ROOT_APP");
    if (!root) {
        leave(instance);
        return false;
    }
    Focus &f = focus[instance];
    for (size_t i = 1; i < v.items.size(); i += 2)
        if (v.items[i].type == Value::LIST)
            for (auto &id : v.items[i].items)
                if (id.type == Value::NUM)
                    f.states.insert((uint32_t)id.n);
    front[instance] = true;
    return true;
}

void Gate::uuid(uint16_t instance, const uint8_t *data, size_t len)
{
    Value v;
    if (!decode(*hmi.uuid_schema, data, len, v) || v.type != Value::STR) {
        log("instance " + std::to_string(instance) + ": a uuid it cannot read");
        return;
    }
    auto f = front.find(instance);
    if (f == front.end() || !f->second)
        return;
    apps = get_apps();
    shown[instance] = v.s;
    report();
}

static const Value *member(const Value &v, const char *name)
{
    for (size_t i = 0; i < v.items.size() && i < v.names.size(); i++)
        if (v.names[i] == name)
            return &v.items[i];
    return nullptr;
}

void Gate::notify(uint16_t instance, const uint8_t *data, size_t len)
{
    Value ev;
    if (!decode(*hmi.notify_schema, data, len, ev) || ev.type != Value::STRUCT) {
        log("instance " + std::to_string(instance) + ": a notify event it cannot read");
        return;
    }
    Focus &f = focus[instance];
    const Value *type = member(ev, "eventType"), *source = member(ev, "sourceId"), *params = member(ev, "parameterMap");
    if (!type || type->type != Value::NUM || !source || source->type != Value::NUM)
        return;
    uint32_t id = (uint32_t)source->n;
    /* the event's value (parameter 0), when it is a boolean */
    int flag = -1;
    for (size_t i = 0; params && params->type == Value::MAP && i + 1 < params->items.size(); i += 2) {
        const Value &k = params->items[i], &p = params->items[i + 1];
        if (k.type == Value::NUM && k.n == 0)
            flag = p.type == Value::UNION && p.names[0] == "booleanValue" && p.items[0].type == Value::BOOL
                ? (int)p.items[0].n : -1;
    }
    if (type->n == hmi.visible) {
        f.states.insert(id);
    } else if (type->n == hmi.focus && flag >= 0 && f.states.count(id)) {
        if (flag) {
            f.focused.insert(id);
            f.lost = false;
        } else {
            f.focused.erase(id);
            f.lost = true;
        }
        report_covered(false);
    }
}

void Gate::settled() { report_covered(true); }

}  // namespace fg
