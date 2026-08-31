package middleware

import (
	"net/http"

	"github.com/gin-gonic/gin"
)

// TenantLoader 加载用户可访问租户集合（真值查 PG，按 user_id + role_code 过滤）
type TenantLoader interface {
	LoadTenantSet(userID int64, roleCode string) ([]int64, error)
}

// Tenant 租户上下文中间件：鉴权后查 DB 取租户集合注入 context
func Tenant(loader TenantLoader) gin.HandlerFunc {
	return func(c *gin.Context) {
		uid := UserIDFromGin(c)
		if uid == 0 {
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{"error": "no user in context"})
			return
		}
		set, err := loader.LoadTenantSet(uid, RoleCodeFromGin(c))
		if err != nil {
			c.AbortWithStatusJSON(http.StatusInternalServerError, gin.H{"error": "load tenant failed"})
			return
		}
		c.Set(string(CtxKeyTenantSet), set)
		c.Next()
	}
}

// RequireRole RBAC 角色校验中间件（接口级权限，第一层；service 层做二次行级校验）
func RequireRole(roles ...string) gin.HandlerFunc {
	allowed := make(map[string]struct{}, len(roles))
	for _, r := range roles {
		allowed[r] = struct{}{}
	}
	return func(c *gin.Context) {
		role := RoleCodeFromGin(c)
		if _, ok := allowed[role]; !ok {
			c.AbortWithStatusJSON(http.StatusForbidden, gin.H{"error": "forbidden"})
			return
		}
		c.Next()
	}
}
