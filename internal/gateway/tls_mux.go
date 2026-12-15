package gateway

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"io"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
)

type prefixConn struct {
	net.Conn
	prefix []byte
	offset int
}

func (c *prefixConn) Read(p []byte) (int, error) {
	if c.offset < len(c.prefix) {
		n := copy(p, c.prefix[c.offset:])
		c.offset += n
		return n, nil
	}
	return c.Conn.Read(p)
}

type tlsPeekListener struct {
	base      net.Listener
	tlsCfg    *tls.Config
	accepted  chan net.Conn
	done      chan struct{}
	closeOnce sync.Once
}

var systemCABundleCandidates = []string{
	"/etc/ssl/certs/ca-certificates.crt",
	"/etc/pki/tls/certs/ca-bundle.crt",
	"/etc/ssl/ca-bundle.pem",
	"/etc/pki/tls/cacert.pem",
	"/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem",
	"/etc/ssl/cert.pem",
}

func subjectKeyIDForECDSA(pub *ecdsa.PublicKey) []byte {
	spki, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		return nil
	}
	sum := sha256.Sum256(spki)
	return sum[:20]
}

func tryLoadLoopbackCA(certPath, keyPath string) (*x509.Certificate, *ecdsa.PrivateKey, []byte, error) {
	certPEM, err := os.ReadFile(certPath)
	if err != nil {
		return nil, nil, nil, err
	}
	keyPEM, err := os.ReadFile(keyPath)
	if err != nil {
		return nil, nil, nil, err
	}
	certBlk, _ := pem.Decode(certPEM)
	if certBlk == nil || certBlk.Type != "CERTIFICATE" {
		return nil, nil, nil, errors.New("invalid CA cert PEM")
	}
	caCert, err := x509.ParseCertificate(certBlk.Bytes)
	if err != nil {
		return nil, nil, nil, err
	}
	if !caCert.IsCA || time.Until(caCert.NotAfter) < 30*24*time.Hour {
		return nil, nil, nil, errors.New("expired or non-CA certificate")
	}
	keyBlk, _ := pem.Decode(keyPEM)
	if keyBlk == nil {
		return nil, nil, nil, errors.New("invalid CA key PEM")
	}
	caKey, err := x509.ParseECPrivateKey(keyBlk.Bytes)
	if err != nil {
		return nil, nil, nil, err
	}
	if !caKey.PublicKey.Equal(caCert.PublicKey) {
		return nil, nil, nil, errors.New("CA cert/key mismatch")
	}
	return caCert, caKey, certPEM, nil
}

func loadOrCreateLoopbackCA(cfgDir string) (*x509.Certificate, *ecdsa.PrivateKey, []byte, error) {
	if err := os.MkdirAll(cfgDir, 0o700); err != nil {
		return nil, nil, nil, err
	}
	certPath := filepath.Join(cfgDir, "local_ca.pem")
	keyPath := filepath.Join(cfgDir, "local_ca_key.pem")
	if cert, key, certPEM, err := tryLoadLoopbackCA(certPath, keyPath); err == nil {
		return cert, key, certPEM, nil
	}

	caKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, nil, nil, err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 62))
	if err != nil {
		return nil, nil, nil, err
	}
	now := time.Now().Add(-time.Hour)
	caTmpl := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: "Antigravity Local Loopback CA"},
		NotBefore:             now,
		NotAfter:              now.Add(5 * 365 * 24 * time.Hour),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
		SubjectKeyId:          subjectKeyIDForECDSA(&caKey.PublicKey),
	}
	caDER, err := x509.CreateCertificate(rand.Reader, caTmpl, caTmpl, &caKey.PublicKey, caKey)
	if err != nil {
		return nil, nil, nil, err
	}
	caCert, err := x509.ParseCertificate(caDER)
	if err != nil {
		return nil, nil, nil, err
	}
	keyDER, err := x509.MarshalECPrivateKey(caKey)
	if err != nil {
		return nil, nil, nil, err
	}
	caPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: caDER})
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER})

	if err := safefs.WriteFileAtomic(keyPath, keyPEM, 0o600); err != nil {
		return nil, nil, nil, err
	}
	if err := safefs.WriteFileAtomic(certPath, caPEM, 0o644); err != nil {
		return nil, nil, nil, err
	}
	return caCert, caKey, caPEM, nil
}

func sameFilePath(a, b string) bool {
	ca, cb := filepath.Clean(a), filepath.Clean(b)
	if ca == cb {
		return true
	}
	ra, errA := filepath.EvalSymlinks(ca)
	rb, errB := filepath.EvalSymlinks(cb)
	return errA == nil && errB == nil && ra == rb
}

