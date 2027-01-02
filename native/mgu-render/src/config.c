#include "config.h"

#include <ctype.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "log.h"

void cfg_defaults(struct cfg *c)
{
    memset(c, 0, sizeof *c);
    snprintf(c->socket_path, sizeof c->socket_path, "/run/mgu-render/render.sock");
    snprintf(c->shared_path, sizeof c->shared_path, "/run/mgu-renderd/renderd.sock");
    snprintf(c->bridge_path, sizeof c->bridge_path, "/dev/shm/display-bridge/bridge.sock");
    const char *other[] = { "/etc/systemd/system/mgu-renderd.service", "/run/systemd/system/mgu-renderd.service",
                            "/etc/systemd/system/idrive7-renderd.service" };
    for (int i = 0; i < 3; i++) snprintf(c->shared_yield[i], sizeof c->shared_yield[i], "%s", other[i]);
    c->n_shared_yield = 3;
    snprintf(c->wayland_display, sizeof c->wayland_display, "wayland-0");
    c->embed = 1;
    c->embed_zero_copy = 1;
    c->tick_early = 1;
    c->readback_pbo = 1;
    c->embed_finish = 0;
    snprintf(c->hmi_display, sizeof c->hmi_display, "wayland-1");
    c->embed_surface_id = 0x500;
    c->embed_area[0] = 104; c->embed_area[1] = 88; c->embed_area[2] = 1796; c->embed_area[3] = 632;
    snprintf(c->embed_marker, sizeof c->embed_marker, "/run/mgu-render/hmi-template");
    snprintf(c->hmi_process, sizeof c->hmi_process, "HmiMain3D");
    snprintf(c->local_conf, sizeof c->local_conf, "/var/opt/mgu-render/mgu-render.local.conf");
    c->gate_legacy = 1;
    const uint32_t y[] = { 0x197, 0x198, 0x19d, 0x19f };
    memcpy(c->yield_surfaces, y, sizeof y);
    c->n_yield = 4;
    c->touch = 1;
    snprintf(c->touch_iface, sizeof c->touch_iface, "auto");
    snprintf(c->touch_saddr, sizeof c->touch_saddr, "160.48.199.115");
    snprintf(c->controller_gate, sizeof c->controller_gate, "/run/mgu-renderd/inputgate");
    snprintf(c->controller_lib, sizeof c->controller_lib, "mgu-inputgate");
}

static int str(char *dst, size_t n, const char *v, const char *key)
{
    if (strlen(v) >= n) {
        log_error("%s: value too long", key);
        return -1;
    }
    snprintf(dst, n, "%s", v);
    return 0;
}

static int num(const char *v, long *out)
{
    char *e;
    long x = strtol(v, &e, 0);
    if (e == v || *e)
        return -1;
    *out = x;
    return 0;
}

static int rect(int r[4], const char *v, int min_size)
{
    int a[4];
    if (sscanf(v, "%d , %d , %d , %d", &a[0], &a[1], &a[2], &a[3]) != 4 || a[2] < min_size || a[3] < min_size)
        return -1;
    memcpy(r, a, sizeof a);
    return 0;
}

#define STR(k, f) if (!strcmp(key, k)) return str(c->f, sizeof c->f, value, key)

