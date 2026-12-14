package model

const Version = "0.1.1"

type NodeState string

const (
	Stopped    NodeState = "stopped"
	Starting   NodeState = "starting"
	NeedsLogin NodeState = "needs_login"
	Running    NodeState = "running"
	Stopping   NodeState = "stopping"
	Error      NodeState = "error"
)

type ProfileUpsertRequest struct {
	Name           string `json:"name"`
	ControlURL     string `json:"controlUrl"`
	Hostname       string `json:"hostname"`
	ProxyMode      string `json:"proxyMode"`
	CustomProxyURL string `json:"customProxyUrl"`
	AutoConnect    bool   `json:"autoConnect"`
}

type StoredProfile struct {
	ProfileUpsertRequest
	ID        string `json:"id"`
	NodeMode  string `json:"nodeMode"`
	CreatedAt string `json:"createdAt"`
	UpdatedAt string `json:"updatedAt"`
}

type Profile struct {
	StoredProfile
	HasState bool `json:"hasState"`
}

type ConnectRequest struct {
	AuthKey string `json:"authKey"`
}

type HTTPOptions struct {
	TargetScheme         string `json:"targetScheme"`
	HostHeaderOverride   string `json:"hostHeaderOverride"`
	PreserveHost         bool   `json:"preserveHost"`
	PassForwardedHeaders bool   `json:"passForwardedHeaders"`
	EnableAccessLog      bool   `json:"enableAccessLog"`
	InsecureSkipVerify   bool   `json:"insecureSkipVerify"`
}

type UDPOptions struct {
	IdleTimeoutSec int `json:"idleTimeoutSec"`
}

type InboundRule struct {
	ID             string       `json:"id"`
	ProfileID      string       `json:"profileId"`
	Name           string       `json:"name"`
	Enabled        bool         `json:"enabled"`
	Protocol       string       `json:"protocol"`
	Protocols      []string     `json:"protocols,omitempty"`
	ListenPort     int          `json:"listenPort"`
	ListenPortEnd  int          `json:"listenPortEnd,omitempty"`
	TargetHost     string       `json:"targetHost"`
	TargetPort     int          `json:"targetPort"`
	TargetPortEnd  int          `json:"targetPortEnd,omitempty"`
	TargetPortSync *bool        `json:"targetPortSync,omitempty"`
	HTTPOptions    *HTTPOptions `json:"httpOptions,omitempty"`
	UDPOptions     *UDPOptions  `json:"udpOptions,omitempty"`
	Note           string       `json:"note"`
	CreatedAt      string       `json:"createdAt"`
	UpdatedAt      string       `json:"updatedAt"`
}

// EffectiveProtocols returns the selected inbound protocols for a rule.
// Legacy single-protocol configs remain valid and expand into a one-element list.
func (r InboundRule) EffectiveProtocols() []string {
	seen := map[string]bool{}
	out := make([]string, 0, 3)
	add := func(v string) {
		switch v {
		case "tcp", "http", "udp":
			if !seen[v] {
				seen[v] = true
				out = append(out, v)
			}
		}
	}
	for _, v := range r.Protocols {
		add(v)
	}
	if len(out) == 0 {
		add(r.Protocol)
	}
	return out
}

func (r InboundRule) HasProtocol(proto string) bool {
	for _, v := range r.EffectiveProtocols() {
		if v == proto {
			return true
		}
	}
	return false
}

func (r InboundRule) UsesUDP() bool  { return r.HasProtocol("udp") }
func (r InboundRule) UsesTCP() bool  { return r.HasProtocol("tcp") || r.HasProtocol("http") }
func (r InboundRule) UsesHTTP() bool { return r.HasProtocol("http") }

func (r InboundRule) PrimaryProtocol() string {
	ps := r.EffectiveProtocols()
	switch {
	case len(ps) == 0:
		return ""
	case len(ps) == 1:
		return ps[0]
	case r.HasProtocol("http") && r.HasProtocol("tcp"):
		return "http"
	case r.HasProtocol("http"):
		return "http"
	case r.HasProtocol("tcp"):
		return "tcp"
	default:
		return ps[0]
	}
}

