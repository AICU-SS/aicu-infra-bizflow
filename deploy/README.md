# BizFlow 本地容器化中间件环境

> 适用：Windows + Docker Desktop  
> Go 服务**不在容器内运行**，在 Windows 本机直接运行，通过 `127.0.0.1:<port>` 访问容器中间件。

## 一、环境前置条件

1. 已安装并启动 **Docker Desktop**（WSL2 后端或 Hyper-V 均可）
2. 已安装 **Go 1.23+**（验证 `go version`）
3. 已在项目根目录 `go mod tidy`（依赖已下载）

## 二、目录说明

```
deploy/
├── .env                 # 环境变量，默认值可本地一键拉起
├── docker-compose.yml   # 三件套编排（PG16 / Redis7 / EMQX）
├── init.sql             # DDL + 初始化种子数据（PG首次启动自动执行）
└── README.md            # 本说明
```

## 三、一键启动

在 Windows PowerShell 或 CMD 进入 `deploy/` 目录执行：

```powershell
# 首次或修改配置后，拉起所有中间件（含自动执行 init.sql）
cd deploy
docker compose up -d
```

> 注意：PostgreSQL 首次启动**会自动**挂载 `init.sql` 到 `/docker-entrypoint-initdb.d/00-init.sql` 并执行（仅数据目录为空时触发一次）。若已有 `bizflow-pg-data` 数据卷，`init.sql` **不会**重复执行，如需重建见「六、重置数据」。

等待 30 秒左右，确认三件套健康：

```powershell
docker compose ps
# 三个服务 STATE 都为 healthy（或 Up）才算成功
```

## 四、端口与连接信息

| 组件     | 主机端口 | 用户名   | 密码/默认值                  | 备注                                   |
|----------|----------|----------|------------------------------|----------------------------------------|
| Postgres | 5432     | bizflow  | bizflow123（见 .env PG_PASSWORD） | 库名 `bizflow`，SSL disable             |
| Redis    | 6379     | -        | bizflow123（见 .env REDIS_PASSWORD） | DB=0，AUTH <password>                 |
| EMQX     | 1883     | 匿名/可配 | public                       | TCP broker；Dashboard http://127.0.0.1:18083  admin/public |

## 五、手动（重新）执行 DDL 脚本

若数据库已存在（非首次）或想**重新**初始化，使用：

```powershell
# 方式 A：docker compose exec 直接在容器内执行
docker compose exec -T postgres psql -U bizflow -d bizflow -f /docker-entrypoint-initdb.d/00-init.sql

# 方式 B：从主机侧用 psql 或任何 PostgreSQL 客户端连接 127.0.0.1:5432 执行 init.sql 内容
```

> 注意：init.sql 内部每个表都用 `CREATE TABLE IF NOT EXISTS` 形式，重复执行幂等；种子数据 `INSERT ... ON CONFLICT DO NOTHING` 幂等。

## 六、停止 & 重置（销毁所有数据）

```powershell
# 仅停止容器（保留数据卷）
docker compose stop

# 重新拉起
docker compose up -d

# ⚠️ 彻底销毁（含数据卷，一键重置所有数据）
docker compose down -v
```

## 七、故障排查

- **docker compose up 报端口被占用**：关闭本机已占用 5432/6379/1883 的服务；或修改 `.env` 中端口变量并同步修改 `configs/config.yaml`。
- **init.sql 未执行**：通常因为 `bizflow-pg-data` 数据卷已存在。执行 `docker compose down -v` 后再 `up -d` 即可。
- **EMQX Dashboard 无法登录**：默认 `admin / public`，与 `.env` 中 `EMQX_DASH_PWD` 对齐；重置：`docker compose down -v`。
- **Go 服务报连接错误**：确认 `configs/config.yaml` 地址/密码/端口与 `.env` 一致（注意 Redis `password` 非空）。
