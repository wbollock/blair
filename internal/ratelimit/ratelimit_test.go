package ratelimit

import (
	"runtime"
	"testing"
	"time"
)

func TestLimiterAllowsABurstThenRefuses(t *testing.T) {
	l := New(time.Minute, 3)
	for i := range 3 {
		if ok, _ := l.Allow("a"); !ok {
			t.Fatalf("event %d refused", i)
		}
	}
	if ok, wait := l.Allow("a"); ok || wait <= 0 {
		t.Fatalf("4th event: ok=%v wait=%v", ok, wait)
	}
	if ok, _ := l.Allow("b"); !ok {
		t.Fatal("keys must not share a bucket")
	}
}

// Limiters start no goroutine of their own, and sweep idle buckets inside Allow.
func TestLimiterStartsNoGoroutineAndSweepsLazily(t *testing.T) {
	before := runtime.NumGoroutine()
	ls := make([]*Limiter, 200)
	for i := range ls {
		ls[i] = New(time.Minute, 5)
	}
	if after := runtime.NumGoroutine(); after > before+2 {
		t.Fatalf("200 limiters grew goroutines from %d to %d", before, after)
	}
	l := ls[0]
	l.Allow("old")
	l.mu.Lock()
	l.buckets["old"].seen = time.Now().Add(-2 * time.Hour)
	l.lastSweep = time.Now().Add(-time.Hour)
	l.mu.Unlock()
	l.Allow("new")
	l.mu.Lock()
	_, stale := l.buckets["old"]
	l.mu.Unlock()
	if stale {
		t.Fatal("an idle bucket was not swept")
	}
}
