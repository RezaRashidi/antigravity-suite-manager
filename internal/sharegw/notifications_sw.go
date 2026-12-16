package sharegw

import (
	"bytes"
	"image"
	"image/color"
	"image/png"
	"math"
	"net/http"
	"sync"

	suiteassets "github.com/RezaRashidi/antigravity-suite-manager"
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

func compositeBoxDownsampledMaster(dst *image.NRGBA, src image.Image, padPx int) {
	sb := src.Bounds()
	sw, sh := sb.Dx(), sb.Dy()
	db := dst.Bounds()
	dw := db.Dx() - 2*padPx
	dh := db.Dy() - 2*padPx
	if sw <= 0 || sh <= 0 || dw <= 0 || dh <= 0 {
		return
	}
	for dy := 0; dy < dh; dy++ {
		sy0 := sb.Min.Y + (dy*sh)/dh
		sy1 := sb.Min.Y + ((dy+1)*sh+dh-1)/dh
		if sy1 <= sy0 {
			sy1 = sy0 + 1
		}
		if sy1 > sb.Max.Y {
			sy1 = sb.Max.Y
		}
		for dx := 0; dx < dw; dx++ {
			sx0 := sb.Min.X + (dx*sw)/dw
			sx1 := sb.Min.X + ((dx+1)*sw+dw-1)/dw
			if sx1 <= sx0 {
				sx1 = sx0 + 1
			}
			if sx1 > sb.Max.X {
				sx1 = sb.Max.X
			}
			var rSum, gSum, bSum, aSum, cnt uint64
			for sy := sy0; sy < sy1; sy++ {
				for sx := sx0; sx < sx1; sx++ {
					r, g, b, a := src.At(sx, sy).RGBA()
					rSum += uint64(r >> 8)
					gSum += uint64(g >> 8)
					bSum += uint64(b >> 8)
					aSum += uint64(a >> 8)
					cnt++
				}
			}
			if cnt == 0 || aSum == 0 {
				continue
			}
			alpha := float64(aSum) / float64(cnt*255)
			// RGBA() returns alpha-premultiplied values; recover non-premultiplied src RGB safely.
			sr := math.Min(255, float64(rSum)/float64(cnt)/alpha)
			sg := math.Min(255, float64(gSum)/float64(cnt)/alpha)
			sbCol := math.Min(255, float64(bSum)/float64(cnt)/alpha)
			cur := dst.NRGBAAt(padPx+dx, padPx+dy)
			inv := 1.0 - alpha
			dst.SetNRGBA(padPx+dx, padPx+dy, color.NRGBA{
				R: uint8(math.Round(sr*alpha + float64(cur.R)*inv)),
				G: uint8(math.Round(sg*alpha + float64(cur.G)*inv)),
				B: uint8(math.Round(sbCol*alpha + float64(cur.B)*inv)),
				A: 255,
			})
		}
	}
}

func renderPWAIconPNG(size int) []byte {
	iconCacheMu.Lock()
	defer iconCacheMu.Unlock()
	if cached, ok := iconCache[size]; ok {
		return cached
	}
	img := image.NewNRGBA(image.Rect(0, 0, size, size))
	bg := color.NRGBA{R: 15, G: 23, B: 42, A: 255}
	for y := 0; y < size; y++ {
		for x := 0; x < size; x++ {
			img.SetNRGBA(x, y, bg)
		}
	}
	if len(suiteassets.MasterIconPNG) > 0 {
		if src, err := png.Decode(bytes.NewReader(suiteassets.MasterIconPNG)); err == nil {
			// Render centered at ~72% size to respect Android maskable icon safe zone.
			pad := int(math.Round(float64(size) * 0.14))
			compositeBoxDownsampledMaster(img, src, pad)
			var buf bytes.Buffer
			if png.Encode(&buf, img) == nil {
				out := buf.Bytes()
				iconCache[size] = out
				return out
			}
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
