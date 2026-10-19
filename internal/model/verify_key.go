package model

import "time"

// CaneVerifyKey 公钥表（T4 §3.2 / §6）：pubkey_idx → verify_key
// 云端持有验签公钥（非设备私钥），按 pubkey_idx 索引支持多密钥/轮换（cane C6 已预留）。
// 签名算法为 PC 雏形占位：alg='hmac-sha256-sim'（SHA-256 密钥化哈希模拟 SM2 r‖s）；
// 真机 SM2 合规后启用 alg='sm2'，verify_key 改为真 SM2 公钥（64 字节）。
type CaneVerifyKey struct {
	PubkeyIdx  int32     `gorm:"column:pubkey_idx;primaryKey" json:"pubkey_idx"`
	VerifyKey  string    `gorm:"column:verify_key;size:128;not null" json:"-"` // 验签公钥 hex（32B 占位 / 64B SM2）
	Alg        string    `gorm:"column:alg;size:16;default:'hmac-sha256-sim'" json:"alg"`
	Status     string    `gorm:"column:status;size:16;default:'active'" json:"status"`
	CreateTime time.Time `gorm:"column:create_time;autoCreateTime" json:"create_time"`
	UpdateTime time.Time `gorm:"column:update_time;autoUpdateTime" json:"update_time"`
}

func (CaneVerifyKey) TableName() string { return "cane_verify" }
