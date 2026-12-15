package gui

import (
	"encoding/json"
	"fmt"
	"io"
	"strings"
	"time"

	"gioui.org/io/clipboard"
	"gioui.org/layout"
	"gioui.org/op"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/diagbundle"
)

type errCategorySpec struct {
	key   string
	label string
}

var errCategoryChoices = []errCategorySpec{
	{key: "no_spam", label: "Cat: Hide Spam"},
	{key: "all", label: "Cat: All"},
	{key: "http_error", label: "Cat: http_error"},
	{key: "routing_decision", label: "Cat: routing_decision"},
	{key: "catalog_shrink", label: "Cat: catalog_shrink"},
	{key: "stall", label: "Cat: stall"},
	{key: "proxy_error", label: "Cat: proxy_error"},
	{key: "oauth_flow", label: "Cat: oauth_flow"},
	{key: "eligibility_diag", label: "Cat: eligibility_diag"},
	{key: "gateway_error", label: "Cat: gateway_error"},
	{key: "security_block", label: "Cat: security_block"},
}

func (s *AppState) currentErrCategorySpec() errCategorySpec {
	if s.errCategoryIdx < 0 || s.errCategoryIdx >= len(errCategoryChoices) {
		return errCategoryChoices[0]
	}
	return errCategoryChoices[s.errCategoryIdx]
}

func (s *AppState) handleErrorTabEvents(gtx layout.Context) {
	if s.errSearchBtn.Clicked(gtx) {
		s.runAsync("Searching error logs", func() (string, error) { return "", nil })
	}
	if s.errRefreshBtn.Clicked(gtx) {
		s.runAsync("Refreshing error logs", func() (string, error) { return "Refreshed error logs", nil })
	}
	if s.errClearBtn.Clicked(gtx) {
		s.errSearchIn.SetText("")
		s.mu.Lock()
		s.lastErrQuery = ""
		s.errCategoryIdx = 0
		s.mu.Unlock()
		s.runAsync("Clearing log filter", func() (string, error) { return "", nil })
	}
	if s.errCatBtn.Clicked(gtx) {
		s.mu.Lock()
		s.errCategoryIdx = (s.errCategoryIdx + 1) % len(errCategoryChoices)
		s.mu.Unlock()
		s.RefreshErrorsOnly()
	}
	if s.errDaemonLogBool.Update(gtx) {
		s.RefreshErrorsOnly()
	}
	if s.errDiagExportBtn.Clicked(gtx) {
		s.mu.Lock()
		s.errDiagConfirmOpen = !s.errDiagConfirmOpen
		s.mu.Unlock()
	}
	if s.errDiagCancelBtn.Clicked(gtx) {
		s.mu.Lock()
		s.errDiagConfirmOpen = false
		s.mu.Unlock()
	}
	if s.errDiagConfirmBtn.Clicked(gtx) {
		s.mu.Lock()
		s.errDiagConfirmOpen = false
		pMode, pURL := s.proxyCfg.Mode, s.proxyCfg.URL
		s.mu.Unlock()
		s.runAsync("Exporting Diagnostics Bundle", func() (string, error) {
			res, err := diagbundle.Create(diagbundle.Options{
				ProxyMode: pMode,
				ProxyURL:  pURL,
			})
			if err != nil {
				return "", err
			}
			s.mu.Lock()
			s.errDiagResultPath = res.Path
			s.mu.Unlock()
			return fmt.Sprintf("Saved ZIP: %s (%d KB, %d errors)", res.Path, res.SizeBytes/1024, res.ErrorCount), nil
		})
	}
	if s.errDiagCopyBtn.Clicked(gtx) {
		s.mu.Lock()
		p := s.errDiagResultPath
		s.mu.Unlock()
		if p != "" {
			gtx.Execute(clipboard.WriteCmd{Type: "text/plain", Data: io.NopCloser(strings.NewReader(p))})
			s.setToast("success", "Copied diagnostics ZIP path", "", false)
		}
	}
	if s.errAutoBool.Update(gtx) {
		s.lastErrPoll = time.Now()
	}
	if s.errAutoBool.Value && s.section == secErrors {
		if time.Since(s.lastErrPoll) >= 5*time.Second {
			s.lastErrPoll = time.Now()
			if s.errPollBusy.CompareAndSwap(false, true) {
				go func() {
					defer s.errPollBusy.Store(false)
					s.RefreshErrorsOnly()
				}()
			}
		}
		gtx.Execute(op.InvalidateCmd{At: s.lastErrPoll.Add(5 * time.Second)})
	}

	s.mu.Lock()
	for i := range s.errCopyBtns {
		if i < len(s.errors) && s.errCopyBtns[i].Clicked(gtx) {
			raw, _ := json.MarshalIndent(s.errors[i], "", "  ")
			gtx.Execute(clipboard.WriteCmd{Type: "text/plain", Data: io.NopCloser(strings.NewReader(string(raw)))})
			errID := s.errors[i].ErrorID
			s.mu.Unlock()
			s.setToast("success", "Copied "+errID+" to clipboard", "", false)
			s.mu.Lock()
			break
		}
	}
	s.mu.Unlock()
}
