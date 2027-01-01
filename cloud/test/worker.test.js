import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { randomBytes, createHmac } from 'node:crypto'
import worker from '../src/index.js'

function fixture({heartbeat = true} = {}) {
  const db = new DatabaseSync(':memory:')
  db.exec(readFileSync(new URL('../migrations/0001_init.sql', import.meta.url), 'utf8'))
  db.exec(readFileSync(new URL('../migrations/0002_delivery.sql', import.meta.url), 'utf8'))
  db.exec(readFileSync(new URL('../migrations/0003_password.sql', import.meta.url), 'utf8'))
  if (heartbeat) db.exec(readFileSync(new URL('../migrations/0004_heartbeat.sql', import.meta.url), 'utf8'))
  const env = {
    ADMIN_PASSWORD: randomBytes(32).toString('base64url'),
    DATA_KEY: randomBytes(32).toString('base64url'),
    DB: {
      prepare(sql) {
        const stmt = db.prepare(sql)
        return { bind(...p) {
          return {
            first: () => stmt.get(...p) || null,
            all: () => ({results: stmt.all(...p)}),
            run: () => ({meta: stmt.run(...p)})
          }
        }}
      },
      batch(statements) {
        db.exec('BEGIN')
        try {
          const out = statements.map(s => s.run())
          db.exec('COMMIT')
          return out
        } catch (error) { db.exec('ROLLBACK'); throw error }
      }
    }
  }
  const origin = 'https://test.example'
  let cookie = ''
  async function req(path, body, headers = {}) {
    const request = new Request(origin + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { origin, cookie, 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body)
    })
    const r = await worker.fetch(request, env)
    const token = r.headers.get('set-cookie')
    if (token) cookie = token.split(';')[0]
    return r
  }
  async function login() {
    const r = await req('/api/login', {password:env.ADMIN_PASSWORD})
    assert.equal(r.status, 200)
    assert.match(r.headers.get('Set-Cookie'),/HttpOnly.*Secure|Secure.*HttpOnly/)
  }
  return { env, req, login }
}

test('私有后台只允许已登录管理员读取，同源写入，退出后拒绝访问', async () => {
  const {req, login} = fixture()
  assert.equal((await req('/api/status')).status,401)
  assert.equal((await req('/api/login',{password:'guess'})).status,401)
  await login()
  const r = await req('/api/status')
  assert.equal(r.status,200)
  assert.equal((await r.json()).interval,3)
  assert.equal((await req('/api/config',{interval:1},{origin:'https://evil.example'})).status,403)
  assert.equal((await req('/api/logout',{})).status,200)
  assert.equal((await req('/api/status')).status,401)
})

const healthNonce = '0123456789abcdef'.repeat(2)
const healthPath = '/api/health?nonce=' + healthNonce
const syncPath = '/api/watchdog/wechat'
function syncRequest(env, token, key=env.WATCHDOG_SYNC_KEY) {
  const nonce = randomBytes(16).toString('hex')
  const proof = createHmac('sha256',key).update('wechat:v1:'+nonce+':'+token).digest('base64url')
  const payload = {nonce,proof}
  const headers = {'Content-Type':'application/json',Authorization:'Bearer '+key}
  return {nonce,payload,headers,run:()=>worker.fetch(new Request('https://test.example'+syncPath,{
    method:'POST',headers,body:JSON.stringify(payload)
  }),env)}
}

test('微信同步必须单独鉴权，只允许固定的 POST，请求与响应不带其他凭据',async () => {
  const {env,req,login} = fixture()
  await login()
  const key = randomBytes(32).toString('base64url')
  const {payload,headers} = syncRequest(env,'',key)
  assert.equal((await req(syncPath,payload,headers)).status,404)
  env.WATCHDOG_SYNC_KEY=key
  assert.equal((await req(syncPath,payload)).status,401)
  assert.equal((await req(syncPath,payload,{Authorization:'Bearer '+env.ADMIN_PASSWORD})).status,401)
  assert.equal((await req(syncPath,undefined,headers)).status,405)
  assert.equal((await req(syncPath+'?key=x',payload,headers)).status,400)
  for (const patch of [{nonce:'a'},{proof:'bad'},{other:'wechat'}])
    assert.equal((await req(syncPath,{...payload,...patch},headers)).status,400)
  const fresh = syncRequest(env,'old')
  const res = await fresh.run()
  assert.equal(res.status,200)
  assert.equal(res.headers.get('Cache-Control'),'no-store')
  assert.deepEqual(await res.json(),{state:'keep',nonce:fresh.nonce})
  assert.equal((await req('/api/status',undefined,{cookie:'',...headers})).status,401)
})
async function expectHeartbeat(req, watchdog) {
  const response = await req(healthPath)
  assert.equal(response.status,watchdog === 'ok' ? 200 : 503)
  assert.equal(response.headers.get('Cache-Control'),'no-store')
  assert.deepEqual(await response.json(),{watchdog,nonce:healthNonce})
}

test('匿名心跳探测仅接受单个 32 位小写十六进制 nonce，首次调度前只返回过期标记', async () => {
  const {req} = fixture()
  await expectHeartbeat(req,'stale')
  for (const path of ['/api/health',healthPath.slice(0,-1),healthPath+'0','/api/health?nonce='+healthNonce.toUpperCase(),
    healthPath.slice(0,-1)+'g',healthPath+'&nonce='+healthNonce,healthPath+'&extra=1']) {
    assert.equal((await req(path)).status,400)
  }
  assert.equal((await req(healthPath,{})).ok,false)
})

test('定时调度按触发时间续期，不受任务间隔或旧事件重放影响，手动检查不能伪造心跳', async t => {
  const now = Date.parse('2026-01-01T00:00:00Z')
  t.mock.timers.enable({apis:['Date'],now})
  const {req,env,login} = fixture()
  await login()
  await req('/api/config',{interval:60})
  await worker.scheduled({scheduledTime:now-60000},env)
  await expectHeartbeat(req,'ok')
  t.mock.timers.tick(9*60000)
  await expectHeartbeat(req,'ok')
  t.mock.timers.tick(1)
  await expectHeartbeat(req,'stale')
  assert.equal((await req('/api/check',{})).status,200)
  await expectHeartbeat(req,'stale')
  await worker.scheduled({},env)
  await worker.scheduled({scheduledTime:now-60000},env)
  await expectHeartbeat(req,'ok')
})

