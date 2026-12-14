//go:build linux && cgo

package gui

/*
#cgo pkg-config: x11
#include <X11/Xlib.h>
#include <X11/Xatom.h>
#include <X11/Xutil.h>
#include <stdlib.h>
#include <string.h>

static unsigned long read_window_pid(Display *dpy, Window w, Atom net_wm_pid) {
    Atom actual_type;
    int actual_format;
    unsigned long nitems = 0, bytes_after = 0;
    unsigned char *prop = NULL;
    if (XGetWindowProperty(dpy, w, net_wm_pid, 0, 1, False, XA_CARDINAL,
                           &actual_type, &actual_format, &nitems, &bytes_after, &prop) == Success && prop) {
        unsigned long pid = 0;
        if (nitems >= 1 && actual_format == 32) {
            pid = *(unsigned long *)prop;
        }
        XFree(prop);
        return pid;
    }
    if (prop) XFree(prop);
    return 0;
}

static int window_matches(Display *dpy, Window w, unsigned long target_pid, Atom net_wm_pid) {
    unsigned long pid = read_window_pid(dpy, w, net_wm_pid);
    if (pid != 0 && pid == target_pid) {
        return 1;
    }
    XClassHint ch;
    if (XGetClassHint(dpy, w, &ch)) {
        int match = 0;
        if (ch.res_name && strstr(ch.res_name, "antigravity-turbo")) match = 1;
        if (ch.res_class && strstr(ch.res_class, "antigravity-turbo")) match = 1;
        if (ch.res_name) XFree(ch.res_name);
        if (ch.res_class) XFree(ch.res_class);
        if (match) return 1;
    }
    return 0;
}

static int apply_icon_recursive(Display *dpy, Window root, unsigned long target_pid,
                                Atom net_wm_pid, Atom net_wm_icon,
                                unsigned long *icon_data, int icon_len) {
    int applied = 0;
    if (window_matches(dpy, root, target_pid, net_wm_pid)) {
        XChangeProperty(dpy, root, net_wm_icon, XA_CARDINAL, 32, PropModeReplace,
                        (unsigned char *)icon_data, icon_len);
        XClassHint ch;
        ch.res_name = "antigravity-turbo";
        ch.res_class = "antigravity-turbo";
        XSetClassHint(dpy, root, &ch);
        applied++;
    }
    Window root_ret, parent_ret;
    Window *children = NULL;
    unsigned int nchildren = 0;
    if (XQueryTree(dpy, root, &root_ret, &parent_ret, &children, &nchildren)) {
        for (unsigned int i = 0; i < nchildren; i++) {
            applied += apply_icon_recursive(dpy, children[i], target_pid, net_wm_pid, net_wm_icon, icon_data, icon_len);
        }
        if (children) XFree(children);
    }
    return applied;
}

static int turbo_apply_x11_window_icon(unsigned long target_pid, unsigned long *icon_data, int icon_len) {
    Display *dpy = XOpenDisplay(NULL);
    if (!dpy) return 0;
    Atom net_wm_pid = XInternAtom(dpy, "_NET_WM_PID", False);
    Atom net_wm_icon = XInternAtom(dpy, "_NET_WM_ICON", False);
    Window root = DefaultRootWindow(dpy);
    int applied = apply_icon_recursive(dpy, root, target_pid, net_wm_pid, net_wm_icon, icon_data, icon_len);
    XFlush(dpy);
    XCloseDisplay(dpy);
    return applied;
}
*/
import "C"

import (
	"image"
	"image/draw"
	"os"
	"time"
	"unsafe"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/shortcut"
)

func buildX11CardinalIcon() []C.ulong {
	sizes := []int{48, 128}
	var data []C.ulong
	for _, sz := range sizes {
		rgba, err := shortcut.RenderTurboIconSized(sz)
		if err != nil || rgba == nil {
			continue
		}
		b := rgba.Bounds()
		nrgba := image.NewNRGBA(image.Rect(0, 0, sz, sz))
		draw.Draw(nrgba, nrgba.Bounds(), rgba, b.Min, draw.Src)
		data = append(data, C.ulong(sz), C.ulong(sz))
		for y := 0; y < sz; y++ {
			rowStart := y * nrgba.Stride
			for x := 0; x < sz; x++ {
				off := rowStart + x*4
				r := nrgba.Pix[off]
				g := nrgba.Pix[off+1]
				bl := nrgba.Pix[off+2]
				a := nrgba.Pix[off+3]
				// _NET_WM_ICON expects non-premultiplied ARGB packed into 32-bit pixels per C.ulong.
				argb := (uint32(a) << 24) | (uint32(r) << 16) | (uint32(g) << 8) | uint32(bl)
				data = append(data, C.ulong(argb))
			}
		}
	}
	return data
}

func startWindowIconEnforcer() {
	if os.Getenv("DISPLAY") == "" {
		return
	}
	pid := C.ulong(os.Getpid())
	go func() {
		cardinal := buildX11CardinalIcon()
		if len(cardinal) == 0 {
			return
		}
		delays := []time.Duration{
			120 * time.Millisecond,
			280 * time.Millisecond,
			600 * time.Millisecond,
			1200 * time.Millisecond,
		}
		for _, d := range delays {
			time.Sleep(d)
			applied := C.turbo_apply_x11_window_icon(pid, (*C.ulong)(unsafe.Pointer(&cardinal[0])), C.int(len(cardinal)))
			if applied > 0 && d >= 280*time.Millisecond {
				return
			}
		}
	}()
}
