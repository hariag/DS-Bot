# Win11 任务栏轮次导航恢复报告

- 日期：2026-11-29
- 问题：DS-Bot Win11 桌面端私聊的轮次导航（右侧/左侧 turn marks）消失
- 结论：已恢复并通过当前安装实测

## 根因

DS-Bot 0.4.2 桌面端使用自研 `app/ui` Chat 渲染层，而不是 DSH 标准 `ChatView`。DSH 的 `TurnNavigator` 组件存在于依赖包和 UI 构建产物中，但自研 Chat 没有挂载它；同时会话 store 没有把 `turnOutline` 投影传给自研 Chat，因此不能直接复用 DSH 的导航数据源。

## 修复

- 在 `SessionTranscript` 的每一轮行外包一层 `data-chat-turn="N"` 锚点（`display:contents`，不改变布局）；
- 在自定义 Chat 中新增紧凑的 `TurnRail`：
  - 从当前 transcript 的 `[data-chat-turn]` 锚点生成 turn 列表；
  - 每个 turn 一个 tick；
  - hover/focus 显示 prompt/response 预览；
  - 点击滚动到对应 turn；
  - 滚动时更新 `aria-current` 活动 tick；
  - 窄窗口（<=900px）隐藏，保持响应式。
- 中英文文案：`Turn navigation` / `Jump to turn {turn}` / `Turn {turn}`。

代码：

- [session-chat.js](<D:/DS-Bot/app/ui/src/session-chat.js>)：`data-chat-turn` 锚点
- [chat.js](<D:/DS-Bot/app/ui/src/chat.js>)：`TurnRail`
- [app.css](<D:/DS-Bot/app/ui/src/app.css>)：`.dsb-turn-rail` 样式

## 实测证据

当前安装（Win11）：

私聊 “Chief”：

- `.dsb-turn-rail`：1
- `.dsb-turn-mark`：10
- `[data-chat-turn]` 锚点：19
- hover 第一个 mark：显示 preview（`收到回复：客户`）
- 滚动到底后点击第一个 mark：`scrollTop 367 → 0`，活动 tick `aria-current=true`

群聊 “VoiceInsight 项目组”：

- `.dsb-turn-rail`：1
- `.dsb-turn-mark`：7
- `[data-chat-turn]` 锚点：17
- 滚动到底后点击第一个 mark：`scrollTop 1054 → 0`

窄窗口 850px：rail 隐藏。

截图：

![Turn rail](<D:/aios/artifacts-tmp/turnnav-fixed2.png>)

群聊截图：

![Group turn rail](<D:/aios/artifacts-tmp/turnnav-group-fixed.png>)

## 验证

- `app npm run build`：通过
- `app npm run check-packed`：通过
- `app npm test`：**881 passed, 2 failed, 7 skipped**
  - 2 个失败均为本机环境问题：Windows symlink `EPERM`、release-notes git 测试的 `git` 返回 null；非本次 UI 改动引起
- 当前安装：
  - `app.asar` SHA256：`9F64F00C89BF72D6D3E79B94253952811616EC181ADA89567F60C18D3625732F`
  - 安装包 SHA256：`31CAD8D4102AE7FD8A7CBB2C2AEA60BADE79A4CABF91E3CE91602D116721FD42`

## 说明

私聊使用 transcript 的真实 turn 编号；群聊的 `room-chat` 数据没有 turn 字段，因此群聊把每条消息行作为导航锚点，提供等价的逐消息定位。两种模式都经过当前安装实测。