test('旧库缺少心跳表不影响原监控，探测错误不冒充过期心跳', async () => {
  const {req,env,login} = fixture({heartbeat:false})
  const unavailable = await req(healthPath)
  assert.equal(unavailable.status,503)
  assert.doesNotMatch(await unavailable.text(),/stale|heartbeat|SQLITE/)
  simulate(env)
  await login()
  await req('/api/config',{members:targets.members,secrets:keys})
  await worker.scheduled({},env)
  const status = await (await req('/api/status')).json()
  assert.equal(status.members.baseline,true)
})

test('原监控提交失败不会写入成功心跳', async () => {
  const {req,env} = fixture()
  env.DB.batch = () => { throw new Error('模拟监控提交失败') }
  await assert.rejects(worker.scheduled({},env),/模拟监控提交失败/)
  await expectHeartbeat(req,'stale')
})

const targets = {
  members:{enabled:true,target:'UUMOabcdefghijklmnopqrstuv'},
  comment:{enabled:true,target:'https://www.youtube.com/watch?v=example0001&lc=UgExampleComment.123'}
}
const keys = {apiKey:'AIza' + 'b'.repeat(35), clientId:'111.apps.googleusercontent.com',clientSecret:'example-oauth-client',wechatKey:'demo_WX-123',emailKey:'demo-key=email'}
const channels = {wechat:{enabled:true},email:{enabled:true}}
test('微信同步只反映最新主微信，旧确认无效，暂停不撤销，清空不删除外部值',async()=>{
  const {env,req,login}=fixture()
  await login()
  const save=async patch=>(await (await req('/api/config',patch)).json()).wechat
  const sync=async token=>(await syncRequest(env,token).run()).json()
  const get=async()=>(await (await req('/api/status')).json()).wechat
  assert.equal((await save({secrets:keys,...channels})).sync,undefined)
  env.WATCHDOG_SYNC_KEY=randomBytes(32).toString('base64url')
  assert.equal((await sync(keys.wechatKey)).state,'current')
  const before=await get()
  assert.equal(before.sync.state,'confirmed')
  assert.deepEqual((await save({wechat:{enabled:false}})).sync,before.sync)
  assert.deepEqual((await save({secrets:{emailKey:'other_mail'}})).sync,before.sync)
  await save({secrets:{wechatKey:'next_token'}})
  const late=syncRequest(env,'next_token')
  const changed=await save({secrets:{wechatKey:'newest_token'}})
  assert.equal(changed.sync.state,'pending')
  assert.equal(changed.sync.confirmedAt,null)
  assert.deepEqual(await (await late.run()).json(),{state:'replace',nonce:late.nonce,token:'newest_token'})
  assert.equal((await get()).sync.state,'pending')
  assert.equal((await sync('newest_token')).state,'current')
  assert.equal((await get()).sync.state,'confirmed')
  assert.equal((await get()).enabled,false)
  assert.equal((await save({secrets:{wechatKey:''}})).sync.state,'empty')
  const empty=await sync('newest_token')
  assert.deepEqual(empty,{nonce:empty.nonce,state:'keep'})
})
test('微信同步只在值不同时返回主微信，持久化确认后才显示同步完成，确认不改业务状态',async()=>{
  const {env,req,login}=fixture()
  env.WATCHDOG_SYNC_KEY=randomBytes(32).toString('base64url')
  await login()
  const before=await (await req('/api/config',{secrets:keys,...channels})).json()
  assert.equal(before.wechat.sync?.state,'pending')
  assert.ok(Date.parse(before.wechat.sync.changedAt))
  assert.equal(before.wechat.sync.confirmedAt,null)
  const fetchKey=syncRequest(env,'legacy')
  const res=await fetchKey.run()
  assert.equal(res.headers.get('Cache-Control'),'no-store')
  assert.deepEqual(await res.json(),{nonce:fetchKey.nonce,state:'replace',token:keys.wechatKey})
  const status=async()=> (await req('/api/status')).json()
  assert.deepEqual(await status(),before)
  const ack=syncRequest(env,keys.wechatKey)
  assert.deepEqual(await (await ack.run()).json(),{nonce:ack.nonce,state:'current'})
  const after=await status()
  const sync=after.wechat.sync
  assert.equal(sync.state,'confirmed')
  assert.ok(Date.parse(sync.confirmedAt))
  before.wechat.sync=sync
  assert.deepEqual(after,before)
  assert.ok(!JSON.stringify(after).includes(env.WATCHDOG_SYNC_KEY))
  for(const value of Object.values(keys))assert.ok(!JSON.stringify(after).includes(value))
  await syncRequest(env,keys.wechatKey).run()
  assert.deepEqual(await status(),after)
})
test('登录后保存目标和密钥，只显示配置状态，非法配置不覆盖原设置',async () => {
  const {login,req} = fixture()
  await login()
  const r = await req('/api/config',{...targets, ...channels, interval:5, secrets:keys})
  assert.equal(r.status,200)
  const s = await r.json()
  for (const key of Object.values(keys)) assert.ok(!JSON.stringify(s).includes(key))
  assert.equal(s.members.ready,true)
  assert.equal(s.comment.ready,false)
  assert.equal(s.google.redirectUri,'https://test.example/api/oauth/callback')
  assert.equal(s.email.enabled,true)
  assert.equal((await req('/api/config',{members:{target:'https://example.org/'},interval:4})).status,400)
  assert.equal((await (await req('/api/status')).json()).interval,5)
  const cleared = await (await req('/api/config',{secrets:{emailKey:''}})).json()
  assert.equal(cleared.email.enabled,false)
  assert.equal(cleared.wechat.enabled,true)
})

async function connect(req) {
  const start = await req('/api/connect',{})
  assert.equal(start.status,200)
  const url = new URL((await start.json()).url)
  assert.equal(url.origin,'https://accounts.google.com')
  assert.equal(url.searchParams.get('access_type'),'offline')
  assert.equal(url.searchParams.get('scope'),'https://www.googleapis.com/auth/youtube.force-ssl')
  assert.ok(!url.href.includes(keys.clientSecret))
  const callback = '/api/oauth/callback?code=only-test&state='+url.searchParams.get('state')
  const res = await req(callback)
  assert.match(res.headers.get('location'),/auth=ok$/)
  return callback
}
const token = () => Response.json({access_token:'mock-access',refresh_token:'mock-refresh',expires_in:3600})
test('会员 OAuth 一次性回调、拒绝错误 state、断开撤权后仍能单独检查列表',async () => {
  const {req,env,login} = fixture()
  const calls = []
  env.fetcher = async (url,options) => { calls.push(url); return token() }
  await login()
  await req('/api/config',{...targets,secrets:keys})
  const invalid = await req('/api/oauth/callback?code=bad&state=wrong')
  assert.match(invalid.headers.get('location') || '',/auth=failed$/)
  assert.equal(calls.length,0)
  const callback = await connect(req)
  assert.match((await req(callback)).headers.get('location'),/auth=failed$/)
  assert.deepEqual(calls,['https://oauth2.googleapis.com/token'])
  const s = await (await req('/api/status')).json()
  assert.equal(s.comment.ready,true)
  assert.ok(!JSON.stringify(s).includes('mock-'))
  const after = await (await req('/api/disconnect',{})).json()
  assert.equal(after.comment.ready,false)
  assert.equal(after.members.ready,true)
  assert.equal(calls.at(-1),'https://oauth2.googleapis.com/revoke')
})

