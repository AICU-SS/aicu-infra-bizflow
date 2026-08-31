package store

import (
	"bizflow/internal/middleware"
	"bizflow/internal/model"

	"gorm.io/gorm"
)

// 编译期断言：TenantLoaderImpl 实现 middleware.TenantLoader
var _ middleware.TenantLoader = (*TenantLoaderImpl)(nil)

// TenantLoaderImpl 用户租户集合加载器（真值查 PG，不信任任何前端传参）
type TenantLoaderImpl struct {
	db *gorm.DB
}

func NewTenantLoader(db *gorm.DB) *TenantLoaderImpl {
	return &TenantLoaderImpl{db: db}
}

// LoadTenantSet 查用户可访问租户集合（按 user_id + role_code 过滤，真值查 PG）
func (l *TenantLoaderImpl) LoadTenantSet(userID int64, roleCode string) ([]int64, error) {
	var tenantIDs []int64
	err := l.db.Model(&model.SysUserTenantRole{}).
		Where("user_id = ? AND role_code = ?", userID, roleCode).
		Pluck("tenant_id", &tenantIDs).Error
	return tenantIDs, err
}
