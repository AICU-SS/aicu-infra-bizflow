package handler

import (
	"net/http"
	"strconv"

	"github.com/gin-gonic/gin"

	"bizflow/internal/middleware"
	"bizflow/internal/service"
)

// TransactionHandler 业务交易查询（merchant / mall_admin / legacy_readonly）
// 红线：所有查询强制 JOIN biz_flow_map 做租户过滤；行级二次校验在 QueryService 内
type TransactionHandler struct {
	querySvc *service.QueryService
}

func NewTransactionHandler(querySvc *service.QueryService) *TransactionHandler {
	return &TransactionHandler{querySvc: querySvc}
}

// ListByTenant 列出指定租户的交易
// GET /api/transactions?tenant_id=&limit=&offset=
// 行级校验：tenant_id 必须在当前用户租户集合内（中间件真值注入 service）
func (h *TransactionHandler) ListByTenant(c *gin.Context) {
	tenantID, err := strconv.ParseInt(c.Query("tenant_id"), 10, 64)
	if err != nil || tenantID <= 0 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid tenant_id"})
		return
	}
	limit, _ := strconv.Atoi(c.DefaultQuery("limit", "50"))
	offset, _ := strconv.Atoi(c.DefaultQuery("offset", "0"))

	// 中间件真值：从 gin 取 tenant_set 注入 service 做行级二次校验
	tenantSet := middleware.TenantSetFromGin(c)

	rows, total, err := h.querySvc.ListByTenant(c.Request.Context(), tenantSet, tenantID, limit, offset)
	if err != nil {
		c.JSON(http.StatusForbidden, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"items":  rows,
		"total":  total,
		"limit":  limit,
		"offset": offset,
	})
}

// GetByBizFlowID 单笔交易详情
// GET /api/transactions/:biz_flow_id
func (h *TransactionHandler) GetByBizFlowID(c *gin.Context) {
	bizFlowID := c.Param("biz_flow_id")
	if bizFlowID == "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "biz_flow_id required"})
		return
	}
	tenantSet := middleware.TenantSetFromGin(c)
	row, err := h.querySvc.GetByBizFlowID(c.Request.Context(), tenantSet, bizFlowID)
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{"item": row})
}
