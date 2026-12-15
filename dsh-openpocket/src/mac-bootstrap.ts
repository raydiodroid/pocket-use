/** @deprecated Use bindPocketCommands and the common platform configuration. */
import { bindPocketCommands } from './bootstrap.js'
import type { BootstrapDependencies, ConsoleContext } from './bootstrap.js'
import { consoleSupport } from './platform.js'
import type { WindowsPaths } from './platform-config.js'
export type { ConsoleContext as MacContext } from './bootstrap.js'

export function bindMacCommands(ctx:ConsoleContext, host:Parameters<typeof bindPocketCommands>[1], helperPath?:string,
  deps:BootstrapDependencies & { mac?:boolean; platform?:string; windowsPaths?:WindowsPaths } = {}) {
  const support=consoleSupport(deps.platform)
  return bindPocketCommands(ctx,host,{helperPath,windowsPaths:deps.windowsPaths},{
    ...deps, support: {...support,supported:deps.mac ?? support.supported},
  })
}
