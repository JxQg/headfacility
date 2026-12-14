package forward

import (
	"sync"

	"github.com/JxQg/headfacility/core/internal/model"
)

// Budget is shared by all inbound rules on one running node.
type Budget struct {
	mu          sync.Mutex
	ports       model.InboundPortUsage
	udpSessions int
}

// UDP relay buffers belong to sessions, not to ports. Cap them across both address families.
const maxUDPSessions = 1024

func (b *Budget) reservePorts(usage model.InboundPortUsage) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	next := b.ports.Add(usage)
	if err := next.Check(); err != nil {
		return err
	}
	b.ports = next
	return nil
}

func (b *Budget) releasePorts(usage model.InboundPortUsage) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.ports.TCP -= usage.TCP
	b.ports.UDP -= usage.UDP
}

func (b *Budget) acquireUDP() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.udpSessions >= maxUDPSessions {
		return false
	}
	b.udpSessions++
	return true
}

func (b *Budget) releaseUDP() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.udpSessions--
}
