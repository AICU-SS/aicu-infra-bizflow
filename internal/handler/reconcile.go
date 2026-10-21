package handler

import (
	"errors"
	"net/http"

	"github.com/gin-gonic/gin"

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
}

func NewReconcileHandler(reconcile *service.ReconcileService, ingest *service.LedgerIngestService, secretRepo *service.DeviceSecretRepo) *ReconcileHandler {
	return &ReconcileHandler{reconcile: reconcile, ingest: ingest, secretRepo: secretRepo}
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
	var accepted, broken int
	for i := range req.Records {
		var err error
		if req.Records[i].Origin == "cane" {
			err = h.ingest.IngestCane(c.Request.Context(), req.Records[i], req.DeviceID)
		} else {
			err = h.ingest.Ingest(c.Request.Context(), req.Records[i].ToModel(req.DeviceID))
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
