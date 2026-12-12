// The Connection carrier authenticates the peer. Accept only the host owner's UI.
export type SidebarState = {action:'idle'|'close'; revision:number} | {action:'open'; revision:number; url:string}
type Reply = {ok:true; value:SidebarState} | {ok:false; error:{code:string; message:string; details:object}}
type RpcHandler = (endpoint:string, payload:unknown, signal:AbortSignal)=>Promise<Reply>
export interface SidebarConnection {
  fetch:{register(route:{path:string; methods:['POST']; requestBody:'buffered'; fetch(req:Request):Promise<Response>}):()=>Promise<void>}
}
export const sidebarEndpoints = new Set(['openpocket/watch','openpocket/start','openpocket/release'])

export function createSidebarRelay() {
  interface Seat {
    state:SidebarState
    seen:number
    waiters:Set<()=>void>
  }
  const seats=new Map<string,Seat>()
  let revision=0
  function seatFor(id:string) {
    let seat=seats.get(id)
    if(!seat) {
      if(seats.size>=64) {
        const oldest=[...seats].filter(([,s])=>s.state.action!=='open' && !s.waiters.size)
          .sort((a,b)=>a[1].seen-b[1].seen)[0]
        if(!oldest)throw Error('Too many active sidebar sessions')
        seats.delete(oldest[0])
      }
      seat={state:{action:'idle',revision:0},seen:0,waiters:new Set()}
      seats.set(id,seat)
    }
    return seat
  }
  function publish(id:string,url?:string):SidebarState {
    const seat=seatFor(id)
    // A freshly reloaded plugin must not reuse the revision in an old tab's delayed release.
    revision=Math.max(revision+1,Math.floor((performance.timeOrigin+performance.now())*1000))
    seat.state=url ? {action:'open',revision,url} : {action:'close',revision}
    for(const notify of [...seat.waiters])notify()
    return seat.state
  }
  async function watch(id:string, after:number, signal:AbortSignal):Promise<SidebarState> {
    signal.throwIfAborted()
    const seat=seatFor(id)
    seat.seen=performance.now()
    if(seat.state.revision!==after) {
      // Previously open UI reconnecting to a restarted host must drop its obsolete capability.
      return seat.state.action==='idle' ? {action:'close',revision:0} : seat.state
    }
    if(seat.waiters.size>=12)throw Error('Too many sidebar clients')
    return new Promise((resolve,reject)=>{
      const clean=()=>{clearTimeout(timer);seat.waiters.delete(changed);signal.removeEventListener('abort',aborted)}
      const changed=()=>{clean();seat.seen=performance.now();resolve(seat.state)}
      const aborted=()=>{clean();reject(Error('Sidebar left'))}
      const timer=setTimeout(()=>{clean();seat.seen=performance.now();resolve({action:'idle',revision:after})},15000)
      seat.waiters.add(changed)
      signal.addEventListener('abort',aborted,{once:true})
    })
  }
  return {
    publish,watch,
    current:(id:string)=>seats.get(id)?.state,
    hasClient(id:string) {
      const seat=seats.get(id)
      return !!seat && (seat.waiters.size>0 || seat.seen>0 && performance.now()-seat.seen<=1000)
    },
  }
}

export function sidebarHandler(relay:ReturnType<typeof createSidebarRelay>, scope:AbortSignal,
    start:(id:string,signal:AbortSignal)=>Promise<SidebarState>, release:(id:string,revision:number)=>Promise<SidebarState>):RpcHandler {
  return async (endpoint,raw,signal)=>{
    const denied:Reply={ok:false,error:{code:'openpocket/unavailable',message:'本会话的本机控制台不可用。',details:{}}}
    if(!sidebarEndpoints.has(endpoint) || !raw || typeof raw!=='object')return denied
    const input=raw as {sessionId?:unknown; revision?:unknown}
    if(typeof input.sessionId!=='string' || !input.sessionId.trim() || input.sessionId.length>256 || /[\u0000-\u001f\u007f]/.test(input.sessionId))return denied
    const isStart=endpoint==='openpocket/start'
    if(Object.keys(input).length!==(isStart?1:2) || !isStart && (typeof input.revision!=='number' || !Number.isSafeInteger(input.revision) || input.revision<0))return denied
    try {
      const active=AbortSignal.any([signal,scope])
      active.throwIfAborted()
      const id=input.sessionId, revision=input.revision as number
      const value=isStart ? await start(id,active) : endpoint==='openpocket/watch' ? await relay.watch(id,revision,active) : await release(id,revision)
      return {ok:true,value}
    } catch (error) {
      if ((error as {code?:string})?.code === 'openpocket/busy') {
        return {ok:false,error:{code:'openpocket/busy',message:'控制台正由另一个会话占用，请先关闭原会话的 OpenPocket 标签或运行 /pocket close。',details:{}}}
      }
      return denied
    }
  }
}

// HostConnectionRouting admits only owner peers to exact routes, before invoking fetch.
// The Gateway exclusively owns the /api RPC interceptor. Preserve the Client Connection envelope.
export function registerSidebarRoutes(connection:SidebarConnection, handler:RpcHandler) {
  const disposers:(()=>Promise<void>)[]=[]
  try {
    for(const endpoint of sidebarEndpoints) {
      disposers.push(connection.fetch.register({path:'/api/'+endpoint,methods:['POST'],requestBody:'buffered',
        async fetch(req) {
          const headers={'Cache-Control':'no-store'}
          const invalid=()=>new Response(null,{status:400,headers})
          if(req.method!=='POST' || req.headers.get('Content-Type')?.split(';')[0].trim()!=='application/json' ||
              Number(req.headers.get('Content-Length'))>2048)return invalid()
          let message
          try {
            const text=await req.text()
            if(text.length>2048)return invalid()
            message=JSON.parse(text)
          } catch {return invalid()}
          if(!message || message.type!=='client-request' || message.method!==endpoint ||
              typeof message.rpcId!=='string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(message.rpcId))return invalid()
          const result=await handler(endpoint,message.payload,req.signal)
          return Response.json({type:'server-response',rpcId:message.rpcId,result},{headers})
        }}))
    }
  } catch(error) {
    for(const off of disposers)void off().catch(()=>{})
    throw error
  }
  return async()=>{await Promise.all(disposers.map(off=>off()))}
}
