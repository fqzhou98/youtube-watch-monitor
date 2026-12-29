import {Problem} from './vault.js'
import {validatePush} from './push.js'
import {normalizeTarget} from './youtube.js'
import {channels, lifetime} from './delivery.js'
import {alertThreshold} from './alerts.js'
export {channels, lifetime}

export const kinds = ['members','comment']

const task = () => ({enabled:false,target:''})
const reset = ({enabled,target,mode}) => mode ? {enabled,target,mode} : {enabled,target}
function fresh() {
  return {interval:3, members:task(), comment:task(), wechat:false, email:false, secrets:{}, due:0}
}
export function ready(config, kind) {
  const target = config[kind].mode === 'latest' ? config.members.target : config[kind].target
  return !!(target && (config.oauth?.refresh || (kind === 'members' && config.secrets.apiKey)))
}
export function clearAuth(c) {
  delete c.oauth
  delete c.lostAt
  delete c.authIncident
  delete c.consent
  for (const k of kinds) c[k] = reset(c[k])
}

function fields(input, allowed) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !allowed.includes(k)))
    throw new Problem('配置字段不正确')
}

export function configure(tx, input) {
  const {c} = tx
  const changed = new Set()
  fields(input, ['interval','secrets',...channels,...kinds])
  if ('interval' in input) {
    if (!Number.isInteger(input.interval) || input.interval < 1 || input.interval > 60) throw new Problem('请选择 1 到 60 分钟')
    c.interval = input.interval
  }
  if ('secrets' in input) {
    fields(input.secrets,['apiKey','clientId','clientSecret','wechatKey','emailKey'])
    for (const [key,value] of Object.entries(input.secrets)) {
      if (typeof value !== 'string' || !/^[!-~]{0,1024}$/.test(value)) throw new Problem('请检查密钥格式')
      if (key === 'clientId' && value && !/^[\w-]+\.apps\.googleusercontent\.com$/.test(value))
        throw new Problem('请使用 Google Web 应用的客户端 ID')
      if (key === 'apiKey' && value && !/^[\w-]{20,100}$/.test(value)) throw new Problem('请检查 YouTube API 密钥')
      if (c.secrets[key] === value) continue
      changed.add(key)
      if (key === 'clientId' || key === 'clientSecret') {
        if (c.oauth || c.lostAt) throw new Problem('更换 Google 客户端前请先断开原授权')
        delete c.consent
      }
      c.secrets[key] = value
    }
    try { validatePush(c.secrets) } catch (e) { throw new Problem(e.message) }
    if (changed.has('wechatKey')) {
      c.wechatChangedAt = new Date(tx.now).toISOString()
      delete c.wechatConfirmedAt
    }
  }
  const list = c.members.target
  for (const key of [...kinds,...channels]) {
    const patch = key in input ? input[key] : {}
    fields(patch, key === 'comment' ? ['enabled','target','mode'] : key === 'members' ? ['enabled','target'] : ['enabled'])
    if ('enabled' in patch && typeof patch.enabled !== 'boolean') throw new Problem('开关格式无效')
    if (channels.includes(key)) {
      const credential = key + 'Key'
      if (patch.enabled && !c.secrets[credential]) throw new Problem('请先配置主接收端密钥')
      c[key] = !!c.secrets[credential] && (patch.enabled ?? c[key])
      if (!c[key] || changed.has(credential)) tx.cancel.add(key)
      continue
    }
    let target = c[key].target
    if ('target' in patch) {
      if (typeof patch.target !== 'string') throw new Problem('目标链接格式有误')
      try { target = patch.target ? normalizeTarget(key, patch.target) : '' }
      catch (e) { throw new Problem(e.message) }
    }
    const enabled = patch.enabled ?? c[key].enabled
    const mode = key === 'comment' ? ('mode' in patch ? patch.mode : c.comment.mode || 'fixed') : undefined
    if (key === 'comment' && !['latest','fixed'].includes(mode)) throw new Problem('无效的评论监控方式')
    const follow = mode === 'latest'
    if (enabled && follow && !c.members.target) throw new Problem('请先设置会员视频列表')
    if (enabled && !follow && !target) throw new Problem('启用任务前请填写目标链接')
    if (!enabled || target !== c[key].target || (mode && mode !== (c[key].mode || 'fixed')) ||
        (follow && list !== c.members.target)) c[key] = reset({target,enabled,mode})
    else c[key].enabled = enabled
  }
  c.due = 0
}

