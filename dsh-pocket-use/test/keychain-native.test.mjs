import assert from 'node:assert/strict'
import test from 'node:test'
import {wifiPassword} from '../native/apple-console.mjs'
import {StartupError} from '../lib/startup-diagnostics.js'

const ssid = '  fixture "$(name)"  '
const signal = () => new AbortController().signal
const unavailable = {code:'WIFI_KEYCHAIN_UNAVAILABLE',stage:'wifi-keychain'}
const wiped = bytes => assert.ok(bytes.every(b=>b===0))

test('an AirPort lookup passes one literal account argument and a bounded, abortable execFile invocation',async()=>{
  const op=signal()
  const stdout=Buffer.from('  fixture päss  \r\n'), stderr=Buffer.from('private diagnostic')
  let calls=0
  const password=await wifiPassword(ssid,op,{platform:'darwin',async run(file,args,options) {
    calls++
    assert.equal(file,'/usr/bin/security')
    assert.deepEqual(args,['find-generic-password','-D','AirPort network password','-a',ssid,'-w'])
    assert.deepEqual(options,{shell:false,signal:op,timeout:60000,maxBuffer:1024,encoding:'buffer'})
    return {stdout,stderr}
  }})
  assert.equal(calls,1)
  assert.equal(password,'  fixture päss  ')
  wiped(stdout);wiped(stderr)
})

test('Keychain output strips a single terminator and preserves every other UTF-8 byte',async()=>{
  for(const [input,expected] of [
    ['two\n\n','two\n'],['crlf\r\n\r\n','crlf\r\n'],['carriage\r','carriage\r'],
    ['no newline ','no newline '],[' \n',' '],['\uFEFFtext\n','\uFEFFtext'],
    ['节'.repeat(85)+'\n','节'.repeat(85)],
  ]) {
    const stdout=Buffer.from(input)
    assert.equal(await wifiPassword('家'.repeat(10)+'ab',signal(),{platform:'darwin',run:async()=>({stdout})}),expected)
    wiped(stdout)
  }
})

test('unsupported platforms, invalid SSIDs and previously cancelled attempts never launch the command',async()=>{
  let calls=0
  const options = {platform:'darwin',run(){calls++;throw Error('unexpected query')}}
  for(const value of [null,5,'','   ','x'.repeat(33),'家'.repeat(11),'x\0','a\tb','x\u2028','x\u0085',
    'x\u061c','x\u200e','x\u202e','x\u2067','x\ud800','<redacted>',' (null) ']) {
    await assert.rejects(wifiPassword(value,signal(),options),unavailable)
  }
  for(const platform of ['linux','win32']) {
    await assert.rejects(wifiPassword(ssid,signal(),{...options,platform}),unavailable)
  }
  await assert.rejects(wifiPassword(ssid,AbortSignal.abort(Error('private reason')),options),{code:'START_CANCELLED'})
  assert.equal(calls,0)
})

test('empty, malformed UTF-8 and oversized Keychain output is wiped and produces only the static diagnostic',async()=>{
  for(const stdout of [Buffer.alloc(0),Buffer.from('\r\n'),Buffer.from([0xc3,0x28]),Buffer.from('节'.repeat(86))]) {
    const stderr=Buffer.from('hidden stderr')
    await assert.rejects(wifiPassword(ssid,signal(),{platform:'darwin',run:async()=>({stdout,stderr})}),unavailable)
    wiped(stdout);wiped(stderr)
  }
})

test('missing, denied and timed-out items never reflect child error text, command, stdout or stderr',async()=>{
  const expected=new StartupError('WIFI_KEYCHAIN_UNAVAILABLE')
  for(const code of [44,51,'ETIMEDOUT']) {
    const stdout=Buffer.from('secret fixture'), stderr=Buffer.from('private stderr')
    const childError=Object.assign(Error('security find-generic-password '+ssid+' secret fixture private stderr'),{code,stdout,stderr})
    await assert.rejects(wifiPassword(ssid,signal(),{platform:'darwin',run:async()=>{throw childError}}),error=>{
      assert.ok(error instanceof StartupError)
      assert.equal(error.code,expected.code)
      assert.equal(error.message,expected.message)
      assert.deepEqual(error.detail,{})
      assert.equal(error.cause,undefined)
      assert.doesNotMatch(JSON.stringify(error)+' '+error.stack,/security find-generic-password|secret fixture|private stderr|\$\(name\)/)
      return true
    })
    wiped(stdout);wiped(stderr)
  }
})

test('cancelling a pending lookup settles immediately and wipes a late command result',async()=>{
  for(const failLate of [false,true]) {
    const stop=new AbortController()
    let finish
    const stdout=Buffer.from('late-password'), stderr=Buffer.from('late-stderr')
    const result=wifiPassword(ssid,stop.signal,{platform:'darwin',run:()=>new Promise((resolve,reject)=>{
      finish=()=>failLate ? reject(Object.assign(Error('late-stderr'),{stdout,stderr})) : resolve({stdout,stderr})
    })})
    stop.abort(Error('private abort reason'))
    await assert.rejects(result,error=>error.code==='START_CANCELLED' && !error.message.includes('private abort reason'))
    finish()
    await new Promise(resolve=>setImmediate(resolve))
    wiped(stdout);wiped(stderr)
  }
})
