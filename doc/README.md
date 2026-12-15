# bizflow/doc — 云端对账规约文档

> 本仓定位：**基础设施层·云端对账服务**（aicu-infra/bizflow）。
> 规约源：主仓 specs/aicu_witness_record.h（⛔ CONTROL，改 = 走修宪流程）。
> 三层截断：与 cane 产品线对称，按 infra 自身逻辑分层。

## 📚 关联知识教案
- `knowledge/I-项目专题/BZ-bizflow-server/` — 8 份云端对账基础教案（HMAC / 幂等键 / 雪花ID / MQTT）

---

## 🔵 基础层（技术规约）

| 文件 | 约束 | 说明 |
|---|---|---|
| [勘误建议-specs-v0.9-3.4-clock_trust输入域歧义-2026-12-04.md](🔵-base/勘误建议-specs-v0.9-3.4-clock_trust输入域歧义-2026-12-04.md) | 主仓 specs | 哈希输入域 clock_trust 字段歧义 → 修宪提案 |

## 🟠 业务层（对账/鉴权规约）

| 文件 | 约束 | 说明 |
|---|---|---|
| [P0设备鉴权链修复-H01-H02-H03-2026-12-04.md](🟠-business/P0设备鉴权链修复-H01-H02-H03-2026-12-04.md) | bizflow Go 代码 | 设备鉴权链 / HMAC 签名 / nonce 防重放 |
| [第二阶段轻量见证-云端哈希链校验与对账举证口协议草案.md](🟠-business/第二阶段轻量见证-云端哈希链校验与对账举证口协议草案.md) | bizflow Go 代码 + cane-fw/sdk | 对账举证口 / proof 举证包 / 公钥验签层（**正在用**） |

## 🟣 聚合层（云边对接 / 跨域路由）

| 文件 | 约束 | 说明 |
|---|---|---|
| [D67-云边感知可信通道-语义层与虚拟bus设计.md](🟣-聚合层/D67-云边感知可信通道-语义层与虚拟bus设计.md) | sseed 感知流水 + cane-sdk 支付流水 + bizflow 云端聚合 | 云边感知通道的语义层与虚拟 bus 设计（**主仓分流**），参考实现落在 sseed |

## 🏷️ archive/ — 历史参考，不约束代码

| 子目录 | 说明 |
|---|---|
| phase1-豆包/ | 第一阶段豆包 AI 生成的需求草案（已废弃） |
| takeover-T4-T13-2026-10-19-23/ | 接管后 T4-T13 开发记录（已完成，留档） |

> **进仓读码建议**：根 README 截断锚点 → 🟠-business/第二阶段见证协议 → internal/ledger/ledger.go。archive/ 里的东西**不要当现行规约**。