const owner = 'UCabcdefghijklmnopqrstuv'
function simulate(env) {
  const state = {ids:['example0001'],text:'原文内容',wechat:0,email:0,lists:0,comments:0,refresh:0}
  env.fetcher = async (url,options) => {
    if (url.endsWith('/token')) {
      if (options.body.includes('refresh_token')) state.refresh++
      return token()
    }
    if (url.includes('/playlistItems?')) {
      state.lists++
      return Response.json({items:state.ids.map((videoId,position) => ({
        contentDetails:{videoId},snippet:{title:state.titles?.[videoId] ?? '示例'+videoId,position,videoOwnerChannelId:owner}
      }))})
    }
    if (url.includes('/videos?')) return Response.json({items:[]})
    if (url.includes('/commentThreads?')) {
      if (state.threadsFailed) return new Response('',{status:503})
      const videoId = new URL(url).searchParams.get('videoId')
      state.threadVideo = videoId
      const comment = (id,textDisplay,author=owner) => ({
        id,snippet:{videoId,channelId:owner,authorChannelId:{value:author},textDisplay}
      })
      const thread = topLevelComment => ({snippet:{videoId,channelId:owner,topLevelComment}})
      const viewer = thread(comment('UgViewer0001','观众'+state.lists,'UC'+'x'.repeat(22)))
      viewer.replies = {comments:[comment('UgReply00001','博主的楼中楼'+state.lists)]}
      return Response.json({items:[viewer,...Object.entries(state.posts).map(([id,text])=>thread(comment(id,text)))]})
    }
    if (url.includes('/comments?')) {
      state.comments++
      if (state.comments === 2) return new Response('',{status:401})
      return Response.json({items:state.text ? [{id:'UgExampleComment.123',snippet:{textDisplay:state.text}}] : []})
    }
    state.requests ??= []
    if (url.startsWith('https://wx.xtuis.cn/')) {
      const form = new URLSearchParams(options.body)
      state.requests.push({channel:'wechat',title:form.get('text'),body:form.get('desp')})
      state.wechat++
      if (state.wechat === 1) return new Response('',{status:503})
      return new Response('success')
    }
    if (url.startsWith('https://api.xtuis.com/')) {
      const {subject,body} = JSON.parse(options.body)
      state.requests.push({channel:'email',title:subject,body})
      state.email++
      return Response.json({success:true})
    }
    throw Error('unknown test request')
  }
  return state
}

const latest = {comment:{mode:'latest',enabled:true}}

test('自动模式按定时器从空基准开始，列表失败不读旧视频，会员令牌续期后双通道收到博主新增评论正文', async t => {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-01-01T00:00:00Z')})
  const {req,env,login} = fixture()
  const state = simulate(env)
  state.posts = {}
  state.wechat = 1 // skip the fixture's simulated first delivery failure
  await login()
  await req('/api/config',{members:targets.members,secrets:keys,...channels})
  await connect(req)
  assert.equal((await req('/api/config',latest)).status,200)
  const scheduled = async () => {
    t.mock.timers.tick(180000)
    await worker.scheduled({},env)
    return (await req('/api/status')).json()
  }
  await scheduled()
  const normal = env.fetcher
  let blocked = true, reads = 0
  env.fetcher = async (url,options) => {
    if (blocked && url.includes('/playlistItems?')) return new Response('',{status:503})
    if (url.includes('/commentThreads?') && ++reads === 1) return new Response('',{status:401})
    return normal(url,options)
  }
  state.posts = {UgOwner00008:'今晚八点开始直播'}
  const failed = await scheduled()
  assert.ok(failed.comment.error)
  assert.equal(reads,0)
  assert.deepEqual(failed.events,[])
  blocked = false
  const recovered = await scheduled()
  assert.equal(state.refresh,1)
  assert.equal(recovered.events.length,1)
  assert.equal(recovered.events[0].kind,'comment')
  assert.equal(recovered.events[0].wechat,'已受理')
  assert.equal(recovered.events[0].email,'已受理')
  await scheduled()
  assert.equal(state.requests.length,2)
  assert.match(recovered.events[0].url,/lc=UgOwner00008/)
  for (const {title,body} of state.requests) {
    assert.equal(title,'【博主新增评论】今晚八点开始直播')
    assert.equal(body,'【博主新增评论】\n今晚八点开始直播')
    assert.doesNotMatch(title,/youtube\.com|观众|楼中楼|置顶/)
  }
  state.posts.UgOwner00008 = '改到明早九点，进度 50% + 答疑 & 复盘'
  await scheduled()
  assert.equal(state.requests.length,4)
  for (const {title,body} of state.requests.slice(2)) {
    assert.match(title,/^【博主修改评论】今晚八点开始直播 → 改到明早九点/)
    assert.equal(body,'【博主修改评论】\n1 处改动\n• 今晚八点开始直播 → 改到明早九点，进度 50% + 答疑 & 复盘\n\n修改前\n【今晚八点开始直播】\n\n修改后\n【改到明早九点，进度 50% + 答疑 & 复盘】')
  }
  state.posts = {}
  await scheduled()
  state.threadsFailed = true
  await scheduled()
  state.threadsFailed = false
  await scheduled()
  assert.equal(state.requests.length,4)
  await scheduled()
  await scheduled()
  assert.equal(state.requests.length,6)
  for (const {title,body} of state.requests.slice(4)) {
    assert.match(title,/^【评论不可见】改到明早九点/)
    assert.match(body,/^【评论不可见】\n.*\n\n上次正文\n改到明早九点/)
    assert.doesNotMatch(body,/youtube\.com|取消置顶/)
  }
})
test('自动跟随切换失败保留指定评论，成功静默建基准，切回后继续监控原链接', async () => {
  const {req,env,login} = fixture()
  const state = simulate(env)
  state.posts = {UgOwner00001:'甲',UgOwner00002:'乙'}
  await login()
  await req('/api/config',{...targets,secrets:keys})
  await connect(req)
  const check = async () => (await req('/api/check',{})).json()
  const before = await check()
  state.threadsFailed = true
  assert.equal((await req('/api/config',latest)).ok,false)
  assert.deepEqual(await (await req('/api/status')).json(),before)
  state.threadsFailed = false
  const switched = await req('/api/config',latest)
  assert.equal(switched.status,200)
  const s = await switched.json()
  assert.equal(s.comment.mode,'latest')
  assert.equal(s.comment.videoUrl,'https://www.youtube.com/watch?v=example0001')
  assert.equal(s.comment.target,targets.comment.target)
  assert.equal(s.comment.authorCount,2)
  assert.equal(s.comment.baseline,true)
  assert.deepEqual(s.events,[])
  const fixed = await (await req('/api/config',{comment:{mode:'fixed'}})).json()
  assert.equal(fixed.comment.mode,'fixed')
  assert.equal(fixed.comment.target,targets.comment.target)
  assert.deepEqual((await check()).events,[])
  state.text = '指定评论修改'
  assert.equal((await check()).events[0].url,targets.comment.target)
})