export async function load(env, box) {
  const row = await env.DB.prepare('SELECT payload FROM monitor WHERE id=1').bind().first()
  if (!row) throw new Problem('数据库未初始化',503)
  return row.payload ? box.open('settings',row.payload) : fresh()
}

// Reserve before dispatch. A lost HTTP response must never cause a second
// delivery. Only replace the same snapshot, outside any active monitor lease.
export async function reserveTest(env, box, input) {
  fields(input, ['channel','requestId'])
  const {channel,requestId} = input
  if (!channels.includes(channel) || typeof requestId !== 'string' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(requestId))
    throw new Problem('测试请求无效，请刷新页面')
  const row = await env.DB.prepare('SELECT payload FROM monitor WHERE id=1').bind().first()
  if (!row?.payload) throw new Problem('请先配置主接收端')
  const c = await box.open('settings',row.payload)
  const key = channel + 'Key'
  if (!c[channel] || !c.secrets[key]) throw new Problem('请先配置并启用此接收端')
  const now = Date.now()
  c.tests ??= {}
  const recent = (c.tests[channel] || []).filter(item => now - item.at < 3600000)
  if (recent.some(item => item.id === requestId)) throw new Problem('本次测试已提交，请先核对收件。',409)
  if (recent.some(item => now - item.at < 60000)) throw new Problem('每个渠道每分钟仅可测试一次。',429)
  c.tests[channel] = [{id:requestId,at:now},...recent]
  const updated = await env.DB.prepare('UPDATE monitor SET payload=? WHERE id=1 AND payload=? AND until_ms<=?')
    .bind(await box.seal('settings',c),row.payload,now).run()
  if (!updated.meta.changes) throw new Problem('检查或配置更新中，未发送本次测试，请先核对状态。',409)
  return {[key]:c.secrets[key]}
}

