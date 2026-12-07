import { randomUUID } from 'node:crypto'

export const ROOM_POLL_SECONDS = 30 * 60
const titleOf = roomId => 'DSBOT-GROUP/' + roomId
const timing = {kind:'every', every_seconds:ROOM_POLL_SECONDS}
const marker = token => '[DS-Bot room timer ' + token + ']'
const previousPromptOf = token => 'The current group administrator checks this group’s board, its assigned owners, outstanding work and deadlines. Follow up through the original task and record verified changes. ' + marker(token)
const previousCurrentPromptOf = token => [
  'Every 10 minutes, inspect this group’s goal and original task board. Stay silent while the group is actively progressing.',
  'If the goal is active and incomplete while this group is idle, take a concrete authorized step now; do not say only “waiting” or reply [PASS] because a task is blocked.',
  'Identify the highest-priority unfinished task, its exact owner, the next action or evidence, and who can clear any blocker. Follow up in the group using a plain-text @Name for the one person who must act; never put the mention in backticks, code, or a link, and never use @all. Include the task ID, requested action/evidence, feedback deadline, and next check. Make at most one effective follow-up per owner for the same task in this cycle and record progress on the original board item.',
  'For an uncertain handoff, inspect its original receipt and ask the known recipient only to confirm receipt and current status; explicitly do not repeat or restart the work. Do not send another assignment or change its request ID to bypass uncertainty.',
  'Do not repeat a follow-up while its stated deadline is still open. Use that time for independent authorized work and record the next check. If a deadline is missed or two scheduled checks pass without confirmation, escalate with a plain-text @Name to the specific authorized person who can unblock or decide; do not leave an ownerless or open-ended wait.',
  'If a shared lock is held, verify the current holder, ask that person to finish/report/release, and do not dispatch conflicting work. Once the lock is verified idle, continue the queued task. Honor an explicit user pause or stop and never mark reported work done without acceptance evidence.',
].join(' ') + ' ' + marker(token)
const activePromptBeforeTracking = [
  'Every 10 minutes, inspect this group’s active goal and original task board.',
  'Count progress only when the goal stage or task status/evidence changes, or the assigned owner provides verifiable evidence before an open deadline. A live turn, queued message, chat activity, accepted handoff, or “working” label alone is not proof that work progressed.',
  'If the goal is active and incomplete and there is no verified progress, take a concrete authorized step now even if the group has an active conversation or live turn; do not say only “waiting” or reply [PASS] because a task is blocked.',
  'Identify the highest-priority unfinished task, its exact owner, the next action or evidence, and who can clear any blocker. Follow up in the group using a plain-text @Name for the one person who must act; never put the mention in backticks, code, or a link, and never use @all. Include the task ID, requested action/evidence, feedback deadline, and next check. Make at most one effective follow-up per owner for the same task in this cycle and record progress on the original board item.',
  'For an uncertain handoff, inspect its original receipt and ask the known recipient only to confirm receipt and current status; explicitly do not repeat or restart the work. Do not send another assignment or change its request ID to bypass uncertainty.',
  'Do not repeat a follow-up while its stated deadline is still open. Use that time for independent authorized work and record the next check. If a deadline is missed or two scheduled checks pass without confirmation, escalate with a plain-text @Name to the specific authorized person who can unblock or decide; do not leave an ownerless or open-ended wait.',
  'For blockers that require a user decision, the group administrator reports the exact decision needed to the user and records the blocker and next check. For blockers within the group’s authority, the administrator coordinates owners and dependencies until the work moves; record the outcome on the original board item.',
  'If a shared lock is held, verify the current holder, ask that person to finish/report/release, and do not dispatch conflicting work. Once the lock is verified idle, continue the queued task. Honor an explicit user pause or stop and never mark reported work done without acceptance evidence.',
]
const activePromptBeforeTrackingOf = token => activePromptBeforeTracking.join(' ') + ' ' + marker(token)
const trackedEnglishPromptOf = token => [
  ...activePromptBeforeTracking,
  'At each scheduled check, review every open item on the group’s shared task board. Reconcile its status, owner, blocker, evidence, and next check with the latest verified information, and record status changes on the original item. Keep following up until the work is complete or a user decision is required; never mark reported work done without acceptance evidence.',
].join(' ') + ' ' + marker(token)
const chineseV1PromptOf = token => [
  `群管理员每 ${ROOM_POLL_SECONDS / 60} 分钟巡查一次。用中文沟通与记录，文本采用 UTF-8，时间用北京时间 CST（Asia/Shanghai，UTC+08:00）。`,
  '逐项核对群共享看板的未结任务，在原卡更新负责人、状态、阻碍、证据及下次检查时间。以阶段变化、任务结果或可核验的新证据判断进展。仅有聊天、排队或接单记录不能证明任务已推进。完成须有验收证据。',
  '目标未达成且无实质进展时，优先推进最紧要的授权任务。需要协作时，用纯文本 @姓名 定向联系责任人，写明任务编号、所需动作或证据、反馈期限及下次检查时间。同一轮每项任务对同一人最多跟进一次，不用全员提醒。',
  '交接不明时查原回执，只向原接收人核实；不要重派或更换请求编号。未到期先做其他独立工作。逾期或连续两次巡查未获确认，找有权解决的人协调。需要用户决断时，由群管理员向用户说明待决定的问题并登记下次检查；其余阻碍由管理员协调至解决。',
  '遇共享锁先核持有人，联系其反馈并释放，锁空闲后再安排冲突任务。遵守用户的暂停和停止指令。',
].join('\n') + ' ' + marker(token)
const chineseV2PromptOf = token => [
  `群管理员每 ${ROOM_POLL_SECONDS / 60} 分钟巡查一次。用简体中文沟通与记录，文本采用 UTF-8，时间用北京时间 CST（Asia/Shanghai，UTC+08:00）。`,
  '巡查时必须通过 board_task list/show（并对照 group_goal show）逐项核对群共享看板的未结任务，检查编号是否唯一且已注册、在原卡更新负责人、状态、阻碍、证据及下次检查时间；子任务有任何状态变化时，同步检查并更新父任务状态。严禁未编号或未注册先开工，完成前必须同步最新状态与验收证据回看板。以阶段变化、任务结果或可核验的新证据判断进展。仅有聊天、排队或接单记录不能证明任务已推进。完成须有验收证据。',
  '目标未达成且无实质进展时，优先推进最紧要的授权任务。需要协作时，用纯文本 @姓名 定向联系责任人，写明任务编号、所需动作或证据、反馈期限及下次检查时间。同一轮每项任务对同一人最多跟进一次，不用全员提醒。',
  '交接不明时查原回执，只向原接收人核实；不要重派或更换请求编号。未到期先做其他独立工作。逾期或连续两次巡查未获确认，找有权解决的人协调。需要用户决断时，由群管理员向用户说明待决定的问题并登记下次检查；其余阻碍由管理员协调至解决。',
  '遇共享锁先核持有人，联系其反馈并释放，锁空闲后再安排冲突任务。遵守用户的暂停和停止指令。',
].join('\n') + ' ' + marker(token)
const chineseV3PromptOf = token => [
  `群管理员每 ${ROOM_POLL_SECONDS / 60} 分钟巡查一次。用简体中文沟通与记录，文本采用 UTF-8，时间用北京时间 CST（Asia/Shanghai，UTC+08:00）。`,
  '收到本巡检即表示宿主已判定群内安静；目标未达成且仅有聊天、排队或长期阻塞而无实质进展时，不得仅回复 [PASS] 或“等待中”，须推进最紧要的已授权任务或发起定向催办/升级。',
  '巡查时必须通过 board_task list/show（并对照 group_goal show）逐项核对群共享看板的未结任务，核对编号唯一性与立卡状态，在原卡更新负责人、状态（draft/proposed/ready/working/reported/done/waiting）、阻碍、证据及下次检查时间；子任务有任何状态变化时，同步检查并更新父任务状态。未注册任务须先同轮 board_task register 取唯一号立卡再 @责任人开工，完成前必须同步最新状态与验收证据回看板。完成须有独立验收证据。',
  '需要协作时，用纯文本 @姓名（不放在反引号、代码块或链接内）定向联系责任人，不用 @all/@所有人；写明任务编号、所需动作或证据、反馈期限及下次检查时间，同轮每项任务对同一人最多跟进一次。',
  '交接或派单状态不明（uncertain）时先用 board_task operation 或查原回执核实，只向原接收人确认，不重派、不换 operation_id/request_id。未到期先做其他独立工作；逾期或连续两次巡查未获确认，升级有决定权的人；需用户决断时由群管理员汇总选项、影响与下次检查时间上报，其余阻碍协调至解决。',
  '遇共享锁先核持有人，联系其反馈并释放，锁空闲后再安排冲突任务。遵守用户的暂停和停止指令。',
].join('\n') + ' ' + marker(token)
const chineseV4PromptOf = token => [
  `群管理员每 ${ROOM_POLL_SECONDS / 60} 分钟巡查一次。使用简体中文和 UTF-8，时间用北京时间 CST（Asia/Shanghai，UTC+08:00）。`,
  '用 board_task list/show 对照 group_goal show 核对每项未结任务的唯一编号、负责人、状态、阻碍、证据及下次检查。未立卡先用 board_task register 取得唯一编号再通知开工，子项状态变化同步父项，完成前核对独立验收并留证。',
  '目标未达成且无可核验进展时，推进就绪的授权任务。聊天、排队和接单不算进展。仍有应办事项时不能只回复 [PASS]。用纯文本 @姓名 定向联系，不嵌入代码或链接，不用 @all，附任务编号、动作或证据及反馈期限，同轮同人同项只跟进一次。交接不明查 board_task operation 或原回执，不重派、不换 operation_id/request_id。',
  '逾期或连续两次巡查未获确认，向有权处理的人升级。需用户决断时列出选项、影响和下次检查；其余阻碍由管理员协调。尊重暂停、停止及本回合工具权限。锁占用时对照持有人核实，锁释放后安排冲突工作，先推进其他独立事项。',
].join('\n') + ' ' + marker(token)
const chineseV5PromptOf = token => [
  `群管理员每 ${ROOM_POLL_SECONDS / 60} 分钟巡查一次。使用简体中文和 UTF-8，时间用北京时间 CST（Asia/Shanghai，UTC+08:00）。`,
  '用 board_task list/show 对照 group_goal show 核对每项未结任务的唯一编号、负责人、状态、阻碍、证据及下次检查。未立卡先用 board_task register 取得唯一编号再通知开工，子项状态变化同步父项，完成前核对独立验收并留证。',
  '已有在途实质工作或等待外部到期且无异常时先核在途状态，无需重复动作；目标未达成且无可核验进展时，推进就绪的授权任务。聊天、排队和接单不算进展，仍有应办事项时不能只回复 [PASS]。用纯文本 @姓名 定向联系，不嵌入代码或链接，不用 @all，附任务编号、动作或证据及反馈期限，同轮同人同项只跟进一次。交接不明查 board_task operation 或原回执，不重派、不换 operation_id/request_id。',
  '逾期或连续两次巡查未获确认，向有权处理的人升级。需用户决断时列出选项、影响和下次检查；其余阻碍由管理员协调。尊重暂停、停止及本回合工具权限。锁占用时对照持有人核实，锁释放后安排冲突工作，先推进其他独立事项。无未结事项或无新增变化且非补偿检查时静默结束。',
].join('\n') + ' ' + marker(token)
const patrolCadence = `群管理员每 ${ROOM_POLL_SECONDS / 60} 分钟巡查一次。使用简体中文、UTF-8 和 CST（Asia/Shanghai，UTC+08:00）。`
const patrolBoard = '用 board_task list/show 核对每项未结任务，有目标再查 group_goal show。确认负责人、依赖、反馈期限和证据；聊天、排队和接单不算进展。未立卡先用 board_task register，条件齐备才开工；子项状态变化同步父项，完成以独立验收和回读为准。'
const chineseV6PromptOf = token => [
  patrolCadence,
  patrolBoard,
  '已约期限未到不催。逾期沿原交接以纯文本 @姓名 定向跟进一次，仍未确认就升级；无约定期限才按连续两次未确认升级。交接不明查原会话与接收回执；看板写入不明用原 operation_id 调 board_task operation、再 show 回读。不重派或换号规避未知。',
  '只在本轮权限内行动。暂停、停止或来源不明只读核对。需用户决断时列出选项、建议、影响和下次核对时间；其他阻塞由管理员协调。共享锁未释放前，推进独立工作。无可执行事项、到期跟进或待决变化时静默。',
].join('\n') + ' ' + marker(token)
const patrolDisplay = '群回复中的 @姓名 和成员链接仅用于展示。需要接收人行动或答复时，使用本轮获准的工具。'
const patrolFollowup = '先核对原任务、会话与接收回执。已约反馈期限未到先做其他独立工作；逾期仍需确认时，用 delegate_work 只向原接收人提一次具体的回执或状态问题，引用原交接并注明只需答复状态、无须重做。为这条核实问题使用稳定的 request_id，不重派、不换原请求编号。仍无确认时升级给有权处理的人；无约定期限时按连续两次未确认升级。'
const patrolNewWork = '已登记工作需要新交接时，核对授权、前置条件和适用的执行窗口。条件齐备后，用 delegate_work 的 to 和 goal 发给明确的群成员，写明任务编号、动作、验收证据与反馈期限。后续动作依赖前一步结果时，核验该结果后再派给后续成员。'
const patrolReceipt = '汇报交接时引用工具回执中的接收人、交付状态及可用的工作编号。仅已入队就报告已入队；回执不明时核对原交接，避免重复发送。'
const patrolScope = '只在本轮权限内行动。暂停、停止或来源不明时只读核对。执行窗口、审批和共享锁约束相关动作，先推进已获授权的独立事项。需用户决断时列出选项、建议、影响和下次核对时间；其他阻塞由管理员协调。无可执行事项、到期跟进或待决变化时静默。'
const promptOf = token => [
  patrolCadence, patrolBoard, patrolDisplay, patrolFollowup, patrolNewWork, patrolReceipt,
  '看板写入不明用原 operation_id 调 board_task operation、再 show 回读。',
  patrolScope,
].join('\n') + ' ' + marker(token)
const currentPrompt = (prompt, token) => {
  if (typeof prompt !== 'string') return prompt
  // Some installations changed only the leading cadence on an English default.
  // Both spellings have equal length, so the original room suffix stays byte-exact.
  const candidate = prompt.replace(/^Every 30 minutes,/, 'Every 10 minutes,')
  for (const previous of [
    previousPromptOf(token), previousCurrentPromptOf(token), activePromptBeforeTrackingOf(token), trackedEnglishPromptOf(token),
    chineseV1PromptOf(token), chineseV2PromptOf(token), chineseV3PromptOf(token), chineseV4PromptOf(token), chineseV5PromptOf(token),
    chineseV6PromptOf(token),
  ]) {
    if (candidate.startsWith(previous)) return promptOf(token) + prompt.slice(previous.length)
  }
  return prompt
}

