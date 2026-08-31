# BizFlow第一阶段四份草案完整审阅批注定稿

# BizFlow 第一阶段四份草案完整审阅批注定稿

> 审阅对象：DDL 草案、抽象层 interface、RBAC 模型、biz\_flow\_id\+MQTT 协议
> 总体结论：**整体架构、职责划分、时序、权限模型全部认可；少量细节修正、补充约束，无颠覆性改动，修改后可进入编码阶段**。
> 
> 

---

## 一、《BizFlow 第一阶段 DDL 草案\.md》审阅批注

✅整体认可，基础表冻结原则、两张快照‑当前态分离、过户日志、用户权限表设计全部符合前期基线。

1. **trace\_flow**

- ✅字段、索引没问题；注意：`amount`业务入参后续代码层要做校验，禁止负数。

2. **device\_info**

- ✅无 tenant\_id，归属完全交给`device_tenant_bind`，符合设计。

3. **work\_order**

- ✅索引合理；业务上异常、退款工单都基于 biz\_flow\_id 关联。

4. **stat\_summary（基础冻结表）**

- ✅不增加租户字段，租户统计走`stat_summary_tenant`扩展表，解决之前逻辑矛盾。

5. **tenant 表（合并字段内嵌）**

> ✅同意：merge\_parent\_tenant\_id /merge\_time/merge\_status 内嵌 tenant，不新建独立合并表。
> ⚠️补充约束：当`merge_status='merged'`，该租户不再允许新建业务交易；代码层路由做拦截。
> 
> 

6. **biz\_flow\_map（交易快照）**

> ✅同意：一条 biz\_flow\_id 对应唯一快照，只增不改。
> 关于触发器禁止 UPDATE/DELETE：**不建议用数据库触发器做业务约束**。
> 修改建议：业务层 service 代码强约束，封装 Repository，不对外暴露 update/delete 接口；应用层拒绝执行修改快照的 SQL，在代码层面保障只读。（触发器会增加运维复杂度、迁移 / 备份容易踩坑）。
> 
> 

7. **device\_tenant\_bind（当前归属，单设备单条）**

> ✅设计认可；设备过户更新本条记录，**每次更新必须同步插入一条 device\_tenant\_bind\_log 日志**，代码层强制，不能只改主表忘记写日志。
> 
> 

8. **device\_tenant\_bind\_log**

> ✅`valid_from / valid_to`区间审计设计认可，用于无交易空档期归属溯源。
> ⚠️规则：最新一条记录`valid_to=NULL`代表当前生效。
> 
> 

9. **stat\_summary\_tenant**

> ✅merge\_parent\_tenant\_id 冗余用于商场汇总，索引合理。
> 
> 

10. **sys\_user / sys\_user\_tenant\_role**

> ✅设计认可；`UNIQUE(user_id, tenant_id)`约束：一个用户在同一个租户只能有一条角色记录；如果用户需要在同一租户切换角色，先旧记录失效再新增，不要直接更新。
> 
> 

11. 待审项答复汇总

- \[x\] 基础 4 张表字段：当前满足第一阶段最小收银闭环；退款、优惠、小票相关字段**第一阶段不进基础表**，放在 payload 扩展 JSON，后续迭代评估。

- \[x\] 扩展 7 张表设计：✅认可

- \[x\] biz\_flow\_map 禁止更新删除：❌不用数据库触发器，**应用层 Repository 封装约束只读**

- \[x\] device\_tenant\_bind\_log valid\_from/valid\_to 区间：✅认可

- \[x\] 合并字段内嵌 tenant 表：✅同意

- \[x\] 主键：✅BIGSERIAL；biz\_flow\_id 业务字符串主键，不换 UUID。

- \[x\] 软删除：基础冻结表不加 deleted\_at；扩展表第一阶段暂不加，后续遇到删除场景再迭代。

---

## 二、《BizFlow 第一阶段抽象层 interface 定义草案\.md》审阅批注

✅接口职责划分、状态机步骤、流转时序整体认可。

1. `CashierEngine`

