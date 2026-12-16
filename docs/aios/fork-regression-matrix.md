# hariag/DS-Bot 定制功能与更新回归门槛

盘点基线：fork `e748bd1077c0557d2e11b9db66bd0b5f85a68592`；
与官方 DS-Bot `e91c9f1643ae0c48e9bf531034e23c7e5bdf3f20` 的共同祖先是
`6b33b98ce3e83b9f5350fdaae094da458edf1f62`。用共同祖先到 fork 的树差异、
fork 一阶历史、当前源码及测试四项交叉核对。文件差异为 526 条（包括生成产物、文档、测试和依赖），
并不是 526 个功能。包里的 `dsBot.changes` 仅辅助追溯，里面混有历史升级与已替代功能，不能当作当前功能清单。

| ID | fork 定制与当前行为 | 每轮检查、缺口与证据 |
| --- | --- | --- |
| PLANE-MCP | 自定义 Plane MCP 通过通用连接器/网关挂载；和直接读 Plane REST 的内建看板是两条链路。连接、工具集、凭据状态与失败重连不可用看板绿灯代替。 | `fork-plane-mcp.test.js` 用真实 MCP 客户端、DS Bot 网关和环回模拟服务，执行初始化、工具发现、读→写→读回；`connectors*.test.js` 覆盖连接、重连与工具状态。真 Plane 的 Connector 设置页挂载、工具注册及隔离项目读写是另外的发布验收。 |
| PLANE-BOARD | 原生 Plane 状态/依赖、版本/成员、周期与归属；列表、看板、日历、表格、时间线；群绑定、按需详情、批量首屏、失败保留上次内容。已绑定群不应退回本地板。 | `plane-client.test.js`、`plane-board-sync.test.js`、`plane-board-client.test.js` 覆盖读取、修订、写回、释放/恢复、五布局；新增切群后旧响应晚到、两个项目使用同一工作项 ID 仍不会串写的读回断言。使用真实 Plane 的隔离空项目重复绑定、刷新、状态改写和回读。 |
| PLANE-DISPATCH | 自动派单、安全催办：主责角色按卡面负责人、标签、Plane assignee、Module 回退；未分配角色、依赖未完或无法核实不派；同一修订不重复，更新后可重派；记实际接单与重启待核实；未变化的工作项逐次延长跟进间隔。 | `plane-dispatcher*.test.js`、`plane-blocker-waits.test.js`、`plane-settings.test.js`。用两项目、同卡面 ID、不同修订、角色变更、限流与重启验收；真实 DSH 已消费的派单回执不等于假调度 `accepted`。 |
| QUEUE | 底部队列与 pending/运行/完成；不显示内部 Bot 邮件或跨会话私信，保留单独收件箱；输入框可编辑、撤回、插队，完成后不留空栏。 | `queue-dock.test.js`、`group-queue-view.test.js`、`queue-inspect.test.js`、`composer-classic-parity.test.mjs`。新增同一组件切换会话、挂载于底部 composer、排空隐藏且输入仍可用。新增 `browser/fork-queue-layout.test.js` 让实际队列组件在 390px 和宽窗渲染，覆盖长文本不溢出、内部消息过滤、切换、排空与运行/完成时间线。独立桌面安装仍需验整页布局。 |
| TURN | 私聊及传统会话按实际轮次定位，群聊按消息锚点定位；键盘/悬停预览、点击、唯一当前高亮、窄窗响应式。 | `turn-rail.test.mjs` 覆盖虚拟列表中未挂载的真实轮次索引；`session-chat.test.mjs`、`chat-rows.test.js` 验锚点；`conversation-turnnav.e2e.mjs` 是单独浏览器验收。官方新版本引入虚拟化，必须在长会话中点尚未挂载的早期轮次，再切换/刷新验证，不能以短会话单位测试代替。 |
| TEAM-PATROL | 团队/角色中文运行规约、项目边界、群巡查和待用户拍板收件箱；忙时延迟、重复触发合并、重启回补；只用卡片/评论等可追溯证据。 | `room-schedule-*.test.js`、`plane-patrol-*.test.js`、`plane-review-wake.test.js`、`goal-review-*.test.js`。隔离 DSH 跑定时注入→原卡核对→用户决策→恢复复核；不启动生产任务。 |
| GROUP-WORK | `board_task` 和 `group_goal` 分工、多负责人/验收人、父子状态、阶段门槛、证据回执、发布/归档/撤销。留存旧本地板数据用于恢复，不能把旧本地 UI 当当前 Plane 板。 | `test/board-host/*.test.mjs`、`goal-review-*.test.js` 和 opt-in `test:group-goal:e2e`。原本默认 glob 不包含 nested suite，已加入 hariag fork 的 CI 分片 1，发布评审亦须显式验收，验旧数据兼容、事务回执和严格项目边界。 |
| DELIVERY | Bot 交接、后台工作及旧会话恢复、等待对象隔离、冷启动收件箱、不可确认恢复时显示待核实而非伪造成功。同房间、同 Bot 的前台群提醒在上一条未读时只保留一条，不受收件箱分页影响。 | `handoff-*.test.js`、`context-pr1-durability.test.js`、`plane-dispatcher.recovery.test.js`、`resume-approval*.test.js`。再验 in-flight 写入、接受后断线和重启的实际回执；`group-work.test.js` 覆盖 60 条其它未读在前时仍去重，单条确认后可再次提示，不清除其他未读。禁止对上游非幂等请求重复写。 |
| STATE | durable ledger / memory 日志分片与恢复、隔离归档、使用量按需加载、诊断与版本溯源；工作区隔离、多写者与合法文件访问。 | `memory-journal-rotation.test.js`、`memory-isolation-durability.test.js`、`storage-manifest.test.js`、`privacy.test.js`、`usage*.test.js`、`version-info.test.js`。补 host 自有看板目录保护与独立工作区正向对照，验证旧数据升级复读、不丢内容。 |
| WATCH | 可选远端 Git 变更观察、仓库协作/交接、任务与版本反馈；不等于 Dot 独立的自动追踪任务，也不默认操作生产项目。 | `repository-sync.test.js`、显式 `remote-change-watch.test.mjs`、`remote-change-host-e2e.mjs`。用临时 repo 做 fetch→去重→维护绑定→恢复；生产写权限另验。 |
| PACK | fork 版本标识、DSH 与桌面打包独立版本链、UI 与插件构建、Windows/Mac/Linux 宿主和旧 profile 迁移；自动更新不可误拉官方无定制安装包。 | `app/test/{package,profile,import,updates,windows-update-rollback}.test.mjs`、实际安装包与 fork tag/readback。保留“实际安装或只构建”区别；每平台据实记结果。 |
| LEGACY | 旧本地看板丰富的属性、筛选、关联、订阅等，以及 Linear 历史桥接/写入记录。当前 Plane 绑定的生效入口另验，不将旧实现存在等同于已接到当前界面。 | 保留 `board-host` 兼容与历史读回用例；不自动恢复已退役的派单源，不用活数据做测试。 |