// A lease excludes concurrent checks. Each write in the atomic D1 batch is fenced
// so a slow request can never replace a newer baseline or duplicate its events.
export async function change(env, box, work, scheduled = false) {
  const db = env.DB
  const lease = crypto.randomUUID()
  const now = Date.now()
  const acquired = await db.prepare(
    'UPDATE monitor SET lease=?, until_ms=? WHERE id=1 AND until_ms<=? AND (?=0 OR due<=?)'
  ).bind(lease,now+120000,now,Number(scheduled),now).run()
  if (!acquired.meta.changes) {
    if (scheduled) return false
    throw new Problem('上一次检查仍在运行，请稍后重试',409)
  }
  try {
    const tx = {c:await load(env,box),cancel:new Set(),clear:false,events:[],lease,now}
    const members = tx.c.members
    // 旧版只记录整项基准的来源，换用其他凭据前保留其原有标记。
    if (members.previous && !members.viaOAuth) members.previous.keySeen ??= members.previous.seen
    if (tx.c.lostAt && now - tx.c.lostAt >= 6 * 86400000) {
      if (members.previous?.keySeen?.length) {
        members.previous.seen = members.previous.keySeen
        members.viaOAuth = false
      }
      for (const k of kinds) {
        const t = tx.c[k]
        if (t.viaOAuth) tx.c[k] = reset(t)
      }
      tx.clearAuthorized = true
      delete tx.c.lostAt
      delete tx.c.authIncident
    }
    const result = await work(tx)
    const ops = []
    const guard = ' AND EXISTS (SELECT 1 FROM monitor WHERE id=1 AND lease=?)'
    const apply = (sql,...args) => ops.push(db.prepare(sql+guard).bind(...args,lease))
    if (tx.clear) apply('DELETE FROM events WHERE 1=1')
    else if (tx.clearAuthorized) apply('DELETE FROM events WHERE via_oauth=1')
    for (const k of tx.cancel) {
      const other = k === 'wechat' ? 'email' : 'wechat'
      apply("UPDATE events SET "+k+"='已取消',"+k+"_next=0,next_ms="+other+"_next WHERE "+k+" IN ('待发送','待重试')")
    }
    for (const event of tx.events) {
      const id = event.kind === 'alert' ? event.incident : crypto.randomUUID()
      const payload = await box.seal(id,event)
      const pending = k => tx.c[k] ? '待发送' : '未开启'
      apply('INSERT INTO events (id,created,payload,wechat,email,next_ms,wechat_next,email_next,via_oauth) SELECT ?,?,?,?,?,?,?,?,? WHERE 1=1',
        id,now,payload,pending('wechat'),pending('email'),tx.c.wechat || tx.c.email ? now : 0,
        tx.c.wechat ? now : 0,tx.c.email ? now : 0,Number(event.viaOAuth))
    }
    apply('DELETE FROM events WHERE (created<? OR id IN (SELECT id FROM events WHERE next_ms=0 ORDER BY created DESC,rowid DESC LIMIT -1 OFFSET 60))',now-lifetime)
    const payload = await box.seal('settings',tx.c)
    ops.push(db.prepare('UPDATE monitor SET payload=?,due=?,lease=NULL,until_ms=0 WHERE id=1 AND lease=?')
      .bind(payload,tx.c.due,lease))
    const written = await db.batch(ops)
    if (!written.at(-1).meta.changes) throw new Problem('操作超时，请刷新后重试',409)
    return result
  } catch (error) {
    await db.prepare('UPDATE monitor SET lease=NULL,until_ms=0 WHERE lease=?').bind(lease).run()
    throw error
  }
}

export function syncEnabled(env) {
  return /^[A-Za-z0-9_-]{43}$/.test(env.WATCHDOG_SYNC_KEY || '')
}

export async function status(env,box,origin) {
  const c = await load(env,box)
  const {apiKey,clientId,clientSecret} = c.secrets
  const data = {interval:c.interval,alertThreshold,google:{
    apiKey:!!apiKey,clientId:!!clientId,clientSecret:!!clientSecret,connected:!!c.oauth?.refresh,
    expired:!!c.lostAt, redirectUri:origin + '/api/oauth/callback'
  }}
  for (const k of kinds) {
    const t = c[k]
    data[k] = {enabled:t.enabled,target:t.target,baseline:!!t.previous,ready:ready(c,k),failures:t.failures || 0,
      checkedAt:t.checkedAt || null, successAt:t.successAt || null, summary:t.summary || '',error:t.error || ''}
  }
  const followed = c.comment.mode === 'latest' && c.comment.previous
  data.comment.mode = c.comment.mode || 'fixed'
  data.comment.videoUrl = followed ? 'https://www.youtube.com/watch?v=' + followed.videoId : ''
  data.comment.authorCount = followed ? followed.comments.length : null
  for (const k of channels) data[k] = {enabled:c[k],configured:!!c.secrets[k+'Key']}
  if (syncEnabled(env)) data.wechat.sync = {
    state:!c.secrets.wechatKey ? 'empty' : c.wechatConfirmedAt ? 'confirmed' : 'pending',
    changedAt:c.wechatChangedAt || null,
    confirmedAt:c.wechatConfirmedAt || null
  }
  const rows = await env.DB.prepare('SELECT * FROM events WHERE created>=? ORDER BY created DESC,rowid DESC LIMIT 20')
    .bind(Date.now()-lifetime).all()
  data.events = await Promise.all(rows.results.map(async r => {
    const {incident,...event} = await box.open(r.id,r.payload)
    return {...event,time:new Date(r.created).toISOString(),wechat:r.wechat,email:r.email}
  }))
  return data
}