export function planeBoardReviewGuidance(zh) {
  if (zh) return '本群使用 Plane 看板。用 board_task list/show 读原卡，建卡、更新和验收状态由用户在群看板确认。逐项核对负责人、真实前置和原交接。计划日与复查时刻不阻塞符合条件的工作。对现有进行中卡片，逐步调用 board_task review_plane_work：独立且已授权的只读或隔离准备用 advance，填现有群负责人、稳定步骤名与原文证据；明确的操作下限用 window 注册该步骤的复查，保留原日期、时区和范围。窗口未核实时保留待核，继续独立评估准备工作。确无其他可推进的动作时用 reviewed，reason 必填简短的实质原因，如准备已完成、前置未满足或缺少授权，不写日期、时刻或时长。时间只留在引用原文中。证据不足用 unknown。窗口和待审批只约束相关步骤。派活以宿主回执为准，已入队仍须等待实际结果。需要新卡时先给出标题、父卡、负责人、验收标准，并交用户确认。'
  return 'This group uses Plane. Read cards with board_task list/show. The user confirms creation, edits and acceptance on the group board. Check each owner, true prerequisite and handoff. Planning dates and review times do not hold otherwise ready work. Report existing active steps with board_task review_plane_work. Use advance to queue authorized independent read-only or isolated preparation to its existing group owner, with a stable step name and exact evidence. Use window to recheck a specific verified execution lower bound, retaining its original date, zone and scope. Leave an unsupported wake unarmed and continue checking independent work. Use reviewed when no further independent step is ready. Its reason is required and gives the evidence-backed cause, such as completed preparation, an unmet prerequisite or missing authorization, without dates, times or durations. Keep timing in the original source clause. Use unknown when evidence is missing. Follow the host receipt through execution and result. Prepare a new card for user confirmation before assigning its implementation.'
}

