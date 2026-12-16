/**
 * Register the CodeMode SDK section on this bot's scoped prompt service.
 * The SDK only reflects bindings admitted by the same Harness model step.
 */
export function mountPromptBindingSection(scopedPrompt, root, renderBindings) {
  return scopedPrompt.section({
    name: 'ds-bot:codemode-sdk',
    order: scopedPrompt.getSectionOrder('TOOLS_SDK'),
    interpolate: false,
    text: ({ scope, toolStep }) => {
      if (toolStep === undefined || toolStep.agent !== scope) return ''
      const definitions = root.captureBindings(toolStep)
      return definitions.length === 0 ? '' : renderBindings(definitions)
    },
  })
}
