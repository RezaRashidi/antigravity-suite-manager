//go:build embed_daemon

package updater

import _ "embed"

//go:embed embedded_daemon.gz
var embeddedDaemonGz []byte
