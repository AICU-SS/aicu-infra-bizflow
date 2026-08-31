package middleware

import (
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/golang-jwt/jwt/v5"
)

// Claims JWT 载荷（最小集：仅身份，不含 tenant_id）
type Claims struct {
	UserID   int64  `json:"user_id"`
	RoleCode string `json:"role_code"`
	jwt.RegisteredClaims
}

// Auth JWT 鉴权中间件：解析 token，注入 user_id / role_code 到 context。
// 租户集合不信任 JWT，由后续 Tenant 中间件查 DB 注入。
func Auth(secret string) gin.HandlerFunc {
	return func(c *gin.Context) {
		token := extractToken(c)
		if token == "" {
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{"error": "missing token"})
			return
		}
		claims := &Claims{}
		_, err := jwt.ParseWithClaims(token, claims, func(t *jwt.Token) (interface{}, error) {
			return []byte(secret), nil
		})
		if err != nil {
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{"error": "invalid token"})
			return
		}
		c.Set(string(CtxKeyUserID), claims.UserID)
		c.Set(string(CtxKeyRoleCode), claims.RoleCode)
		c.Next()
	}
}

func extractToken(c *gin.Context) string {
	auth := c.GetHeader("Authorization")
	if strings.HasPrefix(auth, "Bearer ") {
		return strings.TrimPrefix(auth, "Bearer ")
	}
	return ""
}
