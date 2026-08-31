package db

import (
	"fmt"

	"bizflow/internal/config"

	mqtt "github.com/eclipse/paho.mqtt.golang"
)

// NewMQTT 初始化 MQTT 客户端。
// 第一阶段仅骨架：连接初始化 + 保活，预留消费 Handler 接口；
// 不实现共享订阅/集群消费/分布式锁/业务报文解析（第五阶段落地）。
func NewMQTT(cfg config.MQTTConfig) (mqtt.Client, error) {
	opts := mqtt.NewClientOptions().AddBroker(cfg.Broker)
	opts.SetClientID(cfg.ClientID)
	if cfg.Username != "" {
		opts.SetUsername(cfg.Username)
		opts.SetPassword(cfg.Password)
	}
	opts.SetAutoReconnect(true)

	cli := mqtt.NewClient(opts)
	if token := cli.Connect(); token.Wait() && token.Error() != nil {
		return nil, fmt.Errorf("connect mqtt: %w", token.Error())
	}
	return cli, nil
}
