package sharegw

import (
	"net/http"

	"github.com/gorilla/websocket"
)

// Default listener ports and bounded in-memory limits for the Share Gateway.
const (
	DefaultChatPort          = 42999
	DefaultFullPort          = 43000
	DefaultServerPort        = 43001
	maxHistoryEntries        = 200
	maxGuestSessionsPerShare = 64
	maxSessionsPerShare      = 200
	maxServerSessions        = 100
	maxBufferedUpstreamSize  = 16 << 20
	maxRPCBodyBytes          = 16 << 20
)

// Config governs fail-closed Share Gateway defaults and optional Server Mode config.
type Config struct {
	AllowShare       bool   `json:"allowShare"`
	TrustProxy       bool   `json:"trustProxy"`
	AllowFiles       bool   `json:"allowFiles"`
	Enabled          bool   `json:"enabled"`
	Username         string `json:"username"`
	PasswordSalt     string `json:"passwordSalt,omitempty"`
	PasswordHash     string `json:"passwordHash,omitempty"`
	Domain           string `json:"domain"`
	BindIP           string `json:"bindIp"`
	Port             int    `json:"port"`
	TTLMinutes       int    `json:"ttlMinutes"`
	StrictDomainOnly bool   `json:"strictDomainOnly"`
	LockFirstDevice  bool   `json:"lockFirstDevice"`
	UpdatedAt        int64  `json:"updatedAt"`
}

// DefaultConfig returns fail-closed defaults tuned for Nginx reverse-proxy deployments
// (allowShare=false, allowFiles=false, bindIp=127.0.0.1, trustProxy=true).
func DefaultConfig() Config {
	return Config{
		AllowShare: false,
		TrustProxy: true,
		AllowFiles: false,
		Username:   "admin",
		BindIP:     "127.0.0.1",
		Port:       DefaultServerPort,
		TTLMinutes: 720,
	}
}

// ModePorts configures distinct TCP ports for single-chat, full-access, and server modes.
type ModePorts struct {
	Chat   int `json:"chat"`
	Full   int `json:"full"`
	Server int `json:"server"`
}

// LANInterface describes a discovered local IPv4 interface candidate for LAN sharing.
type LANInterface struct {
	IP       string `json:"ip"`
	Iface    string `json:"iface"`
	Kind     string `json:"kind"`
	Priority int    `json:"priority"`
	Label    string `json:"label"`
}

// URLCandidate pairs a share URL with its host network interface metadata.
type URLCandidate struct {
	IP    string `json:"ip"`
	Iface string `json:"iface"`
	Label string `json:"label"`
	URL   string `json:"url"`
}

// ConnectionInfo summarizes an active or recent guest/server browser connection.
type ConnectionInfo struct {
	SessionKey  string `json:"sessionKey,omitempty"`
	Username    string `json:"username,omitempty"`
	IP          string `json:"ip"`
	BoundIP     string `json:"boundIp,omitempty"`
	UA          string `json:"ua,omitempty"`
	IsConnected bool   `json:"isConnected"`
	LiveWSCount int    `json:"liveWsCount"`
	LastSeenAt  int64  `json:"lastSeenAt,omitempty"`
	CreatedAt   int64  `json:"createdAt,omitempty"`
}

// GuestSession tracks an authenticated share guest with bounded FIFO retention.
type GuestSession struct {
	ID              string `json:"id"`
	CreatedAt       int64  `json:"createdAt"`
	LastSeen        int64  `json:"lastSeen"`
	HTTPActiveUntil int64  `json:"httpActiveUntil,omitempty"`
	ClientIP        string `json:"clientIp,omitempty"`
	UA              string `json:"ua,omitempty"`
	UAHash          string `json:"uaHash,omitempty"`
	LiveWS          int    `json:"liveWs,omitempty"`
}