> ⚠️`InitFlowReq`目前用`float64`表示金额，**业务禁止 float64 存金额**。
> 修改：结构体 Amount 改为`int64`（单位：分），避免浮点数精度问题。数据库是`DECIMAL(12,2)`，Repository 层做转换。
> 
> 

2. StateMachine 状态流转

> 流转路径：`Pending → Paid → Done`；任意状态可跳转`Abnormal` ✅认可。
> 
> 

3. Router 系列

- `TenantRouter`：仅用于**新交易路由**，历史查询绝对禁止调用 ✅约束记住。

- `FundRouter`、`InsuranceRouter`接口定义没问题。

4. Hook \& HookChain

> 关键问题：`Complete`主流程里面调用`HookChain.Run`，如果同步执行，保险接口超时、外部异常会阻塞主收银流程。
> 修改建议：
> 
> - **主交易落库完成之后，钩子改为异步投递执行，不要同步阻塞 Complete 返回给设备**。
> 
> - HookChain 内部转为异步任务；同时必须保证 biz\_flow\_id 幂等，允许重试；异常写入 work\_order 异常工单。
> 
> - 执行顺序保留：保险 → 统计 → 对账，但走异步。**主链路只保证 trace\_flow、biz\_flow\_map 落库成功，外部钩子不影响收银主事务成功返回**。
> 
> 

5. 流转时序：
设备 init → InitFlow（落 trace\_flow \+ biz\_flow\_map）返回 biz\_flow\_id
设备 confirm → AdvanceStep → Complete（主库落库完成，然后异步触发 HookChain） ✅

6. 待审项答复

- \[x\] 四大 interface 职责划分：✅清晰认可

- \[x\] 流转时序：✅认可，钩子改为异步

- \[x\] 钩子执行顺序：保险→统计→对账 ✅保留，异步执行

- \[x\]FundRouter / InsuranceRouter：**必须异步，不阻塞 Complete 主流程**

---

## 三、《BizFlow 第一阶段 RBAC 模型草案\.md》审阅批注

✅\*\*“数据层支持一用户多租户多角色；会话登录选定角色，JWT 只携带 user\_id \+ 本次会话 role\_code，不带 tenant 集合” 方案完全解决 B4/B5 张力，方案采纳\*\*。

1. 四个 role\_code 边界

- `mall_admin`商场超管：强调：**只能只读子租户业务，service 层禁止子租户写操作入口**；接口层只是第一道防护，service 层再做二次校验。

- `supervisor`监管：全部租户只读，包含已合并租户；专属设备生命周期溯源接口 ✅

- `merchant`商户：仅自己租户读写 ✅

- `legacy_readonly`旧商户只读：查询强制 JOIN biz\_flow\_map 快照，只能读取该租户历史交易 ✅

2. 登录逻辑：
用户登录时选定`(tenant_id, role_code)`组合；校验`sys_user_tenant_role`存在该记录，签发 JWT（user\_id \+ role\_code，无 tenant）；中间件每次请求查 DB 拿到该 user‑role 对应的全部租户集合。切换角色 / 切换租户必须重新登录获取新 JWT ✅。

3. 两层鉴权：接口中间件 \+ service 层行级过滤 ✅严格执行；基础表查询必须 JOIN biz\_flow\_map，禁止 GORM scope 自动过滤。

4. 接口权限矩阵：整体认可；补充：设备生命周期溯源接口**仅允许 supervisor 角色访问，其他角色直接 403**。

5. 待审项答复

- \[x\] 4 角色权限边界：✅准确

- \[x\] 张力方案（数据层多角色 \+ 会话层单角色）：✅采纳

- \[x\] 接口权限矩阵：✅齐全

- \[x\] mall\_admin 对子租户强制只读：不在表层面做标记，**在 service 业务代码硬编码约束 mall\_admin 对子租户只能执行查询类方法，拒绝写请求**。

---

## 四、《BizFlow 第一阶段 biz\_flow\_id 与 MQTT 协议草案\.md》审阅批注

✅服务端生成 biz\_flow\_id，设备携带`client_req_id`做重试幂等，整体认可。

