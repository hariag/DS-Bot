# Plane 对标调研与 DS-Bot 任务面板实施路线

- 日期：2026-11-28
- 状态：调研完成，Phase 1 开始
- 发布说明：[2026-11-29-plane-parity.md](../releases/2026-11-29-plane-parity.md)
- 目标：DS-Bot 任务面板在“工作项管理 + 规划 + 视图”层面完整对标 Plane；不把 Plane 的 Wiki/Pages、AI、计费、集成市场等平台能力混入本次范围。
- 依据：
  - [Plane Core concepts](https://docs.plane.so/introduction/core-concepts)
  - [Plane Layouts](https://docs.plane.so/core-concepts/issues/layouts)
  - [Plane Work item properties](https://docs.plane.so/work-items/work-item-properties)
  - [Plane Filters](https://docs.plane.so/core-concepts/issues/visualise_filter)
  - [Plane Display options](https://docs.plane.so/core-concepts/issues/display-options)
  - [Plane Cycles](https://docs.plane.so/core-concepts/cycles)
  - [Plane Modules](https://docs.plane.so/core-concepts/modules)
  - [Plane Views](https://docs.plane.so/core-concepts/views)
- 本地对照：`ds-bot/src/client/task-board.js`、`ds-bot/src/host/task-store.mjs`、`board-api.js`、`board-query.js`、`board-service.js`；现有浏览器 fixture 431 assertions。

## 1. 范围界定

Plane 的“任务面板”实际由四层组成：

1. **工作项**：标题、富文本描述、类型、状态、优先级、负责人（可多选）、标签、开始/截止日期、估算、父工作项、Cycle、Module、里程碑、Release、自定义属性、附件、评论、活动、订阅、关联/依赖。
2. **规划**：Cycles（时间盒）、Modules（范围分组）、Milestones、Releases、Intake（外部请求）。
3. **视图**：List / Board / Calendar / Table / Timeline 五种布局；Group by、Sub-group by、Order by、显示属性、Show sub-items、Show empty groups；Filters（字段 + 操作符 + 多条件）；保存的公共/私有 View。
4. **协作与治理**：多成员/角色、订阅与通知、评论/反应、批量操作、工作流/审批、自动化与集成。

DS-Bot 的 `scope` 只有 `room` 与 `personal`，没有 Plane 的 workspace/project/teamspace 层级。因此本次把 `room` 视作项目、`personal` 视作个人工作区；不复制 Plane 的 Workspace/Teamspace/Pages/Wiki/AI/计费/集成市场。

## 2. 现状差距矩阵

图例：✅ 已有；◐ 部分；❌ 缺失。

| Plane 能力 | DS-Bot 现状 | 差距 |
|---|---|---|
| 工作项 ID / 标题 / 描述 | ✅ 标题、描述、revision | 无项目短 ID（如 `WEB-142`） |
| 类型 | ◐ 固定 10 种 `TASK_TYPES` | 无自定义 Work item type |
| 状态 | ◐ 固定生命周期状态 + personal progress | 无自定义 State/State group；无 workflow 迁移限制 |
| 优先级 | ❌ | 需新增 Urgent/High/Medium/Low/None |
| 负责人 | ◐ owner + reviewer + participants | Plane 是多个 assignees；DS-Bot 的独立 reviewer 是额外语义，应保留 |
| 标签 | ✅ labels | ✅ |
| 开始日期 | ❌ | 需新增 startDate，并校验 <= dueDate |
| 截止日期 | ✅ dueDate/dueComplete | ✅ |
| 估算 | ❌ | 需新增 estimate（points/categories/time 先做 numeric points） |
| 父/子工作项 | ✅ parentTaskId + task items | ✅ |
| Cycle | ❌ | 需新增 cycles 表/字段/进度 |
| Module | ❌ | 需新增 modules 表、多对多 membership |
| Milestone | ❌ | 可复用 Release/Module 语义，后续新增 |
| Release | ✅ DS-Bot 自有 release + 时间线 | 与 Plane Release 语义不同，保留并映射 |
| 自定义属性 | ❌ | 需新增 property definitions/options/values |
| 附件/封面 | ✅ | ✅ |
| 评论/活动 | ✅ comments/boardActivity | 无 reactions/subscribers |
| 关联/依赖 | ◐ dependencies + blocked | 无 relates/duplicate/blocking 类型化关系 |
| Intake | ◐ 有 `board-intake.mjs` 的入站语义 | 无独立 Triage 队列/接受-拒绝-延后-重复 |
| 布局 | ◐ Status Board、Type Board、Release Timeline、Archive、Activity | 缺 List/Calendar/Table/Timeline（工作项级） |
| Group by | ◐ 固定状态/类型/发布分栏 | 无 priority/assignee/label/cycle/module/type 分组 |
| Sub-group by | ❌ | 无 |
| Order by | ◐ Manual/Due/Title/Type | 缺 priority/created/updated/start |
| 显示属性 | ◐ 卡片固定字段 | 无 Display options |
| Filters | ◐ 成员/类型/标签/截止/搜索 | 无多条件、操作符、priority/cycle/module/date range |
| 保存的 View | ❌ | 仅 localStorage 的 lane 排序偏好 |
| 批量操作 | ◐ archive/duplicate/cancel/status/personal | 缺 priority/assignee/label/cycle/module/date/estimate 批量 |
| 订阅/通知 | ◐ 群/发布通知 | 无 per-work-item subscribers |
| 工作流/审批 | ◐ DS-Bot 自有 execute/review 证据链 | 不是 Plane workflow，但不应削弱 |

## 3. 实施阶段

### Phase 1：工作项属性与视图基础（当前）

- 新增 `priority`、`startDate`、`estimate` 三个属性，贯通 host 校验、`board-list` 投影、客户端编辑器、卡片显示、筛选和排序。
- 新增工作项级布局切换：**List / Board / Calendar / Table / Timeline**，复用现有卡片与命令。
- 新增 Group by（status/priority/assignee/type/label）与 Display options（显示哪些属性）；仅在前端投影，不改数据归属。
- 验收：host 单元测试 + 浏览器 fixture；旧 431 assertions 不回归。

### Phase 2：Cycles 与 Modules

- SQLite 新表 `cycles`、`modules`、`module_tasks`；task body 增加 `cycleId`、`moduleIds`。
- Cycle：标题/描述/起止日期/状态（draft/upcoming/active/completed）；同一 scope 默认不允许日期重叠；完成时可转移未完成项；进度/燃尽数据由 board-list 计算。
- Module：标题/描述/状态/lead/members/起止日期；工作项可属于多个 module；进度按状态组统计。
- 验收：创建、编辑、归档、分配/移除、完成/转移、权限与 revision 冲突测试。

### Phase 3：Views/Filters/Display

- 服务端 `views` 表保存 scope、名称、描述、布局、filters、display、group/order、access、owner、revision。
- 富过滤器：字段 + 操作符 + 多值；支持 title/state/priority/assignee/label/cycle/module/date/estimate。
- 保存/更新/删除/收藏/私有视图；内置“All / Assigned to me / Created by me”。
- 验收：过滤组合、视图 CRUD、revision 冲突、私有访问。

### Phase 4：关系、Intake、协作

- 类型化关系（relates/duplicate/blocking/blocked_by）+ 时间线依赖连线。
- Intake triage：pending/accepted/declined/snoozed/duplicate，来源与请求人。
- subscribers、reactions、通知偏好；批量属性更新。
- 验收：关系图、triage 决策、订阅通知、批量 undo。

### Phase 5：自定义属性与工作流

- property definitions/options/values，支持 text/number/dropdown/boolean/date/member/url。
- 可配置 State/State group + 迁移规则；与 DS-Bot 现有 dispatch/review 状态机做映射层，不直接替换证据链。
- 验收：属性类型校验、必填/默认值、状态迁移拒绝、旧数据迁移。

## 4. 技术原则

1. **数据兼容**：task body 只做增量字段；旧记录缺字段按默认值投影；SQLite 版本仍为 6，新增表只在缺失时创建，避免破坏现有 `quick_check`。
2. **命令边界**：所有写操作继续走 `board-command` / `board-operation`，保留 operationId、expectedRevision、revision conflict、audit/history。
3. **权限**：沿用 room/personal scope 的现有可见性与命令能力；新增对象也必须在 `board-list` 中按 principal 过滤。
4. **UI 渐进**：先加属性和布局，不改现有 Status/Type/Release 视图的语义；新视图通过 View 切换进入。
5. **测试先行**：每个 host 字段先加校验/投影测试，再加客户端 fixture 断言；不删除既有断言。

## 5. 本轮已开始

- 本文档。
- Phase 1 属性：`priority`、`startDate`、`estimate` 的 host 校验与投影、客户端编辑器/卡片/筛选/排序。

后续每阶段单独提交/PR，并在本文件更新“已完成/验证”一节。

## 6. 已完成/验证

### 2026-11-28：Phase 1 属性

- `priority`：`urgent/high/medium/low/none`，默认 `none`。
- `startDate`：`YYYY-MM-DD`（可空），保存时与 `dueDate` 双向校验先后顺序。
- `estimate`：`0..1000` 的数字（可空）。
- 已贯通 `task-store` 校验/历史、`board-api` 创建、`board-list` 投影、卡片显示、卡片侧栏编辑、优先级筛选、优先级/开始日期排序。
- 验证：`task-store`/`board-query`/`board-api` host tests 105 passed；浏览器 fixture 434 assertions，0 failed。

### 2026-11-29：Phase 3 布局基础

- Status 视图增加布局切换：**Board / List / Table / Calendar / Timeline**。
- List 支持 Group by（status/priority/assignee/type/none）与 Order by（manual/due/priority/title）；Table 显示 Title/Status/Priority/Owner/Start/Due/Estimate；Calendar 按 due date 月视图；Timeline 按 start/due 日期绘制条带。
- 布局均为只读展示，点击行/卡片继续打开原卡片编辑器；不改变看板命令、权限和拖拽语义。
- 验证：浏览器 fixture 436 assertions，0 failed。

### 2026-11-29：Phase 2 Cycles / Modules 基础

- SQLite schema v7 新增 `board_objects(kind,id,revision,body)`；v5/v6 数据库原地迁移，旧任务不变。
- 新增 Cycles：名称、描述、起止日期、状态（draft/upcoming/active/completed）；Modules：名称、描述、状态、lead、members、起止/目标日期。
- `board-cycle-list/create/update`、`board-module-list/create/update`；创建/更新走 operationId + revision。
- 卡片新增 `cycleId`、`moduleIds`；卡片侧栏 Planning 区可设置 Cycle/Modules；Cycles/Modules 视图可创建并查看进度。
- 验证：task-store/board-query/board-api host tests 106 passed；浏览器 fixture 438 assertions，0 failed。

### 2026-11-29：Phase 3 Saved Views + Display

- `board_objects` 复用 `kind='view'` 保存视图：名称/描述/layout/groupBy/order/access/filters/display，revision 冲突保护。
- `board-view-list/create/update/delete`；卡片看板 toolbar 增加 Views 菜单，可保存当前布局、分组、排序、筛选与显示属性，并可一键应用。
- Display 菜单可开关卡片上的 Type/Priority/Estimate/Start/Due/Assignee/Labels。
- 当前筛选仍是看板既有单值筛选，保存视图会完整记录；操作符级富过滤留待下一阶段。
- 验证：task-store 74 tests passed；浏览器 fixture 440 assertions，0 failed。

### 2026-11-29：Phase 4 类型化 Relations

- task body 新增 `relations`：`relates_to` / `duplicate_of` / `blocks` / `blocked_by`，目标必须是同 board 可见工作项，禁止自关联和重复类型。
- `board-list` 只投影可见目标的 relations，避免跨 board 泄漏。
- 卡片侧栏 Relations 区可查看/添加/移除关联，走 `card-details` revision/确认流程。
- 验证：task-store 75 tests passed；浏览器 fixture 441 assertions，0 failed。

### 2026-11-29：Phase 3 富过滤器

- Filters 面板新增条件构建器：字段（Title/Status/Priority/Type/Assignee/Label/Start/Due/Estimate）+ 运算符（is/is not/is any of/contains/is empty/is not empty/before/after/between）+ 多条件 AND。
- `conditions` 可随 Saved View 保存/应用；服务端校验字段、运算符、数量和值长度。
- 仍保留原有单值筛选；两者同时生效。
- 验证：task-store 75 tests passed；浏览器 fixture 441 assertions，0 failed。

### 2026-11-29：Phase 4 批量属性更新

- 批量选择新增 Priority、Estimate、Cycle、Module 四项属性更新；沿用确认层、逐卡 revision 和失败中断语义。
- Module 批量按每张卡自身的 moduleIds 追加，不互相覆盖。
- 验证：浏览器 fixture 442 assertions，0 failed。

### 2026-11-29：Phase 4 Intake triage

- 新增 `board_objects(kind='intake')`：标题、描述、来源、状态（pending/accepted/declined/snoozed/duplicate），operationId + revision。
- API：`board-intake-list/create/update`。
- Intake 视图可新建请求；Pending 项选择 owner/reviewer 后 **Accept** 生成 draft 卡片并标记 accepted，也可 Decline/Snooze/Duplicate。
- 验证：task-store 76 tests passed；浏览器 fixture 443 assertions，0 failed。

### 2026-11-29：Phase 4 Subscribers + 批量日期/标签

- task body 新增 `subscribers`：最多 50 个去重 actor id，card-details 校验，board-list 投影。
- 卡片侧栏 Subscribers 区可订阅/取消订阅。
- 批量选择新增 Label 追加与 Due date 设置；日期设置走确认层和逐卡 revision。
- 验证：task-store 77 tests passed；浏览器 fixture 443 assertions，0 failed。

### 2026-11-29：Phase 5 自定义属性基础

- `board_objects(kind='property')`：Text/Number/Select/Multi-select/Date/Boolean/URL，支持 options/required。
- API：`board-property-list/create/update`；task body 新增 `custom` 映射，board-list 投影。
- Properties 视图可创建属性；卡片侧栏 Custom fields 按类型渲染并保存。
- 服务端按属性类型校验 custom 值（number/boolean/date/select/multiselect/text）。
- 验证：task-store 78 tests passed；浏览器 fixture 444 assertions，0 failed。

### 2026-11-29：Subscriber 通知投递

- `card-details` / `edit` / `card-comment` 提交后，向卡片 subscribers 中的 Bot 投递 board-subscriber 消息（跳过 user、scheduler、owner 和私有 Bot）。
- 消息带 card id、change type、revision、title，使用 operationId 派生 exchangeId 去重。
- 投递失败只记录 warning，不影响卡片提交结果。

### 2026-11-29：State 展示自定义

- `board_objects(kind='state')` 覆盖固定 8 个 workflow 状态的 label/color/group；状态位置不变。
- API：`board-state-list/update`，expectedRevision=0 创建覆盖，后续 revision 冲突保护。
- States 视图可编辑名称/颜色；Status 看板分栏标题使用自定义 label。
- 注意：这是固定状态的展示自定义，不是新增/删除状态；workflow 迁移规则仍未实现。
- 验证：task-store 79 tests passed；浏览器 fixture 444 assertions，0 failed。

### 2026-11-29：Analytics 基础

- 新增 Analytics 视图：Total/Open/Done/Overdue/Blocked/Completion 汇总，以及 By status/priority/type/assignee/cycle 条形分布。
- 只读取当前筛选后的 `activeFiltered`，不改变任务数据；无新 API/权限路径。
- 验证：浏览器 fixture 446 assertions，0 failed。

### 2026-11-29：Workflow 必填属性门禁

- `required` 自定义属性在 **submit**（draft → proposed）时校验；缺失返回可读错误，列出属性名。
- 这是首个 workflow gate；状态迁移图/条件脚本仍未实现。
- 验证：board-api 23 tests passed。

### 2026-11-29：Calendar / Timeline 完整化

- Calendar：
  - 月份前后导航 + Today；
  - 支持 start-only / due-only / start–due 范围；跨周任务按周拆段并以 `‹` / `›` 标记续接；
  - 单周多任务自动分 lane，不再截断为“+N”；
  - 无日期任务进入 Unscheduled 区；
  - 事件条可点击打开卡片。
- Timeline：
  - 固定左侧任务列 + 可横向滚动日期轴；
  - 月份刻度、周网格、Today 标记；
  - Day / Week / Month 三档缩放；
  - 范围条、单日 milestone、逾期样式、优先级着色；
  - 无日期任务进入 Unscheduled 区；
  - 条和任务名均可点击打开卡片。
- 验证：浏览器 fixture 463 assertions，0 failed；`build-client --check`、lint 通过。

### 2026-11-29：全局单一看板

- 任务看板增加模块级单例注册：新看板 mount 时先关闭之前实例，覆盖 header 看板与 personal/room overlay 两个独立 React root。
- 新看板 mount 后清理没有当前 `data-board-instance` 的旧 `.bt-board-backdrop` portal，作为旧 renderer 遗留看板的兜底。
- 关闭仍走原有 `close` 回调；只影响打开/关闭，不合并不同 scope 的数据。
- 验证：浏览器 fixture 468 assertions，0 failed（双看板 + 伪造 stale portal 后仅剩 1 个 dialog/backdrop，旧看板 close 被调用）。

### 2026-11-29：Loging 17 步端到端实测

- 使用隔离 mock bench 完成 Loging 登录系统 17 步：v1.0（4 项）、v2.0（4 项）、v3 两项取消并取消 v3 release、v4 恢复两项并新增测试/部署，最终 v4 发布。
- 结果：v1.0 / v2.0 / v4 published，v3 cancelled；12 张卡片最终全部 done。
- 发现并修复：发布视图只展示 `feature`/`bugfix` 类型卡片，导致 API/UI/test/deploy 平铺卡片显示“此发布中没有卡片”；改为展示所有顶层卡片并修正版本标题统计。
- 详细报告：[2026-11-29-loging-e2e.md](../reviews/2026-11-29-loging-e2e.md)
- 验证：浏览器 fixture 468 assertions，0 failed；Loging e2e PASS。