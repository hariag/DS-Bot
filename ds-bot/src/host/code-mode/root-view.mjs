import { NativeToolRegistry } from '@deepseek-ai/dsh-tool-registry-native'

/**
 * Local RC.2 composition prototype. Production CodeMode still needs to wire
 * its approved tool declarations, child dispatch, policy events and manager.
 */
export class CodeModeRootView {
  #base = new NativeToolRegistry('ds-bot scoped CodeMode bindings')
  #commands
  #canDescribe
  #canBind
  #snapshots = new WeakMap()
  #owner
  #closed = false

  constructor({ commands, canDescribe, canBind }, owner) {
    if (!owner) throw new TypeError('Expected scoped CodeMode owner')
    this.#owner = owner
    if (!commands || typeof canDescribe !== 'function' || typeof canBind !== 'function') {
      throw new TypeError('Explicit CodeMode command definitions and routing rules are required')
    }
    this.#commands = new Map()
    for (const command of commands) {
      if (!['run_code', 'wait_for_script'].includes(command.name) || this.#commands.has(command.name)) {
        throw new TypeError('Invalid or duplicate CodeMode command')
      }
      this.#commands.set(command.name, command)
    }
    if (!this.#commands.has('run_code') || !this.#commands.has('wait_for_script')) {
      throw new TypeError('Both CodeMode commands must be supplied')
    }
    this.#canDescribe = canDescribe
    this.#canBind = canBind
  }

  register(definition) {
    if (this.#commands.has(definition.name)) throw new TypeError('CodeMode command names are reserved')
    return this.#base.register(definition)
  }

  include(source) {
    return this.#base.include(source)
  }

  get(name, scope) {
    if (this.#closed || scope !== this.#owner) return undefined
    if (this.#commands.has(name)) {
      return scope === undefined ? undefined : this.#commands.get(name)
    }
    const definition = this.#base.get(name, scope)
    return definition && this.#canDescribe(definition, scope) ? definition : undefined
  }

  getAll(scope) {
    if (this.#closed || scope !== this.#owner) return []
    const commands = [...this.#commands.values()]
    const routable = this.#base.getAll(scope).filter(definition => this.get(definition.name, scope) === definition)
    return [...commands, ...routable]
  }

  // Call during assembly, after the normal ToolsService captures its step.
  captureBindings(step) {
    if (this.#closed || step?.agent !== this.#owner || !step.declares(this.#commands.get('run_code'))) return []
    if (!this.#snapshots.has(step)) {
      const entries = this.#base.getAll(step.agent).filter(definition =>
        !this.#commands.has(definition.name)
        && this.#base.get(definition.name, step.agent) === definition
        && this.#canBind(definition, step.agent)
      )
      this.#snapshots.set(step, new Map(entries.map(definition => [definition.name, definition])))
    }
    return [...this.#snapshots.get(step).values()]
  }

  close() {
    this.#closed = true
    this.#snapshots = new WeakMap()
  }

  bindings(step) {
    const snapshot = this.#snapshots.get(step)
    if (!snapshot) return []
    return [...snapshot.keys()].map(name => this.binding(name, step)).filter(Boolean)
  }

  binding(name, step) {
    if (this.#closed || step?.agent !== this.#owner) return undefined
    const declared = this.#snapshots.get(step)?.get(name)
    const current = this.#base.get(name, step.agent)
    return declared === current && current && this.#canBind(current, step.agent) ? current : undefined
  }
}
