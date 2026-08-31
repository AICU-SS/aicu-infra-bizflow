package model

import "time"

// SysUser 用户（登录主体）
type SysUser struct {
	UserID        int64     `gorm:"column:user_id;primaryKey;autoIncrement" json:"user_id"`
	Account       string    `gorm:"column:account;uniqueIndex;size:64" json:"account"`
	PasswordHash  string    `gorm:"column:password_hash;size:255" json:"-"`
	Status        string    `gorm:"column:status;size:32;default:active" json:"status"`
	CreateTime    time.Time `gorm:"column:create_time;autoCreateTime" json:"create_time"`
	UpdateTime    time.Time `gorm:"column:update_time;autoUpdateTime" json:"update_time"`
}

func (SysUser) TableName() string { return "sys_user" }

// SysUserTenantRole 用户-租户-角色关联（一用户在不同租户可不同角色）
type SysUserTenantRole struct {
	ID         int64     `gorm:"column:id;primaryKey;autoIncrement" json:"id"`
	UserID     int64     `gorm:"column:user_id;uniqueIndex:idx_user_tenant" json:"user_id"`
	TenantID   int64     `gorm:"column:tenant_id;uniqueIndex:idx_user_tenant" json:"tenant_id"`
	RoleCode   string    `gorm:"column:role_code;size:32" json:"role_code"` // mall_admin/supervisor/merchant/legacy_readonly
	CreateTime time.Time `gorm:"column:create_time;autoCreateTime" json:"create_time"`
	UpdateTime time.Time `gorm:"column:update_time;autoUpdateTime" json:"update_time"`
}

func (SysUserTenantRole) TableName() string { return "sys_user_tenant_role" }
