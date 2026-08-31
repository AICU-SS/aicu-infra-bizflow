package store

import (
	"context"
	"errors"

	"golang.org/x/crypto/bcrypt"
	"gorm.io/gorm"

	"bizflow/internal/model"
)

// UserStore 用户/登录查询
type UserStore struct {
	db *gorm.DB
}

func NewUserStore(db *gorm.DB) *UserStore { return &UserStore{db: db} }

// Login 账号 + 密码校验（bcrypt）
func (s *UserStore) Login(ctx context.Context, account, password string) (*model.SysUser, error) {
	var u model.SysUser
	if err := s.db.WithContext(ctx).Where("account = ? AND status = 'active'", account).First(&u).Error; err != nil {
		return nil, errors.New("account not found or disabled")
	}
	if bcrypt.CompareHashAndPassword([]byte(u.PasswordHash), []byte(password)) != nil {
		return nil, errors.New("invalid password")
	}
	return &u, nil
}

// ExistsUserRole 校验 (user_id, role_code) 在 sys_user_tenant_role 存在
func (s *UserStore) ExistsUserRole(ctx context.Context, userID int64, roleCode string) (bool, error) {
	var cnt int64
	err := s.db.WithContext(ctx).Model(&model.SysUserTenantRole{}).
		Where("user_id = ? AND role_code = ?", userID, roleCode).
		Count(&cnt).Error
	return cnt > 0, err
}
