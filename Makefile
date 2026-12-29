BLOOD ?= $(if $(wildcard ../node_modules/.blood-toolchain/blood),$(abspath ../node_modules/.blood-toolchain/blood),blood)
NODE ?= node

.PHONY: build check test demo cloud-demo bench compare

build:
	@$(BLOOD) --version | grep -F 'blood 0.0.25 ' || { echo 'Expected Blood 0.0.25'; exit 1; }
	mkdir -p bin
	cd core && $(BLOOD) build --release -o ../bin/resolve
	cd harness && $(BLOOD) build --release -o ../bin/next-step
	cd broker && $(BLOOD) build --release -o ../bin/broker

check:
	cd core && $(BLOOD) check && $(BLOOD) lint && $(BLOOD) test
	cd harness && $(BLOOD) check && $(BLOOD) lint && $(BLOOD) test
	cd broker && $(BLOOD) check && $(BLOOD) lint && $(BLOOD) test

test: check build
	$(NODE) --test *.test.mjs client/*.test.mjs providers/*.test.mjs sandboxes/*.test.mjs external/*.test.mjs tools/*.test.mjs agent/*.test.mjs tests/*.test.mjs

demo: build
	$(NODE) examples/recover.mjs

cloud-demo: build
	$(NODE) examples/cloud-demo.mjs

bench: build
	$(NODE) examples/bench.mjs
	$(NODE) --no-warnings examples/bench-workspace.mjs

# Local engine overhead against libfx. Needs npm ci in benchmarks/ first.
compare: build
	$(NODE) --no-warnings benchmarks/libfx.mjs