// ShareEntry holds one active shared conversation or full-access link.
type ShareEntry struct {
	Token          string           `json:"token"`
	TokenHint      string           `json:"tokenHint,omitempty"`
	TokenRedacted  bool             `json:"tokenRedacted,omitempty"`
	Scope          string           `json:"scope"`
	ConversationID string           `json:"conversationId"`
	CascadeID      string           `json:"cascadeId"`
	Title          string           `json:"title"`
	ActiveTitle    string           `json:"activeTitle,omitempty"`
	PasswordHash   string           `json:"passwordHash,omitempty"`
	Mode           string           `json:"mode"`
	Interactive    bool             `json:"interactive"`
	AllowFiles     bool             `json:"allowFiles"`
	AllowFileWrite bool             `json:"allowFileWrite"`
	AllowCommands  bool             `json:"allowCommands"`
	AllowShare     bool             `json:"allowShare"`
	AccountEmail   string           `json:"accountEmail,omitempty"`
	LANIP          string           `json:"lanIp,omitempty"`
	UseDomain      bool             `json:"useDomain"`
	DomainURL      string           `json:"domainUrl,omitempty"`
	AllNetworks    bool             `json:"allNetworks"`
	Port           int              `json:"port"`
	URL            string           `json:"url"`
	URLs           []URLCandidate   `json:"urls,omitempty"`
	MaxViewers     int              `json:"maxViewers"`
	OneTime        bool             `json:"oneTime"`
	EntryConsumed  bool             `json:"entryConsumed"`
	ConsumedAt     int64            `json:"consumedAt,omitempty"`
	BoundIP        string           `json:"boundIp,omitempty"`
	BoundUAHash    string           `json:"boundUaHash,omitempty"`
	CreatedAt      int64            `json:"createdAt"`
	ExpiresAt      int64            `json:"expiresAt"`
	Revoked        bool             `json:"revoked,omitempty"`
	Viewers        int              `json:"viewers"`
	ActiveSessions int              `json:"activeSessions"`
	IsConnected    bool             `json:"isConnected"`
	LiveWSCount    int              `json:"liveWsCount"`
	ConnectedIPs   []string         `json:"connectedIps"`
	Connections    []ConnectionInfo `json:"connections,omitempty"`
	LastIP         string           `json:"lastIp,omitempty"`
	LastSeenAt     int64            `json:"lastSeenAt,omitempty"`
}

// CreateShareInput specifies parameters for minting a new share link.
type CreateShareInput struct {
	ConversationID  string `json:"conversationId"`
	CascadeID       string `json:"cascadeId"`
	Scope           string `json:"scope"`
	Title           string `json:"title"`
	Password        string `json:"password,omitempty"`
	Mode            string `json:"mode,omitempty"`
	Interactive     bool   `json:"interactive"`
	AllowFiles      *bool  `json:"allowFiles,omitempty"`
	AllowFileWrite  bool   `json:"allowFileWrite"`
	AllowCommands   bool   `json:"allowCommands"`
	AllowShare      bool   `json:"allowShare"`
	AccountEmail    string `json:"accountEmail,omitempty"`
	LANIP           string `json:"lanIp,omitempty"`
	UseDomain       bool   `json:"useDomain"`
	Port            int    `json:"port,omitempty"`
	TTLMinutes      *int   `json:"ttlMinutes,omitempty"`
	MaxViewers      int    `json:"maxViewers,omitempty"`
	LockFirstDevice bool   `json:"lockFirstDevice,omitempty"`
	OneTime         bool   `json:"oneTime,omitempty"`
}

// UpdateShareInput mutates permissions on an existing share link.
type UpdateShareInput struct {
	Token          string  `json:"token"`
	Mode           string  `json:"mode,omitempty"`
	AllowFiles     *bool   `json:"allowFiles,omitempty"`
	AllowFileWrite *bool   `json:"allowFileWrite,omitempty"`
	AllowCommands  *bool   `json:"allowCommands,omitempty"`
	AllowShare     *bool   `json:"allowShare,omitempty"`
	AccountEmail   *string `json:"accountEmail,omitempty"`
	OneTime        *bool   `json:"oneTime,omitempty"`
	ResetLock      bool    `json:"resetLock,omitempty"`
	MaxViewers     *int    `json:"maxViewers,omitempty"`
}

