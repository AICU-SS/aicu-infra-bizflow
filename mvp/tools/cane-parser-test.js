"use strict";
// cane-parser 测试
// 对拍 Go internal/service/ledger_ingest_cane_test.go 的黄金向量 + 边界

const assert = require("assert");
const cp = require("../lib/cane-parser.js");

// ---------- 辅助 ----------
function mkPayload(bizType, payType, result, amountFen, reqId) {
    const p = Buffer.alloc(cp.CANE_TXN_SIZE, 0);
    p.writeUInt16BE(cp.CANE_TXN_MAGIC, 0);   // "TC"
    p.writeUInt8(bizType,  2);
    p.writeUInt8(payType,  3);
    p.writeUInt8(result,   4);
    // p[5]  rsv  = 0
    p.writeUInt32BE(amountFen >>> 0, 6);     // 保证 unsigned
    // err_code p[10..11] = 0
    p.writeUInt32BE(reqId >>> 0, 12);
    return p;
}

let pass = 0, fail = 0;
function t(name, fn) {
    try { fn(); pass++; console.log("  PASS  " + name); }
    catch (e) { fail++; console.error("  FAIL  " + name + "  -> " + e.message); }
}

// =====================================================================
// 1. 基础常量
// =====================================================================
console.log("[constants]");
t("CANE_TXN_MAGIC = 0x5443", () => assert.strictEqual(cp.CANE_TXN_MAGIC, 0x5443));
t("CANE_TXN_SIZE = 16",       () => assert.strictEqual(cp.CANE_TXN_SIZE, 16));
t("CANE_IMPL_ID  = 2",        () => assert.strictEqual(cp.CANE_IMPL_ID, 2));

// =====================================================================
// 2. mapTxnResult / mapFlowState / mapPayType 纯映射矩阵
// =====================================================================
console.log("[mappers]");
t("mapTxnResult 0->success",  () => assert.strictEqual(cp.mapTxnResult(0), "success"));
t("mapTxnResult 1->failed",   () => assert.strictEqual(cp.mapTxnResult(1), "failed"));
t("mapTxnResult 2->unknown",  () => assert.strictEqual(cp.mapTxnResult(2), "unknown"));
t("mapTxnResult 99->unknown (default)", () => assert.strictEqual(cp.mapTxnResult(99), "unknown"));

t("mapFlowState 0->paid",            () => assert.strictEqual(cp.mapFlowState(0), "paid"));
t("mapFlowState 1->failed",          () => assert.strictEqual(cp.mapFlowState(1), "failed"));
t("mapFlowState 2->pending_unknown", () => assert.strictEqual(cp.mapFlowState(2), "pending_unknown"));
t("mapFlowState 7->unknown (default)", () => assert.strictEqual(cp.mapFlowState(7), "unknown"));

t("mapPayType 1->nfc_tap", () => assert.strictEqual(cp.mapPayType(1), "nfc_tap"));
t("mapPayType 99->\"99\"", () => assert.strictEqual(cp.mapPayType(99), "99"));
t("mapPayType 0->\"0\"",   () => assert.strictEqual(cp.mapPayType(0), "0"));

// =====================================================================
// 3. parseCaneTxn 基础解析
// =====================================================================
console.log("[parseCaneTxn]");
{
    const p = mkPayload(/*biz=*/1, /*pay=*/1, /*res=*/0, /*amt=*/500, /*rid=*/12345);
    const r = cp.parseCaneTxn(p);
    t("magic = 0x5443",  () => assert.strictEqual(r.magic, 0x5443));
    t("bizType = 1",     () => assert.strictEqual(r.bizType, 1));
    t("payType = 1",     () => assert.strictEqual(r.payType, 1));
    t("result = 0",      () => assert.strictEqual(r.result, 0));
    t("rsv = 0",         () => assert.strictEqual(r.rsv, 0));
    t("amountFen = 500", () => assert.strictEqual(r.amountFen, 500));
    t("errCode = 0",     () => assert.strictEqual(r.errCode, 0));
    t("reqId = 12345",   () => assert.strictEqual(r.reqId, 12345));
}

t("parseCaneTxn 短 payload throw", () => {
    assert.throws(() => cp.parseCaneTxn(Buffer.alloc(10, 0)), /cane payload size != 16/);
});
t("parseCaneTxn 长 payload throw", () => {
    assert.throws(() => cp.parseCaneTxn(Buffer.alloc(20, 0)), /cane payload size != 16/);
});
t("parseCaneTxn magic 错 throw", () => {
    const bad = Buffer.alloc(16, 0); // magic=0
    assert.throws(() => cp.parseCaneTxn(bad), /cane txn magic mismatch/);
});
t("parseCaneTxn 非 Buffer throw", () => {
    assert.throws(() => cp.parseCaneTxn([0x54, 0x43]), /payload must be a Buffer/);
});