export function planeDecisionGuidance(zh) {
  if (zh) return '本轮以 Plane 原卡和最新评论为准。逐张调用 board_task show，把清单的工作项 id 传给 task_id 并设 include_comments:true。跟随 patrolCoverage.remaining，直到本批每张（包括父项和已在等待的卡）都读过。分别核对采样结束、用户答复期限和允许执行的窗口。用 timing 的 kind 和原文完整 source_clause 保留用途、动作、方向及日期时区。只提请确实需要用户拍板、给权限或推动外部方的事项。用 board_task report_user_decisions 提交 task_id、revision、引用评论时的 evidence_comment_id、action、reason 和可选的 timing。没有用户动作时，先用 review_plane_work 核对每张卡的独立工作，再提交 decisions:[]。收到 incomplete、progress-incomplete 或 unsupported-time 时按原因补齐可核实的内容。收件箱以工具回执为准。清楚记录尚无法核实的内容。'
  return 'Read the original Plane cards and latest comments using board_task show with include_comments:true. Follow patrolCoverage.remaining for each item in this batch, including parents and waiting work. Distinguish measurement end, reply deadlines and execution windows. Use timing with the correct kind and exact complete source_clause to preserve purpose, operation, direction, date and zone. Use board_task report_user_decisions only for confirmed user actions, with task_id, revision, evidence_comment_id when citing a comment, action, reason and optional timing. When no user action is required, check independent work for every item with review_plane_work before submitting decisions:[]. Use incomplete, progress-incomplete or unsupported-time results to resolve each verifiable item. Confirm Inbox delivery from the tool result. Report unverified evidence explicitly.'
}

