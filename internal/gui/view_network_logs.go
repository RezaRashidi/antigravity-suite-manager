package gui

import (
	"fmt"
	"strings"

	"gioui.org/layout"
	"gioui.org/op"
	"gioui.org/unit"
	"gioui.org/widget/material"
)

// Section 6: Network, Proxy, Speed Benchmark, Usage & Services
func (s *AppState) layoutNetworkAndUsage(gtx layout.Context, th *material.Theme, pal ApplePalette) layout.Dimensions {
	modes := [4]string{"auto", "direct", "http", "socks5"}
	var children []layout.FlexChild
	children = append(children, layout.Rigid(s.sectionHeading(th, pal, "Network, Proxy, Benchmark & Token Usage")))
	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
			var mWidgets []layout.Widget
			for i, m := range modes {
				idx := i
				lbl := strings.ToUpper(m)
				if m == "direct" {
					lbl = "DIRECT (INC. TUN)"
				}
				active := s.proxyCfg.Mode == m || (m == "direct" && s.proxyCfg.Mode == "tun")
				mWidgets = append(mWidgets, appleButton(th, pal, &s.proxyModeBtns[idx], lbl, active).Layout)
			}
			urlBtns := func(gtx layout.Context) layout.Dimensions {
				return m3WrapRow(gtx, unit.Dp(6), unit.Dp(6),
					appleButton(th, pal, &s.proxySaveBtn, "Save URL", true).Layout,
					appleButton(th, pal, &s.netScanBtn, "Scan Proxy Ports", false).Layout,
				)
			}
			displayMode := strings.ToUpper(s.proxyCfg.Mode)
			if s.proxyCfg.Mode == "tun" {
				displayMode = "DIRECT (TUN)"
			}
			return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
				layout.Rigid(withSel(m3Title(th, pal, fmt.Sprintf("Proxy Mode: %s • TUN Active: %v %v", displayMode, s.netReport.TunActive, s.netReport.TunNames)), pal, s.sel("net:hdr")).Layout),
				layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions { return m3WrapRow(gtx, unit.Dp(6), unit.Dp(6), mWidgets...) }),
				layout.Rigid(layout.Spacer{Height: unit.Dp(10)}.Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					if gtx.Constraints.Max.X < gtx.Dp(580) {
						return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
							layout.Rigid(s.layoutEditor(th, pal, &s.proxyURLIn, "http://127.0.0.1:2070 or socks5://127.0.0.1:1080")),
							layout.Rigid(layout.Spacer{Height: unit.Dp(6)}.Layout),
							layout.Rigid(urlBtns),
						)
					}
					return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
						layout.Flexed(1, s.layoutEditor(th, pal, &s.proxyURLIn, "http://127.0.0.1:2070 or socks5://127.0.0.1:1080")),
						layout.Rigid(layout.Spacer{Width: unit.Dp(8)}.Layout),
						layout.Rigid(urlBtns),
					)
				}),
			)
		})
	}))

	// Dedicated Network & AI Speed Benchmark Card (Linux + Windows, responsive wrap)
	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
			var bWidgets []layout.Widget
			bWidgets = append(bWidgets,
				appleButton(th, pal, &s.benchGoBtn, "Latency Bench (Proxy vs Direct)", true).Layout,
				appleButton(th, pal, &s.benchFullBtn, "Full Network & TLS Benchmark", false).Layout,
				appleButton(th, pal, &s.usageBtn, "Token Usage Summary", false).Layout,
			)
			if s.isFeatureVisible("restart_services") {
				bWidgets = append(bWidgets, appleButton(th, pal, &s.restartSvcBtn, "Restart Services (Linux)", false).Layout)
			}
			return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
				layout.Rigid(m3Title(th, pal, "Network & AI Speed Benchmark").Layout),
				layout.Rigid(layout.Spacer{Height: unit.Dp(4)}.Layout),
				layout.Rigid(withSel(m3Sub(th, pal, "Compare Direct vs Proxy HTTP/TLS latency to Google CloudCode endpoints, ping discovered ports, or run full AI TTFT benchmark."), pal, s.sel("net:benchsub")).Layout),
				layout.Rigid(layout.Spacer{Height: unit.Dp(10)}.Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return m3WrapRow(gtx, unit.Dp(8), unit.Dp(8), bWidgets...)
				}),
			)
		})
	}))

	if len(s.candBtns) > 0 {
		children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
				var cRows []layout.FlexChild
				for i, cb := range s.candBtns {
					item := cb
					isLast := i == len(s.candBtns)-1
					cRows = append(cRows, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						return m3DividerRow(gtx, pal, isLast, func(gtx layout.Context) layout.Dimensions {
							return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
								layout.Flexed(1, withSel(m3Body(th, pal, fmt.Sprintf("%s (%s)", item.cand.URL, item.cand.Source)), pal, s.sel("net:cand:"+item.cand.URL)).Layout),
								layout.Rigid(layout.Spacer{Width: unit.Dp(8)}.Layout),
								layout.Rigid(appleButton(th, pal, &item.btn, "Use", false).Layout),
							)
						})
					}))
				}
				return layout.Flex{Axis: layout.Vertical}.Layout(gtx, cRows...)
			})
		}))
	}
	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions { return s.layoutCliOutputCard(gtx, th, pal) }))
	return layout.Flex{Axis: layout.Vertical}.Layout(gtx, children...)
}