// =====================================================================
// 4. 黄金向量：对齐 Go TestIngestCane_GenesisThenChain 的两条记录
// =====================================================================
console.log("[golden vectors — Go TestIngestCane_GenesisThenChain]");

// --- rec1：result=0 (success/paid), amount=500, reqId=12345 ---
{
    const genesisHash = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
    const payload = mkPayload(1, 1, 0, 500, 12345);
    const rec = cp.mapCaneTxnToRecord({
        prevHash:   genesisHash,
        seq:        1,
        tsUptimeMs: 1000,
        clockTrust: 1,
        payload,
        deviceID:   "DEV_CANE",
        hash:       "rec1_hash_hex",
    });
    t("rec1.DeviceID = DEV_CANE",    () => assert.strictEqual(rec.DeviceID, "DEV_CANE"));
    t("rec1.Seq = 1",                () => assert.strictEqual(rec.Seq, 1));
    t("rec1.Version = 1",            () => assert.strictEqual(rec.Version, 1));
    t("rec1.TsUptimeMs = 1000",      () => assert.strictEqual(rec.TsUptimeMs, 1000));
    t("rec1.TsUtc = 0",              () => assert.strictEqual(rec.TsUtc, 0));
    t("rec1.ClockTrust = 1",         () => assert.strictEqual(rec.ClockTrust, 1));
    t("rec1.Len = 16",               () => assert.strictEqual(rec.Len, 16));
    t("rec1.PrevHash 透传",          () => assert.strictEqual(rec.PrevHash, genesisHash));
    t("rec1.Hash 透传 cane 域",      () => assert.strictEqual(rec.Hash, "rec1_hash_hex"));
    t("rec1.ImplID = 2",             () => assert.strictEqual(rec.ImplID, 2));
    t("rec1.ImplBuildTag = ''",      () => assert.strictEqual(rec.ImplBuildTag, ""));
    t("rec1.ConfigHash = ''",        () => assert.strictEqual(rec.ConfigHash, ""));
    t("rec1.BizFlowID = DEV_CANE-1", () => assert.strictEqual(rec.BizFlowID, "DEV_CANE-1"));
    t("rec1.ClientReqID = \"12345\"",() => assert.strictEqual(rec.ClientReqID, "12345"));
    t("rec1.AmountFen = 500",        () => assert.strictEqual(rec.AmountFen, 500));
    t("rec1.PayType = nfc_tap",      () => assert.strictEqual(rec.PayType, "nfc_tap"));
    t("rec1.FlowState = paid",       () => assert.strictEqual(rec.FlowState, "paid"));
    t("rec1.TxnResult = success",    () => assert.strictEqual(rec.TxnResult, "success"));
}

// --- rec2：result=2 (unknown/pending_unknown), amount=0, reqId=999 ---
{
    const prevHash = "rec1_hash_hex";
    const payload = mkPayload(1, 1, 2, 0, 999);
    const rec = cp.mapCaneTxnToRecord({
        prevHash,
        seq:        2,
        tsUptimeMs: 2000,
        clockTrust: 1,
        payload,
        deviceID:   "DEV_CANE",
        hash:       "rec2_hash_hex",
    });
    t("rec2.BizFlowID = DEV_CANE-2", () => assert.strictEqual(rec.BizFlowID, "DEV_CANE-2"));
    t("rec2.ClientReqID = \"999\"",  () => assert.strictEqual(rec.ClientReqID, "999"));
    t("rec2.AmountFen = 0",          () => assert.strictEqual(rec.AmountFen, 0));
    t("rec2.PayType = nfc_tap",      () => assert.strictEqual(rec.PayType, "nfc_tap"));
    t("rec2.TxnResult = unknown",    () => assert.strictEqual(rec.TxnResult, "unknown"));
    t("rec2.FlowState = pending_unknown", () => assert.strictEqual(rec.FlowState, "pending_unknown"));
    t("rec2.ImplID = 2",             () => assert.strictEqual(rec.ImplID, 2));
}

