package gateway

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"time"
)

type activeStreamEntry struct {
	cascadeID string
	cancel    context.CancelFunc
}

type dynamicHTTPDoer struct {
	fn func() HTTPDoer
}

func (d *dynamicHTTPDoer) Do(req *http.Request) (*http.Response, error) {
	return d.fn().Do(req)
}

// EmitUIEvent appends a bounded router event consumed by /api/multi-account/events.
func (d *DaemonServer) EmitUIEvent(ev UIEvent) {
	if ev.TS == 0 {
		ev.TS = time.Now().UnixMilli()
	}
	d.evMu.Lock()
	defer d.evMu.Unlock()
	if n := len(d.uiEvents); n > 0 {
		prev := d.uiEvents[n-1]
		if prev.Type == ev.Type &&
			strings.EqualFold(prev.FromAccount, ev.FromAccount) &&
			strings.EqualFold(prev.ToAccount, ev.ToAccount) &&
			prev.Reason == ev.Reason &&
			prev.CascadeID == ev.CascadeID &&
			(ev.TS-prev.TS) < 3000 {
			return
		}
	}
	ev.Seq = d.uiNextSeq.Add(1)
	if len(d.uiEvents) >= 100 {
		copy(d.uiEvents, d.uiEvents[1:])
		d.uiEvents[len(d.uiEvents)-1] = ev
		return
	}
	d.uiEvents = append(d.uiEvents, ev)
}

func (d *DaemonServer) eventsSince(since int64) ([]UIEvent, int64) {
	d.evMu.Lock()
	defer d.evMu.Unlock()
	latest := d.uiNextSeq.Load()
	out := make([]UIEvent, 0)
	for _, ev := range d.uiEvents {
		if ev.Seq > since {
			out = append(out, ev)
		}
	}
	return out, latest
}

func (d *DaemonServer) registerActiveStream(cascadeID string, cancel context.CancelFunc) string {
	if cascadeID == "" || cancel == nil {
		return ""
	}
	sid := fmt.Sprintf("%s#%d", cascadeID, d.streamSeq.Add(1))
	d.streamMu.Lock()
	d.activeStreams[sid] = activeStreamEntry{cascadeID: cascadeID, cancel: cancel}
	if d.cascadeStreams[cascadeID] == nil {
		d.cascadeStreams[cascadeID] = map[string]struct{}{}
	}
	d.cascadeStreams[cascadeID][sid] = struct{}{}
	d.lastCascade = cascadeID
	d.lastCascadeAt = time.Now()
	d.streamMu.Unlock()
	return sid
}

func (d *DaemonServer) unregisterActiveStream(streamID, cascadeID string) {
	if streamID == "" {
		return
	}
	d.streamMu.Lock()
	if ent, ok := d.activeStreams[streamID]; ok {
		if cascadeID == "" {
			cascadeID = ent.cascadeID
		}
		delete(d.activeStreams, streamID)
	}
	if cascadeID != "" {
		if set := d.cascadeStreams[cascadeID]; set != nil {
			delete(set, streamID)
			if len(set) == 0 {
				delete(d.cascadeStreams, cascadeID)
			}
		}
	}
	d.streamMu.Unlock()
}

func (d *DaemonServer) activeStreamCount() int {
	d.streamMu.Lock()
	n := len(d.activeStreams)
	d.streamMu.Unlock()
	return n
}

func (d *DaemonServer) abortStreams(cascadeID string) int {
	d.streamMu.Lock()
	var cancels []context.CancelFunc
	if cascadeID != "" {
		if set := d.cascadeStreams[cascadeID]; set != nil {
			for sid := range set {
				if ent, ok := d.activeStreams[sid]; ok {
					cancels = append(cancels, ent.cancel)
					delete(d.activeStreams, sid)
				}
			}
			delete(d.cascadeStreams, cascadeID)
		}
	} else {
		for sid, ent := range d.activeStreams {
			cancels = append(cancels, ent.cancel)
			delete(d.activeStreams, sid)
		}
		d.cascadeStreams = map[string]map[string]struct{}{}
	}
	d.streamMu.Unlock()
	for _, fn := range cancels {
		fn()
	}
	return len(cancels)
}
