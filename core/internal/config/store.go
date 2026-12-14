package config

import (
	"encoding/json"
	"errors"
	"io/fs"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/JxQg/headfacility/core/internal/model"
)

const DefaultProxyAddr = "127.0.0.1:10808"

func Now() string { return time.Now().UTC().Format(time.RFC3339Nano) }

func defaults() model.ConfigExportBundle {
	return model.ConfigExportBundle{
		SchemaVersion: 1,
		Settings:      model.AppSettings{Language: "zh-CN", Theme: "system", CloseToTray: true, LogRetentionLimit: 2000},
		Profiles:      []model.StoredProfile{}, Inbounds: []model.InboundRule{}, OutboundForwards: []model.OutboundForwardRule{},
		OutboundProxyByProfile: map[string]model.OutboundProxyConfig{},
	}
}

type Store struct {
	mu   sync.RWMutex
	dir  string
	data model.ConfigExportBundle
}

func Open(dir string) (*Store, error) {
	dir, err := filepath.Abs(dir)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	s := &Store{dir: dir, data: defaults()}
	if raw, err := os.ReadFile(filepath.Join(dir, "config.json")); err == nil {
		if json.Unmarshal(raw, &s.data) != nil {
			return nil, errors.New("invalid config.json")
		}
		if err := Validate(&s.data); err != nil {
			return nil, err
		}
	} else if !errors.Is(err, fs.ErrNotExist) {
		return nil, err
	}
	return s, nil
}

func clone(data model.ConfigExportBundle) model.ConfigExportBundle {
	profiles := append([]model.StoredProfile{}, data.Profiles...)
	inbounds := append([]model.InboundRule{}, data.Inbounds...)
	for i := range inbounds {
		if opt := inbounds[i].HTTPOptions; opt != nil {
			v := *opt
			inbounds[i].HTTPOptions = &v
		}
		if opt := inbounds[i].UDPOptions; opt != nil {
			v := *opt
			inbounds[i].UDPOptions = &v
		}
		if sync := inbounds[i].TargetPortSync; sync != nil {
			v := *sync
			inbounds[i].TargetPortSync = &v
		}
		if len(inbounds[i].Protocols) > 0 {
			inbounds[i].Protocols = append([]string{}, inbounds[i].Protocols...)
		}
	}
	proxies := make(map[string]model.OutboundProxyConfig, len(data.OutboundProxyByProfile))
	for k, v := range data.OutboundProxyByProfile {
		proxies[k] = v
	}
	data.Profiles, data.Inbounds, data.OutboundProxyByProfile = profiles, inbounds, proxies
	data.OutboundForwards = append([]model.OutboundForwardRule{}, data.OutboundForwards...)
	return data
}

func (s *Store) Snapshot() model.ConfigExportBundle {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return clone(s.data)
}

func (s *Store) Update(fn func(*model.ConfigExportBundle) error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := clone(s.data)
	if err := fn(&next); err != nil {
		return err
	}
	if err := Validate(&next); err != nil {
		return err
	}
	next.ExportedAt = ""
	if err := s.write(next); err != nil {
		return &model.APIError{Status: 500, Code: "CONFIG_WRITE_FAILED", Message: "Could not save configuration"}
	}
	s.data = clone(next)
	return nil
}

