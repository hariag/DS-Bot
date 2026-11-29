import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { harnessRequire, playwrightOf, reactDirOf } from './harness-root.mjs'

let assertions = 0
let assertionFailures = 0
for (const name of ['ok', 'equal', 'deepEqual', 'match', 'doesNotMatch']) {
  const original = assert[name]
  assert[name] = (...args) => {
    assertions += 1
    try { return original.apply(assert, args) } catch (error) { assertionFailures += 1; throw error }
  }
}

const dsbot = createRequire(new URL('../package.json', import.meta.url))
// The harness is optional here: the npm-installed dev/harness has no React, so
// BOARD_REACT_DIR supplies React 18's UMD builds and playwright-core the browser.
const web = harnessRequire()
const boardEntry = fileURLToPath(new URL('../src/client/task-board.js', import.meta.url))
const { build } = dsbot('esbuild')
const boardReact = reactDirOf(web)
if (!boardReact) throw new Error('Set BOARD_REACT_DIR to a node_modules directory holding react and react-dom (React 18 with UMD builds), or point DSH_HARNESS at an official DeepSeek Harness source checkout')
const react = join(boardReact, 'umd/react.development.js')
const reactDom = join(boardReact, '../react-dom/umd/react-dom.development.js')
const { chromium } = playwrightOf(web)
const chrome = process.env.CHROME_PATH || (existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe') ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' : undefined)

const shim = {
  name: 'board-fixture',
  setup(b) {
    b.onResolve({ filter: /^(react|react-dom|\.\/api\.js|\.\/i18n\.js)$/ }, x => ({ path: x.path, namespace: 'fixture' }))
    b.onLoad({ filter: /.*/, namespace: 'fixture' }, x => {
      if (x.path === 'react') return { contents: 'export const {createElement,useCallback,useEffect,useLayoutEffect,useRef,useState}=globalThis.React' }
      if (x.path === 'react-dom') return { contents: 'export const {createPortal,flushSync}=globalThis.ReactDOM' }
      if (x.path.endsWith('i18n.js')) return { contents: 'export const hostText=x=>x;export const dateLocale=()=>"en-US";export const t=(x,v={})=>x.replace(/\\{(\\w+)\\}/g,(_,k)=>String(v[k]??""))' }
      return { contents: 'export const call=()=>{throw Error("request injection required")}' }
    })
  },
}

const entry = `
import { TaskBoard, TASK_BOARD_CSS } from ${JSON.stringify(boardEntry)};
const h=React.createElement;
const keyListeners=new Set();
const add=window.addEventListener.bind(window), remove=window.removeEventListener.bind(window);
window.addEventListener=(type,fn,options)=>{if(type==='keydown')keyListeners.add(fn);return add(type,fn,options)};
window.removeEventListener=(type,fn,options)=>{if(type==='keydown')keyListeners.delete(fn);return remove(type,fn,options)};
globalThis.listenerCount=()=>keyListeners.size;
const sheet=document.createElement('style');sheet.textContent=\`body{font-family:system-ui,sans-serif;--bt-main:#fcfcfc;--bt-sidebar:#f7f7f7;--bt-card:#fff;--bt-ink:#141414;--bt-ink-2:#666;--bt-ink-3:#999;--bt-line:#e8e8e8;--bt-line-2:#d9d9d9;--bt-hover:#eee;--bt-accent:#4d6bfe;--bt-accent-ink:#fff;--bt-tag-bg:#eee;--bt-green:#00c972;--bt-danger:#e02135;--bt-danger-soft:#faeeee;--bt-glass-shadow:0 18px 50px #0003}\`+TASK_BOARD_CSS;document.head.append(sheet);
const actors=[{id:'a',name:'Alice'},{id:'b',name:'Bob'},{id:'user',name:'You'}];
const state=globalThis.fixture={calls:[],mode:'normal',revision:1,heldDecisions:{},heldRedos:{},queuedDecisions:{},workDecisions:{},scope:{kind:'room',id:'g1'},sealed:new Set(),resolvers:{},boardPlans:{},boardStarted:[],boardFinished:[],receiptPlans:{},receiptStarted:[],boardTitles:{},card:{description:'',labels:[],checklist:[],dueDate:'',dueComplete:false,comments:[],coverImageId:null},shares:[{id:'grant-old',targetRoomId:'g2',fields:['status']}],gallery:[{id:'png',name:'existing.png',mediaType:'image/png'},{id:'jpeg',name:'existing.jpg',mediaType:'image/jpeg'},{id:'bad',name:'broken.png',mediaType:'image/gif'}],created:[],commentSeq:0,phase2Tasks:[],releases:[],proposals:[]};
const canvas=document.createElement('canvas');canvas.width=2;canvas.height=2;canvas.getContext('2d').fillRect(0,0,2,2);
const images={png:{mediaType:'image/png',data:canvas.toDataURL('image/png').split(',')[1]},jpeg:{mediaType:'image/jpeg',data:canvas.toDataURL('image/jpeg').split(',')[1]},bad:{mediaType:'image/gif',data:'YWJj'}};
state.images=images;
function record(scope){const status=state.mode==='schedule'?(state.boardStatus??'proposed'):state.mode==='manual'?'proposed':'reported';const card=state.card;return {id:'T1',title:state.boardTitles[scope.kind+':'+scope.id]??(scope.id==='g1'?'Group task':'Personal task'),description:card.description||'',labels:card.labels,checklist:card.checklist,dueDate:card.dueDate||'',dueComplete:card.dueComplete===true,...(card.coverImageId?{coverImageId:card.coverImageId}:{}),comments:card.comments,owner:state.mode==='manual'?'user':'a',reviewer:'b',acceptance:'Evidence',dependencies:[],revision:state.revision,status,...(state.mode==='schedule'&&status==='ready'?{dispatchState:'accepted'}:{}),...(state.mode==='manual'?{personalProgress:state.progress??'todo'}:{}),shares:state.shares,images:state.gallery}}
globalThis.resetBoardState=()=>{state.calls=[];state.revision=1;state.progress='todo';state.boardStatus='proposed';state.card={description:'',labels:[],checklist:[],dueDate:'',dueComplete:false,comments:[],coverImageId:null};state.shares=[{id:'grant-old',targetRoomId:'g2',fields:['status']}];state.gallery=[{id:'png',name:'existing.png',mediaType:'image/png'},{id:'jpeg',name:'existing.jpg',mediaType:'image/jpeg'},{id:'bad',name:'broken.png',mediaType:'image/gif'}];state.created=[];state.commentSeq=0}
function phase2Commands(task){const commands=[...(task.fixtureCommands??[]),{type:'edit'},{type:'card-details'},{type:'reorder'},{type:'card-comment'}];if(task.status==='draft'){if(!(task.parentTaskId&&!task.owner&&!task.reviewer))commands.push({type:'submit'});commands.push({type:'cancel'})}else if(task.status==='cancelled')commands.push({type:'restore'});else commands.push({type:'cancel'});if(task.archivedAt)commands.push({type:'unarchive'});else commands.push({type:'archive'});if(!['done','cancelled'].includes(task.status)&&(state.releases??[]).some(release=>['draft','queued'].includes(release.status)))commands.push({type:'release-assign'});return commands}
globalThis.initPhase2=()=>{state.phase2Tasks=[{id:'T1',title:'Phase task',type:'feature',owner:'a',reviewer:'b',acceptance:'Evidence',dependencies:[],revision:1,status:'proposed',comments:[]}];state.releases=[{id:'rel-1',name:'Release one',version:'1.0',status:'draft',revision:1,position:0,createdAt:1700000000000,updatedAt:1700000000000},{id:'rel-2',name:'Release two',version:'2.0',status:'queued',revision:1,position:1,createdAt:1700100000000,updatedAt:1700200000000}];state.cycles=[];state.modules=[];state.views=[];state.intake=[];state.properties=[];state.states=[['draft','Draft','#94a3b8','backlog'],['proposed','Preparing','#a78bfa','unstarted'],['waiting','Waiting','#60a5fa','unstarted'],['ready','Ready','#38bdf8','started'],['working','In progress','#22c55e','started'],['reported','Awaiting review','#f59e0b','started'],['done','Done','#16a34a','completed'],['cancelled','Cancelled','#ef4444','cancelled']].map(([status,label,color,group],revision)=>({id:status,status,label,color,group,revision}));state.proposals=[{id:'p1',revision:1,kind:'update',status:'pending',taskId:'T1',taskTitle:'Phase task',proposer:'a',createdAt:1700000000000,note:'Confirm change',before:{title:'Phase task'},after:{title:'Phase task renamed'},baseRevision:1,review:{state:'ready'}}];state.calls=[];state.phase2Reject={id:'p2',revision:1,kind:'update',status:'pending',taskId:'T1',taskTitle:'Phase task',proposer:'b',createdAt:1700000001000,note:'Reject change',before:{type:'bugfix'},after:{type:'test'},baseRevision:1,review:{state:'ready'}}}
async function request(endpoint,payload){
 state.calls.push({endpoint,payload});
 if(endpoint==='board-project'){
  const availableRooms=[{id:'g1',name:'Development'},{id:'g2',name:'UX'}];
  return structuredClone({project:state.project??null,availableRooms,events:state.projectEvents??[],receipt:state.projectReceipt?.operationId===payload.operationId ? state.projectReceipt:null});
 }
 if(endpoint==='board-project-bind'){
  state.project={id:payload.projectId,name:payload.name,revision:1,coordinatorRoomId:payload.scope.id,rooms:[{id:'g1',name:'Development'},{id:'g2',name:'UX'}]};
  return {operationId:payload.operationId,revision:1,projectId:payload.projectId};
 }
 if(endpoint==='board-project-decide'){
  if(state.project.revision!==payload.expectedRevision)throw Object.assign(Error('stale project revision'),{code:'bot/invalid'});
  state.project.revision++;
  state.projectReceipt={operationId:payload.operationId,revision:state.project.revision,projectId:state.project.id};
  state.projectEvents=[{...payload,revision:state.project.revision,createdAt:1700000000000,actor:'user',originRoomId:payload.scope.id,audience:payload.roomIds,acknowledgements:[]}];
  if(state.dropProjectReply){state.dropProjectReply=false;throw Error('response lost')}
  return state.projectReceipt;
 }
 if(endpoint==='board-list'){
  if(state.mode==='retired'){
   const capabilities={create:false,upload:false,actors,commands:{},recoveryTargets:{}};
   if(payload.scope.kind==='personal'&&payload.scope.id==='user')return {tasks:[],retiredBoards:state.retiredMoved?[]:[{id:'deleted-room',taskCount:1,openCount:1}],capabilities};
   if(payload.scope.kind==='room'&&payload.scope.id==='deleted-room'){
    const task={id:'T-OLD',title:'Outstanding group task',revision:state.retiredDetached?5:4,status:'proposed',owner:'a',reviewer:'b',acceptance:'Original acceptance',dependencies:[],releaseId:state.retiredDetached?null:'old-release'};
    capabilities.commands[task.id]=[{type:state.retiredDetached?'recover-to-room':'release-assign'}];
    if(state.retiredDetached)capabilities.recoveryTargets[task.id]=[{id:'g2',name:'Current group'}];
    return {retired:true,tasks:state.retiredMoved?[]:[task],releases:[{id:'old-release',name:'Archived release history',status:'draft',revision:3,itemCount:state.retiredDetached?0:1}],capabilities};
   }
   throw Error('unexpected retired board scope');
  }
  if(state.mode==='held-task'){
   const task={id:'T-HELD',title:'Task with held delivery',owner:'a',reviewer:'b',acceptance:'Evidence',dependencies:[],revision:4,status:'ready',dispatchState:'uncertain'};
   const commands=[{type:'confirm-delivery'}];
   if(state.heldCanCancel)commands.push({type:'cancel'});
   if(state.heldCanClose)commands.push({type:'close-held-delivery'});
   if(state.heldClosed){
    task.revision++;task.status='cancelled';delete task.dispatchState;
    task.boardActivity=[{id:state.heldCommandReceipt.operationId,actor:'user',type:'close-held-delivery',at:Date.now()}];
   }
   return {tasks:[task],capabilities:{actors,commands:{[task.id]:state.heldClosed?[]:commands}}};
  }
  if(state.mode==='phase2'||state.mode==='proposal-conflicts'){
   const tasks=state.phase2Tasks.map(task=>({...task}));
   const releases=state.releases.map(release=>({...release,itemCount:tasks.filter(task=>task.releaseId===release.id).length,doneCount:tasks.filter(task=>task.releaseId===release.id&&task.status==='done').length}));
   const proposals=state.proposals.map(proposal=>({...proposal,taskTitle:tasks.find(task=>task.id===proposal.taskId)?.title}));
   const commands=Object.fromEntries(tasks.map(task=>[task.id,phase2Commands(task)]));
   const team = state.teamMode ? {
     releaseRoles:[{key:'projectManager',label:'Project Manager',required:true},{key:'reviewer',label:'Independent Reviewer',required:true}],
     releaseCandidates:{projectManager:[{id:'a',name:'Alice'},{id:'outside',name:'Outside'}],reviewer:[{id:'b',name:'Bob'}]},
   } : {};
   return {tasks,releases,proposals,cycles:state.cycles??[],modules:state.modules??[],views:state.views??[],intake:state.intake??[],properties:state.properties??[],states:state.states??[],...team,capabilities:{create:true,upload:false,actors,commands,shareTargets:{}}};
  }
  // Capture the snapshot before blocking so a stale response is observably old.
  const task=record(payload.scope);
  const key=payload.scope.kind+':'+payload.scope.id, plan=state.boardPlans[key]?.shift();
  if(plan){
   state.boardStarted.push(plan.id);
   if(plan.mode==='hold')await new Promise((resolve,reject)=>{state.resolvers['board:'+plan.id]=ok=>ok?resolve():reject(Error('board refresh failed'))});
   else if(plan.mode==='fail')throw Error('board refresh failed');
   state.boardFinished.push(plan.id);
  }
  if(state.mode==='slow'&&payload.scope.id==='g1') await new Promise(resolve=>setTimeout(resolve,500));
  const position=state.mode.startsWith('history-')?state.mode.slice(8):null;
  const legacy=state.mode==='legacy'?[{id:'old',title:'Legacy task',owner:'a',revision:1,status:'legacy-pending',legacy:{originalStatus:'pending',current:true,position:'current',goalStatus:'active'}},{id:'old-done',title:'Completed goal task',owner:'b',revision:1,status:'legacy-done',legacy:{originalTitle:'Completed goal task',originalStatus:'done',position:'previous',current:false,goalStatus:'active',useOverlay:true,boardRevision:0}}]:position?[{id:'history',title:state.historyTitle??'Original historical task',owner:'a',revision:5,status:position==='future'?'waiting':'legacy-done',legacy:{originalTitle:'Original historical task',originalStatus:position==='future'?'pending':'done',position,current:false,goalStatus:'active',useOverlay:true,boardRevision:state.historyRevision??0},boardHistory:state.historyAudit??[]}]:[];
  const shared=[{id:'T2',title:'Shared dependency',revision:1,status:'working',shared:true}];
  const created=state.created.filter(item=>item.scope===payload.scope.kind+':'+payload.scope.id).map(item=>item.task);
  return {tasks:[task,...created,...legacy,...shared],cycles:state.cycles??[],modules:state.modules??[],remoteChanges:state.mode.startsWith('monitor')&&payload.scope.kind==='personal'&&payload.scope.id==='user'?{status:state.mode==='monitor-denied'?'authorization unavailable':'ok',repository:'example/project',branch:'main',totalEvents:31,earlierUnknown:true,checkedAt:'2026-11-14T00:00:00.000Z',events:state.mode==='monitor-denied'?[]:[{sha:'a'.repeat(40),title:'Update service',author:'Developer',committed_at:'2026-11-14T00:00:00Z',kind:'relevant',paths:['src/index.js']}]}:undefined,recovery:state.mode==='recovery'?{available:true,incomplete:false,deliveriesIncomplete:false,sampledAt:1700000000000,items:state.recoveryEmpty?[]:[{recoveryId:'rec-1',botId:'a',botName:'Alice',sessionId:'session-original',exchangeId:'exchange-1',status:'uncertain',decision:state.heldDecisions['rec-1']?.choice??'open',decisionRevision:state.heldDecisions['rec-1']?.revision??0,redo:{operationId:'attempt-1',status:'unknown'},evidence:'inflight.json'},{recoveryId:'rec-2',botId:'b',botName:'Bob',sessionId:'session-other',exchangeId:'exchange-2',status:'uncertain',decision:'open',decisionRevision:0,redo:{available:false,state:'source-unavailable'},evidence:'inflight.json',secret:'SECRET-HIDDEN'}],deliveries:state.recoveryEmpty?[]:[{recoveryId:'d'.repeat(64),exchangeId:'queued-exchange-1',sessionId:'session-queued',recipientId:'b',recipientName:'Bob',status:'history-unavailable',decision:state.queuedDecisions['d'.repeat(64)]?.choice??'open',decisionRevision:state.queuedDecisions['d'.repeat(64)]?.revision??0,secret:'SECRET-QUEUED'}]}:{available:true,incomplete:false,sampledAt:1700000000000,items:[]},capabilities:state.mode==='readonly'?{}:state.mode==='capacity'?{create:true,actors,taskCount:1000,taskLimit:1000,taskLimitReached:true}:{create:true,upload:true,actors,shareTargets:{T1:[{id:'g2',name:'Design group'}]},commands:{T1:[{type:'edit'},{type:'card-details'},{type:'card-comment'},{type:'card-comment-edit'},{type:'card-comment-delete'},{type:'upload'},{type:'remove-image'},{type:'share'},{type:'unshare'},...(state.mode==='manual'?[{type:'personal-progress'},{type:'reorder'}]:[]),...(state.mode==='schedule'?[{type:'schedule'},{type:'reorder'}]:[])],old:[{type:'goal-task-edit'},{type:'goal-card-details'},{type:'goal-card-comment'},{type:'upload'}],history:[{type:'goal-history-title'},{type:'goal-card-details'},{type:'goal-card-comment'},{type:'upload'}],T2:[{type:'edit'},{type:'share'},{type:'upload'}]}}}
 }
 if(endpoint==='board-cycle-create'){if(!payload.cycle?.name)throw Error('invalid cycle');const item={...payload.cycle,revision:1,itemCount:0,doneCount:0};state.cycles.push(item);return structuredClone(item)}
 if(endpoint==='board-module-create'){if(!payload.module?.name)throw Error('invalid module');const item={...payload.module,revision:1,itemCount:0,doneCount:0};state.modules.push(item);return structuredClone(item)}
 if(endpoint==='board-view-create'){if(!payload.view?.name)throw Error('invalid view');const item={...payload.view,revision:1};state.views.push(item);return structuredClone(item)}
 if(endpoint==='board-intake-create'){if(!payload.item?.title)throw Error('invalid intake');const item={...payload.item,revision:1,createdAt:1700000000000,status:'pending'};state.intake.push(item);return structuredClone(item)}
 if(endpoint==='board-intake-update'){const item=state.intake.find(row=>row.id===payload.intakeId);if(!item)throw Error('unknown intake');item.status=payload.value.status;item.revision++;return structuredClone(item)}
 if(endpoint==='board-property-create'){if(!payload.property?.name)throw Error('invalid property');const item={...payload.property,revision:1};state.properties.push(item);return structuredClone(item)}
 if(endpoint==='board-state-update'){const item=state.states.find(row=>row.status===payload.stateId);if(!item)throw Error('unknown state');Object.assign(item,payload.value);item.revision++;return structuredClone(item)}
 if(endpoint==='board-release-configure-team'){
  if(state.teamMode==='refused')throw Object.assign(Error('Invalid release team'),{code:'bot/invalid'});
  state.teamRequest=payload;
  if(state.teamMode==='lost')throw Error('Connection lost');
  const release=state.releases.find(row=>row.id===payload.releaseId);
  Object.assign(release, payload.team, {canConfigureTeam:false, revision:release.revision+1});
  return {...release};
 }
 if(endpoint==='board-held-decision'){state.heldDecisions[payload.recoveryId]={choice:payload.choice,revision:payload.expectedRevision+1};return {decision:payload.choice,revision:payload.expectedRevision+1}}
 if(endpoint==='board-queued-delivery-decision'){state.queuedDecisions[payload.recoveryId]={choice:payload.choice,revision:payload.expectedRevision+1};return {decision:payload.choice,revision:payload.expectedRevision+1}}
 if(endpoint==='board-held-redo'){if(payload.confirmed!==true)throw Error('confirmation required');state.heldRedos[payload.recoveryId]=true;return {state:'submitted'}}
 if(endpoint==='legacy-review-list'){
  if(state.mode==='review-invalid-list')return {items:'invalid',incomplete:false};
  return {items:['work-a','work-b'].map((workId,index)=>({workId,owner:index?'b':'a',sender:index?'a':'b',canDecide:true,...(state.workDecisions[workId]??{choice:'open',revision:0})})),incomplete:false};
 }
 if(endpoint==='board-redo-preview'){
  if(state.candidateHold)await new Promise(resolve=>{state.resolvers['candidate']=resolve});
  if(state.candidateFail)throw Error('writer unavailable');
  return {kind:'unverified-legacy-candidate',producerVerified:false,executeAllowed:false,snapshotOnly:true,recoveryId:payload.recoveryId,sessionId:'session-original',textSegments:['Candidate task\\nSecond line']};
 }
 if(endpoint==='legacy-review-decision'){const old=state.workDecisions[payload.workId]??{choice:'open',revision:0};if(old.revision!==payload.expectedRevision)throw Error('stale');state.workDecisions[payload.workId]={choice:payload.choice,revision:old.revision+1};return state.workDecisions[payload.workId]}
 if(endpoint==='legacy-review-prepare')return {operationId:'manual-review:'+ (payload.kind==='create'?'a':'b').repeat(64)};
 if(endpoint==='legacy-review-operation')return {status:state.reviewReceipt?'committed':'unknown'};
 if(endpoint==='legacy-review-get'){
  const mode=state.mode;
  if(mode==='review-slow'&&payload.scope.id==='g5')await new Promise(resolve=>{state.resolvers['review:g5:'+payload.workId]=resolve});
  if(mode==='review-wrong-id')return {state:'not-created',workId:'different-work'};
  if(mode==='review-lost'&&state.reviewSaved)return {state:'evidence-needed',workId:payload.workId,owner:'a',revision:2,snapshot:{workId:payload.workId,sampledAt:1700000000000,sources:[]},history:[{revision:2,finding:{summary:'A verified result',evidenceRefs:[],unfinished:[]}}]};
  if(mode==='review-slow')return {state:'identity-unverified',archived:true};
  return {state:'not-created',liveRecovery:{available:true,sampledAt:1700000000000,ids:['session-original'],observed:{queue:'observed-present',held:'unknown'}}};
 }
 if(endpoint==='legacy-review-create')return {state:'needs-review',owner:'a',revision:1,snapshot:{workId:payload.workId,sampledAt:1700000000000,sources:[{sessionId:'session-original'}]},history:[]};
 if(endpoint==='legacy-review-finding'){
  if(state.mode==='review-lost'){state.reviewSaved=true;throw Error('response lost after save')}
  return {state:'evidence-needed',owner:'a',revision:2,snapshot:{workId:payload.workId,sampledAt:1700000000000,sources:[{sessionId:'session-original'}]},history:[{revision:2,finding:{summary:payload.summary,evidenceRefs:payload.evidenceRefs,unfinished:payload.unfinished}}]};
 }
 if(endpoint==='board-image')return images[payload.imageId];
  if(endpoint==='board-command'||endpoint==='board-upload'){
  if(state.mode==='retired'&&endpoint==='board-command'&&payload.type==='release-assign'){
   state.retiredDetached=true;
   state.retiredReceipt={operationId:payload.operationId,state:'committed'};
   return {};
  }
  if(state.mode==='retired'&&endpoint==='board-command'&&payload.type==='recover-to-room'){
   state.retiredReceipt={operationId:payload.operationId,state:state.retiredReject?'rejected':'committed',message:'Destination group membership changed'};
   if(!state.retiredReject)state.retiredMoved=true;
   return {};
  }
  if(state.mode==='held-task'&&endpoint==='board-command'){
   if(payload.type==='confirm-delivery')return {};
   if(payload.type==='cancel'){
    state.heldCanCancel=false;
    state.heldCanClose=true;
    state.heldCommandReceipt={operationId:payload.operationId,state:'rejected',message:'task action unresolved'};
    throw Error('task action unresolved');
   }
   if(payload.type==='close-held-delivery'){
    state.heldCommandReceipt={operationId:payload.operationId,state:state.heldProof?'committed':'rejected',message:'The original delivery could not be shown to have stopped. The card was not changed.'};
    state.heldClosed=state.heldProof;
    return {};
   }
   throw Error('unexpected held delivery command');
  }
  if(state.mode==='lost')throw Error('network lost');
  if(endpoint==='board-upload'&&state.mode==='invalid-image')throw Error('rejected by host');
  if(state.mode==='hang'){
   const id=payload.operationId;
   await new Promise(resolve=>{state.resolvers[id]=resolve});
   if(state.sealed.has(id))throw Error('sealed');
  }
  if(state.mode==='phase2'&&endpoint==='board-command'){
   const type=payload.type,value=payload.value??{};
   if(type==='create'){
    state.phase2Tasks.push({id:payload.taskId,title:value.title,type:value.type||'feature',owner:value.owner,reviewer:value.reviewer,acceptance:value.acceptance,dependencies:value.dependencies??[],revision:1,status:value.draft?'draft':'proposed',comments:[],...(value.description?{description:value.description}:{}),...(value.priority?{priority:value.priority}:{}),...(value.startDate?{startDate:value.startDate}:{}),...(value.estimate!==undefined?{estimate:value.estimate}:{}),...(value.parentTaskId?{parentTaskId:value.parentTaskId}:{})});
    return {};
   }
   const task=state.phase2Tasks.find(item=>item.id===payload.taskId);
   if(!task)throw Error('unknown task');
   if(type==='move-item')task.parentTaskId=value.parentTaskId;
   if(type==='move-goal-item')state.phase2Tasks.find(item=>item.id===value.itemId).parentTaskId=value.parentTaskId;
   if(type==='card-details'){
    if(value.type)task.type=value.type;
    if('description' in value)task.description=value.description;
    if('stage' in value)task.stage=value.stage;
    for(const key of ['priority','startDate','estimate','cycleId','moduleIds','relations','subscribers','custom'])if(key in value)task[key]=value[key];
   }
   if(type==='submit'||type==='restore')task.status='proposed';
   if(type==='cancel')task.status='cancelled';
   if(type==='archive')task.archivedAt=1700000000000;
   if(type==='unarchive')delete task.archivedAt;
   if(type==='edit'){
    if('title' in value)task.title=value.title;
    if('owner' in value)task.owner=value.owner;
    if('reviewer' in value)task.reviewer=value.reviewer;
    if('acceptance' in value)task.acceptance=value.acceptance;
   }
   if(type==='card-comment')task.comments=[...(task.comments??[]),{id:'comment-'+(++state.commentSeq),author:'user',at:1700000000000,text:value.text}];
   task.revision++;
   return {};
  }
  if(state.mode==='conflict'){state.revision=2;return {}}
  if(endpoint==='board-upload'){
   for(const image of payload.images??[]){
    const id='upload-'+image.uploadId;
    state.gallery.push({id,name:image.name,mediaType:image.mediaType});
    images[id]={mediaType:image.mediaType,data:image.data};
   }
   state.revision++;
   return {};
  }
  const type=payload.type,value=payload.value??{};
  if(type==='personal-progress')state.progress=value.progress;
  if(type==='schedule')state.boardStatus='ready';
  if(type==='card-details'){
   for(const key of ['description','labels','checklist','dueDate','dueComplete'])if(key in value)state.card[key]=value[key];
   if('coverImageId' in value)state.card.coverImageId=value.coverImageId;
  }
  if(type==='card-comment')state.card.comments=[...state.card.comments,{id:'comment-'+(++state.commentSeq),author:'user',at:1700000000000,text:value.text}];
  if(type==='card-comment-edit')state.card.comments=state.card.comments.map(comment=>comment.id===value.commentId?{...comment,text:value.text}:comment);
  if(type==='card-comment-delete')state.card.comments=state.card.comments.filter(comment=>comment.id!==value.commentId);
  if(type==='remove-image')state.gallery=state.gallery.filter(image=>image.id!==value.imageId);
  if(type==='share')state.shares=[...state.shares,{id:'grant-'+(++state.commentSeq),targetRoomId:value.targetRoomId,fields:value.fields}];
  if(type==='unshare')state.shares=state.shares.filter(share=>share.id!==value.shareId);
  if(type==='create')state.created.push({scope:payload.scope.kind+':'+payload.scope.id,task:{id:payload.taskId,title:value.title,owner:value.owner,reviewer:value.reviewer,acceptance:value.acceptance,dependencies:value.dependencies??[],revision:1,status:value.schedule?'ready':'proposed',description:value.description??'',labels:value.labels??[],checklist:value.checklist??[],dueDate:value.dueDate??'',dueComplete:value.dueComplete===true,comments:[],shares:[],images:[],...(value.personalProgress!==undefined?{personalProgress:value.personalProgress}:{})}});
  if(type==='goal-history-title'){state.historyTitle=value.title;state.historyRevision=(state.historyRevision??0)+1;state.historyAudit=[{operationId:payload.operationId,at:1700000000000,kind:'title',reason:value.reason,before:{title:'Original historical task'},after:{title:value.title}}]}
  state.revision++;
  return {};
 }
 if(endpoint==='board-release-assign'||endpoint==='board-release-remove'){
   const task=state.phase2Tasks.find(item=>item.id===payload.taskId);
   const release=state.releases.find(item=>item.id===payload.releaseId);
   if(!task||!release)throw Error('release task unavailable');
   if(endpoint==='board-release-assign')task.releaseId=release.id; else delete task.releaseId;
   task.revision++;release.revision++;
   return {};
  }
  if(endpoint==='board-release-queue'||endpoint==='board-release-start'||endpoint==='board-release-cancel'){
   const release=state.releases.find(item=>item.id===payload.releaseId);
   if(!release)throw Error('release unavailable');
   release.status=endpoint==='board-release-queue'?'queued':endpoint==='board-release-start'?'running':'cancelled';
   release.revision++;
   return {};
  }
  if(endpoint==='board-proposal-decide'){
   const proposal=state.proposals.find(item=>item.id===payload.proposalId);
   if(!proposal)throw Error('Proposal is unavailable');
   if(state.mode==='proposal-conflicts'&&payload.decision==='confirm'){
    if(proposal.id==='race'){
     const task=state.phase2Tasks.find(item=>item.id===proposal.taskId);
     task.revision++;task.title='Changed during confirmation';
     proposal.review={state:'conflict',currentRevision:task.revision,currentStatus:task.status};
     throw Error('Task changed after this proposal was made');
    }
    if(proposal.id==='lost'||proposal.id==='unreceived'){
     state.lostProposalDecision=payload;
     throw Error('network lost');
    }
   }
   state.proposals=state.proposals.filter(item=>item.id!==payload.proposalId);
   if(payload.proposalId==='p1'&&payload.decision==='confirm'&&state.phase2Reject)state.proposals=[state.phase2Reject];
   return {proposal:{...proposal,status:payload.decision==='confirm'?'confirmed':'rejected'}};
  }
  if(endpoint==='board-operation-cancel'){
  if(state.mode==='cancel-fails')throw Error('network lost');
  state.sealed.add(payload.operationId);return {state:'rejected',message:'safely cancelled'};
 }
 if(endpoint==='board-operation'){
  if(state.mode==='proposal-conflicts'&&state.lostProposalDecision?.operationId===payload.operationId){
   if(!state.deliverProposalReceipt||state.lostProposalDecision.proposalId==='unreceived')return {state:'unknown'};
   state.proposals=state.proposals.filter(item=>item.id!==state.lostProposalDecision.proposalId);
   return {state:'committed'};
  }
  if(state.mode==='retired'&&state.retiredReceipt?.operationId===payload.operationId)return state.retiredReceipt;
  if(state.mode==='held-task'&&state.heldCommandReceipt?.operationId===payload.operationId)return state.heldCommandReceipt;
  if(state.teamMode==='lost' && state.teamRequest?.operationId===payload.operationId)return {state:'unknown'};
  const plan=state.receiptPlans[payload.operationId];
  if(plan){delete state.receiptPlans[payload.operationId];state.receiptStarted.push(plan.id);await new Promise(resolve=>{state.resolvers['receipt:'+plan.id]=resolve})}
  return {state:state.sealed.has(payload.operationId)?'rejected':state.mode==='lost'||state.mode==='cancel-fails'?'unknown':state.mode==='conflict'||state.mode==='invalid-image'?'rejected':'committed',message:state.mode==='invalid-image'?'Interlaced PNG is not supported':'stale revision'};
 }
 throw Error('unexpected endpoint '+endpoint);
}
const root=ReactDOM.createRoot(document.getElementById('root'));
globalThis.renderFixture=(scope,mode='normal',fresh=false)=>{state.scope=scope;state.mode=mode;
 const goal=mode.startsWith('periodic')?{id:'goal-1',revision:1,status:mode==='periodic-paused'?'paused':'active',reviewAttempt:mode==='periodic-confirmed'?{id:'attempt-1',state:'uncertain',at:1,terminalFailure:{at:2}}:mode==='periodic-no-id'?{state:'uncertain',at:1}:{id:'attempt-1',state:'uncertain',at:1}}:undefined;
 state.currentGoal=goal;
 const refreshGoal=async()=>{state.calls.push({endpoint:'refresh-goal',scope});if(mode==='periodic-refresh-fail')throw Error('offline');const current=mode==='periodic-changed'?{...state.currentGoal,revision:2}:state.currentGoal;return {roomsById:{[scope.id]:{goal:current}}}};
 const currentRoomGoal=id=>id===scope.id?state.currentGoal:undefined;
 const resolveReview=async(goalId,reviewId)=>{state.calls.push({endpoint:'review-resolve',scope,payload:{goalId,reviewId}});if(mode==='periodic-error')throw Object.assign(Error('stale'),{code:'bot/stale'});if(mode==='periodic-network')throw Error('offline')};
 root.render(h(TaskBoard,{...(fresh?{key:'board-'+(state.renderSeq=(state.renderSeq??0)+1)}:{}),scope,title:scope.id==='hierarchy'?'November delivery':'Board',goal,initialReview:mode.startsWith('periodic'),refreshGoal,currentRoomGoal,resolveReview,close:()=>{state.closed=(state.closed??0)+1},request}))};
globalThis.renderBoards=(scopes)=>{state.closedTitles=[];let open=scopes.map((scope,index)=>({scope,index,title:index===0?'First board':'Second board'}));const render=()=>root.render(h(React.Fragment,null,open.map(item=>h(TaskBoard,{key:item.index,scope:item.scope,title:item.title,request,close:()=>{if(!open.includes(item))return;state.closedTitles.push(item.title);open=open.filter(other=>other!==item);render()}}))));render()}
globalThis.clearFixture=()=>ReactDOM.flushSync(()=>root.render(null));
`
const bundle = await build({ stdin: { contents: entry, resolveDir: dirname(boardEntry), sourcefile: 'board-globalThis.fixture.js' },
  bundle: true, platform: 'browser', format: 'iife', write: false, plugins: [shim] })

