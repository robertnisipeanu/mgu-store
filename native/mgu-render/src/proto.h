/*
 * mgu-render wire protocol. PROTOCOL.md describes it in full.
 *
 * Stream socket, little endian. Every message: u32 type, u32 payload length, payload.
 * Draw commands are a stream of 32-bit words: an opcode word, then its arguments
 * (f32 coordinates in the app's logical pixels, u32 colours as 0xRRGGBBAA).
 *
 * Three dialects share the socket (ours, /run/mgu-render/render.sock, and the community one linked to it) and messages 1-8:
 *   upstream  idrive7-apps kit/renderd (protocol 1): 9 IMAGE, 10 GRAB, 105 CCU
 *   iterio    IterioDev mgu-renderd (protocol 4):    9 CLAIM, 10 IMAGE, 11 DROP_IMAGE, 13 VIDEO, 14 DROP_VIDEO,
 *                                                    105 TOUCH, 106 CLOSED
 *   native    mgu-render/1, asked for in HELLO:      the iterio messages + the X_* extensions below
 * A legacy connection's dialect is read from the first message only one of them sends (dialect.c).
 *
 * Derived from mgu-renderd src/proto.h (idrive7-apps kit/renderd, MIT, Copyright (c) 2026
 * cauliflowermossgrape; touch routing, pictures and video by IterioDev).
 */
#ifndef MGU_PROTO_H
#define MGU_PROTO_H
#include <stdint.h>

/* E_READY's version word, which iterio's kit reads (>= 3: pictures, >= 4: video); upstream's kit ignores it */
#define MGU_PROTO_VERSION 4
/* the native dialect's version (X_READY) */
#define MGU_NATIVE_VERSION 1
#define MGU_NATIVE_TOKEN "proto=mgu-render/"

/* DBR: display-bridge's protocol (dbr.h), its own framing, told by its magic in a connection's first bytes */
enum { DIALECT_UNKNOWN = 0, DIALECT_UPSTREAM = 1, DIALECT_ITERIO = 2, DIALECT_NATIVE = 3, DIALECT_DBR = 4 };

/* client -> daemon, all dialects */
enum {
    M_HELLO = 1,      /* utf8 app id; native: app id, NUL, "proto=mgu-render/1" (NUL-separated key=value fields) */
    M_PLACE = 2,      /* i32 x, y, w, h (screen px), f32 scale, f32 ox, f32 oy: device = logical * scale + (ox, oy) */
    M_SHOW = 3,       /* u32 on */
    M_ATLAS = 4,      /* u32 id, u32 w, u32 h, w*h alpha bytes (padded to 4) */
    M_RAMP = 5,       /* u32 id, u32 n, u32 colour[n] - evenly spaced stops */
    M_LAYER = 6,      /* u32 id, f32 w, f32 h, commands: drawn once into a cached texture */
    M_FRAME = 7,      /* commands: the next frame */
    M_DROP_LAYER = 8, /* u32 id */
};

/* client -> daemon, upstream */
enum {
    MU_IMAGE = 9,     /* u32 id, u32 w, u32 h, w*h RGBA bytes (opaque): a pixel image, replaced on every upload */
    MU_GRAB = 10,     /* u32 on: this app wants the iDrive controller to itself (the HMI's controller gate) */
};

/* client -> daemon, iterio and native */
enum {
    MI_CLAIM = 9,     /* u32 n, (f32 x y w h)*n logical px: touch there is this app's while it is shown (n 0 = none) */
    MI_IMAGE = 10,    /* u32 id, u32 w, u32 h (1..1024), w*h*4 bytes RGBA premultiplied, rows top-down; same id replaces */
    MI_DROP_IMAGE = 11,/* u32 id */
    MI_FPS = 12,      /* u32 max frames a second (0 = no cap, at most 1000): faster frames wait, TICK comes at that rate;
                         upstream sends none, so it needs no dialect */
    MI_VIDEO = 13,    /* u32 id, utf8 frame file path (/dev/shm/mgu-video-*, NUL padded): that video's frames; same id
                         replaces; upstream sends none (13 and 14 need no dialect either) */
    MI_DROP_VIDEO = 14,/* u32 id */
};

/*
 * Video frames (MI_VIDEO): another program (a player) writes them to a file /dev/shm/mgu-video-<name>; the app names
 * the file and draws OP_VIDEO where the picture goes. The file: struct mgu_video_head, then nslot frames of w*h*3/2
 * bytes each, rows without padding: I420 (the Y plane, then U, then V) or NV12 (the Y plane, then one plane of U V
 * pairs, w/2 pairs a row, h/2 rows), as format says (NV12 where X_READY offers CAP_VIDEO_NV12). The writer fills slot (slot + 1) % nslot,
 * then sets slot, then seq + 1; the renderer reads seq + slot, then that slot - with 3 slots the writer is two frames
 * away from the one being read. A newer seq draws the app's last frame again, without a message from the app.
 */
