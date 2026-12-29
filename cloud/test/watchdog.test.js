import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import {readFileSync} from 'node:fs'
import {createHmac,randomUUID} from 'node:crypto'

const origin = 'https://youtube-watch-0123456789.example.workers.dev'
const syncKey = 's'.repeat(43)
const syncConfig = {WECHAT_SYNC:origin+'|'+syncKey}
function setup(health, options = {}) {
  const config = {WATCH_URL:origin,MAIN_EMAIL:'primary@example.org',WECHAT_TOKEN:'main_only',...options.config}
  const data = new Map()
  let locked = false
  const syncs = [], writes = []
  const mail = [], wechat = [], logs = [], probes = [], triggers = []
  const response = (code,body) => ({getResponseCode:()=>code,getContentText:()=>JSON.stringify(body)})
  const instance = vm.createContext({
    console:{log:msg=>logs.push(msg)},
    PropertiesService:{
      getScriptProperties:()=>({
        getProperties:()=>({...config}),
        getProperty:k=>config[k] ?? null,
        setProperty(k,v){
          writes.push({k,v,locked})
          if (options.write) options.write(k,v)
          else config[k] = v
        }
      }),
      getUserProperties:()=>({getProperty:k=>data.get(k) ?? null,setProperty:(k,v)=>data.set(k,v)})
    },
    LockService:{getScriptLock:()=>({tryLock(){locked=true;return true},releaseLock(){locked=false}})},
    Utilities:{
      getUuid:randomUUID,
      computeHmacSha256Signature:(value,key)=>createHmac('sha256',key).update(value).digest(),
      base64EncodeWebSafe:bytes=>bytes.toString('base64url')+'='
    },
    UrlFetchApp:{fetch(url,params){
      if (url === origin+'/api/watchdog/wechat') {
        const body = JSON.parse(params.payload)
        syncs.push({body,params,locked,stored:config.WECHAT_TOKEN})
        const reply = options.sync(body.nonce,syncs.length)
        return response(reply.code ?? 200,{nonce:body.nonce,...reply})
      }
      if (url.startsWith(origin+'/api/health?nonce=')) {
        const nonce = new URL(url).searchParams.get('nonce')
        probes.push({nonce,params})
        const h = health.shift()
        if (h === 'offline') throw Error('private URL')
        if (h === 'cached') return response(200,{watchdog:'ok',nonce:probes.at(-2)?.nonce || 'a'.repeat(32)})
        return response(h === 'stale' ? 503 : 200, {watchdog:h,nonce})
      }
      wechat.push({url,params})
      return options.wx ? options.wx(response) : response(200,{msg_id:'wx_20261230000000_1234567890abcdef'})
    }},
    MailApp:{sendEmail(to,subject,body){mail.push({to,subject,body}); options.email?.()}},
    ScriptApp:{
      getProjectTriggers:()=>triggers.slice(),
      newTrigger:name=>({timeBased(){return this},everyMinutes(n){this.minutes=n;return this},
        create(){triggers.push({getHandlerFunction:()=>name,minutes:this.minutes})}}),
      deleteTrigger:t=>triggers.splice(triggers.indexOf(t),1)
    }
  })
  vm.runInContext(readFileSync(new URL('../watchdog/Watchdog.gs',import.meta.url),'utf8'),instance)
  return {instance,mail,wechat,logs,probes,triggers,config,syncs,writes}
}

test('心跳过期时先在锁内更新主微信，落盘后以新凭证确认，当轮只通知新微信和原邮箱',()=>{
  const {instance,config,syncs,writes,mail,wechat,logs,probes} = setup(['stale'],{
    config:syncConfig, sync:(_,n)=>n === 1 ? {state:'replace',token:'new_main'} : {state:'current'}
  })
  instance.checkWatchdog()
  assert.deepEqual(writes,[{k:'WECHAT_TOKEN',v:'new_main',locked:true}])
  assert.equal(config.WECHAT_TOKEN,'new_main')
  assert.deepEqual(syncs.map(s=>s.stored),['main_only','new_main'])
  assert.equal(new Set([probes[0].nonce,...syncs.map(s=>s.body.nonce)]).size,3)
  for (const {body,params,locked,stored} of syncs) {
    assert.equal(locked,true)
    assert.equal(params.method,'post')
    assert.equal(params.contentType,'application/json')
    assert.equal(params.followRedirects,false)
    assert.equal(params.muteHttpExceptions,true)
    assert.equal(params.timeoutSeconds,8)
    assert.equal(params.headers.Authorization,'Bearer '+syncKey)
    assert.match(body.nonce,/^[a-f0-9]{32}$/)
    const proof = createHmac('sha256',syncKey).update('wechat:v1:'+body.nonce+':'+stored).digest('base64url')
    assert.deepEqual(body,{nonce:body.nonce,proof})
    assert.equal(logs.join('').includes(proof),false)
  }
  assert.deepEqual(mail.map(m=>m.to),['primary@example.org'])
  assert.deepEqual(wechat.map(w=>w.url),['https://wx.xtuis.cn/new_main.send'])
  assert.doesNotMatch(logs.join(''),/main_only|new_main|s{43}|workers\.dev/)
})