async function exerciseColumns(page, rail) {
  const viewport=rail.locator('.bt-board-columns')
  const previous=rail.getByRole('button',{name:/^(Previous columns|上一组列表)$/})
  const next=rail.getByRole('button',{name:/^(Next columns|下一组列表)$/})
  await previous.waitFor();await next.waitFor()
  const railStatus=rail.locator('.bt-board-rail-status')
  await railStatus.waitFor()
  assert.match(await railStatus.innerText(),/Columns 1–\d+ of \d+/)
  assert.match(await railStatus.innerText(),/more/)
  const measure=()=>viewport.evaluate(el=>{const style=getComputedStyle(el),bar=getComputedStyle(el,'::-webkit-scrollbar');const outer=el.closest('.bt-board-content');return {left:el.scrollLeft,max:el.scrollWidth-el.clientWidth,outerMax:outer?outer.scrollWidth-outer.clientWidth:0,hidden:style.scrollbarWidth==='none'||bar.display==='none'||parseFloat(bar.height)===0}})
  let m=await measure()
  assert.ok(m.max>1,'column rail retains horizontal overflow for navigation')
  assert.equal(m.hidden,true,'horizontal scrollbar is visually hidden')
  assert.ok(m.outerMax<=1,'the surrounding board has no horizontal overflow')
  for(let i=0;i<12&&m.left<m.max-2;i++){await next.click();await page.waitForTimeout(250);m=await measure()}
  assert.ok(m.left>=m.max-2,'next control reaches the last column')
  const lastVisible=await viewport.evaluate(el=>{const r=el.getBoundingClientRect(),c=el.lastElementChild?.getBoundingClientRect();return !!c&&c.right<=r.right+2&&c.left>=r.left-2})
  assert.equal(lastVisible,true,'last column is fully visible at the end')
  for(let i=0;i<12&&m.left>2;i++){await previous.click();await page.waitForTimeout(250);m=await measure()}
  assert.ok(m.left<=2,'previous control returns to the first column')
  const firstVisible=await viewport.evaluate(el=>{const r=el.getBoundingClientRect(),c=el.firstElementChild?.getBoundingClientRect();return !!c&&c.left>=r.left-2&&c.right<=r.right+2})
  assert.equal(firstVisible,true,'first column is fully visible at the start')
}

async function approveChange(page, dialog) {
  const panel = dialog.locator('.bt-card-confirm').first()
  await panel.waitFor()
  await panel.getByRole('button', { name: 'Confirm', exact: true }).click()
  await panel.waitFor({ state: 'detached' })
}

const browser = await chromium.launch({ ...(chrome ? { executablePath: chrome } : {}), headless: true,
  args: ['--no-sandbox', '--disable-background-networking'] })
