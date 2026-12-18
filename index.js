// @local/dsh-model-caps
// 监听 llm-pi-ai 的设置变化：凡是用户层里手动声明的自定义中转站（带 baseURL 的 provider），
// 自动为 defaultInput 补上 image，并为每个模型补齐指定的推理强度档位。
// 只通过 settings.mutate 写入用户层缺失的字段：判断「哪里缺」看合并后的值，决定「写什么」只看用户层，
// 不把 schema 默认值或下层配置固化进用户的 patch。

import { AsyncResource } from 'node:async_hooks'
import Schema from '@deepseek-ai/schemastery'

export const Config = Schema.object({
  probeRequest: Schema.string().default(''),
  probeResult: Schema.string().default(''),
  image: Schema.boolean().default(true),
  levels: Schema.array(Schema.union(['low', 'medium', 'high', 'xhigh', 'max'])).default(['low', 'medium', 'high', 'xhigh', 'max']),
  onlyCustom: Schema.boolean().default(true),
  exclude: Schema.array(Schema.string()).default([]),
}).default({}).volatile()

const NS = 'llm-pi-ai'
const DEFAULT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max']
// llm-pi-ai schema 中 reasoningEfforts 的 propertyNames 枚举
const LEVEL_KEYS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

export const inject = ['settings','llm','attachments']

const log = (...args) => console.log('[dsh-model-caps]', ...args)

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

export function normalizeOptions(config) {
  const c = isPlainObject(config) ? config : {}
  const levels = Array.isArray(c.levels)
    ? [...new Set(c.levels.filter((s) => typeof s === 'string').map((s) => s.trim()).filter((s) => LEVEL_KEYS.has(s)))]
    : DEFAULT_LEVELS
  return {
    image: c.image !== false,
    levels,
    onlyCustom: c.onlyCustom !== false,
    exclude: Array.isArray(c.exclude) ? c.exclude.filter((s) => typeof s === 'string') : [],
  }
}

// user：用户层（决定写什么）；resolved：合并后的值（判断哪里缺）。没有缺失时返回空数组。
export function plan(user, resolved, options) {
  const ops = []
  const uProviders = isPlainObject(user?.providers) ? user.providers : {}
  const rProviders = isPlainObject(resolved?.providers) ? resolved.providers : {}
  for (const [pid, up] of Object.entries(uProviders)) {
    if (!isPlainObject(up) || options.exclude.includes(pid)) continue
    const rp = isPlainObject(rProviders[pid]) ? rProviders[pid] : up
    if (options.onlyCustom && typeof rp.baseURL !== 'string') continue

    if (options.image) {
      const effective = Array.isArray(rp.defaultInput) ? rp.defaultInput : ['text']
      if (!effective.includes('image')) {
        const own = Array.isArray(up.defaultInput) ? up.defaultInput : effective
        const value = [...new Set(['text', ...own.filter((x) => x === 'text' || x === 'image'), 'image'])]
        ops.push({ op: 'set', path: ['providers', pid, 'defaultInput'], value })
      }
    }

    // 数组在层合并时整体覆盖，用户层有 models 时它就是生效值；整体写回，避免按下标写路径
    if ((options.image || options.levels.length) && Array.isArray(up.models)) {
      let changed = false
      const models = up.models.map((m) => {
        if (!isPlainObject(m) || typeof m.id !== 'string') return m
        let next = m
        if (options.image && (!Array.isArray(m.input) || !m.input.includes('image'))) {
          next = { ...m, input: ['text', 'image'] }
          changed = true
        }
        const cur = m.reasoningEfforts
        if (cur === false) return next
        if (cur !== undefined && cur !== null && !isPlainObject(cur)) return next
        const base = isPlainObject(cur) ? cur : {}
        const missing = options.levels.filter((l) => !Object.prototype.hasOwnProperty.call(base, l))
        if (!missing.length) return next
        changed = true
        const added = Object.fromEntries(missing.map((l) => [l, l === 'off' ? null : l]))
        return { ...next, reasoningEfforts: { ...base, ...added } }
      })
      if (changed) ops.push({ op: 'set', path: ['providers', pid, 'models'], value: models })
    }
  }
  return ops
}

export function apply(ctx, config) {
  const ownOptions = () => {
    const d = ctx.settings.describe().find((x) => String(x.ns) === 'model-caps')
    return normalizeOptions(d?.value ?? (typeof config?.get === 'function' ? config.get() : config))
  }
  // 设置事件在写入事务内触发；在 apply 阶段建立独立的异步作用域，避免定时器继承事务上下文
  const scope = new AsyncResource('dsh-model-caps:sync')
  let busy = false
  let again = false
  let disposed = false
  let timer

  function schedule(ms = 300, attempt = 0) {
    if (disposed) return
    clearTimeout(timer)
    timer = scope.runInAsyncScope(() => setTimeout(() => void sync(attempt), ms))
  }

  async function sync(attempt) {
    if (disposed) return
    if (busy) {
      again = true
      return
    }
    busy = true
    try {
      const s = ctx.settings
      if (s.writable === false) return
      const d = s.describe().find((x) => String(x.ns) === NS)
      if (!d || !isPlainObject(d.user)) return
      const ops = plan(d.user, d.value, ownOptions())
      if (!ops.length) return
      await s.mutate(NS, ops, d.revision)
      log(`已为 ${NS} 补齐 ${ops.length} 处模型能力声明`)
    } catch (error) {
      log(`补齐模型能力声明失败（第 ${attempt + 1} 次）：${error?.message ?? error}`)
      if (attempt < 3) schedule(800 * (attempt + 1), attempt + 1)
    } finally {
      busy = false
      if (again) {
        again = false
        schedule(200)
      }
    }
  }

  ctx.on('settings/document-updated', (ns) => {
    if (String(ns) === NS || String(ns) === 'model-caps') schedule()
  })
  ctx.effect(() => () => {
    disposed = true
    clearTimeout(timer)
    scope.emitDestroy()
  })
  installProbe(ctx,scope)
  schedule(1000)
}

