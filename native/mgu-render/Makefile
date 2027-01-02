# mgu-render. See README.md.
#
#   make target         head-unit binaries build/target/mgu-render and build/target/foreground_gate:
#                       x86-64, glibc 2.22 or newer, built in Ubuntu 18.04 (Docker)
#   make check-target   their loader, libraries and glibc and libstdc++ versions
#   make check-vsomeip  build/target/foreground_gate against COVESA vsomeip 2.10, 2.14 and 3.1 built from source, each
#                       with a stand-in for the HMI's service on the same vsomeip (Docker; the first run builds them)
#   make check-protocol IVI_LIB_DIR=<dir>   protocol/*.xml against the unit's libivi-*.so
#   make test           protocol (all four dialects), foreground gate, compressed pictures and atlases, touch-routing, controller-gate-file, community-socket, kit-return, video-file, page-template-script, page-template generator, marker and embed layouts, boot-count,
#                       embed-buffer (a mock HMI compositor) and layer-list (a mock Winston) unit tests, and recorded sessions of both legacy kits replayed
#                       through the original daemons and this one, frames compared (Docker, Mesa)
#
# The in-* targets run inside those containers.

DOCKER  ?= docker
CFLAGS  ?= -O2 -g0 -Wall -Wextra -Wno-unused-parameter -Wno-misleading-indentation -Werror
CFLAGS  += -std=gnu11 -Isrc -Ibuild/$(OUT)/protocol
CXXFLAGS ?= -O2 -g0 -Wall -Wextra -Wno-unused-parameter -Werror
CXXFLAGS += -std=c++14 -Igate
GATE_SRC = gate/foreground_gate.cpp gate/gate_core.cpp
GATE_HDR = gate/gate_core.hpp gate/someip_client.hpp
LIBS     = -lwayland-client -lwayland-egl -lEGL -lGLESv2 -lm -ldl -Wl,-Bstatic -lz -Wl,-Bdynamic
SRC      = $(wildcard src/*.c)
HDR      = $(wildcard src/*.h)
XML      = protocol/ivi-application.xml protocol/ivi-controller.xml protocol/wayland-drm.xml
GEN_DIR  = build/$(OUT)/protocol
GEN_H    = $(XML:protocol/%.xml=$(GEN_DIR)/%-client-protocol.h)
GEN_C    = $(XML:protocol/%.xml=$(GEN_DIR)/%-protocol.c)
# The build image's tag is a hash of its build context (file names and contents):
# different definitions never share a tag, identical ones reuse the image.
SHA256  := $(shell command -v sha256sum >/dev/null 2>&1 && echo sha256sum || echo 'shasum -a 256')
TARGET_HASH := $(shell cd docker/target && find . -type f | LC_ALL=C sort | while read -r f; do echo "$$f"; cat "$$f"; done | $(SHA256) | cut -c1-16)
TARGET_IMAGE = mgu-render-target:$(TARGET_HASH)
VSOMEIP_HASH := $(shell cd docker/vsomeip && find . -type f | LC_ALL=C sort | while read -r f; do echo "$$f"; cat "$$f"; done | $(SHA256) | cut -c1-16)
VSOMEIP_IMAGE = mgu-render-vsomeip:$(VSOMEIP_HASH)
TEST_IMAGE   = mgu-render-test
# Without --init, make is the container's first process, ignores the signal it ends itself with, and a stopped build
# runs on forever.
RUN = $(DOCKER) run --rm --init -v "$(CURDIR):/w" -w /w -u $$(id -u):$$(id -g)

.PHONY: target check-target check-vsomeip check-protocol test in-build in-check in-test clean

check-protocol:
	@test -n "$(IVI_LIB_DIR)" || { echo "set IVI_LIB_DIR to a directory with libivi-application.so.1.11.0 and libivi-controller.so.1.11.0"; exit 2; }
	python3 tools/check_protocol_abi.py --lib $(IVI_LIB_DIR)/libivi-application.so.1.11.0 --xml protocol/ivi-application.xml
	python3 tools/check_protocol_abi.py --lib $(IVI_LIB_DIR)/libivi-controller.so.1.11.0 --xml protocol/ivi-controller.xml

target:
	@test -n "$(TARGET_HASH)" || { echo "could not hash docker/target"; exit 2; }
	$(DOCKER) build -q --platform linux/amd64 -t $(TARGET_IMAGE) docker/target >/dev/null
	$(RUN) --platform linux/amd64 $(TARGET_IMAGE) make -s in-build OUT=target LDFLAGS=-Wl,--dynamic-linker=/lib/ld-linux-x86-64.so.2

check-target: target
	$(RUN) --platform linux/amd64 $(TARGET_IMAGE) sh tools/check_target.sh build/target/mgu-render build/target/foreground_gate

check-vsomeip: target
	$(DOCKER) build -q --platform linux/amd64 -t $(VSOMEIP_IMAGE) docker/vsomeip >/dev/null
	@set -e; for variant in 2.10.17 2.14.16 3.1.37.1 compat none; do \
		$(RUN) --platform linux/amd64 --tmpfs /tmp:exec -e VSOMEIP_TEST_CONTAINER=1 $(VSOMEIP_IMAGE) \
			sh test/test_vsomeip.sh build/target/foreground_gate "$$variant"; \
	done

# The client the Store ships, for test/test_client.js: an older client against this renderer
STORE_CLIENT = ../../apps/robertn_store/lib/mgu_render_client.js

test:
	$(DOCKER) build -q -t $(TEST_IMAGE) docker/test >/dev/null
	@mkdir -p build/host
	if [ -f "$(STORE_CLIENT)" ]; then cp "$(STORE_CLIENT)" build/host/store_client.js; \
	else rm -f build/host/store_client.js; fi
	$(RUN) $(TEST_IMAGE) make -s in-test OUT=host

$(GEN_DIR)/%-client-protocol.h: protocol/%.xml
	@mkdir -p $(GEN_DIR)
	wayland-scanner client-header $< $@
$(GEN_DIR)/%-protocol.c: protocol/%.xml
	@mkdir -p $(GEN_DIR)
	wayland-scanner private-code $< $@ 2>/dev/null || wayland-scanner code $< $@

build/$(OUT)/mgu-render: $(SRC) $(HDR) $(GEN_H) $(GEN_C)
	$(CC) $(CFLAGS) $(LDFLAGS) -o $@ $(SRC) $(GEN_C) $(LIBS)
	strip $@

# The unit's vsomeip is loaded at run time, through vsomeip 3.1's classes or vsomeip 2's (third_party/vsomeip,
# third_party/vsomeip2): one object for each.
build/$(OUT)/vsomeip3.o: gate/vsomeip3.cpp $(GATE_HDR)
	@mkdir -p $(@D)
	$(CXX) $(CXXFLAGS) -isystem third_party/vsomeip/interface -c -o $@ $<
build/$(OUT)/vsomeip2.o: gate/vsomeip2.cpp $(GATE_HDR)
	@mkdir -p $(@D)
	$(CXX) $(CXXFLAGS) -isystem third_party/vsomeip2/interface -c -o $@ $<
build/$(OUT)/foreground_gate: $(GATE_SRC) $(GATE_HDR) build/$(OUT)/vsomeip3.o build/$(OUT)/vsomeip2.o
	$(CXX) $(CXXFLAGS) $(LDFLAGS) -o $@ $(GATE_SRC) build/$(OUT)/vsomeip3.o build/$(OUT)/vsomeip2.o -ldl -pthread
	strip $@

in-build: build/$(OUT)/mgu-render build/$(OUT)/foreground_gate

in-test: build/$(OUT)/mgu-render build/$(OUT)/foreground_gate
	$(CC) $(CFLAGS) -o build/$(OUT)/test_dialect test/test_dialect.c src/dialect.c
	build/$(OUT)/test_dialect
	$(CC) $(CFLAGS) -o build/$(OUT)/test_config test/test_config.c src/config.c src/log.c
	build/$(OUT)/test_config
	$(CC) $(CFLAGS) -o build/$(OUT)/test_pages test/test_pages.c src/pages.c
	build/$(OUT)/test_pages
	$(CC) $(CFLAGS) -o build/$(OUT)/test_gate test/test_gate.c src/gate.c src/log.c
	build/$(OUT)/test_gate
	$(CXX) $(CXXFLAGS) -o build/$(OUT)/test_foreground_gate test/test_foreground_gate.cpp gate/gate_core.cpp
	build/$(OUT)/test_foreground_gate
	bash test/test_restore.sh build/$(OUT)
	node test/test_template.js
	node test/test_tools.js
	if [ -f build/$(OUT)/store_client.js ]; then MGU_PUBLISHED_CLIENT=$(CURDIR)/build/$(OUT)/store_client.js node test/test_client.js; \
	else node test/test_client.js; fi
	$(CC) $(CFLAGS) -o build/$(OUT)/test_ctlgate test/test_ctlgate.c src/ctlgate.c
	build/$(OUT)/test_ctlgate
	$(CC) $(CFLAGS) -ffunction-sections -fdata-sections -Wl,--gc-sections -o build/$(OUT)/test_hmi_gate test/test_hmi_gate.c src/pages.c src/log.c
	build/$(OUT)/test_hmi_gate
	$(CC) $(CFLAGS) -ffunction-sections -fdata-sections -Wl,--gc-sections -Wno-string-compare -o build/$(OUT)/test_layouts test/test_layouts.c \
		$(filter-out src/main.c src/embed.c,$(SRC)) $(GEN_C) $(LIBS)
	build/$(OUT)/test_layouts
	$(CC) $(CFLAGS) -o build/$(OUT)/test_dbr test/test_dbr.c src/dbr.c
	build/$(OUT)/test_dbr
	$(CC) $(CFLAGS) -o build/$(OUT)/test_touch test/test_touch.c
	build/$(OUT)/test_touch
	$(CC) $(CFLAGS) -o build/$(OUT)/test_share test/test_share.c src/log.c
	build/$(OUT)/test_share
	$(CC) $(CFLAGS) -o build/$(OUT)/test_kit test/test_kit.c src/kit.c src/share.c src/log.c
	build/$(OUT)/test_kit
	$(CC) $(CFLAGS) -o build/$(OUT)/test_unpack test/test_unpack.c src/unpack.c -lz -lm
	build/$(OUT)/test_unpack
	$(CC) $(CFLAGS) -o build/$(OUT)/test_video test/test_video.c src/gfx.c src/log.c -lEGL -lGLESv2 -lm -lz
	LIBGL_ALWAYS_SOFTWARE=1 EGL_PLATFORM=surfaceless build/$(OUT)/test_video
	$(CC) $(CFLAGS) -o build/$(OUT)/test_readback test/test_readback.c src/gfx.c src/log.c -lEGL -lGLESv2 -lm -ldl -lz
	LIBGL_ALWAYS_SOFTWARE=1 EGL_PLATFORM=surfaceless build/$(OUT)/test_readback
	$(CC) $(CFLAGS) -o build/$(OUT)/test_glyphs test/test_glyphs.c src/gfx.c src/log.c -lEGL -lGLESv2 -lm -lz
	LIBGL_ALWAYS_SOFTWARE=1 EGL_PLATFORM=surfaceless build/$(OUT)/test_glyphs
	$(CC) $(CFLAGS) -o build/$(OUT)/test_pools test/test_pools.c src/gfx.c src/pools.c src/log.c -lEGL -lGLESv2 -lm -lz
	LIBGL_ALWAYS_SOFTWARE=1 EGL_PLATFORM=surfaceless build/$(OUT)/test_pools
	$(CC) $(CFLAGS) -o build/$(OUT)/test_reconnect test/test_reconnect.c src/pools.c
	build/$(OUT)/test_reconnect
	sh test/test_hmi.sh
	sh test/test_hmi_count.sh
	wayland-scanner server-header protocol/ivi-controller.xml $(GEN_DIR)/ivi-controller-server-protocol.h
	$(CC) $(CFLAGS) -o build/$(OUT)/mock_winston test/mock_winston.c $(GEN_DIR)/ivi-controller-protocol.c -lwayland-server
	$(CC) $(CFLAGS) -o build/$(OUT)/ivi_client test/ivi_client.c src/relist.c src/log.c $(GEN_DIR)/ivi-controller-protocol.c -lwayland-client
	sh test/test_relist.sh build/$(OUT)
	for x in ivi-application wayland-drm; do wayland-scanner server-header protocol/$$x.xml $(GEN_DIR)/$$x-server-protocol.h; done
	$(CC) $(CFLAGS) -o build/$(OUT)/mock_hmi test/mock_hmi.c $(GEN_DIR)/ivi-application-protocol.c $(GEN_DIR)/wayland-drm-protocol.c -lwayland-server
	$(CC) $(CFLAGS) -DMGU_FAKE_DMABUF -o build/$(OUT)/test_embed test/test_embed.c src/embed.c src/embed_gl.c src/gfx.c src/log.c \
		$(GEN_DIR)/ivi-application-protocol.c $(GEN_DIR)/wayland-drm-protocol.c -lwayland-client -lEGL -lGLESv2 -lm -ldl -lz
	LIBGL_ALWAYS_SOFTWARE=1 EGL_PLATFORM=surfaceless build/$(OUT)/test_embed build/$(OUT)/mock_hmi
	sh test/replay.sh build/$(OUT)

clean:
	rm -rf build