func (s *Store) write(next model.ConfigExportBundle) error {
	f, err := os.CreateTemp(s.dir, ".config-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	enc := json.NewEncoder(f)
	enc.SetIndent("", "  ")
	err = enc.Encode(next)
	if err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return replaceFile(f.Name(), filepath.Join(s.dir, "config.json"))
}

func (s *Store) Export() model.ConfigExportBundle {
	d := s.Snapshot()
	d.ExportedAt = Now()
	for i := range d.Profiles {
		p := &d.Profiles[i]
		if u, err := url.Parse(p.CustomProxyURL); err == nil {
			u.User = nil
			p.CustomProxyURL = u.String()
		}
	}
	return d
}

func (s *Store) StateDir(id string, create bool) (string, error) {
	if !validID(id) {
		return "", invalid("Invalid profile ID")
	}
	base := filepath.Join(s.dir, "states")
	dir := filepath.Join(base, id)
	for _, path := range []string{base, dir} {
		if create {
			if err := os.Mkdir(path, 0700); err != nil && !errors.Is(err, fs.ErrExist) {
				return "", err
			}
		}
		fi, err := os.Lstat(path)
		if errors.Is(err, fs.ErrNotExist) && !create {
			return dir, nil
		}
		if err != nil {
			return "", err
		}
		if !fi.IsDir() || fi.Mode().Type() != fs.ModeDir {
			return "", errors.New("state path is not a regular directory")
		}
	}
	return dir, nil
}

func (s *Store) ResetState(id string) error {
	if _, err := s.StateDir(id, false); err != nil {
		return err
	}
	r, err := os.OpenRoot(s.dir)
	if err != nil {
		return err
	}
	defer r.Close()
	return r.RemoveAll(filepath.Join("states", id))
}

func (s *Store) Profile(p model.StoredProfile) model.Profile {
	dir, err := s.StateDir(p.ID, false)
	var exists bool
	if err == nil {
		fi, err := os.Lstat(filepath.Join(dir, "tailscaled.state"))
		exists = err == nil && fi.Mode().IsRegular()
	}
	return model.Profile{StoredProfile: p, HasState: exists}
}

func invalid(message string) error {
	return &model.APIError{Status: 400, Code: "INVALID_REQUEST", Message: message}
}

func NotFound(what string) error {
	return &model.APIError{Status: 404, Code: "NOT_FOUND", Message: what + " not found"}
}

var idPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,79}$`)
var reservedID = regexp.MustCompile(`^(con|prn|aux|nul|com[0-9]|lpt[0-9])$`)
var hostPattern = regexp.MustCompile(`^[A-Za-z0-9_.-]+$`)

func validID(v string) bool { return idPattern.MatchString(v) && !reservedID.MatchString(v) }

func validHost(host string) bool {
	return net.ParseIP(host) != nil || (len(host) <= 253 && hostPattern.MatchString(host))
}
func portOK(n int) bool { return n >= 1 && n <= 65535 }

func optionalPortOK(raw string) bool {
	if raw == "" {
		return true
	}
	n, err := strconv.Atoi(raw)
	return err == nil && portOK(n)
}

type portRange struct {
	start, end int
	name       string
}

func endpoint(s string, loopback bool) bool {
	h, p, err := net.SplitHostPort(s)
	if err != nil {
		return false
	}
	n, err := strconv.Atoi(p)
	if err != nil || !portOK(n) {
		return false
	}
	if loopback {
		return strings.EqualFold(h, "localhost") || net.ParseIP(h).IsLoopback()
	}
	return validHost(h)
}

func ProfileIndex(d *model.ConfigExportBundle, id string) int {
	for i := range d.Profiles {
		if d.Profiles[i].ID == id {
			return i
		}
	}
	return -1
}

func Proxy(d model.ConfigExportBundle, id string) model.OutboundProxyConfig {
	p := d.OutboundProxyByProfile[id]
	if p.ListenAddr == "" {
		p.ListenAddr = DefaultProxyAddr
	}
	return p
}

func Validate(d *model.ConfigExportBundle) error {
	if d.SchemaVersion != 1 {
		return invalid("Unsupported configuration schemaVersion")
	}
	if d.Profiles == nil {
		d.Profiles = []model.StoredProfile{}
	}
	if d.Inbounds == nil {
		d.Inbounds = []model.InboundRule{}
	}
	if d.OutboundForwards == nil {
		d.OutboundForwards = []model.OutboundForwardRule{}
	}
	if d.OutboundProxyByProfile == nil {
		d.OutboundProxyByProfile = map[string]model.OutboundProxyConfig{}
	}
	s := &d.Settings
	if s.Language == "" {
		s.Language = "zh-CN"
	}
	if s.Theme == "" {
		s.Theme = "system"
	}
	if s.LogRetentionLimit == 0 {
		s.LogRetentionLimit = 2000
	}
	if (s.Language != "zh-CN" && s.Language != "en-US") || (s.Theme != "system" && s.Theme != "light" && s.Theme != "dark") || s.LogRetentionLimit < 1 || s.LogRetentionLimit > 100000 {
		return invalid("Invalid application settings")
	}
	profiles := map[string]bool{}
	for i := range d.Profiles {
		p := &d.Profiles[i]
		if !validID(p.ID) || profiles[p.ID] || strings.TrimSpace(p.Name) == "" || !validHost(p.Hostname) {
			return invalid("Invalid profile ID, name, or hostname")
		}
		profiles[p.ID] = true
		if p.NodeMode == "" {
			p.NodeMode = "single"
		}
		if p.ProxyMode == "" {
			p.ProxyMode = "direct"
		}
		if p.NodeMode != "single" || (p.ProxyMode != "direct" && p.ProxyMode != "custom") {
			return invalid("Invalid nodeMode or proxyMode")
		}
		if p.ControlURL != "" {
			u, err := url.Parse(p.ControlURL)
			if err != nil || (u.Scheme != "http" && u.Scheme != "https") || !validHost(u.Hostname()) || !optionalPortOK(u.Port()) || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
				return invalid("Invalid controlUrl")
			}
		}
		if p.ProxyMode == "direct" {
			p.CustomProxyURL = ""
		} else {
			u, err := url.Parse(p.CustomProxyURL)
			if err != nil || (u.Scheme != "http" && u.Scheme != "https") || !validHost(u.Hostname()) || !optionalPortOK(u.Port()) || (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" {
				return invalid("customProxyUrl must be an HTTP(S) proxy URL")
			}
		}
		if err := dates(&p.CreatedAt, &p.UpdatedAt); err != nil {
			return err
		}
	}
	seen := map[string]bool{}
	tcpRanges := map[string][]portRange{}
	udpRanges := map[string][]portRange{}
	portUsage := map[string]model.InboundPortUsage{}
	for i := range d.Inbounds {
		r := &d.Inbounds[i]
		if !validID(r.ID) || seen[r.ID] || !profiles[r.ProfileID] || strings.TrimSpace(r.Name) == "" || !validHost(r.TargetHost) {
			return invalid("Invalid inbound rule")
		}
		seen[r.ID] = true
		protocols := normalizeInboundProtocols(r)
		if len(protocols) == 0 {
			return invalid("Invalid inbound protocol")
		}
		r.Protocols = protocols
		r.Protocol = r.PrimaryProtocol()
		if err := normalizeInboundPorts(r); err != nil {
			return err
		}
		if r.UsesHTTP() {
			if r.HTTPOptions == nil {
				r.HTTPOptions = &model.HTTPOptions{PassForwardedHeaders: true}
			}
			if r.HTTPOptions.TargetScheme == "" {
				r.HTTPOptions.TargetScheme = "http"
			}
			if r.HTTPOptions.TargetScheme != "http" && r.HTTPOptions.TargetScheme != "https" || strings.ContainsAny(r.HTTPOptions.HostHeaderOverride, "\r\n\t /") {
				return invalid("Invalid HTTP rule options")
			}
		} else {
			r.HTTPOptions = nil
		}
		if r.UsesUDP() {
			if r.UDPOptions == nil {
				r.UDPOptions = &model.UDPOptions{}
			}
			if r.UDPOptions.IdleTimeoutSec == 0 {
				r.UDPOptions.IdleTimeoutSec = 60
			}
			if r.UDPOptions.IdleTimeoutSec < 1 || r.UDPOptions.IdleTimeoutSec > 86400 {
				return invalid("Invalid UDP idle timeout")
			}
		} else {
			r.UDPOptions = nil
		}
		if err := dates(&r.CreatedAt, &r.UpdatedAt); err != nil {
			return err
		}
		if r.Enabled {
			if r.UsesTCP() {
				if err := registerPortRange(tcpRanges, r.ProfileID, r.ListenPort, r.ListenEnd(), r.Name, "TCP/HTTP"); err != nil {
					return err
				}
			}
			if r.UsesUDP() {
				if err := registerPortRange(udpRanges, r.ProfileID, r.ListenPort, r.ListenEnd(), r.Name, "UDP"); err != nil {
					return err
				}
			}
			usage := portUsage[r.ProfileID].Add(r.PortUsage())
			if err := usage.Check(); err != nil {
				return invalid(err.Error())
			}
			portUsage[r.ProfileID] = usage
		}
	}
	binds := map[string]bool{}
	bindKey := func(id, endpoint string) string {
		h, p, _ := net.SplitHostPort(endpoint)
		if ip := net.ParseIP(h); ip != nil {
			h = ip.String()
		}
		if strings.EqualFold(h, "localhost") {
			h = "127.0.0.1"
		}
		n, _ := strconv.Atoi(p)
		return id + "/" + net.JoinHostPort(h, strconv.Itoa(n))
	}
	for id, p := range d.OutboundProxyByProfile {
		if p.ListenAddr == "" {
			p.ListenAddr = DefaultProxyAddr
			d.OutboundProxyByProfile[id] = p
		}
		if !profiles[id] || !endpoint(p.ListenAddr, true) {
			return invalid("Proxy must bind to a loopback address and valid port")
		}
		if p.Enabled {
			binds[bindKey(id, p.ListenAddr)] = true
		}
	}
	seen = map[string]bool{}
	for i := range d.OutboundForwards {
		r := &d.OutboundForwards[i]
		if r.Protocol == "" {
			r.Protocol = "tcp"
		}
		if !validID(r.ID) || seen[r.ID] || !profiles[r.ProfileID] || strings.TrimSpace(r.Name) == "" || r.Protocol != "tcp" || !endpoint(r.LocalBindAddr, true) || !endpoint(r.RemoteTarget, false) {
			return invalid("Invalid outbound forward; localBindAddr must be loopback")
		}
		seen[r.ID] = true
		if r.Enabled {
			key := bindKey(r.ProfileID, r.LocalBindAddr)
			if binds[key] {
				return &model.APIError{Status: 409, Code: "PORT_CONFLICT", Message: "Local address is already assigned to an outbound rule"}
			}
			binds[key] = true
		}
	}
	return nil
}

func dates(created, updated *string) error {
	if *created == "" {
		*created = Now()
	}
	if *updated == "" {
		*updated = *created
	}
	for _, v := range []string{*created, *updated} {
		if _, err := time.Parse(time.RFC3339, v); err != nil {
			return invalid("Timestamps must use RFC3339")
		}
	}
	return nil
}

func normalizeInboundProtocols(r *model.InboundRule) []string {
	input := r.Protocols
	if input == nil {
		input = []string{r.Protocol}
	}
	seen := map[string]bool{}
	out := make([]string, 0, 3)
	for _, v := range input {
		v = strings.ToLower(strings.TrimSpace(v))
		switch v {
		case "tcp", "http", "udp":
			if !seen[v] {
				seen[v] = true
				out = append(out, v)
			}
		default:
			return nil
		}
	}
	return out
}

func normalizeInboundPorts(r *model.InboundRule) error {
	if !portOK(r.ListenPort) || !portOK(r.TargetPort) {
		return invalid("Invalid inbound rule")
	}
	if r.ListenPortEnd == 0 {
		r.ListenPortEnd = r.ListenPort
	}
	if !portOK(r.ListenPortEnd) || r.ListenPortEnd < r.ListenPort {
		return invalid("Invalid listen port range")
	}
	syncPorts := r.TargetSyncEnabled()
	if r.TargetPortSync == nil {
		r.TargetPortSync = &syncPorts
	}
	span := r.ListenPortEnd - r.ListenPort
	if syncPorts {
		end := r.TargetPort + span
		if !portOK(end) {
			return invalid("Synced target port range exceeds 65535")
		}
		r.TargetPortEnd = end
	} else {
		if r.TargetPortEnd == 0 {
			r.TargetPortEnd = r.TargetPort
		}
		if !portOK(r.TargetPortEnd) || r.TargetPortEnd < r.TargetPort {
			return invalid("Invalid target port range")
		}
		if r.TargetPortEnd != r.TargetPort && r.TargetPortEnd-r.TargetPort != span {
			return invalid("Manual target must be a single port or match the listen range length")
		}
	}
	return nil
}

func registerPortRange(byProfile map[string][]portRange, profileID string, start, end int, name, transport string) error {
	for _, other := range byProfile[profileID] {
		overlapStart := start
		if other.start > overlapStart {
			overlapStart = other.start
		}
		overlapEnd := end
		if other.end < overlapEnd {
			overlapEnd = other.end
		}
		if overlapStart <= overlapEnd {
			msg := transport + " port "
			if overlapStart == overlapEnd {
				msg += strconv.Itoa(overlapStart)
			} else {
				msg += strconv.Itoa(overlapStart) + "-" + strconv.Itoa(overlapEnd)
			}
			return &model.APIError{Status: 409, Code: "PORT_CONFLICT", Message: msg + " is already in use by rule '" + other.name + "'"}
		}
	}
	byProfile[profileID] = append(byProfile[profileID], portRange{start: start, end: end, name: name})
	return nil
}
