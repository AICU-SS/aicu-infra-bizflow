package main

// BizFlow 端到端联调工具
// 用法：go run ./cmd/e2e
// 前置：deploy 三件套已启动（docker compose up -d），服务已运行（go run ./cmd/server）
// 流程：健康检查 → 登录 → 设备开单 → 幂等验证 → MQTT confirm（HMAC 签名）→ SQL 校验 → 权限隔离
//      → 见证链摄入（bizflow 源 + cane 源，填全算力归因段）
// 种子数据见 deploy/init.sql：DEV_MALL_001 → 星巴克(tenant 2)，密钥/账号均为测试值

import (
	"bytes"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"time"

	mqtt "github.com/eclipse/paho.mqtt.golang"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"

	"bizflow/internal/ledger"
)

const (
	baseURL     = "http://127.0.0.1:8080"
	brokerAddr  = "tcp://127.0.0.1:1883"
	pgDSN       = "host=127.0.0.1 port=5432 user=bizflow password=bizflow123 dbname=bizflow sslmode=disable"
	deviceID    = "DEV_MALL_001"
	deviceSec   = "secret-starbucks-01-xkcd-1234567890abcdef1234567890abcdef1234567890"
	clientReqID = "REQ_STB_0001"
	amountFen   = int64(10000) // 100.00 元
	password    = "Bizflow@2026"
)

var pass, fail int

func ok(msg string)  { pass++; fmt.Printf("  ✅ %s\n", msg) }
func bad(msg string) { fail++; fmt.Printf("  ❌ %s\n", msg) }

func main() {
	fmt.Println("=== BizFlow 端到端联调 ===")

	// [1] 健康检查
	fmt.Println("[1/8] 健康检查")
	code, body := httpGet(baseURL + "/health")
	if code == 200 && bytes.Contains(body, []byte(`"ok"`)) {
		ok("服务在线: " + string(body))
	} else {
		bad(fmt.Sprintf("health=%d body=%s", code, body))
		os.Exit(1)
	}

	// [2] 登录
	fmt.Println("[2/8] 登录（JWT 签发，不含租户信息）")
	adminTok := login("mall_admin")
	merchTok := login("merchant_01")
	if adminTok == "" || merchTok == "" {
		bad("登录失败，终止")
		os.Exit(1)
	}
	ok("mall_admin / merchant_01 登录成功")

	// [3] 设备开单
	fmt.Println("[3/8] 设备开单 init（HTTP，100.00 元）")
	bid := initFlow(clientReqID)
	if bid == "" {
		os.Exit(1)
	}
	ok(fmt.Sprintf("biz_flow_id = %s", bid))

	// [4] 幂等验证
	fmt.Println("[4/8] 幂等验证（重发相同 client_req_id）")
	bid2 := initFlow(clientReqID)
	if bid2 != "" && bid2 == bid {
		ok("返回相同 biz_flow_id，未重复建快照")
	} else {
		bad(fmt.Sprintf("幂等失败: %s vs %s", bid, bid2))
	}

	// [5] MQTT confirm
	fmt.Println("[5/8] MQTT confirm（HMAC-SHA256 签名 + nonce）")
	if err := publishConfirm(bid); err != nil {
		bad("发布失败: " + err.Error())
		os.Exit(1)
	}
	ok("confirm 已发布到 EMQX")
	fmt.Println("  等待异步钩子落库…")
	time.Sleep(2 * time.Second)

	// [6] SQL 校验
	fmt.Println("[6/8] SQL 校验")
	sqlVerify(bid)

	// [7] 权限隔离
	fmt.Println("[7/8] 权限隔离（merchant_01 越权应被 403）")
	permVerify(merchTok)

	// [8] 见证链摄入
	fmt.Println("[8/8] 见证链摄入（bizflow 源 + cane 源，填全算力归因段）")
	ledgerVerify()

	fmt.Printf("\n=== 结果: %d 通过 / %d 失败 ===\n", pass, fail)
	if fail > 0 {
		os.Exit(1)
	}
	fmt.Println("全部通过，把上面完整输出贴回给助手。")
}

