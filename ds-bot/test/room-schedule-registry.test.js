import test from 'node:test'
import assert from 'node:assert/strict'
import { createRoomScheduleRegistry } from '../src/host/room-schedule-registry.mjs'

function setup(rooms, options = {}) {
  const rt = {
    state:{rooms:structuredClone(rooms)}, load:async()=>{}, readOnly:()=>undefined, homeLockVersion:()=>1,
    sessionOfRoom:r=>r.sessionId ?? r.id, botOf:id=>['pm','new-pm'].includes(id) ? {id} : undefined,
    save:async()=>{}, onSaved:()=>()=>{}, onHomeDrain(fn){this.close=fn}, warn(){},
  }
  let seq=0, revision=0
  const rows=new Map()
  const host={
    async create(request) {
      const id='schedule-'+ ++seq
      const row={id,title:request.title,prompt:request.prompt,target:request.target,kind:request.timing.kind,
        everySeconds:request.timing.every_seconds,status:'active',updatedAt:String(++revision)}
      rows.set(id,row)
      if (options.loseCreateResponse) {options.loseCreateResponse=false;throw Error('lost create response')}
      return structuredClone(row)
    },
    catalog:async()=>structuredClone(Array.from(rows.values())),
    async edit({id,action,expectedUpdatedAt,patch}) {
      const row=rows.get(id)
      if (row?.updatedAt!==expectedUpdatedAt)return {code:'schedule_conflict'}
      if(action==='delete'){rows.delete(id);return {id,deleted:true}}
      Object.assign(row,Object.fromEntries(Object.entries(patch).filter(([k])=>k!=='timing'&&k!=='active')))
      if(patch.timing)Object.assign(row,{kind:patch.timing.kind,everySeconds:patch.timing.every_seconds})
      if(patch.active !== undefined)row.status=patch.active ? 'active' : 'paused'
      row.updatedAt=String(++revision)
      return structuredClone(row)
    },
  }
  const start=()=>createRoomScheduleRegistry(rt,()=>host)
  return {rt,rows,host,start}
}

const room={id:'ui',name:'UI',members:['pm','new-pm'],admin:'pm',sessionId:'ui-part'}
test('native room schedules follow the actual room, preserve independent timing and business notes, and bind the current admin',async t=>{
  const {rt,rows,start}=setup({ui:room,dev:{...room,id:'dev',name:'Dev',sessionId:'dev-part'}})
  const mgr=start();t.after(()=>rt.close())
  await Promise.all(Array.from({length:6},()=>mgr.reconcile()))
  const [ui,dev]=[...rows.values()]
  assert.equal(rows.size,2);assert.equal(ui.everySeconds,1800);assert.equal(ui.target.sessionId,'ui-part')
  assert.doesNotMatch(mgr.lookup(ui.id,'ui-part').instructions,/DS-Bot room timer/)
  assert.equal(dev.target.sessionId,'dev-part');assert.equal(ui.status,'active')
  assert.match(ui.prompt,/每 30 分钟巡查一次/)
  assert.match(ui.prompt,/简体中文.*UTF-8.*CST（Asia\/Shanghai，UTC\+08:00）/)
  assert.doesNotMatch(ui.prompt,/宿主已判定群内安静/)
  assert.match(ui.prompt,/board_task list\/show.*group_goal show/)
  assert.match(ui.prompt,/子项状态变化同步父项/)
  assert.match(ui.prompt,/未立卡先用 board_task register/)
  assert.match(ui.prompt,/聊天、排队和接单不算进展/)
  assert.match(ui.prompt,/board_task operation/)
  assert.match(ui.prompt,/需用户决断时列出选项/)
  assert.match(ui.prompt,/核对每项未结任务/)
  assert.match(ui.prompt,/群回复中的 @姓名 和成员链接仅用于展示/u)
  assert.match(ui.prompt,/逾期仍需确认时，用 delegate_work 只向原接收人提一次具体的回执或状态问题/u)
  assert.match(ui.prompt,/核对授权、前置条件和适用的执行窗口。条件齐备后，用 delegate_work 的 to 和 goal/u)
  assert.match(ui.prompt,/汇报交接时引用工具回执中的接收人、交付状态/u)
  assert.match(ui.prompt,/反馈期限/)
  assert.equal(mgr.lookup(ui.id,'dev-part'),undefined);assert.equal(mgr.lookup(ui.id,'pm'),undefined)
  assert.equal(mgr.lookup(dev.id,'dev-part').adminId,'pm')
  assert.equal(mgr.ownerOf('unrelated'),undefined)
  ui.prompt+=' Follow the signed release milestones.';assert.equal(mgr.lookup(ui.id,'ui-part').prompt.includes('signed release'),false)
  await mgr.refresh();assert.ok(mgr.lookup(ui.id,'ui-part').prompt.includes('signed release'))
  rt.state.rooms.ui.name='New name';rt.state.rooms.ui.admin='new-pm'
  await mgr.reconcile()
  assert.equal(mgr.lookup(ui.id,'ui-part').adminId,'new-pm')
  rt.state.rooms.ui.sessionId='ui-part-2'
  assert.equal(mgr.lookup(ui.id,'ui-part'),undefined);assert.equal(mgr.ownerOf(ui.id),'ui')
  await mgr.reconcile();assert.equal(mgr.lookup(ui.id,'ui-part-2').adminId,'new-pm')
  assert.equal(ui.title,'DSBOT-GROUP/ui');assert.ok(ui.prompt.includes('signed release'))
  ui.status='paused';await mgr.refresh();assert.equal(mgr.lookup(ui.id,'ui-part-2'),undefined)
  await mgr.reconcile();assert.equal(ui.status,'paused')
  delete rt.state.rooms.dev;await mgr.reconcile();assert.equal(rows.has(dev.id),false);assert.equal(rows.size,1)
})

