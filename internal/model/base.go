package model

import (
	"time"

	"github.com/shopspring/decimal"
)

// TraceFlow 收银流水（基础冻结表，无 tenant_id；租户过滤走 biz_flow_map JOIN）
type TraceFlow struct {
	FlowID       int64           `gorm:"column:flow_id;primaryKey;autoIncrement" json:"flow_id"`
	BizFlowID    string          `gorm:"column:biz_flow_id;uniqueIndex;size:64" json:"biz_flow_id"`
	DeviceID     string          `gorm:"column:device_id;size:64;index" json:"device_id"`
	Amount       decimal.Decimal `gorm:"column:amount;type:decimal(12,2)" json:"amount"` // DB DECIMAL(12,2)，业务层用 int64 分，Repository 转换
	PayType      string          `gorm:"column:pay_type;size:32" json:"pay_type"`
	Status       string          `gorm:"column:status;size:32;index" json:"status"`
	BizStep      int             `gorm:"column:biz_step" json:"biz_step"`
	Operator     string          `gorm:"column:operator;size:64" json:"operator"`
	CompleteTime *time.Time      `gorm:"column:complete_time" json:"complete_time"`
	CreateTime   time.Time       `gorm:"column:create_time;autoCreateTime" json:"create_time"`
	UpdateTime   time.Time       `gorm:"column:update_time;autoUpdateTime" json:"update_time"`
}

func (TraceFlow) TableName() string { return "trace_flow" }

// DeviceInfo 设备（基础冻结表，无 tenant_id；当前归属在 device_tenant_bind）
type DeviceInfo struct {
	DeviceID   string    `gorm:"column:device_id;primaryKey;size:64" json:"device_id"`
	DeviceCode string    `gorm:"column:device_code;uniqueIndex;size:64" json:"device_code"`
	DeviceName string    `gorm:"column:device_name;size:128" json:"device_name"`
	DeviceType string    `gorm:"column:device_type;size:32" json:"device_type"`
	Status     string    `gorm:"column:status;size:32;index" json:"status"`
	StoreID    string    `gorm:"column:store_id;size:64" json:"store_id"`
	PosNo      string    `gorm:"column:pos_no;size:32" json:"pos_no"`
	CreateTime time.Time `gorm:"column:create_time;autoCreateTime" json:"create_time"`
	UpdateTime time.Time `gorm:"column:update_time;autoUpdateTime" json:"update_time"`
}

func (DeviceInfo) TableName() string { return "device_info" }

// WorkOrder 工单（基础冻结表）
type WorkOrder struct {
	OrderID    int64     `gorm:"column:order_id;primaryKey;autoIncrement" json:"order_id"`
	BizFlowID  string    `gorm:"column:biz_flow_id;size:64;index" json:"biz_flow_id"`
	DeviceID   string    `gorm:"column:device_id;size:64;index" json:"device_id"`
	OrderType  string    `gorm:"column:order_type;size:32" json:"order_type"`
	Status     string    `gorm:"column:status;size:32" json:"status"`
	Content    string    `gorm:"column:content;type:text" json:"content"`
	CreateTime time.Time `gorm:"column:create_time;autoCreateTime" json:"create_time"`
	UpdateTime time.Time `gorm:"column:update_time;autoUpdateTime" json:"update_time"`
}

func (WorkOrder) TableName() string { return "work_order" }

// StatSummary 原始统计沉淀（基础冻结表，无 tenant_id；租户维度走 StatSummaryTenant）
type StatSummary struct {
	SummaryID  int64           `gorm:"column:summary_id;primaryKey;autoIncrement" json:"summary_id"`
	StatDate   time.Time       `gorm:"column:stat_date;type:date;index:idx_stat_date_type,priority:1" json:"stat_date"`
	StatType   string          `gorm:"column:stat_type;size:32;index:idx_stat_date_type,priority:2" json:"stat_type"`
	StatValue  decimal.Decimal `gorm:"column:stat_value;type:decimal(15,2)" json:"stat_value"`
	CreateTime time.Time       `gorm:"column:create_time;autoCreateTime" json:"create_time"`
}

func (StatSummary) TableName() string { return "stat_summary" }

// DeviceSecret 设备密钥（扩展表；定稿：独立扩展表，不改动基础 device_info）
// 用于 MQTT HMAC-SHA256 验签；不放入基础冻结表保持最小集
type DeviceSecret struct {
	DeviceID     string    `gorm:"column:device_id;primaryKey;size:64" json:"device_id"`
	DeviceSecret string    `gorm:"column:device_secret;size:128" json:"-"`
	Status       string    `gorm:"column:status;size:32;default:active" json:"status"`
	CreateTime   time.Time `gorm:"column:create_time;autoCreateTime" json:"create_time"`
	UpdateTime   time.Time `gorm:"column:update_time;autoUpdateTime" json:"update_time"`
}

func (DeviceSecret) TableName() string { return "device_secret" }