async function runBrowserCases() {
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('http://localhost:17394/**', route => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><div id="root"></div>' }))
  await page.goto('http://localhost:17394/')
  await page.addScriptTag({ path: react })
  await page.addScriptTag({ path: reactDom })
  await page.addScriptTag({ content: bundle.outputFiles[0].text })

  {
  await page.evaluate(() => {
    globalThis.fixture.retiredReject=true
    globalThis.renderFixture({kind:'personal',id:'user'},'retired',true)
  })
  const deletedBoards = page.getByRole('region',{name:'Deleted group boards'})
  await deletedBoards.getByRole('button',{name:/deleted-room/}).click()
  const deletedBoard = page.getByRole('dialog',{name:'Deleted group task board'})
  await deletedBoard.getByText('Deleted group · deleted-room · 1 cards').waitFor()
  assert.equal(await deletedBoard.getByRole('button',{name:'Project coordination',exact:true}).count(),0)
  await deletedBoard.getByRole('button',{name:'Release',exact:true}).click()
  await deletedBoard.getByText('Archived release history',{exact:true}).waitFor()
  assert.equal(await deletedBoard.getByRole('button',{name:/^(New release|Queue|Start)$/}).count(),0)
  await deletedBoard.getByRole('button',{name:'Status',exact:true}).click()
  await deletedBoard.getByText('Outstanding group task',{exact:true}).click()
  const recovery = page.getByRole('button',{name:'Move task to group'})
  assert.equal(await recovery.count(),0)
  await page.getByRole('button',{name:'Remove from release'}).click()
  await recovery.waitFor()
  assert.equal(await recovery.isDisabled(),true)
  await page.getByLabel('Destination group').selectOption('g2')
  await recovery.click()
  await page.locator('.bt-card-banner').getByText('Destination group membership changed').waitFor()
  await page.evaluate(() => { globalThis.fixture.retiredReject=false })
  await recovery.click()
  await deletedBoard.getByText('Task moved to the destination group').waitFor()
  const commands = await page.evaluate(() => globalThis.fixture.calls.filter(x=>x.endpoint==='board-command').map(x=>x.payload))
  assert.equal(commands.length,3)
  const [detach,...moves] = commands
  assert.deepEqual({scope:detach.scope,type:detach.type,taskId:detach.taskId,expectedRevision:detach.expectedRevision,value:detach.value},
    {scope:{kind:'room',id:'deleted-room'},type:'release-assign',taskId:'T-OLD',expectedRevision:4,value:{releaseId:null}})
  assert.equal(moves.length,2)
  for(const move of moves) assert.deepEqual({scope:move.scope,type:move.type,taskId:move.taskId,expectedRevision:move.expectedRevision,value:move.value},
    {scope:{kind:'room',id:'deleted-room'},type:'recover-to-room',taskId:'T-OLD',expectedRevision:5,value:{roomId:'g2'}})
  assert.equal(await deletedBoard.getByText('Outstanding group task',{exact:true}).count(),0)
  await deletedBoard.getByRole('button',{name:'Back to my task board'}).click()
  await page.getByRole('dialog',{name:'Board',exact:true}).waitFor()
  assert.equal(await deletedBoards.count(),0)
  assert.deepEqual(errors,[])
  }
  if(process.env.BOARD_RETIRED_ONLY==='1')return

  {
    await page.evaluate(() => {
      globalThis.fixture.calls=[]
      globalThis.renderFixture({kind:'room',id:'g1'},'held-task',true)
    })
    const card = page.getByText('Task with held delivery',{exact:true})
    await card.waitFor()
    await page.getByRole('button',{name:'Select',exact:true}).click()
    await page.getByRole('checkbox',{name:'Select card'}).check()
    assert.equal(await page.getByRole('button',{name:'Cancel selected'}).isDisabled(),true)
    await page.getByRole('button',{name:'Clear selection'}).click()
    await card.click()
    const modal = page.locator('.bt-card-modal')
    const ordinaryCancel = modal.getByRole('button',{name:'Cancel card',exact:true})
    const closeDelivery = modal.getByRole('button',{name:'Close delivery and cancel card',exact:true})
    await modal.getByText('Cancellation is unavailable while delivery is unresolved. Check the Bot session for progress.').waitFor()
    assert.equal(await ordinaryCancel.count(),0)
    assert.equal(await closeDelivery.count(),0)
    await modal.getByRole('button',{name:'Verify original delivery'}).click()
    await modal.getByRole('button',{name:'Close card'}).click()
    await page.evaluate(() => {
      globalThis.fixture.heldCanCancel=true
      globalThis.renderFixture({kind:'room',id:'g1'},'held-task',true)
    })
    await card.click()
    await ordinaryCancel.click()
    await modal.getByText('The task still has an open delivery. Refresh the board and check the original delivery before cancelling.').waitFor()
    assert.equal(await ordinaryCancel.count(),0,'an outdated Cancel disappears after the rejected operation is refreshed')
    await closeDelivery.click()
    const confirm = modal.getByRole('alertdialog',{name:'Close delivery and cancel card'})
    assert.match(await confirm.innerText(),/preserve the original delivery record/)
    assert.match(await confirm.innerText(),/Review any work already done/)
    await confirm.getByRole('button',{name:'Go back'}).click()
    const closeRequests = () => page.evaluate(() => globalThis.fixture.calls.filter(x=>x.endpoint==='board-command'&&x.payload.type==='close-held-delivery').map(x=>x.payload))
    assert.equal((await closeRequests()).length,0)
    await closeDelivery.click()
    await confirm.getByRole('button',{name:'Confirm cancellation'}).click()
    await modal.getByText('The original delivery could not be shown to have stopped. The card was not changed.').waitFor()
    await page.evaluate(() => { globalThis.fixture.heldProof=true })
    await closeDelivery.click()
    await confirm.getByRole('button',{name:'Confirm cancellation'}).click()
    await modal.getByText('Cancelled cards are not scheduled and can be restored.').waitFor()
    assert.equal(await closeDelivery.count(),0)
    await modal.locator('.bt-card-activity summary').click()
    await modal.getByText('Original delivery closed and card cancelled',{exact:true}).waitFor()
    const commands = await closeRequests()
    assert.equal(commands.length,2)
    assert.ok(commands[0].operationId !== commands[1].operationId)
    for(const {operationId,...command} of commands) {
      assert.match(operationId,/^[\da-f-]{36}$/u)
      assert.deepEqual(command,{scope:{kind:'room',id:'g1'},type:'close-held-delivery',taskId:'T-HELD',expectedRevision:4})
    }
    assert.deepEqual(errors,[])
  }
  if(process.env.BOARD_HELD_DELIVERY_ONLY==='1')return

  {
    await page.evaluate(() => {
      const state = globalThis.fixture
      globalThis.initPhase2()
      const root = state.phase2Tasks[0]
      for (let i=1; i<288; i++) state.phase2Tasks.push({ ...root,id:'large-card-'+i,title:'Large card '+i,
        status:'draft',...(i===287 ? { archivedAt:100 } : {}) })
      for (let i=1; i<=420; i++) state.phase2Tasks.push({ ...root,id:'large-item-'+i,title:'Large item '+i,
        parentTaskId:root.id,status:i===1?'done':'draft' })
      globalThis.renderFixture({kind:'room',id:'large-board'},'phase2',true)
    })
    const portal = page.getByRole('dialog',{name:'Board',exact:true})
    const parent = portal.locator('article[data-task-id="T1"]')
    const items = parent.locator('.bt-board-items')
    const tabs = portal.getByRole('group',{name:'Board view'})
    const lastItem = items.locator('[data-item-id="large-item-420"]')
    await parent.waitFor()
    assert.equal(await portal.locator('article[data-task-id]').count(),287)
    assert.match(await items.locator('summary').innerText(),/1\/420/)
    assert.equal(await items.locator('[data-item-id]').count(),0,'closed task trees keep their count without mounting item buttons')
    await items.locator('summary').click()
    await lastItem.waitFor({state:'attached'})
    assert.equal(await items.locator('[data-item-id]').count(),420)
    await lastItem.click()
    const itemDialog = page.getByRole('dialog',{name:'Large item 420',exact:true})
    await itemDialog.getByRole('button',{name:'Close card'}).click()
    assert.equal(await lastItem.evaluate(node=>node===document.activeElement),true)
    const lastNode = await lastItem.elementHandle()
    await items.locator('summary').click()
    await items.locator('summary').click()
    assert.equal(await lastItem.evaluate((current,previous)=>current===previous,lastNode),true,'reopening keeps the mounted item list')
    await lastNode.dispose()

    for (const [label, content] of [['Type','By type'],['Release','Release one'],['Archive','Large card 287'],['Activity','No activity yet.']]) {
      await tabs.getByRole('button',{name:label,exact:true}).click()
      await portal.getByText(content,{exact:true}).first().waitFor()
    }
    await tabs.getByRole('button',{name:'Status',exact:true}).click()
    await parent.waitFor()
    assert.equal(await items.locator('[data-item-id]').count(),0,'opening a different view does not preconstruct task trees in Status')
    assert.deepEqual(errors,[])
  }
  if(process.env.BOARD_LARGE_ONLY==='1')return

  {
    await page.evaluate(() => {
      const state = globalThis.fixture
      globalThis.initPhase2()
      const task = state.phase2Tasks[0]
      Object.assign(task, { title:'Current task title', revision:4 })
      state.phase2Tasks.push({...task,id:'race-task',title:'Task before race'})
      const update = {kind:'update',status:'pending',taskId:task.id,proposer:'a',revision:2,baseRevision:2,createdAt:1700000000000,
        before:{title:'Title at submission'},after:{title:'Proposed title'}}
      state.proposals = [
        {...update,id:'stale',review:{state:'conflict',currentRevision:4,currentStatus:'proposed'}},
        {...update,id:'comments',baseRevision:3,review:{state:'comments-only',currentRevision:4,currentStatus:'proposed'}},
        {...update,id:'unavailable',taskId:'missing',review:{state:'unavailable'}},
        {...update,id:'legacy-stale'},
        {...update,id:'new',kind:'create',baseRevision:0,taskId:'new-task'},
        {...update,id:'race',baseRevision:4,taskId:'race-task',review:{state:'ready',currentRevision:4}},
        {...update,id:'lost',baseRevision:4,review:{state:'ready',currentRevision:4}},
        {...update,id:'unreceived',baseRevision:4,review:{state:'ready',currentRevision:4}},
      ]
      globalThis.renderFixture({kind:'room',id:'proposal-conflicts'},'proposal-conflicts',true)
    })
    const portal = page.getByRole('dialog',{name:'Board',exact:true})
    await portal.getByRole('button',{name:/^Changes/}).click()
    const panel = portal.getByRole('region',{name:'Changes'})
    const entry = id => panel.locator('[data-proposal-id="'+id+'"]')
    const confirm = id => entry(id).getByRole('button',{name:'Confirm',exact:true})
    const closeOld = id => entry(id).getByRole('button',{name:'Close outdated proposal',exact:true})
    assert.equal(await confirm('stale').isDisabled(),true)
    assert.equal(await confirm('legacy-stale').isDisabled(),true)
    assert.equal(await confirm('unavailable').isDisabled(),true)
    assert.equal(await confirm('comments').isEnabled(),true)
    assert.equal(await confirm('new').isEnabled(),true)
    assert.match(await entry('comments').innerText(),/Only comments have changed/)
    assert.match(await entry('stale').innerText(),/Base revision 2 · Current revision 4/)
    assert.match(await entry('stale').locator('.bt-board-proposal-diff').innerText(),/Before: Title at submission[\s\S]*Current value: Current task title[\s\S]*After: Proposed title/)
    assert.equal(await entry('unavailable').getByRole('button',{name:'View current card'}).count(),0)

    const viewCard = entry('stale').getByRole('button',{name:'View current card'})
    await viewCard.click()
    await page.getByRole('dialog',{name:'Current task title',exact:true}).getByRole('button',{name:'Close card'}).click()
    assert.equal(await viewCard.evaluate(node=>node===document.activeElement),true)
    await closeOld('stale').click()
    const reason = entry('stale').getByLabel('Reason for closure')
    const submit = entry('stale').getByRole('button',{name:'Confirm closure'})
    await reason.fill(' ')
    assert.equal(await submit.isDisabled(),true)
    await reason.fill('The newer task title is authoritative.')
    await submit.click()
    await entry('stale').waitFor({state:'detached'})
    const decisions = () => page.evaluate(() => globalThis.fixture.calls.filter(call=>call.endpoint==='board-proposal-decide').map(call=>call.payload))
    const [closed] = await decisions()
    assert.deepEqual({proposalId:closed.proposalId,decision:closed.decision,expectedRevision:closed.expectedRevision,note:closed.note},
      {proposalId:'stale',decision:'reject',expectedRevision:2,note:'The newer task title is authoritative.'})

    await confirm('race').click()
    await entry('race').getByText(/Current revision 5/).waitFor()
    assert.equal(await confirm('race').isDisabled(),true)
    assert.equal((await decisions()).filter(decision=>decision.proposalId==='race').length,1,'reload never applies another confirmation after the conflict')

    await confirm('lost').click()
    const read = entry('lost').getByRole('button',{name:'Check action'})
    await read.waitFor()
    assert.equal(await confirm('lost').isDisabled(),true)
    await page.evaluate(() => { globalThis.fixture.deliverProposalReceipt=true })
    await read.click()
    await entry('lost').waitFor({state:'detached'})
    const lost = (await decisions()).filter(decision=>decision.proposalId==='lost')
    assert.equal(lost.length,1)
    const readIds = await page.evaluate(() => globalThis.fixture.calls.filter(call=>call.endpoint==='board-operation').map(call=>call.payload.operationId))
    assert.deepEqual(readIds,[lost[0].operationId,lost[0].operationId])

    await confirm('unreceived').click()
    const cancel = entry('unreceived').getByRole('button',{name:'Safely cancel pending request'})
    await cancel.waitFor()
    await cancel.click()
    await cancel.waitFor({state:'detached'})
    assert.equal(await confirm('unreceived').isEnabled(),true)
    const unreceived = (await decisions()).filter(decision=>decision.proposalId==='unreceived')
    assert.equal(unreceived.length,1)
    const cancelIds = await page.evaluate(() => globalThis.fixture.calls.filter(call=>call.endpoint==='board-operation-cancel').map(call=>call.payload.operationId))
    assert.equal(cancelIds.at(-1),unreceived[0].operationId)
    assert.deepEqual(errors,[])
  }
  if(process.env.BOARD_PROPOSAL_ONLY==='1')return
  await page.evaluate(() => { globalThis.fixture.calls=[] })

  await page.evaluate(() => globalThis.renderFixture({kind:'room',id:'g1'}, 'normal', true))
  await page.getByRole('button',{name:'Project coordination',exact:true}).click()
  const coordination = page.getByRole('region',{name:'Project coordination'})
  await coordination.getByRole('button',{name:'Link project groups'}).click()
  await coordination.getByLabel('Project ID').fill('engineering')
  await coordination.getByLabel('Name',{exact:true}).fill('Engineering')
  await coordination.getByLabel('UX',{exact:true}).check()
  await coordination.getByRole('button',{name:'Save',exact:true}).click()
  await coordination.getByRole('button',{name:'Record a decision'}).click()
  await coordination.getByLabel('Shared resource').fill('docs/tasks')
  await coordination.getByLabel('Decision',{exact:true}).fill('Preserve earlier revisions')
  await page.evaluate(() => { globalThis.fixture.project.revision++; globalThis.fixture.dropProjectReply=true })
  await coordination.getByRole('button',{name:'Save',exact:true}).click()
  await coordination.getByText('stale project revision').waitFor()
  assert.equal(await coordination.getByRole('button',{name:'Save',exact:true}).isDisabled(),true)
  await coordination.getByRole('button',{name:'Use reviewed revision 2'}).click()
  await coordination.getByRole('button',{name:'Save',exact:true}).click()
  await coordination.getByRole('button',{name:'Check action'}).click()
  await coordination.getByRole('listitem').getByText(/Preserve earlier revisions/).waitFor()
  assert.equal(await page.evaluate(()=>globalThis.fixture.calls.filter(c=>c.endpoint==='board-project-decide').length),2)
  assert.equal(await coordination.getByRole('button',{name:'Check action'}).count(),0)
  if (process.env.BOARD_PROJECT_SCREENSHOT) await coordination.screenshot({path:process.env.BOARD_PROJECT_SCREENSHOT})

  await page.evaluate(() => {
    globalThis.fixture.projectEvents[0].taskId='T1'
    globalThis.renderFixture({kind:'room',id:'g2'},'normal',true)
  })
  await page.getByRole('button',{name:'Project coordination',exact:true}).click()
  await coordination.getByText('Awaiting acknowledgement from Development · Awaiting acknowledgement from UX').waitFor()
  await coordination.getByRole('listitem').getByRole('button').click()
  await page.locator('.bt-card-dialog, .bt-card-modal').first().waitFor()
  assert.equal(await page.evaluate(()=>globalThis.fixture.calls.filter(c=>c.endpoint==='board-list').at(-1).payload.scope.id),'g1','opens the original group board')

  assert.deepEqual(errors,[])
  const openCardItems = async card => {
    const details = card.locator('.bt-board-items')
    await details.waitFor()
    if (await details.getAttribute('open') === null) await details.locator('summary').click()
  }

  await page.evaluate(() => {
    globalThis.initPhase2()
    globalThis.fixture.teamMode = 'refused'
    globalThis.fixture.releases[0].canConfigureTeam = true
    globalThis.fixture.releases[1].status = 'draft'
    globalThis.fixture.releases.push({id:'rel-3',name:'Published version',version:'1.1',status:'published',revision:2,position:2,canConfigureTeam:true})
    globalThis.renderFixture({kind:'room', id:'team-config'}, 'phase2', true)
  })
  await page.locator('.bt-board-views').getByRole('button',{name:'Release',exact:true}).click()
  const teamReleases = page.getByRole('region',{name:'Major version',exact:true}).getByRole('listitem')
  await teamReleases.nth(1).locator('.bt-release-open').click()
  const oldRelease = page.getByRole('dialog',{name:'Release details: Release two'})
  assert.equal(await oldRelease.getByRole('button',{name:'Configure release team'}).count(),0)
  await oldRelease.getByRole('button',{name:'Close',exact:true}).click()
  await teamReleases.nth(2).locator('.bt-release-open').click()
  const published = page.getByRole('dialog',{name:'Release details: Published version'})
  assert.equal(await published.getByRole('button',{name:'Configure release team'}).count(),0)
  await published.getByRole('button',{name:'Close',exact:true}).click()
  await teamReleases.first().locator('.bt-release-open').click()
  const teamDetail = page.getByRole('dialog',{name:'Release details: Release one'})
  await teamDetail.getByRole('button',{name:'Configure release team'}).click()
  const teamForm = page.getByRole('dialog',{name:'Configure release team',exact:true})
  const manager = teamForm.getByRole('combobox',{name:'Project Manager',exact:true})
  const reviewer = teamForm.getByRole('combobox',{name:'Independent Reviewer',exact:true})
  const values = select => select.locator('option').evaluateAll(options => options.map(option => option.value))
  assert.deepEqual(await values(manager),['','a','b'])
  assert.deepEqual(await values(reviewer),['','b','a'])
  assert.equal(await manager.inputValue(),'','a one-shot team form starts without a prefilled manager')
  assert.equal(await teamForm.getByRole('button',{name:'Save release team'}).isDisabled(),true,'a one-shot team form cannot be saved without choices')
  assert.equal(await page.evaluate(() => globalThis.fixture.calls.filter(call=>call.endpoint==='board-release-configure-team').length),0)
  await manager.selectOption('b')
  await reviewer.selectOption('a')
  await teamForm.getByRole('button',{name:'Save release team'}).click()
  await teamForm.getByRole('alert').filter({hasText:'Invalid release team'}).waitFor()
  assert.equal(await teamForm.getByRole('button',{name:'Save release team'}).isEnabled(),true,'an explicit refusal unlocks correction')
  await page.evaluate(() => { globalThis.fixture.teamMode = 'lost' })
  await teamForm.getByRole('button',{name:'Save release team'}).click()
  await teamForm.getByRole('button',{name:'Check action'}).waitFor()
  assert.equal(await teamForm.getByRole('button',{name:'Save release team'}).isDisabled(),true)
  const teamWrite = await page.evaluate(() => globalThis.fixture.teamRequest)
  assert.deepEqual(teamWrite.team,{projectManagerId:'b',roles:{projectManager:'b',reviewer:'a'}})
  assert.equal(teamWrite.releaseId,'rel-1')
  assert.equal(teamWrite.expectedRevision,1)
  assert.deepEqual(teamWrite.scope,{kind:'room',id:'team-config'})
  await teamForm.getByRole('button',{name:'Check action'}).click()
  assert.deepEqual(await page.evaluate(() => globalThis.fixture.calls.filter(call => call.endpoint==='board-operation').map(call=>call.payload.operationId)),[teamWrite.operationId,teamWrite.operationId])
  await page.evaluate(() => {
    const s=globalThis.fixture
    Object.assign(s.releases[0],s.teamRequest.team,{canConfigureTeam:false,revision:2})
    s.teamMode='committed'
    globalThis.clearFixture()
    globalThis.renderFixture({kind:'room',id:'team-config'},'phase2',true)
  })
  await page.waitForFunction(() => !sessionStorage.getItem('ds-bot:board-pending:room:team-config'))
  await page.locator('.bt-board-views').getByRole('button',{name:'Release',exact:true}).click()
  await teamReleases.first().locator('.bt-release-open').click()
  await teamDetail.getByText('2 assigned').waitFor()
  assert.equal(await teamDetail.getByRole('button',{name:'Configure release team'}).count(),0)
  assert.equal(await page.evaluate(() => globalThis.fixture.calls.filter(call=>call.endpoint==='board-release-configure-team').length),2,'receipt checks never resend the lost write')
  assert.equal(await page.evaluate(() => globalThis.fixture.calls.filter(call=>call.endpoint==='board-operation').at(-1).payload.operationId),teamWrite.operationId)
  await teamDetail.getByRole('button',{name:'Close',exact:true}).click()
  await page.evaluate(() => { globalThis.fixture.releases[1].canConfigureTeam=true })
  await page.getByRole('button',{name:'Refresh',exact:true}).click()
  await teamReleases.nth(1).locator('.bt-release-open').click()
  await oldRelease.getByRole('button',{name:'Configure release team'}).click()
  await teamForm.getByRole('button',{name:'Auto-fill roles'}).click()
  await teamForm.getByRole('button',{name:'Save release team'}).click()
  await oldRelease.getByText('2 assigned').waitFor()
  assert.equal(await page.evaluate(() => globalThis.fixture.teamRequest.releaseId),'rel-2')
  assert.equal(await page.evaluate(() => sessionStorage.getItem('ds-bot:board-pending:room:team-config')),null,'a successful write is confirmed even without a receipt read')
  assert.deepEqual(errors,[])
  if (process.argv.includes('--release-team')) return
  await page.evaluate(() => { globalThis.clearFixture(); globalThis.fixture.teamMode = undefined })

  // A room board renders an execution item in its feature and opens the same
  // full card for the owner or human. Reading the hierarchy needs no extra fetch.
  await page.evaluate(() => {
    globalThis.initPhase2()
    const parent = globalThis.fixture.phase2Tasks[0]
    globalThis.fixture.phase2Tasks.push({...parent,id:'I1',title:'Verify the retry',type:'test',owner:'b',reviewer:'a',
      parentTaskId:parent.id,status:'working',progress:{summary:'Retry covered',next:'Run the offline case'},
      comments:[{id:'milestone',workflowAction:'progress',author:'b',at:1700000000000,text:'Retry covered',next:'Run the offline case'}]})
    globalThis.fixture.phase2Tasks.push({id:'legacy-I2',parentTaskId:parent.id,title:'Existing goal item',owner:'a',revision:1,
      status:'legacy-done',legacy:{originalStatus:'done',position:'previous',goalStatus:'active'}})
    globalThis.fixture.phase2Tasks.push(
      {...parent,id:'archived-shell',archivedAt:100,title:'Former feature'},
      {...parent,id:'archived-child',parentTaskId:parent.id,archivedAt:100,title:'Archived work'},
      {...parent,id:'hidden-child',parentTaskId:'archived-shell',title:'Archived with its parent'})
    globalThis.renderFixture({kind:'room',id:'hierarchy'},'phase2',true)
  })
  const parentCard = page.locator('article[data-task-id="T1"]')
  await openCardItems(parentCard)
  const itemLink = parentCard.locator('[data-item-id="I1"]')
  await itemLink.waitFor()
  assert.equal(await page.locator('article[data-task-id="I1"]').count(),0)
  assert.match(await itemLink.innerText(),/Verify the retry/)
  assert.match(await itemLink.innerText(),/Bob/)
  assert.match(await itemLink.innerText(),/Run the offline case/)
  const boardReads = () => page.evaluate(() => globalThis.fixture.calls.filter(call => call.endpoint === 'board-list').length)
  await parentCard.locator('[data-item-id="legacy-I2"]').click()
  const goalDialog = page.getByRole('dialog',{name:'Existing goal item',exact:true})
  await goalDialog.getByRole('button',{name:'Close card'}).click()
  assert.equal(await page.locator('article[data-task-id="legacy-I2"]').count(),0)
  const readsBefore = await boardReads()
  await itemLink.click()
  const itemDialog = page.getByRole('dialog',{name:'Verify the retry',exact:true})
  await itemDialog.waitFor()
  assert.match(await itemDialog.locator('.bt-card-comments').innerText(),/Retry covered/)
  assert.equal(await itemDialog.locator('.bt-comment').getByRole('button',{name:'Edit',exact:true}).count(),0)
  await itemDialog.locator('[data-item-id="T1"]').click()
  const featureDialog = page.getByRole('dialog',{name:'Phase task',exact:true})
  await featureDialog.getByRole('button',{name:'Create task item'}).click()
  const createItem = page.getByRole('dialog',{name:'Create task item',exact:true})
  assert.equal(await boardReads(),readsBefore)
  await createItem.getByLabel('Title',{exact:true}).fill('Exercise the offline case')
  await createItem.getByLabel('Task type').selectOption('test')
  await createItem.getByLabel('Owner',{exact:true}).selectOption('a')
  await createItem.getByLabel('Independent reviewer').selectOption('b')
  await createItem.getByLabel('Acceptance criteria').fill('Retry succeeds after reconnect')
  await createItem.getByRole('button',{name:'Create card',exact:true}).click()
  await featureDialog.waitFor()
  const itemValue = await page.evaluate(() => globalThis.fixture.calls.find(call => call.endpoint === 'board-command' && call.payload.type === 'create').payload.value)
  assert.equal(itemValue.parentTaskId,'T1'); assert.equal(itemValue.type,'test')
  await featureDialog.getByRole('button',{name:'Close card'}).click()
  await itemLink.waitFor()
  assert.equal(await parentCard.locator('[data-item-id]').count(),3)
  await itemLink.click()
  const stageEditor = itemDialog.locator('.bt-card-work-stage')
  assert.ok(await stageEditor.evaluate(el => getComputedStyle(el).overflow !== 'hidden' && parseInt(getComputedStyle(el).minHeight) !== 260))
  await stageEditor.getByRole('button',{name:'Set work stage'}).click()
  await stageEditor.getByLabel('Work stage').fill('Release verification')
  await stageEditor.getByRole('button',{name:'Save'}).click()
  const stageConfirmation = itemDialog.getByRole('alertdialog')
  assert.match(await stageConfirmation.innerText(), /Release verification/)
  await stageConfirmation.getByRole('button',{name:'Confirm',exact:true}).click()
  await stageEditor.getByText('Release verification',{exact:true}).waitFor()
  await itemDialog.getByRole('button',{name:'Close card'}).click()
  assert.match(await itemLink.innerText(),/Release verification/)
  const beforeVersions = await boardReads()
  await page.locator('.bt-board-views').getByRole('button',{name:'Release',exact:true}).click()
  const major = page.getByRole('region',{name:'Major version',exact:true})
  assert.match(await major.innerText(), /November delivery/)
  assert.match(await major.innerText(), /1 cards · 3 task items/)
  const releases = major.getByRole('listitem')
  assert.equal(await releases.count(),2)
  assert.match(await releases.first().innerText(),/1\.0[\s\S]*Release one[\s\S]*Draft/)
  assert.match(await releases.nth(1).innerText(),/2\.0[\s\S]*Release two[\s\S]*Queued/)
  assert.equal(await major.getByText('Release timeline',{exact:true}).count(),1)
  assert.equal(await major.locator('.bt-release-track').count(),2)
  const firstVersionToggle=releases.first().locator('.bt-release-toggle')
  assert.equal(await firstVersionToggle.getAttribute('aria-expanded'),'true')
  assert.equal(await releases.first().locator('.bt-release-row-cards').count(),1)
  await firstVersionToggle.click()
  assert.equal(await firstVersionToggle.getAttribute('aria-expanded'),'false')
  assert.equal(await releases.first().locator('.bt-release-row-cards').count(),0)
  await firstVersionToggle.click()
  await releases.nth(1).locator('.bt-release-open').click()
  await page.getByRole('dialog',{name:'Release details: Release two'}).waitFor()
  assert.equal(await boardReads(),beforeVersions)

  await page.evaluate(() => {
    globalThis.initPhase2()
    const source = globalThis.fixture.phase2Tasks[0]
    source.releaseId = 'rel-1'
    globalThis.fixture.phase2Tasks.push(
      {...source, id:'F2', title:'Account permissions'},
      {...source, id:'B1', title:'Fix registration', type:'bugfix'},
      {...source, id:'F3', title:'A later release', releaseId:'rel-2'},
      {...source, id:'I3', title:'Check roles', type:'test', status:'draft', parentTaskId:source.id, fixtureCommands:[{type:'move-item'}]},
      {...source, id:'legacy-proof', title:'Original proof', parentTaskId:source.id, status:'legacy-done',
        legacy:{originalStatus:'done',position:'previous'}, fixtureCommands:[{type:'move-goal-item'}]})
    globalThis.renderFixture({kind:'room',id:'hierarchy-move'},'phase2',true)
  })
  await page.locator('.bt-board-views').getByRole('button',{name:'Type',exact:true}).click()
  for (const [id,title,commandType] of [['I3','Check roles','move-item'],['legacy-proof','Original proof','move-goal-item']]) {
    await openCardItems(page.locator('article[data-task-id="T1"]'))
    await page.locator('article[data-task-id="T1"] [data-item-id="'+id+'"]').click()
    const modal = page.getByRole('dialog',{name:title,exact:true})
    const select = modal.getByLabel('Destination card')
    assert.deepEqual(await select.locator('option').evaluateAll(options => options.map(option=>option.value)),['','F2','B1'])
    const move = modal.getByRole('button',{name:'Move to card',exact:true})
    assert.equal(await move.isDisabled(),true)
    await select.selectOption('B1')
    await move.click()
    await page.waitForFunction(type => globalThis.fixture.calls.some(c => c.endpoint==='board-command' && c.payload.type===type),commandType)
    const sent = await page.evaluate(type => globalThis.fixture.calls.find(c => c.endpoint==='board-command' && c.payload.type===type).payload,commandType)
    assert.equal(sent.taskId, commandType==='move-item' ? id : 'T1')
    assert.equal(sent.expectedRevision,1)
    assert.deepEqual(sent.value,commandType==='move-item' ? {parentTaskId:'B1'} : {itemId:id,parentTaskId:'B1'})
    await modal.locator('[data-item-id="B1"]').waitFor()
    await modal.getByRole('button',{name:'Close card'}).click()
    const targetCard = page.locator('article[data-task-id="B1"]')
    await openCardItems(targetCard)
    await targetCard.locator('[data-item-id="'+id+'"]').waitFor()
    assert.equal(await page.locator('article[data-task-id="T1"] [data-item-id="'+id+'"]').count(),0)
  }
  // The largest reconciled parent had 170 registered items. Only its item
  // list should scroll, leaving the title and the surrounding board operable.
  await page.evaluate(() => {
    globalThis.initPhase2()
    const parent = globalThis.fixture.phase2Tasks[0]
    for (let i=1; i<=170; i++) globalThis.fixture.phase2Tasks.push({...parent,id:'bulk-'+i,title:'Registered item '+i,type:'test',parentTaskId:parent.id})
    globalThis.renderFixture({kind:'room',id:'large-register'},'phase2',true)
  })
  await page.locator('.bt-board-section[aria-label="Workflow"]').waitFor()
  const denseRoot = page.locator('article[data-task-id="T1"]')
  const denseList = denseRoot.locator('.bt-board-item-list')
  await denseRoot.waitFor()
  await openCardItems(denseRoot)
  assert.equal(await denseList.locator('button').count(),170)
  assert.ok(await denseList.evaluate(el => el.scrollHeight > el.clientHeight * 5 && el.clientHeight <= 200))
  await denseList.locator('[data-item-id="bulk-170"]').click()
  await page.getByRole('dialog',{name:'Registered item 170'}).getByRole('button',{name:'Close card'}).click()
  await denseRoot.locator('.bt-board-card-title').click()
  await page.getByRole('dialog',{name:'Phase task'}).getByRole('button',{name:'Close card'}).click()
  assert.deepEqual(errors,[])
  if (process.argv.includes('--hierarchy')) return
  await page.evaluate(() => globalThis.clearFixture())

  await page.evaluate(() => globalThis.renderFixture({ kind:'personal', id:'user' }, 'monitor'))
  await page.getByText('Remote code changes (31)', { exact:true }).click()
  await page.getByText('Earlier history before the first checkpoint was not verified.').waitFor()
  await page.getByText('Update service').waitFor()
  assert.equal(await page.locator('a').filter({hasText:'aaaaaaaa'}).getAttribute('href'), 'https://github.com/example/project/commit/'+'a'.repeat(40))
  await page.evaluate(() => globalThis.renderFixture({ kind:'personal', id:'user' }, 'monitor-denied'))
  await page.getByRole('button', {name:'Refresh', exact:true}).click()
  await page.getByText('Status: Monitor authorization unavailable').waitFor()
  assert.equal(await page.getByText('Update service').count(),0)

  await page.evaluate(() => globalThis.renderFixture({ kind:'room', id:'g1' }, 'recovery'))
  await page.getByText('Group task', {exact:true}).waitFor()
  const recovery = page.locator('.bt-recovery-panel').filter({hasText:'Interrupted work'})
  await recovery.waitFor()
  const lastGroupRead = () => page.evaluate(() => globalThis.fixture.calls.filter(call => call.endpoint === 'board-list' && call.payload.scope.id === 'g1').at(-1)?.payload.includeRecovery)
  assert.equal(await lastGroupRead(), false, 'ordinary board reads skip recovery')
  assert.equal(await recovery.locator('.bt-recovery-record, .bt-recovery-delivery').count(), 0, 'collapsed records are not mounted even with an older host')
  assert.equal(await recovery.locator('.bt-recovery-count').count(), 0, 'unsampled recovery has no count')
  const desktop = page.viewportSize()
  await page.setViewportSize({width:650, height:850})
  const toolsToggle = page.getByRole('button', {name:'Board tools'})
  await toolsToggle.click()
  await page.evaluate(() => { globalThis.fixture.boardPlans['room:g1'] = [{id:'held-sample', mode:'hold'}] })
  await recovery.locator('summary').first().click()
  await page.waitForFunction(() => globalThis.fixture.boardStarted.includes('held-sample'))
  const readsInFlight = await page.evaluate(() => globalThis.fixture.calls.filter(call => call.endpoint === 'board-list').length)
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  assert.equal(await page.evaluate(() => globalThis.fixture.calls.filter(call => call.endpoint === 'board-list').length), readsInFlight, 'focus coalesces with the active board read')
  await toolsToggle.click()
  await page.evaluate(() => globalThis.fixture.resolvers['board:held-sample'](true))
  await page.waitForFunction(() => globalThis.fixture.boardFinished.includes('held-sample'))
  await page.setViewportSize(desktop)
  assert.equal(await recovery.evaluate(el => el.open), false, 'closing mobile tools collapses recovery')
  assert.equal(await recovery.locator('.bt-recovery-body').count(), 0, 'a late sample cannot reopen a collapsed panel')
  await recovery.locator('summary').first().click()
  await recovery.getByText('Alice', {exact:true}).waitFor()
  assert.equal(await lastGroupRead(), true, 'opening the panel requests a verified sample')
  await recovery.getByText('Bob', {exact:true}).first().waitFor()
  const recoverySearch = recovery.getByPlaceholder('Filter by Bot or ID')
  await recoverySearch.fill('exchange-2')
  assert.equal(await recovery.locator('.bt-recovery-record').filter({hasText:'session-other'}).count(), 1)
  assert.equal(await recovery.locator('.bt-recovery-record').filter({hasText:'session-original'}).count(), 0)
  await recoverySearch.fill('missing')
  await recovery.getByText('No matching records.').waitFor()
  await recoverySearch.fill('')
  const original = recovery.locator('.bt-recovery-record').filter({hasText:'session-original'})
  await original.locator('summary').click()
  assert.match(await original.innerText(), /Original turn[\s\S]*Unknown/)
  assert.match(await original.innerText(), /exchange-1/)
  await original.getByText('A separate redo record exists. Its execution and result are unknown; the original work remains unresolved.').waitFor()
  assert.doesNotMatch(await recovery.innerText(), /SECRET-HIDDEN/)
  await original.getByRole('button',{name:'Ignore',exact:true}).click()
  const ignored = recovery.locator('details').filter({hasText:'Ignored (1)'}).last()
  await ignored.locator('summary').first().click()
  await ignored.locator('.bt-recovery-record summary').click()
  assert.match(await ignored.innerText(), /does not complete the work/)
  await ignored.getByRole('button',{name:'Undo ignore'}).click()
  await original.locator('summary').click()
  const queuedDelivery = recovery.locator('.bt-recovery-delivery').filter({hasText:'Bob'})
  await queuedDelivery.getByText('Session history unavailable').waitFor()
  await queuedDelivery.getByText('The relevant Session history could not be read. The same exchange stays held until recovery can check it.').waitFor()
  assert.doesNotMatch(await recovery.innerText(), /SECRET-HIDDEN|SECRET-QUEUED/)
  await queuedDelivery.getByRole('button',{name:'Ignore',exact:true}).click()
  const ignoredQueue = recovery.locator('details').filter({hasText:'Ignored queued messages (1)'})
  await ignoredQueue.locator('summary').click()
  const ignoredDelivery = ignoredQueue.locator('.bt-recovery-delivery').filter({hasText:'Bob'})
  await ignoredDelivery.getByText('Ignoring prevents future automatic recovery and does not complete the work.').waitFor()
  await ignoredDelivery.getByRole('button',{name:'Undo ignore'}).click()
  const deliveryDecision = await page.evaluate(() => globalThis.fixture.calls.filter(call => call.endpoint === 'board-queued-delivery-decision').at(-1))
  assert.deepEqual(deliveryDecision.payload, {scope:{kind:'room',id:'g1'},recoveryId:'d'.repeat(64),expectedRevision:1,choice:'open'})
  await original.getByText('Redo is not available. You can inspect candidate text without sending it.').waitFor()
  assert.equal(await original.getByRole('button',{name:'Redo',exact:true}).count(),0)
  await original.getByRole('button',{name:'View candidate text'}).click()
  await original.getByText('This text is only a time-matched candidate. Its sender and original outcome are unverified; it is for inspection and cannot be executed directly.').waitFor()
  await original.getByText('This saved snapshot may omit other inputs and may be out of date.').waitFor()
  assert.equal(await original.locator('.bt-recovery-candidate-text').innerText(),'Candidate task\nSecond line')
  await original.locator('summary').click(); await original.locator('summary').click()
  assert.equal(await original.locator('.bt-recovery-candidate-text').count(),0,'closing clears candidate text')
  await page.evaluate(() => { globalThis.fixture.candidateFail = true })
  await original.getByRole('button',{name:'View candidate text'}).click()
  await original.getByRole('alert').getByText('Candidate text is unavailable. The record may be missing, incomplete or changing.').waitFor()
  await page.evaluate(() => { globalThis.fixture.candidateFail = false })
  if (process.env.RECOVERY_SCREENSHOT) await page.screenshot({ path:process.env.RECOVERY_SCREENSHOT })
  await page.getByText('Snapshot time (UTC): 2023-11-14T22:13:20.000Z').waitFor()
  const beforeRefresh = await page.evaluate(() => globalThis.fixture.calls.filter(call => call.endpoint === 'board-list').length)
  await page.evaluate(() => { globalThis.fixture.recoveryEmpty = true })
  await page.getByRole('button', { name:'Refresh', exact:true }).click()
  await recovery.getByText('No interrupted turns in this snapshot.').waitFor()
  assert.equal(await page.evaluate(() => globalThis.fixture.calls.filter(call => call.endpoint === 'board-list').length), beforeRefresh + 1)
  await recovery.locator('summary').first().click()
  await page.getByRole('button', { name:'Refresh', exact:true }).click()
  assert.equal(await lastGroupRead(), false, 'closing stops recovery reads on refresh')
  assert.equal(await recovery.locator('.bt-recovery-body').count(), 0)
  await page.evaluate(() => globalThis.renderFixture({ kind:'personal', id:'a' }, 'normal'))
  await page.getByText('Personal task', {exact:true}).waitFor()
  assert.equal(await page.locator('.bt-board-held-record').count(), 0, 'scope change must not retain old recovery rows')
  await page.evaluate(() => { globalThis.fixture.recoveryEmpty = false; globalThis.fixture.candidateHold = true; globalThis.renderFixture({ kind:'room', id:'g1' }, 'recovery') })
  await page.getByText('Group task', {exact:true}).waitFor()
  const delayedRecovery = page.locator('.bt-recovery-panel').filter({hasText:'Interrupted work'})
  await delayedRecovery.locator('summary').first().click()
  const delayedRecord = delayedRecovery.locator('.bt-recovery-record').filter({hasText:'session-original'})
  await delayedRecord.locator('summary').click(); await delayedRecord.getByRole('button',{name:'View candidate text'}).click()
  await page.waitForFunction(() => typeof globalThis.fixture.resolvers.candidate === 'function')
  await page.evaluate(() => { globalThis.renderFixture({ kind:'personal', id:'a' }, 'normal'); globalThis.fixture.resolvers.candidate(); globalThis.fixture.candidateHold = false })
  await page.getByText('Personal task', {exact:true}).waitFor()
  assert.equal(await page.locator('.bt-recovery-candidate-text').count(),0,'late response must not leak into a different scope')

  await page.evaluate(() => globalThis.renderFixture({ kind:'room', id:'g1' }, 'normal'))
  const decisions = page.locator('.bt-recovery-panel').filter({hasText:'Work decisions'})
  await decisions.locator('summary').first().click()
  await decisions.locator('button[title="work-a"]').click()
  await decisions.getByRole('button',{name:'Ignore',exact:true}).click()
  await decisions.getByText('Ignored',{exact:true}).waitFor()
  await decisions.getByRole('button',{name:'Move back to needs a decision'}).click()
  await decisions.getByRole('button',{name:'Record my acceptance'}).waitFor()
  page.once('dialog', dialog => dialog.accept())
  await decisions.getByRole('button',{name:'Record my acceptance'}).click()
  await decisions.getByText('Accepted by you').waitFor()
  assert.equal(await decisions.getByText('The result remains unknown; this is not independent acceptance.').count(),1)
  assert.deepEqual(await page.evaluate(() => globalThis.fixture.calls.filter(x=>x.endpoint==='legacy-review-decision').map(x=>x.payload.choice)),['ignored','open','user-accepted'])
  assert.equal(await decisions.locator('textarea').count(),0,'no reason or note is required')
  const manual = page.locator('.bt-recovery-panel').filter({hasText:'Manual notes (optional)'})
  await manual.locator('summary').first().click()
  await manual.getByText('Alice', {exact:true}).waitFor()
  await manual.getByText('Bob', {exact:true}).waitFor()
  await manual.getByPlaceholder('Filter by Bot or ID').fill('work-b')
  assert.equal(await manual.getByRole('button', {name:'work-b'}).count(), 1)
  assert.equal(await manual.getByRole('button', {name:'work-a'}).count(), 0)
  await manual.getByRole('button', {name:'work-b'}).click()
  await manual.getByRole('button', {name:'Create review'}).waitFor()
  assert.equal(await page.evaluate(() => globalThis.fixture.calls.some(x => x.endpoint === 'legacy-review-get' && x.payload.workId === 'work-b' && x.payload.scope.id === 'g1')), true)
  await manual.getByRole('button', {name:'Create review'}).click()
  await manual.getByLabel('Review note', {exact:true}).fill('Checked the original session')
  if (process.env.REVIEW_SCREENSHOT) { await manual.scrollIntoViewIfNeeded(); await page.screenshot({ path:process.env.REVIEW_SCREENSHOT }) }
  await manual.getByRole('button', {name:'Save review note'}).click()
  await manual.getByText('Checked the original session').waitFor()
  assert.equal(await page.evaluate(() => globalThis.fixture.calls.some(x => x.endpoint === 'legacy-review-finding' && x.payload.workId === 'work-b' && x.payload.expectedRevision === 1)), true)

  await page.evaluate(() => globalThis.renderFixture({ kind:'room', id:'g5' }, 'review-slow'))
  await page.waitForFunction(() => globalThis.fixture.calls.some(x => x.endpoint === 'board-list' && x.payload.scope.id === 'g5'))
  const slowReview = page.locator('.bt-recovery-panel').filter({hasText:'Manual notes (optional)'})
  await slowReview.locator('summary').first().click()
  await slowReview.getByRole('button', {name:'work-a'}).waitFor()
  await slowReview.getByRole('button', {name:'work-b'}).waitFor()
  await page.evaluate(() => {
    const panel = [...document.querySelectorAll('.bt-recovery-panel')].find(el => el.textContent.includes('Manual notes (optional)'))
    const buttons = [...panel.querySelectorAll('button')]
    buttons.find(button => button.textContent === 'work-a').click()
    buttons.find(button => button.textContent === 'work-b').click()
  })
  await page.waitForFunction(() => typeof globalThis.fixture.resolvers['review:g5:work-a'] === 'function')
  const simultaneous = await page.evaluate(() => globalThis.fixture.calls.filter(x => x.endpoint === 'legacy-review-get' && x.payload.scope.id === 'g5').map(x => x.payload.workId))
  assert.deepEqual(simultaneous, ['work-a'], 'a second candidate cannot start while the first request is pending')
  await page.evaluate(() => globalThis.renderFixture({ kind:'room', id:'g6' }, 'normal'))
  await page.waitForFunction(() => globalThis.fixture.calls.some(x => x.endpoint === 'board-list' && x.payload.scope.id === 'g6'))
  const nextReview = page.locator('.bt-recovery-panel').filter({hasText:'Manual notes (optional)'})
  await nextReview.locator('summary').first().click()
  await nextReview.getByRole('button', {name:'work-b'}).click()
  await nextReview.getByRole('button', {name:'Create review'}).waitFor()
  await page.evaluate(() => globalThis.fixture.resolvers['review:g5:work-a']())
  await page.waitForTimeout(50)
  assert.equal(await nextReview.getByLabel('Original work ID').inputValue(), 'work-b')
  assert.equal(await nextReview.getByRole('button', {name:'Create review'}).count(), 1, 'late response from another group must not replace this review')
  assert.equal(await nextReview.getByText('Work identity unverified').count(), 0)

  await page.evaluate(() => globalThis.renderFixture({ kind:'room', id:'g7' }, 'review-invalid-list'))
  await page.waitForFunction(() => globalThis.fixture.calls.some(x => x.endpoint === 'board-list' && x.payload.scope.id === 'g7'))
  const invalidReview = page.locator('.bt-recovery-panel').filter({hasText:'Manual notes (optional)'})
  await invalidReview.locator('summary').first().click()
  await invalidReview.getByRole('alert').getByText('Review sources are unavailable.').waitFor()
  assert.equal(await invalidReview.getByText('No work awaiting inspection.').count(), 0, 'unreadable sources are not an empty list')

  await page.evaluate(() => { globalThis.fixture.reviewSaved=false; globalThis.fixture.reviewReceipt=false; globalThis.renderFixture({ kind:'room', id:'g8' }, 'review-lost') })
  await page.waitForFunction(() => globalThis.fixture.calls.some(x => x.endpoint === 'board-list' && x.payload.scope.id === 'g8'))
  const lostReview = page.locator('.bt-recovery-panel').filter({hasText:'Manual notes (optional)'})
  await lostReview.locator('summary').first().click()
  await lostReview.getByRole('button', {name:'work-a'}).click()
  await lostReview.getByRole('button', {name:'Create review'}).click()
  await lostReview.getByLabel('Review note', {exact:true}).fill('A verified result')
  await lostReview.getByRole('button', {name:'Save review note'}).click()
  await lostReview.getByRole('alert').getByText('Action outcome is unknown; check it before making another change.').waitFor()
  assert.equal(await lostReview.getByRole('button', {name:'Save review note'}).isDisabled(), true)
  assert.equal(await lostReview.locator('.bt-recovery-form textarea').first().inputValue(), 'A verified result')
  await lostReview.getByRole('button', {name:'Check',exact:true}).click()
  await lostReview.getByText('Evidence still needed').waitFor()
  assert.equal(await lostReview.locator('.bt-recovery-form textarea').first().inputValue(), 'A verified result', 'rechecking must retain the local draft')
  assert.equal(await lostReview.getByRole('button', {name:'Save review note'}).isDisabled(), true, 'a newer revision without a receipt must not enable another save')
  assert.equal(await page.evaluate(() => JSON.stringify(localStorage).includes('A verified result')), false, 'pending markers must not contain note content')
  await page.evaluate(() => globalThis.renderFixture({ kind:'room', id:'g9' }, 'review-lost'))
  const switchedReview = page.locator('.bt-recovery-panel').filter({hasText:'Manual notes (optional)'})
  await switchedReview.locator('summary').first().click()
  await switchedReview.getByRole('button', {name:'work-a'}).click()
  await switchedReview.getByText('Evidence still needed').waitFor()
  assert.equal(await switchedReview.getByRole('button', {name:'Save review note'}).isDisabled(), true, 'switching scope must not bypass the original pending operation')
  await page.evaluate(() => { globalThis.fixture.reviewReceipt=true })
  await switchedReview.getByRole('button', {name:'Check',exact:true}).click()
  await switchedReview.getByText('Evidence still needed').waitFor()
  assert.equal(await switchedReview.getByRole('button', {name:'Save review note'}).isDisabled(), true, 'a confirmed old operation does not resubmit the note')
  assert.equal(await page.evaluate(() => globalThis.fixture.calls.filter(x => x.endpoint==='legacy-review-finding' && x.payload.workId==='work-a' && x.payload.scope.id==='g8').length), 1)

  await page.evaluate(() => globalThis.renderFixture({ kind:'room', id:'g1' }, 'periodic'))
  const periodic = page.locator('.bt-periodic-review')
  await periodic.getByText('This only resumes periodic inspections; it does not approve or complete tasks.').waitFor()
  await periodic.getByText('The server also checks the group and administrator sessions for pending work, approvals and subagents.').waitFor()
  const resume = periodic.getByRole('button', {name:'Allow future inspections'})
  await periodic.getByText('Current status checked').waitFor()
  assert.equal(await resume.isEnabled(), true, 'an exact refreshed attempt permits an explicit decision')
  if (process.env.PERIODIC_SCREENSHOT) { await periodic.scrollIntoViewIfNeeded(); await page.screenshot({ path:process.env.PERIODIC_SCREENSHOT }) }
  assert.equal(await periodic.getByLabel('What did you verify?').count(), 0, 'no explanation is required')
  await periodic.getByRole('button', {name:'Refresh status'}).click()
  await resume.click()
  await periodic.getByText(/Request accepted/).waitFor()
  assert.equal(await page.evaluate(() => globalThis.fixture.calls.filter(x => x.endpoint === 'review-resolve').length), 1)
  assert.deepEqual(await page.evaluate(() => globalThis.fixture.calls.find(x => x.endpoint === 'review-resolve').payload), {goalId:'goal-1',reviewId:'attempt-1'})
  assert.equal(await page.evaluate(() => globalThis.fixture.calls.find(x => x.endpoint === 'review-resolve').scope.id), 'g1')

  await page.evaluate(() => globalThis.renderFixture({ kind:'room', id:'g2' }, 'periodic-error'))
  const refused = page.locator('.bt-periodic-review')
  await refused.getByText('g2', {exact:true}).waitFor()
  await refused.getByRole('button', {name:'Refresh status'}).click()
  await refused.getByRole('button', {name:'Allow future inspections'}).click()
  await refused.getByRole('alert').getByText('The goal changed or related work is still pending. Check it before recovery.').waitFor()
  assert.equal(await refused.getByRole('button', {name:'Allow future inspections'}).isDisabled(), true)

  await page.evaluate(() => globalThis.renderFixture({ kind:'room', id:'g3' }, 'periodic-paused'))
  const paused = page.locator('.bt-periodic-review')
  await paused.getByText('g3', {exact:true}).waitFor()
  await paused.getByText('The group goal must be active before reviews can resume.').waitFor()
  assert.equal(await paused.getByRole('button', {name:'Allow future inspections'}).isDisabled(), true)

  await page.evaluate(() => globalThis.renderFixture({ kind:'room', id:'g5' }, 'periodic-confirmed'))
  const confirmed = page.locator('.bt-periodic-review')
  await confirmed.getByText('Inspection failed before any administrator tool ran').waitFor()
  assert.equal(await confirmed.getByRole('button', { name:'Allow future inspections' }).count(), 0)

  await page.evaluate(() => globalThis.renderFixture({ kind:'room', id:'g4' }, 'periodic-network'))
  const unknown = page.locator('.bt-periodic-review')
  await unknown.getByText('g4', {exact:true}).waitFor()
  await unknown.getByRole('button', {name:'Refresh status'}).click()
  const priorAttempts = await page.evaluate(() => globalThis.fixture.calls.filter(x => x.endpoint === 'review-resolve').length)
  await unknown.getByRole('button', {name:'Allow future inspections'}).click()
  await unknown.getByRole('alert').getByText('Action outcome is unknown; check it before making another change.').waitFor()
  assert.equal(await unknown.getByRole('button', {name:'Allow future inspections'}).isDisabled(), true)
  assert.equal(await page.evaluate(() => globalThis.fixture.calls.filter(x => x.endpoint === 'review-resolve').length), priorAttempts + 1, 'an uncertain request is not repeated automatically')

  await page.evaluate(() => globalThis.renderFixture({ kind: 'personal', id: 'user' }, 'capacity'))
  assert.equal((await page.locator('.bt-board-title-row .bt-board-capacity').innerText()).trim(), '1000 / 1000')
  await page.getByText('Task limit reached. New tasks cannot be created.').waitFor()
  const capacityLane = page.locator('.bt-board-columns-personal > [data-stage="todo"]')
  assert.equal(await capacityLane.getByRole('button', {name:'Add card'}).count(), 0, 'a full instance offers no add control')
  assert.equal(await capacityLane.getByRole('button', {name:'Add card to To do'}).count(), 0)
  assert.equal(await page.locator('.bt-board-quick-add').count(), 0, 'a full instance cannot open the quick add composer')
  await page.evaluate(() => globalThis.renderFixture({ kind: 'room', id: 'g1' }, 'readonly'))
  await page.getByRole('heading', { name: 'Awaiting review' }).waitFor()
  const readOnlyLane = page.locator('[aria-label="Awaiting review"]')
  assert.equal(await readOnlyLane.locator('.bt-board-count').innerText(), '1', 'the lane count is a separate span')
  await exerciseColumns(page,page.locator('.bt-board-rail').first())
  assert.equal(await page.locator('[aria-label="Done"] article').count(), 0, 'reported must not be displayed as done')
  assert.equal(await page.locator('.bt-board-lane-add, .bt-board-lane-add-icon, .bt-board-quick-add').count(), 0, 'missing capability is read only')
  assert.equal(await page.getByText('This board is read only.').count(), 1)
  assert.equal(await page.locator('.bt-board-capacity').count(), 0, 'capacity is not shown when the host omits it')
  await page.locator('article').filter({hasText:'Group task'}).locator('.bt-board-card-summary').click()
  const readOnlyModal = page.locator('.bt-card-modal')
  await readOnlyModal.waitFor()
  assert.equal(await readOnlyModal.locator('.bt-card-side > p.bt-card-note').filter({hasText:'Read only'}).count(), 1)
  assert.equal(await readOnlyModal.locator('textarea, input[type=file], select').count(), 0, 'a read only card exposes no editors')
  assert.match(await readOnlyModal.locator('.bt-card-people').innerText(), /\ba\b[\s\S]*Owner/, 'missing actor name falls back to ID')
  await page.waitForFunction(() => {const imgs=[...document.querySelectorAll('.bt-attachment-grid img')];return imgs.length===2&&imgs.every(img=>img.complete&&img.naturalWidth===2&&img.naturalHeight===2)})
  await readOnlyModal.getByText('Image unavailable').waitFor()
  assert.equal(await page.evaluate(() => globalThis.fixture.calls.some(x => x.endpoint === 'board-image' && x.payload.scope.id === 'g1' && x.payload.taskId === 'T1')), true)
  await page.keyboard.press('Escape')
  await readOnlyModal.waitFor({state:'detached'})

  await page.evaluate(() => {globalThis.fixture.calls=[];globalThis.fixture.boardStatus='proposed';globalThis.renderFixture({kind:'room',id:'g1'},'schedule',true)})
  await page.locator('[aria-label="Preparing"] [data-task-id="T1"]').waitFor()
  for(const lane of ['Preparing','Waiting','In progress','Awaiting review','Done']){
    assert.equal(await page.locator('[aria-label="'+lane+'"]').getByRole('button',{name:'Add card',exact:true}).count(),1,`${lane} has a quick-add entry`)
    assert.equal(await page.locator('[aria-label="'+lane+'"]').getByRole('button',{name:'Add card to '+lane}).count(),1,`${lane} has a card creation entry`)
  }
  const proposedLane=page.locator('[aria-label="Preparing"]'),workingLane=page.locator('[aria-label="In progress"]')
  assert.equal(await proposedLane.locator('article').getAttribute('draggable'),'true','the card is an explicit drag handle')
  const laneStyle=await proposedLane.evaluate(el=>({height:el.getBoundingClientRect().height,headingWeight:getComputedStyle(el.querySelector('h3')).fontWeight}))
  assert.ok(laneStyle.height>=300,`empty workflow lanes provide a usable drop area: ${laneStyle.height}px`)
  assert.equal(laneStyle.headingWeight,'600','lane headings use the standard UI weight')
  await proposedLane.locator('article').dragTo(workingLane)
  await page.waitForFunction(()=>globalThis.fixture.calls.some(x=>x.endpoint==='board-command'&&x.payload.type==='schedule'))
  const dragSchedule=await page.evaluate(()=>globalThis.fixture.calls.find(x=>x.endpoint==='board-command'&&x.payload.type==='schedule'))
  assert.equal(dragSchedule.payload.taskId,'T1','dragging a Bot task to In progress schedules the original card')
  assert.equal(dragSchedule.payload.scope.id,'g1')
  await page.waitForFunction(()=>globalThis.fixture.calls.some(x=>x.endpoint==='board-operation'))
  await page.getByText('Saving…').waitFor({state:'hidden'})
  const waitingLane=page.locator('[aria-label="Waiting"]')
  await page.locator('[aria-label="Waiting"] [data-task-id="T1"]').waitFor()
  assert.equal(await page.locator('[aria-label="Ready"]').count(),0,'ready shares the Waiting lane instead of a column of its own')
  assert.equal(await page.locator('[aria-label="In progress"] [data-task-id="T1"]').count(),0,'a queued Bot action stays ready until the owner starts it')
  await page.evaluate(()=>{globalThis.fixture.calls=[];globalThis.fixture.boardStatus='waiting';globalThis.renderFixture({kind:'room',id:'g1'},'schedule')})
  await page.getByRole('button',{name:'Refresh',exact:true}).click()
  await page.locator('[aria-label="Waiting"] [data-task-id="T1"]').waitFor()
  await page.locator('[aria-label="Waiting"] [data-task-id="T1"]').dragTo(workingLane)
  await page.waitForFunction(()=>globalThis.fixture.calls.some(x=>x.endpoint==='board-command'&&x.payload.type==='schedule'))
  const waitingDrag=await page.evaluate(()=>globalThis.fixture.calls.find(x=>x.endpoint==='board-command'&&x.payload.type==='schedule'))
  assert.equal(waitingDrag.payload.taskId,'T1','dragging Waiting to In progress schedules the task')
  assert.equal(waitingDrag.payload.scope.id,'g1')
  await page.waitForFunction(()=>globalThis.fixture.calls.some(x=>x.endpoint==='board-operation'))
  await page.getByText('Saving…').waitFor({state:'hidden'})
  await page.locator('[aria-label="Waiting"] [data-task-id="T1"]').waitFor()
  if(process.env.GROUP_BOARD_SCREENSHOT){await page.screenshot({path:process.env.GROUP_BOARD_SCREENSHOT})}
  await waitingLane.getByRole('button',{name:'Add card to Waiting'}).click()
  const createModal=page.locator('.bt-create-modal')
  await createModal.waitFor()
  await createModal.getByLabel('Title').fill('Created from waiting')
  await createModal.getByLabel('Owner').selectOption('a')
  await createModal.getByLabel('Independent reviewer').selectOption('b')
  await createModal.getByLabel('Description').fill('Planned work')
  await createModal.getByRole('checkbox',{name:'Shared dependency'}).check()
  await createModal.getByLabel('Acceptance criteria').fill('Evidence')
  await createModal.getByRole('button',{name:'Create and schedule'}).click()
  await page.waitForFunction(()=>globalThis.fixture.calls.some(x=>x.endpoint==='board-command'&&x.payload.type==='create'&&x.payload.value.title==='Created from waiting'))
  const scheduledCreate=await page.evaluate(()=>globalThis.fixture.calls.find(x=>x.endpoint==='board-command'&&x.payload.type==='create'&&x.payload.value.title==='Created from waiting'))
  assert.equal(scheduledCreate.payload.value.schedule,true)
  assert.deepEqual(scheduledCreate.payload.value.dependencies,['T2'],'a visible shared group dependency can be selected')
  assert.equal(scheduledCreate.payload.value.description,'Planned work')
  await page.waitForFunction(()=>globalThis.fixture.calls.some(x=>x.endpoint==='board-operation'&&x.payload.operationId===globalThis.fixture.calls.find(c=>c.endpoint==='board-command'&&c.payload.type==='create')?.payload.operationId))
  await createModal.waitFor({state:'detached'})
  assert.equal(await page.locator('[aria-label="Awaiting review"]').getByRole('button',{name:'Add card',exact:true}).count(),1)
  assert.equal(await page.locator('[aria-label="Done"]').getByRole('button',{name:'Add card',exact:true}).count(),1)
  const groupPreparing=page.locator('[aria-label="Preparing"]')
  await groupPreparing.getByRole('button',{name:'Add card',exact:true}).click()
  const groupQuick=groupPreparing.locator('.bt-board-quick-add')
  await groupQuick.getByLabel('Card title').fill('Quick group card')
  await groupQuick.getByRole('button',{name:'Add card'}).click()
  const groupCreate=page.locator('.bt-create-modal')
  await groupCreate.waitFor()
  assert.equal(await groupCreate.getByLabel('Title').inputValue(),'Quick group card','quick add prefills the create dialog title')
  await groupCreate.getByLabel('Owner').selectOption('a')
  await groupCreate.getByLabel('Independent reviewer').selectOption('b')
  await groupCreate.getByLabel('Acceptance criteria').fill('Quick evidence')
  await groupCreate.getByRole('button',{name:'Create card'}).click()
  await page.waitForFunction(()=>globalThis.fixture.calls.some(x=>x.endpoint==='board-command'&&x.payload.type==='create'&&x.payload.value.title==='Quick group card'))
  const groupQuickCommand=await page.evaluate(()=>globalThis.fixture.calls.find(x=>x.endpoint==='board-command'&&x.payload.type==='create'&&x.payload.value.title==='Quick group card'))
  assert.equal(groupQuickCommand.payload.value.owner,'a')
  assert.equal(groupQuickCommand.payload.value.reviewer,'b')
  assert.equal(groupQuickCommand.payload.value.schedule,undefined,'a plain quick add does not dispatch work')
  await page.waitForFunction(id=>globalThis.fixture.calls.some(x=>x.endpoint==='board-operation'&&x.payload.operationId===id),groupQuickCommand.payload.operationId)
  await groupCreate.waitFor({state:'detached'})
  await page.getByText('Quick group card',{exact:true}).waitFor()

  await page.evaluate(() => { globalThis.resetBoardState(); globalThis.renderFixture({ kind: 'personal', id: 'user' }, 'manual') })
  await page.locator('[data-stage="todo"] [data-task-id="T1"]').waitFor()
  assert.equal(await page.getByText('Personal task', { exact: true }).count(), 1)
  assert.equal(await page.getByText('Group task', { exact: true }).count(), 0, 'group data must not persist in another scope')
  assert.equal(await page.getByText('Your own progress markers do not complete shared work or unblock dependencies.').count(), 1)
  await page.setViewportSize({width:1600,height:900})
  const personalRail=page.locator('.bt-board-columns-personal')
  await personalRail.waitFor()
  await page.waitForFunction(()=>{const el=document.querySelector('.bt-board-columns-personal');return el&&el.scrollWidth<=el.clientWidth+1})
  assert.equal(await personalRail.locator('..').locator('.bt-board-rail-controls').isVisible(),false,'column controls are hidden when all personal columns fit')
  const personalFrom=await page.locator('[data-stage="todo"] [data-task-id="T1"] .bt-board-card-summary').boundingBox()
  const personalTo=await page.locator('[data-stage="doing"]').boundingBox()
  assert.ok(personalFrom&&personalTo,'the personal card and destination lane are visible')
  await page.locator('[data-stage="todo"] [data-task-id="T1"]').dragTo(page.locator('[data-stage="doing"]'))
  await page.locator('[data-stage="doing"] [data-task-id="T1"]').waitFor()
  const personalDrag=await page.evaluate(()=>globalThis.fixture.calls.filter(x=>x.endpoint==='board-command'&&x.payload.type==='personal-progress').at(-1))
  assert.equal(personalDrag.payload.value.progress,'doing')
  assert.ok(personalDrag.payload.operationId)
  assert.equal(await page.evaluate(id=>globalThis.fixture.calls.some(x=>x.endpoint==='board-operation'&&x.payload.operationId===id),personalDrag.payload.operationId),true)
  await page.locator('[data-stage="doing"] [data-task-id="T1"] .bt-board-card-summary').click()
  const personalModal=page.locator('.bt-card-modal')
  await personalModal.waitFor()
  await personalModal.getByLabel('Move personal task').selectOption('finished')
  await page.locator('[data-stage="finished"] [data-task-id="T1"]').waitFor()
  const personalSelect=await page.evaluate(()=>globalThis.fixture.calls.filter(x=>x.endpoint==='board-command'&&x.payload.type==='personal-progress').at(-1))
  assert.equal(personalSelect.payload.value.progress,'finished')
  await page.keyboard.press('Escape')
  await personalModal.waitFor({state:'detached'})
  await page.setViewportSize({width:1280,height:720})
  await page.getByRole('button',{name:'Select',exact:true}).click()
  await page.locator('[data-stage="finished"] [data-task-id="T1"]').getByLabel('Select card').check()
  await page.getByLabel('Move selected cards').selectOption('todo')
  await page.locator('.bt-board-confirm').getByRole('button',{name:'Confirm',exact:true}).click()
  await page.waitForFunction(()=>globalThis.fixture.calls.some(call=>call.endpoint==='board-command'&&call.payload.type==='personal-progress'&&call.payload.value.progress==='todo'))
  const bulkPersonalMove=await page.evaluate(()=>globalThis.fixture.calls.find(call=>call.endpoint==='board-command'&&call.payload.type==='personal-progress'&&call.payload.value.progress==='todo'))
  assert.equal(bulkPersonalMove.payload.taskId,'T1','selected personal cards move through the existing progress command')
  await page.locator('[data-stage="todo"] [data-task-id="T1"]').waitFor()
  await page.getByRole('button',{name:'Select',exact:true}).click()
  await page.locator('[data-stage="todo"] [data-task-id="T1"]').getByLabel('Select card').check()
  await page.getByRole('button',{name:'Duplicate selected',exact:true}).click()
  await page.locator('.bt-board-confirm').getByRole('button',{name:'Confirm',exact:true}).click()
  await page.waitForFunction(()=>globalThis.fixture.calls.some(call=>call.endpoint==='board-command'&&call.payload.type==='create'))
  const bulkCopy=await page.evaluate(()=>globalThis.fixture.calls.find(call=>call.endpoint==='board-command'&&call.payload.type==='create'))
  assert.equal(bulkCopy.payload.value.title,'Copy of Personal task','bulk duplicate copies the selected card title')
  await page.locator('.bt-board-toast-action').click()
  await page.waitForFunction(id=>globalThis.fixture.calls.some(call=>call.endpoint==='board-command'&&call.payload.type==='archive'&&call.payload.taskId===id),bulkCopy.payload.taskId)
  await page.getByRole('button',{name:'Select',exact:true}).click()
  await page.locator('[data-stage="todo"] [data-task-id="T1"]').getByLabel('Select card').check()
  await page.getByLabel('Set owner for selected cards').selectOption('a')
  await page.locator('.bt-board-confirm').getByRole('button',{name:'Confirm',exact:true}).click()
  await page.waitForFunction(()=>globalThis.fixture.calls.some(call=>call.endpoint==='board-command'&&call.payload.type==='edit'&&call.payload.value.owner==='a'))
  const bulkOwner=await page.evaluate(()=>globalThis.fixture.calls.find(call=>call.endpoint==='board-command'&&call.payload.type==='edit'&&call.payload.value.owner==='a'))
  assert.equal(bulkOwner.payload.taskId,'T1','bulk owner applies to the selected card')
  await page.locator('.bt-board-toast-action').click()
  await page.waitForFunction(()=>globalThis.fixture.calls.some(call=>call.endpoint==='board-command'&&call.payload.type==='edit'&&call.payload.value.owner==='user'))
  const bulkOwnerUndo=await page.evaluate(()=>globalThis.fixture.calls.find(call=>call.endpoint==='board-command'&&call.payload.type==='edit'&&call.payload.value.owner==='user'))
  assert.equal(bulkOwnerUndo.payload.taskId,'T1','bulk owner undo restores the previous owner')

  await page.evaluate(() => {
    globalThis.resetBoardState()
    globalThis.ReactDOM.flushSync(() => globalThis.renderFixture({ kind:'personal', id:'a' }, 'normal', true))
  })
  await page.locator('article[data-task-id="T1"] .bt-board-card-summary').click()
  const namedCard = page.locator('.bt-card-modal')
  await namedCard.waitFor()
  const description=namedCard.locator('.bt-card-description')
  await description.getByRole('button',{name:/^(Add|Edit)$/}).click()
  const descriptionInput=description.getByLabel('Description',{exact:true})
  await descriptionInput.waitFor()
  assert.equal(await description.getByRole('button',{name:'Save'}).isDisabled(),true,'Save stays disabled while the draft matches')
  await descriptionInput.fill('Release details')
  assert.equal(await description.getByRole('button',{name:'Save'}).isEnabled(),true,'a changed description enables Save')
  await description.getByRole('button',{name:'Save'}).click()
  await approveChange(page, namedCard)
  await page.waitForFunction(()=>globalThis.fixture.calls.some(x=>x.endpoint==='board-command'&&x.payload.type==='card-details'&&x.payload.value.description==='Release details'))
  await description.getByText('Release details',{exact:true}).waitFor()
  const descriptionCommand=await page.evaluate(()=>globalThis.fixture.calls.find(x=>x.endpoint==='board-command'&&x.payload.type==='card-details'&&x.payload.value.description))
  assert.equal(descriptionCommand.payload.value.description,'Release details')

  const labels=namedCard.locator('.bt-card-labels')
  await labels.getByRole('button',{name:'Edit'}).click()
  await labels.getByLabel('Add a label').fill('Design')
  await labels.getByRole('button',{name:'Add',exact:true}).click()
  await labels.getByRole('button',{name:'Save'}).click()
  await approveChange(page, namedCard)
  await page.waitForFunction(()=>globalThis.fixture.calls.some(x=>x.endpoint==='board-command'&&x.payload.type==='card-details'&&Array.isArray(x.payload.value.labels)&&x.payload.value.labels.includes('Design')))
  const labelsCommand=await page.evaluate(()=>globalThis.fixture.calls.find(x=>x.endpoint==='board-command'&&x.payload.type==='card-details'&&Array.isArray(x.payload.value.labels)))
  assert.deepEqual(labelsCommand.payload.value.labels,['Design'])
  await labels.getByText('Design',{exact:true}).waitFor()

  const due=namedCard.locator('.bt-card-due-editor')
  await due.getByLabel('Due date',{exact:true}).fill('2026-12-01')
  await due.getByRole('button',{name:'Save'}).click()
  await approveChange(page, namedCard)
  await page.waitForFunction(()=>globalThis.fixture.calls.some(x=>x.endpoint==='board-command'&&x.payload.type==='card-details'&&x.payload.value.dueDate==='2026-12-01'))
  const dueCommand=await page.evaluate(()=>globalThis.fixture.calls.find(x=>x.endpoint==='board-command'&&x.payload.type==='card-details'&&x.payload.value.dueDate==='2026-12-01'))
  assert.equal(dueCommand.payload.value.dueComplete,false)
  await page.waitForFunction(()=>document.querySelector('.bt-card-due-editor input[type=date]')?.value==='2026-12-01')
  assert.equal(await due.getByLabel('Due date',{exact:true}).inputValue(),'2026-12-01')

  const checklist=namedCard.locator('.bt-card-checklist')
  await checklist.getByLabel('New checklist item').fill('Verify layout')
  await checklist.getByRole('button',{name:'Add item'}).click()
  await approveChange(page, namedCard)
  await page.waitForFunction(()=>globalThis.fixture.calls.some(x=>x.endpoint==='board-command'&&x.payload.type==='card-details'&&x.payload.value.checklist?.[0]?.text==='Verify layout'))
  const addedItem=await page.evaluate(()=>globalThis.fixture.calls.find(x=>x.endpoint==='board-command'&&x.payload.type==='card-details'&&x.payload.value.checklist?.[0]?.text==='Verify layout'))
  const itemId=addedItem.payload.value.checklist[0].id
  assert.ok(itemId)
  await checklist.getByText('Verify layout',{exact:true}).waitFor()
  await checklist.getByRole('button',{name:'Edit checklist item'}).click()
  await checklist.getByLabel('Edit checklist item').fill('Verify layout twice')
  await checklist.locator('.bt-card-checklist-edit').getByRole('button',{name:'Save'}).click()
  await approveChange(page, namedCard)
  await page.waitForFunction(()=>globalThis.fixture.calls.some(x=>x.endpoint==='board-command'&&x.payload.type==='card-details'&&x.payload.value.checklist?.[0]?.text==='Verify layout twice'))
  const editedItem=await page.evaluate(()=>globalThis.fixture.calls.filter(x=>x.endpoint==='board-command'&&x.payload.type==='card-details').at(-1))
  assert.equal(editedItem.payload.value.checklist[0].id,itemId,'editing keeps the checklist item ID')
  await checklist.getByText('Verify layout twice',{exact:true}).waitFor()

  await page.keyboard.press('Escape')
  await namedCard.waitFor({state:'detached'})

  const personalPreparing=page.locator('[aria-label="Preparing"]')
  await personalPreparing.getByRole('button',{name:'Add card',exact:true}).click()
  const personalQuick=personalPreparing.locator('.bt-board-quick-add')
  await personalQuick.getByLabel('Card title').fill('Personal quick card')
  await personalQuick.getByRole('button',{name:'Add card'}).click()
  const personalCreate=page.locator('.bt-create-modal')
  await personalCreate.waitFor()
  assert.equal(await personalCreate.getByLabel('Title').inputValue(),'Personal quick card')
  assert.equal(await personalCreate.getByLabel('Owner').inputValue(),'a')
  const reviewerOptions=await personalCreate.getByLabel('Independent reviewer').evaluate(select=>[...select.options].map(option=>option.value))
  assert.ok(reviewerOptions.includes('b'),'a personal-board owner can choose an independent reviewer')
  assert.equal(reviewerOptions.includes('a'),false,'the current owner is not offered as reviewer')
  await personalCreate.getByLabel('Independent reviewer').selectOption('b')
  const personalCreateButton=personalCreate.getByRole('button',{name:'Create card'})
  assert.equal(await personalCreateButton.isDisabled(),true,'Create card waits for the required acceptance criteria')
  await personalCreate.getByLabel('Acceptance criteria').fill('Independent review evidence')
  assert.equal(await personalCreateButton.isEnabled(),true,'Create card enables once the reviewer and acceptance are set')
  await personalCreate.getByRole('button',{name:'Cancel'}).click()
  await personalCreate.waitFor({state:'detached'})

  const shared = page.locator('article').filter({hasText:'Shared dependency'})
  assert.match(await shared.innerText(), /Shared task · read only/)
  await shared.locator('.bt-board-card-summary').click()
  const sharedModal=page.locator('.bt-card-modal')
  await sharedModal.waitFor()
  assert.equal(await sharedModal.getByRole('button', {name:'Edit task'}).count(), 0, 'a shared task cannot be edited even if a bad capability is sent')
  assert.equal(await sharedModal.getByRole('button', {name:'Share with group'}).count(), 0)
  await page.keyboard.press('Escape')
  await sharedModal.waitFor({state:'detached'})
  await page.locator('article').filter({hasText:'Personal task'}).locator('.bt-board-card-summary').click()
  await namedCard.waitFor()
  const shares=namedCard.locator('.bt-card-shares')
  const shareRevision=await page.evaluate(()=>globalThis.fixture.revision)
  await shares.getByRole('button', {name:'Share with group'}).click()
  await shares.getByLabel('Target group').selectOption('g2')
  await shares.getByRole('button', {name:'Share',exact:true}).click()
  await shares.getByRole('button', {name:'Share with group'}).waitFor()
  const share = await page.evaluate(() => globalThis.fixture.calls.find(x => x.endpoint==='board-command' && x.payload.type==='share'))
  assert.deepEqual(share.payload.value, {targetRoomId:'g2',fields:['status']})
  assert.equal(share.payload.expectedRevision, shareRevision)
  await page.waitForFunction(()=>document.querySelectorAll('.bt-card-shares .bt-card-share-row').length===2)
  assert.equal(await shares.getByText('Design group',{exact:true}).count(),2,'the committed share appears beside the existing grant')
  await shares.getByRole('button', {name:'Share with group'}).click()
  await shares.getByLabel('Target group').selectOption('g2')
  await shares.getByLabel('Share title too').check()
  await shares.getByRole('button', {name:'Share',exact:true}).click()
  await page.waitForFunction(()=>globalThis.fixture.calls.filter(x=>x.endpoint==='board-command'&&x.payload.type==='share').length===2)
  const titled = await page.evaluate(() => globalThis.fixture.calls.filter(x => x.endpoint==='board-command' && x.payload.type==='share')[1])
  assert.deepEqual(titled.payload.value.fields, ['status','title'])
  await shares.getByRole('button', {name:'Share with group'}).waitFor()
  await shares.getByRole('button', {name:'Revoke share'}).first().click()
  await page.waitForFunction(() => globalThis.fixture.calls.some(x => x.endpoint==='board-command' && x.payload.type==='unshare'))
  const unshare = await page.evaluate(() => globalThis.fixture.calls.find(x => x.endpoint==='board-command' && x.payload.type==='unshare'))
  assert.equal(unshare.payload.value.shareId, 'grant-old')
  await page.evaluate(() => { globalThis.fixture.mode='lost' })
  await shares.getByRole('button', {name:'Share with group'}).click()
  await shares.getByLabel('Target group').selectOption('g2')
  await shares.getByRole('button', {name:'Share',exact:true}).click()
  await namedCard.getByText('An action needs confirmation.').waitFor()
  const shareCount = await page.evaluate(() => globalThis.fixture.calls.filter(x => x.endpoint==='board-command' && x.payload.type==='share').length)
  await namedCard.getByRole('button', {name:'Check action'}).click()
  assert.equal(await page.evaluate(() => globalThis.fixture.calls.filter(x => x.endpoint==='board-command' && x.payload.type==='share').length), shareCount, 'checking an uncertain share must not resend it')
  await namedCard.getByRole('button', {name:'Safely cancel pending request'}).click()
  await namedCard.getByText('An action needs confirmation.').waitFor({state:'hidden'})
  await shares.getByRole('button', {name:'Cancel'}).click()
  await page.evaluate(() => { globalThis.fixture.mode='normal' })

  await namedCard.locator('.bt-card-more > summary').click()
  const beforeRevision=await page.evaluate(()=>globalThis.fixture.revision)
  await page.evaluate(() => { globalThis.fixture.mode='conflict' })
  await namedCard.getByRole('button', { name: 'Edit task' }).click()
  const editForm=namedCard.locator('.bt-card-more .bt-card-form')
  await editForm.getByLabel('Title', { exact: true }).fill('Unsaved draft')
  await editForm.getByRole('button', { name: 'Save changes' }).click()
  await approveChange(page, namedCard)
  await namedCard.getByText('Task changed. Reload its current values before saving.').waitFor()
  assert.equal(await editForm.getByLabel('Title', { exact: true }).inputValue(), 'Unsaved draft')
  assert.equal(await editForm.getByRole('button', { name: 'Save changes' }).isDisabled(), true, 'conflict must not silently overwrite revision 2')
  const edit = await page.evaluate(() => globalThis.fixture.calls.find(x => x.endpoint === 'board-command' && x.payload.type === 'edit'))
  assert.equal(edit.payload.expectedRevision, beforeRevision)

  await editForm.getByRole('button',{name:'Cancel'}).click()
  await page.evaluate(() => { globalThis.fixture.mode='normal' })
  const png = Buffer.from(await page.evaluate(() => globalThis.fixture.images.png.data), 'base64')
  const attachments=namedCard.locator('.bt-card-attachments')
  await attachments.getByText('PNG/JPEG, PDF, ZIP, text, Markdown and JSON are supported.').waitFor()
  const fileInput=attachments.locator('input[type=file]')
  await fileInput.setInputFiles([{ name:'bad.exe',mimeType:'application/x-msdownload',buffer:Buffer.from('not allowed') }])
  await attachments.getByText('Choose PNG/JPEG, PDF, ZIP, plain text, Markdown or JSON: up to 20 per task, 10 per batch, 5 MiB each and 20 MiB per batch.').waitFor()
  assert.equal(await attachments.locator('.bt-attachment-queue img').count(), 0, 'an unsupported type must not enter the upload queue')
  await fileInput.setInputFiles(Array.from({length:11}, (_, i) => ({ name:'image-'+i+'.png', mimeType:'image/png', buffer:png })))
  assert.equal(await attachments.locator('.bt-attachment-queue img').count(), 0, 'a batch of 11 must not enter the upload queue')
  await page.evaluate(() => { globalThis.fixture.mode='invalid-image' })
  await fileInput.setInputFiles([{ name:'rejected.png',mimeType:'image/png',buffer:png }])
  await namedCard.getByText('Interlaced PNG is not supported').waitFor()
  assert.equal(await page.evaluate(() => sessionStorage.getItem('ds-bot:board-pending:personal:a')), null, 'a persisted rejected receipt settles the operation')
  const retryUpload=attachments.getByRole('button', {name:'Retry upload'})
  await retryUpload.waitFor()
  await attachments.locator('.bt-attachment-queue').getByRole('button', {name:'Remove attachment'}).click()
  await fileInput.setInputFiles([{ name:'one.png',mimeType:'image/png',buffer:png },{ name:'two.png',mimeType:'image/png',buffer:png }])
  await page.waitForFunction(() => {
    const calls=globalThis.fixture.calls
    const attempt=calls.find(x=>x.endpoint==='board-upload' && x.payload.images?.[0]?.name==='one.png')
    return attempt && calls.some(x=>x.endpoint==='board-operation' && x.payload.operationId===attempt.payload.operationId)
  })
  await namedCard.getByText('Interlaced PNG is not supported').waitFor()
  assert.equal(await attachments.locator('.bt-attachment-queue img').count(), 2)
  await attachments.locator('.bt-attachment-queue').getByRole('button', {name:'Remove attachment'}).first().click()
  assert.equal(await attachments.locator('.bt-attachment-queue img').count(), 1)
  await page.evaluate(() => { globalThis.fixture.mode='normal' })
  await retryUpload.click()
  await page.waitForFunction(() => globalThis.fixture.calls.some(x => x.endpoint === 'board-upload' && x.payload.images?.[0]?.name === 'two.png'))
  const upload = await page.evaluate(() => globalThis.fixture.calls.find(x => x.endpoint === 'board-upload' && x.payload.images?.[0]?.name === 'two.png'))
  assert.equal(upload.payload.images.length, 1)
  assert.equal(upload.payload.images[0].name, 'two.png')
  assert.equal(upload.payload.images[0].mediaType, 'image/png')
  assert.ok(upload.payload.images[0].uploadId)
  assert.ok(upload.payload.images[0].data.length > 0)
  await page.waitForFunction(id => globalThis.fixture.calls.some(x => x.endpoint === 'board-operation' && x.payload.operationId === id), upload.payload.operationId)
  await attachments.getByText('two.png',{exact:true}).waitFor()
  const coverTile=attachments.locator('.bt-attachment').filter({hasText:'existing.png'})
  await coverTile.getByRole('button',{name:'Set as cover'}).click()
  await approveChange(page, namedCard)
  await page.waitForFunction(()=>globalThis.fixture.calls.some(x=>x.endpoint==='board-command'&&x.payload.type==='card-details'&&x.payload.value.coverImageId==='png'))
  await coverTile.getByRole('button',{name:'Remove cover'}).waitFor()
  await coverTile.getByRole('button',{name:'Remove cover'}).click()
  await approveChange(page, namedCard)
  await page.waitForFunction(()=>globalThis.fixture.calls.some(x=>x.endpoint==='board-command'&&x.payload.type==='card-details'&&x.payload.value.coverImageId===null))
  await coverTile.getByRole('button',{name:'Set as cover'}).waitFor()

  const comments=namedCard.locator('.bt-card-comments')
  await comments.getByLabel('Add a comment').fill('Personal board comment')
  await comments.getByRole('button',{name:'Post comment'}).click()
  await page.waitForFunction(()=>globalThis.fixture.calls.some(x=>x.endpoint==='board-command'&&x.payload.type==='card-comment'&&x.payload.value.text==='Personal board comment'))
  const personalComment=await page.evaluate(()=>globalThis.fixture.calls.find(x=>x.endpoint==='board-command'&&x.payload.type==='card-comment'))
  assert.equal(personalComment.payload.value.text,'Personal board comment')
  const commentItem=comments.locator('.bt-comment').first()
  await commentItem.waitFor()
  await commentItem.getByRole('button',{name:'Edit'}).click()
  await commentItem.getByLabel('Edit comment').fill('Edited board comment')
  await commentItem.getByRole('button',{name:'Save'}).click()
  await page.waitForFunction(()=>globalThis.fixture.calls.some(x=>x.endpoint==='board-command'&&x.payload.type==='card-comment-edit'))
  const commentEdit=await page.evaluate(()=>globalThis.fixture.calls.find(x=>x.endpoint==='board-command'&&x.payload.type==='card-comment-edit'))
  assert.equal(commentEdit.payload.value.text,'Edited board comment')
  assert.ok(commentEdit.payload.value.commentId)
  const editedComment=comments.locator('.bt-comment').filter({hasText:'Edited board comment'})
  await editedComment.getByRole('button',{name:'Delete'}).click()
  await editedComment.getByRole('button',{name:'Confirm delete'}).click()
  await page.waitForFunction(()=>globalThis.fixture.calls.some(x=>x.endpoint==='board-command'&&x.payload.type==='card-comment-delete'))
  const commentDelete=await page.evaluate(()=>globalThis.fixture.calls.find(x=>x.endpoint==='board-command'&&x.payload.type==='card-comment-delete'))
  assert.equal(commentDelete.payload.value.commentId,commentEdit.payload.value.commentId)
  await page.waitForFunction(()=>globalThis.fixture.card.comments.length===0)
  await comments.getByText('Edited board comment').waitFor({state:'detached'})

  await page.keyboard.press('Escape')
  await namedCard.waitFor({state:'detached'})
  await page.evaluate(() => { globalThis.fixture.mode='lost'; globalThis.fixture.calls=[]; globalThis.renderFixture({kind:'room',id:'g1'},'lost') })
  await page.locator('[aria-label="Preparing"]').getByRole('button', { name:'Add card to Preparing' }).click()
  const lostCreate=page.locator('.bt-create-modal')
  await lostCreate.waitFor()
  await lostCreate.getByLabel('Title').fill('Potentially sent')
  await lostCreate.getByLabel('Owner').selectOption('a')
  await lostCreate.getByLabel('Independent reviewer').selectOption('b')
  await lostCreate.getByLabel('Acceptance criteria').fill('evidence')
  await lostCreate.getByRole('button', { name:'Create card' }).click()
  await page.getByText('An action needs confirmation.').waitFor()
  const before = await page.evaluate(() => globalThis.fixture.calls.filter(x => x.endpoint === 'board-command').length)
  assert.equal(await lostCreate.getByRole('button', { name:'Create card' }).isDisabled(), true, 'a pending action blocks another create')
  await lostCreate.getByRole('button',{name:'Cancel'}).click()
  await lostCreate.waitFor({state:'detached'})
  await page.locator('.bt-board-pending').getByRole('button', { name:'Check action' }).click()
  assert.equal(await page.evaluate(() => globalThis.fixture.calls.filter(x => x.endpoint === 'board-command').length), before, 'unknown outcome must not resend')

  const originalId = await page.evaluate(() => sessionStorage.getItem('ds-bot:board-pending:room:g1'))
  assert.ok(originalId)
  await page.reload()
  await page.addScriptTag({ path:react })
  await page.addScriptTag({ path:reactDom })
  await page.addScriptTag({ content:bundle.outputFiles[0].text })
  await page.evaluate(() => globalThis.renderFixture({kind:'room',id:'g1'},'lost'))
  await page.getByText('An action needs confirmation.').waitFor()
  assert.equal(await page.evaluate(() => globalThis.fixture.calls.some(call => call.endpoint==='board-operation' && call.payload.operationId===sessionStorage.getItem('ds-bot:board-pending:room:g1'))), true, 'reopen checks the original operation ID')
  await page.evaluate(() => { globalThis.fixture.mode='cancel-fails' })
  await page.getByRole('button', { name:'Safely cancel pending request' }).click()
  await page.getByText('Cancellation outcome is unknown. Check the original action again.').waitFor()
  assert.equal(await page.evaluate(() => sessionStorage.getItem('ds-bot:board-pending:room:g1')), originalId, 'failed cancel retains the original operation')
  await page.evaluate(() => { globalThis.fixture.mode='lost' })
  await page.getByRole('button', { name:'Safely cancel pending request' }).click()
  await page.getByText('An action needs confirmation.').waitFor({state:'hidden'})
  assert.equal(await page.evaluate(id => globalThis.fixture.calls.some(call => call.endpoint==='board-operation-cancel' && call.payload.operationId===id), originalId), true)

  await page.evaluate(() => globalThis.renderFixture({kind:'room',id:'g1'},'legacy',true))
  await page.getByText('Legacy task', {exact:true}).waitFor()
  await page.getByText('Goal card details can be corrected without changing the original task or acceptance record.').waitFor()
  assert.equal(await page.locator('[aria-label="Not started"]').count(),0,'goal cards do not occupy a workflow status column')
  assert.equal(await page.locator('[aria-label="Goal marked done"]').count(),0,'completed goal cards do not occupy a workflow status column')
  const goalSection=page.locator('.bt-board-section[aria-label="Goal cards"]')
  assert.equal(await goalSection.count(),1,'goal cards have their own section')
  assert.equal(await goalSection.locator('article').count(),2,'both goal cards are listed outside the workflow lanes')
  assert.equal(await goalSection.getByRole('button',{name:'Add card',exact:true}).count(),0,'the goal section is not a workflow lane and offers no quick add')
  await page.locator('article').filter({hasText:'Legacy task'}).locator('.bt-board-card-summary').click()
  const legacy = page.locator('.bt-card-modal')
  await legacy.waitFor()
  assert.match(await legacy.innerText(), /Current goal task/)
  const legacyDescription=legacy.locator('.bt-card-description')
  await legacyDescription.getByRole('button',{name:/^(Add|Edit)$/}).click()
  await legacyDescription.getByLabel('Description',{exact:true}).fill('Original goal notes')
  await legacyDescription.getByRole('button',{name:'Save'}).click()
  await approveChange(page, legacy)
  await page.waitForFunction(()=>globalThis.fixture.calls.some(x=>x.endpoint==='board-command'&&x.payload.type==='goal-card-details'))
  const goalDetails=await page.evaluate(()=>globalThis.fixture.calls.find(x=>x.endpoint==='board-command'&&x.payload.type==='goal-card-details'))
  assert.match(goalDetails.payload.operationId,/^goal:/)
  assert.equal(goalDetails.payload.value.description,'Original goal notes')
  const legacyLabels=legacy.locator('.bt-card-labels')
  await legacyLabels.getByRole('button',{name:'Edit'}).click()
  await legacyLabels.getByLabel('Add a label').fill('UX')
  await legacyLabels.getByRole('button',{name:'Add',exact:true}).click()
  await legacyLabels.getByRole('button',{name:'Save'}).click()
  await approveChange(page, legacy)
  await page.waitForFunction(()=>globalThis.fixture.calls.some(x=>x.endpoint==='board-command'&&x.payload.type==='goal-card-details'&&Array.isArray(x.payload.value.labels)))
  const legacyLabelsCommand=await page.evaluate(()=>globalThis.fixture.calls.find(x=>x.endpoint==='board-command'&&x.payload.type==='goal-card-details'&&Array.isArray(x.payload.value.labels)))
  assert.deepEqual(legacyLabelsCommand.payload.value.labels,['UX'])
  await legacy.getByLabel('Add a comment').fill('Goal comment')
  await legacy.getByRole('button',{name:'Post comment'}).click()
  await page.waitForFunction(()=>globalThis.fixture.calls.some(x=>x.endpoint==='board-command'&&x.payload.type==='goal-card-comment'))
  const goalComment=await page.evaluate(()=>globalThis.fixture.calls.find(x=>x.endpoint==='board-command'&&x.payload.type==='goal-card-comment'))
  assert.match(goalComment.payload.operationId,/^goal:/)
  assert.equal(goalComment.payload.value.text,'Goal comment')
  await legacy.locator('.bt-card-more > summary').click()
  await legacy.getByRole('button', {name:'Edit goal task'}).click()
  await legacy.getByLabel('Task description').fill('Updated original work')
  await legacy.getByLabel('Goal task status').selectOption('working')
  await legacy.getByLabel('Goal task note').fill('Work started')
  assert.equal(await legacy.getByLabel('Goal task status').locator('option[value="done"]').count(),0, 'goal task cannot skip review')
  await legacy.getByRole('button',{name:'Save changes'}).click()
  await approveChange(page, legacy)
  await page.waitForFunction(()=>globalThis.fixture.calls.some(x=>x.endpoint==='board-command'&&x.payload.type==='goal-task-edit'))
  const goalEdit=await page.evaluate(()=>globalThis.fixture.calls.find(x=>x.endpoint==='board-command'&&x.payload.type==='goal-task-edit'))
  assert.match(goalEdit.payload.operationId,/^goal:/)
  assert.equal(goalEdit.payload.expectedRevision,1)
  assert.deepEqual(goalEdit.payload.value,{title:'Updated original work',status:'working',note:'Work started'})

  for (const [position, label] of [['previous','Earlier goal stage'],['future','Upcoming goal stage'],['archived','Archived goal task']]) {
    await page.evaluate(position => { globalThis.fixture.historyTitle=undefined;globalThis.fixture.historyRevision=0;globalThis.fixture.historyAudit=[];globalThis.renderFixture({kind:'room',id:'history-'+position},'history-'+position) }, position)
    await page.locator('article').filter({hasText:'Original historical task'}).locator('.bt-board-card-summary').click()
    const history=page.locator('.bt-card-modal')
    await history.getByText(label,{exact:true}).first().waitFor()
    await history.getByText('Original task description',{exact:true}).waitFor()
    await history.locator('.bt-card-more > summary').click()
    assert.equal(await history.getByRole('button',{name:'Edit goal task'}).count(),0,'historical card cannot alter original workflow')
    await history.getByRole('button',{name:'Correct card title'}).click()
    await history.getByLabel('Card display title').fill('Corrected '+position)
    await history.getByLabel('Reason for correction').fill('Clarify accepted work')
    await history.getByRole('button',{name:'Save changes'}).click()
    await approveChange(page, history)
    await page.waitForFunction(position=>globalThis.fixture.calls.some(x=>x.endpoint==='board-command'&&x.payload.type==='goal-history-title'&&x.payload.expectedPosition===position),position)
    const correction=await page.evaluate(position=>globalThis.fixture.calls.find(x=>x.endpoint==='board-command'&&x.payload.type==='goal-history-title'&&x.payload.expectedPosition===position),position)
    assert.equal(correction.payload.expectedRevision,5)
    assert.equal(correction.payload.expectedBoardRevision,0)
    assert.deepEqual(correction.payload.value,{title:'Corrected '+position,reason:'Clarify accepted work'})
    await history.getByText('Corrected '+position,{exact:true}).waitFor()
    await history.getByText('Original historical task',{exact:true}).waitFor()
    await history.getByText('Card revision history',{exact:true}).click()
    await history.getByText('Clarify accepted work',{exact:true}).waitFor()
    await page.keyboard.press('Escape')
    await history.waitFor({state:'detached'})
  }

  await page.evaluate(() => globalThis.renderFixture({kind:'personal',id:'a'},'normal'))
  await page.getByText('Personal task', { exact:true }).waitFor()
  const previousVisible = await page.evaluate(() => { globalThis.ReactDOM.flushSync(()=>globalThis.renderFixture({kind:'room',id:'g1'},'slow')); return document.querySelector('.bt-board-dialog')?.textContent.includes('Personal task') })
  assert.equal(previousVisible,false,'a scope change must immediately hide the previous scope')
  await page.evaluate(() => { sessionStorage.clear(); globalThis.renderFixture({kind:'room',id:'g1'},'slow'); setTimeout(()=>globalThis.renderFixture({kind:'personal',id:'a'},'normal'),20) })
  await page.getByText('Personal task', { exact:true }).waitFor()
  await page.waitForTimeout(600)
  assert.equal(await page.getByText('Group task', { exact:true }).count(), 0, 'late response must not overwrite the new board')

  // A committed receipt does not make the old board revision safe for another
  // command. A failed refresh must keep the original ID and file input fenced.
  await page.evaluate(()=>{globalThis.fixture.calls=[];globalThis.fixture.boardPlans['personal:a']=[{id:'after-commit-fails',mode:'fail'},{id:'after-commit-fails-retry',mode:'fail'}]})
  const openReceiptCard=async title=>{
    await page.locator('article').filter({hasText:title}).locator('.bt-board-card-summary').click()
    const modal=page.locator('.bt-card-modal');await modal.waitFor();return modal
  }
  let receiptModal=await openReceiptCard('Personal task')
  let receiptDescription=receiptModal.locator('.bt-card-description')
  await receiptDescription.getByRole('button',{name:/^(Add|Edit)$/}).click()
  await receiptDescription.getByLabel('Description',{exact:true}).fill('Committed but refresh failed')
  await receiptDescription.getByRole('button',{name:'Save'}).click()
  await approveChange(page, receiptModal)
  await page.waitForFunction(()=>globalThis.fixture.boardStarted.includes('after-commit-fails'))
  await receiptModal.getByText('An action needs confirmation.').waitFor()
  const committedId=await page.evaluate(()=>sessionStorage.getItem('ds-bot:board-pending:personal:a'))
  assert.ok(committedId,'the original operation ID remains durable after the failed board read')
  assert.equal(await page.evaluate(id=>globalThis.fixture.calls.some(x=>x.endpoint==='board-operation'&&x.payload.operationId===id),committedId),true,'the operation receipt was checked')
  assert.equal(await receiptModal.locator('input[type=file]').isDisabled(),true,'file upload remains fenced while the board is stale')
  await page.evaluate(()=>{globalThis.fixture.boardPlans['personal:a']=[{id:'retry-refresh',mode:'hold'}]})
  await receiptModal.getByRole('button',{name:'Check action'}).click()
  await page.waitForFunction(()=>globalThis.fixture.boardStarted.includes('retry-refresh'))
  assert.equal(await page.evaluate(()=>sessionStorage.getItem('ds-bot:board-pending:personal:a')),committedId)
  assert.equal(await receiptModal.locator('input[type=file]').isDisabled(),true,'a pending refreshed snapshot cannot release the fence')
  assert.equal(await page.evaluate(id=>globalThis.fixture.calls.filter(x=>x.endpoint==='board-operation'&&x.payload.operationId===id).length>=2,committedId),true,'Check queries the same operation ID')
  assert.equal(await page.evaluate(id=>globalThis.fixture.calls.filter(x=>x.endpoint==='board-command'&&x.payload.operationId===id).length,committedId),1,'Check does not replay the command')
  await page.evaluate(()=>globalThis.fixture.resolvers['board:retry-refresh'](true))
  await page.waitForFunction(()=>sessionStorage.getItem('ds-bot:board-pending:personal:a')===null)
  await page.waitForFunction(()=>document.querySelector('.bt-card-modal input[type=file]')?.disabled===false)
  assert.equal(await receiptModal.locator('input[type=file]').isDisabled(),false)
  await page.keyboard.press('Escape');await receiptModal.waitFor({state:'detached'})

  // A manual Refresh may supersede the committed receipt's older load. The
  // older response cannot release the operation while the latest load is held.
  await page.evaluate(()=>{globalThis.fixture.calls=[];globalThis.fixture.boardPlans['personal:a']=[{id:'older-load',mode:'hold'},{id:'newer-load',mode:'hold'}]})
  receiptModal=await openReceiptCard('Personal task')
  receiptDescription=receiptModal.locator('.bt-card-description')
  await receiptDescription.getByRole('button',{name:/^(Add|Edit)$/}).click()
  await receiptDescription.getByLabel('Description',{exact:true}).fill('Receipt with competing refresh')
  await receiptDescription.getByRole('button',{name:'Save'}).click()
  await approveChange(page, receiptModal)
  await page.waitForFunction(()=>globalThis.fixture.boardStarted.includes('older-load'))
  const racingId=await page.evaluate(()=>sessionStorage.getItem('ds-bot:board-pending:personal:a'))
  assert.ok(racingId)
  await page.keyboard.press('Escape');await receiptModal.waitFor({state:'detached'})
  await page.evaluate(()=>{globalThis.fixture.revision=2;globalThis.fixture.boardTitles['personal:a']='Fresh snapshot task'})
  await page.getByRole('button',{name:'Refresh',exact:true}).click()
  await page.waitForFunction(()=>globalThis.fixture.boardStarted.includes('newer-load'))
  await page.evaluate(async()=>{globalThis.fixture.resolvers['board:older-load'](true);await new Promise(resolve=>setTimeout(resolve,0))})
  assert.equal(await page.evaluate(()=>sessionStorage.getItem('ds-bot:board-pending:personal:a')),racingId,'superseded response cannot clear pending')
  await page.evaluate(()=>globalThis.fixture.resolvers['board:newer-load'](true))
  await page.getByText('Fresh snapshot task',{exact:true}).waitFor()
  if(await page.getByText('An action needs confirmation.').isVisible())await page.getByRole('button',{name:'Check action'}).click()
  await page.waitForFunction(()=>sessionStorage.getItem('ds-bot:board-pending:personal:a')===null)

  // A late response for the old scope cannot touch a different scope's marker
  // or enable its controls, even if both scopes have unsettled receipts.
  await page.evaluate(()=>{globalThis.fixture.calls=[];globalThis.fixture.boardPlans['personal:a']=[{id:'scope-a-late',mode:'hold'}]})
  receiptModal=await openReceiptCard('Fresh snapshot task')
  receiptDescription=receiptModal.locator('.bt-card-description')
  await receiptDescription.getByRole('button',{name:/^(Add|Edit)$/}).click()
  await receiptDescription.getByLabel('Description',{exact:true}).fill('Old scope late response')
  await receiptDescription.getByRole('button',{name:'Save'}).click()
  await approveChange(page, receiptModal)
  await page.waitForFunction(()=>globalThis.fixture.boardStarted.includes('scope-a-late'))
  const oldScopeId=await page.evaluate(()=>sessionStorage.getItem('ds-bot:board-pending:personal:a'))
  assert.ok(oldScopeId)
  const newScopeId='scope-b-pending-operation'
  await page.evaluate(id=>{sessionStorage.setItem('ds-bot:board-pending:room:g2',id);globalThis.fixture.receiptPlans[id]={id:'scope-b-receipt'};globalThis.renderFixture({kind:'room',id:'g2'},'normal')},newScopeId)
  await page.waitForFunction(()=>globalThis.fixture.receiptStarted.includes('scope-b-receipt'))
  await page.getByText('Personal task',{exact:true}).waitFor()
  const newModal=await openReceiptCard('Personal task')
  assert.equal(await newModal.locator('input[type=file]').isDisabled(),true)
  await page.evaluate(async()=>{globalThis.fixture.resolvers['board:scope-a-late'](true);await new Promise(resolve=>setTimeout(resolve,0))})
  assert.equal(await page.evaluate(()=>sessionStorage.getItem('ds-bot:board-pending:room:g2')),newScopeId,'old-scope result cannot clear the new scope ID')
  assert.equal(await page.evaluate(()=>sessionStorage.getItem('ds-bot:board-pending:personal:a')),oldScopeId,'old scope keeps its own unresolved UI marker')
  assert.equal(await newModal.locator('input[type=file]').isDisabled(),true,'old-scope response cannot enable new-scope uploads')
  await page.evaluate(()=>{globalThis.fixture.boardPlans['room:g2']=[{id:'scope-b-fresh',mode:'hold'}];globalThis.fixture.resolvers['receipt:scope-b-receipt']()})
  await page.waitForFunction(()=>globalThis.fixture.boardStarted.includes('scope-b-fresh'))
  assert.equal(await newModal.locator('input[type=file]').isDisabled(),true)
  await page.evaluate(()=>globalThis.fixture.resolvers['board:scope-b-fresh'](true))
  await page.waitForFunction(()=>sessionStorage.getItem('ds-bot:board-pending:room:g2')===null)
  assert.equal(await newModal.locator('input[type=file]').isDisabled(),false)
  await page.evaluate(()=>{globalThis.fixture.boardTitles={};globalThis.fixture.revision=1;globalThis.renderFixture({kind:'personal',id:'a'},'normal')})
  await page.getByText('Personal task',{exact:true}).waitFor()
  await page.waitForFunction(()=>sessionStorage.getItem('ds-bot:board-pending:personal:a')===null)

  await page.setViewportSize({ width: 375, height: 700 })
  const box = await page.locator('.bt-board-dialog').boundingBox()
  assert.ok(box && box.width <= 375, 'board must fit a narrow viewport')
  await exerciseColumns(page,page.locator('.bt-board-rail').first())
  await page.locator('.bt-board-filter-toggle').click()
  await page.locator('.bt-board-filters-open').waitFor()
  assert.equal(await page.locator('.bt-board-filter-scrim').isVisible(),true,'mobile filters open over a scrim')
  const scrimBox=await page.locator('.bt-board-filter-scrim').boundingBox()
  assert.ok(scrimBox && scrimBox.width>=375 && scrimBox.height>=700,'the scrim covers the mobile viewport')
  await page.locator('.bt-board-filter-scrim').click({position:{x:8,y:8}})
  await page.waitForFunction(()=>!document.querySelector('.bt-board-filters-open'))
  assert.equal(await page.locator('.bt-board-filter-scrim').count(),0,'closing the panel removes the scrim')
  await page.locator('.bt-board-filter-toggle').click()
  await page.locator('.bt-board-filters-open').waitFor()
  await page.keyboard.press('Escape')
  await page.waitForFunction(()=>!document.querySelector('.bt-board-filters-open'))
  assert.equal(await page.locator('.bt-board-dialog').count(),1,'Escape closes the filter sheet first and keeps the board')
  const mobileTrigger=page.locator('article').filter({hasText:'Personal task'}).locator('.bt-board-card-summary')
  await mobileTrigger.click()
  const mobileModal=page.locator('.bt-card-modal')
  await mobileModal.waitFor()
  assert.equal(await mobileModal.getAttribute('role'),'dialog')
  assert.equal(await mobileModal.getAttribute('aria-modal'),'true')
  const mobileBox=await mobileModal.boundingBox()
  assert.ok(mobileBox && mobileBox.width<=375 && mobileBox.height<=700, 'card detail must fit the mobile viewport')
  const scrollable=await mobileModal.evaluate(root=>[root,...root.querySelectorAll('*')].some(el=>el.scrollHeight>el.clientHeight+1&&['auto','scroll'].includes(getComputedStyle(el).overflowY)))
  assert.equal(scrollable,true,'long mobile card details must scroll within the modal')
  await page.evaluate(()=>{const button=document.createElement('button');button.id='shell-focus-probe';document.body.append(button);button.focus()})
  assert.equal(await mobileModal.evaluate(el=>el.contains(document.activeElement)),true,'host focus changes must not escape the active card dialog')
  await page.evaluate(()=>{document.activeElement?.blur();document.getElementById('shell-focus-probe')?.remove()})
  for(const key of ['Tab','Tab','Shift+Tab']) {
    await page.keyboard.press(key)
    assert.equal(await mobileModal.evaluate(el=>el.contains(document.activeElement)),true,`${key} stays in the card dialog`)
  }
  const closeCard=mobileModal.locator('[data-close-card]')
  assert.equal(await mobileModal.locator('.bt-card-more').evaluate(el=>el.open),false,'More actions stays closed for the focus-wrap check')
  await closeCard.focus()
  await page.keyboard.press('Shift+Tab')
  assert.equal(await mobileModal.evaluate(el=>el.contains(document.activeElement)),true,'Shift+Tab wraps inside the card dialog')
  assert.equal(await closeCard.evaluate(el=>el===document.activeElement),false,'Shift+Tab leaves the close button with More actions closed')
  assert.equal(await page.evaluate(()=>{const el=document.activeElement;return !!el&&el.tabIndex>=0&&el.getClientRects().length>0}),true,'Shift+Tab lands on a visible control')
  await page.keyboard.press('Tab')
  assert.equal(await closeCard.evaluate(el=>el===document.activeElement),true,'Tab wraps to the first control')
  await page.keyboard.press('Escape')
  await mobileModal.waitFor({state:'detached'})
  await page.waitForFunction(el=>document.activeElement===el,await mobileTrigger.elementHandle())
  assert.equal(await page.locator('.bt-board-dialog').count(),1,'first Escape leaves the board open')
  await page.keyboard.press('Escape')
  await page.locator('.bt-board-backdrop').waitFor({state:'detached'})
  assert.equal(await page.evaluate(()=>globalThis.fixture.closed),1,'second Escape closes the board')
  await page.evaluate(()=>globalThis.clearFixture())
  await page.evaluate(()=>globalThis.renderFixture({kind:'personal',id:'a'},'normal'))
  await page.getByText('Personal task',{exact:true}).waitFor()
  await page.keyboard.press('Tab')
  assert.equal(await page.evaluate(() => document.querySelector('.bt-board-dialog').contains(document.activeElement)), true, 'keyboard focus remains in the dialog')
  await page.getByRole('button', {name:'Close',exact:true}).click()
  await page.locator('.bt-board-backdrop').waitFor({state:'detached'})
  assert.equal(await page.evaluate(()=>globalThis.listenerCount()),0,'close must remove its keyboard listener')
  assert.equal(await page.evaluate(()=>globalThis.fixture.closed),2)
  await page.evaluate(()=>globalThis.clearFixture())
  await page.evaluate(()=>globalThis.renderFixture({kind:'room',id:'g1'},'normal'))
  await page.getByText('Group task',{exact:true}).waitFor()
  await page.keyboard.press('Escape')
  await page.locator('.bt-board-backdrop').waitFor({state:'detached'})
  assert.equal(await page.evaluate(()=>globalThis.listenerCount()),0,'Escape must remove its keyboard listener')
  assert.equal(await page.evaluate(()=>globalThis.fixture.closed),3)
  await page.evaluate(()=>globalThis.clearFixture())
  await page.evaluate(()=>globalThis.renderFixture({kind:'room',id:'g1'},'normal'))
  await page.getByText('Group task',{exact:true}).waitFor()
  await page.evaluate(()=>globalThis.clearFixture())
  await page.locator('.bt-board-backdrop').waitFor({state:'detached'})
  assert.equal(await page.evaluate(()=>globalThis.listenerCount()),0,'host unmount must remove keyboard listener')
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.evaluate(()=>{globalThis.clearFixture();globalThis.initPhase2();globalThis.renderFixture({kind:'room',id:'p2'},'phase2',true)})
  await page.getByText('Phase task',{exact:true}).waitFor()

  // Type: create with an explicit type, filter by it, then move it between type lanes.
  const workflowSection=page.locator('.bt-board-section[aria-label="Workflow"]')
  const preparingLane=workflowSection.locator('[aria-label="Preparing"]')
  await preparingLane.getByRole('button',{name:'Add card to Preparing'}).click()
  const typeCreateDialog=page.locator('.bt-create-modal')
  await typeCreateDialog.waitFor()
  await typeCreateDialog.getByLabel('Title').fill('Typed card')
  await typeCreateDialog.getByLabel('Task type').selectOption('bugfix')
  await typeCreateDialog.getByLabel('Owner').selectOption('a')
  await typeCreateDialog.getByLabel('Independent reviewer').selectOption('b')
  await typeCreateDialog.getByLabel('Acceptance criteria').fill('Type evidence')
  await typeCreateDialog.getByRole('button',{name:'Create card'}).click()
  await page.waitForFunction(()=>globalThis.fixture.calls.some(call=>call.endpoint==='board-command'&&call.payload.type==='create'&&call.payload.value.title==='Typed card'))
  const typedCreate=await page.evaluate(()=>globalThis.fixture.calls.find(call=>call.endpoint==='board-command'&&call.payload.type==='create'&&call.payload.value.title==='Typed card'))
  const typedId=typedCreate.payload.taskId
  assert.equal(typedCreate.payload.value.type,'bugfix','create sends the selected task type')
  await typeCreateDialog.waitFor({state:'detached'})
  const typedCard=page.locator('article.bt-board-card').filter({hasText:'Typed card'})
  await typedCard.waitFor()
  assert.equal(await typedCard.locator('.bt-board-type-bugfix').innerText(),'Bugfix','the card shows its type chip')

  await page.getByLabel('Filter by type').selectOption('bugfix')
  await page.waitForFunction(()=>document.querySelectorAll('article.bt-board-card').length===1)
  assert.equal(await page.getByText('Phase task',{exact:true}).count(),0,'the type filter hides other types')
  await typedCard.waitFor()
  await page.getByLabel('Filter by type').selectOption('')

  await page.locator('.bt-board-views').getByRole('button',{name:'Type',exact:true}).click()
  const typeSection=page.locator('.bt-board-section[aria-label="Task types"]')
  await typeSection.waitFor()
  const bugfixLane=typeSection.locator('.bt-board-lane[aria-label="Bugfix"]')
  const operationsLane=typeSection.locator('.bt-board-lane[aria-label="Operations"]')
  await bugfixLane.locator('[data-task-id="'+typedId+'"]').waitFor()
  const typeCommandCount=async()=>page.evaluate(id=>globalThis.fixture.calls.filter(call=>call.endpoint==='board-command'&&call.payload.type==='card-details'&&call.payload.taskId===id).length,typedId)
  assert.equal(await typeCommandCount(),0,'no type change is sent before the board confirmation')
  await bugfixLane.locator('[data-task-id="'+typedId+'"]').dragTo(operationsLane)
  const boardConfirm=page.locator('.bt-board-confirm')
  await boardConfirm.waitFor()
  assert.match(await boardConfirm.innerText(),/Type[\s\S]*Bugfix[\s\S]*Operations/,'the board confirmation shows the before and after type')
  await boardConfirm.getByRole('button',{name:'Cancel',exact:true}).click()
  await boardConfirm.waitFor({state:'detached'})
  assert.equal(await typeCommandCount(),0,'cancelling the board confirmation sends no command')
  await bugfixLane.locator('[data-task-id="'+typedId+'"]').waitFor()
  assert.equal(await operationsLane.locator('[data-task-id="'+typedId+'"]').count(),0,'cancelling leaves the card in its original type lane')

  await bugfixLane.locator('[data-task-id="'+typedId+'"]').dragTo(operationsLane)
  await boardConfirm.waitFor()
  await boardConfirm.getByRole('button',{name:'Confirm',exact:true}).click()
  await boardConfirm.waitFor({state:'detached'})
  await page.waitForFunction(id=>globalThis.fixture.calls.some(call=>call.endpoint==='board-command'&&call.payload.type==='card-details'&&call.payload.taskId===id&&call.payload.value.type==='operations'),typedId)
  const typeCommand=await page.evaluate(id=>globalThis.fixture.calls.find(call=>call.endpoint==='board-command'&&call.payload.type==='card-details'&&call.payload.taskId===id&&call.payload.value.type==='operations'),typedId)
  assert.equal(typeCommand.payload.value.type,'operations')
  await operationsLane.locator('[data-task-id="'+typedId+'"]').waitFor()

  // The card Type editor is the confirmation path for a type change.
  await operationsLane.locator('[data-task-id="'+typedId+'"] .bt-board-card-summary').click()
  const typedModal=page.locator('.bt-card-modal')
  await typedModal.waitFor()
  await typedModal.getByLabel('Task type').selectOption('bugfix')
  await approveChange(page,typedModal)
  await page.waitForFunction(id=>globalThis.fixture.calls.some(call=>call.endpoint==='board-command'&&call.payload.type==='card-details'&&call.payload.taskId===id&&call.payload.value.type==='bugfix'),typedId)
  assert.equal(await typedModal.getByLabel('Task type').inputValue(),'bugfix')
  await page.keyboard.press('Escape')
  await typedModal.waitFor({state:'detached'})
  await typeSection.locator('.bt-board-lane[aria-label="Bugfix"] [data-task-id="'+typedId+'"]').waitFor()

  await page.locator('.bt-board-views').getByRole('button',{name:'Status',exact:true}).click()
  await page.locator('.bt-board-release-bar').waitFor()

  // Draft: create into Draft, then submit, cancel and restore from the detail actions.
  const draftLane=workflowSection.locator('[aria-label="Draft"]')
  await draftLane.getByRole('button',{name:'Add card',exact:true}).click()
  const draftQuick=draftLane.locator('.bt-board-quick-add')
  await draftQuick.getByLabel('Card title').fill('Draft card')
  await draftQuick.getByRole('button',{name:'Add card'}).click()
  const draftDialog=page.locator('.bt-create-modal')
  await draftDialog.waitFor()
  assert.equal(await draftDialog.getByLabel('Save as draft').isChecked(),true,'the Draft lane defaults to Save as draft')
  await draftDialog.getByLabel('Owner').selectOption('a')
  await draftDialog.getByLabel('Independent reviewer').selectOption('b')
  await draftDialog.getByLabel('Acceptance criteria').fill('Draft evidence')
  await draftDialog.getByRole('button',{name:'Save as draft'}).click()
  await page.waitForFunction(()=>globalThis.fixture.calls.some(call=>call.endpoint==='board-command'&&call.payload.type==='create'&&call.payload.value.title==='Draft card'))
  const draftCreate=await page.evaluate(()=>globalThis.fixture.calls.find(call=>call.endpoint==='board-command'&&call.payload.type==='create'&&call.payload.value.title==='Draft card'))
  const draftId=draftCreate.payload.taskId
  assert.equal(draftCreate.payload.value.draft,true,'Draft lane creation sends draft:true')
  await draftDialog.waitFor({state:'detached'})
  await draftLane.locator('[data-task-id="'+draftId+'"]').waitFor()

  await draftLane.locator('[data-task-id="'+draftId+'"] .bt-board-card-summary').click()
  const draftModal=page.locator('.bt-card-modal')
  await draftModal.waitFor()
  await draftModal.getByText('Draft cards are not scheduled.').waitFor()
  await draftModal.getByRole('button',{name:'Submit card'}).click()
  await page.waitForFunction(id=>globalThis.fixture.calls.some(call=>call.endpoint==='board-command'&&call.payload.type==='submit'&&call.payload.taskId===id),draftId)
  await workflowSection.locator('[aria-label="Preparing"] [data-task-id="'+draftId+'"]').waitFor()
  await draftModal.getByRole('button',{name:'Cancel card'}).click()
  await page.waitForFunction(id=>globalThis.fixture.calls.some(call=>call.endpoint==='board-command'&&call.payload.type==='cancel'&&call.payload.taskId===id),draftId)
  await workflowSection.locator('[aria-label="Cancelled"] [data-task-id="'+draftId+'"]').waitFor()
  await draftModal.getByText('Cancelled cards are not scheduled and can be restored.').waitFor()
  await draftModal.getByRole('button',{name:'Restore card'}).click()
  await page.waitForFunction(id=>globalThis.fixture.calls.some(call=>call.endpoint==='board-command'&&call.payload.type==='restore'&&call.payload.taskId===id),draftId)
  await workflowSection.locator('[aria-label="Preparing"] [data-task-id="'+draftId+'"]').waitFor()
  await page.keyboard.press('Escape')
  await draftModal.waitFor({state:'detached'})
  await draftLane.getByRole('button',{name:'Add card',exact:true}).click()
  const quickDraft=draftLane.locator('.bt-board-quick-add')
  await quickDraft.getByLabel('Card title').fill('Quick draft')
  await quickDraft.getByRole('button',{name:'Add card'}).click()
  const quickDraftDialog=page.locator('.bt-create-modal')
  await quickDraftDialog.waitFor()
  await quickDraftDialog.getByRole('button',{name:'Save as draft'}).click()
  await page.waitForFunction(()=>globalThis.fixture.calls.some(call=>call.endpoint==='board-command'&&call.payload.type==='create'&&call.payload.value.title==='Quick draft'))
  const quickDraftCreate=await page.evaluate(()=>globalThis.fixture.calls.find(call=>call.endpoint==='board-command'&&call.payload.type==='create'&&call.payload.value.title==='Quick draft'))
  assert.equal(quickDraftCreate.payload.value.owner,'a','a title-only draft gets an owner')
  assert.equal(quickDraftCreate.payload.value.reviewer,'b','a title-only draft gets an independent reviewer')
  assert.equal(quickDraftCreate.payload.value.acceptance,'To be defined.','a title-only draft gets placeholder acceptance')
  await quickDraftDialog.waitFor({state:'detached'})

  // Releases: two releases, assignment both ways, then queue, start and cancel.
  const releaseBar=page.locator('.bt-board-release-bar')
  await releaseBar.waitFor()
  assert.equal(await releaseBar.locator('.bt-board-release-chip').count(),2,'the release bar shows both releases')
  assert.match(await releaseBar.locator('.bt-board-release-chip').first().innerText(),/1\.0[\s\S]*0\/0/)
  assert.match(await releaseBar.locator('.bt-board-release-chip').first().getAttribute('aria-label'),/Release one[\s\S]*Draft/)
  assert.match(await releaseBar.locator('.bt-board-release-chip').nth(1).innerText(),/2\.0[\s\S]*0\/0/)
  assert.match(await releaseBar.locator('.bt-board-release-chip').nth(1).getAttribute('aria-label'),/Release two[\s\S]*Queued/)
  await releaseBar.locator('.bt-board-release-chip').first().click()
  const releaseSection=page.locator('.bt-board-section[aria-label="Releases"]')
  await releaseSection.waitFor()
  assert.equal(await page.locator('.bt-board-views').getByRole('button',{name:'Release',exact:true}).getAttribute('aria-pressed'),'true','the release chip opens the Release view')
  await page.locator('.bt-board-views').getByRole('button',{name:'Status',exact:true}).click()
  await releaseBar.waitFor()
  await page.locator('.bt-board-views').getByRole('button',{name:'Release',exact:true}).click()
  await releaseSection.waitFor()
  const unassignedLane=releaseSection.locator('[data-kind="release"][data-stage="unassigned"]')
  const releaseOneLane=releaseSection.locator('[data-release-id="rel-1"]')
  const releaseTwoLane=releaseSection.locator('[data-release-id="rel-2"]')
  assert.equal(await unassignedLane.count(),1,'the release view includes the Unassigned lane')
  assert.equal(await releaseOneLane.count(),1,'the release view includes the first release lane')
  assert.equal(await releaseTwoLane.count(),1,'the release view includes the second release lane')
  await unassignedLane.locator('[data-task-id="T1"]').waitFor()
  await unassignedLane.locator('[data-task-id="T1"]').dragTo(releaseOneLane)
  await page.waitForFunction(()=>globalThis.fixture.calls.some(call=>call.endpoint==='board-release-assign'))
  const assign=await page.evaluate(()=>globalThis.fixture.calls.find(call=>call.endpoint==='board-release-assign'))
  assert.equal(assign.payload.releaseId,'rel-1')
  assert.equal(assign.payload.taskId,'T1')
  assert.equal(assign.payload.afterId,null)
  assert.equal(assign.payload.expectedReleaseRevision,1)
  assert.equal(assign.payload.expectedTaskRevision,1)
  await releaseOneLane.locator('[data-task-id="T1"]').waitFor()
  assert.equal(await releaseOneLane.locator('.bt-board-lane-title .bt-board-count').innerText(),'1','the release lane count follows the assignment')
  assert.match(await releaseOneLane.locator('.bt-board-release-progress').innerText(),/0\/1 done/)
  await releaseOneLane.locator('[data-task-id="T1"]').dragTo(unassignedLane)
  await page.waitForFunction(()=>globalThis.fixture.calls.some(call=>call.endpoint==='board-release-remove'))
  const remove=await page.evaluate(()=>globalThis.fixture.calls.find(call=>call.endpoint==='board-release-remove'))
  assert.equal(remove.payload.releaseId,'rel-1')
  assert.equal(remove.payload.taskId,'T1')
  assert.equal(remove.payload.expectedReleaseRevision,2)
  assert.equal(remove.payload.expectedTaskRevision,2)
  await unassignedLane.locator('[data-task-id="T1"]').waitFor()

  const queueRevision=await page.evaluate(()=>globalThis.fixture.releases.find(release=>release.id==='rel-1').revision)
  await releaseOneLane.getByRole('button',{name:'Queue',exact:true}).click()
  await page.waitForFunction(()=>globalThis.fixture.calls.some(call=>call.endpoint==='board-release-queue'))
  const queue=await page.evaluate(()=>globalThis.fixture.calls.find(call=>call.endpoint==='board-release-queue'))
  assert.equal(queue.payload.releaseId,'rel-1')
  assert.equal(queue.payload.expectedRevision,queueRevision)
  await releaseOneLane.getByRole('button',{name:'Start',exact:true}).waitFor()
  const startRevision=await page.evaluate(()=>globalThis.fixture.releases.find(release=>release.id==='rel-1').revision)
  await releaseOneLane.getByRole('button',{name:'Start',exact:true}).click()
  await page.waitForFunction(()=>globalThis.fixture.calls.some(call=>call.endpoint==='board-release-start'))
  const start=await page.evaluate(()=>globalThis.fixture.calls.find(call=>call.endpoint==='board-release-start'))
  assert.equal(start.payload.releaseId,'rel-1')
  assert.equal(start.payload.expectedRevision,startRevision)
  const cancelRevision=await page.evaluate(()=>globalThis.fixture.releases.find(release=>release.id==='rel-1').revision)
  await releaseOneLane.locator('.bt-board-release-menu > summary').click()
  await releaseOneLane.getByRole('button',{name:'Cancel release',exact:true}).click()
  await page.locator('.bt-board-confirm').waitFor()
  await page.locator('.bt-board-confirm').getByRole('button',{name:'Confirm',exact:true}).click()
  await page.waitForFunction(()=>globalThis.fixture.calls.some(call=>call.endpoint==='board-release-cancel'))
  const cancelRelease=await page.evaluate(()=>globalThis.fixture.calls.find(call=>call.endpoint==='board-release-cancel'))
  assert.equal(cancelRelease.payload.releaseId,'rel-1')
  assert.equal(cancelRelease.payload.expectedRevision,cancelRevision)
  assert.match(await releaseOneLane.innerText(),/Cancelled/)
  await page.locator('.bt-board-views').getByRole('button',{name:'Status',exact:true}).click()
  assert.match(await releaseBar.locator('.bt-board-release-chip').first().getAttribute('aria-label'),/Cancelled/)

  // Proposals: pending changes show before/after rows and both decisions hit the endpoint.
  const changesButton=page.locator('.bt-board-changes')
  assert.match(await changesButton.innerText(),/Changes[\s\S]*1/)
  await changesButton.click()
  const proposalPanel=page.locator('.bt-board-proposals')
  await proposalPanel.waitFor()
  assert.equal(await proposalPanel.locator('.bt-board-proposal').count(),1)
  const confirmProposal=proposalPanel.locator('.bt-board-proposal').filter({hasText:'Confirm change'})
  assert.match(await confirmProposal.locator('.bt-board-proposal-diff').innerText(),/Title[\s\S]*Phase task[\s\S]*Phase task renamed/)
  await confirmProposal.getByRole('button',{name:'Confirm',exact:true}).click()
  await page.waitForFunction(()=>globalThis.fixture.calls.some(call=>call.endpoint==='board-proposal-decide'&&call.payload.proposalId==='p1'))
  const confirmDecision=await page.evaluate(()=>globalThis.fixture.calls.find(call=>call.endpoint==='board-proposal-decide'&&call.payload.proposalId==='p1'))
  assert.equal(confirmDecision.payload.decision,'confirm')
  assert.equal(confirmDecision.payload.expectedRevision,1)
  await confirmProposal.waitFor({state:'detached'})
  const rejectProposal=proposalPanel.locator('.bt-board-proposal').filter({hasText:'Reject change'})
  await rejectProposal.waitFor()
  assert.match(await rejectProposal.locator('.bt-board-proposal-diff').innerText(),/Type[\s\S]*Bugfix[\s\S]*Test/)
  await rejectProposal.getByRole('button',{name:'Reject',exact:true}).click()
  await page.waitForFunction(()=>globalThis.fixture.calls.some(call=>call.endpoint==='board-proposal-decide'&&call.payload.proposalId==='p2'))
  const rejectDecision=await page.evaluate(()=>globalThis.fixture.calls.find(call=>call.endpoint==='board-proposal-decide'&&call.payload.proposalId==='p2'))
  assert.equal(rejectDecision.payload.decision,'reject')
  assert.equal(rejectDecision.payload.expectedRevision,1)
  await rejectProposal.waitFor({state:'detached'})
  assert.equal(await proposalPanel.locator('.bt-board-proposal').count(),0)

  // Bulk status + archive view: a draft can be submitted and undone, and an
  // archived card can be restored from the Archive view.
  await page.evaluate(()=>{const s=globalThis.fixture;s.phase2Tasks=[
    {id:'D1',title:'Bulk draft',type:'feature',owner:'a',reviewer:'b',acceptance:'Evidence',dependencies:[],revision:1,status:'draft',comments:[]},
    {id:'A1',title:'Archived card',type:'bugfix',owner:'a',reviewer:'b',acceptance:'Evidence',dependencies:[],revision:1,status:'proposed',archivedAt:1700000000000,comments:[]},
  ];s.phase2Reject=undefined;s.calls=[];globalThis.renderFixture({kind:'room',id:'g1'},'phase2',true)})
  await page.locator('[aria-label="Draft"] [data-task-id="D1"]').waitFor()
  await page.getByRole('button',{name:'Select',exact:true}).click()
  await page.getByLabel('Select card').check()
  await page.getByLabel('Apply status to selected cards').selectOption('submit')
  await page.locator('.bt-board-confirm').getByRole('button',{name:'Confirm',exact:true}).click()
  await page.waitForFunction(()=>globalThis.fixture.calls.some(call=>call.endpoint==='board-command'&&call.payload.type==='submit'&&call.payload.taskId==='D1'))
  const bulkSubmit=await page.evaluate(()=>globalThis.fixture.calls.find(call=>call.endpoint==='board-command'&&call.payload.type==='submit'))
  assert.equal(bulkSubmit.payload.taskId,'D1','bulk status applies to the selected draft')
  await page.locator('.bt-board-toast-action').click()
  await page.waitForFunction(()=>globalThis.fixture.calls.some(call=>call.endpoint==='board-command'&&call.payload.type==='cancel'&&call.payload.taskId==='D1'))
  const bulkUndo=await page.evaluate(()=>globalThis.fixture.calls.find(call=>call.endpoint==='board-command'&&call.payload.type==='cancel'))
  assert.equal(bulkUndo.payload.taskId,'D1','bulk status undo uses the inverse command')
  await page.locator('.bt-board-views').getByRole('button',{name:'Archive',exact:true}).click()
  await page.locator('.bt-board-section[aria-label="Archive"] [data-task-id="A1"]').waitFor()
  await page.getByRole('button',{name:'Select',exact:true}).click()
  await page.getByLabel('Select card').check()
  await page.getByLabel('Apply status to selected cards').selectOption('unarchive')
  await page.locator('.bt-board-confirm').getByRole('button',{name:'Confirm',exact:true}).click()
  await page.waitForFunction(()=>globalThis.fixture.calls.some(call=>call.endpoint==='board-command'&&call.payload.type==='unarchive'&&call.payload.taskId==='A1'))
  const bulkUnarchive=await page.evaluate(()=>globalThis.fixture.calls.find(call=>call.endpoint==='board-command'&&call.payload.type==='unarchive'))
  assert.equal(bulkUnarchive.payload.taskId,'A1','Archive view restores selected archived cards')

  // The group release timeline exposes unassigned cards and items and accepts
  // a drop on a version row; an item moves its parent card into that version.
  await page.evaluate(()=>{const s=globalThis.fixture;globalThis.initPhase2();const parent=s.phase2Tasks[0];
    s.phase2Tasks.push({...parent,id:'I2',title:'Timeline item',type:'development',parentTaskId:parent.id,status:'proposed',comments:[]});
    s.calls=[];globalThis.renderFixture({kind:'room',id:'g1'},'phase2',true)})
  await page.locator('.bt-board-views').getByRole('button',{name:'Release',exact:true}).click()
  const timeline=page.getByRole('region',{name:'Major version',exact:true})
  const timelineUnassigned=timeline.locator('.bt-release-unassigned')
  await timelineUnassigned.getByText('Timeline item',{exact:true}).waitFor()
  await timelineUnassigned.getByText('Timeline item',{exact:true}).dragTo(timeline.locator('[data-timeline-release-id="rel-1"]'))
  await page.waitForFunction(()=>globalThis.fixture.calls.some(call=>call.endpoint==='board-release-assign'&&call.payload.releaseId==='rel-1'))
  await timeline.locator('[data-timeline-release-id="rel-1"]').getByText('Phase task',{exact:true}).waitFor()
  assert.equal(await timeline.locator('.bt-release-unassigned').count(),0,'assigned cards leave the unassigned timeline section')

  // Typing "n" in a create form or quick-add must not fire the board's
  // new-card shortcut, including when an IME leaves the event target on body.
  await page.evaluate(()=>{globalThis.initPhase2();globalThis.fixture.calls=[];globalThis.renderFixture({kind:'room',id:'g1'},'phase2',true)})
  const shortcutLane=page.locator('[aria-label="Draft"]')
  await shortcutLane.getByRole('button',{name:'Add card',exact:true}).click()
  await shortcutLane.locator('.bt-board-quick-add').getByLabel('Card title').fill('Shortcut test')
  await shortcutLane.locator('.bt-board-quick-add').getByRole('button',{name:'Add card'}).click()
  const shortcutCreate=page.locator('.bt-create-modal')
  await shortcutCreate.waitFor()
  await shortcutCreate.getByLabel('Description').click()
  await page.keyboard.type('nnn')
  assert.equal(await shortcutCreate.getByLabel('Description').inputValue(),'nnn')
  assert.equal(await page.locator('.bt-create-modal').count(),1,'typing n in the description must not open another create form')
  await shortcutCreate.getByRole('button',{name:'Cancel'}).click()
  const quickLane=page.locator('[aria-label="Draft"]')
  await quickLane.getByRole('button',{name:'Add card',exact:true}).click()
  const quickInput=quickLane.locator('.bt-board-quick-add textarea')
  await quickInput.click()
  await page.keyboard.type('n')
  assert.equal(await quickInput.inputValue(),'n')
  assert.equal(await page.locator('.bt-create-modal').count(),0,'typing n in quick add must not open a create form')
  await quickLane.getByRole('button',{name:'Cancel'}).click()
  await page.evaluate(()=>document.querySelector('.bt-board-dialog')?.focus())
  await page.keyboard.press('n')
  await page.locator('.bt-create-modal').waitFor()
  await page.locator('.bt-create-modal').getByRole('button',{name:'Cancel'}).click()

  // Plane-style properties: priority, estimate and start date render on the
  // card, and the priority filter narrows the board.
  await page.evaluate(()=>{const s=globalThis.fixture;globalThis.initPhase2();const task=s.phase2Tasks[0];task.priority='high';task.startDate='2026-12-01';task.estimate=5;task.dueDate='2026-12-10';s.calls=[];globalThis.renderFixture({kind:'room',id:'g1'},'phase2',true)})
  const propertyCard=page.locator('article[data-task-id="T1"]')
  await propertyCard.waitFor()
  assert.equal(await propertyCard.locator('.bt-board-priority-high').innerText(),'High')
  assert.match(await propertyCard.innerText(),/Estimate 5/)
  assert.match(await propertyCard.innerText(),/Starts 2026-12-01/)
  await page.getByLabel('Filter by priority').selectOption('high')
  await page.waitForFunction(()=>document.querySelectorAll('article.bt-board-card').length===1)
  await page.getByLabel('Filter by priority').selectOption('low')
  await page.waitForFunction(()=>document.querySelectorAll('article.bt-board-card').length===0)
  await page.getByLabel('Filter by priority').selectOption('')
  await page.getByRole('button',{name:'Add condition',exact:true}).click()
  await page.getByLabel('Filter field').selectOption('priority')
  await page.getByLabel('Filter operator').selectOption('is')
  await page.getByLabel('Filter value').fill('high')
  await page.waitForFunction(()=>document.querySelectorAll('article.bt-board-card').length===1)
  await page.getByLabel('Filter value').fill('low')
  await page.waitForFunction(()=>document.querySelectorAll('article.bt-board-card').length===0)
  await page.getByRole('button',{name:'Remove condition',exact:true}).click()
  await page.waitForFunction(()=>document.querySelectorAll('article.bt-board-card').length===1)

  // Plane layouts: List, Table, Calendar and Timeline all render the same
  // work-item set; Board remains the existing Status view.
  const layoutSwitch=page.locator('.bt-work-layout-switch')
  await layoutSwitch.getByRole('button',{name:'List',exact:true}).click()
  await page.locator('.bt-work-row').getByText('Phase task',{exact:true}).waitFor()
  assert.match(await page.locator('.bt-work-row').first().innerText(),/High/)
  await layoutSwitch.getByRole('button',{name:'Table',exact:true}).click()
  await page.locator('.bt-work-table').waitFor()
  assert.equal(await page.locator('.bt-work-table th').count(),7)
  await page.locator('.bt-work-table').getByText('Phase task',{exact:true}).waitFor()
  await layoutSwitch.getByRole('button',{name:'Calendar',exact:true}).click()
  await page.locator('.bt-work-calendar-event[data-task-id="T1"]').first().waitFor()
  assert.equal(await page.locator('.bt-work-calendar').getAttribute('aria-label'),'Calendar')
  await layoutSwitch.getByRole('button',{name:'Timeline',exact:true}).click()
  await page.locator('.bt-work-timeline-bar').first().waitFor()
  assert.equal(await page.locator('.bt-work-timeline').getAttribute('data-zoom'),'week')
  await layoutSwitch.getByRole('button',{name:'Board',exact:true}).click()
  await page.locator('article[data-task-id="T1"]').waitFor()

  // Calendar: navigable month, multi-week range segments, start-only and
  // due-only tasks, and an explicit unscheduled bucket.
  await page.evaluate(()=>{const s=globalThis.fixture;globalThis.initPhase2();s.phase2Tasks=[
    {id:'C1',title:'Calendar range',type:'feature',owner:'a',reviewer:'b',acceptance:'Evidence',dependencies:[],revision:1,status:'proposed',startDate:'2026-12-01',dueDate:'2026-12-10',comments:[]},
    {id:'C2',title:'Calendar due only',type:'bugfix',owner:'a',reviewer:'b',acceptance:'Evidence',dependencies:[],revision:1,status:'proposed',dueDate:'2026-12-20',comments:[]},
    {id:'C3',title:'Calendar start only',type:'test',owner:'b',reviewer:'a',acceptance:'Evidence',dependencies:[],revision:1,status:'proposed',startDate:'2026-12-15',comments:[]},
    {id:'C4',title:'Calendar unscheduled',type:'other',owner:'a',reviewer:'b',acceptance:'Evidence',dependencies:[],revision:1,status:'proposed',comments:[]},
  ];s.calls=[];globalThis.renderFixture({kind:'room',id:'g1'},'phase2',true)})
  await page.locator('.bt-work-layout-switch').getByRole('button',{name:'Calendar',exact:true}).click()
  const calendar=page.getByRole('region',{name:'Calendar',exact:true})
  await calendar.getByText('December 2026',{exact:true}).waitFor()
  assert.equal(await calendar.getByText('3 scheduled',{exact:true}).count(),1)
  assert.equal(await calendar.locator('.bt-work-calendar-day').count(),42)
  assert.equal(await calendar.locator('.bt-work-calendar-event[data-task-id="C1"]').count(),2)
  assert.equal(await calendar.locator('.bt-work-calendar-event[data-task-id="C2"]').count(),1)
  assert.equal(await calendar.locator('.bt-work-calendar-event[data-task-id="C3"]').count(),1)
  const unscheduled=calendar.getByRole('region',{name:'Unscheduled',exact:true})
  assert.equal(await unscheduled.getByRole('button',{name:'Calendar unscheduled',exact:true}).count(),1)
  if(process.env.CALENDAR_SCREENSHOT)await calendar.screenshot({path:process.env.CALENDAR_SCREENSHOT})
  await calendar.locator('.bt-work-calendar-event[data-task-id="C2"]').click()
  await page.getByRole('dialog',{name:'Calendar due only',exact:true}).waitFor()
  await page.getByRole('dialog',{name:'Calendar due only',exact:true}).getByRole('button',{name:'Close card'}).click()
  await calendar.getByRole('button',{name:'Next month',exact:true}).click()
  await calendar.getByText('January 2027',{exact:true}).waitFor()
  await calendar.getByRole('button',{name:'Today',exact:true}).click()
  await calendar.getByText('No scheduled work items.',{exact:true}).waitFor()

  // Timeline: month axis, zoom levels, range bars and unscheduled work.
  await page.evaluate(()=>{const s=globalThis.fixture;globalThis.initPhase2();s.phase2Tasks=[
    {id:'L1',title:'Timeline range',type:'feature',owner:'a',reviewer:'b',acceptance:'Evidence',dependencies:[],revision:1,status:'proposed',startDate:'2026-12-01',dueDate:'2026-12-10',comments:[]},
    {id:'L2',title:'Timeline milestone',type:'bugfix',owner:'a',reviewer:'b',acceptance:'Evidence',dependencies:[],revision:1,status:'proposed',dueDate:'2026-12-20',comments:[]},
    {id:'L3',title:'Timeline unscheduled',type:'test',owner:'b',reviewer:'a',acceptance:'Evidence',dependencies:[],revision:1,status:'proposed',comments:[]},
  ];s.calls=[];globalThis.renderFixture({kind:'room',id:'g1'},'phase2',true)})
  await page.locator('.bt-work-layout-switch').getByRole('button',{name:'Timeline',exact:true}).click()
  const workTimeline=page.getByRole('region',{name:'Timeline',exact:true})
  await workTimeline.locator('.bt-work-timeline-axis').waitFor()
  assert.equal(await workTimeline.getAttribute('data-zoom'),'week')
  assert.equal(await workTimeline.locator('.bt-work-timeline-row').count(),2)
  assert.equal(await workTimeline.locator('.bt-work-timeline-bar').count(),2)
  assert.match(await workTimeline.locator('.bt-work-timeline-axis').innerText(),/Dec 2026/)
  assert.ok((await workTimeline.locator('.bt-work-timeline-bar[data-task-id="L1"]').boundingBox()).width>40)
  assert.equal(await workTimeline.locator('.bt-work-timeline-bar[data-task-id="L2"]').evaluate(el=>el.classList.contains('is-milestone')),true)
  assert.equal(await workTimeline.getByRole('region',{name:'Unscheduled',exact:true}).getByRole('button',{name:'Timeline unscheduled',exact:true}).count(),1)
  if(process.env.TIMELINE_SCREENSHOT)await workTimeline.screenshot({path:process.env.TIMELINE_SCREENSHOT})
  await workTimeline.getByRole('button',{name:'Day',exact:true}).click()
  assert.equal(await workTimeline.getAttribute('data-zoom'),'day')
  assert.ok(await workTimeline.locator('.bt-work-timeline-day').count()>0)
  await workTimeline.getByRole('button',{name:'Month',exact:true}).click()
  assert.equal(await workTimeline.getAttribute('data-zoom'),'month')
  assert.equal(await workTimeline.locator('.bt-work-timeline-day').count(),0)
  await workTimeline.locator('.bt-work-timeline-bar[data-task-id="L2"]').click()
  await page.getByRole('dialog',{name:'Timeline milestone',exact:true}).waitFor()
  await page.getByRole('dialog',{name:'Timeline milestone',exact:true}).getByRole('button',{name:'Close card'}).click()

  // Non-feature top-level cards assigned to a release still appear in the release row.
  await page.evaluate(()=>{const s=globalThis.fixture;globalThis.initPhase2();const task=s.phase2Tasks[0];task.type='development';task.title='Flat development card';task.releaseId='rel-1';s.calls=[];globalThis.renderFixture({kind:'room',id:'g1'},'phase2',true)})
  await page.locator('.bt-board-views').getByRole('button',{name:'Release',exact:true}).click()
  const flatRelease=page.getByRole('region',{name:'Major version',exact:true})
  await flatRelease.getByText('Flat development card',{exact:true}).waitFor()

  // Cycles and modules: list views, creation, and card assignment controls.
  await page.evaluate(()=>{const s=globalThis.fixture;globalThis.initPhase2();const task=s.phase2Tasks[0];
    s.cycles=[{id:'cycle-1',name:'Sprint 1',status:'active',startDate:'2026-12-01',endDate:'2026-12-14',revision:1,itemCount:1,doneCount:0}];
    s.modules=[{id:'module-1',name:'Billing',status:'planned',revision:1,itemCount:1,doneCount:0}];
    task.cycleId='cycle-1';task.moduleIds=['module-1'];s.calls=[];globalThis.renderFixture({kind:'room',id:'g1'},'phase2',true)})
  await page.locator('.bt-board-views').getByRole('button',{name:'Cycles',exact:true}).click()
  const cycleRegion=page.getByRole('region',{name:'Cycles',exact:true})
  await cycleRegion.getByText('Sprint 1',{exact:true}).waitFor()
  await page.locator('.bt-board-views').getByRole('button',{name:'Modules',exact:true}).click()
  await page.getByRole('region',{name:'Modules',exact:true}).getByText('Billing',{exact:true}).waitFor()
  await page.locator('.bt-board-views').getByRole('button',{name:'Cycles',exact:true}).click()
  await page.getByRole('region',{name:'Cycles',exact:true}).getByRole('button',{name:'New cycle',exact:true}).click()
  const cycleForm=page.getByRole('region',{name:'Cycles',exact:true}).locator('.bt-planning-form')
  await cycleForm.getByLabel('Title').fill('Sprint 2')
  await cycleForm.getByRole('button',{name:'Create',exact:true}).click()
  await page.waitForFunction(()=>globalThis.fixture.calls.some(call=>call.endpoint==='board-cycle-create'&&call.payload.cycle?.name==='Sprint 2'))
  await page.locator('.bt-board-views').getByRole('button',{name:'Status',exact:true}).click()
  await page.locator('article[data-task-id="T1"]').click()
  const planningCard=page.getByRole('dialog',{name:'Phase task',exact:true})
  await planningCard.getByLabel('Cycle',{exact:true}).waitFor()
  assert.equal(await planningCard.getByLabel('Cycle',{exact:true}).inputValue(),'cycle-1')
  assert.equal(await planningCard.getByText('Billing',{exact:true}).isVisible(),true)
  await planningCard.getByRole('button',{name:'Close card'}).click()

  // Display options and saved views persist the board configuration.
  await page.evaluate(()=>{const s=globalThis.fixture;globalThis.initPhase2();const task=s.phase2Tasks[0];task.priority='high';task.estimate=5;s.calls=[];globalThis.renderFixture({kind:'room',id:'g1'},'phase2',true)})
  await page.locator('article[data-task-id="T1"]').waitFor()
  await page.getByRole('button',{name:'Display',exact:true}).click()
  await page.getByRole('checkbox',{name:'Estimate',exact:true}).uncheck()
  await page.waitForFunction(()=>!document.querySelector('article[data-task-id="T1"]').innerText.includes('Estimate 5'))
  await page.getByRole('button',{name:'Views',exact:true}).click()
  await page.getByLabel('View name').fill('High priority')
  await page.getByRole('button',{name:'Save view',exact:true}).click()
  await page.waitForFunction(()=>globalThis.fixture.calls.some(call=>call.endpoint==='board-view-create'&&call.payload.view?.name==='High priority'))
  const savedView=await page.evaluate(()=>globalThis.fixture.calls.find(call=>call.endpoint==='board-view-create'))
  assert.equal(savedView.payload.view.filters.priority,'')
  assert.equal(savedView.payload.view.display.estimate,false)
  await page.getByRole('button',{name:/^Views/}).click()
  await page.getByRole('button',{name:'High priority',exact:true}).click()

  // Subscribers: add an actor from the card sidebar.
  await page.evaluate(()=>{globalThis.initPhase2();globalThis.fixture.calls=[];globalThis.renderFixture({kind:'room',id:'g1'},'phase2',true)})
  await page.locator('article[data-task-id="T1"]').click()
  const subscriberDialog=page.getByRole('dialog',{name:'Phase task',exact:true})
  await subscriberDialog.getByLabel('Add a subscriber',{exact:true}).selectOption('a')
  await subscriberDialog.getByRole('button',{name:'Subscribe',exact:true}).click()
  await approveChange(page,subscriberDialog)
  await page.waitForFunction(()=>globalThis.fixture.calls.some(call=>call.endpoint==='board-command'&&call.payload.type==='card-details'&&call.payload.value.subscribers?.includes('a')))
  await subscriberDialog.getByRole('button',{name:'Close card'}).click()

  // Bulk property update: set priority on the selected cards.
  await page.evaluate(()=>{const s=globalThis.fixture;globalThis.initPhase2();s.phase2Tasks.push({id:'T2',title:'Second task',type:'bugfix',owner:'b',reviewer:'a',acceptance:'Evidence',dependencies:[],revision:1,status:'proposed',comments:[]});s.calls=[];globalThis.renderFixture({kind:'room',id:'g1'},'phase2',true)})
  await page.getByRole('button',{name:'Select',exact:true}).click()
  const bulkChecks=page.getByLabel('Select card')
  await bulkChecks.nth(0).check(); await bulkChecks.nth(1).check()
  await page.getByLabel('Set priority for selected cards').selectOption('high')
  await page.locator('.bt-board-confirm').getByRole('button',{name:'Confirm',exact:true}).click()
  await page.waitForFunction(()=>globalThis.fixture.calls.filter(call=>call.endpoint==='board-command'&&call.payload.type==='card-details'&&call.payload.value.priority==='high').length===2)
  assert.equal(await page.evaluate(()=>globalThis.fixture.phase2Tasks.every(task=>task.priority==='high')),true)
  await page.getByRole('button',{name:'Select',exact:true}).click()
  await page.getByLabel('Select card').first().check()
  await page.getByLabel('Set due date for selected cards').fill('2026-12-20')
  await page.getByRole('button',{name:'Apply',exact:true}).click()
  await page.locator('.bt-board-confirm').getByRole('button',{name:'Confirm',exact:true}).click()
  await page.waitForFunction(()=>globalThis.fixture.calls.some(call=>call.endpoint==='board-command'&&call.payload.type==='card-details'&&call.payload.value.dueDate==='2026-12-20'))

  // Analytics summarizes the filtered board.
  await page.evaluate(()=>{globalThis.initPhase2();globalThis.fixture.calls=[];globalThis.renderFixture({kind:'room',id:'g1'},'phase2',true)})
  await page.locator('.bt-board-views').getByRole('button',{name:'Analytics',exact:true}).click()
  const analyticsRegion=page.getByRole('region',{name:'Analytics',exact:true})
  await analyticsRegion.getByText('Total',{exact:true}).waitFor()
  assert.match(await analyticsRegion.innerText(),/Total\s*1/)
  assert.match(await analyticsRegion.innerText(),/By status/)

  // State customization: rename a fixed workflow state and see it on the board.
  await page.evaluate(()=>{globalThis.initPhase2();globalThis.fixture.calls=[];globalThis.renderFixture({kind:'room',id:'g1'},'phase2',true)})
  await page.locator('.bt-board-views').getByRole('button',{name:'States',exact:true}).click()
  const statesRegion=page.getByRole('region',{name:'States',exact:true})
  const firstState=statesRegion.locator('.bt-planning-card').first()
  await firstState.getByLabel('Label',{exact:true}).fill('Ideas')
  await firstState.getByRole('button',{name:'Save',exact:true}).click()
  await page.waitForFunction(()=>globalThis.fixture.calls.some(call=>call.endpoint==='board-state-update'&&call.payload.value.label==='Ideas'))
  await page.locator('.bt-board-views').getByRole('button',{name:'Status',exact:true}).click()
  await page.getByRole('region',{name:'Workflow',exact:true}).getByText('Ideas',{exact:true}).waitFor()

  // Custom properties: create a board property and set it on a card.
  await page.evaluate(()=>{globalThis.initPhase2();globalThis.fixture.calls=[];globalThis.renderFixture({kind:'room',id:'g1'},'phase2',true)})
  await page.locator('.bt-board-views').getByRole('button',{name:'Properties',exact:true}).click()
  const propertiesRegion=page.getByRole('region',{name:'Custom properties',exact:true})
  await propertiesRegion.getByRole('button',{name:'New property',exact:true}).click()
  const propertyForm=propertiesRegion.locator('.bt-planning-form')
  await propertyForm.getByLabel('Name').fill('Severity')
  await propertyForm.getByRole('button',{name:'Create',exact:true}).click()
  await page.waitForFunction(()=>globalThis.fixture.calls.some(call=>call.endpoint==='board-property-create'))
  await page.locator('.bt-board-views').getByRole('button',{name:'Status',exact:true}).click()
  await page.locator('article[data-task-id="T1"]').click()
  const customDialog=page.getByRole('dialog',{name:'Phase task',exact:true})
  const severity=customDialog.getByLabel('Severity',{exact:true})
  await severity.fill('Major'); await severity.blur()
  await approveChange(page,customDialog)
  await page.waitForFunction(()=>globalThis.fixture.calls.some(call=>call.endpoint==='board-command'&&call.payload.type==='card-details'&&call.payload.value.custom&&Object.keys(call.payload.value.custom).length))
  const customCommand=await page.evaluate(()=>globalThis.fixture.calls.find(call=>call.endpoint==='board-command'&&call.payload.type==='card-details'&&call.payload.value.custom&&Object.keys(call.payload.value.custom).length))
  assert.equal(Object.values(customCommand.payload.value.custom)[0],'Major')
  await customDialog.getByRole('button',{name:'Close card'}).click()

  // Intake triage: create a request, then accept it into a draft card.
  await page.evaluate(()=>{globalThis.initPhase2();globalThis.fixture.calls=[];globalThis.renderFixture({kind:'room',id:'g1'},'phase2',true)})
  await page.locator('.bt-board-views').getByRole('button',{name:'Intake',exact:true}).click()
  const intakeRegion=page.getByRole('region',{name:'Intake',exact:true})
  await intakeRegion.getByRole('button',{name:'New intake item',exact:true}).click()
  const intakeForm=intakeRegion.locator('.bt-planning-form')
  await intakeForm.getByLabel('Title').fill('Customer request')
  await intakeForm.getByLabel('Source').fill('Email')
  await intakeForm.getByLabel('Description').fill('Please add SSO')
  await intakeForm.getByRole('button',{name:'Create',exact:true}).click()
  await page.waitForFunction(()=>globalThis.fixture.calls.some(call=>call.endpoint==='board-intake-create'))
  await intakeRegion.getByText('Customer request',{exact:true}).waitFor()
  await intakeRegion.getByRole('button',{name:'Accept',exact:true}).click()
  await page.waitForFunction(()=>globalThis.fixture.calls.some(call=>call.endpoint==='board-command'&&call.payload.type==='create'&&call.payload.value.title==='Customer request'))
  await page.waitForFunction(()=>globalThis.fixture.calls.some(call=>call.endpoint==='board-intake-update'&&call.payload.value.status==='accepted'))
  assert.equal(await page.evaluate(()=>globalThis.fixture.phase2Tasks.some(task=>task.title==='Customer request'&&task.status==='draft')),true)

  // Typed relations: add a Relates to link from the card sidebar.
  await page.evaluate(()=>{const s=globalThis.fixture;globalThis.initPhase2();s.phase2Tasks.push({id:'T2',title:'Related task',type:'feature',owner:'a',reviewer:'b',acceptance:'Evidence',dependencies:[],revision:1,status:'proposed',comments:[]});s.calls=[];globalThis.renderFixture({kind:'room',id:'g1'},'phase2',true)})
  await page.locator('article[data-task-id="T1"]').click()
  const relationDialog=page.getByRole('dialog',{name:'Phase task',exact:true})
  await relationDialog.getByLabel('Relation',{exact:true}).selectOption('relates_to')
  await relationDialog.getByLabel('Related work item',{exact:true}).selectOption('T2')
  await relationDialog.getByRole('button',{name:'Add relation',exact:true}).click()
  await approveChange(page,relationDialog)
  await page.waitForFunction(()=>globalThis.fixture.calls.some(call=>call.endpoint==='board-command'&&call.payload.type==='card-details'&&call.payload.value.relations?.[0]?.taskId==='T2'))
  const relationCommand=await page.evaluate(()=>globalThis.fixture.calls.find(call=>call.endpoint==='board-command'&&call.payload.type==='card-details'&&call.payload.value.relations?.[0]?.taskId==='T2'))
  assert.deepEqual(relationCommand.payload.value.relations,[{type:'relates_to',taskId:'T2'}])
  await relationDialog.getByRole('button',{name:'Close card'}).click()

  // An unassigned group task item can set its owner and reviewer inline, then
  // submit it without hunting through More actions.
  await page.evaluate(()=>{const s=globalThis.fixture;s.phase2Tasks=[
    {id:'T1',title:'Assign parent',type:'feature',owner:'a',reviewer:'b',acceptance:'Evidence',dependencies:[],revision:1,status:'proposed',comments:[]},
    {id:'U1',title:'Unassigned item',type:'development',owner:null,reviewer:null,acceptance:'Item evidence',dependencies:[],revision:1,status:'draft',parentTaskId:'T1',comments:[]},
  ];s.phase2Reject=undefined;s.calls=[];globalThis.renderFixture({kind:'room',id:'assign-item'},'phase2',true)})
  const assignParent=page.locator('article[data-task-id="T1"]')
  await assignParent.waitFor()
  await openCardItems(assignParent)
  await assignParent.locator('[data-item-id="U1"]').click()
  const assignItem=page.getByRole('dialog',{name:'Unassigned item',exact:true})
  await assignItem.getByText('This task item is unassigned. Choose an owner and an independent reviewer.').waitFor()
  assert.equal(await assignItem.getByRole('button',{name:'Set owner and reviewer'}).isVisible(),true)
  await assignItem.getByRole('button',{name:'Set owner and reviewer'}).click()
  await assignItem.getByLabel('Owner').selectOption('a')
  await assignItem.getByLabel('Independent reviewer').selectOption('b')
  await assignItem.locator('form.bt-card-form').getByRole('button',{name:'Save',exact:true}).click()
  await assignItem.locator('.bt-card-confirm').getByRole('button',{name:'Confirm',exact:true}).click()
  await page.waitForFunction(()=>globalThis.fixture.calls.some(call=>call.endpoint==='board-command'&&call.payload.type==='edit'&&call.payload.taskId==='U1'))
  await assignItem.getByRole('button',{name:'Submit card'}).waitFor()
  const assigned=await page.evaluate(()=>{const item=globalThis.fixture.phase2Tasks.find(task=>task.id==='U1');return {owner:item.owner,reviewer:item.reviewer}})
  assert.deepEqual(assigned,{owner:'a',reviewer:'b'})

  // Comment @mention popup, highlight preview and rendered pill in a card dialog.
  await assignItem.getByRole('button',{name:'Close card'}).click()
  await page.evaluate(()=>{globalThis.fixture.phase2Tasks=[{id:'M1',title:'Mention card',type:'feature',owner:'a',reviewer:'b',acceptance:'Proof',dependencies:[],revision:1,status:'proposed',comments:[]}];globalThis.fixture.calls=[];globalThis.renderFixture({kind:'room',id:'g1'},'phase2',true)})
  await page.locator('article[data-task-id="M1"]').click()
  const mentionCard=page.getByRole('dialog',{name:'Mention card',exact:true})
  const commentArea=mentionCard.getByLabel('Add a comment')
  await commentArea.click()
  await commentArea.type('@Al')
  const mentionMenu=mentionCard.locator('.bt-mention-menu')
  await mentionMenu.waitFor()
  assert.equal(await mentionMenu.getByRole('option').count(),1)
  await commentArea.press('Enter')
  assert.equal(await commentArea.inputValue(),'@Alice ')
  await commentArea.type('please check this card')
  await mentionCard.locator('.bt-mention-backdrop .bt-mention-mark').getByText('@Alice').waitFor()
  await mentionCard.locator('.bt-mention-preview').getByText('@Alice').waitFor()
  await mentionCard.getByRole('button',{name:'Post comment'}).click()
  await mentionCard.locator('.bt-comment-text .bt-board-mention[data-bot-id="a"]').getByText('@Alice').waitFor()

  // Only one task board may stay open, whether it comes from the header or the
// personal/room board overlay.
  await page.evaluate(()=>{globalThis.initPhase2();const stale=document.createElement('div');stale.className='bt-board-backdrop';document.body.append(stale);globalThis.renderBoards([{kind:'room',id:'g1'},{kind:'room',id:'g2'}])})
  await page.getByRole('dialog',{name:'Second board',exact:true}).waitFor()
  await page.waitForTimeout(100)
  assert.equal(await page.locator('[role="dialog"]').count(),1,'mounting a second board leaves exactly one board')
  assert.equal(await page.locator('.bt-board-backdrop').count(),1,'stale board portals are swept')
  assert.deepEqual(await page.evaluate(()=>globalThis.fixture.closedTitles),['First board'],'the earlier board is closed')

  assert.deepEqual(errors, [])
  console.log('PASS ' + assertions + ' assertions: board images, legacy cards, description/labels/due/checklist/comments, attachments and covers, quick add, personal progress, group scheduling, sharing, explicit cancellation, late response, reopen, scoped rendering and conflicts, task types, draft/cancelled, releases and proposals')
}
try { await runBrowserCases() } finally { console.log('ASSERTIONS executed=' + assertions + ' failed=' + assertionFailures); await browser.close() }
