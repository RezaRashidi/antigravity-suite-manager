//go:build windows

package gui

import "golang.org/x/sys/windows/registry"

// DetectSystemDarkTheme reads Windows Personalize AppsUseLightTheme registry key (0 = dark).
func DetectSystemDarkTheme() bool {
	k, err := registry.OpenKey(registry.CURRENT_USER, `Software\Microsoft\Windows\CurrentVersion\Themes\Personalize`, registry.QUERY_VALUE)
	if err != nil {
		return false
	}
	defer k.Close()
	val, _, err := k.GetIntegerValue("AppsUseLightTheme")
	if err != nil {
		return false
	}
	return val == 0
}
