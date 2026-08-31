package main

// BizFlow 端到端联调工具
// 用法：go run ./cmd/e2e
// 前置：deploy 三件套已启动（docker compose up -d），服务已运行（go run ./cmd/server）
// 流程：健康检查 → 登录 → 设备开单 → 幂等验证 → MQTT confirm（HMAC 签名）→ SQL 校验 → 权限隔离
// 种子数据见 deploy/init.sql：DEV_MALL_001 → 星巴克(tenant 2)，密钥/账号均为测试值

import (
	"bytes"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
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
	fmt.Println("[1/7] 健康检查")
	code, body := httpGet(baseURL + "/health")
	if code == 200 && bytes.Contains(body, []byte(`"ok"`)) {
		ok("服务在线: " + string(body))
	} else {
		bad(fmt.Sprintf("health=%d body=%s", code, body))
		os.Exit(1)
	}

	// [2] 登录
	fmt.Println("[2/7] 登录（JWT 签发，不含租户信息）")
	adminTok := login("mall_admin")
	merchTok := login("merchant_01")
	if adminTok == "" || merchTok == "" {
		bad("登录失败，终止")
		os.Exit(1)
	}
	ok("mall_admin / merchant_01 登录成功")

	// [3] 设备开单
	fmt.Println("[3/7] 设备开单 init（HTTP，100.00 元）")
	bid := initFlow(clientReqID)
	if bid == "" {
		os.Exit(1)
	}
	ok(fmt.Sprintf("biz_flow_id = %s", bid))

	// [4] 幂等验证
	fmt.Println("[4/7] 幂等验证（重发相同 client_req_id）")
	bid2 := initFlow(clientReqID)
	if bid2 != "" && bid2 == bid {
		ok("返回相同 biz_flow_id，未重复建快照")
	} else {
		bad(fmt.Sprintf("幂等失败: %s vs %s", bid, bid2))
	}

	// [5] MQTT confirm
	fmt.Println("[5/7] MQTT confirm（HMAC-SHA256 签名 + nonce）")
	if err := publishConfirm(bid); err != nil {
		bad("发布失败: " + err.Error())
		os.Exit(1)
	}
	ok("confirm 已发布到 EMQX")
	fmt.Println("  等待异步钩子落库…")
	time.Sleep(2 * time.Second)

	// [6] SQL 校验
	fmt.Println("[6/7] SQL 校验")
	sqlVerify(bid)

	// [7] 权限隔离
	fmt.Println("[7/7] 权限隔离（merchant_01 越权应被 403）")
	permVerify(merchTok)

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
