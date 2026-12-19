import { NativeToolRegistry } from '@deepseek-ai/dsh-tool-registry-native'
import { AsyncLocalStorage } from 'node:async_hooks'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import z from '@deepseek-ai/schemastery'
import { defineTool, projectToolSchema } from '@deepseek-ai/dsh-tools'
import { CodeModeRootView } from './code-mode/root-view.mjs'
import { mountPromptBindingSection } from './code-mode/prompt-binding-section.mjs'
import { createNestedBindingDispatch } from './code-mode/nested-binding-dispatch.mjs'

import { parseScriptCall, ScriptCallError } from './code-mode/parser.js'
import {
  TOP_LEVEL_ONLY_TOOLS,
  buildBindings,
  isDirectTool,
  isProgramTool,
  renderDeltaBindings,
  renderScriptSdk,
} from './code-mode/sdk-gen.js'
import { preflightScript } from './code-mode/preflight.js'
import { dryRunScript } from './code-mode/dry-run.js'
import { ScriptWorkerPool } from './code-mode/sandbox-host.js'
import { DEFAULT_CPU_MS, DEFAULT_HEAP_BYTES, DEFAULT_STACK_BYTES } from './code-mode/protocol.js'
import { NestedToolDispatcher, MAX_CONCURRENT_DISPATCH } from './code-mode/dispatcher.js'
import {
  DEFAULT_SHARED_TEXT_BUDGET,
  DEFAULT_TOOL_ECHO_BUDGET,
  ScriptOutputLedger,
} from './code-mode/output.js'
import { DEFAULT_FOREGROUND_WAIT_MS, ScriptRunManager } from './code-mode/manager.js'

export const name = 'ds-bot-code-mode'
export const inject = ['tools', 'systemPrompt']
export const VALID_CODE_MODES = new Set(['off', 'hybrid', 'script', 'code-only'])

export const Config = z.object({
  mode: z.union([z.const('hybrid'), z.const('script'), z.const('code-only')]).default('hybrid'),
  maxResultChars: z.natural().min(256),
  sharedTextBudget: z.natural().min(256).default(DEFAULT_SHARED_TEXT_BUDGET),
  toolEchoBudget: z.natural().min(256).default(DEFAULT_TOOL_ECHO_BUDGET),
  foregroundWaitMs: z.natural().min(1000).default(DEFAULT_FOREGROUND_WAIT_MS),
  foldMcpInHybrid: z.boolean().default(true),
  dryRunPreflight: z.boolean().default(true),
  dryRunTimeoutMs: z.natural().min(50).default(500),
  strictScriptDirectCalls: z.boolean().default(false),
  heapBytes: z.natural().min(8 * 1024 * 1024).default(DEFAULT_HEAP_BYTES),
  cpuMs: z.natural().min(50).default(DEFAULT_CPU_MS),
  maxConcurrentTools: z.natural().min(1).default(MAX_CONCURRENT_DISPATCH),
})

export {
  isProgramTool,
  isDirectTool,
  renderScriptSdk,
  renderDeltaBindings,
  parseScriptCall,
  ScriptCallError,
}

// Keep a compatibility export for tests/callers inspecting truncation directly.
export function capResultText(text, maxChars) {
  const chars = Array.from(String(text ?? ''))
  const budget = Math.max(0, Math.floor(maxChars))
  if (chars.length <= budget) return String(text ?? '')
  let omitted = chars.length
  let marker
  let kept
  let previous
  do {
    previous = omitted
    marker = `\n[code-mode: ${omitted} characters omitted. Filter in code and return only what is needed instead of raw dumps.]\n`
    kept = Math.max(0, budget - marker.length)
    omitted = chars.length - kept
  } while (omitted !== previous)
  if (kept === 0) return Array.from(marker).slice(0, budget).join('')
  const head = Math.ceil(kept * 0.7)
  const tail = kept - head
  return chars.slice(0, head).join('') + marker + (tail > 0 ? chars.slice(-tail).join('') : '')
}