func writeCombinedCABundle(cfgDir string, caPEM []byte) error {
	bundlePath := filepath.Join(cfgDir, "local_ca_bundle.pem")
	var candidates []string
	if envPath := strings.TrimSpace(os.Getenv("SSL_CERT_FILE")); envPath != "" && !sameFilePath(envPath, bundlePath) {
		candidates = append(candidates, envPath)
	}
	candidates = append(candidates, systemCABundleCandidates...)

	var sysBytes []byte
	for _, p := range candidates {
		if sameFilePath(p, bundlePath) {
			continue
		}
		if raw, err := os.ReadFile(p); err == nil && len(bytes.TrimSpace(raw)) > 0 {
			sysBytes = raw
			break
		}
	}

	var out bytes.Buffer
	if len(sysBytes) > 0 {
		out.Write(sysBytes)
		if !bytes.HasSuffix(sysBytes, []byte("\n")) {
			out.WriteByte('\n')
		}
		if !bytes.Contains(sysBytes, bytes.TrimSpace(caPEM)) {
			out.Write(caPEM)
		}
	} else {
		out.Write(caPEM)
	}
	return safefs.WriteFileAtomic(bundlePath, out.Bytes(), 0o644)
}

func generateLoopbackTLSConfig() (*tls.Config, error) {
	cfgDir := paths.ConfigDir()
	caCert, caKey, caPEM, err := loadOrCreateLoopbackCA(cfgDir)
	if err != nil {
		return nil, err
	}
	if err := writeCombinedCABundle(cfgDir, caPEM); err != nil {
		return nil, err
	}

	leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 62))
	if err != nil {
		return nil, err
	}
	now := time.Now().Add(-time.Hour)
	leafTmpl := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: "localhost"},
		NotBefore:             now,
		NotAfter:              now.Add(365 * 24 * time.Hour),
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
		DNSNames:              []string{"localhost"},
		IPAddresses:           []net.IP{net.ParseIP("127.0.0.1"), net.IPv6loopback},
		SubjectKeyId:          subjectKeyIDForECDSA(&leafKey.PublicKey),
		AuthorityKeyId:        caCert.SubjectKeyId,
	}
	leafDER, err := x509.CreateCertificate(rand.Reader, leafTmpl, caCert, &leafKey.PublicKey, caKey)
	if err != nil {
		return nil, err
	}
	cert := tls.Certificate{
		Certificate: [][]byte{leafDER, caCert.Raw},
		PrivateKey:  leafKey,
	}
	return &tls.Config{
		Certificates: []tls.Certificate{cert},
		NextProtos:   []string{"h2", "http/1.1"},
		MinVersion:   tls.VersionTLS12,
	}, nil
}

// wrapDualStackTLSListener multiplexes TLS (e.g. gRPC ALPN h2) and plaintext HTTP/h2c
// on a single loopback TCP listener by inspecting the first byte of each connection.
func wrapDualStackTLSListener(base net.Listener) (net.Listener, *tls.Config, error) {
	tlsCfg, err := generateLoopbackTLSConfig()
	if err != nil {
		return base, nil, err
	}
	l := &tlsPeekListener{
		base:     base,
		tlsCfg:   tlsCfg,
		accepted: make(chan net.Conn, 64),
		done:     make(chan struct{}),
	}
	go l.acceptLoop()
	return l, tlsCfg, nil
}

func (l *tlsPeekListener) acceptLoop() {
	for {
		raw, err := l.base.Accept()
		if err != nil {
			_ = l.Close()
			return
		}
		go l.classifyAndEnqueue(raw)
	}
}

func (l *tlsPeekListener) classifyAndEnqueue(raw net.Conn) {
	var first [1]byte
	_ = raw.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, err := io.ReadFull(raw, first[:])
	_ = raw.SetReadDeadline(time.Time{})
	if err != nil {
		_ = raw.Close()
		return
	}
	var c net.Conn = &prefixConn{Conn: raw, prefix: first[:]}
	if first[0] == 0x16 {
		c = tls.Server(c, l.tlsCfg)
	}
	select {
	case l.accepted <- c:
	case <-l.done:
		_ = c.Close()
	}
}

func (l *tlsPeekListener) Accept() (net.Conn, error) {
	select {
	case c := <-l.accepted:
		return c, nil
	case <-l.done:
		return nil, net.ErrClosed
	}
}

func (l *tlsPeekListener) Close() error {
	var err error
	l.closeOnce.Do(func() {
		close(l.done)
		err = l.base.Close()
	})
	return err
}

func (l *tlsPeekListener) Addr() net.Addr {
	return l.base.Addr()
}
