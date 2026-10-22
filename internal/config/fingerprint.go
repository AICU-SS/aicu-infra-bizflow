package config

import (
	"crypto/sha256"
	"encoding/hex"
	"runtime/debug"

	"gopkg.in/yaml.v3"
)

// buildTag 构建标签（git short / 构建号），由 CI 经 ldflags 注入：
//
//	go build -ldflags "-X bizflow/internal/config.buildTag=a1b2c3d" ./cmd/server
//
// 未注入时回落到 VCS 信息（go build 默认记录），再回落到 "dev"。
var buildTag string

// ConfigHashLen 配置指纹截断长度（字节）。
// 对应主仓 specs/aicu_witness_record.h §3.3 AIC_RECORD_CONFIG_HASH_LEN = 8，
// 落库为 16 个十六进制字符（model.LedgerRecord.ConfigHash / CHAR(16)）。
const ConfigHashLen = 8

// BuildTag 返回本实现的构建标签，用于算力归因段 impl_build_tag（specs v0.9 §3.3）。
// 优先级：ldflags 注入 > VCS revision（go build 内建信息）> "dev"。
// 工作树有未提交改动时追加 "-dirty"，避免把改动归到干净提交上。
func BuildTag() string {
	if buildTag != "" {
		return buildTag
	}
	info, ok := debug.ReadBuildInfo()
	if !ok {
		return "dev"
	}
	var rev string
	var dirty bool
	for _, s := range info.Settings {
		switch s.Key {
		case "vcs.revision":
			rev = s.Value
		case "vcs.modified":
			dirty = s.Value == "true"
		}
	}
	if rev == "" {
		return "dev"
	}
	if len(rev) > 7 {
		rev = rev[:7]
	}
	if dirty {
		rev += "-dirty"
	}
	return rev
}

// Fingerprint 计算生效配置的指纹：SHA-256 取前 ConfigHashLen(8) 字节，16 个十六进制字符。
//
// 设计依据（业界通用做法，见 docs/T13-*.md §2）：
//   - **指纹化而非记录原文**：排查「是哪份配置在跑」时不需要看到值，只需要一个
//     不可逆的身份信号；密钥等高熵值可直接指纹，低熵值（布尔/枚举）有被暴力猜解的风险。
//   - **排除密钥字段**：密钥轮换不应改变指纹（行为没变），且绝不能让密钥材料
//     以任何可推导形式进入会外泄的日志/数据库字段。这里用**显式的脱敏视图**做
//     声明式排除，而不是按字段名匹配（*KEY*/*PASS*）——后者在新字段加入时会静默漏判。
//   - **规范化序列化**：对结构化脱敏视图做确定性序列化后哈希，保证同配置跨重启
//     指纹稳定、配置变更指纹随之变更。
//
// 注意：本指纹标识的是「本进程的生效配置」，只应被盖在本进程**自己产出**的记录上。
// 设备/底座上传的记录，其 config_hash 由上游自行计算并已进入链式哈希输入域，
// 服务端擅自改写会同时造成「归因造假」与「哈希校验失败」两个问题——见 docs/T13-*.md §4。
func (c *Config) Fingerprint() string {
	return fingerprint(&redactedConfig{
		App:      c.App,
		Postgres: c.Postgres.redacted(),
		Redis:    c.Redis.redacted(),
		MQTT:     c.MQTT.redacted(),
		JWT:      c.JWT.redacted(),
		Log:      c.Log,
	})
}

func fingerprint(rc *redactedConfig) string {
	// yaml.Marshal 对结构体按字段声明序输出，无 map 无序问题，确定性足够。
	data, err := yaml.Marshal(rc)
	if err != nil {
		// 脱敏视图是可序列化的 POD，理论上不可达；真失败时返回全零指纹而非 panic，
		// 保证启动路径不因指纹计算而中断（归因缺失好过服务起不来）。
		return hex.EncodeToString(make([]byte, ConfigHashLen))
	}
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:ConfigHashLen])
}

// ---------- 脱敏视图（显式声明哪些字段进入指纹） ----------

// redactedConfig 与 Config 同构，但密钥类字段被置零——只有非空的差异才会改变指纹。
// 新增配置字段时：若它影响记录产出行为，应在此显式加入；若它是密钥，保持不加入。
type redactedConfig struct {
	App      AppConfig     `yaml:"app"`
	Postgres redactedPG    `yaml:"postgres"`
	Redis    redactedRedis `yaml:"redis"`
	MQTT     redactedMQTT  `yaml:"mqtt"`
	JWT      redactedJWT   `yaml:"jwt"`
	Log      LogConfig     `yaml:"log"`
}

type redactedPG struct {
	Host         string `yaml:"host"`
	Port         int    `yaml:"port"`
	User         string `yaml:"user"`
	DBName       string `yaml:"dbname"`
	SSLMode      string `yaml:"sslmode"`
	MaxOpenConns int    `yaml:"max_open_conns"`
	MaxIdleConns int    `yaml:"max_idle_conns"`
	// Password 不进入指纹：连接凭据，与记录产出行为无关，轮换不应改变指纹。
}

type redactedRedis struct {
	Addr       string `yaml:"addr"`
	DB         int    `yaml:"db"`
	UICacheTTL string `yaml:"ui_cache_ttl"` // Duration 规范化为字符串，避免依赖纳秒整数的表示细节
	// Password 不进入指纹：同上。
}

type redactedMQTT struct {
	Broker   string `yaml:"broker"`
	ClientID string `yaml:"client_id"`
	QoS      byte   `yaml:"qos"`
	// Username / Password 不进入指纹：同上。
}

type redactedJWT struct {
	Expire string `yaml:"expire"`
	// Secret 不进入指纹：签名密钥，轮换是常态，且高熵值指纹有被离线猜测的风险。
}

func (p PostgresConfig) redacted() redactedPG {
	return redactedPG{
		Host: p.Host, Port: p.Port, User: p.User, DBName: p.DBName,
		SSLMode: p.SSLMode, MaxOpenConns: p.MaxOpenConns, MaxIdleConns: p.MaxIdleConns,
	}
}

func (r RedisConfig) redacted() redactedRedis {
	return redactedRedis{Addr: r.Addr, DB: r.DB, UICacheTTL: r.UICacheTTL.String()}
}

func (m MQTTConfig) redacted() redactedMQTT {
	return redactedMQTT{Broker: m.Broker, ClientID: m.ClientID, QoS: m.QoS}
}

func (j JWTConfig) redacted() redactedJWT {
	return redactedJWT{Expire: j.Expire.String()}
}