export function renderCompactSdk(tools, mode = 'hybrid') {
  return renderScriptSdk(tools, { mode, includeGuidance: true })
}

const RUN_CODE_DESCRIPTION = [
  'Execute JavaScript with top-level `await` in an isolated sandbox to orchestrate multiple tool calls, loops, branches, and parallel reads in one turn.',
  'Only values passed to `text()`, `console.*`, `image()`, `notify()`, or returned from the script reach you; intermediate tool outputs stay inside the script.',
  'Pass multiline file bodies, patches, or scripts via the `inputs` object or leading/interleaved `// @input: name <<\'TAG\'` blocks and read them as `inputs.<name>`.',
  'Prefix `// @script: {"startInBackground": true}` to launch a long job immediately and inspect or stop it later with `wait_for_script`.',
].join(' ')

const WAIT_FOR_SCRIPT_DESCRIPTION = 'Observe, check status of, or stop a running `run_code` script by its `toolCallId` (supports unambiguous ID prefixes). Use `action: "wait"` (default) to wait for completion or progress, `"status"` for an immediate snapshot, or `"kill"` to cancel the script and its active calls.'

function formatFailureMessage(err, statementAt) {
  let message = err?.message || String(err ?? 'Script execution failed')
  if (err?.position?.line !== undefined && typeof statementAt === 'function') {
    const stmt = statementAt(err.position.line)
    if (stmt) {
      const [first, ...rest] = message.split('\n')
      message = [first, `  at: ${stmt}`, ...rest].join('\n')
    }
  }
  if (err?.settled && !err.toolUseId) {
    message += `\n  after ${err.settled.label} (call #${err.settled.ordinal}) settled`
  }
  return message
}

function shapeDispatchLog(ctx, payload) {
  if (typeof ctx.waterfall !== 'function') return Promise.resolve(payload.content)
  try {
    return Promise.resolve(ctx.waterfall('tools/ptc-dispatch-log', payload, () => payload.content))
      .catch(() => payload.content)
  } catch {
    return Promise.resolve(payload.content)
  }
}

function capResultContent(result, maxChars) {
  if (!result || !Array.isArray(result.content)) return result
  const textBlocks = result.content.filter(block => block?.type === 'text')
  if (textBlocks.length === 0) return result
  const joined = textBlocks.map(block => String(block.text ?? '')).join('\n')
  if (Array.from(joined).length <= maxChars) return result
  const nonText = result.content.filter(block => block?.type !== 'text')
  return {
    ...result,
    content: [{ type: 'text', text: capResultText(joined, maxChars) }, ...nonText],
  }
}

// A child tool can ask for approval with its own Session, call ID and signal.
// Carry the initiating runs through its async work, including subagent calls.
const approvalLineage = new AsyncLocalStorage()

