# mgu-updater's native part. See README.md.
#
#   make target       build/target/mgu-updaterd (static linux/amd64)
#   make test-target  build/test/mgu-updaterd: the same with the test suite's hooks (go/testhooks.go)
#   make test         vet and unit tests of go/

GO      ?= go
BUILD   ?= build
VERSION ?= $(shell sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' component.json)
LDFLAGS   = -s -w -X main.version=$(VERSION)

.PHONY: target test-target test clean

target:
	cd go && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 $(GO) build -trimpath -buildvcs=false \
		-ldflags='$(LDFLAGS)' -o ../$(BUILD)/target/mgu-updaterd .

test-target:
	cd go && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 $(GO) build -trimpath -buildvcs=false -tags testhooks \
		-ldflags='$(LDFLAGS)' -o ../$(BUILD)/test/mgu-updaterd .

test:
	cd go && GOOS=linux $(GO) vet ./... && GOOS=linux $(GO) vet -tags testhooks ./... && $(GO) test ./...

clean:
	rm -rf $(BUILD)