test('a Plane room schedule changes delivered instructions without changing the native prompt or its custom suffix', async t => {
  const { rt, rows, start } = setup({ ui: room })
  rt.hasPlaneBoardAssociation = roomId => roomId === room.id
  const registry = start()
  t.after(() => rt.close())
  await registry.reconcile()
  const [row] = rows.values()
  const custom = '统一本周证据包命名，保留回读链接。'
  const savedPrompt = row.prompt + '\n\n' + custom
  row.prompt = savedPrompt
  await registry.reconcile()

  const { prompt, instructions } = registry.lookup(row.id, 'ui-part')
  assert.equal(prompt, savedPrompt)
  assert.equal(row.prompt, savedPrompt)
  assert.match(instructions, /board_task list\/show 读原卡/u)
  assert.match(instructions, /board_task review_plane_work[^。]*隔离准备用 advance/u)
  assert.match(instructions, /用户在群看板确认/u)
  assert.match(instructions, /需要新卡时[^。]*交用户确认/u)
  assert.match(instructions, /用 delegate_work 只向原接收人提一次具体的回执或状态问题/u)
  assert.match(instructions, /已登记工作需要新交接[^\n]*用 delegate_work 的 to 和 goal/u)
  assert.match(instructions, /后续动作依赖前一步结果时，核验该结果后再派/u)
  assert.doesNotMatch(instructions, /board_task (?:register|operation)|DS-Bot room timer/u)
  assert.ok(instructions.endsWith(custom))
})

test('recover a lost create response on restart, leaving unrelated matching titles alone',async t=>{
  const {rt,rows,host,start}=setup({ui:room},{loseCreateResponse:true})
  const first=start()
  let durable
  rt.save=async()=>{durable=structuredClone(rt.state)}
  await assert.rejects(first.reconcile(),/lost create/);assert.equal(rows.size,1)
  const [actual]=rows.values()
  assert.ok(durable.roomSchedules.ui.token);assert.equal(durable.roomSchedules.ui.id,undefined)
  await rt.close()
  rt.state=durable
  const other=await host.create({title:actual.title,prompt:'A normal reminder with the same name',timing:{kind:'every',every_seconds:1800},target:{kind:'session',sessionId:'ui-part'}})
  const restarted=start();t.after(()=>rt.close())
  await restarted.refresh()
  assert.equal(restarted.known(actual.id),true);assert.equal(restarted.known(other.id),false)
  assert.equal(restarted.lookup(actual.id,'ui-part'),undefined)
  await restarted.reconcile();assert.equal(rows.size,2);assert.equal(restarted.ownerOf(other.id),undefined)
  assert.equal(restarted.lookup(actual.id,'ui-part').roomId,'ui')
  rows.delete(actual.id);await restarted.reconcile()
  assert.equal(rows.size,2);assert.ok(rows.has(other.id))
  assert.equal(restarted.ownerOf(actual.id),undefined);assert.equal(restarted.known(actual.id),true);assert.notEqual(rt.state.roomSchedules.ui.id,actual.id)
})