function reviewInstructions(prompt, token, planeLinked) {
  const standard = promptOf(token)
  const normalized = currentPrompt(prompt, token)
  const managed = normalized.startsWith(standard)
  const custom = (managed ? normalized.slice(standard.length) : normalized.replace(marker(token), '')).trim()
  const instructions = planeLinked ? [
    managed ? patrolCadence : '',
    planeBoardReviewGuidance(true), patrolDisplay, patrolFollowup, patrolNewWork, patrolReceipt,
    '有目标再查 group_goal show。聊天、排队和接单不算进展；验收须有证据。用户确认看板变更后用 board_task show 回读原卡。',
    patrolScope,
  ] : managed ? [standard.replace(marker(token), '').trim()] : [
    patrolDisplay, patrolFollowup, patrolNewWork, patrolReceipt, patrolScope,
  ]
  if (custom) instructions.push('以下群业务补充按当前授权、执行窗口与上述交付规则执行。', custom)
  return instructions.filter(Boolean).join('\n')
}
const bearsMarker = (row, binding) => row?.prompt?.includes(marker(binding.token)) === true
const originalTarget = (row, binding) => sessionOf(row) === binding.target || row?.involvedSessionIds?.includes(binding.target) === true
const sessionOf = row => row?.target?.kind === 'session' ? row.target.sessionId : undefined