import {randomInt} from 'node:crypto'
import {deflateSync} from 'node:zlib'
function challenge(){
 const num=n=>{const b=Buffer.alloc(4);b.writeUInt32BE(n>>>0);return b}
 function chunk(k,v){const b=Buffer.concat([Buffer.from(k),v]);let c=-1;for(const x of b){c^=x;for(let i=0;i<8;i++)c=(c>>>1)^((c&1)?0xedb88320:0)}return Buffer.concat([num(v.length),b,num(~c)])}
 const colors=[[255,0,0],[0,180,0],[0,0,255],[255,230,0]],seq=Array.from({length:6},()=>randomInt(4)),raw=Buffer.alloc(1441*96,255)
 for(let y=0;y<96;y++){raw[y*1441]=0;for(let x=0;x<480;x++)if(y>=12&&y<84&&x%80>=6&&x%80<74)raw.set(colors[seq[Math.floor(x/80)]],y*1441+1+x*3)}
 const bytes=Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',Buffer.concat([num(480),num(96),Buffer.from([8,2,0,0,0])])),chunk('IDAT',deflateSync(raw)),chunk('IEND',Buffer.alloc(0))]);return {bytes,answer:seq.map(i=>'RGBY'[i]).join('')}
}
async function testOne(ctx,provider,model,kind,stop){
 const signal=AbortSignal.any([stop,AbortSignal.timeout(60000)]),vision=kind==='image';let answer='',text='',reason=false
 try{
 const content=[{type:'text',text:vision?'Read six colored squares left to right. Red=R green=G blue=B yellow=Y. Only output six letters.':'Compute 137*29-18. Return only the integer.'}]
 if(vision){const pic=challenge();answer=pic.answer;const attachment=await ctx.attachments.saveImage({bytes:pic.bytes,data:pic.bytes,mediaType:'image/png',name:'colors.png',width:480,height:96});content.push({type:'image',attachment})}
 signal.throwIfAborted()
 for await(const part of ctx.llm.stream({provider,model,signal,maxTokens:512,messages:[{role:'user',content}],...(vision?{}:{reasoningEffort:kind})})){
 if(part.type==='text-delta')text+=part.text
 if(part.type==='reasoning-delta'&&part.text||part.usage?.reasoningTokens>0)reason=true
 if(part.type==='finish'){
 if(part.reason.failure)throw part.reason.failure
 if(vision)return text.trim().toUpperCase()===answer?'识图通过':'识图未确认'
 return reason?'有推理信号':text?'调用成功·推理未确认':'无输出·未确认'
 }}return '未收到结束信号'
 }catch(e){return signal.aborted?(stop.aborted?'已停止':'超时'):e.status===401?'鉴权失败':e.status===429?'限流':e.status===400?'请求被拒':e.code==='UNSUPPORTED_CONTENT'?'输入不支持':'无法确认 '+String(e.code||e.status||'ERROR').replace(/[^A-Z0-9_]/g,'').slice(0,36)}
}
function installProbe(ctx,scope){
 const read=()=>ctx.settings.describe({redactSecrets:true}),own=()=>read().find(d=>d.ns==='model-caps');let seen=own()?.value?.probeRequest||'',controller,dead=false
 async function start(){const raw=own()?.value?.probeRequest;if(!raw||raw===seen||dead)return;seen=raw;const q=JSON.parse(raw)
 if(q.stop){controller?.abort();return}if(controller||!q.confirmed||!(Math.abs(Date.now()-q.at)<30000)||!Array.isArray(q.targets))return
 const ac=controller=new AbortController(),rows=[];try{
 const valid=()=>{const all=read(),d=all.find(x=>x.ns===NS),o=all.find(x=>x.ns==='model-caps').value;return d.revision===q.rev&&q.targets.every(([p,m])=>{const r=d.user?.providers?.[p];return r&&(!o.onlyCustom||r.baseURL)&&!o.exclude.includes(p)&&r.models?.some(x=>x.id===m)})}
 const publish=async status=>{const d=own();if(dead)return;await ctx.settings.mutate(d.ns,[{op:'set',path:['probeResult'],value:JSON.stringify({id:q.id,at:Date.now(),status,rows,total:q.targets.length*6})}],d.revision)}
 try{await publish('检测中');outer:for(const [p,m] of q.targets)for(const k of ['image',...DEFAULT_LEVELS]){if(ac.signal.aborted||dead)break outer;if(!valid()){await publish('配置变化，请刷新');return}const result=await testOne(ctx,p,m,k,ac.signal);rows.push([p,m,k,result]);if(!ac.signal.aborted)await publish('检测中')}await publish(ac.signal.aborted?'已停止':'已完成')}catch{await publish('检测中断')}
 }finally{controller=null}}
 ctx.on('settings/document-updated',ns=>{if(ns==='model-caps')scope.runInAsyncScope(()=>setTimeout(()=>start().catch(()=>log('检测状态更新失败')),50))});ctx.effect(()=>()=>{dead=true;controller?.abort()})
}