test('upgrade the default room prompt and keep its appended custom instructions',async t=>{
  const {rt,rows,start}=setup({ui:room});const mgr=start();t.after(()=>rt.close())
  await mgr.reconcile()
  const [row]=rows.values(), nextDefault=row.prompt
  const token=nextDefault.match(/\[DS-Bot room timer ([^\]]+)\]/)?.[1]
  assert.ok(token)
  const previous=`The current group administrator checks this group’s board, its assigned owners, outstanding work and deadlines. Follow up through the original task and record verified changes. [DS-Bot room timer ${token}]`
  const custom=' Keep the signed release milestone.'
  row.prompt=previous+custom
  await mgr.refresh();await mgr.reconcile()
  assert.equal(row.prompt,nextDefault+custom)
})

test('deliver the corrected .19 room patrol route before migrating its persisted native prompt', async t => {
  const { rt, rows, start } = setup({ ui: room })
  const registry = start()
  t.after(() => rt.close())
  await registry.reconcile()
  const [row] = rows.values()
  const { id } = row
  const { token } = rt.state.roomSchedules.ui
  const currentDefault = row.prompt
  const previousDefault = [
    '群管理员每 30 分钟巡查一次。使用简体中文、UTF-8 和 CST（Asia/Shanghai，UTC+08:00）。',
    '用 board_task list/show 核对每项未结任务，有目标再查 group_goal show。确认负责人、依赖、反馈期限和证据；聊天、排队和接单不算进展。未立卡先用 board_task register，条件齐备才开工；子项状态变化同步父项，完成以独立验收和回读为准。',
    '已约期限未到不催。逾期沿原交接以纯文本 @姓名 定向跟进一次，仍未确认就升级；无约定期限才按连续两次未确认升级。交接不明查原会话与接收回执；看板写入不明用原 operation_id 调 board_task operation、再 show 回读。不重派或换号规避未知。',
    '只在本轮权限内行动。暂停、停止或来源不明只读核对。需用户决断时列出选项、建议、影响和下次核对时间；其他阻塞由管理员协调。共享锁未释放前，推进独立工作。无可执行事项、到期跟进或待决变化时静默。',
  ].join('\n') + ` [DS-Bot room timer ${token}]`
  const custom = '\r\n\r\n本组证据包使用签字清单。'
  row.prompt = previousDefault + custom
  await registry.refresh()

  const before = registry.lookup(id, 'ui-part')
  assert.equal(before.prompt, previousDefault + custom)
  assert.doesNotMatch(before.instructions, /纯文本 @姓名 定向跟进|DS-Bot room timer/u)
  assert.match(before.instructions, /用 delegate_work 只向原接收人提一次具体的回执或状态问题/u)
  assert.match(before.instructions, /以上|上述交付规则/u)
  assert.ok(before.instructions.endsWith(custom.trim()))
  rt.hasPlaneBoardAssociation = id => id === room.id
  const plane = registry.lookup(id, 'ui-part')
  assert.equal(plane.prompt, previousDefault + custom)
  assert.match(plane.instructions, /隔离准备用 advance/u)
  assert.doesNotMatch(plane.instructions, /纯文本 @姓名 定向跟进|board_task register/u)

  row.status = 'paused'
  await registry.reconcile()
  assert.equal(rows.size, 1)
  assert.equal(rt.state.roomSchedules.ui.id, id)
  assert.equal(rt.state.roomSchedules.ui.token, token)
  assert.equal(row.prompt, currentDefault + custom)
  assert.equal(row.status, 'paused')
  assert.equal(row.target.sessionId, 'ui-part')
  assert.equal(registry.lookup(id, 'ui-part'), undefined)
  const updatedAt = row.updatedAt
  await registry.reconcile()
  assert.equal(row.updatedAt, updatedAt)
})

