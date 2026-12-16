import { HarnessError } from '@deepseek-ai/dsh-llm'
import { projectToolSchema } from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'

/**
 * Execute a binding of this CodeMode root through the Harness RC.2 policy
 * pipeline. The binding is owned by the outer run's exact model step, not by
 * a lookup in the global model-facing registry.
 */
export function createNestedBindingDispatch(ctx, root, runCodeTool) {
  const pipeline = new ToolExecutionPipeline(ctx, {
    get(name, scope, step) {
      if (!step || step.agent !== scope) return undefined
      return root.binding(name, step)
    },
    reject(exec) {
      if (exec.name === 'run_code' || exec.name === 'wait_for_script') {
        return new HarnessError('CodeMode entrypoints are not nested bindings.', 'CODE_MODE_RECURSION')
      }
    },
  })

  return async function invoke(outer, call, runSignal = outer.signal) {
    if (outer.definition !== runCodeTool || !outer.agent || outer.agent !== outer.toolStep?.agent
      || !outer.toolStep.declares(runCodeTool)) {
      throw new TypeError('Nested binding requires the owning CodeMode execution and model step.')
    }
    const binding = root.binding(call.name, outer.toolStep)
    const prepared = await pipeline.prepare({
      callId: call.callId,
      rootCallId: outer.rootCallId,
      name: call.name,
      arguments: call.arguments,
      ...(binding === undefined ? {} : { schema: projectToolSchema(binding, true) }),
      agent: outer.agent,
      toolStep: outer.toolStep,
      parent: { token: outer.token, host: outer.host },
      signal: AbortSignal.any([outer.signal, runSignal]),
    })
    const result = await pipeline.complete(prepared.exec, prepared.kind === 'dispatch'
      ? await pipeline.dispatch(prepared.exec)
      : prepared)
    for (const context of result.additionalContexts ?? []) outer.deferContext(context)
    if (result.concludesTurn) outer.concludeTurn()
    return result
  }
}
