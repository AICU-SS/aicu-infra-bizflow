package auth

import (
	"time"

	"github.com/golang-jwt/jwt/v5"

	"bizflow/internal/middleware"
)

// GenerateToken 签发 JWT（最小载荷：user_id + role_code，不含 tenant 集合）
func GenerateToken(secret string, expire time.Duration, userID int64, roleCode string) (string, error) {
	claims := middleware.Claims{
		UserID:   userID,
		RoleCode: roleCode,
	}
	claims.RegisteredClaims = jwt.RegisteredClaims{
		ExpiresAt: jwt.NewNumericDate(time.Now().Add(expire)),
		IssuedAt:  jwt.NewNumericDate(time.Now()),
	}
	token := jwt.NewWithClaims(jwt.SigningMethodHS256, claims)
	return token.SignedString([]byte(secret))
}