// ShareHistoryEvent logs creation, connection, expiration, or revocation events.
type ShareHistoryEvent struct {
	TS         int64  `json:"ts"`
	Type       string `json:"type"`
	TargetType string `json:"targetType"`
	Scope      string `json:"scope"`
	TokenHint  string `json:"tokenHint,omitempty"`
	TokenHash  string `json:"tokenHash,omitempty"`
	SessionKey string `json:"sessionKey,omitempty"`
	CascadeID  string `json:"cascadeId,omitempty"`
	Title      string `json:"title,omitempty"`
	Username   string `json:"username,omitempty"`
	IP         string `json:"ip,omitempty"`
	UA         string `json:"ua,omitempty"`
	ExpiresAt  int64  `json:"expiresAt,omitempty"`
	Details    string `json:"details,omitempty"`
}

// ServerSessionInfo tracks one authenticated Server Mode browser session.
type ServerSessionInfo struct {
	ID              string `json:"id"`
	SessionKey      string `json:"sessionKey"`
	Username        string `json:"username"`
	BoundIP         string `json:"boundIp,omitempty"`
	UA              string `json:"ua,omitempty"`
	UAHash          string `json:"uaHash,omitempty"`
	LastIP          string `json:"lastIp,omitempty"`
	LastSeenAt      int64  `json:"lastSeenAt"`
	HTTPActiveUntil int64  `json:"httpActiveUntil,omitempty"`
	CreatedAt       int64  `json:"createdAt"`
	ExpiresAt       int64  `json:"expiresAt"`
}

// ServerConfigView is the UI-safe view of Server Mode configuration.
type ServerConfigView struct {
	Enabled          bool             `json:"enabled"`
	Running          bool             `json:"running"`
	Username         string           `json:"username"`
	HasPassword      bool             `json:"hasPassword"`
	Domain           string           `json:"domain"`
	BindIP           string           `json:"bindIp"`
	Port             int              `json:"port"`
	TTLMinutes       int              `json:"ttlMinutes"`
	TrustProxy       bool             `json:"trustProxy"`
	StrictDomainOnly bool             `json:"strictDomainOnly"`
	LockFirstDevice  bool             `json:"lockFirstDevice"`
	ActiveSessions   int              `json:"activeSessions"`
	BoundIP          string           `json:"boundIp,omitempty"`
	IsConnected      bool             `json:"isConnected"`
	LiveWSCount      int              `json:"liveWsCount"`
	ConnectedIPs     []string         `json:"connectedIps"`
	LastIP           string           `json:"lastIp,omitempty"`
	LastSeenAt       int64            `json:"lastSeenAt,omitempty"`
	Sessions         []ConnectionInfo `json:"sessions"`
	DirectURL        string           `json:"directUrl"`
	PublicURL        string           `json:"publicUrl"`
	URLs             []URLCandidate   `json:"urls"`
	UpdatedAt        int64            `json:"updatedAt"`
}

// LSAuthInfo holds registered Language Server connection details for proxying guest sessions.
type LSAuthInfo struct {
	Port      int    `json:"port"`
	CSRFToken string `json:"csrfToken"`
	PID       int    `json:"pid"`
	UpdatedAt int64  `json:"updatedAt"`
}

// AuthSession describes a validated Share or Server Mode HTTP/WebSocket session.
type AuthSession struct {
	Entry           ShareEntry
	IsServerSession bool
	SessionID       string
	Username        string
}

type liveWSConn struct {
	conn       *websocket.Conn
	shareToken string
	sessionID  string
	isServer   bool
	ip         string
	ua         string
}

// LocalRouterHook wires Share Gateway Full/Server API calls back into DaemonServer cleanly.
type LocalRouterHook struct {
	Handler       http.Handler
	InternalToken string
}