test('upgrade the 0.3.9 default room prompt and keep its appended custom instructions',async t=>{
  const {rt,rows,start}=setup({ui:room});const mgr=start();t.after(()=>rt.close())
  await mgr.reconcile()
  const [row]=rows.values(), nextDefault=row.prompt
  const token=nextDefault.match(/\[DS-Bot room timer ([^\]]+)\]/)?.[1]
  assert.ok(token)
  const previous=[
    'Every 10 minutes, inspect this group’s goal and original task board. Stay silent while the group is actively progressing.',
    'If the goal is active and incomplete while this group is idle, take a concrete authorized step now; do not say only “waiting” or reply [PASS] because a task is blocked.',
    'Identify the highest-priority unfinished task, its exact owner, the next action or evidence, and who can clear any blocker. Follow up in the group using a plain-text @Name for the one person who must act; never put the mention in backticks, code, or a link, and never use @all. Include the task ID, requested action/evidence, feedback deadline, and next check. Make at most one effective follow-up per owner for the same task in this cycle and record progress on the original board item.',
    'For an uncertain handoff, inspect its original receipt and ask the known recipient only to confirm receipt and current status; explicitly do not repeat or restart the work. Do not send another assignment or change its request ID to bypass uncertainty.',
    'Do not repeat a follow-up while its stated deadline is still open. Use that time for independent authorized work and record the next check. If a deadline is missed or two scheduled checks pass without confirmation, escalate with a plain-text @Name to the specific authorized person who can unblock or decide; do not leave an ownerless or open-ended wait.',
    'If a shared lock is held, verify the current holder, ask that person to finish/report/release, and do not dispatch conflicting work. Once the lock is verified idle, continue the queued task. Honor an explicit user pause or stop and never mark reported work done without acceptance evidence.',
  ].join(' ') + ' [DS-Bot room timer ' + token + ']'
  const custom=' Keep the signed release milestone.'
  row.prompt=previous+custom
  await mgr.refresh();await mgr.reconcile()
  assert.equal(row.prompt,nextDefault+custom)
})

test('upgrade both 0.3.10 managed prompts and preserve the custom suffix, schedule ID and pause',async t=>{
  const {rt,rows,start}=setup({ui:room});const mgr=start();t.after(()=>rt.close())
  await mgr.reconcile()
  const [row]=rows.values(), nextDefault=row.prompt
  const token=nextDefault.match(/\[DS-Bot room timer ([^\]]+)\]/)?.[1]
  assert.ok(token)
  const previous=[
    'Every 10 minutes, inspect this group’s active goal and original task board.',
    'Count progress only when the goal stage or task status/evidence changes, or the assigned owner provides verifiable evidence before an open deadline. A live turn, queued message, chat activity, accepted handoff, or “working” label alone is not proof that work progressed.',
    'If the goal is active and incomplete and there is no verified progress, take a concrete authorized step now even if the group has an active conversation or live turn; do not say only “waiting” or reply [PASS] because a task is blocked.',
    'Identify the highest-priority unfinished task, its exact owner, the next action or evidence, and who can clear any blocker. Follow up in the group using a plain-text @Name for the one person who must act; never put the mention in backticks, code, or a link, and never use @all. Include the task ID, requested action/evidence, feedback deadline, and next check. Make at most one effective follow-up per owner for the same task in this cycle and record progress on the original board item.',
    'For an uncertain handoff, inspect its original receipt and ask the known recipient only to confirm receipt and current status; explicitly do not repeat or restart the work. Do not send another assignment or change its request ID to bypass uncertainty.',
    'Do not repeat a follow-up while its stated deadline is still open. Use that time for independent authorized work and record the next check. If a deadline is missed or two scheduled checks pass without confirmation, escalate with a plain-text @Name to the specific authorized person who can unblock or decide; do not leave an ownerless or open-ended wait.',
    'For blockers that require a user decision, the group administrator reports the exact decision needed to the user and records the blocker and next check. For blockers within the group’s authority, the administrator coordinates owners and dependencies until the work moves; record the outcome on the original board item.',
    'If a shared lock is held, verify the current holder, ask that person to finish/report/release, and do not dispatch conflicting work. Once the lock is verified idle, continue the queued task. Honor an explicit user pause or stop and never mark reported work done without acceptance evidence.',
  ].join(' ')
  const tracking = 'At each scheduled check, review every open item on the group’s shared task board. Reconcile its status, owner, blocker, evidence, and next check with the latest verified information, and record status changes on the original item. Keep following up until the work is complete or a user decision is required; never mark reported work done without acceptance evidence.'
  const custom=' Keep the signed release milestone.'
  for (const prefix of [previous, previous + ' ' + tracking]) {
    row.everySeconds = 600
    row.status = 'paused'
    row.prompt = prefix + ' [DS-Bot room timer ' + token + ']' + custom
    await mgr.reconcile()
    assert.equal(rows.size, 1)
    assert.equal(rt.state.roomSchedules.ui.id, row.id)
    assert.equal(row.everySeconds, 1800)
    assert.equal(row.status, 'paused')
    assert.equal(row.prompt, nextDefault + custom)
    const revision = row.updatedAt
    await mgr.reconcile()
    assert.equal(row.updatedAt, revision)
  }
})