func (r InboundRule) ListenEnd() int {
	if r.ListenPortEnd > 0 {
		return r.ListenPortEnd
	}
	return r.ListenPort
}

func (r InboundRule) TargetEnd() int {
	if r.TargetPortEnd > 0 {
		return r.TargetPortEnd
	}
	return r.TargetPort
}

func (r InboundRule) TargetSyncEnabled() bool {
	if r.TargetPortSync == nil {
		return true
	}
	return *r.TargetPortSync
}

func (r InboundRule) TargetPortForListen(listenPort int) int {
	if !r.TargetSyncEnabled() {
		if r.TargetPortEnd > 0 && r.TargetPortEnd != r.TargetPort {
			span := r.TargetPortEnd - r.TargetPort
			off := listenPort - r.ListenPort
			if off < 0 {
				off = 0
			}
			if off > span {
				off = span
			}
			return r.TargetPort + off
		}
		return r.TargetPort
	}
	return r.TargetPort + (listenPort - r.ListenPort)
}

type ForwardStatus struct {
	RuleID            string `json:"ruleId"`
	Listening         bool   `json:"listening"`
	LastError         string `json:"lastError"`
	ActiveConnections int    `json:"activeConnections"`
	BytesIn           uint64 `json:"bytesIn"`
	BytesOut          uint64 `json:"bytesOut"`
	RateInBps         uint64 `json:"rateInBps"`
	RateOutBps        uint64 `json:"rateOutBps"`
}

type InboundStatus struct {
	ForwardStatus
	TargetReachable *bool   `json:"targetReachable"`
	LastProbeAt     *string `json:"lastProbeAt"`
}

type OutboundProxyConfig struct {
	Enabled    bool   `json:"enabled"`
	ListenAddr string `json:"listenAddr"`
}

type OutboundForwardRule struct {
	ID            string `json:"id"`
	ProfileID     string `json:"profileId"`
	Name          string `json:"name"`
	Enabled       bool   `json:"enabled"`
	LocalBindAddr string `json:"localBindAddr"`
	RemoteTarget  string `json:"remoteTarget"`
	Protocol      string `json:"protocol"`
	Note          string `json:"note"`
}

type OutboundSnapshot struct {
	Proxy                  OutboundProxyConfig      `json:"proxy"`
	ProxyListening         bool                     `json:"proxyListening"`
	ProxyLastError         string                   `json:"proxyLastError"`
	ProxyActiveConnections int                      `json:"proxyActiveConnections"`
	ProxyBytesIn           uint64                   `json:"proxyBytesIn"`
	ProxyBytesOut          uint64                   `json:"proxyBytesOut"`
	Forwards               []OutboundForwardRule    `json:"forwards"`
	ForwardStatuses        map[string]ForwardStatus `json:"forwardStatuses"`
}

type PeerInfo struct {
	ID           string   `json:"id"`
	Hostname     string   `json:"hostname"`
	DNSName      string   `json:"dnsName"`
	TailscaleIPs []string `json:"tailscaleIps"`
	OS           string   `json:"os"`
	Online       bool     `json:"online"`
	Direct       bool     `json:"direct"`
	Relay        string   `json:"relay"`
	CurAddr      string   `json:"curAddr"`
	RXBytes      int64    `json:"rxBytes"`
	TXBytes      int64    `json:"txBytes"`
	LastSeen     string   `json:"lastSeen"`
}

type ActiveConnection struct {
	ID         string `json:"id"`
	Direction  string `json:"direction"`
	RuleID     string `json:"ruleId"`
	RuleName   string `json:"ruleName"`
	Protocol   string `json:"protocol"`
	PeerAddr   string `json:"peerAddr"`
	TargetAddr string `json:"targetAddr"`
	StartedAt  string `json:"startedAt"`
	BytesIn    uint64 `json:"bytesIn"`
	BytesOut   uint64 `json:"bytesOut"`
}