test('启用自动跟随时续期被拒绝，保留原配置和基准，并如实记录授权失效', async t => {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-01-01T00:00:00Z')})
  const {req,env,login} = fixture()
  simulate(env)
  await login()
  await req('/api/config',{...targets,secrets:keys,...channels})
  await connect(req)
  const before = await (await req('/api/check',{})).json()
  assert.equal(before.comment.baseline,true)
  t.mock.timers.tick(3600000)
  const fetcher = env.fetcher
  env.fetcher = (url,options) => url.endsWith('/token')
    ? Response.json({error:'invalid_grant'},{status:400}) : fetcher(url,options)
  const response = await req('/api/config',{...latest,interval:9,email:{enabled:false}})
  assert.equal(response.status,400)
  assert.match((await response.json()).error,/授权已失效/)
  const after = await (await req('/api/status')).json()
  assert.equal(after.google.connected,false)
  assert.equal(after.google.expired,true)
  assert.equal(after.interval,before.interval)
  assert.deepEqual(after.email,before.email)
  assert.equal(after.comment.mode,'fixed')
  assert.equal(after.comment.baseline,true)
  assert.equal(after.events.filter(e=>e.kind==='alert').length,1)
  t.mock.timers.tick(7*86400000)
  await worker.scheduled({},env)
  await login()
  const cleaned = await (await req('/api/status')).json()
  assert.equal(cleaned.comment.baseline,false)
  assert.equal(cleaned.members.baseline,true)
})

test('自动跟随共用本轮列表，只报博主全部一级评论新增和修改，失败恢复不重复', async () => {
  const {req,env,login} = fixture()
  const state = simulate(env)
  state.posts = {UgOwner00001:'甲',UgOwner00002:'乙'}
  await login()
  await req('/api/config',{members:targets.members,secrets:keys})
  await connect(req)
  const check = async () => (await req('/api/check',{})).json()
  await check()
  assert.equal((await req('/api/config',latest)).status,200)
  const lists = state.lists
  state.posts = {UgOwner00003:'丙',UgOwner00002:'乙改',UgOwner00001:'甲'}
  const changed = await check()
  assert.equal(state.lists,lists+1)
  assert.equal(changed.comment.authorCount,3)
  assert.equal(changed.events.length,2)
  const urls = s => s.events.filter(e => e.kind==='comment').map(e => e.url).sort()
  const link = (n,id) => 'https://www.youtube.com/watch?v=example000'+n+'&lc=UgOwner0000'+id
  assert.deepEqual(urls(changed),[link(1,2),link(1,3)])
  state.threadsFailed = true
  assert.ok((await check()).comment.error)
  state.threadsFailed = false
  assert.deepEqual(urls(await check()),urls(changed))
  state.ids.unshift('example0002')
  state.posts = {UgOwner00004:'新视频已有留言'}
  const next = await check()
  assert.equal(state.threadVideo,'example0002')
  assert.deepEqual(urls(next),[link(1,2),link(1,3),link(2,4)])
  assert.equal(next.events.filter(e => e.kind==='members').length,1)
  const paused = await (await req('/api/config',{members:{enabled:false}})).json()
  assert.equal(paused.members.enabled,false)
  state.ids.unshift('example0003')
  state.posts = {}
  const empty = await check()
  assert.equal(empty.comment.videoUrl,'https://www.youtube.com/watch?v=example0003')
  assert.equal(empty.comment.authorCount,0)
  assert.deepEqual(empty.events,next.events)
  state.posts = {UgOwner00005:'稍后发布的首条留言'}
  assert.deepEqual(urls(await check()),[...urls(next),link(3,5)])
  const disconnected = await (await req('/api/disconnect',{})).json()
  assert.equal(disconnected.comment.mode,'latest')
  assert.equal(disconnected.comment.ready,false)
})