test('upgrade 30-minute legacy English managed prompts and preserve room-specific Chinese suffix', async t => {
  const { rt, rows, start } = setup({ ui: room }); const mgr = start(); t.after(() => rt.close())
  await mgr.reconcile()
  const [row] = rows.values(), nextDefault = row.prompt
  const token = nextDefault.match(/\[DS-Bot room timer ([^\]]+)\]/)?.[1]
  assert.ok(token)
  const previous30 = [
    'Every 30 minutes, inspect this group’s active goal and original task board.',
    'Count progress only when the goal stage or task status/evidence changes, or the assigned owner provides verifiable evidence before an open deadline. A live turn, queued message, chat activity, accepted handoff, or “working” label alone is not proof that work progressed.',
    'If the goal is active and incomplete and there is no verified progress, take a concrete authorized step now even if the group has an active conversation or live turn; do not say only “waiting” or reply [PASS] because a task is blocked.',
    'Identify the highest-priority unfinished task, its exact owner, the next action or evidence, and who can clear any blocker. Follow up in the group using a plain-text @Name for the one person who must act; never put the mention in backticks, code, or a link, and never use @all. Include the task ID, requested action/evidence, feedback deadline, and next check. Make at most one effective follow-up per owner for the same task in this cycle and record progress on the original board item.',
    'For an uncertain handoff, inspect its original receipt and ask the known recipient only to confirm receipt and current status; explicitly do not repeat or restart the work. Do not send another assignment or change its request ID to bypass uncertainty.',
    'Do not repeat a follow-up while its stated deadline is still open. Use that time for independent authorized work and record the next check. If a deadline is missed or two scheduled checks pass without confirmation, escalate with a plain-text @Name to the specific authorized person who can unblock or decide; do not leave an ownerless or open-ended wait.',
    'For blockers that require a user decision, the group administrator reports the exact decision needed to the user and records the blocker and next check. For blockers within the group’s authority, the administrator coordinates owners and dependencies until the work moves; record the outcome on the original board item.',
    'If a shared lock is held, verify the current holder, ask that person to finish/report/release, and do not dispatch conflicting work. Once the lock is verified idle, continue the queued task. Honor an explicit user pause or stop and never mark reported work done without acceptance evidence.',
  ].join(' ')
  const tracking = 'At each scheduled check, review every open item on the group’s shared task board. Reconcile its status, owner, blocker, evidence, and next check with the latest verified information, and record status changes on the original item. Keep following up until the work is complete or a user decision is required; never mark reported work done without acceptance evidence.'
  const custom = '\n\n【研发协作群业务】只推进本群当前目标及实际原卡。'
  for (const prefix of [previous30, previous30 + ' ' + tracking]) {
    row.prompt = prefix + ' [DS-Bot room timer ' + token + ']' + custom
    await mgr.reconcile()
    assert.equal(row.everySeconds, 1800)
    assert.equal(row.prompt, nextDefault + custom)
  }
})