type LogEntry struct {
	ID        uint64         `json:"id"`
	Timestamp string         `json:"timestamp"`
	Level     string         `json:"level"`
	Category  string         `json:"category"`
	RuleID    string         `json:"ruleId,omitempty"`
	Message   string         `json:"message"`
	Meta      map[string]any `json:"meta,omitempty"`
}

type DERPLatency struct {
	RegionID   int     `json:"regionId"`
	RegionCode string  `json:"regionCode"`
	RegionName string  `json:"regionName"`
	LatencyMS  float64 `json:"latencyMs"`
}

type NetcheckResult struct {
	CheckedAt             string        `json:"checkedAt"`
	UDP                   bool          `json:"udp"`
	IPv4                  bool          `json:"ipv4"`
	IPv6                  bool          `json:"ipv6"`
	MappingVariesByDestIP *bool         `json:"mappingVariesByDestIp"`
	PreferredDERPID       int           `json:"preferredDerpId"`
	PreferredDERPName     string        `json:"preferredDerpName"`
	GlobalV4              string        `json:"globalV4"`
	DERPLatencies         []DERPLatency `json:"derpLatencies"`
}

type AppSettings struct {
	Language          string `json:"language"`
	Theme             string `json:"theme"`
	LaunchAtLogin     bool   `json:"launchAtLogin"`
	StartMinimized    bool   `json:"startMinimized"`
	CloseToTray       bool   `json:"closeToTray"`
	LogRetentionLimit int    `json:"logRetentionLimit"`
}

type NodeStatus struct {
	ActiveProfileID  *string                  `json:"activeProfileId"`
	State            NodeState                `json:"state"`
	LastError        string                   `json:"lastError"`
	LoginURL         string                   `json:"loginUrl"`
	Hostname         string                   `json:"hostname"`
	DNSName          string                   `json:"dnsName"`
	TailscaleIPs     []string                 `json:"tailscaleIps"`
	DERPRegionCode   string                   `json:"derpRegionCode"`
	DERPRegionName   string                   `json:"derpRegionName"`
	DERPLatencyMS    *float64                 `json:"derpLatencyMs"`
	OnlinePeersCount int                      `json:"onlinePeersCount"`
	TotalBytesIn     uint64                   `json:"totalBytesIn"`
	TotalBytesOut    uint64                   `json:"totalBytesOut"`
	TotalRateInBps   uint64                   `json:"totalRateInBps"`
	TotalRateOutBps  uint64                   `json:"totalRateOutBps"`
	InboundStatuses  map[string]InboundStatus `json:"inboundStatuses"`
	Outbound         OutboundSnapshot         `json:"outbound"`
	UptimeSec        int64                    `json:"uptimeSec"`
}

type MihomoSnippetResponse struct {
	ControlDomain     string `json:"controlDomain"`
	YAMLRules         string `json:"yamlRules"`
	JSOverrideSnippet string `json:"jsOverrideSnippet"`
}

type ConfigExportBundle struct {
	SchemaVersion          int                            `json:"schemaVersion"`
	ExportedAt             string                         `json:"exportedAt"`
	Settings               AppSettings                    `json:"settings"`
	Profiles               []StoredProfile                `json:"profiles"`
	Inbounds               []InboundRule                  `json:"inbounds"`
	OutboundProxyByProfile map[string]OutboundProxyConfig `json:"outboundProxyByProfile"`
	OutboundForwards       []OutboundForwardRule          `json:"outboundForwards"`
}

type LoginEvent struct {
	ProfileID string `json:"profileId"`
	URL       string `json:"url"`
}

type ProbeResult struct {
	Reachable bool    `json:"reachable"`
	LatencyMS float64 `json:"latencyMs"`
	Error     string  `json:"error"`
}

type APIError struct {
	Status  int    `json:"-"`
	Code    string `json:"code"`
	Message string `json:"message"`
}

func (e *APIError) Error() string { return e.Message }