// ---------- HTTP ----------

func httpGet(url string) (int, []byte) {
	resp, err := http.Get(url)
	if err != nil {
		return 0, []byte(err.Error())
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, b
}

func httpPostJSON(url string, token string, body any) (int, []byte) {
	data, _ := json.Marshal(body)
	req, err := http.NewRequest(http.MethodPost, url, bytes.NewReader(data))
	if err != nil {
		return 0, []byte(err.Error())
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0, []byte(err.Error())
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, b
}

func httpGetAuth(url, token string) (int, []byte) {
	req, _ := http.NewRequest(http.MethodGet, url, nil)
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0, []byte(err.Error())
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, b
}

// ---------- 业务步骤 ----------

func login(account string) string {
	code, body := httpPostJSON(baseURL+"/api/auth/login", "", map[string]any{
		"account": account, "password": password, "role_code": roleOf(account),
	})
	if code != 200 {
		bad(fmt.Sprintf("%s 登录: code=%d body=%s", account, code, body))
		return ""
	}
	var r struct {
		Token string `json:"token"`
	}
	_ = json.Unmarshal(body, &r)
	return r.Token
}

func roleOf(account string) string {
	switch account {
	case "mall_admin":
		return "mall_admin"
	case "merchant_01":
		return "merchant"
	case "supervisor":
		return "supervisor"
	default:
		return "merchant"
	}
}

// initFlow 设备开单（真实设备无 JWT，模拟不带 token）
func initFlow(reqID string) string {
	code, body := httpPostJSON(baseURL+"/api/devices/init", "", map[string]any{
		"client_req_id": reqID,
		"device_id":     deviceID,
		"amount_fen":    amountFen,
		"pay_type":      "wechat",
		"operator":      "cashier_zhang",
	})
	if code != 200 {
		bad(fmt.Sprintf("init: code=%d body=%s", code, body))
		return ""
	}
	var r struct {
		BizFlowID string `json:"biz_flow_id"`
	}
	_ = json.Unmarshal(body, &r)
	return r.BizFlowID
}

// publishConfirm 构造签名并发布 MQTT confirm
// sign = HMAC-SHA256(device_secret, biz_flow_id+client_req_id+device_id+ts+nonce)
func publishConfirm(bid string) error {
	ts := time.Now().Unix()
	nonce := randHex(16)

	raw := bid + clientReqID + deviceID + fmt.Sprintf("%d", ts) + nonce
	mac := hmac.New(sha256.New, []byte(deviceSec))
	mac.Write([]byte(raw))
	sign := hex.EncodeToString(mac.Sum(nil))

	payload, _ := json.Marshal(map[string]any{
		"biz_flow_id":   bid,
		"client_req_id": clientReqID,
		"device_id":     deviceID,
		"ts":            ts,
		"nonce":         nonce,
		"data":          map[string]any{},
		"sign":          sign,
	})

	opts := mqtt.NewClientOptions().AddBroker(brokerAddr)
	opts.SetClientID("e2e-probe-" + randHex(4))
	opts.SetConnectTimeout(5 * time.Second)
	cli := mqtt.NewClient(opts)
	tok := cli.Connect()
	tok.Wait()
	if tok.Error() != nil {
		return tok.Error()
	}
	defer cli.Disconnect(100)

	topic := "bizflow/cashier/" + deviceID + "/confirm"
	pt := cli.Publish(topic, 1, false, payload)
	pt.Wait()
	return pt.Error()
}

func randHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// ---------- SQL 校验 ----------

func sqlVerify(bid string) {
	db, err := gorm.Open(postgres.Open(pgDSN), &gorm.Config{})
	if err != nil {
		bad("连接 PG 失败: " + err.Error())
		return
	}

	// 1) trace_flow 状态
	var tf []map[string]any
	db.Raw(`SELECT biz_flow_id, device_id, amount, status, biz_step,
	        complete_time IS NOT NULL AS completed
	        FROM trace_flow WHERE biz_flow_id = ?`, bid).Scan(&tf)
	printRows("trace_flow（期望 status=done biz_step=3 completed=true）", tf)
	if len(tf) == 1 {
		st, _ := tf[0]["status"].(string)
		bs := fmt.Sprintf("%v", tf[0]["biz_step"])
		if st == "done" && bs == "3" {
			ok("状态机推进到 Done")
		} else {
			bad(fmt.Sprintf("状态异常: status=%s biz_step=%s", st, bs))
		}
	} else {
		bad("trace_flow 未查到记录")
	}

	// 2) biz_flow_map 快照（应恰 1 条，tenant_id=2）
	var bm []map[string]any
	db.Raw(`SELECT biz_flow_id, tenant_id, device_id, client_req_id
	        FROM biz_flow_map WHERE biz_flow_id = ?`, bid).Scan(&bm)
	printRows("biz_flow_map（期望恰 1 条 tenant_id=2 快照冻结）", bm)
	if len(bm) == 1 {
		ok("快照有且仅 1 条")
	} else {
		bad(fmt.Sprintf("快照条数异常: %d", len(bm)))
	}

	// 3) work_order 对账工单（异步钩子）
	var wo []map[string]any
	db.Raw(`SELECT order_type, status, left(content, 60) AS content
	        FROM work_order WHERE biz_flow_id = ? ORDER BY order_id DESC LIMIT 5`, bid).Scan(&wo)
	printRows("work_order（期望含 reconcile 对账工单）", wo)

	// 4) 租户当日统计
	var ss []map[string]any
	db.Raw(`SELECT tenant_id, stat_date, stat_type, stat_value
	        FROM stat_summary_tenant ORDER BY summary_id DESC LIMIT 3`).Scan(&ss)
	printRows("stat_summary_tenant（期望 tenant_id=2 当日 +100.00）", ss)
}

func printRows(title string, rows []map[string]any) {
	fmt.Printf("  --- %s ---\n", title)
	for _, r := range rows {
		b, _ := json.Marshal(r)
		fmt.Printf("    %s\n", b)
	}
	if len(rows) == 0 {
		fmt.Println("    （无记录）")
	}
}

// ---------- 见证链摄入（T12 运行时联调 + T13 算力归因段） ----------

const (
	ingestURL = baseURL + "/api/ledger/ingest"
	// 生产者侧算力归因（specs v0.9 §3.3）。e2e 在此扮演"底座/生产者"：
	// 自行对**自己的**生效配置算指纹、填入归因段，再算链式哈希上送。
	// 关键红线：config_hash 由生产者算好并已进入其哈希输入域，服务端绝不改写
	// （改写 = 归因造假 + 哈希校验失败双重错误），见 docs/T13-*.md §4。
	e2eProducerBuildTag = "e2e-probe"
)

// ingestRec 上送记录（字段对齐 service.IngestRecord）
type ingestRec struct {
	Version      uint8  `json:"version"`
	Seq          uint32 `json:"seq"`
	TsUptimeMs   uint64 `json:"ts_uptime_ms"`
	TsUtc        int64  `json:"ts_utc"`
	ClockTrust   uint32 `json:"clock_trust"` // wire 宽域：cane 设备侧 4B（T10-A3）
	Len          uint32 `json:"len"`
	PrevHash     string `json:"prev_hash"`
	Hash         string `json:"hash"`
	ImplID       uint8  `json:"impl_id"`
	ImplBuildTag string `json:"impl_build_tag"`
	ConfigHash   string `json:"config_hash"`
	BizFlowID    string `json:"biz_flow_id"`
	ClientReqID  string `json:"client_req_id"`
	AmountFen    int64  `json:"amount_fen"`
	PayType      string `json:"pay_type"`
	FlowState    string `json:"flow_state"`
	TxnResult    string `json:"txn_result"`
	Origin       string `json:"origin"`
	PayloadHex   string `json:"payload_hex,omitempty"`
}

// producerConfigHash 模拟"生产者对自身生效配置算指纹"（截断 8B → 16 hex）
func producerConfigHash(tag string) string {
	sum := sha256.Sum256([]byte("bizflow-producer-config/" + tag))
	return hex.EncodeToString(sum[:8])
}

func openPG() *gorm.DB {
	db, err := gorm.Open(postgres.Open(pgDSN), &gorm.Config{})
	if err != nil {
		bad("连接 PG 失败: " + err.Error())
		return nil
	}
	return db
}

// chainTail 取设备当前链尾（锚点不存在 → seq 0 / 空哈希）
func chainTail(db *gorm.DB) (string, uint32) {
	var a struct {
		ChainTailHash string
		ChainTailSeq  uint32
	}
	db.Raw(`SELECT chain_tail_hash, chain_tail_seq FROM device_ledger_anchor WHERE device_id = ?`,
		deviceID).Scan(&a)
	return a.ChainTailHash, a.ChainTailSeq
}

// ingestBatch 批量上送并返回 accepted/broken
func ingestBatch(recs []ingestRec) (int, int) {
	ts := time.Now().Unix()
	nonce := randHex(16)
	acc, brk, _ := ingestBatchWithNonce(recs, ts, nonce, ingestSign(ts, nonce, recs))
	return acc, brk
}

// ingestBatchWithNonce 用指定 ts/nonce/sign 上送（T10 A1 重放测试用：
// 同 nonce 二次上送必须被 409 拒绝）。
func ingestBatchWithNonce(recs []ingestRec, ts int64, nonce, sign string) (int, int, int) {
	code, body := httpPostJSON(ingestURL, "", map[string]any{
		"device_id": deviceID,
		"ts":        ts,
		"nonce":     nonce,
		"sign":      sign,
		"records":   recs,
	})
	if code != 200 && code != http.StatusConflict {
		bad(fmt.Sprintf("ingest HTTP %d: %s", code, body))
		return -1, -1, code
	}
	var r struct {
		Accepted int `json:"accepted"`
		Broken   int `json:"broken"`
	}
	_ = json.Unmarshal(body, &r)
	return r.Accepted, r.Broken, code
}

// bizflowRec 构造一条 bizflow 源记录并自算哈希（含完整算力归因段）
func bizflowRec(prevHash string, seq uint32, configHash string, bizFlowID string) ingestRec {
	r := ingestRec{
		Version:      1,
		Seq:          seq,
		TsUptimeMs:   uint64(time.Now().UnixMilli()),
		TsUtc:        time.Now().Unix(),
		ClockTrust:   1, // AIC_CLOCK_SYNCED
		Len:          0,
		PrevHash:     prevHash,
		ImplID:       ledger.ImplBizflow, // 3 = AIC_IMPL_BIZFLOW_CLOUD
		ImplBuildTag: e2eProducerBuildTag,
		ConfigHash:   configHash,
		BizFlowID:    bizFlowID,
		ClientReqID:  bizFlowID,
		AmountFen:    amountFen,
		PayType:      "wechat",
		FlowState:    "paid",
		TxnResult:    "success",
		Origin:       "bizflow",
	}
	r.Hash = ledger.ComputeRecordHash(
		r.PrevHash, r.Version, r.Seq, r.TsUptimeMs, r.TsUtc, uint8(r.ClockTrust), r.Len,
		r.ImplID, r.ImplBuildTag, r.ConfigHash, r.BizFlowID, r.ClientReqID,
		r.AmountFen, r.PayType, r.FlowState, r.TxnResult,
	)
	return r
}

func ledgerVerify() {
	db := openPG()
	if db == nil {
		return
	}

	tailHash, tailSeq := chainTail(db)
	if tailSeq == 0 {
		tailHash = ledger.GenesisHash(deviceID) // 首条 prev_hash = 创世哈希（非空串）
		ok(fmt.Sprintf("链为空，从创世开始（prev_hash=%s…）", tailHash[:12]))
	} else {
		ok(fmt.Sprintf("接续现有链（tail_seq=%d）", tailSeq))
	}
	cfgHash := producerConfigHash("e2e-run")

	// 1) 首条 bizflow 源记录：填全算力归因段（impl_id=3 + build_tag + config_hash）
	r1 := bizflowRec(tailHash, tailSeq+1, cfgHash, "BF-LEDGER-"+fmt.Sprintf("%d", tailSeq+1))
	acc, brk := ingestBatch([]ingestRec{r1})
	if acc == 1 && brk == 0 {
		ok("bizflow 源记录摄入成功（含完整算力归因段）")
	} else {
		bad(fmt.Sprintf("bizflow 源摄入异常: accepted=%d broken=%d", acc, brk))
	}

	// 2) 续链：第二条 prev_hash = 第一条哈希
	r2 := bizflowRec(r1.Hash, tailSeq+2, cfgHash, "BF-LEDGER-"+fmt.Sprintf("%d", tailSeq+2))
	acc, brk = ingestBatch([]ingestRec{r2})
	if acc == 1 && brk == 0 {
		ok("续链成功（prev_hash 衔接）")
	} else {
		bad(fmt.Sprintf("续链异常: accepted=%d broken=%d", acc, brk))
	}

	// 3) 归因段被篡改：哈希按 configHash 算、上送另一个值 → 必须判断（红线 #4 邻域）
	tampered := bizflowRec(r2.Hash, tailSeq+3, cfgHash, "BF-LEDGER-TAMPER")
	tampered.ConfigHash = producerConfigHash("tampered")
	acc, brk = ingestBatch([]ingestRec{tampered})
	if acc == 0 && brk == 1 {
		ok("归因段篡改被拒（hash mismatch → broken）")
	} else {
		bad(fmt.Sprintf("归因段篡改未被拒: accepted=%d broken=%d", acc, brk))
	}

	// 4) seq 跳号 → 必须判断
	gap := bizflowRec(r2.Hash, tailSeq+99, cfgHash, "BF-LEDGER-GAP")
	acc, brk = ingestBatch([]ingestRec{gap})
	if acc == 0 && brk == 1 {
		ok("seq 跳号被拒（断链）")
	} else {
		bad(fmt.Sprintf("seq 跳号未被拒: accepted=%d broken=%d", acc, brk))
	}

	// 5) cane 源记录（路线 A）：cane 域哈希 + cane_txn_t 16B，接续同一设备链
	caneSeq := tailSeq + 3
	canePayload := make([]byte, 16)
	canePayload[0], canePayload[1] = 0x54, 0x43          // magic "TC"
	canePayload[2] = 0x01                                // biz_type
	canePayload[3] = 0x01                                // pay_type = nfc_tap
	canePayload[4] = 0x00                                // result = success
	canePayload[5] = 0x00                                // rsv
	binary.BigEndian.PutUint32(canePayload[6:10], 2500)  // amount_fen = 25.00 元
	binary.BigEndian.PutUint16(canePayload[10:12], 0)    // err_code
	binary.BigEndian.PutUint32(canePayload[12:16], 4242) // req_id
	caneRec := ingestRec{
		Version:    1,
		Seq:        caneSeq,
		TsUptimeMs: uint64(time.Now().UnixMilli()),
		ClockTrust: 1,
		Len:        uint32(len(canePayload)),
		PrevHash:   r2.Hash,
		ImplID:     ledger.ImplCaneCloud, // 2
		BizFlowID:  deviceID + "-" + fmt.Sprintf("%d", caneSeq),
		Origin:     "cane",
		PayloadHex: hex.EncodeToString(canePayload),
	}
	caneRec.Hash = ledger.ComputeCaneRecordHash(caneRec.PrevHash, caneRec.Seq,
		caneRec.TsUptimeMs, caneRec.ClockTrust, canePayload)
	acc, brk = ingestBatch([]ingestRec{caneRec})
	if acc == 1 && brk == 0 {
		ok("cane 源记录摄入成功（cane 域哈希自洽 + 字段映射）")
	} else {
		bad(fmt.Sprintf("cane 源摄入异常: accepted=%d broken=%d", acc, brk))
	}

	// 6) SQL 校验：归因段落库 + 链连续 + cane 映射
	var rows []map[string]any
	db.Raw(`SELECT seq, impl_id, impl_build_tag, config_hash, biz_flow_id, amount_fen,
	        pay_type, flow_state, txn_result
	        FROM ledger_record WHERE device_id = ? ORDER BY seq DESC LIMIT 5`, deviceID).Scan(&rows)
	printRows("ledger_record（期望归因段非空、cane 行映射 nfc_tap/paid/success）", rows)

	// 本轮上送区间（e2e 可重复运行，计数须按轮次归一）
	lo, hi := tailSeq+1, tailSeq+2
	var cnt int64
	db.Raw(`SELECT COUNT(*) FROM ledger_record WHERE device_id = ? AND impl_id = 3
	        AND impl_build_tag = ? AND config_hash = ? AND seq BETWEEN ? AND ?`,
		deviceID, e2eProducerBuildTag, cfgHash, lo, hi).Scan(&cnt)
	if cnt == 2 {
		ok("2 条 bizflow 源记录的算力归因段完整落库")
	} else {
		bad(fmt.Sprintf("归因段落库条数异常: %d（期望 2，区间 seq %d..%d）", cnt, lo, hi))
	}

	var caneRow struct {
		PayType  string
		FlowSt   string
		TxnRes   string
		AmountFn int64
	}
	db.Raw(`SELECT pay_type, flow_state AS flow_st, txn_result AS txn_res, amount_fen AS amount_fn
	        FROM ledger_record WHERE device_id = ? AND biz_flow_id = ?`,
		deviceID, deviceID+"-"+fmt.Sprintf("%d", caneSeq)).Scan(&caneRow)
	if caneRow.PayType == "nfc_tap" && caneRow.FlowSt == "paid" &&
		caneRow.TxnRes == "success" && caneRow.AmountFn == 2500 {
		ok("cane_txn_t 映射正确（nfc_tap / paid / success / 25.00 元）")
	} else {
		bad(fmt.Sprintf("cane 映射异常: %+v", caneRow))
	}

	// 7) 健康端点暴露服务端自身算力归因段（T13）
	code, body := httpGet(baseURL + "/health")
	var hb struct {
		Attribution struct {
			ImplID       uint8  `json:"impl_id"`
			ImplBuildTag string `json:"impl_build_tag"`
			ConfigHash   string `json:"config_hash"`
		} `json:"attribution"`
	}
	if code == 200 && json.Unmarshal(body, &hb) == nil &&
		hb.Attribution.ImplID == 3 && len(hb.Attribution.ConfigHash) == 16 &&
		hb.Attribution.ImplBuildTag != "" {
		ok(fmt.Sprintf("health 暴露算力归因段: impl_id=%d build_tag=%s config_hash=%s",
			hb.Attribution.ImplID, hb.Attribution.ImplBuildTag, hb.Attribution.ConfigHash))
	} else {
		bad(fmt.Sprintf("health 归因段异常: code=%d body=%s", code, body))
	}

	// 8) 篡改留痕：异常必须落 work_order（abnormal_ledger）
	var woCnt int64
	db.Raw(`SELECT COUNT(*) FROM work_order WHERE device_id = ? AND order_type = 'abnormal_ledger'`,
		deviceID).Scan(&woCnt)
	if woCnt >= 2 {
		ok(fmt.Sprintf("断链/篡改已落异常工单（%d 条）", woCnt))
	} else {
		bad(fmt.Sprintf("异常工单不足: %d（期望 ≥2）", woCnt))
	}

	// 9) T10 A1：nonce 防重放。同信封（ts+nonce+sign）二次上送必须 409。
	// 精确性：若无 nonce 去重，该重放会走到摄入逻辑——记录 seq 已消费过，
	// 续链判定必拒（broken=1, HTTP 200）。故断言码 409 才能区分
	// 「nonce 层拒绝」与「业务层碰巧拒绝」。
	replayRec := bizflowRec(tailHashForReplay(db), tailSeq+4, cfgHash, "BF-LEDGER-REPLAY")
	replayBatch := []ingestRec{replayRec}
	ts1, nonce1 := time.Now().Unix(), randHex(16)
	sign1 := ingestSign(ts1, nonce1, replayBatch)
	acc1, brk1, code1 := ingestBatchWithNonce(replayBatch, ts1, nonce1, sign1)
	if code1 == 200 && acc1 == 1 && brk1 == 0 {
		ok("nonce 重放测试：首发成功")
	} else {
		bad(fmt.Sprintf("nonce 重放测试首发异常: code=%d acc=%d brk=%d", code1, acc1, brk1))
	}
	acc2, brk2, code2 := ingestBatchWithNonce(replayBatch, ts1, nonce1, sign1)
	if code2 == http.StatusConflict && acc2 == 0 && brk2 == 0 {
		ok("同 nonce 重放被拒（409，T10 A1）")
	} else {
		bad(fmt.Sprintf("同 nonce 重放未被拒: code=%d acc=%d brk=%d（期望 409）", code2, acc2, brk2))
	}
}

// tailHashForReplay 取当前链尾（重放测试的新记录要接真实链尾）
func tailHashForReplay(db *gorm.DB) string {
	hash, _ := chainTail(db)
	return hash
}

// ingestSign 传输层 HMAC（H-03：records 摘要进签名域）。
// biz_flow_id/client_req_id 为空串（ingest 端点语义），签名域 =
// device_id|ts|nonce|"|rec="+sha256(records 规范化 JSON)。
// 与服务端 mqtt.Verify(RecordsDigest) 逐字节对齐：两边都用 encoding/json
// 对同构 struct 序列化，字段顺序确定。
func ingestSign(ts int64, nonce string, recs []ingestRec) string {
	body, err := json.Marshal(recs)
	if err != nil {
		bad("ingestSign: marshal records failed: " + err.Error())
		return ""
	}
	sum := sha256.Sum256(body)
	digest := hex.EncodeToString(sum[:])
	raw := "" + "" + deviceID + fmt.Sprintf("%d", ts) + nonce + "|rec=" + digest
	mac := hmac.New(sha256.New, []byte(deviceSec))
	mac.Write([]byte(raw))
	return hex.EncodeToString(mac.Sum(nil))
}

// ---------- 权限隔离 ----------

func permVerify(merchTok string) {
	// merchant_01 在种子中拥有 tenant 2（星巴克）与 tenant 3（喜茶）
	code2, _ := httpGetAuth(baseURL+"/api/transactions?tenant_id=2", merchTok)
	if code2 == 200 {
		ok("merchant_01 → tenant 2: 200（自有租户可查）")
	} else {
		bad(fmt.Sprintf("merchant_01 → tenant 2 期望 200 实得 %d", code2))
	}

	code1, _ := httpGetAuth(baseURL+"/api/transactions?tenant_id=1", merchTok)
	if code1 == 403 {
		ok("merchant_01 → tenant 1: 403（商场租户越权拦截）")
	} else {
		bad(fmt.Sprintf("merchant_01 → tenant 1 期望 403 实得 %d", code1))
	}

	code4, _ := httpGetAuth(baseURL+"/api/transactions?tenant_id=4", merchTok)
	if code4 == 403 {
		ok("merchant_01 → tenant 4: 403（无权限）")
	} else {
		bad(fmt.Sprintf("merchant_01 → tenant 4 期望 403 实得 %d", code4))
	}
}