#define MGU_VIDEO_MAGIC 0x4656474du   /* "MGVF" */
enum { MGU_VIDEO_I420 = 0, MGU_VIDEO_NV12 = 1 };
struct mgu_video_head {
    uint32_t magic, version;          /* MGU_VIDEO_MAGIC, 1 */
    uint32_t w, h;                    /* even, 16..2048 */
    uint32_t seq, slot, nslot;        /* frames written so far, the newest one's slot, slots (1..4) */
    uint32_t matrix, full;            /* colours: 0 BT.601 / 1 BT.709; 0 limited (16-235) / 1 full range */
    uint32_t format;                  /* MGU_VIDEO_I420 (0) / MGU_VIDEO_NV12 (1) */
    uint32_t pad[6];                  /* 64 bytes */
};

/* client -> daemon, native only ("MR" + n: clear of every number the other dialects use) */
enum {
    X_MODE = 0x4d520001,    /* u32 mode (MODE_*)[, u32 layout (LAYOUT_*, embed; none: LAYOUT_PAGE)]: where the surface
                               goes; before PLACE, or again to move it. A layout only while X_READY offers it */
    X_GRAB = 0x4d520002,    /* u32 on[, u32 hold (HOLD_*)]: as MU_GRAB, events come as X_CCU; hold: the parts the HMI
                               doesn't get meanwhile, 0 or none = all three (the gate's file names them) */
    X_PIXMAP = 0x4d520003,  /* u32 id, u32 w, u32 h (1..GFX_PIXMAP_SIDE), u32 format (PIX_*), u32 filter (0 nearest,
                               1 linear): an image the app writes in regions (X_PIXELS); drawn with OP_IMAGE */
    X_PIXELS = 0x4d520004,  /* u32 id, u32 n (1..64), (u32 x y w h)*n, then each rect's pixels in turn, rows top-down,
                               packed (w * bytes per pixel per row), the whole padded to 4 */
    X_PALETTE = 0x4d520005, /* u32 id, 256 * 3 bytes RGB: an INDEX8 pixmap's colours, for the whole picture */
    X_FINGERS = 0x4d520006, /* u32 on: every finger of a gesture in a claim comes as X_FINGER, instead of TOUCH */
    X_PNG = 0x4d520007,     /* u32 id, u32 max side (1..1024), then a PNG file: decoded, scaled down to fit max and
                               kept as MI_IMAGE's picture id (same id space, limits and replace); X_PICTURE answers */
    X_ATLAS_Z = 0x4d520008, /* u32 id, u32 w, u32 h, then a zlib stream of the w*h alpha bytes: as M_ATLAS */
};

/* pixmap formats */
enum { PIX_RGBA_PREMUL = 1, PIX_RGBA_OPAQUE = 2, PIX_INDEX8 = 3 };

#define X_READY_WORDS 27

/* placement modes */
enum { MODE_LAYER = 1, MODE_EMBED = 2 };
/* embed layouts: which page template the app's own page names (js/hmi_template.js, LAYOUTS). LAYOUT_PAGE: the HMI's
   regular app page, the box right of its back column; LAYOUT_WIDE: that page with the box the whole width (the back
   arrow over the app); LAYOUT_WIDE_NOBACK: a full-screen page, the box the whole width, no back arrow;
   LAYOUT_WIDE_NOBACK_TALL: that page, the box 12 rows taller, from the title bar's bottom edge. LAYOUT_WIDE and
   LAYOUT_WIDE_NOBACK share a surface and a size; LAYOUT_WIDE_NOBACK_TALL has its own. X_READY's word 13 has the
   bits of the first LAYOUTS_22 (the 22-word X_READY's), word 22 every one. */
enum { LAYOUT_PAGE = 0, LAYOUT_WIDE = 1, LAYOUT_WIDE_NOBACK = 2, LAYOUT_WIDE_NOBACK_TALL = 3, LAYOUTS = 4 };
#define LAYOUTS_22 3

/* daemon -> client, all dialects */
enum {
    E_READY = 101,    /* u32 version, u32 screen w, u32 screen h, u32 touch routing on */
    E_TICK = 102,     /* u32 frame number, u32 ms since start: the compositor took the last frame, send the next */
    E_ERROR = 103,    /* utf8 text */
    E_STATS = 104,    /* u32 frames shown in the last second, u32 avg render us, u32 max render us; native: u32 STATS_* */
};
enum { STATS_ZERO_COPY = 1 };   /* the frames were drawn straight into the HMI compositor's GPU buffer (embed) */
/* while this file exists, each shown app's stats are logged once a second (info) */
#define STATS_LOG_FILE "/run/mgu-render/stats-log"

/* daemon -> client, upstream */
enum {
    EU_CCU = 105,     /* the controller event the HMI didn't get (while this app holds the grab): FrontCCU
                         RotaryEncoderStateFront as on the wire - u8 sequence, u16 BE knob, u8 press, u8 tilt, ... */
};

/* daemon -> client, iterio and native */
enum {
    EI_TOUCH = 105,   /* u32 phase (1 down, 2 move, 3 up), f32 x, f32 y logical px: a gesture that began in a claim */
    EI_CLOSED = 106,  /* (none) the HMI was touched outside the claims: the user left the app, it is hidden (SHOW 0) */
};

