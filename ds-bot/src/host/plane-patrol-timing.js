const kinds = new Set(['observation', 'reply_by', 'execution_not_before', 'execution_not_after'])
const fail = unsupported => ({ entries: [], unsupported })
const clauseKey = ({ kind, source_clause }) => JSON.stringify([kind, source_clause])
const clean = value => typeof value === 'string' ? value.trim().replace(/\s+/gu, ' ') : ''
const clauses = source => String(source ?? '').split(/[。！？\n;；]+|[.!?](?=\s|$)/u).map(clean).filter(Boolean)

export function exactPlaneClause(source, proposed) {
  const selected = clauses(proposed)
  if (selected.length === 1) return clauses(source).find(clause => clause === selected[0])
}

const calendar = /(?<![\d/-])(?:(?<year>\d{4})[-/](?<month>\d{1,2})[-/](?<day>\d{1,2})(?![\d/-])|(?:(?<zhYear>\d{4})年)?(?<zhMonth>\d{1,2})月(?<zhDay>\d{1,2})(?!\d)日?)/gu
const clock = /(?<![\d:：+-])([01]?\d|2[0-3])[:：]([0-5]\d)(?:[:：]([0-5]\d))?(?![\d:：])/gu
const clockFollowingDate = /^(?:T|[ \t]+(?:at\b[ \t]*)?)?(?:北京时间|UTC|凌晨|上午|下午|晚间|晚)?\s*((?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?)(?![\d:])/iu
const otherTiming = /\b(?:midnight|noon|today|tomorrow|yesterday|tonight|this (?:morning|afternoon|evening)|next (?:week|month|year|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday))\b|(?<![A-Za-z0-9_-])(?:\d{1,2}\s*[ap]\.m\.|\d+(?:\.\d+)?\s*(?:hours?|minutes?|days?|weeks?|hrs?|h|mins?|am|pm))(?![A-Za-z0-9_])|(?:今[日天晚]|明[日天晚早]|昨[日天晚]|后天|下[轮周月]|周[一二三四五六日天]|星期[一二三四五六日天]|凌晨|中午|午夜|\d{1,2}[点時时](?:半|\d{1,2}分?)?|\d+\s*(?:个?小时|分钟|天|周))/iu
const clocks = value => [...String(value ?? '').matchAll(clock)]
  .map(([, hours, minutes, seconds]) => hours.padStart(2, '0') + ':' + minutes + (seconds && seconds !== '00' ? ':' + seconds : ''))

function dates(value, aliases = false) {
  const source = String(value ?? '')
  return [...source.matchAll(calendar)].flatMap(match => {
    const { year, month, day, zhYear, zhMonth, zhDay } = match.groups
    const m = month ?? zhMonth
    const d = day ?? zhDay
    if (Number(m) < 1 || Number(m) > 12 || Number(d) < 1 || Number(d) > 31) return []
    const short = m.padStart(2, '0') + '-' + d.padStart(2, '0')
    const y = year ?? zhYear
    const date = y ? y + '-' + short : short
    const [time] = clocks(clockFollowingDate.exec(source.slice(match.index + match[0].length))?.[1])
    const stamped = time ? date + ' ' + time : date
    if (!aliases) return [stamped]
    return y ? [date, short, stamped, time ? short + ' ' + time : short] : [date, stamped]
  })
}

const namedDate = /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+[0-3]?\d(?:st|nd|rd|th)?\b/iu
export const hasPlaneTiming = value => clocks(value).length !== 0 || dates(value).length !== 0
  || otherTiming.test(String(value ?? '')) || namedDate.test(String(value ?? ''))

const replyBy = /\b(?:reply|respond|confirm|approve|answer|decide)\s+(?:by|before|no later than)\b|\b(?:reply|response|decision|approval)\s+(?:deadline|due)\b|(?:答复|回复|反馈|确认|拍板|决定)(?:的)?(?:期限|时限|截止)|(?:最迟|截至|截止|请于|须于)[^。！？\n]{0,30}前[^。！？\n]{0,12}(?:答复|回复|确认|反馈|拍板)/iu
const negatedReply = /\b(?:do not|don't|must not|never|no need to|not required to)\s+(?:reply|respond|confirm|approve|answer|decide)\b|\bno (?:reply|response|decision|approval) deadline\b|(?:无需|不必|不用|不需|禁止)(?:答复|回复|反馈|确认|拍板)/iu
const observation = /\b(?:observations?|monitoring|measurement|status check|recheck|check[- ]?in|progress (?:check|review)|follow[- ]?up check|soak (?:ends?|finishes?|completed?))\b|观察|监测|采样|复查|回查|巡检|例行检查|进度检查/iu
const execution = /\b(?:execut(?:e|es|ing|ion)|start|begin|proceed|run|deploy(?:ment)?|release|cut\s?over|retry|stage|publish|launch|resume|apply|activate|switch|prepare|preflight)\b|执行|部署|切换|上线|发布|放量|实施|重试|启动|变更|准备|预检/iu
const imperative = /^(?:(?:please|required to)\s+)?(?:execute|start|begin|proceed|run|deploy|release|cut\s?over|retry|stage|publish|launch|resume|apply|activate|switch)\b|^(?:请|须|必须)(?:执行|部署|切换|上线|发布|放量|实施|重试|启动|变更)/iu
const strongestLower = /\b(?:only (?:at or )?after|not before|no earlier than|at or after)\b|\b(?:must not|do not|don't|cannot|can't|may not)\b[^:;。！？\n]{0,140}\buntil\b|最早|不得早于|不能早于|不可早于|不早于|(?:之后|以后|结束后|完成后)[，,]?\s*(?:才|方|再)(?:可|能|允许|执行|部署|切换|上线|发布|重试|启动)|(?:只能|仅可|只可|仅允许)在.{1,60}(?:之后|以后)/iu
const strongestUpper = /\b(?:only before|no later than|at or before)\b|不得晚于|不晚于|最迟|(?:仅能|只能|仅可|只可|仅允许)在.{1,60}(?:之前|以前)/iu
const lowerWord = /\b(?:after|following)\b|之后|以后/iu
const upperWord = /\b(?:before|by)\b|之前|以前/iu
const mandatory = /\b(?:must|shall|required to)\b|必须|务必|须于/iu
const uncertain = /\b(?:tentative(?:ly)?|proposed|suggest(?:ed|ion)?|might|would|could|consider(?:ing)?|not (?:yet )?(?:set|confirmed|decided)|no (?:execution|deployment|cutover) window)\b|暂定|建议|拟于|可能|尚未(?:确认|决定|确定)|未设定|未确定/iu

// Selecting the whole original clause keeps its named operation and qualifications attached to the time.
function kindsOf(clause) {
  if (!hasPlaneTiming(clause) || uncertain.test(clause)) return []
  const found = []
  if (replyBy.test(clause) && !negatedReply.test(clause)) found.push('reply_by')
  const isObservation = observation.test(clause)
  if (isObservation) found.push('observation')
  if (execution.test(clause)) {
    const required = imperative.test(clause) || mandatory.test(clause)
    const lower = strongestLower.test(clause) || (required && lowerWord.test(clause))
    const upper = strongestUpper.test(clause) || (required && upperWord.test(clause) && !lower)
    if (lower) found.push('execution_not_before')
    if (upper && !replyBy.test(clause)) found.push('execution_not_after')
  }
  return found
}

function sourceEntry(kind, proposed, source) {
  if (!kinds.has(kind) || typeof proposed !== 'string' || proposed.length > 300) return undefined
  const sourceClause = exactPlaneClause(source, proposed)
  if (!sourceClause) return undefined
  const roles = kindsOf(sourceClause)
  if (roles.length !== 1 || roles[0] !== kind) return undefined
  return { kind, source_clause: sourceClause }
}

export function verifyPlaneTiming(timingList, source) {
  if (timingList === undefined) return { entries: [], unsupported: [] }
  if (!Array.isArray(timingList) || timingList.length > 3) return fail(['timing'])
  const entries = []
  const seen = new Set()
  for (const timing of timingList) {
    const entry = sourceEntry(timing?.kind, timing?.source_clause, source)
    if (!entry) return fail(['timing'])
    const key = clauseKey(entry)
    if (seen.has(key)) return fail(['timing'])
    seen.add(key)
    entries.push(entry)
  }
  return { entries, unsupported: [] }
}

function exactReason(value, source) {
  for (const kind of kinds) {
    const entry = sourceEntry(kind, value, source)
    if (entry) return entry
  }
}

function explicitDeadline(value, source) {
  if (!value || value.length > 80) return ''
  const normalized = clean(value)
  const documented = clauses(source).some(clause => {
    const marker = replyBy.exec(clause)
    if (!marker || uncertain.test(clause) || negatedReply.test(clause)) return false
    const suffix = clean(clause.slice(marker.index + marker[0].length).replace(/^\s*[:：]/u, ''))
    const enclosed = /^(?:最迟|截至|截止|请于|须于)\s*(.+?)\s*(?:之)?前\s*(?:答复|回复|确认|反馈|拍板)$/u.exec(marker[0])?.[1]
    return (normalized === suffix || normalized === clean(enclosed)) && hasPlaneTiming(normalized)
  })
  return documented ? value : ''
}

export function verifyPlaneDecisionTiming({ action, reason, condition, deadline, timing }, source) {
  const sourceTimes = new Set(clocks(source))
  const sourceDates = new Set(dates(source, true))
  const unsupported = [
    ...[action, reason, deadline, condition].flatMap(clocks).filter(value => !sourceTimes.has(value)),
    ...[...dates(action), ...dates(reason), ...dates(condition), ...dates(deadline).filter(value => value.includes(' '))]
      .filter(value => !sourceDates.has(value)),
  ]
  if (unsupported.length > 0) return fail([...new Set(unsupported)])
  const verified = verifyPlaneTiming(timing, source)
  if (verified.unsupported.length > 0) return verified
  const entries = new Map(verified.entries.map(entry => [clauseKey(entry), entry]))
  if (hasPlaneTiming(action)) return fail(['action'])
  if (hasPlaneTiming(reason)) {
    const entry = exactReason(reason, source)
    if (!entry) return fail(['reason'])
    entries.set(clauseKey(entry), entry)
    reason = ''
  }
  if (hasPlaneTiming(condition)) {
    const entry = sourceEntry('execution_not_before', condition, source) ?? sourceEntry('execution_not_after', condition, source)
    if (!entry) return fail(['condition'])
    entries.set(clauseKey(entry), entry)
    condition = ''
  }
  return { unsupported: [], reason, condition, deadline: explicitDeadline(deadline, source), entries: [...entries.values()] }
}

const timeZone = /^(?:\s*(?:UTC|GMT)?\s*([+-])(\d{1,2})(?::?([0-5]\d))?(?!\d)|\s*(Z|UTC|GMT)\b|\s*(北京时间|中国标准时间|Asia\/Shanghai))/iu
const absolute = /(?<!\d)(?<year>\d{4})(?<sep>[-/年])(?<month>\d{1,2})[-/月](?<day>\d{1,2})(?:日)?(?:T|[ \t]+(?:at\b[ \t]*)?)?\s*(?<prefix>北京时间|中国标准时间|UTC)?\s*(?<hour>[01]?\d|2[0-3])[:：](?<minute>[0-5]\d)(?:[:：](?<second>[0-5]\d))?(?![\d:：])/giu
const rfc3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u
const pad = value => String(value).padStart(2, '0')

function exactInstant(year, month, day, hour, minute, second, offset) {
  const local = year + '-' + pad(month) + '-' + pad(day) + 'T' + pad(hour) + ':' + minute + ':' + second
  const check = Date.parse(local + 'Z')
  if (!Number.isFinite(check) || new Date(check).toISOString().slice(0, 19) !== local) return undefined
  const instant = Date.parse(local + offset)
  return Number.isFinite(instant) ? instant : undefined
}

export function verifiedExecutionWake(source, clause, at) {
  const entry = sourceEntry('execution_not_before', clause, source)
  if (!entry || typeof at !== 'string' || !rfc3339.test(at) || at.endsWith('-00:00')) return undefined
  const original = entry.source_clause
  const stamps = [...original.matchAll(absolute)]
  if (stamps.length !== 1) return undefined
  const match = stamps[0]
  const { year, month, day, prefix, hour, minute, second = '00' } = match.groups
  const before = original.slice(0, match.index)
  const continuation = original.slice(match.index + match[0].length)
  const zone = timeZone.exec(continuation)
  const after = continuation.slice(zone?.[0].length ?? 0)
  if (/^\s*[ap]\.?m\b/iu.test(after)) return undefined
  const englishBound = /\b(?:after|following|not before|no earlier than|at or after|until)\s*(?:北京时间|中国标准时间|Asia\/Shanghai|UTC|GMT)?\s*$/iu
  const chineseBound = /^\s*(?:之后|以后|起|后再|后才|后方)/u
  const chineseBoundBefore = /(?:不得早于|不能早于|不可早于|不早于|最早)\s*(?:北京时间|中国标准时间)?\s*$/u
  if (!englishBound.test(before) && !chineseBound.test(after) && !chineseBoundBefore.test(before)) return undefined
  const leadingZone = /(?:北京时间|中国标准时间|Asia\/Shanghai|UTC|GMT)\s*$/iu.exec(before)?.[0].trim()
  const namedOffset = name => !name ? undefined : /^(?:UTC|GMT|Z)$/iu.test(name) ? 'Z' : '+08:00'
  const prefixOffset = namedOffset(prefix ?? leadingZone)
  let suffixOffset = namedOffset(zone?.[4] ?? zone?.[5])
  if (zone?.[1]) {
    if (Number(zone[2]) > 23 || (zone[1] === '-' && Number(zone[2]) === 0 && Number(zone[3] ?? '00') === 0)) return undefined
    suffixOffset = zone[1] + pad(zone[2]) + ':' + (zone[3] ?? '00')
  }
  if (prefixOffset && suffixOffset && prefixOffset !== (suffixOffset === '+00:00' ? 'Z' : suffixOffset)) return undefined
  const offset = suffixOffset ?? prefixOffset
  if (!offset) return undefined
  const instant = exactInstant(year, month, day, hour, minute, second, offset)
  const submitted = Date.parse(at)
  const supplied = at.slice(0, 19)
  const suppliedCalendar = Date.parse(supplied + 'Z')
  if (!Number.isFinite(suppliedCalendar) || new Date(suppliedCalendar).toISOString().slice(0, 19) !== supplied) return undefined
  return instant !== undefined && instant === submitted ? new Date(instant).toISOString() : undefined
}

export function withoutUnverifiedPlaneTiming(value) {
  return hasPlaneTiming(value) ? clauses(value).filter(clause => !hasPlaneTiming(clause)).join('. ') : value
}