test('never create with an unpersisted marker or mutate native schedules while the roster is read-only', async t=>{
  const {rt,rows,start}=setup({ui:room});const mgr=start();t.after(()=>rt.close())
  let canWrite=false, durable
  rt.save=async()=>{if(!canWrite)throw Error('disk full');durable=structuredClone(rt.state)}
  await assert.rejects(mgr.reconcile(),/disk full/);assert.equal(rows.size,0)
  await assert.rejects(mgr.reconcile(),/disk full/);assert.equal(rows.size,0)
  canWrite=true;rt.readOnly=()=>'another writer';await mgr.reconcile();assert.equal(rows.size,0)
  rt.readOnly=()=>undefined;await mgr.reconcile();assert.equal(rows.size,1);assert.ok(durable.roomSchedules.ui.id)
})

test('an unavailable native room does not block another room owned by the same administrator', async t=>{
  const {rt,rows,host,start}=setup({ui:room,dev:{...room,id:'dev',sessionId:'dev-root'}})
  const create=host.create.bind(host)
  host.create=async request=>{if(request.target.sessionId==='ui-part')throw Error('Unavailable root');return create(request)}
  const mgr=start();t.after(()=>rt.close())
  await assert.rejects(mgr.reconcile(),/Unavailable root/)
  const [registered]=rows.values()
  assert.equal(rows.size,1);assert.equal(mgr.lookup(registered.id,'dev-root').roomId,'dev')
  host.create=create
  await mgr.reconcile()
  assert.equal(rows.size,2);assert.equal(mgr.lookup(registered.id,'dev-root').roomId,'dev')
})

test('a moved unconfirmed native record keeps its one identity and never follows an unverified copied marker', async t=>{
  const {rt,rows,start}=setup({ui:room},{loseCreateResponse:true});const mgr=start();t.after(()=>rt.close())
  await assert.rejects(mgr.reconcile(),/lost create/)
  const [first]=rows.values()
  first.target={kind:'session',sessionId:'wrong-room'}
  await assert.rejects(mgr.reconcile(),/Ambiguous/)
  assert.equal(rows.size,1);assert.equal(first.target.sessionId,'wrong-room');assert.equal(mgr.known(first.id),false)
  first.involvedSessionIds=['ui-part','wrong-room'];first.title='Human edit'
  await mgr.reconcile()
  assert.equal(rows.size,1);assert.equal(first.target.sessionId,'ui-part')
  assert.equal(mgr.lookup(first.id,'wrong-room'),undefined);assert.equal(mgr.lookup(first.id,'ui-part').roomId,'ui')
})

test('replacing a deleted paused managed schedule preserves the pause and human business requirements',async t=>{
  const {rt,rows,start}=setup({ui:room});const mgr=start();t.after(()=>rt.close())
  await mgr.reconcile()
  const [old]=rows.values()
  old.status='paused';old.prompt='Review the release backlog in the original group.'
  await mgr.reconcile();rows.delete(old.id)
  await mgr.reconcile()
  const [replacement]=rows.values()
  assert.notEqual(old.id,replacement.id);assert.equal(replacement.prompt,old.prompt)
  assert.equal(replacement.status,'paused');assert.equal(mgr.lookup(replacement.id,'ui-part'),undefined)
  replacement.status='active';await mgr.reconcile();assert.equal(mgr.lookup(replacement.id,'ui-part').prompt,old.prompt)
  const instructions = mgr.lookup(replacement.id, 'ui-part').instructions
  assert.match(instructions, /群回复中的 @姓名 和成员链接仅用于展示/u)
  assert.match(instructions, /上述交付规则/u)
  assert.ok(instructions.endsWith(old.prompt))
})

test('a lost creation receipt followed by an edited-away marker cannot duplicate or adopt a same-name task', async t=>{
  const {rt,rows,start}=setup({ui:room},{loseCreateResponse:true});const mgr=start();t.after(()=>rt.close())
  await assert.rejects(mgr.reconcile(),/lost create/)
  const [row]=rows.values()
  row.prompt='An externally edited request';row.title='A new title'
  await assert.rejects(mgr.reconcile(),/identify native room schedule/)
  assert.equal(rows.size,1);assert.equal(row.prompt,'An externally edited request')
  assert.equal(mgr.ownerOf(row.id),undefined)
})