export class ScopedCodeModeRuntime {
  constructor(ctx, config = {}, options = {}) {
    if (!options.owner) throw new TypeError('CodeMode requires an owning agent')
    this.ctx = ctx
    const parsed = Config(config)
    // Legacy `maxResultChars` overrides `sharedTextBudget` when explicitly supplied.
    this.config = {
      ...parsed,
      sharedTextBudget: parsed.maxResultChars ?? parsed.sharedTextBudget,
    }
    this.filterTools = typeof options.filterTools === 'function' ? options.filterTools : undefined
    this.filterConnectorTools = typeof options.filterConnectorTools === 'function' ? options.filterConnectorTools : undefined
    this.redactSecrets = typeof options.redactSecrets === 'function' ? options.redactSecrets : (s => s)
    this.getUnloadedPacks = typeof options.getUnloadedPacks === 'function' ? options.getUnloadedPacks : (() => [])
    this.logDir = options.logDir ?? join(tmpdir(), 'ds-bot-script-logs')
    this.workerPool = options.workerPool ?? new ScriptWorkerPool({ idleTtlMs: 30_000 })
    this.ownsWorkerPool = options.workerPool === undefined
    this.manager = options.manager ?? new ScriptRunManager({
      foregroundWaitMs: this.config.foregroundWaitMs,
      onBackgroundComplete: options.onBackgroundComplete,
      onNotify: options.onNotify,
    })
    this.ownsManager = options.manager === undefined
    this.liveApprovalHooks = new Set()
    this.activeCallApprovalHooks = new Map()
    this.activeSignalApprovalHooks = new Map()
    this.activeLocalApprovalWaits = new Map()

    this.runCodeTool = this.#createRunCodeTool()
    this.waitForScriptTool = this.#createWaitForScriptTool()

    this.owner = options.owner
    const filter = defs => {
      let visible = defs
      if (this.filterTools) visible = this.filterTools(visible)
      if (this.filterConnectorTools) visible = this.filterConnectorTools(visible)
      return visible
    }
    this.root = new CodeModeRootView({
      commands: [this.runCodeTool, this.waitForScriptTool],
      canDescribe: (definition, scope) => scope === this.owner
        && filter([definition]).includes(definition)
        && isDirectTool(definition, this.config.mode, { foldMcpInHybrid: this.config.foldMcpInHybrid }),
      canBind: (definition, scope) => scope === this.owner
        && filter([definition]).includes(definition)
        && isProgramTool(definition, this.config.mode),
    }, this.owner)
    this.invokeNested = createNestedBindingDispatch(ctx, this.root, this.runCodeTool)
    try {
      this._disposeRoot = ctx.tools.setRoot(this.root)
      this._disposePrompt = mountPromptBindingSection(ctx.systemPrompt, this.root, defs =>
        renderScriptSdk(defs.map(def => projectToolSchema(def, true)), {
          mode: this.config.mode, includeGuidance: true, foldMcpInHybrid: this.config.foldMcpInHybrid,
        }))
    } catch (error) {
      this.root.close()
      this._disposeRoot?.()
      if (this.ownsManager) this.manager.disposeAll()
      if (this.ownsWorkerPool) this.workerPool.dispose()
      throw error
    }

    // The local card path bypasses DSH's approval waterfall. Never pause an
    // unrelated script just because the two calls share a Session.
    if (typeof ctx.on === 'function') {
      this._disposeApproval = ctx.on('approval/request', async (request, next) => {
        const hooks = this.#approvalHooks(request)
        for (const hook of hooks) hook.pause()
        try {
          return await next()
        } finally {
          for (const hook of hooks) hook.resume()
        }
      }, { prepend: true })
      this._disposeLocalApproval = ctx.on('ds-bot/local-approval-wait', event => {
        const id = event?.id
        if (typeof id !== 'string' || !id) return
        if (event.action === 'pause' && !this.activeLocalApprovalWaits.has(id)) {
          const hooks = this.#approvalHooks(event)
          if (!hooks.size) return
          this.activeLocalApprovalWaits.set(id, hooks)
          for (const hook of hooks) hook.pause()
        } else if (event.action === 'resume') {
          const hooks = this.activeLocalApprovalWaits.get(id)
          this.activeLocalApprovalWaits.delete(id)
          for (const hook of hooks ?? []) hook.resume()
        }
      })
    }
  }

