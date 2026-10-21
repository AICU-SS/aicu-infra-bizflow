package id

import (
	"regexp"
	"testing"
	"time"
)

func TestSnowflake_NextIDUnique(t *testing.T) {
	s := NewSnowflake(1)
	seen := make(map[int64]struct{}, 10000)
	for i := 0; i < 10000; i++ {
		v := s.NextID()
		if _, dup := seen[v]; dup {
			t.Fatalf("duplicate snowflake id at i=%d: %d", i, v)
		}
		seen[v] = struct{}{}
	}
}

func TestSnowflake_NextIDMonotonic(t *testing.T) {
	s := NewSnowflake(3)
	prev := s.NextID()
	for i := 0; i < 1000; i++ {
		cur := s.NextID()
		if cur <= prev {
			t.Fatalf("snowflake id not increasing at i=%d: prev=%d cur=%d", i, prev, cur)
		}
		prev = cur
	}
}

func TestSnowflake_NodeIDMasked(t *testing.T) {
	// nodeBits=10 → 合法范围 [0,1023]；越界被静默截断（T10 A2 已记录此行为）
	a := NewSnowflake(1024)
	b := NewSnowflake(0)
	if a.nodeID != b.nodeID {
		t.Fatalf("expect nodeID 1024 masked to 0 (documented behaviour), got %d vs %d", a.nodeID, b.nodeID)
	}
}

func TestSnowflake_DistinctNodes(t *testing.T) {
	// 不同 nodeID 应产生不同 ID 空间
	a, b := NewSnowflake(1), NewSnowflake(2)
	if a.NextID() == b.NextID() {
		t.Fatal("different node ids should not collide on same sequence step")
	}
}

var bfPattern = regexp.MustCompile(`^BF\d{8}\d+$`)

func TestSnowflake_BizFlowIDFormat(t *testing.T) {
	s := NewSnowflake(1)
	got := s.BizFlowID()
	if !bfPattern.MatchString(got) {
		t.Fatalf("biz_flow_id format unexpected: %q", got)
	}
	want := "BF" + time.Now().Format("20060102")
	if got[:len(want)] != want {
		t.Fatalf("biz_flow_id prefix = %q, want %q", got[:len(want)], want)
	}
}

func TestSnowflake_BizFlowIDUnique(t *testing.T) {
	s := NewSnowflake(7)
	seen := make(map[string]struct{}, 5000)
	for i := 0; i < 5000; i++ {
		v := s.BizFlowID()
		if _, dup := seen[v]; dup {
			t.Fatalf("duplicate biz_flow_id at i=%d: %s", i, v)
		}
		seen[v] = struct{}{}
	}
}
