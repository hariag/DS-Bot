import { createManagedMainBotSchedule, filterPersonalReminderMessage } from './personal-board-schedule.mjs'

export const GIT_GOVERNANCE_POLL_SECONDS = 30 * 60
export const GIT_GOVERNANCE_SCHEDULE_TITLE = 'DSBOT-GIT/governance'

const marker = token => `[DS-Bot git governance timer ${token}]`

const pollSecondsOf = rt => {
  const configured = Number(rt.config?.gitGovernance?.pollSeconds)
  return Number.isFinite(configured) && configured >= 300 ? Math.floor(configured) : GIT_GOVERNANCE_POLL_SECONDS
}

const promptOf = (token, pollSeconds = GIT_GOVERNANCE_POLL_SECONDS) => [
  `主 Bot 每 ${Math.round(pollSeconds / 60)} 分钟巡查一次托管 GitHub/GitLab 仓库的 Issues、Pull/Merge Requests 与分支状态。使用简体中文、UTF-8 和 CST（Asia/Shanghai，UTC+08:00）。`,
  '1) 先调用 git_governance_snapshot 获取现行开源仓库快照（避免盲目轮询）。若接口鉴权缺失或本地未配置远端仓库，只读核对后如实记录缺口，不编造结论。',
  '2) Issues：逐条分析并核实代码与现行看板（board_task list/show 或绑定的 Plane 项目）。确认存在真实问题时，回复 Issue 说明定位结论，并立卡（指定明确负责人角色、验收条件与反查链接，严禁 no-role，避免同 Issue 重复建卡）安排修复；确认无问题、误报或已解决时，回复核实依据并关闭（close）该 Issue。',
  '3) Pull Requests / Merge Requests：逐条审查变更内容、目标分支、检查/测试状态与可合并性。符合标准且安全可合并时，合入主分支（main/master）或 dev 分支；判断不需要、过时或重复时，回复说明原因并关闭（close）；存在冲突、门禁失败或需人工授权时留评并指派对应 Bot 处理或上报。',
  '4) 分支（Branches）：原则上只保留主分支（main/master）、dev 分支以及每个 Bot 至多 1 个开发分支。已合入主分支或 dev 分支的分支及时清理关闭；若同一 Bot 存在多个未合并开发分支或有无归属残余分支，先核实是否仍在用并通知/收敛后清理；严禁删除主分支、dev 分支、受保护分支或未经核实的未合并工作。',
  '5) 若本轮无新增待处理 Issue、无可执行 PR/MR、且无已合并或超额分支需要清理，静默结束或只回一行「无动作」。',
].join('\n') + ' ' + marker(token)

export const filterGitGovernanceReminderMessage = filterPersonalReminderMessage

/**
 * Reconcile one managed periodic GitHub/GitLab governance schedule bound to
 * the active non-private Main Bot's chat session.
 */
export function createGitGovernanceSchedule(rt, service) {
  return createManagedMainBotSchedule(rt, service, {
    stateKey: 'gitGovernanceSchedule',
    title: GIT_GOVERNANCE_SCHEDULE_TITLE,
    logLabel: 'git governance schedule',
    markerOf: marker,
    pollSecondsOf: () => pollSecondsOf(rt),
    promptOf,
    isEnabled: () => rt.config?.gitGovernance !== false
      && (typeof rt.hasGitGovernanceTargets !== 'function' || rt.hasGitGovernanceTargets() === true),
  })
}
