package model

import (
	"time"

	"github.com/shopspring/decimal"
)

// Tenant 租户（含合并扩展字段）
// 约束：merge_status='merged' 时业务路由拦截，禁止新建交易
type Tenant struct {
	TenantID            int64      `gorm:"column:tenant_id;primaryKey;autoIncrement" json:"tenant_id"`
	TenantCode          string     `gorm:"column:tenant_code;uniqueIndex;size:64" json:"tenant_code"`
	TenantName          string     `gorm:"column:tenant_name;size:128" json:"tenant_name"`
	TenantType          string     `gorm:"column:tenant_type;size:32;index" json:"tenant_type"` // mall_self/external_op
	ParentTenantID      *int64     `gorm:"column:parent_tenant_id;index" json:"parent_tenant_id"`
	MergeParentTenantID *int64     `gorm:"column:merge_parent_tenant_id;index" json:"merge_parent_tenant_id"`
	MergeTime           *time.Time `gorm:"column:merge_time" json:"merge_time"`
	MergeStatus         string     `gorm:"column:merge_status;size:32;default:normal" json:"merge_status"` // normal/merged
	Status              string     `gorm:"column:status;size:32;default:active" json:"status"`             // active/disabled
	CreateTime          time.Time  `gorm:"column:create_time;autoCreateTime" json:"create_time"`
	UpdateTime          time.Time  `gorm:"column:update_time;autoUpdateTime" json:"update_time"`
}

func (Tenant) TableName() string { return "tenant" }

// BizFlowMap 交易快照（只读封存）
// 约束：禁止 UPDATE/DELETE，由 Repository 层封装约束，不暴露 update/delete 接口（不用数据库触发器）
type BizFlowMap struct {
	BizFlowID    string    `gorm:"column:biz_flow_id;primaryKey;size:64" json:"biz_flow_id"`
	TenantID     int64     `gorm:"column:tenant_id;index" json:"tenant_id"`
	DeviceID     string    `gorm:"column:device_id;size:64;index" json:"device_id"`
	TraceFlowID  int64     `gorm:"column:trace_flow_id;index" json:"trace_flow_id"`
	ClientReqID  string    `gorm:"column:client_req_id;size:64;index" json:"client_req_id"` // 设备级幂等键
	SnapshotTime time.Time `gorm:"column:snapshot_time;index" json:"snapshot_time"`
}

func (BizFlowMap) TableName() string { return "biz_flow_map" }

// DeviceTenantBind 设备当前归属（单设备单条；合并/过户仅改此表）
// 约束：每次更新必须同步插入一条 device_tenant_bind_log 日志，代码层强制
type DeviceTenantBind struct {
	DeviceID   string    `gorm:"column:device_id;primaryKey;size:64" json:"device_id"`
	TenantID   int64     `gorm:"column:tenant_id;index" json:"tenant_id"`
	BindTime   time.Time `gorm:"column:bind_time;autoCreateTime" json:"bind_time"`
	UpdateTime time.Time `gorm:"column:update_time;autoUpdateTime" json:"update_time"`
}

func (DeviceTenantBind) TableName() string { return "device_tenant_bind" }

// DeviceTenantBindLog 设备过户日志（审计空档期归属链；最新一条 valid_to=NULL 为当前生效）
type DeviceTenantBindLog struct {
	LogID       int64      `gorm:"column:log_id;primaryKey;autoIncrement" json:"log_id"`
	DeviceID    string     `gorm:"column:device_id;size:64;index" json:"device_id"`
	OldTenantID *int64     `gorm:"column:old_tenant_id" json:"old_tenant_id"`
	NewTenantID int64      `gorm:"column:new_tenant_id" json:"new_tenant_id"`
	OperateTime time.Time  `gorm:"column:operate_time;autoCreateTime" json:"operate_time"`
	Operator    string     `gorm:"column:operator;size:64" json:"operator"`
	ValidFrom   time.Time  `gorm:"column:valid_from;index" json:"valid_from"`
	ValidTo     *time.Time `gorm:"column:valid_to" json:"valid_to"` // NULL=当前生效
}

func (DeviceTenantBindLog) TableName() string { return "device_tenant_bind_log" }

// StatSummaryTenant 租户维度统计
type StatSummaryTenant struct {
	SummaryID           int64           `gorm:"column:summary_id;primaryKey;autoIncrement" json:"summary_id"`
	TenantID            int64           `gorm:"column:tenant_id;index" json:"tenant_id"`
	MergeParentTenantID *int64          `gorm:"column:merge_parent_tenant_id;index" json:"merge_parent_tenant_id"`
	StatDate            time.Time       `gorm:"column:stat_date;type:date" json:"stat_date"`
	StatType            string          `gorm:"column:stat_type;size:32" json:"stat_type"`
	StatValue           decimal.Decimal `gorm:"column:stat_value;type:decimal(15,2)" json:"stat_value"`
	CreateTime          time.Time       `gorm:"column:create_time;autoCreateTime" json:"create_time"`
	UpdateTime          time.Time       `gorm:"column:update_time;autoUpdateTime" json:"update_time"`
}

func (StatSummaryTenant) TableName() string { return "stat_summary_tenant" }
