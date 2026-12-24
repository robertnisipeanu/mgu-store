# mgu-updater's native part. See README.md.
#
#   make target       build/target/mgu-updaterd (static linux/amd64)
#   make test-target  build/test/mgu-updaterd: the same with the test suite's hooks (go/testhooks.go)
#   make test         go/ checked: go vet, staticcheck (staticcheck.conf), errcheck
#                     (errcheck.txt: the errors left unchecked on purpose), its unit
#                     tests under the race detector, and 20 s of fuzzing the tar reader

GO      ?= go
BUILD   ?= build
VERSION ?= $(shell sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' component.json)
LDFLAGS   = -s -w -X main.version=$(VERSION)
TOOLS     = $(abspath $(BUILD))/tools
STATICCHECK = honnef.co/go/tools/cmd/staticcheck@v0.8.2
ERRCHECK    = github.com/kisielk/errcheck@v1.30.0

.PHONY: target test-target test clean

target:
	cd go && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 $(GO) build -trimpath -buildvcs=false \
		-ldflags='$(LDFLAGS)' -o ../$(BUILD)/target/mgu-updaterd .

test-target:
	cd go && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 $(GO) build -trimpath -buildvcs=false -tags testhooks \
		-ldflags='$(LDFLAGS)' -o ../$(BUILD)/test/mgu-updaterd .

test:
	GOBIN=$(TOOLS) $(GO) install $(STATICCHECK) && GOBIN=$(TOOLS) $(GO) install $(ERRCHECK)
	cd go && GOOS=linux $(GO) vet ./... && GOOS=linux $(GO) vet -tags testhooks ./...
	cd go && GOOS=linux $(TOOLS)/staticcheck ./... && GOOS=linux $(TOOLS)/staticcheck -tags testhooks ./...
	cd go && GOOS=linux $(TOOLS)/errcheck -ignoretests -exclude errcheck.txt ./...
	cd go && $(GO) test -race ./...
	cd go && $(GO) test -run '^$$' -fuzz FuzzUntgz -fuzztime 20s .

clean:
	rm -rf $(BUILD)
