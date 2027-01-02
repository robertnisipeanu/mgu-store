# The deploy tool's crash wipe guard library (deploy/README.md, "Crash wipe guard").
#
#   make target         build/target/libmgu-wipe-guard.so: x86-64, glibc 2.22 or newer, built in Ubuntu 18.04 (Docker)
#   make check-target   that build and its checks (libraries, glibc version, exports); without Docker, the checks
#                       of the library built before (the deploy tests' container)
#   make test           the library's boot check and helper (test/run.sh: Node 8.16.2 and gcc, Docker)

DOCKER ?= docker
CFLAGS ?= -O2 -g0 -Wall -Wextra -Werror
CFLAGS += -std=gnu11 -fPIC -fvisibility=hidden
LIB = build/target/libmgu-wipe-guard.so
SHA256 := $(shell command -v sha256sum >/dev/null 2>&1 && echo sha256sum || echo 'shasum -a 256')
TARGET_HASH := $(shell cd docker/target && find . -type f | LC_ALL=C sort | while read -r f; do echo "$$f"; cat "$$f"; done | $(SHA256) | cut -c1-16)
TARGET_IMAGE = mgu-wipe-guard-target:$(TARGET_HASH)
TEST_IMAGE ?= node:8.16.2
# Without --init, make is the container's first process, ignores the signal it ends itself with, and a stopped build
# runs on forever.
RUN = $(DOCKER) run --rm --init -v "$(CURDIR):/w" -w /w -u $$(id -u):$$(id -g)

.PHONY: target check-target test in-build

target:
	@test -n "$(TARGET_HASH)" || { echo "could not hash docker/target"; exit 2; }
	$(DOCKER) build -q --platform linux/amd64 -t $(TARGET_IMAGE) docker/target >/dev/null
	$(RUN) --platform linux/amd64 $(TARGET_IMAGE) make -s in-build

check-target:
	@if command -v $(DOCKER) >/dev/null 2>&1; then \
		$(MAKE) -s target && $(RUN) --platform linux/amd64 $(TARGET_IMAGE) sh tools/check_target.sh $(LIB); \
	else \
		test -f $(LIB) || { echo "$(LIB): not built, and no Docker to build it"; exit 2; }; \
		sh tools/check_target.sh $(LIB); \
	fi

# as root: the boot check gives its state folder to oapcontroller's user; the tests write only in /tmp
test:
	$(DOCKER) run --rm --init -v "$(CURDIR)/..:/w:ro" -w /w/wipe-guard --platform linux/amd64 $(TEST_IMAGE) sh test/run.sh

in-build: $(LIB)

$(LIB): src/wipe_guard.c
	@mkdir -p $(@D)
	$(CC) $(CFLAGS) -shared -Wl,-z,now -Wl,-z,relro -o $@ $< -ldl
	strip --strip-unneeded $@
