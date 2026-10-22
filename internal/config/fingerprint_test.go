package config

import (
	"os"
	"path/filepath"
	"testing"
)

func loadFromString(t *testing.T, body string) *Config {
	t.Helper()
	p := filepath.Join(t.TempDir(), "config.yaml")
	if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
		t.Fatalf("write config: %v", err)
	}
	c, err := Load(p)
	if err != nil {
		t.Fatalf("load config: %v", err)
	}
	return c
}

const baseConfigYAML = `
app:
  name: bizflow
  env: dev
  port: 8080
  node_id: 1
postgres:
  host: 127.0.0.1
  port: 5432
  user: bizflow
  password: bizflow123
  dbname: bizflow
  sslmode: disable
  max_open_conns: 50
  max_idle_conns: 10
redis:
  addr: 127.0.0.1:6379
  password: bizflow123
  db: 0
  ui_cache_ttl: 5m
mqtt:
  broker: tcp://127.0.0.1:1883
  client_id: bizflow-server
  username: ""
  password: ""
  qos: 1
jwt:
  secret: change-me-in-prod
  expire: 24h
log:
  level: info
  encoding: console
`

// TestFingerprint_Stable 同配置多次加载指纹必须一致（重启稳定性，归因可关联的前提）
func TestFingerprint_Stable(t *testing.T) {
	a := loadFromString(t, baseConfigYAML)
	b := loadFromString(t, baseConfigYAML)
	if a.Fingerprint() != b.Fingerprint() {
		t.Fatalf("同配置指纹不一致: %s vs %s", a.Fingerprint(), b.Fingerprint())
	}
}

// TestFingerprint_Format 指纹是 8 字节的十六进制表示（specs AIC_RECORD_CONFIG_HASH_LEN=8）
func TestFingerprint_Format(t *testing.T) {
	fp := loadFromString(t, baseConfigYAML).Fingerprint()
	if len(fp) != 16 {
		t.Fatalf("指纹长度应为 16（8 字节 hex），实际 %d: %s", len(fp), fp)
	}
	for _, r := range fp {
		if !((r >= '0' && r <= '9') || (r >= 'a' && r <= 'f')) {
			t.Fatalf("指纹含非十六进制字符: %s", fp)
		}
	}
}

// TestFingerprint_ChangesOnSemanticChange 影响记录产出行为的配置变更必须改变指纹
func TestFingerprint_ChangesOnSemanticChange(t *testing.T) {
	base := loadFromString(t, baseConfigYAML).Fingerprint()

	cases := []struct {
		name   string
		mutate func(c *Config)
	}{
		{"node_id", func(c *Config) { c.App.NodeID = 2 }},
		{"app_env", func(c *Config) { c.App.Env = "prod" }},
		{"log_level", func(c *Config) { c.Log.Level = "debug" }},
		{"qos", func(c *Config) { c.MQTT.QoS = 0 }},
		{"pg_conns", func(c *Config) { c.Postgres.MaxOpenConns = 100 }},
		{"pg_dbname", func(c *Config) { c.Postgres.DBName = "bizflow_v2" }},
		{"jwt_expire", func(c *Config) { c.JWT.Expire *= 2 }},
		{"redis_ttl", func(c *Config) { c.Redis.UICacheTTL *= 2 }},
		{"redis_addr", func(c *Config) { c.Redis.Addr = "127.0.0.1:6380" }},
		{"mqtt_broker", func(c *Config) { c.MQTT.Broker = "tcp://127.0.0.1:1884" }},
	}
	for _, tc := range cases {
		c := loadFromString(t, baseConfigYAML)
		tc.mutate(c)
		if got := c.Fingerprint(); got == base {
			t.Fatalf("%s 变更未改变指纹（%s）——指纹对行为变更不敏感", tc.name, got)
		}
	}
}

// TestFingerprint_IgnoresSecrets 密钥轮换不得改变指纹：
//  1. 行为没变，指纹不该变（否则归因关联断裂）；
//  2. 密钥材料不得以可推导形式进入会外泄的字段。
func TestFingerprint_IgnoresSecrets(t *testing.T) {
	base := loadFromString(t, baseConfigYAML).Fingerprint()

	cases := []struct {
		name   string
		mutate func(c *Config)
	}{
		{"jwt_secret", func(c *Config) { c.JWT.Secret = "totally-different-secret-xyz" }},
		{"pg_password", func(c *Config) { c.Postgres.Password = "another-pg-password" }},
		{"redis_password", func(c *Config) { c.Redis.Password = "another-redis-password" }},
		{"mqtt_credentials", func(c *Config) {
			c.MQTT.Username = "mqtt-user"
			c.MQTT.Password = "mqtt-pwd"
		}},
	}
	for _, tc := range cases {
		c := loadFromString(t, baseConfigYAML)
		tc.mutate(c)
		if got := c.Fingerprint(); got != base {
			t.Fatalf("%s 轮换改变了指纹（%s → %s）——密钥不得进入指纹", tc.name, base, got)
		}
	}
}

// TestFingerprint_DifferentEnvsDiffer 不同环境指纹应不同（部署可区分）
func TestFingerprint_DifferentEnvsDiffer(t *testing.T) {
	dev := loadFromString(t, baseConfigYAML).Fingerprint()
	prod := loadFromString(t, baseConfigYAML)
	prod.App.Env = "prod"
	prod.Postgres.Host = "pg.internal"
	if dev == prod.Fingerprint() {
		t.Fatalf("dev 与 prod 指纹相同（%s）——无法区分部署环境", dev)
	}
}

// TestBuildTag 构建标签：ldflags 注入优先，未注入时回落 VCS/dev
func TestBuildTag(t *testing.T) {
	got := BuildTag()
	if got == "" {
		t.Fatalf("BuildTag 不应为空")
	}
	// 本地 go test 通常无 vcs 信息 → "dev"；有则形如 7 位十六进制（可带 -dirty）
	if got != "dev" && len(got) > 16 {
		t.Fatalf("BuildTag 过长（impl_build_tag 限 16 字符）: %s", got)
	}
}