test('定时建立基准，401 刷新一次，双通道收到修改对比和会员视频标题，部分失败独立重试',async t => {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-01-01T00:00:00Z')})
  const {req,env,login} = fixture()
  const state = simulate(env)
  await login()
  await req('/api/config',{...targets,...channels,secrets:keys})
  await connect(req)
  const tick = async () => {
    await worker.scheduled({},env)
    return (await req('/api/status')).json()
  }
  let s = await tick()
  assert.equal(s.events.length,0)
  assert.ok(s.members.baseline && s.comment.baseline)
  state.text = '会员新正文'
  const videoTitle = '会员直播回放 🎬 | 年终总结 & 新年计划，附加长版问答、下期预告和完整学习资料清单'
  state.titles = {example0002:videoTitle}
  state.ids.unshift('example0002')
  await tick()
  assert.equal(state.lists,1)
  t.mock.timers.tick(180000)
  s = await tick()
  assert.equal(s.events.length,2)
  assert.equal(state.refresh,1)
  assert.equal(state.wechat,2)
  assert.equal(state.email,2)
  assert.ok(s.events.every(e => e.email === '已受理'))
  assert.ok(s.events.some(e => e.wechat === '待重试'))
  assert.ok(s.events.find(e => e.kind === 'comment').body.includes(state.text))
  for (const channel of ['wechat','email']) {
    const messages = state.requests.filter(r => r.channel === channel)
    const video = messages.find(r => r.body === '【会员新视频】\n'+videoTitle)
    const edit = messages.find(r => r.body === '【指定评论修改】\n1 处改动\n• 原文内容 → 会员新正文\n\n修改前\n【原文内容】\n\n修改后\n【会员新正文】')
    assert.ok(video,'应收到完整的会员视频标题')
    assert.ok(edit,'应收到指定评论修改前后的正文')
    assert.match(video.title, /^【会员新视频】会员直播回放 🎬.*…$/)
    assert.equal(edit.title, '【指定评论修改】原文内容 → 会员新正文')
    assert.doesNotMatch(JSON.stringify(messages),/youtube\.com/)
  }
  t.mock.timers.tick(60000)
  s = await tick()
  assert.equal(state.wechat,3)
  assert.equal(state.email,2)
  assert.deepEqual(state.requests.at(-1),state.requests.find(r => r.channel === 'wechat'))
  assert.ok(s.events.every(e => e.wechat === '已受理'))
  assert.equal(state.lists,2)
  t.mock.timers.tick(180000)
  assert.equal((await tick()).events.length,2)
})
test('立即检查、并发互斥、空响应不丢失基准、暂停任务清基准', async () => {
  const {req,env,login} = fixture()
  const state = simulate(env)
  await login()
  await req('/api/config',{...targets,secrets:keys})
  await connect(req)
  const check = async () => (await req('/api/check',{})).json()
  assert.ok((await check()).comment.baseline)
  state.text = ''
  state.comments++
  const pending = await check()
  assert.match(pending.comment.summary,/下次检查将再次确认/)
  assert.equal(pending.comment.baseline,true)
  assert.equal(pending.events.length,0)
  state.text = '修改'
  const results = await Promise.all([check(),check()])
  assert.ok(results.some(s => s.error || s.events.length === 1))
  const s = await (await req('/api/status')).json()
  assert.equal(s.events.length,1)
  assert.match(s.events[0].body,/原文内容/)
  assert.equal(s.events[0].email,'未开启')
  assert.equal((await (await req('/api/config',{comment:{enabled:false}})).json()).comment.baseline,false)
  assert.equal((await (await req('/api/disconnect',{})).json()).events.length,0)
})

test('超过 20 条博主评论同时消失时保留基准并持续累计异常',async () => {
  const {req,env,login} = fixture()
  const state = simulate(env)
  state.posts = Object.fromEntries(Array.from({length:21},(_,i) => ['UgOwner0000'+i,'公告']))
  await login()
  await req('/api/config',{members:targets.members,secrets:keys})
  await connect(req)
  await req('/api/config',latest)
  state.posts = {}
  const check = async () => (await req('/api/check',{})).json()
  for (let i=0;i<4;i++) await check()
  const result = await check()
  assert.equal(result.events.length,1)
  assert.equal(result.events[0].kind,'alert')
  assert.match(result.comment.error,/超过 20 条/)
})

test('两种评论模式的不可见确认都需要在共用授权恢复后重新计数',async t => {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-01-01T00:00:00Z')})
  for (const mode of ['latest','fixed']) {
    const {req,env,login} = fixture()
    const state = simulate(env)
    state.posts = {UgOwner00001:'公告'}
    await login()
    await req('/api/config',{...targets,secrets:{...keys,apiKey:''}})
    await connect(req)
    const check = async () => (await req('/api/check',{})).json()
    if (mode === 'latest') await req('/api/config',latest)
    else await check()
    state.posts = {}
    state.text = ''
    await check()
    t.mock.timers.tick(3600000)
    const normal = env.fetcher
    env.fetcher = (url,opts) => url.endsWith('/token')
      ? Response.json({error:'invalid_grant'},{status:400}) : normal(url,opts)
    assert.ok((await check()).google.expired)
    env.fetcher = normal
    await connect(req)
    const invisible = async () => (await check()).events.filter(e => e.title === '评论不可见')
    assert.equal((await invisible()).length,0,mode)
    assert.equal((await invisible()).length,1,mode)
  }
})

test('指定评论连续两次不可见只提醒一次，失败中断确认，恢复后仍用上次正文比对', async () => {
  const {req,env,login} = fixture()
  const state = simulate(env)
  state.wechat = 1
  await login()
  await req('/api/config',{...targets,secrets:keys,...channels})
  await connect(req)
  const check = async () => (await req('/api/check',{})).json()
  const original = await check()
  const normal = env.fetcher
  let reason = 'videoNotFound'
  env.fetcher = (url,options) => url.includes('/comments?')
    ? Response.json({error:{errors:[{reason}]}},{status:404}) : normal(url,options)
  assert.equal((await check()).comment.failures,1)
  reason = 'commentNotFound'
  assert.deepEqual((await check()).events,[])
  reason = 'videoNotFound'
  assert.deepEqual((await check()).events,[])
  reason = 'commentNotFound'
  assert.deepEqual((await check()).events,[])
  env.fetcher = normal
  state.text = ''
  const unavailable = await check()
  assert.equal(unavailable.comment.successAt,original.comment.successAt)
  assert.equal(unavailable.events.length,1)
  assert.equal(unavailable.events[0].title,'评论不可见')
  for (let i=0;i<3;i++) assert.equal((await check()).events.length,1)
  assert.equal(state.requests.length,2)
  for (const {title,body} of state.requests) {
    assert.equal(title,'【评论不可见】原文内容')
    assert.match(body,/上次正文\n原文内容$/)
  }
  state.text = '重新可见后修改'
  const restored = await check()
  assert.equal(restored.events.length,2)
  assert.match(restored.events[0].body,/修改前\n【原文内容】\n\n修改后\n【重新可见后修改】/)
  assert.equal(restored.comment.error,'')
})

test('会员刷新失效不影响独立密钥的上新和待投递事件，同一客户端重连不漏报',async t => {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-01-01T00:00:00Z')})
  const {req,env,login} = fixture()
  const state = simulate(env)
  const fetcher = env.fetcher
  await login()
  await req('/api/config',{...targets,secrets:keys,...channels})
  const check = async () => (await req('/api/check',{})).json()
  assert.equal((await check()).members.baseline,true)
  await connect(req)
  state.ids.unshift('example0002')
  assert.equal((await check()).events.length,1)
  state.ids.unshift('example0003')
  state.text = '重连后识别修改'
  env.fetcher = async (url,options) => url.endsWith('/token') ?
    Response.json({error:'invalid_grant'},{status:400}) : fetcher(url,options)
  const expired = await check()
  assert.equal(expired.google.connected,false)
  assert.equal(expired.events.filter(e=>e.kind==='members').length,2)
  assert.equal(expired.events.filter(e=>e.kind==='alert').length,1)
  assert.equal(expired.events.length,3)
  assert.equal(expired.members.baseline,true)
  assert.equal(expired.comment.baseline,true)
  env.fetcher = fetcher
  await connect(req)
  t.mock.timers.tick(60000)
  const restored = await check()
  const normal = restored.events.filter(e=>e.kind!=='alert')
  assert.equal(normal.length,3)
  assert.equal(normal.filter(e=>e.wechat === '已受理').length,3)
  assert.ok(normal.find(e=>e.kind==='comment').body.includes(state.text))
  assert.equal(restored.events.filter(e=>e.kind==='alert').length,1)
})