// --- 未知 pay_type 落地十进制字符串 ---
{
    const payload = mkPayload(1, 42, 0, 1, 1);
    const rec = cp.mapCaneTxnToRecord({
        prevHash: "h", seq: 3, tsUptimeMs: 3000, clockTrust: 1,
        payload, deviceID: "DEV_CANE", hash: "h3",
    });
    t("unknown pay_type=42 → \"42\"", () => assert.strictEqual(rec.PayType, "42"));
}

// =====================================================================
// 5. 边界 & 守卫（对齐 Go ClockTrustWidthGuard / MagicGuard / MalformedPayload）
// =====================================================================
console.log("[boundary guards]");

// clockTrust 边界：255 放行，256 拒
{
    const payload = mkPayload(1, 1, 0, 100, 7);
    t("clockTrust=255 放行", () => {
        const r = cp.mapCaneTxnToRecord({
            prevHash: "h", seq: 1, tsUptimeMs: 1000, clockTrust: 255,
            payload, deviceID: "DEV_CANE", hash: "h1",
        });
        assert.strictEqual(r.ClockTrust, 255);
    });
    t("clockTrust=256 throw 1B width", () => {
        assert.throws(() => cp.mapCaneTxnToRecord({
            prevHash: "h", seq: 1, tsUptimeMs: 1000, clockTrust: 256,
            payload, deviceID: "DEV_CANE", hash: "h1",
        }), /clock_trust exceeds 1B width/);
    });
    t("clockTrust=0 放行", () => {
        const r = cp.mapCaneTxnToRecord({
            prevHash: "h", seq: 1, tsUptimeMs: 1000, clockTrust: 0,
            payload, deviceID: "DEV_CANE", hash: "h1",
        });
        assert.strictEqual(r.ClockTrust, 0);
    });
}

// 坏 payload → 16B / magic 不符
t("mapCaneTxnToRecord 短 payload throw", () => {
    assert.throws(() => cp.mapCaneTxnToRecord({
        prevHash: "h", seq: 1, tsUptimeMs: 1000, clockTrust: 1,
        payload: Buffer.alloc(10, 0), deviceID: "X", hash: "h",
    }), /cane payload size != 16/);
});
t("mapCaneTxnToRecord magic=0 throw", () => {
    assert.throws(() => cp.mapCaneTxnToRecord({
        prevHash: "h", seq: 1, tsUptimeMs: 1000, clockTrust: 1,
        payload: Buffer.alloc(16, 0), deviceID: "X", hash: "h",
    }), /cane txn magic mismatch/);
});

// amount_fen 最大 / req_id 最大（4B unsigned 边界）
{
    const payload = mkPayload(1, 1, 1, 0xFFFFFFFF, 0xFFFFFFFF);
    const rec = cp.mapCaneTxnToRecord({
        prevHash: "h", seq: 99, tsUptimeMs: 999999, clockTrust: 1,
        payload, deviceID: "DEV_MAX", hash: "hMax",
    });
    t("amountFen 4B max = 4294967295", () => assert.strictEqual(rec.AmountFen, 4294967295));
    t("ClientReqID = \"4294967295\"",  () => assert.strictEqual(rec.ClientReqID, "4294967295"));
    t("TxnResult = failed",            () => assert.strictEqual(rec.TxnResult, "failed"));
    t("FlowState = failed",            () => assert.strictEqual(rec.FlowState, "failed"));
    t("BizFlowID = DEV_MAX-99",       () => assert.strictEqual(rec.BizFlowID, "DEV_MAX-99"));
}

// implID 默认 2；可覆盖
{
    const payload = mkPayload(1, 1, 0, 1, 1);
    t("implID 默认 2", () => {
        const r = cp.mapCaneTxnToRecord({
            prevHash: "h", seq: 1, tsUptimeMs: 1000, clockTrust: 1,
            payload, deviceID: "D", hash: "h",
        });
        assert.strictEqual(r.ImplID, 2);
    });
    t("implID 可覆盖为 3", () => {
        const r = cp.mapCaneTxnToRecord({
            prevHash: "h", seq: 1, tsUptimeMs: 1000, clockTrust: 1,
            payload, deviceID: "D", hash: "h", implID: 3,
        });
        assert.strictEqual(r.ImplID, 3);
    });
}

// opts 非法
t("mapCaneTxnToRecord opts=null throw", () => {
    assert.throws(() => cp.mapCaneTxnToRecord(null), /opts required/);
});

// =====================================================================
// 汇总
// =====================================================================
console.log(`\n${"=".repeat(40)}`);
console.log(`  ${pass} passed, ${fail} failed`);
console.log(`${"=".repeat(40)}`);
process.exit(fail === 0 ? 0 : 1);
