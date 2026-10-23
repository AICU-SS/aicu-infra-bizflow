package handler

import (
	"errors"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/redis/go-redis/v9"

	"bizflow/internal/mqtt"
	"bizflow/internal/service"
)

// ReconcileHandler 见证链对账 + 链路摄入 HTTP 接口（T4 §3 / §4）
//
// 端点（无用户 JWT；设备级 HMAC 验签，与 /api/devices/init 同源）：
//   - POST /api/reconcile/query  对账举证口（CONFIRMED/ABSENT/PENDING + proof）
//   - POST /api/ledger/ingest    底座同步批量上送 CRITICAL 记录入口（T4 §4.1）
//
// 红线（T4 §0 / §8）：HMAC 不降级——设备已配置密钥时强制验签；未配置（草案级/本地）跳过并标注。
type ReconcileHandler struct {
	reconcile  *service.ReconcileService
	ingest     *service.LedgerIngestService
	secretRepo *service.DeviceSecretRepo

	// rdb：nonce 防重放（T10 A1）。nil = 不启用（向后兼容，如本地无 Redis 场景）。
	rdb *redis.Client
}

func NewReconcileHandler(reconcile *service.ReconcileService, ingest *service.LedgerIngestService, secretRepo *service.DeviceSecretRepo) *ReconcileHandler {
	return &ReconcileHandler{reconcile: reconcile, ingest: ingest, secretRepo: secretRepo}
}

// WithNonceDedup 启用 HTTP 见证端点 nonce 防重放（T10 A1）。
//
// 修复前 MQTT 侧有 nonce SETNX 去重、HTTP 侧只有 ts 窗口 + 签名——同一报文
// 在 300s 窗口内可重放（ingest 重放虽会被续链语义挡下，但与 mqtt.go 注释
// 承诺的能力不符，属「声称的能力未落地」）。现与 MQTT 侧同构：验签通过后
// SETNX 去重，TTL 600s = 2x tsWindow。
func (h *ReconcileHandler) WithNonceDedup(rdb *redis.Client) *ReconcileHandler {
	h.rdb = rdb
	return h
}

// httpNonceKey nonce 去重键（与 MQTT 的 "mqtt:nonce:" 前缀区分域）。
// 纯函数，便于单测锁定键格式（防前缀漂移导致两域共键互相误杀）。
func httpNonceKey(deviceID, nonce string) string {
	return "http:nonce:" + deviceID + ":" + nonce
}

// checkNonce nonce 防重放（T10 A1）。返回 false 时响应已写，调用方直接 return。
//
// 方向选择：Redis 故障 → **fail-closed（拒绝）**。首发被误拒只是可用性抖动
// （客户端重试即可），放过重放则是安全事件；且 ts ±300s 窗口本身已允许重试，
// 拒绝首发不会造成业务损失。
func (h *ReconcileHandler) checkNonce(c *gin.Context, deviceID, nonce string) bool {
	if h.rdb == nil || nonce == "" {
		return true // 未启用或调用方未提供 nonce（无法去重，保持既有行为）
	}
	ok, err := h.rdb.SetNX(c.Request.Context(), httpNonceKey(deviceID, nonce), 1, 600*time.Second).Result()
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "nonce dedup unavailable: " + err.Error()})
		return false
	}
	if !ok {
		c.JSON(http.StatusConflict, gin.H{"error": "nonce replay rejected"})
		return false
	}
	return true
}

// verifyHMAC 传输层 HMAC 验签（T4 §3.3，复用 MQTT 侧 mqtt.Verify）。
// 设备已配置密钥 → 强制验签；未配置（草案级/本地）跳过并标注，不降级。
func (h *ReconcileHandler) verifyHMAC(c *gin.Context, deviceID, bizFlowID, clientReqID string, ts int64, nonce, sign string) bool {
	if h.secretRepo == nil {
		return true
	}
	sec, err := h.secretRepo.Get(c.Request.Context(), deviceID)
	if err != nil {
		return true // 设备未配置密钥：草案级跳过（诚实，不伪造）
	}
	if err := mqtt.Verify(mqtt.Payload{
		BizFlowID:   bizFlowID,
		ClientReqID: clientReqID,
		DeviceID:    deviceID,
		Ts:          ts,
		Nonce:       nonce,
		Sign:        sign,
	}, sec.DeviceSecret); err != nil {
		c.JSON(http.StatusUnauthorized, gin.H{"error": "transport hmac verify failed: " + err.Error()})
		return false
	}
	return true
}

// Query POST /api/reconcile/query（T4 §3.1）
func (h *ReconcileHandler) Query(c *gin.Context) {
	var req service.ReconcileReq
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if !h.verifyHMAC(c, req.DeviceID, req.BizFlowID, req.ClientReqID, req.Ts, req.Nonce, req.Sign) {
		return
	}
	if !h.checkNonce(c, req.DeviceID, req.Nonce) {
		return
	}
	resp, err := h.reconcile.Query(c.Request.Context(), req)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, resp)
}

// Ingest POST /api/ledger/ingest（T4 §4.1 底座同步批量上送）
type ingestReq struct {
	DeviceID string                 `json:"device_id" binding:"required"`
	Ts       int64                  `json:"ts"`
	Nonce    string                 `json:"nonce"`
	Sign     string                 `json:"sign"`
	Records  []service.IngestRecord `json:"records" binding:"required,min=1"`
}

func (h *ReconcileHandler) Ingest(c *gin.Context) {
	var req ingestReq
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if !h.verifyHMAC(c, req.DeviceID, "", "", req.Ts, req.Nonce, req.Sign) {
		return
	}
	if !h.checkNonce(c, req.DeviceID, req.Nonce) {
		return
	}
	var accepted, broken int
	for i := range req.Records {
		var err error
		if req.Records[i].Origin == "cane" {
			err = h.ingest.IngestCane(c.Request.Context(), req.Records[i], req.DeviceID)
		} else {
			mapped, merr := req.Records[i].ToModel(req.DeviceID)
			if merr != nil {
				// malformed（如 clock_trust 超 bizflow 封套 1B 宽）：记 broken
				// 继续批量——不放行、不静默截断；bizflow 路径无工单机制，
				// broken 计数即对底座的留痕（cane 路径的同类拒载走工单）。
				broken++
				continue
			}
			err = h.ingest.Ingest(c.Request.Context(), mapped)
		}
		if err != nil {
			if errors.Is(err, service.ErrLedgerBroken) {
				broken++
				continue
			}
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		accepted++
	}
	c.JSON(http.StatusOK, gin.H{
		"accepted":  accepted,
		"broken":    broken,
		"device_id": req.DeviceID,
	})
}