test('切换到独立密钥后，授权失效满六天只清理从未由密钥读取过的会员视频', async t => {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-01-01T00:00:00Z')})
  const {req,env,login} = fixture()
  const state = simulate(env)
  const fetcher = env.fetcher
  const check = async () => (await req('/api/check',{})).json()
  const videos = s => s.events.filter(e => e.kind === 'members').map(e => e.url.split('v=')[1])
  await login()
  await req('/api/config',{members:targets.members,secrets:{...keys,apiKey:''}})
  await connect(req)
  state.ids = ['example0001','example0002']
  assert.ok((await check()).members.baseline)
  t.mock.timers.tick(3600000)
  env.fetcher = async (url,options) => url.endsWith('/token')
    ? Response.json({error:'invalid_grant'},{status:400}) : fetcher(url,options)
  assert.ok((await check()).google.expired)
  await req('/api/config',{secrets:{apiKey:keys.apiKey}})
  state.ids = []
  assert.ok((await check()).members.error)
  state.ids = ['example0003','example0001']
  assert.deepEqual(videos(await check()),['example0003'])
  t.mock.timers.tick(6 * 86400000)
  state.ids = ['example0002']
  await worker.scheduled({},env)
  await login()
  const cleaned = await (await req('/api/status')).json()
  assert.match(cleaned.members.error,/无交集/)
  assert.ok(cleaned.members.baseline)
  state.ids = ['example0004','example0001']
  assert.deepEqual(videos(await check()),['example0004','example0003'])
})

test('两项共用 Google 授权时失效立即合并告警，重连取消旧重试，再次失效重新提醒，主动断开不报', async t => {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-01-01T00:00:00Z')})
  const {req,env,login} = fixture()
  const state = simulate(env)
  const fetcher = env.fetcher
  let expired = false
  env.fetcher = async (url,options) => {
    if (url.endsWith('/revoke')) return new Response('')
    if (expired && url.endsWith('/token') && options.body.includes('grant_type=refresh_token'))
      return Response.json({error:'invalid_grant'},{status:400})
    return fetcher(url,options)
  }
  await login()
  await req('/api/config',{...targets,...channels,secrets:{...keys,apiKey:''}})
  await connect(req)
  const check = async () => (await req('/api/check',{})).json()
  const initial = await check()
  assert.ok(initial.members.baseline && initial.comment.baseline)
  expired = true
  t.mock.timers.tick(3600000)
  const lost = await check()
  assert.equal(lost.events.length,1)
  const [alert] = lost.events
  assert.equal(alert.kind,'alert')
  assert.match(alert.title,/Google/)
  assert.equal(alert.wechat,'待重试')
  assert.equal(alert.email,'已受理')
  assert.equal((await check()).events.length,1)
  expired = false
  await connect(req)
  t.mock.timers.tick(60000)
  const restored = await check()
  assert.equal(restored.events[0].wechat,'已取消')
  assert.equal(state.wechat,1)
  assert.equal(state.email,1)
  expired = true
  t.mock.timers.tick(3600000)
  const again = await check()
  assert.equal(again.events.filter(e=>e.kind==='alert').length,2)
  assert.equal(state.wechat,2)
  assert.equal(state.email,2)
  expired = false
  await connect(req)
  assert.equal((await req('/api/disconnect',{})).status,200)
  assert.deepEqual((await check()).events,[])
  assert.equal(state.wechat,2)
  assert.equal(state.email,2)
})

test('复存同一主微信密钥保留重试，更换密钥后不向新接收端转发积压', async t => {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-01-01T00:00:00Z')})
  const {req,env,login} = fixture()
  const state = simulate(env)
  await login()
  await req('/api/config',{...targets,secrets:keys,...channels})
  await req('/api/check',{})
  state.ids.unshift('example0002')
  await req('/api/check',{})
  const save = async wechatKey => (await req('/api/config',{secrets:{wechatKey}})).json()
  assert.equal((await save(keys.wechatKey)).events[0].wechat,'待重试')
  assert.equal((await save('demo_otherkey')).events[0].wechat,'已取消')
  t.mock.timers.tick(180000)
  await worker.scheduled({},env)
  assert.equal(state.wechat,1)
  assert.equal(state.email,1)
})

const testPush = channel => ({channel,requestId:crypto.randomUUID()})
test('测试推送只允许同源管理员测试已配置且启用的单个主接收端', async () => {
  const {req,env,login} = fixture()
  const denied = async (body,headers) => assert.equal((await req('/api/test-push',body,headers)).ok,false)
  const calls = []
  env.fetcher = async (url,init) => {
    calls.push({url,init})
    return new Response(url.startsWith('https://api.xtuis.com/') ? 'success' : 'unknown ' + keys.wechatKey)
  }
  await login()
  await denied(testPush('email'))
  await req('/api/config',{secrets:keys})
  await denied(testPush('email'))
  await req('/api/config',channels)
  await denied(testPush('email'),{cookie:''})
  await denied(testPush('email'),{origin:'https://other.example'})
  await denied(testPush('both'))
  await denied({...testPush('email'),body:'自定义内容'})
  await denied({channel:'email'})
  assert.equal(calls.length,0)
  const response = await req('/api/test-push',testPush('email'))
  assert.equal(response.status,200)
  const result = await response.json()
  assert.equal(result.ok,true)
  assert.match(result.message,/\S/)
  assert.equal(calls.length,1)
  assert.equal(calls[0].url,'https://api.xtuis.com/v1/message')
  assert.match(JSON.parse(calls[0].init.body).subject,/测试/)
  const unknown = await req('/api/test-push',testPush('wechat'))
  assert.equal(unknown.status,200)
  const receipt = await unknown.json()
  assert.equal(receipt.ok,false)
  assert.match(receipt.message,/\S/)
  assert.ok(!JSON.stringify(receipt).includes(keys.wechatKey))
  assert.equal(calls.length,2)
})

