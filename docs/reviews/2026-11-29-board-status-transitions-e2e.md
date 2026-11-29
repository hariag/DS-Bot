# 新任务看板状态流转 E2E 验证报告

- 日期：2026-11-29
- 范围：DS-Bot 任务看板真实 Web UI + 真实 Host/调度器状态流转
- 代码基线：`main`（含 Plane 对标功能的任务看板）
- 结论：**核心状态流转已实际走通**；本轮发现并修复了一个真实调度消息 bug。

## 1. 覆盖矩阵

| 转换 | 触发 | 验证方式 | 结果 |
|---|---|---|---|
| draft → proposed | Submit / 草稿提交 | board E2E：草稿卡创建→提交 | PASS |
| proposed → cancelled | Cancel | board E2E：提交后取消 | PASS |
| cancelled → proposed | Restore | board E2E：取消后恢复 | PASS |
| proposed → waiting | 发布启动/加入 release 调度 | lifecycle E2E、release E2E | PASS |
| waiting → ready | 依赖满足/调度器推进 | lifecycle E2E + host 状态矩阵 | PASS |
| ready → working | Bot `board_task start` | lifecycle E2E + host 状态矩阵 | PASS |
| working → reported | Bot `board_task report` | lifecycle E2E + host 状态矩阵 | PASS |
| reported → done | 独立 reviewer `board_task review pass` | lifecycle E2E + host 状态矩阵 | PASS |
| reported → waiting（返工） | reviewer `review rework` | host 状态矩阵 + task-store 既有返工用例 | PASS |
| 任意可取消状态 → cancelled | Cancel | board E2E + host 用例 | PASS |
| block / unblock | 用户 block/unblock | task-store 既有 blocker 用例 | PASS |
| dispatch pending/claimed → accepted | 真实 mock Bot 投递 | board E2E `dispatch accepted` | PASS |

## 2. 本轮实际执行

### Board E2E

命令：

```powershell
cd D:\DS-Bot\ds-bot
$env:BOARD_E2E_NODE='D:\tmp\node-v24.22.3\node-v24.22.3-win-x64\node.exe'
node test/e2e/board.e2e.mjs --fresh
```

结果：

- **23 checks passed, 0 failed**
- 覆盖打开看板、Draft 创建/提交/取消/恢复、创建完整卡片、拖拽派发、Bot 投递 accepted、描述/标签/截止/checklist、评论增删改、附件上传/封面、刷新持久化、60 秒空闲网络监控、无 console/page error。
- artifact：`ds-bot/test/e2e/artifacts/20261129004802/`

### Full lifecycle E2E

命令：

```powershell
cd D:\DS-Bot\ds-bot
$env:BOARD_E2E_NODE='D:\tmp\node-v24.22.3\node-v24.22.3-win-x64\node.exe'
node test/e2e/lifecycle.e2e.mjs --fresh
```

结果：

- `lifecycle: 11 done`
- TDD 链、独立 review、release gates、summary report 全部通过；
- 11 个任务最终 `done`；从持久化任务库读取的状态序列：
  - 10 个子任务：`proposed → waiting → ready → working → reported → done`
  - 汇总任务：`proposed → waiting → ready → reported → done`
- bench home：`D:\DS-Bot\.dsh-test-lifecycle-e2e`
- 报告：`D:\DS-Bot\.dsh-test-lifecycle-e2e\bot\board-v1\release-reports\student-grades-1\summary.md`

### Host 状态矩阵测试

新增 `test/board-host/task-store.test.mjs` 用例：

`workflow status matrix reaches every lifecycle state and supports rework and restore`

断言：

- draft → proposed → waiting/ready → working → reported → done；
- reported → rework → waiting → working → reported → done；
- proposed → cancelled → proposed。

## 3. 本轮修复

真实 E2E 初次运行暴露：`Prepared task message does not match the live delivery`。

根因：

- DSH 0.2.2-rc.5 的 `rt.deliver` 会为每条投递生成 `source.transferId`；
- 看板调度器预生成的 task message 没有带 `transferId`；
- 实际投递时 `source.transferId` 多出，导致 prepared/live 深度比较失败，action 变成 `uncertain`。

修复：

- `delivery.js`：`taskMessage` 接受并写入 `transferId`；
- `board-service.js`：prepare 时生成 `transferId`，verify 时复现，deliver 时透传同一个值。

修复后 board E2E 的 `dispatch: the Bot delivery completes (accepted, not uncertain)` 通过。

## 4. 测试环境说明

- 使用 `D:\tmp\node-v24.22.3`（Node 24.22.3）。
- `ds-bot/dev/harness` 已按 `package-lock.json` 安装 `@deepseek-ai/dsh@0.2.2-rc.5`；此前 node_modules 是 `0.2.2-rc.1`，会导致 API 不一致。
- 首次 fresh bench 会显示遥测隐私提示；`board.e2e.mjs` 已新增自动点击 `.bt-priv-confirm`，避免遮挡看板入口。
- 本机为运行测试临时把 `ds-bot/node_modules/@deepseek-ai` 指向 app 安装依赖；该 junction 不进入 Git。

## 5. 仍需补的测试

- 真实 UI 上的 **review rework** 流程目前由 host 状态矩阵覆盖，lifecycle E2E 只覆盖 review pass；
- 真实 UI 上的 **block/unblock** 由 task-store 用例覆盖，未加入 board E2E；
- 自定义 State label/color 只影响展示，不影响状态机；状态迁移图/条件仍为后续工作。