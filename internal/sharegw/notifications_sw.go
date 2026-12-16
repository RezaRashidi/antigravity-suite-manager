package sharegw

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"math"
	"net/http"
	"strings"
	"sync"

	suiteassets "github.com/RezaRashidi/antigravity-suite-manager"
)

const serverServiceWorkerJS = `'use strict';

var unreadCount = 0;

function updateAppBadge(nextCount) {
  unreadCount = Math.max(0, Number(nextCount) || 0);
  try {
    if (self.navigator && typeof self.navigator.setAppBadge === 'function') {
      return unreadCount > 0
        ? self.navigator.setAppBadge(unreadCount).catch(function () {})
        : self.navigator.clearAppBadge().catch(function () {});
    }
  } catch (_) {}
  return Promise.resolve();
}

self.addEventListener('install', function (event) {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', function (event) {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('message', function (event) {
  if (event && event.data && event.data.type === 'agy-clear-badge') {
    event.waitUntil(updateAppBadge(0));
  }
});

self.addEventListener('push', function (event) {
  var data = { title: 'Antigravity', body: 'Agent needs attention or completed a task.', url: '/', tag: 'agy-server-update', silent: true, forceShow: false };
  if (event.data) {
    try {
      var parsed = event.data.json();
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.title === 'string' && parsed.title) data.title = parsed.title;
        if (typeof parsed.body === 'string' && parsed.body) data.body = parsed.body;
        if (typeof parsed.url === 'string' && parsed.url) data.url = parsed.url;
        if (typeof parsed.tag === 'string' && parsed.tag) data.tag = parsed.tag;
        if (typeof parsed.silent === 'boolean') data.silent = parsed.silent;
        if (typeof parsed.forceShow === 'boolean') data.forceShow = parsed.forceShow;
      }
    } catch (_) {
      try {
        var txt = event.data.text();
        if (txt) data.body = txt;
      } catch (__) {}
    }
  }
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
      var targetHref = self.location.origin + '/';
      try { targetHref = new URL(data.url, self.location.origin).href; } catch (_) {}
      var focusedHere = false;
      for (var i = 0; i < list.length; i++) {
        var cl = list[i];
        if (cl && cl.focused && cl.visibilityState === 'visible' && (cl.url === targetHref || data.url === '/')) {
          focusedHere = true;
          break;
        }
      }
      if (focusedHere && !data.forceShow) {
        return updateAppBadge(0);
      }
      return Promise.all([
        self.registration.showNotification(data.title, {
          body: data.body,
          tag: data.tag,
          icon: '/_suite/icon-192.png?v=' + __ICON_VER__,
          badge: '/_suite/badge-96.png',
          silent: Boolean(data.silent),
          renotify: !data.silent,
          data: { url: data.url }
        }),
        updateAppBadge(unreadCount + 1)
      ]);
    })
  );
});

self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  var rawUrl = (event.notification && event.notification.data && event.notification.data.url) || '/';
  var targetPath = '/';
  var targetHref = self.location.origin + '/';
  var cascadeId = '';
  try {
    var u = new URL(rawUrl, self.location.origin);
    if (u.origin === self.location.origin) {
      targetPath = u.pathname + u.search + u.hash;
      targetHref = u.href;
      var m = /^\/c\/([^/?#]+)/.exec(u.pathname);
      if (m && m[1]) cascadeId = decodeURIComponent(m[1]);
    }
  } catch (_) {}

  event.waitUntil(
    updateAppBadge(0).then(function () {
      return self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    }).then(function (list) {
      var sameWin = null;
      var anyWin = null;
      for (var i = 0; i < list.length; i++) {
        var c = list[i];
        if (!c || typeof c.focus !== 'function') continue;
        if (!anyWin && c.url.indexOf(self.location.origin) === 0) anyWin = c;
        try {
          var cu = new URL(c.url);
          if (cu.origin === self.location.origin && cu.pathname === new URL(targetHref).pathname) {
            sameWin = c;
            break;
          }
        } catch (_) {}
      }
      var picked = sameWin || anyWin;
      if (picked) {
        return picked.focus().then(function (focused) {
          var client = focused || picked;
          try {
            client.postMessage({ type: 'agy-open-conversation', cascadeId: cascadeId, url: targetPath });
          } catch (_) {}
          return client;
        }).catch(function () {
          try { picked.postMessage({ type: 'agy-open-conversation', cascadeId: cascadeId, url: targetPath }); } catch (_) {}
          return picked;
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

func buildManifestJSON() string {
	v := pwaIconVersion()
	return fmt.Sprintf(`{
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
      "src": "/_suite/favicon.png?v=%s",
      "sizes": "192x192",
      "type": "image/png",
      "purpose": "any"
    },
    {
      "src": "/_suite/icon-192.png?v=%s",
      "sizes": "192x192",
      "type": "image/png",
      "purpose": "maskable"
    },
    {
      "src": "/_suite/icon-512.png?v=%s",
      "sizes": "512x512",
      "type": "image/png",
      "purpose": "any"
    },
    {
      "src": "/_suite/icon-512.png?v=%s",
      "sizes": "512x512",
      "type": "image/png",
      "purpose": "maskable"
    }
  ]
}
`, v, v, v, v)
}

var (
	iconCacheMu    sync.Mutex
	iconCache      = map[int][]byte{}
	badgeCacheMu   sync.Mutex
	badgeCache     = map[int][]byte{}
	faviconCacheMu sync.Mutex
	faviconCache   = map[int][]byte{}
	faviconURIMu   sync.Mutex
	faviconURIStr  string
	iconVerOnce    sync.Once
	iconVerStr     string
)

func pwaIconVersion() string {
	iconVerOnce.Do(func() {
		sum := sha256.Sum256(suiteassets.MasterIconPNG)
		iconVerStr = hex.EncodeToString(sum[:6])
	})
	return iconVerStr
}

// renderPWABadgePNG produces a transparent-background white silhouette icon for Android status-bar notification badges.
func renderPWABadgePNG(size int) []byte {
	badgeCacheMu.Lock()
	defer badgeCacheMu.Unlock()
	if cached, ok := badgeCache[size]; ok {
		return cached
	}
	img := image.NewNRGBA(image.Rect(0, 0, size, size))
	if len(suiteassets.MasterIconPNG) > 0 {
		if src, err := png.Decode(bytes.NewReader(suiteassets.MasterIconPNG)); err == nil {
			pad := int(math.Round(float64(size) * 0.10))
			sb := src.Bounds()
			sw, sh := sb.Dx(), sb.Dy()
			dw, dh := size-2*pad, size-2*pad
			if sw > 0 && sh > 0 && dw > 0 && dh > 0 {
				for dy := 0; dy < dh; dy++ {
					sy0 := sb.Min.Y + (dy*sh)/dh
					sy1 := min(sb.Max.Y, max(sy0+1, sb.Min.Y+((dy+1)*sh+dh-1)/dh))
					for dx := 0; dx < dw; dx++ {
						sx0 := sb.Min.X + (dx*sw)/dw
						sx1 := min(sb.Max.X, max(sx0+1, sb.Min.X+((dx+1)*sw+dw-1)/dw))
						var aSum, lumSum, cnt uint64
						for sy := sy0; sy < sy1; sy++ {
							for sx := sx0; sx < sx1; sx++ {
								r, g, b, a := src.At(sx, sy).RGBA()
								a8 := uint64(a >> 8)
								lum := uint64((r>>8)*30+(g>>8)*59+(b>>8)*11) / 100
								aSum += a8
								lumSum += lum
								cnt++
							}
						}
						if cnt == 0 || aSum == 0 {
							continue
						}
						avgA := float64(aSum) / float64(cnt)
						avgLum := float64(lumSum) / float64(cnt)
						alpha := uint8(math.Min(255, math.Round(math.Min(avgA, avgLum))))
						if alpha > 24 {
							img.SetNRGBA(pad+dx, pad+dy, color.NRGBA{R: 255, G: 255, B: 255, A: alpha})
						}
					}
				}
			}
		}
	}
	var buf bytes.Buffer
	_ = png.Encode(&buf, img)
	out := buf.Bytes()
	badgeCache[size] = out
	return out
}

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

// renderPWAFaviconPNG produces a transparent-background downsampled official Antigravity icon for favicons & splash.
func renderPWAFaviconPNG(size int) []byte {
	faviconCacheMu.Lock()
	defer faviconCacheMu.Unlock()
	if cached, ok := faviconCache[size]; ok {
		return cached
	}
	img := image.NewNRGBA(image.Rect(0, 0, size, size))
	if len(suiteassets.MasterIconPNG) > 0 {
		if src, err := png.Decode(bytes.NewReader(suiteassets.MasterIconPNG)); err == nil {
			sb := src.Bounds()
			sw, sh := sb.Dx(), sb.Dy()
			pad := int(math.Round(float64(size) * 0.06))
			dw, dh := size-2*pad, size-2*pad
			if sw > 0 && sh > 0 && dw > 0 && dh > 0 {
				for dy := 0; dy < dh; dy++ {
					sy0 := sb.Min.Y + (dy*sh)/dh
					sy1 := min(sb.Max.Y, max(sy0+1, sb.Min.Y+((dy+1)*sh+dh-1)/dh))
					for dx := 0; dx < dw; dx++ {
						sx0 := sb.Min.X + (dx*sw)/dw
						sx1 := min(sb.Max.X, max(sx0+1, sb.Min.X+((dx+1)*sw+dw-1)/dw))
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
						a8 := uint8(math.Min(255, math.Round(float64(aSum)/float64(cnt))))
						alpha := float64(aSum) / float64(cnt*255)
						if alpha <= 0 {
							continue
						}
						sr := uint8(math.Min(255, math.Round(float64(rSum)/float64(cnt)/alpha)))
						sg := uint8(math.Min(255, math.Round(float64(gSum)/float64(cnt)/alpha)))
						sbCol := uint8(math.Min(255, math.Round(float64(bSum)/float64(cnt)/alpha)))
						img.SetNRGBA(pad+dx, pad+dy, color.NRGBA{R: sr, G: sg, B: sbCol, A: a8})
					}
				}
			}
		}
	}
	var buf bytes.Buffer
	_ = png.Encode(&buf, img)
	out := buf.Bytes()
	faviconCache[size] = out
	return out
}

func officialFaviconDataURI() string {
	faviconURIMu.Lock()
	defer faviconURIMu.Unlock()
	if faviconURIStr != "" {
		return faviconURIStr
	}
	raw := renderPWAFaviconPNG(64)
	faviconURIStr = "data:image/png;base64," + base64.StdEncoding.EncodeToString(raw)
	return faviconURIStr
}

func writeCachedPNG(w http.ResponseWriter, r *http.Request, data []byte) {
	sum := sha256.Sum256(data)
	etag := `"` + hex.EncodeToString(sum[:8]) + `"`
	w.Header().Set("Content-Type", "image/png")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("ETag", etag)
	if inm := strings.TrimSpace(r.Header.Get("If-None-Match")); inm != "" && strings.Contains(inm, etag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead {
		return
	}
	_, _ = w.Write(data)
}

func buildServiceWorkerJS() string {
	return strings.ReplaceAll(serverServiceWorkerJS, "__ICON_VER__", fmt.Sprintf("%q", pwaIconVersion()))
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
	_, _ = w.Write([]byte(buildServiceWorkerJS()))
}

func (s *Server) serveWebManifest(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/manifest+json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead {
		return
	}
	_, _ = w.Write([]byte(buildManifestJSON()))
}

func (s *Server) servePWABadge(w http.ResponseWriter, r *http.Request, size int) {
	writeCachedPNG(w, r, renderPWABadgePNG(size))
}

func (s *Server) servePWAIcon(w http.ResponseWriter, r *http.Request, size int) {
	writeCachedPNG(w, r, renderPWAIconPNG(size))
}

func (s *Server) servePWAFavicon(w http.ResponseWriter, r *http.Request, size int) {
	writeCachedPNG(w, r, renderPWAFaviconPNG(size))
}