// Section 7: Errors by Error ID & Live Traffic Logs
func (s *AppState) layoutErrorsAndTraffic(gtx layout.Context, th *material.Theme, pal ApplePalette) layout.Dimensions {
	var children []layout.FlexChild
	children = append(children, layout.Rigid(s.sectionHeading(th, pal, "Error ID Troubleshooter & Live Traffic (Linux & Windows)")))
	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		return appleCard(gtx, pal, unit.Dp(12), func(gtx layout.Context) layout.Dimensions {
			ctrlRow := func(gtx layout.Context) layout.Dimensions {
				return m3WrapRow(gtx, unit.Dp(6), unit.Dp(6),
					appleButton(th, pal, &s.errSearchBtn, "Search", true).Layout,
					appleButton(th, pal, &s.errClearBtn, "Clear", false).Layout,
					appleButton(th, pal, &s.errRefreshBtn, "↻ Refresh", false).Layout,
					appleButton(th, pal, &s.errCatBtn, s.currentErrCategorySpec().label, false).Layout,
					appleButton(th, pal, &s.errDiagExportBtn, "Export Diagnostics ZIP", false).Layout,
					func(gtx layout.Context) layout.Dimensions {
						return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
							layout.Rigid(m3Sub(th, pal, "Daemon Log ").Layout),
							layout.Rigid(material.Switch(th, &s.errDaemonLogBool, "Daemon Log").Layout),
						)
					},
					func(gtx layout.Context) layout.Dimensions {
						return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
							layout.Rigid(m3Sub(th, pal, "Auto 5s ").Layout),
							layout.Rigid(material.Switch(th, &s.errAutoBool, "Auto 5s").Layout),
						)
					},
				)
			}
			if gtx.Constraints.Max.X < gtx.Dp(680) {
				return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
					layout.Rigid(s.layoutEditor(th, pal, &s.errSearchIn, "Filter by Error ID (ERR-YYYYMMDD-...) or account/model...")),
					layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
					layout.Rigid(ctrlRow),
				)
			}
			return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
				layout.Flexed(1, s.layoutEditor(th, pal, &s.errSearchIn, "Filter by Error ID (ERR-YYYYMMDD-...) or account/model...")),
				layout.Rigid(layout.Spacer{Width: unit.Dp(8)}.Layout),
				layout.Rigid(ctrlRow),
			)
		})
	}))
	if s.errDiagConfirmOpen {
		children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return appleCard(gtx, pal, unit.Dp(12), func(gtx layout.Context) layout.Dimensions {
				return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
					layout.Rigid(m3Sub(th, pal, "Privacy Check: ZIP includes last 7d redacted errors, daemon/App/IDE log tails, net-probe, and masked accounts (zero OAuth/API tokens).").Layout),
					layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						return m3WrapRow(gtx, unit.Dp(8), unit.Dp(8),
							appleButton(th, pal, &s.errDiagConfirmBtn, "Confirm & Export ZIP", true).Layout,
							appleButton(th, pal, &s.errDiagCancelBtn, "Cancel", false).Layout,
						)
					}),
				)
			})
		}))
	}
	if s.errDiagResultPath != "" {
		children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return appleCard(gtx, pal, unit.Dp(10), func(gtx layout.Context) layout.Dimensions {
				return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
					layout.Flexed(1, m3Sub(th, pal, "Saved Diagnostics ZIP: "+s.errDiagResultPath).Layout),
					layout.Rigid(appleButton(th, pal, &s.errDiagCopyBtn, "Copy ZIP Path", false).Layout),
				)
			})
		}))
	}
	if len(s.errors) > 0 {
		maxErrs := len(s.errors)
		if maxErrs > 12 {
			maxErrs = 12
		}
		children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
				var eRows []layout.FlexChild
				eRows = append(eRows, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return layout.Inset{Bottom: unit.Dp(10)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
						return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
							layout.Flexed(1, m3Title(th, pal, "Recorded Upstream & Router Errors").Layout),
							layout.Rigid(func(gtx layout.Context) layout.Dimensions {
								return m3TonalPill(gtx, th, pal.ErrorBg, pal.Red, fmt.Sprintf("%d Error(s)", len(s.errors)))
							}),
						)
					})
				}))
				for i := 0; i < maxErrs; i++ {
					r := s.errors[i]
					idx := i
					acct := r.Account
					if r.RequestedAccount != "" && r.ActualAccount != "" && r.RequestedAccount != r.ActualAccount {
						acct = r.RequestedAccount + " -> " + r.ActualAccount
					}
					eRows = append(eRows, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						return layout.Inset{Bottom: unit.Dp(8)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
							macro := op.Record(gtx.Ops)
							dims := layout.UniformInset(unit.Dp(12)).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
								errTextBlock := func(gtx layout.Context) layout.Dimensions {
									errKey := fmt.Sprintf("err:%d:%s", idx, r.ErrorID)
									return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
										layout.Rigid(func(gtx layout.Context) layout.Dimensions {
											rep := ""
											if r.Repeated > 1 {
												rep = fmt.Sprintf(" • ×%d", r.Repeated)
											}
											corr := ""
											if r.CorrID != "" {
												corr = " • " + r.CorrID
											}
											head := withSel(m3BodyBold(th, pal, fmt.Sprintf("%s • %s • HTTP %d • %s%s%s • %s", fallbackDash(r.ErrorID), fallbackDash(r.Category), r.StatusCode, r.Model, rep, corr, r.LocalTime)), pal, s.sel(errKey+":h"))
											head.Color = pal.Red
											return head.Layout(gtx)
										}),
										layout.Rigid(func(gtx layout.Context) layout.Dimensions {
											body := withSel(m3Sub(th, pal, fmt.Sprintf("[%s] %s", fallbackDash(acct), r.Error)), pal, s.sel(errKey+":b"))
											body.Color = pal.Red
											return layout.Inset{Top: unit.Dp(3)}.Layout(gtx, body.Layout)
										}),
									)
								}
								var copyBtnW layout.Widget = func(gtx layout.Context) layout.Dimensions { return layout.Dimensions{} }
								if idx < len(s.errCopyBtns) {
									copyBtnW = appleDangerButton(th, pal, &s.errCopyBtns[idx], "Copy Error").Layout
								}
								if gtx.Constraints.Max.X < gtx.Dp(540) {
									return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
										layout.Rigid(errTextBlock),
										layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
										layout.Rigid(copyBtnW),
									)
								}
								return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
									layout.Flexed(1, errTextBlock),
									layout.Rigid(layout.Spacer{Width: unit.Dp(8)}.Layout),
									layout.Rigid(copyBtnW),
								)
							})
							call := macro.Stop()
							fillRectStroke(gtx, dims.Size, unit.Dp(12), pal.ErrorBg, pal.Red, 1.2)
							call.Add(gtx.Ops)
							return dims
						})
					}))
				}
				return layout.Flex{Axis: layout.Vertical}.Layout(gtx, eRows...)
			})
		}))
	}
	if s.logTail != "" {
		children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
				l := withSel(m3Sub(th, pal, s.logTail), pal, s.sel("log:tail"))
				l.Color = pal.Text
				return l.Layout(gtx)
			})
		}))
	}
	return layout.Flex{Axis: layout.Vertical}.Layout(gtx, children...)
}
