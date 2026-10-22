package service

import (
	"context"
	"errors"

	"gorm.io/gorm"

	"bizflow/internal/ledger"
	"bizflow/internal/model"
)

// ErrLedgerBroken 断链：记录 prev_hash/seq 不连续（T4 §4.2），被判污染/断裂
var ErrLedgerBroken = errors.New("ledger: chain broken")

// LedgerStore 见证链存储接口（T4）：reconcile / ingest service 依赖此接口，便于单测内存替换。
// LedgerRecordRepo 为 gorm 实现；测试用内存实现。
type LedgerStore interface {
	GetAnchor(ctx context.Context, deviceID string) (*model.DeviceLedgerAnchor, error)
	CreateRecord(ctx context.Context, rec *model.LedgerRecord) error
	UpsertAnchor(ctx context.Context, a *model.DeviceLedgerAnchor) error
	GetByBizFlowID(ctx context.Context, bizFlowID string) (*model.LedgerRecord, error)
	GetByClientReq(ctx context.Context, clientReqID, deviceID string) (*model.LedgerRecord, error)
	RangeByDevice(ctx context.Context, deviceID string, fromSeq, toSeq uint32) ([]model.LedgerRecord, error)
	GetVerifyKey(ctx context.Context, idx int32) (*model.CaneVerifyKey, error)
	CreateWorkOrder(ctx context.Context, wo *model.WorkOrder) error
	IngestAtomic(ctx context.Context, rec model.LedgerRecord, origin string) error
}

// FlowStore 业务流水只读接口（T4）：对账查 trace_flow 终态。
type FlowStore interface {
	GetByBizFlowID(ctx context.Context, bizFlowID string) (*model.TraceFlow, error)
}

// LedgerRecordRepo gorm 实现 LedgerStore（T4 §4 / §7）
// 仅承接 CRITICAL 增量（方向 A 封套），不碰既有基础冻结表 trace_flow（T4 §6 红线）。
type LedgerRecordRepo struct {
	db *gorm.DB
}

func NewLedgerRecordRepo(db *gorm.DB) *LedgerRecordRepo { return &LedgerRecordRepo{db: db} }

func (r *LedgerRecordRepo) GetAnchor(ctx context.Context, deviceID string) (*model.DeviceLedgerAnchor, error) {
	var a model.DeviceLedgerAnchor
	err := r.db.WithContext(ctx).Where("device_id = ?", deviceID).First(&a).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	return &a, err
}

func (r *LedgerRecordRepo) CreateRecord(ctx context.Context, rec *model.LedgerRecord) error {
	return r.db.WithContext(ctx).Create(rec).Error
}

func (r *LedgerRecordRepo) UpsertAnchor(ctx context.Context, a *model.DeviceLedgerAnchor) error {
	return r.db.WithContext(ctx).Save(a).Error
}

func (r *LedgerRecordRepo) GetByBizFlowID(ctx context.Context, bizFlowID string) (*model.LedgerRecord, error) {
	var rec model.LedgerRecord
	err := r.db.WithContext(ctx).Where("biz_flow_id = ?", bizFlowID).First(&rec).Error
	return &rec, err
}

func (r *LedgerRecordRepo) GetByClientReq(ctx context.Context, clientReqID, deviceID string) (*model.LedgerRecord, error) {
	var rec model.LedgerRecord
	err := r.db.WithContext(ctx).Where("client_req_id = ? AND device_id = ?", clientReqID, deviceID).First(&rec).Error
	return &rec, err
}

func (r *LedgerRecordRepo) RangeByDevice(ctx context.Context, deviceID string, fromSeq, toSeq uint32) ([]model.LedgerRecord, error) {
	var recs []model.LedgerRecord
	err := r.db.WithContext(ctx).
		Where("device_id = ? AND seq >= ? AND seq <= ?", deviceID, fromSeq, toSeq).
		Order("seq ASC").Find(&recs).Error
	return recs, err
}

func (r *LedgerRecordRepo) GetVerifyKey(ctx context.Context, idx int32) (*model.CaneVerifyKey, error) {
	var k model.CaneVerifyKey
	err := r.db.WithContext(ctx).Where("pubkey_idx = ? AND status = 'active'", idx).First(&k).Error
	return &k, err
}

func (r *LedgerRecordRepo) CreateWorkOrder(ctx context.Context, wo *model.WorkOrder) error {
	return r.db.WithContext(ctx).Create(wo).Error
}

