package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	mqtt "github.com/eclipse/paho.mqtt.golang"
	"github.com/redis/go-redis/v9"
	"gorm.io/gorm"

	"bizflow/internal/engine"
	"bizflow/internal/model"
	mqttpkg "bizflow/internal/mqtt"
)

// MQTTService MQTT 消费业务接入
// 定稿落地：
//   - topic 结构：bizflow/{biz_type}/{device_id}/{action}
//   - action：confirm / status / abnormal
//   - init 走 HTTP，confirm/状态/异常走 MQTT
//   - 验签：HMAC-SHA256(device_secret, payload)；ts ±300s 时间窗口；nonce Redis SETNX TTL 防重放
//   - 第一阶段仅消费，不做共享订阅/集群（留第五阶段）
type MQTTService struct {
	db       *gorm.DB
	rdb      *redis.Client
	cli      mqtt.Client
	cashier  engine.CashierEngine
	secRepo  *DeviceSecretRepo
	mapRepo  *BizFlowMapRepo
	flowRepo *TraceFlowRepo
}

func NewMQTTService(
	db *gorm.DB, rdb *redis.Client, cli mqtt.Client,
	cashier engine.CashierEngine,
) *MQTTService {
	return &MQTTService{
		db:       db,
		rdb:      rdb,
		cli:      cli,
		cashier:  cashier,
		secRepo:  NewDeviceSecretRepo(db),
		mapRepo:  NewBizFlowMapRepo(db),
		flowRepo: NewTraceFlowRepo(db),
	}
}

// Subscribe 订阅所有 MQTT 主题，启动消费（非阻塞）。
// P1-4 修复：不再 panic，返回首个订阅错误由调用方（main）决定重试策略。
// 注意：paho AutoReconnect 在断线重连后会重放已订阅 topic，此处重试只覆盖"启动时 broker 未就绪"。
func (s *MQTTService) Subscribe() error {
	topics := map[string]byte{
		"bizflow/cashier/+/confirm":  1,
		"bizflow/cashier/+/status":   1,
		"bizflow/cashier/+/abnormal": 1,
	}
	var firstErr error
	for t, q := range topics {
		tok := s.cli.Subscribe(t, q, s.onMessage)
		tok.Wait()
		if tok.Error() != nil {
			if firstErr == nil {
				firstErr = fmt.Errorf("mqtt subscribe %s failed: %w", t, tok.Error())
			}
		}
	}
	return firstErr
}

// onMessage 通用消息分发
func (s *MQTTService) onMessage(_ mqtt.Client, m mqtt.Message) {
	// topic: bizflow/cashier/{device_id}/{action}
	deviceID, action, err := parseTopic(m.Topic())
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	var payload mqttpkg.Payload
	if err := json.Unmarshal(m.Payload(), &payload); err != nil {
		s.writeAbnormalWO(ctx, "", deviceID, "mqtt_bad_json", err.Error())
		return
	}
	// 1. 查密钥 → 验签 → ts 时间窗口
	sec, err := s.secRepo.Get(ctx, deviceID)
	if err != nil {
		s.writeAbnormalWO(ctx, payload.BizFlowID, deviceID, "mqtt_secret_not_found", err.Error())
		return
	}
	if err := mqttpkg.Verify(payload, sec.DeviceSecret); err != nil {
		s.writeAbnormalWO(ctx, payload.BizFlowID, deviceID, "mqtt_verify_fail", err.Error())
		return
	}
	// 2. nonce 防重放（Redis 基础设施，非业务真值；TTL 600s = 2x tsWindow）
	ok, err := s.rdb.SetNX(ctx, "mqtt:nonce:"+deviceID+":"+payload.Nonce, 1, 600*time.Second).Result()
	if err != nil {
		s.writeAbnormalWO(ctx, payload.BizFlowID, deviceID, "mqtt_nonce_redis_error", err.Error())
		return
	}
	if !ok {
		return // 重复 nonce，直接丢弃
	}

	switch action {
	case "confirm":
		s.handleConfirm(ctx, payload)
	case "status":
		s.handleStatus(ctx, payload)
	case "abnormal":
		s.handleAbnormal(ctx, payload)
	}
}

// handleConfirm 设备 confirm：StepPaid → Complete → Done（触发异步 HookChain）
func (s *MQTTService) handleConfirm(ctx context.Context, p mqttpkg.Payload) {
	if p.BizFlowID == "" {
		return
	}
	if err := s.cashier.AdvanceStep(ctx, p.BizFlowID, engine.StepPaid); err != nil {
		s.writeAbnormalWO(ctx, p.BizFlowID, p.DeviceID, "step_paid_fail", err.Error())
		return
	}
	if err := s.cashier.Complete(ctx, p.BizFlowID); err != nil {
		s.writeAbnormalWO(ctx, p.BizFlowID, p.DeviceID, "complete_fail", err.Error())
		return
	}
	// complete_time 落库
	if tf, err := s.flowRepo.GetByBizFlowID(ctx, p.BizFlowID); err == nil {
		now := time.Now()
		_ = s.db.WithContext(ctx).Model(&model.TraceFlow{}).
			Where("flow_id = ?", tf.FlowID).
			Updates(map[string]any{"complete_time": now, "update_time": now}).Error
	}
}

// handleStatus 状态上报（当前仅打 work_order 留痕，不推进状态机）
func (s *MQTTService) handleStatus(ctx context.Context, p mqttpkg.Payload) {
	data, _ := json.Marshal(p.Data)
	wo := &model.WorkOrder{
		BizFlowID: p.BizFlowID,
		DeviceID:  p.DeviceID,
		OrderType: "status_report",
		Status:    "open",
		Content:   string(data),
	}
	_ = s.db.WithContext(ctx).Create(wo).Error
}

// handleAbnormal 异常上报：推进状态机 StepAbnormal + 写异常工单
func (s *MQTTService) handleAbnormal(ctx context.Context, p mqttpkg.Payload) {
	if p.BizFlowID == "" {
		return
	}
	if err := s.cashier.AdvanceStep(ctx, p.BizFlowID, engine.StepAbnormal); err != nil {
		// 忽略推进错误（可能已在异常），继续写工单
	}
	msg := ""
	if p.Data != nil {
		b, _ := json.Marshal(p.Data)
		msg = string(b)
	}
	s.writeAbnormalWO(ctx, p.BizFlowID, p.DeviceID, "device_abnormal", msg)
}

// writeAbnormalWO 写异常工单，错误兜底忽略（主流程不被阻塞）
func (s *MQTTService) writeAbnormalWO(ctx context.Context, bizFlowID, deviceID, typ, content string) {
	wo := &model.WorkOrder{
		BizFlowID: bizFlowID,
		DeviceID:  deviceID,
		OrderType: typ,
		Status:    "open",
		Content:   content,
	}
	_ = s.db.WithContext(ctx).Create(wo).Error
}

// parseTopic 解析 bizflow/cashier/{device_id}/{action}
func parseTopic(t string) (deviceID, action string, err error) {
	parts := splitLen(t, "/", 4)
	if len(parts) != 4 || parts[0] != "bizflow" || parts[1] != "cashier" {
		return "", "", errors.New("invalid topic: " + t)
	}
	return parts[2], parts[3], nil
}

func splitLen(s, sep string, n int) []string {
	out := make([]string, 0, n)
	for i := 0; i < n-1; i++ {
		idx := index(s, sep)
		if idx < 0 {
			out = append(out, s)
			return out
		}
		out = append(out, s[:idx])
		s = s[idx+len(sep):]
	}
	out = append(out, s)
	return out
}

func index(s, sub string) int {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return i
		}
	}
	return -1
}