int cfg_set(struct cfg *c, const char *key, const char *value)
{
    long n;
    STR("socket_path", socket_path);
    STR("socket_group", socket_group);
    STR("shared_path", shared_path);
    STR("bridge_path", bridge_path);
    STR("wayland_display", wayland_display);
    STR("hmi_display", hmi_display);
    STR("embed_marker", embed_marker);
    STR("hmi_process", hmi_process);
    STR("local_conf", local_conf);
    STR("foreground_gate", foreground_gate);
    STR("touch_iface", touch_iface);
    STR("touch_saddr", touch_saddr);
    STR("overlay_apps", overlay_apps);
    STR("controller_gate", controller_gate);
    STR("controller_lib", controller_lib);
    STR("record_dir", record_dir);
    if (!strcmp(key, "embed_area")) {
        if (rect(c->embed_area, value, 1) == 0)
            return 0;
        log_error("%s: x,y,w,h with a size expected", key);
        return -1;
    }
    if (!strcmp(key, "app_area") || !strcmp(key, "touch_area")) {
        int *r = key[0] == 'a' ? c->app_area : c->touch_area;
        if (!strcmp(value, "auto")) {
            memset(r, 0, 4 * sizeof *r);
            return 0;
        }
        if (rect(r, value, 0) == 0)
            return 0;
        log_error("%s: x,y,w,h or auto expected", key);
        return -1;
    }
    if (!strcmp(key, "shared_yield")) {
        char paths[CFG_MAX_SHARED_YIELD][sizeof c->shared_yield[0]] = { 0 };
        int count = 0;
        for (const char *p = value; *p;) {
            while (*p == ',' || isspace((unsigned char)*p))
                p++;
            size_t n = strcspn(p, ", \t");
            if (!n)
                break;
            if (count == CFG_MAX_SHARED_YIELD || n >= sizeof c->shared_yield[0]) {
                log_error("%s: at most %d paths of %d characters", key, CFG_MAX_SHARED_YIELD, (int)sizeof c->shared_yield[0] - 1);
                return -1;
            }
            snprintf(paths[count++], sizeof paths[0], "%.*s", (int)n, p);
            p += n;
        }
        memcpy(c->shared_yield, paths, count * sizeof paths[0]);
        c->n_shared_yield = count;
        return 0;
    }
    if (!strcmp(key, "yield_surfaces")) {
        uint32_t ids[CFG_MAX_YIELD];
        int count = 0;
        const char *p = value;
        while (isspace((unsigned char)*p)) p++;
        while (*p) {
            char *e;
            errno = 0;
            unsigned long id = strtoul(p, &e, 0);
            if (count == CFG_MAX_YIELD || *p == '-' || e == p || errno == ERANGE || id > UINT32_MAX ||
                (*e && *e != ',' && !isspace((unsigned char)*e))) {
                log_error("%s: at most %d unsigned surface IDs expected", key, CFG_MAX_YIELD);
                return -1;
            }
            ids[count++] = (uint32_t)id;
            p = e;
            while (*p == ',' || isspace((unsigned char)*p)) p++;
        }
        memcpy(c->yield_surfaces, ids, count * sizeof ids[0]);
        c->n_yield = count;
        return 0;
    }
    if (num(value, &n)) {
        log_error("%s: '%s' is not a number", key, value);
        return -1;
    }
    if (!strncmp(key, "fps.", 4) && key[4]) {
        int i = 0;
        while (i < c->n_app_fps && strcmp(c->app_fps[i].app, key + 4)) i++;
        if (i == CFG_MAX_APP_FPS || strlen(key + 4) >= sizeof c->app_fps[0].app || n < 0 || n > 1000) {
            log_error("%s: too many apps, too long a name or not 0..1000", key);
            return -1;
        }
        if (i == c->n_app_fps) c->n_app_fps++;
        snprintf(c->app_fps[i].app, sizeof c->app_fps[i].app, "%s", key + 4);
        c->app_fps[i].fps = (int)n;
        return 0;
    }
    if (!strcmp(key, "fps")) {
        if (n < 0 || n > 1000) { log_error("fps: 0..1000"); return -1; }
        c->fps = (int)n;
        return 0;
    }
    if (!strcmp(key, "screen_id")) c->screen_id = (uint32_t)n;
    else if (!strcmp(key, "embed")) c->embed = n != 0;
    else if (!strcmp(key, "embed_surface_id")) c->embed_surface_id = (uint32_t)n;
    else if (!strcmp(key, "embed_zero_copy")) c->embed_zero_copy = n != 0;
    else if (!strcmp(key, "tick_early")) c->tick_early = n != 0;
    else if (!strcmp(key, "readback_pbo")) c->readback_pbo = n != 0;
    else if (!strcmp(key, "embed_finish")) c->embed_finish = n != 0;
    else if (!strcmp(key, "gate_legacy")) c->gate_legacy = n != 0;
    else if (!strcmp(key, "touch")) c->touch = n != 0;
    else if (!strcmp(key, "verbose")) c->verbose = n != 0;
    else {
        log_error("unknown setting '%s'", key);
        return -1;
    }
    return 0;
}

static int parse_pair(struct cfg *c, char *buf)
{
    char *eq = strchr(buf, '=');
    if (!eq) {
        log_error("'%s': key=value expected", buf);
        return -1;
    }
    *eq = 0;
    char *k = buf, *v = eq + 1;
    while (isspace((unsigned char)*k)) k++;
    char *e = k + strlen(k);
    while (e > k && isspace((unsigned char)e[-1])) *--e = 0;
    while (isspace((unsigned char)*v)) v++;
    e = v + strlen(v);
    while (e > v && isspace((unsigned char)e[-1])) *--e = 0;
    return cfg_set(c, k, v);
}

int cfg_set_pair(struct cfg *c, const char *pair)
{
    char *buf = strdup(pair);
    if (!buf) return -1;
    int rc = parse_pair(c, buf);
    free(buf);
    return rc;
}

int cfg_load(struct cfg *c, const char *path)
{
    FILE *f = fopen(path, "r");
    if (!f) {
        log_error("%s: cannot open", path);
        return -1;
    }
    char *line = NULL;
    size_t cap = 0;
    int rc = 0, ln = 0;
    while (getline(&line, &cap, f) >= 0) {
        ln++;
        char *p = line;
        while (isspace((unsigned char)*p)) p++;
        if (!*p || *p == '#')
            continue;
        p[strcspn(p, "\r\n")] = 0;
        if (parse_pair(c, p)) {
            log_error("%s:%d: bad line", path, ln);
            rc = -1;
        }
    }
    if (!feof(f)) rc = -1;
    free(line);
    fclose(f);
    return rc;
}

/* The local file is optional: absent is fine, a bad line is logged and the good ones still apply,
 * so a typo there never keeps the renderer from starting. It may not name another local file. */
int cfg_load_local(struct cfg *c)
{
    char path[sizeof c->local_conf];
    snprintf(path, sizeof path, "%s", c->local_conf);
    if (!path[0] || access(path, F_OK)) return 0;
    int rc = cfg_load(c, path);
    snprintf(c->local_conf, sizeof c->local_conf, "%s", path);
    return rc;
}

int cfg_fps(const struct cfg *c, const char *app)
{
    for (int i = 0; i < c->n_app_fps; i++)
        if (!strcmp(c->app_fps[i].app, app)) return c->app_fps[i].fps;
    return c->fps;
}
