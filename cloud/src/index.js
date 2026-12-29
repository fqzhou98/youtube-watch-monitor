import {vault, Problem, session, sessionCookie} from './vault.js'
import {loginState, matches, changePassword} from './password.js'
import {change, configure, status, reserveTest} from './store.js'
import {sendTest} from './push.js'
import {connect, callback, disconnect} from './google.js'
import {monitor, startFollowing} from './monitor.js'
import {collectAlerts} from './alerts.js'
import {syncWechat} from './wechat-sync.js'

const json = (body, status=200, headers={}) => Response.json(body, {
  status, headers:{'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer',...headers}
})

async function handle(request, env) {
  const {pathname,origin,searchParams} = new URL(request.url)
  if (pathname === '/api/watchdog/wechat') return json(await syncWechat(request,env))
  if (pathname === '/api/health') {
    if (request.method !== 'GET') throw new Problem('请求方式无效',405)
    const nonce = searchParams.get('nonce')
    if ([...searchParams].length !== 1 || !/^[a-f0-9]{32}$/.test(nonce)) throw new Problem('探测参数无效')
    const row = await env.DB.prepare('SELECT scheduled_ms FROM heartbeat WHERE id=1').bind().first()
    const stale = !row || Date.now() - row.scheduled_ms > 10 * 60000
    return json({watchdog:stale ? 'stale' : 'ok',nonce},stale ? 503 : 200)
  }
  const box = await vault(env)
  let input
  if (request.method === 'POST') {
    if (request.headers.get('Origin') !== origin || request.headers.get('Content-Type')?.split(';')[0] !== 'application/json')
      throw new Problem('请从管理页操作',403)
    const text = await request.text()
    if (text.length > 16384) throw new Problem('配置内容过长',413)
    try { input = JSON.parse(text) } catch { throw new Problem('请求格式无效') }
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Problem('请求格式无效')
  } else if (request.method !== 'GET') throw new Problem('请求方式无效',405)
  if (input && ['/api/login','/api/recover','/api/password'].includes(pathname) && env.LOGIN_LIMIT) {
    const result = await env.LOGIN_LIMIT.limit({key:request.headers.get('CF-Connecting-IP') || 'local'})
    if (!result.success) throw new Problem('尝试次数过多，请一分钟后再试',429)
  }
  const auth = await loginState(env)
  const signed = async (revision,login=true) => json({ok:true},200,{
    'Set-Cookie':await sessionCookie(box,env,login,revision)
  })
  if (!input && pathname === '/api/login-info') return json({salt:auth.salt})
  if (input && pathname === '/api/login') {
    if (!await matches(env,auth,input.password)) throw new Problem('管理密码不正确',401)
    return signed(auth.revision)
  }
  if (input && pathname === '/api/logout') return signed(auth.revision,false)
  if (input && pathname === '/api/recover') return signed(await changePassword(env,auth,input,true))
  const sid = await session(request,box,env,auth.revision)
  if (!input && pathname === '/api/oauth/callback') {
    const result = sid ? await change(env,box,tx => callback(env,tx,sid,new URL(request.url))) : 'session'
    return new Response(null,{status:303,headers:{
      Location:result === 'ok' ? '/?auth=ok' : '/?reason='+encodeURIComponent(result)+'&auth=failed',
      'Cache-Control':'no-store','Referrer-Policy':'no-referrer'
    }})
  }
  if (!sid) throw new Problem('请重新登录',401)
  if (input && pathname === '/api/test-push') {
    const config = await reserveTest(env,box,input)
    return json(await sendTest(input.channel,config,env.fetcher))
  }
  if (input && pathname === '/api/password') return signed(await changePassword(env,auth,input,false))
  if (input && pathname === '/api/connect') return json(await change(env,box,tx => connect(tx,sid,origin)))
  if (input && pathname === '/api/disconnect') await change(env,box,tx => disconnect(env,tx))
  else if (input && pathname === '/api/check') await monitor(env,box,false)
  else if (input && pathname === '/api/config') {
    const failure = await change(env,box,async tx => {
      const saved = tx.c
      tx.c = structuredClone(saved)
      const before = tx.c.comment
      configure(tx,input)
      const next = tx.c.comment
      if (next.mode === 'latest' && next.enabled && (before !== next || !before.previous && input.comment)) {
        try { await startFollowing(env,tx) }
        catch (error) {
          // 预读失败时放弃整次配置，但必须提交 Google 已拒绝续期的事实。
          if (!saved.oauth?.refresh || !tx.c.lostAt) throw error
          saved.lostAt = tx.c.lostAt
          delete saved.oauth
          saved.due = 0
          tx.c = saved
          tx.cancel.clear()
          collectAlerts(tx)
          return error
        }
      }
    })
    if (failure) throw failure
  }
  else if (input || pathname !== '/api/status') throw new Problem('接口不存在',404)
  return json(await status(env,box,origin))
}

export default {
  async scheduled(controller,env) {
    await monitor(env,await vault(env),true)
    try {
      await env.DB.prepare(`INSERT INTO heartbeat (id,scheduled_ms) VALUES (1,?)
        ON CONFLICT(id) DO UPDATE SET scheduled_ms=excluded.scheduled_ms
        WHERE excluded.scheduled_ms > heartbeat.scheduled_ms`)
        .bind(controller?.scheduledTime ?? Date.now()).run()
    } catch {
      // A failed heartbeat must not replay a completed monitoring run.
    }
  },
  async fetch(request,env) {
    try { return await handle(request,env) }
    catch(error) {
      if (error instanceof Problem) return json({error:error.message},error.code)
      return json({error:'服务暂不可用，请检查数据库和部署密钥'},503)
    }
  }
}
