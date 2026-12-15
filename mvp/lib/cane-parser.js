"use strict";

// cane_txn_t 16B 定长 payload（BE） + bizflow 封套映射（路线 A）
// 对齐 Go internal/service/ledger_ingest.go:mapCaneTxnToLedger
//
// 字节布局（lightapp.h:381）：
//   magic(2) | biz_type(1) | pay_type(1) | result(1) | rsv(1)
//   | amount_fen(4) | err_code(2) | req_id(4)  = 16B
// 注：Go 里 err_code 未用于映射，但 parseCaneTxn 完整解出便于上游核验。

exports.CANE_TXN_MAGIC = 0x5443;   // "TC"
exports.CANE_TXN_SIZE  = 16;
exports.CANE_IMPL_ID   = 2;        // ledger.ImplCaneCloud（cane 云端专属）

// ---------------------------------------------------------------------------
// 纯映射函数
// ---------------------------------------------------------------------------

/** result(u8) → bizflow 终态字符串
 *  0→success, 1→failed, 2→unknown, 其他→unknown */
function mapTxnResult(result) {
    switch (result) {
        case 0: return "success";
        case 1: return "failed";
        case 2: return "unknown";
        default: return "unknown";
    }
}
exports.mapTxnResult = mapTxnResult;

/** result(u8) → bizflow 流程状态（派生）
 *  0→paid, 1→failed, 2→pending_unknown, 其他→unknown */
function mapFlowState(result) {
    switch (result) {
        case 0: return "paid";
        case 1: return "failed";
        case 2: return "pending_unknown";
        default: return "unknown";
    }
}
exports.mapFlowState = mapFlowState;

/** pay_type(u8) → bizflow 支付方式字符串
 *  1→"nfc_tap"，未知码落为十进制字符串（不臆造语义） */
function mapPayType(pt) {
    return pt === 1 ? "nfc_tap" : String(pt);
}
exports.mapPayType = mapPayType;

// ---------------------------------------------------------------------------
// cane_txn_t payload 解析
// ---------------------------------------------------------------------------

/** 输入 Buffer(16B)，返回结构化 cane_txn_t 对象。长度/magic 不符 throw。 */
function parseCaneTxn(payload) {
    if (!Buffer.isBuffer(payload)) {
        throw new TypeError("payload must be a Buffer");
    }
    if (payload.length !== exports.CANE_TXN_SIZE) {
        throw new Error("cane payload size != 16");
    }
    const magic = payload.readUInt16BE(0);
    if (magic !== exports.CANE_TXN_MAGIC) {
        throw new Error("cane txn magic mismatch");
    }
    return {
        magic,
        bizType:    payload.readUInt8(2),
        payType:    payload.readUInt8(3),
        result:     payload.readUInt8(4),
        rsv:        payload.readUInt8(5),
        amountFen:  payload.readUInt32BE(6),
        errCode:    payload.readUInt16BE(10),
        reqId:      payload.readUInt32BE(12),
    };
}
exports.parseCaneTxn = parseCaneTxn;

// ---------------------------------------------------------------------------
// bizflow 封套映射（mapCaneTxnToLedger 的 Node 版）
// ---------------------------------------------------------------------------

/** 把 cane 源摄入记录映射为 bizflow LedgerRecord（不含 DB 字段）。
 *  opts = { prevHash, seq, tsUptimeMs, clockTrust, payload, deviceID, implID=2 }
 *  - clockTrust > 255 → throw "clock_trust exceeds 1B width"
 *  - payload 非 16B / magic 不符 → throw（透传 parseCaneTxn）
 *  Hash 透传 opts.hash（Go 版本里 r.Hash 是 cane 域哈希，不自洽校验在上游做） */
function mapCaneTxnToRecord(opts) {
    if (!opts || typeof opts !== "object") throw new TypeError("opts required");

    // 默认值
    const implID   = opts.implID != null ? opts.implID : exports.CANE_IMPL_ID;
    const version  = 1;             // 本仓封套版本
    const tsUtc    = 0;             // cane 设备侧无墙钟 UTC
    const clockTrustRaw = Number(opts.clockTrust);
    if (!Number.isInteger(clockTrustRaw) || clockTrustRaw < 0) {
        throw new Error("clockTrust must be non-negative integer");
    }
    if (clockTrustRaw > 0xFF) {
        throw new Error("clock_trust exceeds 1B width");
    }
    const clockTrust = clockTrustRaw;

    // 解析 payload（内部校验 16B + magic）
    const txn = parseCaneTxn(opts.payload);

    const seq  = opts.seq;
    const deviceID = opts.deviceID;

    return {
        DeviceID:     deviceID,
        Seq:          seq,
        Version:      version,
        TsUptimeMs:   opts.tsUptimeMs,
        TsUtc:        tsUtc,
        ClockTrust:   clockTrust,
        Len:          txn && exports.CANE_TXN_SIZE,   // 恒为 16
        PrevHash:     opts.prevHash,
        Hash:         opts.hash != null ? opts.hash : opts.prevHash, // cane 域哈希透传
        ImplID:       implID,
        ImplBuildTag: "",
        ConfigHash:   "",
        BizFlowID:    deviceID + "-" + String(seq),
        ClientReqID:  String(txn.reqId),
        AmountFen:    txn.amountFen,     // int64 语义，JS Number 可安全承载（≤2^53）
        PayType:      mapPayType(txn.payType),
        FlowState:    mapFlowState(txn.result),
        TxnResult:    mapTxnResult(txn.result),
    };
}
exports.mapCaneTxnToRecord = mapCaneTxnToRecord;
