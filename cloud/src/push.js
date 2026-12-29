const wechatHint = '请填写虾推啥公众号发来的微信 Token。';
const emailHint = '请填写订阅确认邮件中的 API Key。';

function validKey(wechat, value) {
  if (typeof value !== 'string') return false;
  return wechat
    ? /^[A-Za-z0-9_-]{1,256}$/.test(value)
    : /^[!-~]{1,512}$/.test(value) && !/@|:\/\//.test(value);
}

export function validatePush({ wechatKey = '', emailKey = '' }) {
  if (wechatKey !== '' && !validKey(true, wechatKey)) throw new Error(wechatHint);
  if (emailKey !== '' && !validKey(false, emailKey)) throw new Error(emailHint);
}

const failure = (error, retryable = false) => ({ ok: false, retryable, error });
const unconfirmed = error => ({ ...failure(error), unknown: true });

async function httpFailure(response) {
  const { status } = response;
  if (status === 429 || status === 408 || status >= 500) {
    const header = response.headers.get('Retry-After');
    const seconds = /^\d+$/.test(header) ? Number(header) : (Date.parse(header) - Date.now()) / 1000;
    const info = status === 429 ? await response.json().catch(() => null) : null;
    if (status !== 429) await response.body?.cancel().catch(() => {});
    const delay = Number(info?.retry_after_seconds);
    const retryAfterSeconds = Math.ceil(Math.max(60, Number.isFinite(seconds) ? seconds : 0,
      Number.isFinite(delay) ? delay : 0));
    const reason = status === 429 ? '推送频率或当日用量已达上限。' : '推送服务暂时不可用。';
    return { ...failure(reason, true), retryAfterSeconds };
  }
  await response.body?.cancel().catch(() => {});
  if (status === 402) return failure('推送额度不足，未进行付款。');
  if (status === 401 || status === 403) return failure('服务拒绝访问，请检查密钥和订阅状态。');
  return failure('推送服务拒绝请求。');
}

const confirmed = /^(ok|success|accepted|sent|queued|(?:email|message) sent(?: successfully)?|发送成功|推送成功)[.!！。]?$/i;
const denied = /^(?:fail|send failed|error|reject|invalid|unauthori[sz]ed|denied|[45]\d{2}|失败|错误|发送失败|推送失败)/i;

function receipt(raw, wechat, track) {
  let data;
  try { data = JSON.parse(raw); } catch { data = raw.trim(); }
  if (typeof data === 'string') data = { message: data, msg_id: data };
  const unclear = unconfirmed('服务未明确确认受理，请先核对是否收到提醒。');
  if (!data || typeof data !== 'object' || Array.isArray(data)) return unclear;
  const messages = [data.status, data.message, data.msg].filter(v => typeof v === 'string' || typeof v === 'number');
  const codes = [data.code, data.errcode, data.errno].filter(v => v != null);
  if (data.error || data.ok === false || data.success === false || data.status === false || messages.some(v => denied.test(v)) ||
      codes.some(v => !['number', 'string'].includes(typeof v) || !/^(0|20\d|ok|success)$/i.test(v))) {
    return failure('推送服务拒绝请求，请检查密钥、订阅状态和剩余额度。');
  }
  const id = wechat ? data.msg_id ?? data.data?.msg_id : data.message_id ?? data.messageId ?? data.MessageId;
  const acceptedId = typeof id === 'string' && (wechat ? /^wx_\d{14}_[a-f0-9]{16}$/i.test(id) : id.trim());
  if (track && wechat && acceptedId) return { ok: true, trackingId: id };
  if (acceptedId || codes.length || data.ok === true || data.success === true ||
      messages.some(v => confirmed.test(v))) return { ok: true };
  return unclear;
}

// https://xtuis.cn/#instruction 和 https://xtuis.com/en/docs
// 仅确认服务已受理，手机或收件箱是否收到需另行核对。
async function submit(channel, config, { title, body, url }, fetcher = fetch, track = false) {
  const wechat = channel === 'wechat';
  if (!wechat && channel !== 'email') return failure('未知推送渠道。');
  const key = wechat ? config?.wechatKey : config?.emailKey;
  if (!validKey(wechat, key)) return failure(wechat ? wechatHint : emailHint);
  if (typeof title !== 'string' || !title.trim()) return failure('推送标题不能为空。');
  const subject = title.replace(/[\r\n]+/g, ' ').trim();
  const content = [body, url].filter(Boolean).join('\n\n');
  const endpoint = wechat ? 'https://wx.xtuis.cn/' + key + '.send' : 'https://api.xtuis.com/v1/message';
  try {
    const response = await fetcher(endpoint, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(10000),
      headers: wechat ? { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' } : {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'YouTubeWatchMonitor/1.0 (personal alerts; Cloudflare Workers)'
      },
      body: wechat ? new URLSearchParams({ text: subject, desp: content }).toString()
        : JSON.stringify({ key, subject, body: content })
    });
    if (!response.ok) return await httpFailure(response);
    return receipt(await response.text(), wechat, track);
  } catch {
    // fetch 的原始异常可能包含微信 Token。
    return unconfirmed('推送网络异常或超时，收件状态未知。');
  }
}

export function send(channel, config, message, fetcher) {
  return submit(channel, config, message, fetcher);
}

// The initial HTTP response may include a message ID even for an invalid token.
// A missing or non-final status must never trigger a second send.
async function wechatStatus(trackingId, fetcher = fetch) {
  try {
    const response = await fetcher('https://msgstatus.xtuis.cn/status/' + trackingId, {
      method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(5000)
    });
    if (!response.ok) return null;
    const data = await response.json();
    if (data?.msg_id !== trackingId) return null;
    if (data.code === 'token_not_found') {
      return { ok: false, message: '主微信投递失败，Token 无效。请在主微信的虾推啥公众号获取最新 Token，更新配置后再测试。' };
    }
    if (['failed', 'failure', 'fail', 'error'].includes(data.status)) {
      return { ok: false, message: '主微信投递失败，请核对公众号关注状态和推送额度。' };
    }
    if (['success', 'delivered'].includes(data.status)) {
      return { ok: true, trackingId, message: '主微信测试，服务商报告投递成功，请在微信核对。' };
    }
  } catch { /* Keep the receipt for manual verification. */ }
  return null;
}

// Only the administrator's one-off test can request a WeChat delivery receipt.
export async function sendTest(channel, config, fetcher) {
  const label = channel === 'wechat' ? '主微信' : '主邮箱';
  const stamp = new Date(Date.now() + 8 * 3600000).toISOString().slice(5, 19).replace('T', ' ');
  const result = await submit(channel, config, {
    title: '[YouTube 监控] ' + label + '推送测试',
    body: '这是一条测试提醒，未触发视频或评论变化。\n发送时间（北京时间） ' + stamp
  }, fetcher, true);
  if (!result.ok) return { ok: false, message: label + '测试：' + result.error + ' 不会自动重发。' };
  if (result.trackingId) {
    const delivery = await wechatStatus(result.trackingId, fetcher);
    if (delivery) return delivery;
  }
  return { ...result, message: label + '测试已受理，请核对收件。' };
}