  #approvalHooks(request) {
    const hooks = new Set()
    const lineage = approvalLineage.getStore()
      ?? this.activeCallApprovalHooks.get(request?.callId)
      ?? this.activeSignalApprovalHooks.get(request?.signal)
    for (const hook of lineage ?? []) {
      if (this.liveApprovalHooks.has(hook)) hooks.add(hook)
    }
    return hooks
  }

  #releaseApprovalHook(hook) {
    this.liveApprovalHooks.delete(hook)
    for (const [id, hooks] of this.activeLocalApprovalWaits) {
      if (hooks.delete(hook)) hook.resume()
      if (!hooks.size) this.activeLocalApprovalWaits.delete(id)
    }
  }

  #createRunCodeTool() {
    const self = this
    return defineTool({
      name: 'run_code',
      description: RUN_CODE_DESCRIPTION,
      parameters: {
        code: { type: 'string', required: true, description: 'JavaScript program with top-level await.' },
        inputs: { type: 'object', additionalProperties: true, description: 'Optional raw string inputs exposed as inputs.<name>.' },
        description: { type: 'string', description: 'Optional short one-line summary of the script.' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => {
          if (value && Array.isArray(value.blocks)) return self.#capCommandBlocks(value.blocks)
          if (value && Array.isArray(value.logs)) return [{ type: 'text', text: value.logs.join('\n') }]
          return [{ type: 'text', text: String(value ?? '') }]
        },
      },
      async execute(args, exec) {
        const sessionId = exec.agent?.session?.id ?? exec.agent?.id ?? 'default'
        const cwd = exec.agent?.session?.header?.cwd ?? process.cwd()

        // 1. Parse raw directives (`// @script:`, `// @input:`) + JSON `inputs`.
        let parsed
        try {
          parsed = parseScriptCall(args?.code, args?.inputs)
        } catch (error) {
          if (error instanceof ScriptCallError) {
            throw new Error(`${error.message}\nThe script did not run; no tool was called.`)
          }
          throw error
        }

        // 2. Snapshot admitted program tools and build deterministic bindings.
        if (exec.agent !== self.owner || exec.toolStep?.agent !== self.owner) {
          throw new TypeError('CodeMode command requires its owning model step')
        }
        const admittedSchemas = self.root.bindings(exec.toolStep).map(def => projectToolSchema(def, true))
        const schemaByName = new Map(admittedSchemas.map(s => [s.name, s]))
        const bindings = buildBindings(admittedSchemas, self.config.mode)
        const unloadedPacks = self.getUnloadedPacks(sessionId)

        // 3. Zero-side-effect static preflight + taint-tracking dry-run oracle.
        const topLevelTools = self.config.mode === 'code-only'
          ? new Set(['run_code', 'wait_for_script'])
          : TOP_LEVEL_ONLY_TOOLS
        const check = preflightScript({
          code: parsed.code,
          bindings,
          toolSchemas: schemaByName,
          topLevelTools,
          unloadedPacks,
        })
        if (!check.ok) {
          throw new Error(check.message)
        }
        if (self.config.dryRunPreflight && typeof self.workerPool.runDryRun === 'function') {
          const oracle = await dryRunScript({
            workerPool: self.workerPool,
            code: parsed.code,
            inputs: parsed.inputs,
            bindings,
            toolSchemas: schemaByName,
            topLevelTools,
            unloadedPacks,
            timeoutMs: self.config.dryRunTimeoutMs,
            signal: exec.signal,
          })
          if (!oracle.ok) {
            throw new Error(oracle.message)
          }
        }

        // 4. Create output ledger and nested dispatcher.
        const ledger = new ScriptOutputLedger({
          logDir: self.logDir,
          sessionId,
          callId: exec.callId,
          sharedTextBudget: self.config.sharedTextBudget,
          toolEchoBudget: self.config.toolEchoBudget,
          redact: self.redactSecrets,
        })

        let subCallCounter = 0
        const logWork = new Set()
        const rootCallId = exec.rootCallId ?? exec.callId
        const ancestors = approvalLineage.getStore() ?? []
        let lineage

        const runNestedTool = async ({ toolName, args: toolArgs, signal }) => {
          const subCallId = `${exec.callId}:ptc:${++subCallCounter}`
          const agent = exec.agent
          if (agent?.session?.append) {
            agent.session.append('tool/ptc-dispatch-start', {
              rootCallId,
              parentCallId: exec.callId,
              subCallId,
              name: toolName,
              arguments: toolArgs,
            })
          }
          self.activeCallApprovalHooks.set(subCallId, lineage)
          let result
          try {
            result = await approvalLineage.run(lineage, () => self.invokeNested(exec, {
              name: toolName, callId: subCallId, arguments: toolArgs,
            }, signal))
          } finally {
            self.activeCallApprovalHooks.delete(subCallId)
          }

          if (agent?.session?.append) {
            const task = (async () => {
              const logged = await shapeDispatchLog(self.ctx, {
                exec,
                agent,
                subCallId,
                name: toolName,
                isError: result.isError,
                content: result.content,
              })
              agent.session.append('tool/ptc-dispatch', {
                rootCallId,
                parentCallId: exec.callId,
                subCallId,
                name: toolName,
                arguments: toolArgs,
                isError: result.isError,
                ...(result.error?.info === undefined ? {} : { error: result.error.info }),
                content: logged,
                ...(result.meta === undefined ? {} : { meta: result.meta }),
              })
            })().finally(() => { logWork.delete(task) })
            logWork.add(task)
          }
          return result
        }

        const dispatcher = new NestedToolDispatcher({
          runTool: runNestedTool,
          cwd,
          maxConcurrency: self.config.maxConcurrentTools,
          redactSecrets: self.redactSecrets,
        })

        // 5. Execute via ScriptRunManager (handles foreground wait, startInBackground, approval pause, wait_for_script).
        const snapshot = await self.manager.startRun({
          sessionId,
          toolCallId: exec.callId,
          startInBackground: parsed.control?.startInBackground === true,
          ledger,
          signal: exec.signal,
          getProgressStats: () => dispatcher.stats(),
          executeFn: async ({ runSignal, pauseTimer, resumeTimer, notify }) => {
            const hook = { pause: pauseTimer, resume: resumeTimer }
            lineage = [...ancestors, hook]
            self.liveApprovalHooks.add(hook)
            self.activeSignalApprovalHooks.set(runSignal, lineage)
            try {
              const run = self.workerPool.run({
                code: parsed.code,
                inputs: parsed.inputs,
                bindings: bindings.map(({ path, toolName }) => ({ path, toolName })),
                limits: {
                  heapBytes: self.config.heapBytes,
                  stackBytes: DEFAULT_STACK_BYTES,
                  cpuMs: self.config.cpuMs,
                },
                signal: runSignal,
                scriptOrigin: 'script.js',
                onToolCall: async ({ id, toolName, input, signal: callSignal }) => {
                  const dispatched = await dispatcher.dispatch({ id, toolName, input, signal: callSignal })
                  const handle = `r${dispatched.ordinal}`
                  ledger.recordNestedResult({
                    handle,
                    toolName: dispatched.toolName,
                    label: dispatched.label,
                    value: dispatched.value,
                    readMeta: dispatched.readMeta,
                  })
                  return {
                    value: dispatched.value,
                    isExecuteResult: dispatched.isExecuteResult,
                  }
                },
                onText: ({ value, render }) => {
                  const admitted = ledger.admitText({ value, render })
                  if (!admitted.delivered && admitted.reason === 'output-cap') {
                    throw new Error('Script output exceeded aggregate item or byte limit')
                  }
                },
                onImage: (imageBlock) => {
                  const admitted = ledger.admitImage(imageBlock)
                  if (!admitted.delivered && admitted.reason === 'output-cap') {
                    throw new Error('Script image output exceeded aggregate limit')
                  }
                },
                onNotify: (message) => {
                  const admitted = notify(message)
                  if (admitted && !admitted.delivered && admitted.reason === 'output-cap') {
                    throw new Error('Script notify output exceeded aggregate limit')
                  }
                },
              })

              await run.started
              const outcome = await run.result
              if (logWork.size > 0) await Promise.allSettled(logWork)

              if (outcome.status === 'completed' || outcome.status === 'exited') {
                if (outcome.returnValue !== undefined) {
                  ledger.admitText({ value: outcome.returnValue })
                }
                const stats = dispatcher.stats()
                return { status: 'completed', ...stats }
              }
              if (outcome.status === 'cancelled') {
                const stats = dispatcher.stats()
                return { status: 'cancelled', ...stats }
              }
              const formatted = formatFailureMessage(outcome.error, parsed.statementAt)
              const bounded = ledger.recordOverflowError(self.redactSecrets(formatted))
              const stats = dispatcher.stats()
              return { status: 'failed', error: bounded, ...stats }
            } finally {
              self.activeSignalApprovalHooks.delete(runSignal)
              self.#releaseApprovalHook(hook)
              if (logWork.size > 0) await Promise.allSettled(logWork)
              ledger.close()
            }
          },
        })

        return self.#formatSnapshotResult(snapshot)
      },
    })
  }

  #createWaitForScriptTool() {
    const self = this
    return defineTool({
      name: 'wait_for_script',
      description: WAIT_FOR_SCRIPT_DESCRIPTION,
      parameters: {
        toolCallId: { type: 'string', required: true, description: 'The toolCallId of the Script run (exact or unambiguous prefix).' },
        action: { type: 'string', enum: ['wait', 'status', 'kill'], description: '"wait" (default), "status", or "kill".' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => {
          if (value && Array.isArray(value.blocks)) return self.#capCommandBlocks(value.blocks)
          return [{ type: 'text', text: String(value ?? '') }]
        },
      },
      async execute(args, exec) {
        const sessionId = exec.agent?.session?.id ?? exec.agent?.id ?? 'default'
        if (exec.agent !== self.owner || exec.toolStep?.agent !== self.owner) {
          throw new TypeError('CodeMode command requires its owning model step')
        }
        const snapshot = await self.manager.waitForScript({
          sessionId,
          toolCallId: args.toolCallId,
          action: args.action ?? 'wait',
          signal: exec.signal,
        })
        return self.#formatSnapshotResult(snapshot)
      },
    })
  }

  #capCommandBlocks(blocks) {
    const maxChars = this.config.maxResultChars ?? (this.config.sharedTextBudget + 1024)
    return capResultContent({ content: blocks }, maxChars).content
  }

  #formatSnapshotResult(snapshot) {
    const blocks = [...(snapshot.blocks ?? [])]
    if (snapshot.status === 'running') {
      const summary = JSON.stringify({
        toolCallId: snapshot.toolCallId,
        status: 'running',
        ...(snapshot.logPath ? { logPath: snapshot.logPath } : {}),
      })
      const trailing = snapshot.progressLine ? `${snapshot.progressLine}\n${summary}` : summary
      blocks.push({ type: 'text', text: trailing })
      return { status: 'running', toolCallId: snapshot.toolCallId, blocks }
    }
    if (snapshot.closingLine) {
      blocks.push({ type: 'text', text: snapshot.closingLine })
    }
    if (snapshot.status === 'failed') {
      const parts = [
        ...blocks.filter(b => b.type === 'text').map(b => b.text),
        snapshot.error ? `Error: ${snapshot.error}` : 'Error: Script execution failed',
      ].filter(Boolean)
      throw new Error(parts.join('\n\n'))
    }
    if (blocks.length === 0) {
      blocks.push({ type: 'text', text: '(script completed with no output)' })
    }
    return {
      status: snapshot.status,
      toolCallId: snapshot.toolCallId,
      ...(snapshot.logPath ? { logPath: snapshot.logPath } : {}),
      blocks,
    }
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.root.close()
    this._disposePrompt?.()
    this._disposeRoot?.()
    this._disposeApproval?.()
    this._disposeLocalApproval?.()
    for (const hook of this.liveApprovalHooks) this.#releaseApprovalHook(hook)
    this.activeCallApprovalHooks.clear()
    this.activeSignalApprovalHooks.clear()
    if (this.ownsManager) this.manager.disposeAll()
    if (this.ownsWorkerPool) this.workerPool.dispose()
  }
}

export const createFallbackRegistry = () => new NativeToolRegistry('DS-Bot native fallback')

export function apply(ctx, config, options) {
  const runtime = new ScopedCodeModeRuntime(ctx, config, options)
  runtime.disposeSync = () => runtime.dispose()
  ctx.effect(() => runtime.disposeSync, 'ds-bot: scoped code-mode root')
  return runtime
}
