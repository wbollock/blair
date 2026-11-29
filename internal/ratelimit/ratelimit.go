// Package ratelimit provides in-memory token buckets keyed by string.
package ratelimit

import (
	"sync"
	"time"

	"golang.org/x/time/rate"
)

// Limiter is a set of token buckets, one per key. It starts no goroutine: idle buckets are swept
// inside Allow, at most once every ten minutes.
type Limiter struct {
	mu        sync.Mutex
	every     rate.Limit
	burst     int
	buckets   map[string]*bucket
	lastSweep time.Time
}

type bucket struct {
	l    *rate.Limiter
	seen time.Time
}

const sweepEvery = 10 * time.Minute

// New allows n events per period per key, with a burst of n.
func New(per time.Duration, n int) *Limiter {
	return &Limiter{every: rate.Every(per / time.Duration(n)), burst: n, buckets: map[string]*bucket{}, lastSweep: time.Now()}
}

// Allow consumes a token for key and returns the wait until the next one when refused.
func (l *Limiter) Allow(key string) (bool, time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	if now.Sub(l.lastSweep) > sweepEvery {
		for k, b := range l.buckets {
			if now.Sub(b.seen) > time.Hour {
				delete(l.buckets, k)
			}
		}
		l.lastSweep = now
	}
	b, ok := l.buckets[key]
	if !ok {
		b = &bucket{l: rate.NewLimiter(l.every, l.burst)}
		l.buckets[key] = b
	}
	b.seen = now
	res := b.l.Reserve()
	if d := res.Delay(); d > 0 {
		res.Cancel()
		return false, d
	}
	return true, 0
}
