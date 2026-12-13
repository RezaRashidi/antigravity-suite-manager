package gui

import (
	"fmt"
	"strings"

	"gioui.org/layout"
	"gioui.org/op"
	"gioui.org/unit"
	"gioui.org/widget/material"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/backups"
)

// Section 5: Backups, Export/Import, Data Cleanup, Uninstall & Icons
func (s *AppState) layoutBackupsAndData(gtx layout.Context, th *material.Theme, pal ApplePalette) layout.Dimensions {
	var children []layout.FlexChild
	children = append(children, layout.Rigid(s.sectionHeading(th, pal, "Backups, Restore & Maintenance")))

	manifest := s.backupManifest
	if len(manifest) == 0 {
		manifest = backups.CategoryManifest()
	}
	if s.selectedBackupIdx < 0 || s.selectedBackupIdx >= len(manifest) {
		s.selectedBackupIdx = 0
	}
	chosen := manifest[s.selectedBackupIdx]

	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		return appleCard(gtx, pal, unit.Dp(12), func(gtx layout.Context) layout.Dimensions {
			var cards []layout.FlexChild
			for i, spec := range manifest {
				if i >= len(s.backupCatBtns) {
					break
				}
				idx := i
				sp := spec
				selected := idx == s.selectedBackupIdx
				cards = append(cards, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return layout.Inset{Bottom: unit.Dp(5)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
						return s.backupCatBtns[idx].Layout(gtx, func(gtx layout.Context) layout.Dimensions {
							macro := op.Record(gtx.Ops)
							dims := layout.UniformInset(unit.Dp(8)).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
								gtx.Constraints.Min.X = gtx.Constraints.Max.X
								return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
									layout.Rigid(func(gtx layout.Context) layout.Dimensions {
										t := m3BodyBold(th, pal, sp.Label)
										if selected {
											t.Color = pal.Accent
										}
										return t.Layout(gtx)
									}),
									layout.Rigid(func(gtx layout.Context) layout.Dimensions {
										return layout.Inset{Top: unit.Dp(2)}.Layout(gtx, m3Sub(th, pal, sp.Summary).Layout)
									}),
								)
							})
							call := macro.Stop()
							bdr := pal.Border
							if selected {
								bdr = pal.Accent
							}
							fillRect(gtx, dims.Size, unit.Dp(10), pal.CardAlt, bdr)
							call.Add(gtx.Ops)
							return dims
						})
					})
				}))
			}
			return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
				layout.Rigid(m3Title(th, pal, "Step 1: Choose What to Back Up").Layout),
				layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return layout.Flex{Axis: layout.Vertical}.Layout(gtx, cards...)
				}),
				layout.Rigid(layout.Spacer{Height: unit.Dp(6)}.Layout),
				layout.Rigid(withSel(m3Sub(th, pal, "Included paths: "+strings.Join(chosen.Paths, "  •  ")), pal, s.sel("bk:inc")).Layout),
				layout.Rigid(layout.Spacer{Height: unit.Dp(4)}.Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					c := withSel(m3Sub(th, pal, "Destination folder: "+backups.RootDir()), pal, s.sel("bk:dst"))
					c.Color = pal.Accent
					return c.Layout(gtx)
				}),
				layout.Rigid(layout.Spacer{Height: unit.Dp(10)}.Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					btnGroup := func(gtx layout.Context) layout.Dimensions {
						return m3WrapRow(gtx, unit.Dp(6), unit.Dp(6),
							appleButton(th, pal, &s.backupCreateBtn, "Create "+strings.ToUpper(chosen.ID)+" Backup", true).Layout,
							appleButton(th, pal, &s.backupRefreshBtn, "↻ Refresh List", false).Layout,
						)
					}
					if gtx.Constraints.Max.X < gtx.Dp(620) {
						return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
							layout.Rigid(s.layoutEditor(th, pal, &s.backupLabelIn, "Optional label (default: manual)")),
							layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
							layout.Rigid(btnGroup),
						)
					}
					return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
						layout.Flexed(1, s.layoutEditor(th, pal, &s.backupLabelIn, "Optional label (default: manual)")),
						layout.Rigid(layout.Spacer{Width: unit.Dp(8)}.Layout),
						layout.Rigid(btnGroup),
					)
				}),
			)
		})
	}))

	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
			if len(s.backupRows) == 0 {
				return m3Sub(th, pal, "No backups stored yet in "+backups.RootDir()).Layout(gtx)
			}
			maxBk := len(s.backupRows)
			if maxBk > 12 {
				maxBk = 12
			}
			var bRows []layout.FlexChild
			for i := 0; i < maxBk; i++ {
				item := s.backupRows[i]
				isLast := i == maxBk-1
				restoreLbl := "Restore"
				armed := s.isConfirmArmed("restore:" + item.entry.Path)
				if armed {
					restoreLbl = "Confirm Restore?"
				}
				bRows = append(bRows, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return m3DividerRow(gtx, pal, isLast, func(gtx layout.Context) layout.Dimensions {
						return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
							layout.Flexed(1, withSel(m3Body(th, pal, fmt.Sprintf("[%s] %s (%d KB • %s)", item.entry.Category, item.entry.Name, item.entry.Size/1024, item.entry.ModTime)), pal, s.sel("bk:row:"+item.entry.Path)).Layout),
							layout.Rigid(layout.Spacer{Width: unit.Dp(8)}.Layout),
							layout.Rigid(func(gtx layout.Context) layout.Dimensions {
								if armed {
									return appleDangerButton(th, pal, &item.restore, restoreLbl).Layout(gtx)
								}
								return appleButton(th, pal, &item.restore, restoreLbl, false).Layout(gtx)
							}),
						)
					})
				}))
			}
			return layout.Flex{Axis: layout.Vertical}.Layout(gtx, bRows...)
		})
	}))

	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
			return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
				layout.Rigid(m3Title(th, pal, "Import Archive & Cache / Danger Zone (Click destructive actions twice to confirm)").Layout),
				layout.Rigid(layout.Spacer{Height: unit.Dp(6)}.Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					impBtns := func(gtx layout.Context) layout.Dimensions {
						return m3WrapRow(gtx, unit.Dp(6), unit.Dp(6),
							appleButton(th, pal, &s.importArchiveBtn, "Import Archive", false).Layout,
							appleButton(th, pal, &s.cleanCacheBtn, "Clean Download Cache (Safe)", false).Layout,
						)
					}
					if gtx.Constraints.Max.X < gtx.Dp(640) {
						return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
							layout.Rigid(s.layoutEditor(th, pal, &s.importPathIn, "Path to .tar.gz archive to import/restore...")),
							layout.Rigid(layout.Spacer{Height: unit.Dp(6)}.Layout),
							layout.Rigid(impBtns),
						)
					}
					return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
						layout.Flexed(1, s.layoutEditor(th, pal, &s.importPathIn, "Path to .tar.gz archive to import/restore...")),
						layout.Rigid(layout.Spacer{Width: unit.Dp(6)}.Layout),
						layout.Rigid(impBtns),
					)
				}),
				layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					cApp := "Clean App Cache"
					if s.isConfirmArmed("clean:app") {
						cApp = "Confirm Clean App?"
					}
					cIde := "Clean IDE Cache"
					if s.isConfirmArmed("clean:ide") {
						cIde = "Confirm Clean IDE?"
					}
					cHist := "Clean History"
					if s.isConfirmArmed("clean:history") {
						cHist = "Confirm Wipe History?"
					}
					uApp := "Unpatch App & Remove Shortcuts"
					if s.isConfirmArmed("unpatch:app") {
						uApp = "Confirm Unpatch App?"
					}
					return m3WrapRow(gtx, unit.Dp(6), unit.Dp(6),
						appleDangerButton(th, pal, &s.cleanDataBtns[0], cApp).Layout,
						appleDangerButton(th, pal, &s.cleanDataBtns[1], cIde).Layout,
						appleDangerButton(th, pal, &s.cleanDataBtns[2], cHist).Layout,
						appleDangerButton(th, pal, &s.uninstallBtns[0], uApp).Layout,
					)
				}),
			)
		})
	}))

	if s.isFeatureVisible("icons_x11") || s.isFeatureVisible("migrate_chats") {
		children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
				return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
					layout.Rigid(m3Title(th, pal, "Linux Icons & Legacy Chat Migration (Linux only)").Layout),
					layout.Rigid(layout.Spacer{Height: unit.Dp(6)}.Layout),
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						return m3WrapRow(gtx, unit.Dp(6), unit.Dp(6),
							appleButton(th, pal, &s.iconAcc1CycleBtn, "Acc1: "+s.iconAcc1Theme, false).Layout,
							appleButton(th, pal, &s.iconAcc2CycleBtn, "Acc2: "+s.iconAcc2Theme, false).Layout,
							appleButton(th, pal, &s.iconIdeCycleBtn, "IDE: "+s.iconIdeTheme, false).Layout,
							appleButton(th, pal, &s.iconApplyBtn, "Apply Icons", true).Layout,
							appleButton(th, pal, &s.migrateChatsBtn, "Migrate Legacy Chats", false).Layout,
						)
					}),
				)
			})
		}))
	}
	return layout.Flex{Axis: layout.Vertical}.Layout(gtx, children...)
}
