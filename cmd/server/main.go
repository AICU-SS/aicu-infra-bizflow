package main

import (
	"flag"
	"log"
	"strconv"
	"time"

	"go.uber.org/zap"

	"bizflow/internal/config"
	"bizflow/internal/db"
	"bizflow/internal/engine"
	"bizflow/internal/handler"
	"bizflow/internal/id"
	"bizflow/internal/router"
	"bizflow/internal/service"
	"bizflow/internal/store"
)

func main() {
	cfgPath := flag.String("config", "configs/config.yaml", "config file path")
	flag.Parse()

	cfg, err := config.Load(*cfgPath)
	if err != nil {
		log.Fatalf("load config: %v", err)
	}

	// 算力归因段（specs v0.9 §3.3，T13）：启动时对生效配置算指纹（截断 8B）
	buildTag := config.BuildTag()
	configHash := cfg.Fingerprint()
	logger, _ := zap.NewProduction()
	defer logger.Sync()
	logger.Info("attribution computed",
		zap.String("impl_id", "3 (AIC_IMPL_BIZFLOW_CLOUD)"),
		zap.String("impl_build_tag", buildTag),
		zap.String("config_hash", configHash),
	)

	pgDB, err := db.NewPostgres(cfg.Postgres)
	if err != nil {
		logger.Fatal("init postgres", zap.Error(err))
	}
	rdb, err := db.NewRedis(cfg.Redis)
	if err != nil {
		logger.Fatal("init redis", zap.Error(err))
	}
	mqttCli, err := db.NewMQTT(cfg.MQTT)
	if err != nil {
		logger.Fatal("init mqtt", zap.Error(err))
	}

	userStore := store.NewUserStore(pgDB)
	tenantLoader := store.NewTenantLoader(pgDB)

	// --- 核心依赖装配 ---
	sf, err := id.NewSnowflake(int64(cfg.App.NodeID))
	if err != nil {
		logger.Fatal("init snowflake", zap.Error(err))
	}
	sm := service.NewStateMachine()
	tenantRouter := service.NewTenantRouter(pgDB)

	mapRepo := service.NewBizFlowMapRepo(pgDB)
	flowRepo := service.NewTraceFlowRepo(pgDB)

	fundRouter := service.NewFundRouter(pgDB)
	_ = fundRouter // 第五阶段接入真实资金路由（HookChain 暂不直接调用 FundRouter）

	insRouter := service.NewInsuranceRouter(pgDB)

	// HookChain：保险 → 统计 → 对账（异步执行，Complete 里 goroutine 触发）
	hookChain := service.NewHookChain(pgDB)
	hookChain.Register(service.NewInsuranceHook(mapRepo, insRouter))
	hookChain.Register(service.NewStatHook(pgDB, mapRepo, flowRepo))
	hookChain.Register(service.NewReconcileHook(pgDB, mapRepo, flowRepo))

	_ = engine.HookChain(nil) // 接口显式依赖引用（防误删 import）

	// CashierEngine：幂等 / 状态机 / 落库 / 异步钩子
	cashier := service.NewCashierEngine(pgDB, sf, sm, tenantRouter, hookChain)

	// MQTT 消费（confirm/status/abnormal；验签 + nonce 防重放）
	// P1-4 修复：订阅失败不再崩溃退出；broker 晚启动场景最多重试 10 次 × 3s
	mqttSvc := service.NewMQTTService(pgDB, rdb, mqttCli, cashier)
	const mqttSubscribeMaxRetry = 10
	for attempt := 1; ; attempt++ {
		if err := mqttSvc.Subscribe(); err == nil {
			break
		} else if attempt >= mqttSubscribeMaxRetry {
			logger.Fatal("mqtt subscribe failed after retries", zap.Error(err))
		}
		logger.Warn("mqtt subscribe failed, retrying", zap.Int("attempt", attempt), zap.Error(err))
		time.Sleep(3 * time.Second)
	}

	// service 层查询（DB 真值，不信任前端）
	traceSvc := service.NewTraceService(pgDB)
	querySvc := service.NewQueryService(pgDB)

	// handlers
	health := handler.NewHealthHandler(pgDB, rdb).WithAttribution(buildTag, configHash)
	trace := handler.NewTraceHandler(traceSvc)
	authHandler := handler.NewAuthHandler(userStore, cfg.JWT)
	transaction := handler.NewTransactionHandler(querySvc)
	deviceInit := handler.NewDeviceInitHandler(cashier)

	// 见证链：对账举证口 + 链路摄入（T4 落地）
	reconcileSvc := service.NewReconcileService(pgDB)
	ingestSvc := service.NewLedgerIngestService(pgDB)
	secretRepo := service.NewDeviceSecretRepo(pgDB)
	reconcileHandler := handler.NewReconcileHandler(reconcileSvc, ingestSvc, secretRepo).WithNonceDedup(rdb)

	engine := router.New(logger, cfg.JWT.Secret, tenantLoader, health, trace, authHandler, transaction, deviceInit, reconcileHandler)

	logger.Info("server starting", zap.Int("port", cfg.App.Port))
	if err := engine.Run(":" + strconv.Itoa(cfg.App.Port)); err != nil {
		logger.Fatal("server run", zap.Error(err))
	}
}
