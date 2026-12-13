package gui

import (
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/updater"
)

// ViewSnapshot is an immutable read-only projection of AppState for lock-free UI inspection and rendering.
type ViewSnapshot struct {
	AppInfo      paths.InstallInfo
	IDEInfo      paths.InstallInfo
	SelfCheck    updater.SelfCheckResult
	JobRunning   bool
	JobBanner    string
	JobErr       string
	ToastKind    string
	ProxyURL     string
	AccountCount int
	ErrorCount   int
	PublishedAt  time.Time
}

func (s *AppState) publishSnapshotLocked() {
	snap := &ViewSnapshot{
		AppInfo:      s.appInfo,
		IDEInfo:      s.ideInfo,
		SelfCheck:    s.selfCheck,
		JobRunning:   s.jobRunning,
		JobBanner:    s.jobBanner,
		JobErr:       s.jobErr,
		ToastKind:    s.toastKind,
		ProxyURL:     s.proxyCfg.URL,
		AccountCount: len(s.accSnapshot.Accounts),
		ErrorCount:   len(s.errors),
		PublishedAt:  time.Now(),
	}
	s.snapPtr.Store(snap)
}

// CurrentSnapshot returns the latest published immutable ViewSnapshot without acquiring AppState locks.
func (s *AppState) CurrentSnapshot() ViewSnapshot {
	if p := s.snapPtr.Load(); p != nil {
		return *p
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.publishSnapshotLocked()
	if p := s.snapPtr.Load(); p != nil {
		return *p
	}
	return ViewSnapshot{}
}