test('手动同步只核对微信，管理页暂停或清空仍保留 Google 的原有接收端和防重记录',()=>{
  const {instance,config,syncs,writes,mail,wechat,probes,triggers,logs} = setup(['stale','stale'],{
    config:syncConfig,sync:(_,n)=>({state:n <= 2 ? 'current' : 'keep'})
  })
  instance.syncWechatNow()
  assert.match(logs.at(-1),/已同步/)
  assert.deepEqual([mail,wechat,probes,triggers],[[],[],[],[]])
  instance.testOnce()
  instance.checkWatchdog()
  instance.syncWechatNow()
  assert.match(logs.at(-1),/保留/)
  instance.checkWatchdog()
  instance.testOnce()
  assert.deepEqual([mail.length,wechat.length,probes.length,syncs.length],[2,2,2,4])
  assert.ok(syncs.every(s=>s.locked))
  assert.ok(wechat.every(w=>w.url.endsWith('/main_only.send')))
  assert.equal(config.WECHAT_TOKEN,'main_only')
  assert.deepEqual(writes,[])
})

test('旧配置、绑定地址不同或密钥格式错误时不发出任何同步请求，仍能报警',()=>{
  for (const WECHAT_SYNC of [undefined,origin.replace('example','other')+'|'+syncKey,
    origin+'.invalid|'+syncKey,origin+'|'+syncKey.slice(1),origin+'|'+syncKey+'|']) {
    const {instance,syncs,probes,mail,wechat,logs} = setup(['stale'],{config:{WECHAT_SYNC}})
    instance.syncWechatNow()
    instance.checkWatchdog()
    assert.deepEqual([syncs.length,probes.length,mail.length,wechat.length],[0,1,1,1])
    assert.doesNotMatch(JSON.stringify([probes,mail,wechat,logs]),/s{43}/)
  }
})

test('离线时跳过同步，故障连续两次后仍用原主微信和主邮箱各提醒一次',()=>{
  const {instance,syncs,mail,wechat} = setup(['offline','offline','offline'],{config:syncConfig})
  instance.checkWatchdog()
  assert.deepEqual([mail,wechat],[[],[]])
  instance.checkWatchdog()
  instance.checkWatchdog()
  assert.deepEqual([syncs.length,mail.length,wechat.length],[0,1,1])
  assert.match(wechat[0].url,/\/main_only\.send$/)
})

test('同步丢包、拒绝授权、回执过期或 Token 非法时不覆盖配置、不影响心跳和告警',()=>{
  const replace = {state:'replace',token:'new_main'}
  for (const sync of [()=>{throw Error('secret '+syncKey)},()=>({...replace,code:401}),
    ()=>({...replace,code:302}),()=>({...replace,nonce:'old'}),()=>({...replace,state:'unknown'}),
    ...['','other/path','a'.repeat(257),null,123,['valid']].map(token=>()=>({...replace,token}))]) {
    const {instance,mail,wechat,writes,syncs,logs} = setup(['ok','ok','stale'],{config:syncConfig,sync})
    instance.checkWatchdog()
    instance.checkWatchdog()
    assert.deepEqual([mail,wechat],[[],[]])
    instance.checkWatchdog()
    assert.deepEqual([syncs.length,writes.length,mail.length,wechat.length],[3,0,1,1])
    assert.match(wechat[0].url,/\/main_only\.send$/)
    assert.doesNotMatch(logs.join(''),/secret|s{43}|main_only|new_main|已同步/)
  }
})

test('写入抛错或回读不一致时不确认新 Token，仍按原主微信通知',()=>{
  for (const write of [()=>{throw Error('secret')},()=>{}]) {
    const {instance,mail,wechat,syncs,writes,logs} = setup(['stale'],{
      config:syncConfig,write,sync:()=>({state:'replace',token:'new_main'})
    })
    instance.checkWatchdog()
    assert.deepEqual([writes.length,syncs.length,mail.length,wechat.length],[1,1,1,1])
    assert.match(wechat[0].url,/\/main_only\.send$/)
    assert.doesNotMatch(logs.join(''),/secret|已同步/)
  }
})

test('确认请求丢包或又有新 Token 时本轮只写一次，下轮巡检继续核对',()=>{
  for (const second of [()=>{throw Error('lost')},()=>({state:'replace',token:'newer_main'})]) {
    const {instance,config,syncs,writes,logs,mail,wechat} = setup(['ok'],{
      config:syncConfig,sync:(_,n)=>n === 1 ? {state:'replace',token:'new_main'} : n === 2 ? second() : {state:'current'}
    })
    instance.syncWechatNow()
    assert.match(logs.at(-1),/未确认/)
    assert.equal(config.WECHAT_TOKEN,'new_main')
    assert.equal(syncs.length,2)
    instance.checkWatchdog()
    assert.deepEqual([syncs.length,writes.length,mail.length,wechat.length],[3,1,0,0])
    assert.match(logs.join(''),/已同步/)
  }
})