test('测试推送并发、重复点击、超时均不重发，不触发检查或派发已到期的真实提醒', async t => {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-01-01T00:00:00Z')})
  const {req,env,login} = fixture()
  const state = simulate(env)
  await login()
  await req('/api/config',{...targets,secrets:keys,...channels})
  await req('/api/check',{})
  state.ids.unshift('example0002')
  const before = await (await req('/api/check',{})).json()
  assert.equal(before.events[0].wechat,'待重试')
  t.mock.timers.tick(60000)
  const calls = []
  const id = 'wx_20260102101010_0123456789abcdef'
  env.fetcher = async (url,init={}) => {
    calls.push({url,init})
    if (url.startsWith('https://wx.xtuis.cn/')) return Response.json({msg_id:id})
    throw new Error('timeout ' + keys.emailKey)
  }
  const send = body => req('/api/test-push',body)
  const wx = testPush('wechat')
  const pair = await Promise.all([send(wx),send(wx)])
  assert.equal(pair.filter(r => r.ok).length,1)
  assert.equal((await send(wx)).ok,false)
  assert.equal((await send(testPush('wechat'))).ok,false)
  const mail = testPush('email')
  const timeout = await send(mail)
  assert.equal((await send(mail)).ok,false)
  for (const [response,ok] of [[pair.find(r => r.ok),true],[timeout,false]]) {
    assert.equal(response.status,200)
    const data = await response.json()
    assert.equal(data.ok,ok)
    assert.match(data.message,/\S/)
    for (const secret of Object.values(keys)) assert.ok(!JSON.stringify(data).includes(secret))
    assert.equal(data.trackingId,ok ? id : undefined)
  }
  const posts = calls.filter(c => c.init.method === 'POST')
  assert.deepEqual(posts.map(c => c.url),['https://wx.xtuis.cn/'+keys.wechatKey+'.send','https://api.xtuis.com/v1/message'])
  assert.match(new URLSearchParams(posts[0].init.body).get('text'),/测试/)
  assert.deepEqual(calls.filter(c => c.init.method === 'GET').map(c => c.url),['https://msgstatus.xtuis.cn/status/'+id])
  assert.equal(calls.length,3)
  t.mock.timers.tick(61000)
  assert.equal((await send(wx)).ok,false)
  assert.equal(calls.length,3)
  assert.deepEqual(await (await req('/api/status')).json(),before)
})

test('初始口令改成自定义密码后其他设备须重新登录，初始口令不能直接登录，重置不清除设置',async () => {
  const {req,env} = fixture()
  const originPassword = env.ADMIN_PASSWORD
  const first = await req('/api/login',{password:originPassword})
  const oldCookie = first.headers.get('Set-Cookie').split(';')[0]
  await req('/api/config',{...targets,secrets:keys})
  const newPassword = 'cloud-test-passphrase-a'
  const salt = randomBytes(24).toString('hex')
  const {passwordProof} = await import('../public/password.js')
  const proof = await passwordProof(newPassword,salt)
  assert.notEqual(proof,newPassword)
  assert.equal((await req('/api/password',{currentPassword:'bad',newPassword:proof,salt})).status,400)
  assert.equal((await req('/api/password',{currentPassword:originPassword,newPassword:'short',salt})).status,400)
  const set = await req('/api/password',{currentPassword:originPassword,newPassword:proof,salt})
  assert.equal(set.status,200)
  assert.ok(!JSON.stringify(await set.json()).includes(proof))
  assert.equal((await req('/api/status')).status,200)
  assert.equal((await req('/api/status',undefined,{cookie:oldCookie})).status,401)
  await req('/api/logout',{})
  assert.equal((await req('/api/login',{password:originPassword})).status,401)
  assert.equal((await req('/api/login',{password:'wrong'})).status,401)
  assert.deepEqual(await (await req('/api/login-info')).json(),{salt})
  const signed = await req('/api/login',{password:await passwordProof(newPassword,salt)})
  assert.equal(signed.status,200)
  assert.equal((await req('/api/status')).status,200)
  const restoredSalt = randomBytes(24).toString('hex')
  const restore = {salt:restoredSalt,newPassword:await passwordProof('cloud-password-for-recovery',restoredSalt)}
  assert.equal((await req('/api/recover',{...restore,recoveryKey:'wrong'})).status,400)
  await req('/api/logout',{})
  assert.equal((await req('/api/recover',{...restore,recoveryKey:originPassword})).status,200)
  assert.equal((await (await req('/api/status')).json()).members.ready,true)
  assert.equal((await req('/api/status',undefined,{cookie:signed.headers.get('Set-Cookie').split(';')[0]})).status,401)
  await req('/api/logout',{})
  assert.equal((await req('/api/login',{password:proof})).status,401)
  assert.equal((await req('/api/login',{password:restore.newPassword})).status,200)
})

test('限制密码尝试频率，不能在未登录时改密或跨站发起恢复', async () => {
  const {req,env} = fixture()
  assert.equal((await req('/api/password',{})).status,401)
  assert.equal((await req('/api/recover',{}, {origin:'https://not.example'})).status,403)
  env.LOGIN_LIMIT = {limit:async () => ({success:false})}
  assert.equal((await req('/api/login',{password:env.ADMIN_PASSWORD})).status,429)
  assert.equal((await req('/api/recover',{})).status,429)
  assert.equal((await req('/api/status')).status,401)
})

test('授权失败能定位到具体环节，不在回调中暴露凭据、原始错误或一次性授权码',async () => {
  const {req,env,login} = fixture()
  await login()
  await req('/api/config',{...targets,secrets:keys})
  async function tryGrant(reply,reason) {
    env.fetcher = async () => reply
    const start = new URL((await (await req('/api/connect',{})).json()).url)
    const state = start.searchParams.get('state')
    const res = await req('/api/oauth/callback?code=test-sensitive-value&state='+state)
    assert.equal(res.headers.get('location'),'/?reason='+reason+'&auth=failed')
  }
  await tryGrant(Response.json({error:'invalid_client',error_description:'test-sensitive-value'},{status:401}),'invalid_client')
  await tryGrant(Response.json({error:'test-sensitive-value'},{status:403}),'token_http_403')
  await tryGrant(Response.json({access_token:'test',expires_in:3600}),'no_refresh')
  await tryGrant(Response.json({access_token:'test',refresh_token:'test',expires_in:3600,scope:'other'}),'scope')
  await tryGrant(new Response('private text',{status:503}),'token_http_503')
  env.fetcher = async () => token()
  await connect(req)
})

