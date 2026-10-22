package handler

import (
	"context"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/redis/go-redis/v9"
	"gorm.io/gorm"
)

// HealthHandler 健康检查，附带 PG/Redis 连通性与算力归因段（specs v0.9 §3.3）
type HealthHandler struct {
	pg    *gorm.DB
	redis *redis.Client

	// 算力归因（impl_id=3 AIC_IMPL_BIZFLOW_CLOUD）：随启动算一次并固化，
	// 供外部核对「这个实例跑在什么构建 + 什么配置上」（T13）。
	implID       uint8
	implBuildTag string
	configHash   string
}

func NewHealthHandler(pg *gorm.DB, redis *redis.Client) *HealthHandler {
	return &HealthHandler{pg: pg, redis: redis, implID: 3}
}

// WithAttribution 设置算力归因段（T13）。启动时调用一次；不调用则字段为空串。
func (h *HealthHandler) WithAttribution(buildTag, configHash string) *HealthHandler {
	h.implBuildTag = buildTag
	h.configHash = configHash
	return h
}

func (h *HealthHandler) Health(c *gin.Context) {
	ctx := context.Background()
	status := gin.H{"status": "ok"}

	if sqlDB, err := h.pg.DB(); err == nil {
		if err := sqlDB.PingContext(ctx); err != nil {
			status["pg"] = "down"
			status["status"] = "degraded"
		} else {
			status["pg"] = "up"
		}
	}

	if h.redis != nil {
		if err := h.redis.Ping(ctx).Err(); err != nil {
			status["redis"] = "down"
			status["status"] = "degraded"
		} else {
			status["redis"] = "up"
		}
	}

	// 算力归因段（specs v0.9 §3.3）：仅暴露指纹与构建标签，不暴露任何配置原文/密钥
	status["attribution"] = gin.H{
		"impl_id":        h.implID,
		"impl_build_tag": h.implBuildTag,
		"config_hash":    h.configHash,
	}

	c.JSON(http.StatusOK, status)
}
