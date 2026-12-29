import {nonce, Problem} from './vault.js'
import {clearAuth} from './store.js'

const scope = 'https://www.googleapis.com/auth/youtube.force-ssl'
const googleCodes = new Set(['invalid_client','invalid_grant','invalid_scope','unauthorized_client',
  'redirect_uri_mismatch','access_denied','invalid_request','org_internal','admin_policy_enforced'])
const failure = (reason,message) => Object.assign(new Problem(message),{reason})

export function connect(tx,sid,origin) {
  const {clientId,clientSecret} = tx.c.secrets
  if (!clientId || !clientSecret) throw new Problem('请先配置 Web 应用客户端 ID 和密钥')
  const state = nonce()
  const redirect = origin + '/api/oauth/callback'
  tx.c.consent = {sid,state,redirect,expires:tx.now+600000}
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth')
  url.search = new URLSearchParams({
    client_id:clientId,redirect_uri:redirect,response_type:'code',scope,
    access_type:'offline',prompt:'consent select_account',state
  })
  return {url:url.href}
}

async function post(env, path, body) {
  return (env.fetcher || fetch)('https://oauth2.googleapis.com/' + path,{
    method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams(body).toString(),signal:AbortSignal.timeout(10000),redirect:'manual'
  })
}

async function exchange(env,tx,grant) {
  const {clientId,clientSecret} = tx.c.secrets
  let response, data
  try {
    response = await post(env,'token',{client_id:clientId,client_secret:clientSecret,...grant})
    data = await response.json().catch(() => ({}))
  } catch { throw failure('network','Google 授权服务暂不可用') }
  if (!response.ok || !data.access_token || !Number.isFinite(data.expires_in)
    || (data.scope && !data.scope.split(' ').includes(scope))) {
    if (grant.refresh_token && data.error === 'invalid_grant') {
      delete tx.c.oauth
      tx.c.lostAt = tx.now
      throw new Problem('Google 授权已失效，请重新授权')
    }
    if (response.ok) {
      if (data.scope && !data.scope.split(' ').includes(scope)) throw failure('scope','未获所需的 YouTube 权限')
      throw failure('invalid_response','Google 返回的令牌信息不完整')
    }
    const reason = googleCodes.has(data.error) ? data.error : 'token_http_'+response.status
    throw failure(reason,'Google 授权未成功，请检查客户端信息及权限')
  }
  const refresh = data.refresh_token || grant.refresh_token
  if (!refresh) throw failure('no_refresh','缺少离线授权，请重新连接')
  tx.c.oauth = {access:data.access_token,refresh,expires:tx.now+data.expires_in*1000}
  return data.access_token
}

export async function callback(env,tx,sid,url) {
  const grant = tx.c.consent
  if (!grant) return 'no_consent'
  if (grant.sid !== sid) return 'session'
  if (grant.expires <= tx.now) return 'expired'
  if (grant.state !== url.searchParams.get('state')) return 'state'
  if (grant.redirect !== url.origin + url.pathname) return 'redirect_uri_mismatch'
  delete tx.c.consent
  const code = url.searchParams.get('code')
  const error = url.searchParams.get('error')
  if (error) return googleCodes.has(error) ? error : 'refused'
  if (!code || code.length>2048) return 'no_code'
  try {
    await exchange(env,tx,{grant_type:'authorization_code',code,redirect_uri:grant.redirect})
    // A Personal client can only authorize its owner. Switching clients requires disconnect.
    delete tx.c.lostAt
    delete tx.c.authIncident
    tx.c.due = 0
    return 'ok'
  } catch (e) { return e instanceof Problem && e.reason || 'exchange' }
}

export async function access(env,tx,force = false) {
  const {oauth} = tx.c
  if (!oauth?.refresh) throw new Problem('请先完成会员授权')
  if (!force && oauth.expires > tx.now + 90000) return oauth.access
  return exchange(env,tx,{grant_type:'refresh_token',refresh_token:oauth.refresh})
}

export async function disconnect(env,tx) {
  const token = tx.c.oauth?.refresh
  let revoked = true
  if (token) {
    try {
      const r = await post(env,'revoke',{token})
      revoked = r.ok || (r.status === 400 && (await r.json()).error === 'invalid_token')
    } catch { revoked = false }
  }
  clearAuth(tx.c)
  tx.clear = true
  tx.c.due = 0
  if (!revoked) tx.c.comment.error = '云端已清除授权，请到 Google 账号安全设置手动撤权'
}
