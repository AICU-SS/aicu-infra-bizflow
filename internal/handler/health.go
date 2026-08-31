package handler

import (
	"context"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/redis/go-redis/v9"
	"gorm.io/gorm"
)

// HealthHandler 健康检查，附带 PG/Redis 连通性
type HealthHandler struct {
	pg    *gorm.DB
	redis *redis.Client
}

func NewHealthHandler(pg *gorm.DB, redis *redis.Client) *HealthHandler {
	return &HealthHandler{pg: pg, redis: redis}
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

	c.JSON(http.StatusOK, status)
}