test('只在可验证的健康回执后安装单个 5 分钟触发器，安装和正常巡检不发消息',()=>{
  const {instance,mail,wechat,triggers,probes} = setup(['cached','ok','ok','ok'])
  assert.throws(()=>instance.installWatchdog(),/心跳/)
  assert.equal(triggers.length,0)
  instance.installWatchdog()
  instance.installWatchdog()
  assert.equal(triggers.length,1)
  assert.equal(triggers[0].minutes,5)
  instance[triggers[0].getHandlerFunction()]()
  assert.equal(probes.length,4)
  assert.equal(new Set(probes.map(p=>p.nonce)).size,4)
  for (const {nonce,params} of probes) {
    assert.match(nonce,/^[a-f0-9]{32}$/)
    assert.equal(params.followRedirects,false)
    assert.ok(params.timeoutSeconds <= 10)
  }
  assert.deepEqual([mail,wechat],[[],[]])
})

test('网络两次失败才提醒，过期立即提醒，每次故障两个主端各一次，恢复后重置',()=>{
  const {instance,mail,wechat,logs} = setup(['offline','ok','offline','cached','offline','stale','ok','stale','stale'])
  for (const count of [0,0,0,1,1,1,1,2,2]) {
    instance.checkWatchdog()
    assert.equal(mail.length,count)
    assert.equal(wechat.length,count)
  }
  assert.match(mail[0].body,/连续.*2/)
  assert.match(mail[1].body,/10 分钟/)
  for (const {to} of mail) assert.equal(to,'primary@example.org')
  for (const {url,params} of wechat) {
    assert.equal(url,'https://wx.xtuis.cn/main_only.send')
    assert.equal(params.method,'post')
    assert.equal(params.followRedirects,false)
    assert.match(params.payload.text,/监控/)
  }
  assert.doesNotMatch(logs.join(''),/private URL|main_only|primary@/)
})

test('单次试发独立防重，主邮箱异常时主微信仍提交，未确认不重发，日志不含密钥或地址',()=>{
  const {instance,mail,wechat,logs} = setup(['ok','ok','ok'],{
    email(){throw Error('private email')},
    wx(){throw Error('secret token')}
  })
  instance.testOnce()
  instance.testOnce()
  assert.equal(mail.length,1)
  assert.match(mail[0].subject,/测试/)
  assert.equal(wechat.length,1)
  assert.match(wechat[0].params.payload.text,/测试/)
  assert.doesNotMatch(logs.join(''),/private email|secret token|main_only|primary@/)
  assert.match(logs.join(''),/结果未知/)
})

test('安装与试发拒绝多收件人、错误域名及缺失密钥，运行中单端失效不会拖垮另一个主端',()=>{
  for (const config of [{MAIN_EMAIL:'a@example.org,b@example.org'}, {WECHAT_TOKEN:'a/b'},
    {WECHAT_TOKEN:''},{WATCH_URL:origin+'.invalid'}]) {
    const {instance,mail,wechat,triggers} = setup(['ok'],{config})
    assert.throws(()=>instance.installWatchdog())
    assert.throws(()=>instance.testOnce())
    assert.deepEqual([mail,wechat,triggers],[[],[],[]])
  }
  const {instance,mail,wechat,config} = setup(['ok','stale','ok','stale'])
  instance.installWatchdog()
  config.WECHAT_TOKEN = ''
  instance.checkWatchdog()
  assert.deepEqual([mail.length,wechat.length],[1,0])
  instance.checkWatchdog()
  config.MAIN_EMAIL = 'a@example.org,other@example.org'
  config.WECHAT_TOKEN = 'main_only'
  instance.checkWatchdog()
  assert.deepEqual([mail.length,wechat.length],[1,1])
})

test('只读核对不发消息，微信明确拒绝不显示为已提交，主邮箱独立记录',()=>{
  const {instance,mail,wechat,logs} = setup(['ok','ok'],{wx:r=>r(200,{code:403,msg:'secret token'})})
  instance.verifyWatchdog()
  assert.deepEqual([mail,wechat],[[],[]])
  instance.installWatchdog()
  instance.testOnce()
  instance.testOnce()
  assert.match(logs.join(''),/主邮箱 已提交，主微信 已拒绝/)
  assert.equal(wechat.length,1)
  assert.equal(mail.length,1)
  assert.doesNotMatch(logs.join(''),/secret token/)
})

test('确认健康再安装时重置故障，修复旧周期，保留测试防重',()=>{
  const {instance,mail,wechat,triggers} = setup(['stale','ok','stale'])
  triggers.push({getHandlerFunction:()=>'checkWatchdog',minutes:30})
  instance.testOnce()
  instance.checkWatchdog()
  instance.installWatchdog()
  instance.checkWatchdog()
  instance.testOnce()
  assert.deepEqual([mail.length,wechat.length],[3,3])
  assert.deepEqual(triggers.map(t=>t.minutes),[5])
})

test('微信回执矛盾时以拒绝为准',()=>{
  for (const receipt of [{status:403,code:0},{ok:true,msg:'send failed'},{code:0,status:false}]) {
    const {instance,logs} = setup([],{wx:r=>r(200,receipt)})
    instance.testOnce()
    assert.match(logs.join(''),/主微信 已拒绝/)
  }
})
