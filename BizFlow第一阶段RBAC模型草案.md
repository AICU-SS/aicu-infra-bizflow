# BizFlow 第一阶段 RBAC 模型草案（交豆包审）

> 草案方：Trae　审核方：豆包
> 依据：[BizFlow第一阶段开工最终定稿.md](file:///e:/code/bscode/BizFlow第一阶段开工最终定稿.md)
> 重点：解 B4（JWT 单 role_code）vs B5（一用户多租户多角色）张力

---

## 一、4 固定角色

| role_code | 名称 | 数据范围 | 操作范围 |
|---|---|---|---|
| `mall_admin` | 商场超管 | 本租户 + 所有子租户（parent_tenant_id 链） | 统计/监管/对账只读；禁写子租户业务/资金/保险 |
| `supervisor` | 监管 | 所有租户（含已注销/已合并旧租户） | 跨租户只读；食安溯源/审计；无写权限 |
| `merchant` | 商户 | 仅本租户 | 自己数据全权 |
| `legacy_readonly` | 旧商户只读 | 仅原旧租户历史数据 | 只读自己旧账（biz_flow_map 快照） |

## 二、role_code 张力解决方案（解 B4 vs B5）

**张力**：B4 要求 JWT 含单一 role_code；B5 要求一用户在不同租户可不同角色。

**最终方案：数据层多角色 + 会话层单角色**

1. `sys_user_tenant_role` 数据层：一用户多条记录，不同 (tenant_id, role_code)，承载多角色关系。
2. 登录时**选定角色**登录（请求带 role_code），服务端校验 `(user_id, role_code)` 在 `sys_user_tenant_role` 存在。
3. JWT payload（最小集，符合 D7）：
   - `user_id`
   - `role_code`（本次会话选定角色）
   - **不含任何 tenant_id**（集合以 DB 为准）
4. 租户集合获取（Tenant 中间件）：查 `sys_user_tenant_role WHERE user_id=? AND role_code=?` 取所有 `tenant_id`。
5. 切换角色 → 重新登录签发新 JWT。

> 解张力：数据层支持多租户多角色（合规存档），会话层固定单角色（JWT 简洁、鉴权明确、不泄露租户集合）。

## 三、两层权限校验

1. **接口级**（`RequireRole` 中间件，第一层）：路由声明允许的 role_code，不匹配 → 403。
2. **行级数据过滤**（第二层）：service 层按 tenant 集合过滤
   - 扩展表：`WHERE tenant_id IN (?)`
   - 基础表：`JOIN biz_flow_map ON ... WHERE biz_flow_map.tenant_id IN (?)`（禁止 GORM 自动 scope）

## 四、接口权限矩阵（关键接口）

| 接口 | 允许角色 | 说明 |
|---|---|---|
| `POST /api/flows` | merchant | 商户发起交易 |
| `GET /api/flows/:biz_flow_id` | merchant, legacy_readonly | 查自己流水（旧商户只读旧账） |
| `GET /api/summary` | mall_admin, merchant | 统计（商场看子租户，商户看自己） |
| `GET /api/admin/sub-tenants` | mall_admin | 商场看子租户列表 |
| `GET /api/supervisor/devices/:id/lifecycle` | supervisor | 设备全生命周期跨租户溯源 |
| `GET /api/supervisor/legacy-tenants` | supervisor | 已合并旧租户历史数据 |

## 五、特殊边界

- **商场超管看子租户**：经 `parent_tenant_id` 链查子租户集合，只读统计，禁写子租户业务。service 层硬编码禁止对子租户执行写操作（接口层 RequireRole 第一道防护 + service 层二次校验），不在表层面做标记。
- **监管跨租户**：tenant 集合 = 所有租户（含 `merge_status=merged`），只读。
- **旧商户只读**：tenant 集合 = 旧 tenant_id；数据走 `biz_flow_map` 快照，看不到新数据。
- **设备维度溯源**：仅 supervisor，跨租户聚合 `biz_flow_map WHERE device_id=?`。设备生命周期溯源接口仅允许 supervisor 角色访问，其他角色直接 403。

## 六、豆包审阅定稿

- [x] ✅ 已定稿：4 角色权限边界准确。
- [x] ✅ 已定稿：张力方案（数据层多角色 + 会话层单角色 + 登录选定角色）采纳。
- [x] ✅ 已定稿：接口权限矩阵齐全；补充设备生命周期溯源接口仅允许 supervisor 角色访问，其他角色直接 403。
- [x] ✅ 已定稿：mall_admin 对子租户强制只读——不在表层面做标记，在 service 业务代码硬编码约束 mall_admin 对子租户只能执行查询类方法，拒绝写请求（接口层第一道 + service 二次校验）。
