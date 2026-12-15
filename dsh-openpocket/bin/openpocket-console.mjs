#!/usr/bin/env node
import {createPocketHost} from '../lib/host.js'
import {createPocketConsole} from '../lib/console.js'
import {pathToFileURL} from 'node:url'
import {realpathSync} from 'node:fs'

export async function runConsole(options={}, create=createPocketConsole, writeDiagnostic) {
  const host=createPocketHost({emit(type,event) {
    if(type==='openpocket/gimbal') writeDiagnostic?.('[OpenPocket] gimbal '+event.message)
  }})
  const off=writeDiagnostic && host.panel.onConnectionEvent((stage,error)=>{
    const line=error ? '[OpenPocket] '+error.stage+' '+error.code+' '+error.message : '[OpenPocket] '+stage
    writeDiagnostic(line)
  })
  try {
    const consolePanel=await create(host,{sessionId:'local-console',localConsole:true,...options})
    return {url:consolePanel.url,async close(){try{await consolePanel.close()}finally{off?.();await host.dispose()}}}
  } catch(error){off?.();await host.dispose();throw error}
}
function isEntryPoint() {
  if(typeof import.meta.main==='boolean') return import.meta.main
  if(!process.argv[1]) return false
  try { return pathToFileURL(realpathSync(process.argv[1])).href===import.meta.url }
  catch { return false }
}

if(isEntryPoint()) {
  const args=process.argv.slice(2)
  if(args.length && (args.length!==2 || args[0]!=='--helper' || !args[1].startsWith('/'))) {
    console.error('Usage: node openpocket-console.mjs [--helper /absolute/path]');process.exitCode=2
  } else {
    try {
      const panel=await runConsole({helperPath:args[1]},createPocketConsole,line=>console.error(line))
      console.log('OpenPocket 本机控制台 '+panel.url)
      const close=()=>{void panel.close().catch(()=>{process.exitCode=1})}
      process.once('SIGINT',close);process.once('SIGTERM',close)
    } catch {console.error('本机控制台启动失败，请检查本地回环监听权限。');process.exitCode=1}
  }
}
