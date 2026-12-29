import {checkPassword, Problem, vault} from './vault.js'
import {change,load,syncEnabled} from './store.js'

const encode = text => new TextEncoder().encode(text)
async function matchesStoredToken(key,nonce,token,proof) {
  const signingKey = await crypto.subtle.importKey('raw',encode(key),{name:'HMAC',hash:'SHA-256'},false,['verify'])
  const signature = Uint8Array.from(atob(proof.replaceAll('-','+').replaceAll('_','/')+'='),c => c.charCodeAt(0))
  return crypto.subtle.verify('HMAC',signingKey,signature,encode('wechat:v1:'+nonce+':'+token))
}

// A private script has no browser session. Its credential grants access only
// to this POST. Neither the health check nor the admin session can use it.
export async function syncWechat(request,env) {
  const key = env.WATCHDOG_SYNC_KEY
  if (!syncEnabled(env)) throw new Problem('接口不存在',404)
  if (request.method !== 'POST') throw new Problem('请求方式无效',405)
  if (!await checkPassword('Bearer '+key,request.headers.get('Authorization')))
    throw new Problem('同步未授权',401)
  if (new URL(request.url).search || request.headers.get('Content-Type')?.split(';')[0] !== 'application/json')
    throw new Problem('请求格式无效')
  const raw = await request.text()
  if (raw.length > 256) throw new Problem('请求过长',413)
  let data
  try { data = JSON.parse(raw) } catch { throw new Problem('请求格式无效') }
  if (typeof data?.nonce !== 'string' || !/^[a-f0-9]{32}$/.test(data.nonce) ||
      typeof data.proof !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(data.proof) || Object.keys(data).length !== 2)
    throw new Problem('请求格式无效')
  const {nonce,proof} = data
  const box = await vault(env)
  const c = await load(env,box)
  const token = c.secrets.wechatKey
  // Pausing the regular channel or removing its key does not stop external alerts.
  if (!token) return {nonce,state:'keep'}
  if (!await matchesStoredToken(key,nonce,token,proof)) return {nonce,state:'replace',token}
  // A normal poll is read-only. The first matching receipt must still apply to
  // the same configuration after taking the monitor lease.
  if (!c.wechatConfirmedAt) await change(env,box,async tx => {
    if (tx.c.secrets.wechatKey !== token) throw new Problem('主微信配置已更新，请稍后重试',409)
    tx.c.wechatConfirmedAt ||= new Date(tx.now).toISOString()
  })
  return {nonce,state:'current'}
}
