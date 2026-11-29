# DS-Bot 任务面板 × Plane 对标：发布说明

- 版本：DS-Bot `0.4.2`（任务面板功能集，本轮不改变安装包版本号）
- 日期：2026-11-29
- 目标：任务面板在 Issue 管理、规划、视图、协作四个层面覆盖 Plane 的核心工作流。
- 详细调研与差距矩阵：[2026-11-28-plane-parity.md](../plans/2026-11-28-plane-parity.md)

## 1. 交付范围

### 工作项与属性

- 标题、描述、状态、类型、标签、owner/reviewer、参与者；
- Priority：Urgent / High / Medium / Low / None；
- Start date、Due date（含完成标记）、Estimate；
- 父子工作项（task items）、类型化 Relations：
  - relates_to / duplicate_of / blocks / blocked_by；
- 自定义属性：
  - Text / Number / Select / Multi-select / Date / Boolean / URL；
  - options、required；
- 附件、封面、评论、活动、@mention、订阅者。

### 规划

- Cycles：名称/描述/起止日期/状态/进度，工作项归属；
- Modules：名称/描述/状态/lead/members/日期，多 module 归属；
- Releases：沿用 DS-Bot 原有 release 生命周期、时间线与门禁；
- Intake：请求队列，pending/accepted/declined/snoozed/duplicate；接受时生成 draft 卡片。

### 视图与查询

- 布局：Board / List / Table / Calendar / Timeline；
- 任务看板全局单例：header 看板与 personal/room overlay 同时只能存在一个，新开看板会先关闭旧实例，并清理旧 renderer 遗留的 stale portal；
- 发布视图展示所有顶层 release 卡片（不再只限 feature/bugfix），API/UI/测试/部署平铺卡片可见；
- Calendar：月份导航 + Today；start-only / due-only / start–due 范围；跨周分段；多任务自动分 lane；Unscheduled 区；点击事件打开卡片；
- Timeline：月份刻度 + 周网格 + Today 标记；Day/Week/Month 缩放；范围条、milestone、逾期与优先级样式；Unscheduled 区；点击条打开卡片；
- Group by：Status / Priority / Assignee / Type / None；
- Order by：Manual / Due / Priority / Title；
- 条件过滤器：字段 + 操作符 + 多条件 AND；
- Display options：Type/Priority/Estimate/Start/Due/Assignee/Labels 开关；
- Saved Views：布局、分组、排序、筛选、显示配置持久化；
- Analytics：总量/完成/逾期/阻塞/完成率，以及按状态/优先级/类型/负责人/Cycle 分布。

### 批量与协作

- 批量：Archive / Duplicate / Cancel / Status / Type / Owner / Release / Priority / Estimate / Cycle / Module / Label / Due date；
- 订阅者更新会投递给订阅的 Bot Session（跳过 user/scheduler/owner/私有 Bot）；
- 状态名称/颜色可自定义（固定 8 个工作流位置）；
- 卡片提交时校验 required 自定义属性。

## 2. 数据与兼容性

- SQLite schema 升到 **v7**：
  - 新增 `board_objects(kind,id,revision,body)`；
  - v5/v6 数据库启动时原地迁移，只创建缺失对象，旧任务内容不变；
- 任务 body 只做增量字段；旧任务缺失字段按默认值投影：
  - priority `none`、startDate/estimate null、cycleId null、moduleIds []、custom {} 等；
- 所有新增写入继续使用 `operationId`、`expectedRevision`、revision conflict 和 history/audit。

## 3. 验证

在 `D:\DS-Bot` 本地 checkout 执行：

- 核心 host tests：`task-store` + `board-api` + `board-query` + `board-intake`
  - **117 tests passed, 0 failed**；
- board-service：**72 tests passed, 0 failed**（本机以 `ds-bot/node_modules/@deepseek-ai` 指向 app 安装依赖运行；旧响应断言已收窄到 tasks/recovery，避免把 state group `completed` 误判为泄漏）；
- 浏览器 fixture：`node test/task-board.browser.mjs`
  - **468 assertions, 0 failed**；
- `node scripts/build-client.mjs --check`：通过；
- `node scripts/lint.mjs`：**150 warnings, 0 errors**。

未在本 checkout 运行：
- 无（上述为本轮实际执行结果；`ds-bot/node_modules` 的 DSH 依赖是本机 junction，未提交）。

## 4. 已知边界（与 Plane 完整产品的差异）

- 状态是固定 8 个工作流位置 + 展示自定义，不是新增/删除状态；
- Workflow 仅有 required 自定义属性门禁，没有条件脚本/完整迁移图；
- 订阅者有投递，但没有独立的 in-app 通知中心/已读状态；
- 自定义属性没有 Formula、Rich text、文件/成员/Release picker；
- 没有 Plane 的 Workspace/Projects/Teamspaces/Pages/Wiki/AI/计费/集成市场；
- 权限/角色未做 Plane 级 Admin/Contributor/Commenter/Guest 矩阵；
- Dashboard 是只读分析视图，不是可编排的图表 Dashboard。

## 5. 合并记录

- #116 Priority / Start date / Estimate
- #117 Board/List/Table/Calendar/Timeline
- #118 Cycles / Modules
- #119 Saved Views / Display options
- #120 Typed Relations
- #121 Operator-level Filters
- #122 Bulk priority/estimate/cycle/module
- #123 Intake triage
- #124 Subscribers + bulk dates/labels
- #125 Custom properties
- #126 Subscriber update delivery
- #127 State labels/colors
- #128 Analytics
- #129 Required custom property workflow gate

## 6. 升级说明

- 直接使用最新 DS-Bot 构建启动即可；首次打开旧数据库会自动迁移到 v7。
- 迁移前建议备份任务数据库（位于 DS-Bot 数据目录的 `board-v1/tasks.sqlite`）。
- 迁移失败会拒绝启动并报告数据库损坏/版本不匹配，不会静默写坏旧库。