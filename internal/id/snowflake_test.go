package id

import (
	"regexp"
	"testing"
	"time"
)

// mustSnowflake 测试辅助：合法 nodeID 必须构造成功
func mustSnowflake(t *testing.T, nodeID int64) *Snowflake {
	t.Helper()
	s, err := NewSnowflake(nodeID)
	if err != nil {
		t.Fatalf("NewSnowflake(%d) 意外失败: %v", nodeID, err)
	}
	return s
}

func TestSnowflake_NextIDUnique(t *testing.T) {
	s := mustSnowflake(t, 1)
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
	s := mustSnowflake(t, 3)
	prev := s.NextID()
	for i := 0; i < 1000; i++ {
		cur := s.NextID()
		if cur <= prev {
			t.Fatalf("snowflake id not increasing at i=%d: prev=%d cur=%d", i, prev, cur)
		}
		prev = cur
	}
}

// TestSnowflake_NodeIDBounds（T10 A2 修复）：合法边界放行、越界拒绝。
// 修复前越界被静默截断（1024→0），两实例会同 nodeID 碰撞 ID；
// 现启动期 fail-fast。
func TestSnowflake_NodeIDBounds(t *testing.T) {
	// 合法边界：0 与 maxNode 必须成功
	for _, ok := range []int64{0, 1, 512, 1023, maxNode} {
		s, err := NewSnowflake(ok)
		if err != nil {
			t.Errorf("nodeID=%d 应合法，实得 error: %v", ok, err)
			continue
		}
		if s.nodeID != ok {
			t.Errorf("nodeID=%d 应原样保留，实得 %d", ok, s.nodeID)
		}
	}
	// 越界：负数、maxNode+1、以及历史上会被截成 0 的 1024，必须拒绝
	for _, bad := range []int64{-1, -1024, 1024, 2048, 4096, maxNode + 1} {
		s, err := NewSnowflake(bad)
		if err == nil {
			t.Errorf("nodeID=%d 应被拒绝（返回 error），实得 nodeID=%d", bad, s.nodeID)
		}
		if s != nil {
			t.Errorf("nodeID=%d 拒绝时应返回 nil，实得 %+v", bad, s)
		}
	}
}

// TestSnowflake_NodeIDNoSilentMasking（T10 A2 反向验证的锚点）：
// 1024 与 0 不得再收敛到同一 nodeID——修复前它们相等（静默截断），
// 这正是 A2 记录的碰撞根因。
func TestSnowflake_NodeIDNoSilentMasking(t *testing.T) {
	if _, err := NewSnowflake(1024); err == nil {
		t.Fatal("1024 必须被拒绝：修复前它被静默截断为 0，与另一实例的 0 碰撞")
	}
}

func TestSnowflake_DistinctNodes(t *testing.T) {
	// 不同 nodeID 应产生不同 ID 空间
	a, b := mustSnowflake(t, 1), mustSnowflake(t, 2)
	if a.NextID() == b.NextID() {
		t.Fatal("different node ids should not collide on same sequence step")
	}
}

var bfPattern = regexp.MustCompile(`^BF\d{8}\d+$`)

func TestSnowflake_BizFlowIDFormat(t *testing.T) {
	s := mustSnowflake(t, 1)
	got := s.BizFlowID()
	if !bfPattern.MatchString(got) {
		t.Fatalf("biz_flow_id format unexpected: %q", got)
	}
	want := "BF" + time.Now().Format("20060102")
	if got[:len(want)] != want {
		t.Fatalf("biz_flow_id prefix = %q, want %q", got, want)
	}
}

func TestSnowflake_BizFlowIDUnique(t *testing.T) {
	s := mustSnowflake(t, 7)
	seen := make(map[string]struct{}, 5000)
	for i := 0; i < 5000; i++ {
		v := s.BizFlowID()
		if _, dup := seen[v]; dup {
			t.Fatalf("duplicate biz_flow_id at i=%d: %s", i, v)
		}
		seen[v] = struct{}{}
	}
}
