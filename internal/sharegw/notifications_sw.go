package sharegw

import (
	"bytes"
	"image"
	"image/color"
	"image/png"
	"math"
	"net/http"
	"sync"
)

const serverServiceWorkerJS = `'use strict';

self.addEventListener('install', function (event) {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', function (event) {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', function (event) {
  var data = { title: 'Antigravity', body: 'Agent needs attention or completed a task.', url: '/', tag: 'agy-server-update' };
  if (event.data) {
    try {
      var parsed = event.data.json();
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.title === 'string' && parsed.title) data.title = parsed.title;
        if (typeof parsed.body === 'string' && parsed.body) data.body = parsed.body;
        if (typeof parsed.url === 'string' && parsed.url) data.url = parsed.url;
        if (typeof parsed.tag === 'string' && parsed.tag) data.tag = parsed.tag;
      }
    } catch (_) {
      try {
        var txt = event.data.text();
        if (txt) data.body = txt;
      } catch (__) {}
    }
  }
  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      tag: data.tag,
      icon: '/_suite/icon-192.png',
      badge: '/_suite/icon-192.png',
      renotify: true,
      data: { url: data.url }
    })
  );
});

self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  var rawUrl = (event.notification && event.notification.data && event.notification.data.url) || '/';
  var targetHref = self.location.origin + '/';
  try {
    var u = new URL(rawUrl, self.location.origin);
    if (u.origin === self.location.origin) {
      targetHref = u.href;
    }
  } catch (_) {}

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
      for (var i = 0; i < list.length; i++) {
        var c = list[i];
        if (!c || typeof c.focus !== 'function') continue;
        if (c.url === targetHref) return c.focus();
      }
      for (var j = 0; j < list.length; j++) {
        var c2 = list[j];
        if (!c2 || typeof c2.focus !== 'function') continue;
        return c2.focus().then(function (focused) {
          if (focused && typeof focused.navigate === 'function' && targetHref !== self.location.origin + '/') {
            return focused.navigate(targetHref);
          }
          return focused;
        });
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetHref);
      }
      return undefined;
    })
  );
});
`

const serverManifestJSON = `{
  "id": "/",
  "name": "Antigravity Server",
  "short_name": "Antigravity",
  "description": "Remote Antigravity workspace",
  "start_url": "/",
  "scope": "/",
  "display": "standalone",
  "orientation": "any",
  "background_color": "#0f172a",
  "theme_color": "#0f172a",
  "prefer_related_applications": false,
  "icons": [
    {
      "src": "/_suite/icon-192.png",
      "sizes": "192x192",
      "type": "image/png",
      "purpose": "any"
    },
    {
      "src": "/_suite/icon-192.png",
      "sizes": "192x192",
      "type": "image/png",
      "purpose": "maskable"
    },
    {
      "src": "/_suite/icon-512.png",
      "sizes": "512x512",
      "type": "image/png",
      "purpose": "any"
    },
    {
      "src": "/_suite/icon-512.png",
      "sizes": "512x512",
      "type": "image/png",
      "purpose": "maskable"
    }
  ]
}
`

var (
	iconCacheMu sync.Mutex
	iconCache   = map[int][]byte{}
)

func renderPWAIconPNG(size int) []byte {
	iconCacheMu.Lock()
	defer iconCacheMu.Unlock()
	if cached, ok := iconCache[size]; ok {
		return cached
	}
	img := image.NewNRGBA(image.Rect(0, 0, size, size))
	fSize := float64(size)
	for y := 0; y < size; y++ {
		ny := float64(y)/fSize - 0.5
		for x := 0; x < size; x++ {
			nx := float64(x)/fSize - 0.5
			rBg := uint8(15)
			gBg := uint8(23)
			bBg := uint8(42)
			// Subtle radial halo + stylized delta chevron inside safe maskable area
			d := math.Hypot(nx, ny)
			if d < 0.34 && math.Abs(nx) < (ny+0.26)*0.72 && math.Abs(nx) > (ny-0.02)*0.45 && ny < 0.24 {
				t := (ny + 0.26) / 0.50
				if t < 0 {
					t = 0
				} else if t > 1 {
					t = 1
				}
				rBg = uint8(56*(1-t) + 37*t)
				gBg = uint8(189*(1-t) + 99*t)
				bBg = uint8(248*(1-t) + 235*t)
			} else if d < 0.42 {
				fade := (0.42 - d) / 0.42
				gBg = uint8(23 + fade*18)
				bBg = uint8(42 + fade*34)
			}
			img.SetNRGBA(x, y, color.NRGBA{R: rBg, G: gBg, B: bBg, A: 255})
		}
	}
	var buf bytes.Buffer
	_ = png.Encode(&buf, img)
	out := buf.Bytes()
	iconCache[size] = out
	return out
}

func (s *Server) serveServiceWorkerJS(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
	w.Header().Set("Service-Worker-Allowed", "/")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead {
		return
	}
	_, _ = w.Write([]byte(serverServiceWorkerJS))
}

func (s *Server) serveWebManifest(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/manifest+json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead {
		return
	}
	_, _ = w.Write([]byte(serverManifestJSON))
}

func (s *Server) servePWAIcon(w http.ResponseWriter, r *http.Request, size int) {
	data := renderPWAIconPNG(size)
	w.Header().Set("Content-Type", "image/png")
	w.Header().Set("Cache-Control", "public, max-age=86400")
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead {
		return
	}
	_, _ = w.Write(data)
}
