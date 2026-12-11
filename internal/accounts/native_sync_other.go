//go:build !windows

package accounts

func discoverWindowsCredentialCandidates() []nativeAccountCandidate {
	return nil
}