test('Cloudflare 兼容的手动重定向模式不跟随 Google 令牌端点跳转',async () => {
  const {req,env,login} = fixture()
  await login()
  await req('/api/config',{...targets,secrets:keys})
  const calls = []
  env.fetcher = async (url,init) => {
    calls.push({url,redirect:init.redirect})
    return new Response('',{status:307,headers:{location:'https://other.example/'}})
  }
  const start = new URL((await (await req('/api/connect',{})).json()).url)
  const r = await req('/api/oauth/callback?code=test-code&state='+start.searchParams.get('state'))
  assert.equal(r.headers.get('location'),'/?reason=token_http_307&auth=failed')
  assert.deepEqual(calls,[{url:'https://oauth2.googleapis.com/token',redirect:'manual'}])
})

test('异常提醒按任务累计三轮才发，合并同轮失败，持续故障不重发，恢复后重新计数', async t => {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-01-01T00:00:00Z')})
  const {req,env,login} = fixture()
  const state = simulate(env)
  await login()
  await req('/api/config',{...targets,secrets:keys,...channels})
  await connect(req)
  const normal = env.fetcher
  let failList = false, failComment = false
  const outgoing = []
  env.fetcher = async (url,options) => {
    if ((failList && url.includes('/playlistItems?')) || (failComment && url.includes('/comments?'))) {
      return new Response('do-not-forward private details',{status:503})
    }
    if (url.startsWith('https://wx.xtuis.cn/') || url.startsWith('https://api.xtuis.com/')) {
      outgoing.push(decodeURIComponent(options.body))
      return new Response('OK')
    }
    return normal(url,options)
  }
  const tick = async () => {
    t.mock.timers.tick(180000)
    await worker.scheduled({},env)
    return (await req('/api/status')).json()
  }
  const initial = await tick()
  assert.equal(initial.alertThreshold,3)
  assert.equal(initial.members.failures,0)
  failList = failComment = true
  assert.equal((await tick()).comment.failures,1)
  assert.equal((await tick()).members.failures,2)
  assert.equal(outgoing.length,0)
  const alarm = await tick()
  assert.equal(alarm.events.length,1)
  assert.equal(alarm.events[0].kind,'alert')
  assert.equal(alarm.events[0].wechat,'已受理')
  assert.equal(alarm.events[0].email,'已受理')
  await tick()
  assert.equal(outgoing.length,2)
  for (const payload of outgoing) {
    assert.match(payload,/会员/)
    assert.match(payload,/评论/)
    assert.match(payload,/3/)
    assert.doesNotMatch(payload,/do-not-forward|mock-refresh|example0001|原文|AIza|UgExample/)
  }
  failList = failComment = false
  const restored = await tick()
  assert.equal(restored.members.failures,0)
  assert.equal(restored.comment.failures,0)
  assert.equal(outgoing.length,2)
  failComment = true
  await tick()
  await tick()
  assert.equal(outgoing.length,2)
  const second = await tick()
  assert.equal(second.events.length,2)
  assert.equal(second.members.failures,0)
  assert.equal(second.comment.failures,3)
  assert.equal(outgoing.length,4)
  assert.ok(state.lists > 1)
})

test('跟随列表故障只计一次，停用上新后评论任务独立计数，恢复取消过期重试', async t => {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-01-01T00:00:00Z')})
  const {req,env,login} = fixture()
  const state = simulate(env)
  state.posts = {}
  await login()
  await req('/api/config',{members:targets.members,secrets:keys,...channels})
  await connect(req)
  await req('/api/config',latest)
  const normal = env.fetcher
  let broken = true
  env.fetcher = async (url,init) => broken && url.includes('/playlistItems?')
    ? new Response('',{status:503}) : normal(url,init)
  const check = async () => (await req('/api/check',{})).json()
  await check()
  await check()
  const failed = await check()
  assert.equal(failed.members.failures,3)
  assert.equal(failed.comment.failures,0)
  assert.equal(failed.events.length,1)
  assert.match(failed.events[0].body,/会员.*评论/)
  assert.equal(failed.events[0].wechat,'待重试')
  broken = false
  t.mock.timers.tick(60000)
  const ok = await check()
  assert.equal(ok.events[0].wechat,'已取消')
  assert.equal(state.wechat,1)
  assert.equal(state.email,1)
  await req('/api/config',{members:{enabled:false},wechat:{enabled:false}})
  broken = true
  await check()
  await check()
  const comment = await check()
  assert.equal(comment.comment.failures,3)
  assert.equal(comment.members.failures,0)
  assert.equal(state.wechat,1)
  assert.equal(state.email,2)
  await req('/api/config',{comment:{enabled:false}})
  assert.equal((await check()).comment.failures,0)
})

test('积压普通事件时授权告警优先投递，后续检查不会漏掉普通事件', async t => {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-01-01T00:00:00Z')})
  const {req,env,login} = fixture()
  const state = simulate(env)
  state.wechat = 1
  await login()
  await req('/api/config',{...targets,secrets:keys,...channels})
  await connect(req)
  const check = async () => (await req('/api/check',{})).json()
  await check()
  const normal = env.fetcher
  let expire = false
  env.fetcher = async (url,init) => {
    if (!expire && url.includes('/comments?')) return Response.json({items:[{
      id:'UgExampleComment.123',snippet:{textDisplay:state.text}
    }]})
    if (expire && url.endsWith('/token')) return Response.json({error:'invalid_grant'},{status:400})
    return normal(url,init)
  }
  for (let i=2; i<=7; i++) state.ids.unshift('example000'+i)
  await check()
  expire = true
  t.mock.timers.tick(3600000)
  const current = await check()
  const alert = current.events.find(event => event.kind === 'alert')
  assert.equal(alert.email,'已受理')
  assert.equal(alert.wechat,'已受理')
  const done = await check()
  assert.equal(done.events.filter(e=>e.kind==='members' && e.email==='已受理').length,6)
  assert.equal(state.email,7)
})

test('列表响应成功却缺失首项，评论任务仍会累计失败并告警', async () => {
  const {req,env,login} = fixture()
  const state = simulate(env)
  state.posts = {}
  await login()
  await req('/api/config',{members:targets.members,secrets:keys,email:{enabled:true}})
  await connect(req)
  await req('/api/config',latest)
  const normal = env.fetcher
  env.fetcher = (url,init) => url.includes('/playlistItems?') ? Response.json({
    items:[{snippet:{position:1,title:'缺少首项'},contentDetails:{videoId:state.ids[0]}}]
  }) : normal(url,init)
  for (let i = 0; i < 3; i++) await req('/api/check',{})
  const s = await (await req('/api/status')).json()
  assert.equal(s.comment.failures,3)
  assert.equal(s.members.failures,0)
  assert.equal(s.events[0].kind,'alert')
  assert.equal(state.email,1)
  assert.equal(state.wechat,0)
})
