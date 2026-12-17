/*
 * The page templates the running HMI loaded, from the marker mgu-render-hmi.sh writes when it mounts them: a line
 * each, "<layout> <surface id> <x> <y> <w> <h> [<file>]" (js/hmi_template.js's layouts file). Each layout's box and
 * surface are the ones of the template the HMI loaded, never a setting that could differ from it.
 */
#ifndef MGU_PAGES_H
#define MGU_PAGES_H
#include <stdint.h>

#include "proto.h"

struct page { int on; uint32_t id; int box[4]; };

/* The layout's name in the marker (LAYOUT_*), "" for none. */
const char *pages_name(int layout);
/* pages[LAYOUT_*] from the marker's text. The page layout's is id and box when the text names none (a marker of an
   older mgu-render-hmi.sh: the page template alone, made for the conf's id); a wide one whose surface is the page
   layout's is left out. Lines that are not one layout's are skipped. */
void pages_parse(const char *text, uint32_t id, const int box[4], struct page pages[LAYOUTS]);

#endif
