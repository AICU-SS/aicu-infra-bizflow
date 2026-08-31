package mqtt

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
)

const tsWindow = 300 * time.Second // 报文 ts 时间窗口 ±300s，防旧报文重放

// Payload MQTT 报文结构（验签字段）
type Payload struct {
	BizFlowID   string `json:"biz_flow_id"`
	ClientReqID string `json:"client_req_id"`
	DeviceID    string `json:"device_id"`
	Ts          int64  `json:"ts"`
	Nonce       string `json:"nonce"`
	Data        any    `json:"data"`
	Sign        string `json:"sign"`
}

// Verify 验签 + ts 时间窗口校验
// sign = HMAC-SHA256(device_secret, biz_flow_id+client_req_id+device_id+ts+nonce)
// nonce 防重放：调用方在验签通过后用 Redis SETNX 做 TTL 去重（基础设施，非业务真值）
func Verify(p Payload, deviceSecret string) error {
	if err := checkTS(p.Ts); err != nil {
		return err
	}
	want := signPayload(p, deviceSecret)
	if !hmac.Equal([]byte(want), []byte(p.Sign)) {
		return errors.New("invalid sign")
	}
	return nil
}

func checkTS(ts int64) error {
	delta := time.Now().Unix() - ts
	if delta < 0 {
		delta = -delta
	}
	if delta > int64(tsWindow.Seconds()) {
		return fmt.Errorf("ts out of window: %ds", delta)
	}
	return nil
}

func signPayload(p Payload, secret string) string {
	raw := strings.Join([]string{p.BizFlowID, p.ClientReqID, p.DeviceID, strconv.FormatInt(p.Ts, 10), p.Nonce}, "")
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(raw))
	return hex.EncodeToString(mac.Sum(nil))
}
