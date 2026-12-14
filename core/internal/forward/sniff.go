package forward

import (
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const (
	sniffTimeout = 2 * time.Second
	sniffLimit   = 8 << 10
)

func sniffHTTPRequest(c net.Conn) (prefix []byte, isHTTP bool, err error) {
	if err := c.SetReadDeadline(time.Now().Add(sniffTimeout)); err != nil {
		return nil, false, err
	}
	defer func() {
		if clearErr := c.SetReadDeadline(time.Time{}); err == nil {
			err = clearErr
		}
	}()

	var chunk [256]byte
	var spaces, fieldStart int
	for len(prefix) < sniffLimit {
		offset := len(prefix)
		n, readErr := c.Read(chunk[:min(len(chunk), sniffLimit-offset)])
		prefix = append(prefix, chunk[:n]...)
		for j, b := range chunk[:n] {
			i := offset + j
			switch {
			case spaces < 2 && b == ' ':
				if i == fieldStart {
					return prefix, false, nil
				}
				spaces++
				fieldStart = i + 1
			case spaces == 0:
				if !methodTokenByte(b) {
					return prefix, false, nil
				}
			case spaces == 1:
				if b <= ' ' || b == 0x7f {
					return prefix, false, nil
				}
			default:
				version := string(prefix[fieldStart : i+1])
				switch version {
				case "HTTP/1.0\r\n", "HTTP/1.1\r\n", "HTTP/1.0\n", "HTTP/1.1\n":
					return prefix, httpRequestTarget(string(prefix[:fieldStart-1])), nil
				}
				if !strings.HasPrefix("HTTP/1.0\r\n", version) && !strings.HasPrefix("HTTP/1.1\r\n", version) {
					return prefix, false, nil
				}
			}
		}
		if readErr != nil {
			var timeout net.Error
			if errors.Is(readErr, io.EOF) || (errors.As(readErr, &timeout) && timeout.Timeout()) {
				// An idle or half-closed client can still receive data from a server-first protocol.
				return prefix, false, nil
			}
			return prefix, false, readErr
		}
	}
	return prefix, false, nil
}

func methodTokenByte(b byte) bool {
	return b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= '0' && b <= '9' ||
		strings.IndexByte("!#$%&'*+-.^_`|~", b) >= 0
}

func httpRequestTarget(methodAndTarget string) bool {
	method, target, _ := strings.Cut(methodAndTarget, " ")
	if method == http.MethodConnect && !strings.HasPrefix(target, "/") {
		target = "http://" + target // net/http parses CONNECT authority form as a host.
	}
	_, err := url.ParseRequestURI(target)
	return err == nil
}