历史锚点：Plane 集成 `c05011c46`、看板 rollout `1ef9da105`、角色/重启
`306c3ab93`/`ef771eb95`、轮次导航 `5b4bcba02`、空队列与完成占位
`664f71154`/`6715af84c`、相容本地看板 PR #116–129 与分片日志 `4f71344d3`。
运营中未提交的本机改动和实际部署配置不在本清单内。

## 本轮候选与证据范围

`bea92d0` 已将官方 v0.4.12 的历史合入 fork，并声明 DSH 0.3.0-rc.1。
后续主分支 d7b74bb 合入官方 v0.4.13 和 #159，但仍未通过精确提交的测试和打包，未生成 Windows 安装包。RC.2 候选独立验收。下表中的条目是回归门槛，
不能把以前候选的用例、旧安装包或当前工单状态当作本轮通过。

## How to run the test lanes

Use a clean checkout with the locked Node dependencies for plugin, link and desktop.
Do not run browser or write acceptance against the user's DSH home or an existing Plane Project.

```sh
(cd ds-bot && npm run harness && npm test && npm run lint)
(cd ds-bot && node --import ./test/harness-resolve.mjs --test 'test/board-host/*.test.mjs')
(cd ds-bot && node --import ./test/harness-resolve.mjs --test test/legacy-review-service.test.mjs test/remote-change-watch.test.mjs)
(cd app && npm run build && npm test)
```

The default globs run the new top-level plugin and desktop unit tests. Run the fork presence guard when present and explicitly run the nested board-host,
legacy review and remote watcher suites; a default main-branch CI run may not have them. Do not treat a missing/skipped test as a pass.
Mark isolated service, real service, web/desktop and installed platforms separately in the sync
PR. Attach exact upstream and tested commit SHAs, test outcomes and any remaining checks;
do not merge or publish while any required gate is red or missing.
