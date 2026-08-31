package db

import (
	"context"
	"fmt"

	"bizflow/internal/config"

	"github.com/redis/go-redis/v9"
)

// NewRedis 初始化 Redis（仅 UI 展示缓存 + 分布式锁，不参与权限/过滤/对账真值）
func NewRedis(cfg config.RedisConfig) (*redis.Client, error) {
	cli := redis.NewClient(&redis.Options{
		Addr:     cfg.Addr,
		Password: cfg.Password,
		DB:       cfg.DB,
	})
	if err := cli.Ping(context.Background()).Err(); err != nil {
		return nil, fmt.Errorf("ping redis: %w", err)
	}
	return cli, nil
}
