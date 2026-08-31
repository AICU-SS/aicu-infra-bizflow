package middleware

import (
	"context"

	"github.com/gin-gonic/gin"
)

// 上下文键定义
type ctxKey string

const (
	CtxKeyUserID    ctxKey = "user_id"     // JWT 身份
	CtxKeyRoleCode  ctxKey = "role_code"   // 当前会话角色
	CtxKeyTenantSet ctxKey = "tenant_set"  // 用户可访问租户集合（DB 真值，不信任前端）
)

// Gin 取值 helper
func UserIDFromGin(c *gin.Context) int64 {
	v, _ := c.Get(string(CtxKeyUserID))
	if uid, ok := v.(int64); ok {
		return uid
	}
	return 0
}

func RoleCodeFromGin(c *gin.Context) string {
	v, _ := c.Get(string(CtxKeyRoleCode))
	if r, ok := v.(string); ok {
		return r
	}
	return ""
}

func TenantSetFromGin(c *gin.Context) []int64 {
	v, _ := c.Get(string(CtxKeyTenantSet))
	if s, ok := v.([]int64); ok {
		return s
	}
	return nil
}

// context.Context 取值 helper（service 层使用）
func UserIDFromCtx(ctx context.Context) int64 {
	if v, ok := ctx.Value(CtxKeyUserID).(int64); ok {
		return v
	}
	return 0
}

func TenantSetFromCtx(ctx context.Context) []int64 {
	if v, ok := ctx.Value(CtxKeyTenantSet).([]int64); ok {
		return v
	}
	return nil
}