/* daemon -> client, native only */
enum {
    X_READY = 0x4d520101,   /* before E_READY: u32 native version, u32 modes (bit per MODE_*), u32 caps (CAP_*),
                               i32 embed box x y w h (0 0 0 0: no embed), i32 app area x y w h, u32 pixmap side,
                               u32 refresh mHz, u32 layouts offered now (bit per LAYOUT_* below LAYOUTS_22),
                               i32 x y w h of LAYOUT_WIDE's box, of LAYOUT_WIDE_NOBACK's (0 0 0 0 when not offered),
                               u32 layouts offered now (bit per LAYOUT_*), i32 x y w h of LAYOUT_WIDE_NOBACK_TALL's
                               box (0 0 0 0 when not offered): X_READY_WORDS */
    X_STATE = 0x4d520102,   /* u32 mode, u32 on screen, u32 in front (the HMI shows the app's screen), u32 layout
                               (LAYOUT_*, embed): on change, and after a refused X_MODE */
    X_CCU = 0x4d520103,     /* as EU_CCU */
    X_FINGER = 0x4d520104,  /* u32 phase (1 down, 2 move, 3 up, 4 cancel: its UP was lost, not a tap), u32 finger id
                               (0..15), f32 x, f32 y logical px: one finger of a gesture that began in a claim
                               (after X_FINGERS 1) */
    X_PICTURE = 0x4d520105, /* u32 id, u32 w, u32 h: the picture X_PNG made, its size; 0 0 when there is none (an
                               E_ERROR says why) */
};

enum {
    CAP_TOUCH_ROUTE = 1,    /* claims take touch (MI_CLAIM) */
    CAP_CONTROLLER = 2,     /* GRAB holds the controller back from the HMI (the HMI's controller gate is loaded) */
    CAP_FRONT_GATE = 4,     /* surfaces show only while the app's screen is in front */
    CAP_PIXMAP = 8,         /* X_PIXMAP / X_PIXELS / X_PALETTE */
    CAP_VIDEO = 16,         /* MI_VIDEO / MI_DROP_VIDEO / OP_VIDEO */
    CAP_EMBED_ZERO_COPY = 32, /* embed frames are drawn straight into the HMI compositor's GPU buffers (no readback) */
    CAP_FINGERS = 64,       /* X_FINGERS: every finger, with its id (X_FINGER) */
    CAP_CONTROLLER_HOLD = 128, /* the loaded gate holds only the parts X_GRAB's hold names (else all three) */
    CAP_VIDEO_NV12 = 256,   /* video frame files may be NV12 (mgu_video_head format 1) */
    CAP_PACKED = 512,       /* X_PNG / X_PICTURE / X_ATLAS_Z */
};

/* X_GRAB's hold: the parts of the controller the HMI doesn't get while the app grabs it */
enum {
    HOLD_KNOB = 1,
    HOLD_PRESS = 2,
    HOLD_TILT = 4,
    HOLD_ALL = 7,
};

/* draw opcodes, all dialects */
enum {
    OP_CLEAR = 1,     /* c */
    OP_RECT = 2,      /* x y w h c */
    OP_GRAD = 3,      /* x y w h n (t c)*n  vertical gradient */
    OP_RRECT = 4,     /* x y w h r c */
    OP_RSTROKE = 5,   /* x y w h r lw c */
    OP_CARD = 6,      /* x y w h r n (t c)*n  rounded rect, vertical gradient */
    OP_RAMPRECT = 7,  /* x y w h r ramp spanX spanW  rounded rect, horizontal colour ramp */
    OP_ARC = 8,       /* cx cy r0 r1 a0 a1 c flags ramp rf rt  (degrees clockwise from 12 o'clock; flags 1 round caps, 2 ramp) */
    OP_LINE = 9,      /* xa ya xb yb width c  round caps */
    OP_TRIS = 10,     /* n (x y c)*3n  plain triangles */
    OP_GLYPHS = 11,   /* atlas c n (x y w h u0 v0 u1 v1)*n  uv in atlas pixels */
    OP_LAYER = 12,    /* id x y */
    OP_CLIP = 13,     /* x y w h */
    OP_NOCLIP = 14,
    OP_QUAD = 15,     /* x0 y0 x1 y1 x2 y2 x3 y3 c  convex quad, anti-aliased edges */
    OP_ALPHA = 16,    /* a  global opacity for what follows (0..1) */
    OP_XF = 17,       /* s ox oy  transform for what follows: device = v * s + (ox, oy); s <= 0: back to the placement's */
    OP_IMAGE = 18,    /* upstream: id ver x y w h  pixel image scaled into the rect, nearest pixel;
                         iterio, native: x y w h r id  picture (or pixmap) over the rect, corner radius r */
    OP_VIDEO = 19,    /* iterio, native: x y w h r id  video id's newest frame fitted into the rect (aspect kept, centred),
                         corner radius r; no frame yet: nothing drawn; not in layers (they are drawn once) */
};

#endif
