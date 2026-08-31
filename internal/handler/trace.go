package handler

import (
	"context"
	"net/http"

	"github.com/gin-gonic/gin"

	"bizflow/internal/service"
)

// TraceHandler 监管专用：设备全生命周期溯源只读接口（仅 supervisor，跨租户）
// 红线：handler 层 RequireRole(supervisor) 已做第一道拦截；service 层走 biz_flow_map 快照
type TraceHandler struct {
	traceSvc *service.TraceService
}

func NewTraceHandler(traceSvc *service.TraceService) *TraceHandler {
	return &TraceHandler{traceSvc: traceSvc}
}

// DeviceLifecycle 设备完整生命周期（按 biz_flow_map 快照跨租户溯源）
// GET /api/supervisor/devices/:id/lifecycle
func (h *TraceHandler) DeviceLifecycle(c *gin.Context) {
	deviceID := c.Param("id")
	if deviceID == "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "device id required"})
		return
	}
	entries, err := h.traceSvc.DeviceLifecycle(context.Background(), deviceID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"device_id": deviceID,
		"count":     len(entries),
		"lifecycle": entries,
	})
}
