package handler

import (
	"errors"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/redis/go-redis/v9"
	"gorm.io/gorm"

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

	// allowUnregisteredDraft：H-01 草案豁免开关，默认 false = fail-closed。
	// 仅当显式开启时，未注册 device_id（ErrRecordNotFound）才可跳过验签；
	// 任何基础设施错误（DB 抖动/超时/断连）一律不豁免。
	// 生产/种子环境设备均有密钥（DEV_MALL_001 在 init.sql 有种子），无需开启。
	allowUnregisteredDraft bool
}

func NewReconcileHandler(reconcile *service.ReconcileService, ingest *service.LedgerIngestService, secretRepo *service.DeviceSecretRepo) *ReconcileHandler {
	return &ReconcileHandler{reconcile: reconcile, ingest: ingest, secretRepo: secretRepo}
}

// WithUnregisteredDraft 显式开启"未注册设备跳过验签"的草案豁免。
// 仅用于本地无密钥种子的开发联调，**不得在生产开启**（会让匿名设备可写账本）。
func (h *ReconcileHandler) WithUnregisteredDraft(on bool) *ReconcileHandler {
	h.allowUnregisteredDraft = on
	return h
}

// secretLookupDecision H-01（P0）：把密钥查询错误分类为三种处置。
// 这是纯函数——便于负向测试覆盖 DB 抖动/超时/未注册各分支，不依赖真库。
//
// 铁律（OWASP ASVS V6/V8、NIST AC-6）：不确定性视为拒绝。
// 只有「明确未找到 + 调用方显式开启草案豁免」才可 skip。
func secretLookupDecision(err error, allowDraft bool) (d struct{ skip, failClosed bool }) {
	if err == nil {
		return // 找到密钥 → 继续验签（既不 skip 也不 fail-closed）
	}
	if errors.Is(err, gorm.ErrRecordNotFound) && allowDraft {
		d.skip = true
		return
	}
	d.failClosed = true
	return
}

// nonceRejected H-02：nonce 非空是签名域与防重放的共同前提。
// dedupOn 仅决定"是否做 Redis SETNX"，不决定"空 nonce 是否放行"——
// 无论去重是否启用，空 nonce 一律拒绝（否则签名域 nonce 段为空且可无限重放）。
func nonceRejected(nonce string, dedupOn bool) bool {
	return nonce == ""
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
	if nonceRejected(nonce, h.rdb != nil) {
		// H-02：空 nonce 是重放与签名域绕行的前提，一律拒绝。
		c.JSON(http.StatusBadRequest, gin.H{"error": "nonce required"})
		return false
	}
	if h.rdb == nil {
		return true // 未启用去重（草案/本地），但 nonce 非空前提已满足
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
//
// H-01（P0）：密钥查询失败不再无条件跳过。分类见 secretLookupDecision：
//   - 找到密钥           → 强制验签
//   - 未找到 + 显式草案豁免 → 跳过（本地联调，默认关闭）
//   - 其余基础设施错误    → fail-closed（503）
//
// H-03：recordsDigest 非空时进入签名域，防批量载荷被替换；Query 端点传空串
// 保持真机旧签名格式不变。
func (h *ReconcileHandler) verifyHMAC(c *gin.Context, deviceID, bizFlowID, clientReqID string, ts int64, nonce, sign, recordsDigest string) bool {
	if h.secretRepo == nil {
		// 无 secretRepo = 未接库的纯内存测试装配，保持既有行为。
		return true
	}
	sec, err := h.secretRepo.Get(c.Request.Context(), deviceID)
	d := secretLookupDecision(err, h.allowUnregisteredDraft)
	if d.failClosed {
		// 基础设施故障不能伪装成"草案豁免"——那是把可用性问题变成越权。
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "device secret lookup unavailable"})
		return false
	}
	if d.skip {
		return true
	}
	if err := mqtt.Verify(mqtt.Payload{
		BizFlowID:     bizFlowID,
		ClientReqID:   clientReqID,
		DeviceID:      deviceID,
		Ts:            ts,
		Nonce:         nonce,
		Sign:          sign,
		RecordsDigest: recordsDigest,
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
	if !h.verifyHMAC(c, req.DeviceID, req.BizFlowID, req.ClientReqID, req.Ts, req.Nonce, req.Sign, "") {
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
	// H-03：批量 records 全量进签名域。客户端必须先算规范化摘要再签，
	// 服务端独立重算——中间人替换任一记录都会导致签名失配。
	// 强制非空：带摘要字段但签旧格式（签名域不含摘要）同样被拒。
	digest, derr := mqtt.RecordsDigestFrom(req.Records)
	if derr != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "records digest failed: " + derr.Error()})
		return
	}
	if !h.verifyHMAC(c, req.DeviceID, "", "", req.Ts, req.Nonce, req.Sign, digest) {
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
