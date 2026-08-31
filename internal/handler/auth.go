package handler

import (
	"net/http"

	"github.com/gin-gonic/gin"

	"bizflow/internal/auth"
	"bizflow/internal/config"
	"bizflow/internal/store"
)

// AuthHandler 登录签发 JWT
type AuthHandler struct {
	userStore *store.UserStore
	jwtCfg    config.JWTConfig
}

func NewAuthHandler(us *store.UserStore, jwtCfg config.JWTConfig) *AuthHandler {
	return &AuthHandler{userStore: us, jwtCfg: jwtCfg}
}

type loginReq struct {
	Account  string `json:"account" binding:"required"`
	Password string `json:"password" binding:"required"`
	RoleCode string `json:"role_code" binding:"required"` // 登录选定角色
}

// Login 登录：账号密码 + 校验 (user_id, role_code) 存在 → 签 JWT
// JWT 不含 tenant；租户集合后续中间件按 (user_id, role_code) 查 DB
func (h *AuthHandler) Login(c *gin.Context) {
	var req loginReq
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	user, err := h.userStore.Login(c.Request.Context(), req.Account, req.Password)
	if err != nil {
		c.JSON(http.StatusUnauthorized, gin.H{"error": "invalid credentials"})
		return
	}
	ok, err := h.userStore.ExistsUserRole(c.Request.Context(), user.UserID, req.RoleCode)
	if err != nil || !ok {
		c.JSON(http.StatusForbidden, gin.H{"error": "role not assigned to user"})
		return
	}
	token, err := auth.GenerateToken(h.jwtCfg.Secret, h.jwtCfg.Expire, user.UserID, req.RoleCode)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "generate token failed"})
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"token":     token,
		"user_id":   user.UserID,
		"role_code": req.RoleCode,
	})
}
