package mqtt

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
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

	// RecordsDigest 批量上送记录的规范化摘要（H-03，2026-12-04）。
	// 空 = 旧客户端（MQTT 真机签名格式不变，继续用五字段签名域）；
	// 非空 = 签名域额外覆盖 "|rec="+摘要，防批量载荷被中间人替换。
	// 服务端 ingest 端点强制非空；MQTT 侧不填，保持真机兼容。
	RecordsDigest string `json:"records_digest,omitempty"`
}

// Verify 验签 + ts 时间窗口校验
// sign = HMAC-SHA256(device_secret, biz_flow_id+client_req_id+device_id+ts+nonce)
// 若 p.RecordsDigest 非空，签名域追加 "|rec="+RecordsDigest（H-03）。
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
	if p.RecordsDigest != "" {
		// H-03：摘要显式带域标签 + 分隔符，避免与五字段拼接歧义（S-10 同类问题）。
		raw += "|rec=" + p.RecordsDigest
	}
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(raw))
	return hex.EncodeToString(mac.Sum(nil))
}

// RecordsDigestFrom 计算批量记录的规范化摘要（H-03）。
//
// 用 encoding/json 对 []T 做确定性序列化：结构体字段按声明顺序编码，
// map 键按字典序（Go encoding/json 保证），因此同一批 records 在
// 客户端（e2e 的 ingestRec）与服务端（service.IngestRecord）得到相同字节。
// 摘要以 64 hex 返回，直接进 RecordsDigest 字段。
//
// 边界：只覆盖 records 数组，不覆盖 device_id/ts/nonce（这三者已在五字段签名域）。
func RecordsDigestFrom(records any) (string, error) {
	b, err := json.Marshal(records)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:]), nil
}