// DSH assigns the schedule ID after creation. Persist a unique creation marker first
// so a restart between the two stores can recover precisely that DSH row.
export function createRoomScheduleRegistry(rt, service) {
  let generation = 0, snapshot = new Map(), serial, dirty = false, stopped = false, unsaved = false, timer, rosterKey
  const host = () => {
    const current = service()
    return !stopped && typeof current?.edit === 'function' && typeof current.create === 'function' ? current : undefined
  }
  const bindings = () => rt.state.roomSchedules ?? {}
  const rooms = () => Object.values(rt.state.rooms)
  const scopeKey = () => JSON.stringify(rooms().map(room => [room.id, rt.sessionOfRoom(room)]))
  const fail = message => { throw new Error(message) }

  async function refresh() {
    const source = host()
    if (!source) return
    await rt.load()
    const version = ++generation
    const rows = await source.catalog()
    if (source === host() && version === generation) snapshot = new Map(rows.map(row => [row.id, row]))
    return rows
  }
  function ownerOf(id) {
    if (!id) return undefined
    return Object.keys(bindings()).find(roomId => bindings()[roomId]?.id === id)
  }
  function known(id) {
    if (ownerOf(id)) return true
    if (!id) return false
    const row = snapshot.get(id)
    return Object.values(bindings()).some(binding => binding.retired?.includes(id)
      || (!binding.id && bearsMarker(row,binding) && originalTarget(row,binding)))
  }
  function lookup(id, sessionId) {
    const roomId = ownerOf(id), room = roomId && rt.state.rooms[roomId], row = snapshot.get(id)
    if (!host() || !room || bindings()[roomId]?.restorePaused || !sessionId || rt.sessionOfRoom(room) !== sessionId || !room.members.includes(room.admin)
      || !rt.botOf(room.admin) || rt.botOf(room.admin).private === true || sessionOf(row) !== sessionId || row.status !== 'active'
      || row.kind !== 'every' || row.everySeconds !== ROOM_POLL_SECONDS || row.title !== titleOf(roomId)) return
    const instructions = reviewInstructions(row.prompt, bindings()[roomId].token, rt.hasPlaneBoardAssociation?.(roomId) === true)
    return { roomId, adminId:room.admin, scheduleId:id, sessionId, prompt:row.prompt, instructions }
  }

  async function pass() {
    const source = host()
    if (!source) return
    await rt.load()
    if (source !== host()) return
    if (rt.readOnly() !== undefined) { schedule(30000); return }
    const lease = rt.homeLockVersion()
    const check = () => { if (source !== host() || rt.homeLockVersion() !== lease) fail('The schedule writer changed') }
    const rows = await refresh()
    check()
    const registry = rt.state.roomSchedules ??= {}
    const save = async () => { check(); unsaved = true; await rt.save({required:true}); check(); unsaved = false }
    if (unsaved) await save()
    async function edit(row, change) {
      check()
      const result = await source.edit({id:row.id,expectedUpdatedAt:row.updatedAt ?? null,...change})
      check()
      if (result?.code && result.code !== 'schedule_not_found') fail('Room schedule changed during reconciliation')
    }
    // Recheck the room after every durable write: its part, membership or
    // existence can change while the native service is waiting for its lock.
    async function ensureRoom(roomId) {
      check()
      const current = () => rt.state.rooms[roomId]
      let binding = registry[roomId]
      if (!binding) {
        if (!current()) return
        registry[roomId] = binding = {token:randomUUID(), target:rt.sessionOfRoom(current())}
        await save()
      }
      if (typeof binding.token !== 'string' || !binding.token) fail('Invalid saved room schedule binding')
      const findPending = pool => pool.filter(row => bearsMarker(row, binding))
      const couldBeOurs = row => row.title === titleOf(roomId) || originalTarget(row,binding)
      let row = binding.id ? rows.find(candidate => candidate.id === binding.id) : undefined
      if (!row && !binding.id) {
        const matches = findPending(rows)
        if (matches.length > 1 || (matches.length && !originalTarget(matches[0],binding))) fail('Ambiguous native room schedule creation')
        row = matches[0]
        if (!row && binding.beforeCreate && rows.some(candidate => couldBeOurs(candidate) && !binding.beforeCreate.includes(candidate.id))) {
          fail('Cannot identify native room schedule after its creation receipt was lost')
        }
      }
      if (!current()) {
        if (row) await edit(row,{action:'delete'})
        if (!(await refresh()).some(r => r.id === row?.id) && !current()) { delete registry[roomId]; await save() }
        return
      }
      if (!row) {
        if (binding.id) {
          // An externally deleted task is replaced under a new creation marker.
          const token = randomUUID()
          registry[roomId] = binding = {token, target:rt.sessionOfRoom(current()), retired:[...(binding.retired ?? []),binding.id],
            ...(binding.paused ? {restorePaused:true} : {}),
            ...(binding.customPrompt ? {restorePrompt:binding.customPrompt.replace(marker(binding.token),marker(token))} : {})}
          await save()
        }
        if (!current()) { dirty = true; return }
        const target = {kind:'session', sessionId:rt.sessionOfRoom(current())}
        if (!binding.beforeCreate || binding.target !== target.sessionId) {
          binding.target = target.sessionId
          binding.beforeCreate = rows.filter(couldBeOurs).map(entry => entry.id)
          await save()
        }
        if (!current() || rt.sessionOfRoom(current()) !== target.sessionId) { dirty = true; return }
        check()
        const created = await source.create({title:titleOf(roomId),prompt:promptOf(binding.token),timing,target})
        check()
        row = (await refresh()).find(entry => entry.id === created?.id)
        if (!row) fail('Native room schedule creation could not be confirmed')
      }
      if (row.id !== binding.id) { binding.id = row.id; delete binding.beforeCreate; await save() }
      if (!current()) { dirty = true; return }
      const target = rt.sessionOfRoom(current()), patch = {}
      if (row.title !== titleOf(roomId)) patch.title = titleOf(roomId)
      if (sessionOf(row) !== target) patch.target = {kind:'session',sessionId:target}
      if (row.kind !== 'every' || row.everySeconds !== ROOM_POLL_SECONDS) patch.timing = timing
      const updatedPrompt = currentPrompt(binding.restorePrompt ?? row.prompt, binding.token)
      if (updatedPrompt !== row.prompt) patch.prompt = updatedPrompt
      if (binding.restorePaused && row.status !== 'paused') patch.active = false
      else if (row.status === 'ended') patch.active = !binding.paused
      if (Object.keys(patch).length) {
        await edit(row,{action:'update',patch})
        const changed = (await refresh()).find(r => r.id === binding.id)
        if (!changed || sessionOf(changed) !== target || changed.title !== titleOf(roomId)
          || changed.kind !== 'every' || changed.everySeconds !== ROOM_POLL_SECONDS || changed.status === 'ended'
          || binding.restorePaused && changed.status !== 'paused' || updatedPrompt !== row.prompt && changed.prompt !== updatedPrompt) fail('Native room schedule update could not be confirmed')
        row = changed
      }
      const customPrompt = row.prompt === promptOf(binding.token) ? undefined : row.prompt
      if (binding.restorePaused || binding.restorePrompt || !!binding.paused !== (row.status === 'paused') || binding.customPrompt !== customPrompt) {
        binding.paused = row.status === 'paused'
        binding.customPrompt = customPrompt
        delete binding.restorePaused; delete binding.restorePrompt
        await save()
      }
    }
    let failure
    for (const roomId of new Set([...Object.keys(registry), ...rooms().map(room => room.id)])) {
      try { await ensureRoom(roomId) }
      catch (error) { check(); failure ??= error }
    }
    if (failure) throw failure
    await refresh()
  }
  function reconcile() {
    dirty = true
    if (!serial) {
      serial = (async () => {
        while (dirty && host()) { dirty = false; await pass() }
      })().finally(() => { serial = undefined })
    }
    return serial
  }
  function schedule(delay = 0) {
    if (!host() || timer) return
    timer = setTimeout(() => {
      timer = undefined
      reconcile().catch(error => { if (host()) { rt.warn('ds-bot: room schedules: %s', error.message); schedule(30000) } })
    },delay)
    timer.unref?.()
  }
  function prime() { rosterKey = scopeKey() }
  function rosterChanged() {
    const next = scopeKey()
    if (rosterKey === undefined) { rosterKey = next; return }
    if (rosterKey !== next) { rosterKey = next; schedule() }
  }
  const off = rt.onSaved(rosterChanged)
  rt.onHomeDrain(() => { stopped = true; clearTimeout(timer); off(); return serial?.catch(() => {}) })
  return {refresh, reconcile, schedule, prime, ownerOf, known, lookup}
}
