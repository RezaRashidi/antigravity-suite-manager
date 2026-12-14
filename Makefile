PREFIX ?= $(HOME)/.local
BINDIR ?= $(PREFIX)/bin
ICONDIR ?= $(PREFIX)/share/icons

.PHONY: all build install clean

all: build

build:
	npm --prefix runtime-ts run build
	go build -ldflags="-s -w -X 'gioui.org/app.ID=antigravity-turbo'" -o bin/antigravity-turbo ./cmd/antigravity-turbo

install: build
	@mkdir -p $(BINDIR) $(ICONDIR)
	install -m 755 bin/antigravity-turbo $(BINDIR)/antigravity-turbo
	install -m 755 install.sh $(BINDIR)/install.sh
	install -m 755 bin/manage-antigravity.sh $(BINDIR)/manage-antigravity.sh
	cp -f assets/antigravity-master-*.png $(ICONDIR)/ 2>/dev/null || true
	ln -sfn $(BINDIR)/manage-antigravity.sh $(HOME)/manage-antigravity.sh
	ln -sfn $(BINDIR)/install.sh $(HOME)/install.sh
	@echo "Installed antigravity-turbo and thin manage-antigravity.sh shim to $(BINDIR)."

clean:
	rm -f bin/antigravity-turbo /tmp/scaled_*.raw /tmp/raw_*_1024.raw
