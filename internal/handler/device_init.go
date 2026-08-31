package handler

import (
	"errors"
	"net/http"

	"github.com/gin-gonic/gin"

	"bizflow/internal/engine"
	"bizflow/internal/service"
)

// DeviceInitHandler 设备初始化 HTTP 接口（豆包定稿：init 走 HTTP，confirm 等走 MQTT）
// 幂等：(client_req_id, device_id)；返回 biz_flow_id（可暴露给设备，用于对账）
type DeviceInitHandler struct {
	cashier engine.CashierEngine
}

func NewDeviceInitHandler(c engine.CashierEngine) *DeviceInitHandler {
	return &DeviceInitHandler{cashier: c}
}

type deviceInitReq struct {
	ClientReqID string `json:"client_req_id" binding:"required,min=1,max=64"` // 设备本地唯一请求ID
	DeviceID    string `json:"device_id"    binding:"required,min=1,max=64"`
	AmountFen   int64  `json:"amount_fen"   binding:"required,min=1"` // 金额：分（禁止负数，禁止浮点）
	PayType     string `json:"pay_type"     binding:"required,min=1,max=32"`
	Operator    string `json:"operator"     binding:"max=64"`
}

// Init POST /api/devices/init
// 无需 JWT 鉴权（设备端无用户概念），用 client_req_id + device_id 做幂等即可。
// 第一阶段设备接口仅内网可达；设备 HMAC 验签放 MQTT 侧。
func (h *DeviceInitHandler) Init(c *gin.Context) {
	var req deviceInitReq
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	bizFlowID, err := h.cashier.InitFlow(c.Request.Context(), engine.InitFlowReq{
		ClientReqID: req.ClientReqID,
		DeviceID:    req.DeviceID,
		Amount:      req.AmountFen,
		PayType:     req.PayType,
		Operator:    req.Operator,
	})
	if err != nil {
		// P1-5 修复：哨兵错误 errors.Is 判断 → 403 语义（禁止字符串匹配，文案变更不影响映射）
		if errors.Is(err, service.ErrDeviceNotBound) ||
			errors.Is(err, service.ErrTenantMerged) ||
			errors.Is(err, service.ErrTenantNotActive) {
			c.JSON(http.StatusForbidden, gin.H{"error": err.Error()})
			return
		}
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"biz_flow_id":   bizFlowID,
		"client_req_id": req.ClientReqID,
	})
}
