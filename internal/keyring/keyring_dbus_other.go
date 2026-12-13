//go:build !linux

package keyring

// ServiceAvailable reports false on non-Linux targets (Windows uses Credential Manager via internal/accounts).
func ServiceAvailable() bool { return false }

// ListItems returns nil on non-Linux targets.
func ListItems() []Item { return nil }

// GetToken returns empty string on non-Linux targets.
func GetToken() string { return "" }

// PurgeItems is a no-op returning 0 on non-Linux targets.
func PurgeItems() int { return 0 }
