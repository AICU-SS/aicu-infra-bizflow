package router

import (
	"github.com/gin-gonic/gin"
	"go.uber.org/zap"

	"bizflow/internal/handler"
	"bizflow/internal/middleware"
)

// 固定 4 角色
const (
	RoleMallAdmin      = "mall_admin"      // 商场超管
	RoleSupervisor     = "supervisor"      // 监管
	RoleMerchant       = "merchant"        // 商户
	RoleLegacyReadonly = "legacy_readonly" // 旧商户只读
)

// New 组装路由与中间件
func New(
	logger *zap.Logger,
	jwtSecret string,
	tenantLoader middleware.TenantLoader,
	health *handler.HealthHandler,
	trace *handler.TraceHandler,
	authHandler *handler.AuthHandler,
	transaction *handler.TransactionHandler,
	deviceInit *handler.DeviceInitHandler,
) *gin.Engine {
	r := gin.New()
	r.Use(middleware.Recover(logger), middleware.Logger(logger))

	// 健康检查（无需鉴权）
	r.GET("/health", health.Health)

	// 登录签发 JWT（无需鉴权）
	r.POST("/api/auth/login", authHandler.Login)

	// 设备初始化（定稿：init 走 HTTP；无需用户 JWT；内网部署限制设备可达）
	r.POST("/api/devices/init", deviceInit.Init)

	// 业务路由组：鉴权 + 租户上下文
	api := r.Group("/api")
	api.Use(middleware.Auth(jwtSecret))
	if tenantLoader != nil {
		api.Use(middleware.Tenant(tenantLoader))
	}

	// 交易查询（merchant / mall_admin / legacy_readonly 通用）
	// 强制 JOIN biz_flow_map 做租户过滤；行级二次校验在 QueryService 内
	txQuery := api.Group("/transactions", middleware.RequireRole(RoleMerchant, RoleMallAdmin, RoleLegacyReadonly))
	{
		txQuery.GET("", transaction.ListByTenant)
		txQuery.GET("/:biz_flow_id", transaction.GetByBizFlowID)
	}

	// 监管专用：设备全生命周期溯源只读接口（仅 supervisor，跨租户只读）
	sup := r.Group("/api/supervisor")
	sup.Use(middleware.Auth(jwtSecret), middleware.RequireRole(RoleSupervisor))
	{
		sup.GET("/devices/:id/lifecycle", trace.DeviceLifecycle)
	}

	return r
}