// brokenRecordError 断链/篡改的内部载体：把记录与原因带出事务，
// 使异常工单能在主事务回滚之后用独立事务落库（T12 修复）。
type brokenRecordError struct {
	rec    model.LedgerRecord
	reason string
}

func (e *brokenRecordError) Error() string { return "ledger: " + e.reason }

// IngestAtomic 单条摄入事务（T4 §4.2 / 路线 A）：hash 自洽校验 → 续链判定 → 落库 + 更新锚点；
// 断链/篡改 → 写 abnormal_ledger 工单并返回 ErrLedgerBroken（绝不放行）。
//
// origin 区分来源（路线 A）："cane" 源由调用方（IngestCane）完成 cane 域自洽校验，
// 本函数仅做续链判定 + 落库，且锚点为空时尾值用 cane 域创世哈希（CaneGenesisHash）；
// 其它（"bizflow" 等）走既有 bizflow 域自洽校验 + GenesisHash(deviceID) 创世。
//
// T12 修复：异常工单原先写在主事务内，而返回 ErrLedgerBroken 会令整个事务回滚，
// 工单被一起撤掉——「断链绝不放行」做到了，但「断链必须留痕」（T4 §4.2）静默失效。
// 现改为：事务内只做判定并带出 brokenRecordError，工单在回滚后用独立事务补写。
func (r *LedgerRecordRepo) IngestAtomic(ctx context.Context, rec model.LedgerRecord, origin string) error {
	err := r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		repo := &LedgerRecordRepo{db: tx}
		// hash 自洽校验（bizflow 源；cane 源已在 IngestCane 完成设备侧校验）
		if origin != "cane" {
			computed := ledger.ComputeRecordHash(
				rec.PrevHash, rec.Version, rec.Seq, rec.TsUptimeMs, rec.TsUtc,
				rec.ClockTrust, rec.Len, rec.ImplID, rec.ImplBuildTag, rec.ConfigHash,
				rec.BizFlowID, rec.ClientReqID, rec.AmountFen, rec.PayType, rec.FlowState, rec.TxnResult,
			)
			if computed != rec.Hash {
				return &brokenRecordError{rec: rec, reason: "hash mismatch"}
			}
		}
		anchor, err := repo.GetAnchor(ctx, rec.DeviceID)
		if err != nil {
			return err
		}
		var tailHash string
		var tailSeq uint32
		if anchor == nil {
			if origin == "cane" {
				tailHash = ledger.CaneGenesisHash()
			} else {
				tailHash = ledger.GenesisHash(rec.DeviceID)
			}
			tailSeq = 0
		} else {
			tailHash = anchor.ChainTailHash
			tailSeq = anchor.ChainTailSeq
		}
		// 续链判定（方向 A §3.4 / T4 §4.2）
		if err := ledger.VerifyContinuity(rec.Hash, rec.PrevHash, tailHash, rec.Seq, tailSeq); err != nil {
			return &brokenRecordError{rec: rec, reason: err.Error()}
		}
		if err := repo.CreateRecord(ctx, &rec); err != nil {
			return err
		}
		return repo.UpsertAnchor(ctx, &model.DeviceLedgerAnchor{
			DeviceID:      rec.DeviceID,
			ChainTailHash: rec.Hash,
			ChainTailSeq:  rec.Seq,
		})
	})

	// 断链/篡改：主事务已回滚，此处用独立事务补写异常工单（绝不被回滚撤掉）
	var broken *brokenRecordError
	if errors.As(err, &broken) {
		if werr := r.writeBrokenWorkOrder(ctx, broken.rec, broken.reason); werr != nil {
			return werr
		}
		return ErrLedgerBroken
	}
	return err
}

// writeBrokenWorkOrder 以独立事务写断链/篡改异常工单。
// 独立事务是必需的：调用方主事务此时已回滚，若共用同一连接会写入失败或被撤销。
func (r *LedgerRecordRepo) writeBrokenWorkOrder(ctx context.Context, rec model.LedgerRecord, reason string) error {
	return r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		return (&LedgerRecordRepo{db: tx}).CreateWorkOrder(ctx, brokenWO(rec, reason))
	})
}

// brokenWO 构造断链/篡改异常工单（复用既有 WorkOrder 模型，不新增字段）
func brokenWO(rec model.LedgerRecord, reason string) *model.WorkOrder {
	return &model.WorkOrder{
		BizFlowID: rec.BizFlowID,
		DeviceID:  rec.DeviceID,
		OrderType: "abnormal_ledger",
		Status:    "open",
		Content:   reason,
	}
}
