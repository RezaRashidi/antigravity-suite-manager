package gateway

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"io"
	"math/big"
	"net"
	"sync"
	"time"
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

func generateLoopbackTLSConfig() (*tls.Config, error) {
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 62))
	if err != nil {
		return nil, err
	}
	now := time.Now().Add(-time.Hour)
	tmpl := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: "localhost"},
		NotBefore:             now,
		NotAfter:              now.Add(365 * 24 * time.Hour),
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
		DNSNames:              []string{"localhost"},
		IPAddresses:           []net.IP{net.ParseIP("127.0.0.1"), net.IPv6loopback},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &priv.PublicKey, priv)
	if err != nil {
		return nil, err
	}
	cert := tls.Certificate{
		Certificate: [][]byte{der},
		PrivateKey:  priv,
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
