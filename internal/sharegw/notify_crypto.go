package sharegw

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"math/big"
	"net/url"
	"strings"
	"time"

	"golang.org/x/crypto/hkdf"
)

func decodeBase64Flexible(raw string) ([]byte, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil, errors.New("empty key")
	}
	if b, err := base64.RawURLEncoding.DecodeString(s); err == nil {
		return b, nil
	}
	if b, err := base64.URLEncoding.DecodeString(s); err == nil {
		return b, nil
	}
	if b, err := base64.RawStdEncoding.DecodeString(s); err == nil {
		return b, nil
	}
	return base64.StdEncoding.DecodeString(s)
}

func ecdsaKeyFromRawScalar(rawPriv []byte) (*ecdsa.PrivateKey, string, error) {
	privECDH, err := ecdh.P256().NewPrivateKey(rawPriv)
	if err != nil {
		return nil, "", err
	}
	pubBytes := privECDH.PublicKey().Bytes()
	if len(pubBytes) != 65 || pubBytes[0] != 0x04 {
		return nil, "", errors.New("unexpected P-256 public key length")
	}
	priv := &ecdsa.PrivateKey{
		PublicKey: ecdsa.PublicKey{
			Curve: elliptic.P256(),
			X:     new(big.Int).SetBytes(pubBytes[1:33]),
			Y:     new(big.Int).SetBytes(pubBytes[33:65]),
		},
		D: new(big.Int).SetBytes(rawPriv),
	}
	return priv, base64.RawURLEncoding.EncodeToString(pubBytes), nil
}

func hkdfExpandBytes(prk, info []byte, n int) ([]byte, error) {
	out := make([]byte, n)
	if _, err := io.ReadFull(hkdf.Expand(sha256.New, prk, info), out); err != nil {
		return nil, err
	}
	return out, nil
}

// encryptWebPush encrypts plaintext per RFC 8291 (aes128gcm content-encoding).
func encryptWebPush(uaPubB64, authB64 string, plaintext []byte) ([]byte, error) {
	if len(plaintext) > maxPushPayloadBytes {
		plaintext = plaintext[:maxPushPayloadBytes]
	}
	uaPubBytes, err := decodeBase64Flexible(uaPubB64)
	if err != nil {
		return nil, err
	}
	uaPub, err := ecdh.P256().NewPublicKey(uaPubBytes)
	if err != nil {
		return nil, err
	}
	authSecret, err := decodeBase64Flexible(authB64)
	if err != nil || len(authSecret) != 16 {
		return nil, errors.New("invalid push auth secret")
	}

	asPriv, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	asPubBytes := asPriv.PublicKey().Bytes()
	sharedSecret, err := asPriv.ECDH(uaPub)
	if err != nil {
		return nil, err
	}

	prkKey := hkdf.Extract(sha256.New, sharedSecret, authSecret)
	ikmInfo := make([]byte, 0, len("WebPush: info\x00")+65+65)
	ikmInfo = append(ikmInfo, []byte("WebPush: info\x00")...)
	ikmInfo = append(ikmInfo, uaPubBytes...)
	ikmInfo = append(ikmInfo, asPubBytes...)
	ikm, err := hkdfExpandBytes(prkKey, ikmInfo, 32)
	if err != nil {
		return nil, err
	}

	salt := make([]byte, 16)
	if _, err := io.ReadFull(rand.Reader, salt); err != nil {
		return nil, err
	}
	prk := hkdf.Extract(sha256.New, ikm, salt)
	cek, err := hkdfExpandBytes(prk, []byte("Content-Encoding: aes128gcm\x00"), 16)
	if err != nil {
		return nil, err
	}
	nonce, err := hkdfExpandBytes(prk, []byte("Content-Encoding: nonce\x00"), 12)
	if err != nil {
		return nil, err
	}

	record := make([]byte, len(plaintext)+1)
	copy(record, plaintext)
	record[len(plaintext)] = 0x02

	block, err := aes.NewCipher(cek)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	ciphertext := gcm.Seal(nil, nonce, record, nil)

	out := make([]byte, 0, 21+len(asPubBytes)+len(ciphertext))
	out = append(out, salt...)
	var rsBuf [4]byte
	binary.BigEndian.PutUint32(rsBuf[:], 4096)
	out = append(out, rsBuf[:]...)
	out = append(out, byte(len(asPubBytes)))
	out = append(out, asPubBytes...)
	out = append(out, ciphertext...)
	return out, nil
}

func buildVAPIDJWT(priv *ecdsa.PrivateKey, endpoint string) (string, error) {
	u, err := url.Parse(endpoint)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return "", errors.New("invalid push endpoint URL")
	}
	aud := u.Scheme + "://" + u.Host
	hdrJSON := `{"typ":"JWT","alg":"ES256"}`
	claimsBytes, err := json.Marshal(map[string]any{
		"aud": aud,
		"exp": time.Now().Add(12 * time.Hour).Unix(),
		"sub": "mailto:notifications@example.com",
	})
	if err != nil {
		return "", err
	}
	signingInput := base64.RawURLEncoding.EncodeToString([]byte(hdrJSON)) + "." + base64.RawURLEncoding.EncodeToString(claimsBytes)
	digest := sha256.Sum256([]byte(signingInput))
	r, s, err := ecdsa.Sign(rand.Reader, priv, digest[:])
	if err != nil {
		return "", err
	}
	var sig [64]byte
	r.FillBytes(sig[0:32])
	s.FillBytes(sig[32:64])
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(sig[:]), nil
}
