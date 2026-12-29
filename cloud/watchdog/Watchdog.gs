// 仅供本人私有的独立 Apps Script。所有接收端和地址都在项目设置里填写。
function verifyWatchdog() {
  const c = settings_(true)
  const count = watchdogTriggers_().length
  console.log('探测 ' + probe_(c) + '，定时检查器数量 ' + count + '，两个主端均已填写 ' + Boolean(c.MAIN_EMAIL && c.WECHAT_TOKEN))
}

function installWatchdog() {
  locked_(function () {
    const c = settings_()
    if (probe_(c) !== 'ok') throw Error('尚未确认定时任务心跳，请稍后再安装。')
    const triggers = watchdogTriggers_()
    ScriptApp.newTrigger('checkWatchdog').timeBased().everyMinutes(5).create()
    triggers.forEach(t => ScriptApp.deleteTrigger(t))
    PropertiesService.getUserProperties().setProperty('incident','{}')
    console.log('已确认心跳，外部检查已启用。')
  })
}

function checkWatchdog() {
  locked_(function () {
    const c = settings_(true)
    const p = PropertiesService.getUserProperties()
    const result = probe_(c)
    if (result !== 'offline' && c.WECHAT_SYNC) console.log(syncWechat_(c))
    const state = result === 'ok' ? {} : JSON.parse(p.getProperty('incident') || '{}')
    if (result !== 'ok') {
      state.misses = Math.min(2, (state.misses || 0) + 1)
      if (!state.reason && (result === 'stale' || state.misses >= 2)) state.reason = result
    }
    p.setProperty('incident', JSON.stringify(state))
    if (state.reason) {
      const detail = state.reason === 'stale'
        ? '定时任务超过 10 分钟未更新运行记录。请检查 Cloudflare 定时器和数据库。'
        : '连续 2 次无法确认云端服务状态。请检查 Cloudflare、网络和数据库。'
      notify_(c,'incident','[YouTube 监控] 云端运行异常',detail)
    }
    console.log('本轮探测 ' + result)
  })
}

// 只核对主微信，不探测心跳、不重置故障或试发记录。
function syncWechatNow() {
  locked_(function () {
    console.log(syncWechat_(settings_(true)))
  })
}

function syncWechat_(c) {
  const unconfirmed = '主微信同步未确认，稍后自动重试。'
  try {
    const parts = (c.WECHAT_SYNC || '').split('|')
    const [origin,key] = parts
    if (parts.length !== 2 || origin !== c.WATCH_URL || !/^[A-Za-z0-9_-]{43}$/.test(key))
      return '请核对主微信同步配置。'
    const reply = requestWechat_(c,key)
    if (reply.state === 'current') return '主微信已同步。'
    if (reply.state === 'keep') return '管理页未配置主微信，保留外部提醒设置。'
    if (reply.state !== 'replace' || !validWechat_(reply.token)) return unconfirmed
    const props = PropertiesService.getScriptProperties()
    props.setProperty('WECHAT_TOKEN',reply.token)
    if (props.getProperty('WECHAT_TOKEN') !== reply.token) return unconfirmed
    c.WECHAT_TOKEN = reply.token
    // 确认时管理页可能已再次更换 Token，下一轮再处理，避免反复写入。
    return requestWechat_(c,key).state === 'current' ? '主微信已同步。' : unconfirmed
  } catch (_) { return unconfirmed }
}

function requestWechat_(c,key) {
  const nonce = Utilities.getUuid().replace(/-/g, '').toLowerCase()
  const signature = Utilities.computeHmacSha256Signature('wechat:v1:'+nonce+':'+(c.WECHAT_TOKEN || ''),key)
  const proof = Utilities.base64EncodeWebSafe(signature).replace(/=+$/,'')
  const response = UrlFetchApp.fetch(c.WATCH_URL + '/api/watchdog/wechat', {
    method:'post',contentType:'application/json',headers:{Authorization:'Bearer '+key},
    payload:JSON.stringify({nonce,proof}),followRedirects:false,muteHttpExceptions:true,timeoutSeconds:8
  })
  if (response.getResponseCode() !== 200) return {}
  const reply = JSON.parse(response.getContentText())
  return reply && reply.nonce === nonce ? reply : {}
}

// 仅供本人在编辑器主动运行。独立于故障状态，每个主端最多试发一次。
function testOnce() {
  locked_(function () {
    const c = settings_()
    notify_(c,'test','[YouTube 监控] 外部停摆提醒测试','这是 Google 外部监控的单次测试，未触发真实故障。')
  })
}

