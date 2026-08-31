package db

import (
	"fmt"

	"bizflow/internal/config"

	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

// NewPostgres 初始化 PostgreSQL 连接（业务真值来源）
func NewPostgres(cfg config.PostgresConfig) (*gorm.DB, error) {
	gormDB, err := gorm.Open(postgres.Open(cfg.DSN()), &gorm.Config{})
	if err != nil {
		return nil, fmt.Errorf("open pg: %w", err)
	}
	sqlDB, err := gormDB.DB()
	if err != nil {
		return nil, err
	}
	sqlDB.SetMaxOpenConns(cfg.MaxOpenConns)
	sqlDB.SetMaxIdleConns(cfg.MaxIdleConns)
	return gormDB, nil
}
