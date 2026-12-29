import test from 'node:test';
import assert from 'node:assert/strict';
import { send, sendTest, validatePush } from '../src/push.js';

const config = { wechatKey: 'demo_WX-123', emailKey: 'demo-key=email' };
const message = { title: ' 评论\r\n更新 ', body: '正文 + & ?', url: 'https://www.youtube.com/watch?v=abcdefghijk&lc=demo' };
const content = '正文 + & ?\n\nhttps://www.youtube.com/watch?v=abcdefghijk&lc=demo';
const msgId = 'wx_20260102101010_0123456789abcdef';

test('主微信受理后另查一次投递结果，能辨认无效 Token，不泄漏服务商返回的详情', async () => {
  for (const [status,code,expected] of [
    ['failed','token_not_found',/Token 无效/],
    ['failed','other',/投递失败/],
    ['success','ok',/服务商报告投递成功/],
    ['pending','pending',/已受理/]
  ]) {
    const calls = [];
    const result = await sendTest('wechat', config, (url, init) => {
      calls.push({url, init});
      if (init.method === 'POST') return Response.json({msg_id:msgId});
      return Response.json({msg_id:msgId, status, code, hint:config.wechatKey});
    });
    assert.equal(calls.length,2);
    assert.equal(calls[1].url,'https://msgstatus.xtuis.cn/status/'+msgId);
    assert.equal(calls[1].init.method,'GET');
    assert.equal(calls[1].init.redirect,'manual');
    assert.equal(result.ok,status !== 'failed');
    assert.match(result.message,expected);
    assert.ok(!JSON.stringify([calls[1],result]).includes(config.wechatKey));
  }
});

test('试发只返回合法的微信投递编号，邮件及异常响应不带追踪信息', async () => {
  for (const [channel, response, expected] of [
    ['wechat', msgId, msgId],
    ['wechat', { data: { msg_id: msgId } }, msgId],
    ['wechat', { success: true, msg_id: 'https://example.invalid/' }, undefined],
    ['wechat', { success: false, msg_id: msgId }, undefined],
    ['email', { message_id: msgId }, undefined]
  ]) {
    const result = await sendTest(channel, config, () =>
      typeof response === 'string' ? new Response(response) : Response.json(response));
    assert.equal(result.trackingId, expected);
    assert.ok(result.message.includes(channel === 'wechat' ? '主微信' : '主邮箱'));
    assert.doesNotMatch(result.message, /已送达|已收到|example\.invalid/);
  }
});

test('渠道、密钥或标题无效时不发出请求，另一渠道仍可独立使用', async () => {
  let attempts = 0;
  const fetcher = () => { attempts++; return new Response('OK'); };
  for (const [channel, settings, payload] of [
    ['other', config, message], ['wechat', {}, message], ['email', { emailKey: 'bad key' }, message],
    ['email', config, { title: ' \r\n ' }], ['wechat', config, {}]
  ]) {
    const result = await send(channel, settings, payload, fetcher);
    assert.equal(result.ok, false);
    assert.equal(result.retryable, false);
  }
  assert.equal(attempts, 0);
  const result = await send('email', { ...config, wechatKey: 'bad/key' }, message, fetcher);
  assert.deepEqual(result, { ok: true });
  assert.equal(attempts, 1);
});

test('网络异常或超时后收件状态未知，不自动重发或泄漏异常详情', async () => {
  for (const fetcher of [
    url => { throw new Error('failed to fetch ' + url); },
    () => { throw new DOMException('timeout ' + config.wechatKey, 'TimeoutError'); },
    () => new Response(new ReadableStream({ start(controller) { controller.error(new Error(config.wechatKey)); } }))
  ]) {
    const result = await send('wechat', config, message, fetcher);
    assert.equal(result.ok, false);
    assert.equal(result.retryable, false);
    assert.equal(result.unknown, true);
    assert.ok(!JSON.stringify(result).includes(config.wechatKey));
  }
});

test('服务明确返回超时或暂不可用时允许重试，错误详情不携带上游信息', async () => {
  for (const fetcher of [
    () => new Response('not recorded', { status: 408 }),
    () => new Response(config.wechatKey, { status: 503 })
  ]) {
    const result = await send('wechat', config, message, fetcher);
    assert.equal(result.ok, false);
    assert.equal(result.retryable, true);
    assert.ok(result.error && !result.error.includes(config.wechatKey));
  }
});

test('服务暂不可用时遵从服务商要求的更长重试间隔', async () => {
  const result = await send('email', config, message, () =>
    new Response('', { status: 503, headers: { 'Retry-After': '7200' } }));
  assert.equal(result.retryable, true);
  assert.equal(result.retryAfterSeconds, 7200);
});