function watchdogTriggers_() {
  return ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'checkWatchdog')
}

function notify_(config,key,title,detail) {
  const properties = PropertiesService.getUserProperties()
  const state = JSON.parse(properties.getProperty(key) || '{}')
  const stamp = new Date(Date.now()+8*3600000).toISOString().slice(0,19).replace('T',' ')
  const body = detail + '\n北京时间 ' + stamp
  for (const channel of ['email','wechat']) {
    if (state[channel]) continue
    if (channel === 'email' ? !config.MAIN_EMAIL : !config.WECHAT_TOKEN) continue
    state[channel] = '结果未知'
    properties.setProperty(key,JSON.stringify(state))
    try {
      if (channel === 'email') {
        MailApp.sendEmail(config.MAIN_EMAIL,title,body)
        state.email = '已提交'
      } else {
        const r = UrlFetchApp.fetch('https://wx.xtuis.cn/' + config.WECHAT_TOKEN + '.send', {
          method:'post',payload:{text:title,desp:body},
          followRedirects:false,muteHttpExceptions:true,timeoutSeconds:8
        })
        state.wechat = receipt_(r)
      }
    } catch (_) { /* 发送结果未知，不记录异常或再次投递。 */ }
    properties.setProperty(key,JSON.stringify(state))
  }
  console.log('主邮箱 ' + (state.email || '配置缺失') + '，主微信 ' + (state.wechat || '配置缺失'))
}

function receipt_(r) {
  if (r.getResponseCode() !== 200) return '未确认'
  const text = r.getContentText().trim()
  let v
  try { v = JSON.parse(text) } catch (_) { v = text }
  if (typeof v === 'string') v = {msg_id:v}
  if (!v || typeof v !== 'object') return '结果未知'
  const codes = [v.code,v.errcode,v.errno].filter(n => n != null)
  if (v.error || v.ok === false || v.success === false || v.status === false ||
      codes.some(n => !/^(0|20\d|ok|success)$/i.test(n)) ||
      [v.status,v.message,v.msg].some(m => /^(fail|send failed|error|reject|invalid|denied|unauthori[sz]ed|[45]\d\d|失败|错误|发送失败)/i.test(m)))
    return '已拒绝'
  const id = v.msg_id || (v.data && v.data.msg_id)
  if (/^wx_\d{14}_[a-f0-9]{16}$/i.test(id) || codes.length || v.ok === true || v.success === true) return '已提交'
  return '结果未知'
}

function locked_(fn) {
  const lock = LockService.getScriptLock()
  if (!lock.tryLock(3000)) throw Error('外部检查正在运行。')
  try { fn() } finally { lock.releaseLock() }
}

function validWechat_(token) {
  return typeof token === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(token)
}

function settings_(allowPartial) {
  const c = PropertiesService.getScriptProperties().getProperties()
  if (!/^https:\/\/youtube-watch-[0-9a-f]{10}\.[a-z0-9-]+\.workers\.dev$/.test(c.WATCH_URL || ''))
    throw Error('请核对 WATCH_URL，末尾不带斜杠。')
  if (!/^[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(c.MAIN_EMAIL || '')) c.MAIN_EMAIL = ''
  if (!validWechat_(c.WECHAT_TOKEN)) c.WECHAT_TOKEN = ''
  if (!allowPartial && (!c.MAIN_EMAIL || !c.WECHAT_TOKEN))
    throw Error('请先在脚本属性中填写 MAIN_EMAIL 和 WECHAT_TOKEN，只能使用主邮箱和主微信。')
  return c
}

function probe_(c) {
  const nonce = Utilities.getUuid().replace(/-/g, '').toLowerCase()
  try {
    const r = UrlFetchApp.fetch(c.WATCH_URL + '/api/health?nonce=' + nonce, {
      followRedirects:false, muteHttpExceptions:true, timeoutSeconds:8
    })
    const v = JSON.parse(r.getContentText())
    if (v.nonce === nonce) {
      if (r.getResponseCode() === 200 && v.watchdog === 'ok') return 'ok'
      if (r.getResponseCode() === 503 && v.watchdog === 'stale') return 'stale'
    }
  } catch (_) { /* 网络异常，禁止记录 URL 或响应。 */ }
  return 'offline'
}
