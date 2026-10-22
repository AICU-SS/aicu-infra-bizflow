package id

import (
	"fmt"
	"sync"
	"time"
)

// Snowflake 雪花 ID 生成（nodeID + 毫秒时间戳 + 序列）
// nodeID 来自配置文件 app.node_id，不从环境探测；第五阶段每实例独立
type Snowflake struct {
	mu     sync.Mutex
	nodeID int64
	lastTS int64
	seq    int64
}

const (
	nodeBits = 10
	seqBits  = 12
	maxSeq   = -1 ^ (-1 << seqBits)
	maxNode  = -1 ^ (-1 << nodeBits)
	epoch    = 1704067200000 // 2024-01-01 00:00:00 UTC 毫秒
)

// NewSnowflake 构造雪花生成器。
//
// nodeID 合法范围 [0, maxNode]（nodeBits=10 → [0,1023]）。越界返回 error
// **而非静默截断**（T10 A2）：两个实例分别配 1024 与 0 会被截成同一
// nodeID，同毫秒同序列时产生重复 biz_flow_id——重复 ID 直接冲击幂等
// 红线 #4，且线上无任何提示。故在启动期 fail-fast，拒绝带病上线。
func NewSnowflake(nodeID int64) (*Snowflake, error) {
	if nodeID < 0 || nodeID > maxNode {
		return nil, fmt.Errorf("node_id=%d 越界：合法范围 [0, %d]（nodeBits=%d，雪花 ID 碰撞会破坏幂等）",
			nodeID, maxNode, nodeBits)
	}
	return &Snowflake{nodeID: nodeID}, nil
}

// NextID 纯数字雪花 ID（int64）
func (s *Snowflake) NextID() int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now().UnixMilli() - epoch
	if now == s.lastTS {
		s.seq = (s.seq + 1) & maxSeq
		if s.seq == 0 {
			for now <= s.lastTS {
				now = time.Now().UnixMilli() - epoch
			}
		}
	} else {
		s.seq = 0
	}
	s.lastTS = now
	return (now << (nodeBits + seqBits)) | (s.nodeID << seqBits) | s.seq
}

// BizFlowID 生成 biz_flow_id：BF + yyyyMMdd + 雪花序列
func (s *Snowflake) BizFlowID() string {
	return fmt.Sprintf("BF%s%d", time.Now().Format("20060102"), s.NextID())
}