test('限流响应遵从 Retry-After 或 retry_after_seconds，并保留最小退避', async () => {
  for (const [headers, reply, delay] of [
    [{ 'Retry-After': '7200' }, {}, 7200], [{}, { retry_after_seconds: 180 }, 180], [{}, {}, 60]
  ]) {
    const result = await send('wechat', config, message, () => Response.json(reply, { status: 429, headers }));
    assert.equal(result.ok, false);
    assert.equal(result.retryable, true);
    assert.equal(result.retryAfterSeconds, delay);
  }
});

test('拒付、鉴权失败和重定向后停止，不跟随支付流程或泄漏错误原文', async () => {
  for (const status of [302, 400, 401, 402, 403]) {
    let attempts = 0;
    const result = await send('email', config, message, () => {
      attempts++;
      return new Response(config.emailKey, { status });
    });
    assert.equal(attempts, 1);
    assert.equal(result.ok, false);
    assert.equal(result.retryable, false);
    assert.ok(!result.error.includes(config.emailKey));
    if (status === 402) assert.match(result.error, /额度/);
  }
});

test('兼容两种服务的字符串、JSON 和嵌套编号回执', async () => {
  for (const [channel, receipt] of [
    ['wechat', msgId], ['wechat', { data: { msg_id: msgId } }], ['wechat', { errcode: 0 }],
    ['email', 'OK'], ['email', { success: true }], ['email', { message_id: 'demo-message' }]
  ]) {
    const response = typeof receipt === 'string' ? new Response(receipt) : Response.json(receipt);
    assert.deepEqual(await send(channel, config, message, () => response), { ok: true });
  }
});

test('2xx 未确认受理或明确拒绝时不误报、不泄密、不重复发', async () => {
  for (const receipt of [
    '', '<html>403</html>', {}, null, { code: 429, message: 'success' },
    { status: false, code: 0 }, { message: 'send failed', code: 200 },
    { code: 0, success: false }, { status: 'failed', ok: true },
    { code: 200, message: 'invalid key ' + config.wechatKey },
    { error: 'denied ' + config.wechatKey, msg_id: msgId }
  ]) {
    const response = typeof receipt === 'string' ? new Response(receipt) : Response.json(receipt);
    const result = await send('wechat', config, message, () => response);
    assert.equal(result.ok, false);
    assert.equal(result.retryable, false);
    assert.ok(!JSON.stringify(result).includes(config.wechatKey));
  }
});

test('邮件只向订阅密钥绑定的收件箱发信，发信参数不进地址栏', async () => {
  let request;
  const result = await send('email', config, message, (url, init) => {
    request = new Request(url, init);
    return Response.json({ message: 'Email sent successfully' });
  });
  assert.deepEqual(result, { ok: true });
  assert.equal(request.url, 'https://api.xtuis.com/v1/message');
  assert.equal(request.method, 'POST');
  assert.equal(request.redirect, 'manual');
  assert.match(request.headers.get('content-type'), /application\/json/);
  assert.ok(request.headers.has('user-agent'));
  assert.deepEqual(await request.json(), { key: config.emailKey, subject: '评论 更新', body: content });
});

test('推送渠道可独立留空，拒绝完整链接、邮箱地址和非法密钥', () => {
  validatePush({});
  validatePush({ wechatKey: '', emailKey: '' });
  validatePush(config);
  for (const key of ['https://wx.xtuis.cn/demo.send', 'bad/key', 'bad\nkey', 'a'.repeat(257), {}]) {
    assert.throws(() => validatePush({ wechatKey: key }), /微信/);
  }
  for (const key of ['a@example.com', 'https://example.com', 'bad key', 'a'.repeat(513), 123]) {
    assert.throws(() => validatePush({ emailKey: key }), /邮件/);
  }
});

test('微信以表单提交到固定域名，服务返回消息编号表示受理', async () => {
  let request;
  const result = await send('wechat', config, message, (url, init) => {
    request = new Request(url, init);
    return Response.json({ msg_id: msgId });
  });
  assert.deepEqual(result, { ok: true });
  assert.equal(request.url, 'https://wx.xtuis.cn/demo_WX-123.send');
  assert.equal(request.method, 'POST');
  assert.equal(request.redirect, 'manual');
  assert.match(request.headers.get('content-type'), /application\/x-www-form-urlencoded/);
  assert.deepEqual(Object.fromEntries(await request.formData()), { text: '评论 更新', desp: content });
});