1. biz\_flow\_id：`BF + yyyyMMdd + 雪花序列号`格式 ✅认可。

> 机器 ID 来源：**应用配置文件配置 node\_id，不从环境自动探测**；第一阶段单机写死配置；第五阶段集群每个实例配置独立 node\_id。
> biz\_flow\_id 需要返回设备，用于后续设备对账查询 ✅允许暴露给设备。
> 
> 

2. 幂等双层：`(client_req_id,device_id)`设备幂等 \+ biz\_flow\_map 唯一约束兜底 ✅。

3. MQTT Topic 结构：`bizflow/{biz_type}/{device_id}/{action}` ✅认可。

4. Payload 与安全：HMAC‑SHA256 签名，独立`device_secret`扩展表（不改动基础 device\_info） ✅同意。

> nonce\+ts 防重放：Redis 短期 TTL 缓存 nonce；确认：**属于基础设施请求防重，不属于业务真值，不违反 Redis 约束** ✅。
> ⚠️注意：ts 要做时间窗口校验（例如 ±300s），防止旧报文重放。
> 
> 

5. 第一阶段接入方式：

> 设备`init`初始化请求走 **HTTP 接口**；MQTT 只用于设备上报状态、confirm 确认事件；
> 即：Init 走 HTTP；后续状态上报、confirm、异常上报走 MQTT，该方案采纳。
> 
> 

6. 第一阶段落地范围：仅初始化、handler 骨架、验签骨架；**共享订阅、集群消息消费留第五阶段** ✅。

7. 待审项答复汇总

- \[x\] ID 格式 BF \+ 日期 \+ 雪花：✅认可；node\_id 来自配置文件

- \[x\] client\_req\_id 设备级幂等：✅认可

- \[x\] biz\_flow\_id 返回给设备对账：✅允许

- \[x\] topic 结构：✅认可

- \[x\] HMAC\+nonce 防重放，device\_secret 独立扩展表：✅同意，增加 ts 时间窗口校验

- \[x\] Redis 存 nonce：✅基础设施防重，不违反约束

- \[x\] 第一阶段 init 走 HTTP，confirm 等事件走 MQTT：✅确认

---

# 📝需要 Trae 修改的简短清单（直接落实到四份文档和代码骨架）

1. DDL：biz\_flow\_map 去掉触发器只读方案，改为 Repository 层应用层约束禁止 update/delete；过户更新`device_tenant_bind`时强制写`device_tenant_bind_log`；`tenant.merge_status='merged'`业务路由拦截禁止新建交易。

2. 抽象层：`InitFlowReq.Amount` float64 → int64（单位分）；HookChain 改为异步执行，不阻塞收银 Complete 主流程，异常落工单。

3. RBAC：mall\_admin 在 service 层硬编码禁止对子租户执行写操作；设备生命周期溯源接口严格限制 supervisor 角色。

4. MQTT：增加报文 ts 时间窗口校验；init 走 HTTP，confirm 状态上报走 MQTT；node\_id 来自配置文件。

# ✅定稿后下一步工作

1. Trae 按上面批注修正四份草案文档；

2. 使用修正后的 DDL 更新 Go 内部 model 结构体；

3. 骨架已经编译通过，接下来实现：

    - JWT 登录签发逻辑

    - CashierEngine 核心实现（幂等、状态机、落 trace\_flow \+ biz\_flow\_map）

    - TenantRouter / FundRouter / InsuranceRouter 实现

    - 异步 HookChain 实现

    - 基础表查询逻辑（service 层手写 JOIN biz\_flow\_map 做租户过滤）

    - 监管设备全生命周期溯源查询接口实现

> 所有红线不能突破：基础表禁止 DDL 变更；历史查询只用 biz\_flow\_map 快照；JWT 不信任 token 内租户集合；业务真值全部落 PG。
> 
> 

如果你需要，我可以输出一份【修正后精简版合并总文档】，或者直接输出变更点给 Trae 复制使用。

> （注：部分内容可能由 AI 生成）
