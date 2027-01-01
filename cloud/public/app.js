'use strict';
import {newSalt, passwordProof, passwordHint, passwordIssue} from './password.js?v=4';

const $ = (selector, parent = document) => parent.querySelector(selector);
const clone = name => $('#' + name).content.firstElementChild.cloneNode(true);
const names = { members: '会员专属新视频', comment: '指定评论修改', wechat: '主微信', email: '主邮箱' };
const dialog = $('dialog');
const editor = $('#editor');
const passwordDialog = $('#password-dialog');
const passwordForm = $('#password-form');
const testDialog = $('#push-test');
const modalOpen = () => dialog.open || passwordDialog.open || testDialog.open;
const clock = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
});
const stamp = value => value ? clock.format(new Date(value)) : '尚未检查';
const text = (selector, value, parent) => { $(selector, parent).textContent = value; };

let state;
let busy = false;
let refreshing = false;
let version = 0;
let editing;
let timer;
let toast;

function notify(message = '', error = false) {
  const node = passwordDialog.open ? $('#password-error') : dialog.open ? $('#error') : $('#message');
  clearTimeout(toast);
  node.hidden = !message;
  node.classList.toggle('problem', error);
  node.textContent = message;
  if (dialog.open || passwordDialog.open) node.scrollIntoView({ block: 'nearest' });
  else if (!error) toast = setTimeout(() => { node.hidden = true; }, 4500);
}

function signedIn(value) {
  $('#loading').hidden = true;
  $('#login').hidden = value;
  $('#dashboard').hidden = !value;
  $('#account').hidden = !value;
  if (!value) {
    clearInterval(timer);
    if (dialog.open) dialog.close();
    if (passwordDialog.open) passwordDialog.close();
    if (testDialog.open) testDialog.close();
    state = undefined;
    for (const id of ['task-list', 'events', 'channels']) $('#' + id).replaceChildren();
    $('#password').value = '';
    $('#password').focus();
  }
}

async function api(path, body) {
  const options = { cache: 'no-store', signal: AbortSignal.timeout(55000) };
  if (body !== undefined) {
    options.method = 'POST';
    options.headers = { 'Content-Type': 'application/json' };
    options.body = JSON.stringify(body);
  }
  const response = await fetch('/api/' + path, options);
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) {
    const error = new Error(result?.error || result?.message || '服务暂时不可用，请刷新后重试。');
    error.status = response.status;
    throw error;
  }
  return result;
}

function report(error, initial = false) {
  if (error.status === 401) {
    const expired = !!state;
    signedIn(false);
    if (initial) return;
    if (expired) return notify('登录已过期，请重新登录。', true);
  }
  if (initial) signedIn(false);
  let message = error.message;
  if (error.name === 'TimeoutError') message = '请求超时，请先刷新面板确认结果。';
  if (error instanceof TypeError) message = '无法连接云端，请检查网络后重试。';
  notify(message, true);
}

// Mutations invalidate any outstanding status request, including one started before a logout.
async function action(fn) {
  if (busy) return;
  busy = true;
  version++;
  notify();
  document.body.setAttribute('aria-busy', 'true');
  try {
    await fn();
  } catch (error) {
    report(error);
  } finally {
    busy = false;
    document.body.removeAttribute('aria-busy');
  }
}

async function refresh(initial = false, manual = false) {
  if (busy || refreshing || modalOpen() || (!initial && !state)) return;
  refreshing = true;
  const start = version;
  try {
    const next = await api('status');
    if (version !== start || modalOpen()) return;
    render(next);
    if (initial) {
      setPolling();
      if (auth) notify(auth === 'ok' ? '会员账号已授权。' : authProblem(), auth !== 'ok');
    } else if (manual) notify('面板已刷新。');
    else if ($('#message').classList.contains('problem')) notify();
  } catch (error) {
    if (version === start && !modalOpen()) report(error, initial);
  } finally {
    refreshing = false;
  }
}

function setPolling() {
  clearInterval(timer);
  const seconds = Number($('#poll').value);
  if (seconds) timer = setInterval(() => {
    if (!document.hidden) refresh();
  }, seconds * 1000);
}

function badge(node, label, tone = '') {
  node.textContent = label;
  node.dataset.tone = tone;
}

function youtubeLink(node, value) {
  node.hidden = true;
  node.removeAttribute('href');
  try {
    const url = new URL(value);
    if (!['https://www.youtube.com', 'https://youtube.com', 'https://youtu.be'].includes(url.origin)) return;
    node.href = url.href;
    node.hidden = false;
    return url;
  } catch { /* No target configured yet. */ }
}

// The saved fixed link remains available when the task follows the playlist.
const source = task => task.mode === 'latest' ? state.members.target : task.target;

async function saveConfig(patch) {
  if (patch.comment?.enabled && patch.comment.mode === 'latest' &&
      (state.comment.mode !== 'latest' || !state.comment.baseline)) {
    notify('正在读取最新会员视频和博主评论，首次建立基准需要几秒钟…');
  }
  render(await api('config', patch));
}

function switchControl(node, kind, enabled, name = names[kind]) {
  const toggle = $('input', node);
  toggle.checked = enabled;
  toggle.setAttribute('aria-label', '启用' + name);
  toggle.addEventListener('change', () => {
    const value = toggle.checked;
    toggle.checked = enabled;
    if (busy) return;
    if (value && !(source(state[kind]) || state[kind].configured)) return openEditor(kind, true);
    if (!value && !confirmDisable(kind)) return;
    action(async () => {
      const patch = { enabled: value };
      if (kind === 'comment' && state.comment.mode === 'latest') patch.mode = 'latest';
      await saveConfig({ [kind]: patch });
      notify(name + (value ? '已启用。' : '已停用。'));
    });
  });
  const edit = $('button:not(.test-channel)', node);
  edit.setAttribute('aria-label', '配置' + name);
  edit.onclick = () => openEditor(kind);
}

function confirmDisable(kind) {
  const task = state[kind];
  if (task.baseline) return confirm('停用会清除这项任务的基准。重新启用时不会补发停用期间的变化。确认停用？');
  if (task.configured) {
    const note = state.wechat.sync ? 'Google 外部告警不受影响。' : '';
    return confirm('停用会取消这一渠道待发送的提醒。' + note + '确认停用' + names[kind] + '推送？');
  }
  return true;
}

function status(task) {
  if (!task.enabled) return ['已停用'];
  if (!source(task)) return ['待设置目标', 'pending'];
  if (task.failures > 0) return ['连续失败 ' + task.failures + ' 次', 'danger'];
  if (task.error) return ['读取失败', 'danger'];
  if (!task.ready) return state.google.expired ? ['待重新授权', 'danger'] : ['待接入', 'pending'];
  if (!task.baseline) return ['待首次读取', 'pending'];
  if (Date.now() - Date.parse(task.checkedAt) > (state.interval * 2 + 2) * 60000) return ['检查延迟', 'pending'];
  return ['监控中', 'on'];
}

function taskRow(kind) {
  const task = state[kind];
  const node = clone('task');
  const members = kind === 'members';
  const latest = task.mode === 'latest';
  const title = latest ? '最新会员视频 · 博主评论' : names[kind];
  node.dataset.kind = kind;
  $('use', node).setAttribute('href', members ? '#play' : '#bubble');
  text('h3', title, node);
  switchControl(node, kind, task.enabled, title);
  const target = youtubeLink($('a', node), latest ? task.videoUrl : task.target);
  if (target) {
    const id = target.searchParams.get(latest ? 'v' : members ? 'list' : 'lc');
    text('a span', (latest ? '当前视频 ' : members ? '列表 ' : '评论 ') + id, node);
    $('a', node).title = target.href;
  }
  if (latest && Number.isInteger(task.authorCount)) {
    $('.author-count', node).hidden = false;
    text('.author-count', '博主一级评论 ' + task.authorCount + ' 条', node);
  }
  badge($('.badge', node), ...status(task));
  text('.diagnosis small', task.checkedAt ? '上次检查 ' + stamp(task.checkedAt) : '尚未检查', node);
  let summary = task.error || task.summary;
  if (!source(task)) summary = members || latest ? '请在会员专属新视频中设置播放列表。' : '请设置带评论编号的链接。';
  else if (!task.ready && !task.error) summary = state.google.expired ? '重新授权会员账号后可继续检查。'
    : members ? '请配置 API 密钥或授权会员账号。' : '请在 Google 接入中授权会员账号。';
  else if (!summary) summary = task.enabled ? '等待云端首次读取。' : '启用后开始检查。';
  if (task.error && task.successAt) summary += ' 上次成功 ' + stamp(task.successAt);
  text('p', summary, node);
  $('p', node).classList.toggle('problem', !!task.error);
  $('.tip', node).hidden = members;
  if (!members) text('.tip', latest
    ? '跟随最新视频，提醒博主一级评论的新增、修改和持续不可见。'
    : '跟踪这条评论的修改和持续不可见。要关注另一条评论，请更新链接。', node);
  return node;
}

function showWechatSync(node, sync) {
  if (sync.state === 'confirmed' && sync.confirmedAt) {
    node.textContent = 'Google 外部监控已同步 · ' + stamp(sync.confirmedAt);
  } else if (sync.state === 'pending') {
    const delayed = Date.now() - Date.parse(sync.changedAt) > 15 * 60000;
    node.classList.toggle('problem', delayed);
    node.textContent = delayed ? '超过 15 分钟仍未确认，请检查 Google 外部监控的执行记录。'
      : '等待 Google 外部监控确认，通常约需 5 分钟。';
  } else if (sync.state === 'empty') {
    node.textContent = 'Google 外部监控保留上次保存的 Token。';
  } else return;
  node.hidden = false;
}

function channelRow(kind) {
  const node = clone('channel');
  const channel = state[kind];
  node.dataset.kind = kind;
  $('use', node).setAttribute('href', kind === 'wechat' ? '#wechat' : '#mail');
  text('h3', names[kind], node);
  text('small', channel.configured ? (channel.enabled ? '已启用' : '已停用') : '未配置', node);
  if (kind === 'wechat' && channel.sync) showWechatSync($('.wechat-sync', node), channel.sync);
  switchControl(node, kind, channel.enabled);
  if (channel.configured && channel.enabled) {
    const test = $('.test-channel', node);
    test.hidden = false;
    test.setAttribute('aria-label', '测试' + names[kind]);
    test.onclick = () => openTest(kind);
  }
  return node;
}

testDialog.oncancel = event => { if (busy) event.preventDefault(); };
testDialog.onclose = () => {
  if (testDialog.open) return;
  $('#test-tracking').removeAttribute('href');
  $('#test-tracking').hidden = true;
  $('#test-confirm').onclick = null;
};

function openTest(kind) {
  if (busy || modalOpen() || !state[kind].enabled || !state[kind].configured) return;
  const send = $('#test-confirm');
  const cancel = $('#test-cancel');
  const result = $('#test-result');
  const tracking = $('#test-tracking');
  text('#test-title', '测试' + names[kind]);
  text('#test-description', '本次只向' + names[kind] + '发送一条测试消息。');
  result.hidden = true;
  tracking.hidden = true;
  send.hidden = false;
  cancel.textContent = '取消';
  send.onclick = () => action(async () => {
    // Consume this confirmation once, even if the service response is lost.
    send.onclick = null;
    send.hidden = true;
    cancel.disabled = true;
    result.hidden = false;
    result.classList.remove('problem');
    result.textContent = '正在发送…';
    const uncertain = '无法确认发送结果，请先核对' + names[kind] + '，不要重复发送。';
    try {
      const reply = await api('test-push', { channel: kind, requestId: crypto.randomUUID() });
      result.textContent = reply.message || uncertain;
      result.classList.toggle('problem', !reply.ok);
      if (kind === 'wechat' && reply.ok && typeof reply.trackingId === 'string'
          && /^wx_\d{14}_[a-f0-9]{16}$/i.test(reply.trackingId)) {
        tracking.href = 'https://msgstatus.xtuis.cn/status/' + reply.trackingId;
        tracking.hidden = false;
      }
    } catch (error) {
      if (error.status === 401) throw error;
      result.textContent = error.status >= 400 && error.status < 500 ? error.message : uncertain;
      result.classList.add('problem');
    } finally {
      cancel.disabled = false;
      cancel.textContent = '关闭';
      cancel.focus();
    }
  });
  testDialog.showModal();
}

function eventRow(event) {
  const node = clone('event');
  $('time', node).dateTime = event.time;
  text('time', stamp(event.time), node);
  text('strong', event.title, node);
  text('p', event.body, node);
  text('span:first-child', '微信 · ' + event.wechat, node);
  text('span:last-child', '邮件 · ' + event.email, node);
  if (event.kind === 'alert') {
    node.dataset.kind = 'alert';
    $('a', node).remove();
  } else youtubeLink($('a', node), event.url);
  return node;
}

function render(next) {
  const old = state;
  state = next;
  signedIn(true);
  const active = [state.members, state.comment].filter(task => task.enabled);
  const ready = active.filter(task => task.ready);
  const running = ready.filter(task => status(task)[1] === 'on');
  const newest = active.map(task => task.checkedAt).filter(Boolean).sort().at(-1);
  const health = $('#health');
  const google = state.google;
  if (!active.length) badge(health, '已停用');
  else if (google.expired) badge(health, 'Google 授权失效', 'danger');
  else if (active.some(task => task.error || task.failures > 0)) badge(health, '需处理', 'danger');
  else if (!ready.length) badge(health, '待配置', 'pending');
  else if (running.length === active.length) badge(health, '运行中', 'on');
  else if (active.some(task => !task.ready)) badge(health, '部分待配置', 'pending');
  else if (active.some(task => status(task)[0] === '检查延迟')) badge(health, '检查延迟', 'pending');
  else badge(health, '等待检查', 'pending');

  text('#schedule', !active.length ? '开启下方任务，开始云端检查。'
    : google.expired ? '请打开「Google 接入」的配置，点击「重新授权」以恢复需要会员账号的监控。'
    : !ready.length ? '请先完成监控目标和 Google 接入设置。'
    : '每 ' + state.interval + ' 分钟检查一次，电脑关机或休眠时继续运行。');
  text('#last-check', newest ? '最近检查 ' + stamp(newest) + ' · 北京时间' : '尚无检查记录');
  text('#frequency span', '每 ' + state.interval + ' 分钟');
  $('#check').disabled = !ready.length;
  text('#total', active.length + ' / 2 已启用');
  $('#task-list').replaceChildren(taskRow('members'), taskRow('comment'));
  $('#channels').replaceChildren(channelRow('wechat'), channelRow('email'));
  $('#alert-policy').hidden = !(state.alertThreshold > 0);
  text('#alert-threshold', state.alertThreshold ?? '');
  badge($('#key-status'), google.apiKey ? '已配置' : '未配置', google.apiKey ? 'on' : '');
  if (google.expired) badge($('#oauth-status'), '授权失效', 'danger');
  else if (google.connected) badge($('#oauth-status'), '已授权', 'on');
  else if (google.clientId && google.clientSecret) badge($('#oauth-status'), '待授权', 'pending');
  else badge($('#oauth-status'), '未配置');
  if (JSON.stringify(old?.events) !== JSON.stringify(next.events)) {
    $('#events').replaceChildren(...next.events.map(eventRow));
    $('#empty').hidden = !!next.events.length;
  }
}

function secretField(container, key, label, stored) {
  const node = clone('secret');
  const input = $('input', node);
  const clear = $('.clear input', node);
  text('label', label, node);
  $('label', node).htmlFor = key;
  input.id = key;
  input.placeholder = stored ? '已保存，留空保持不变' : '尚未设置';
  input.dataset.secret = key;
  $('.clear', node).hidden = !stored;
  clear.onchange = () => { input.disabled = clear.checked; validateOAuth(); };
  input.oninput = validateOAuth;
  $(container).append(node);
}

function secrets() {
  const result = {};
  for (const input of editor.querySelectorAll('[data-secret]')) {
    if (input.disabled || input.value.trim()) result[input.id] = input.disabled ? '' : input.value.trim();
  }
  return result;
}

function validateOAuth() {
  if (editing !== 'google') return;
  const dirty = Object.keys(secrets()).length > 0;
  $('#connect').disabled = dirty || !state.google.clientId || !state.google.clientSecret;
  $('#disconnect').disabled = dirty;
}

function clearFields() {
  editor.reset();
  for (const id of ['push-key', 'api-key', 'credentials']) $('#' + id).replaceChildren();
  $('#error').hidden = true;
}

function displayTarget() {
  const latest = editing === 'comment' && $('#latest').checked;
  $('#comment-mode').hidden = editing !== 'comment';
  $('#latest-info').hidden = !latest;
  $('#link-settings').hidden = $('#link').disabled = latest;
  text('#baseline-note', latest
    ? '首次启用时，保存会先读取当前视频，已有评论不提醒。原指定链接会保留。'
    : '停用任务或更换目标会清除基准，下次首次成功读取时不发提醒。');
  if (latest) {
    const setup = !state.members.target ? '请先在「会员专属新视频」中设置会员专享播放列表。'
      : !state.google.connected ? '请先在「Google 接入」中授权会员账号。' : '';
    $('#latest-setup').hidden = !setup;
    text('#latest-setup', setup);
  }
}
$('#comment-mode').onchange = displayTarget;

function openEditor(kind, enable = false) {
  if (busy && !dialog.open) return;
  clearFields();
  editing = kind;
  const section = ['members', 'comment'].includes(kind) ? 'target'
    : ['wechat', 'email'].includes(kind) ? 'push' : kind;
  for (const field of editor.querySelectorAll('fieldset')) {
    field.hidden = field.disabled = field.id !== section;
  }
  const current = state[kind];
  if (section === 'target') {
    const members = kind === 'members';
    text('#dialog-title', members ? names[kind] : '评论监控');
    $('#latest').checked = current.mode === 'latest';
    $('#fixed').checked = !$('#latest').checked;
    displayTarget();
    text('label[for="link"]', members ? '会员专享播放列表链接或编号' : '评论链接');
    $('#link').value = current.target || '';
    $('#link').placeholder = members ? 'https://www.youtube.com/playlist?list=UUMO…' : 'https://www.youtube.com/watch?v=…&lc=…';
    text('#example', members ? '请使用含 UUMO 开头列表编号的链接，普通频道页无法用于这项监控。'
      : '在 YouTube 点击评论旁的发布时间，复制含 v 和 lc 参数的地址。连续两次确认不可见时提醒一次。');
    $('#enabled').checked = enable || current.enabled;
  } else if (section === 'push') {
    const wechat = kind === 'wechat';
    text('#dialog-title', names[kind] + '推送');
    text('#provider', wechat ? '填写主微信在虾推啥（xtuis.cn）公众号收到的 Token。'
      : '填写主邮箱收到的 xtuis.com 订阅确认邮件中的 API Key。');
    secretField('#push-key', kind + 'Key', wechat ? '微信 Token' : '邮件 API Key', current.configured);
    $('#sync-note').hidden = !wechat || !state.wechat.sync;
    $('#sending').checked = enable || current.enabled;
  } else if (section === 'google') {
    text('#dialog-title', 'Google 接入');
    $('#redirect').value = current.redirectUri;
    secretField('#api-key', 'apiKey', 'YouTube API 密钥', current.apiKey);
    secretField('#credentials', 'clientId', '客户端 ID', current.clientId);
    secretField('#credentials', 'clientSecret', '客户端密钥', current.clientSecret);
    $('#disconnect').hidden = !current.connected && !current.expired;
    text('#connect', current.connected || current.expired ? '重新授权' : '授权会员账号');
    validateOAuth();
  } else {
    text('#dialog-title', '云端检查间隔');
    $('#interval').value = state.interval;
  }
  if (!dialog.open) dialog.showModal();
}

function changes() {
  if (editing === 'timing') return { interval: $('#interval').valueAsNumber };
  if (editing === 'members' || editing === 'comment') {
    const enabled = $('#enabled').checked;
    if (editing === 'comment' && $('#latest').checked) return { comment: { enabled, mode: 'latest' } };
    const target = $('#link').value.trim();
    return editing === 'comment' ? { comment: { enabled, mode: 'fixed', target } } : { members: { enabled, target } };
  }
  const values = secrets();
  if (editing === 'google') return { secrets: values };
  const removing = values[editing + 'Key'] === '';
  return { [editing]: { enabled: !removing && $('#sending').checked }, secrets: values };
}

editor.onsubmit = event => {
  event.preventDefault();
  const patch = changes();
  if (patch[editing]?.enabled === false && state[editing]?.enabled && !confirmDisable(editing)) return;
  if (Object.values(patch.secrets || {}).includes('') && !confirm('确认清除选中的密钥？相关任务或推送可能停止。')) return;
  action(async () => {
    await saveConfig(patch);
    if (editing === 'google' && !state.google.connected && state.google.clientId && state.google.clientSecret) {
      openEditor('google');
      notify('设置已保存。点击「' + $('#connect').textContent + '」继续。');
    } else {
      dialog.close();
      notify('设置已保存。');
    }
  });
};

dialog.onclose = clearFields;
dialog.oncancel = event => { if (busy) event.preventDefault(); };
$('#close-dialog').onclick = $('#cancel').onclick = () => { if (!busy) dialog.close(); };
$('#frequency').onclick = () => openEditor('timing');
$('#open-google').onclick = () => openEditor('google');
for (const preset of $('#presets').children) preset.onclick = () => { $('#interval').value = preset.value; };

$('#copy').onclick = async () => {
  const field = $('#redirect');
  try {
    await navigator.clipboard.writeText(field.value);
    notify('重定向地址已复制。');
  } catch {
    field.select();
    notify('浏览器未允许复制，请手动复制已选中的地址。', true);
  }
};
$('#connect').onclick = () => action(async () => {
  const url = new URL((await api('connect', {})).url);
  if (url.origin !== 'https://accounts.google.com') throw new Error('授权地址无效。');
  location.assign(url.href);
});
$('#disconnect').onclick = () => {
  if (!confirm('断开将撤销 Google 授权，清空两项任务的基准和提醒记录。评论监控需要重新授权。确认断开？')) return;
  action(async () => {
    render(await api('disconnect', {}));
    dialog.close();
    notify('已断开会员授权。');
  });
};

function showPasswordHint() {
  const value = $('#new-password').value;
  const issue = value && passwordIssue(value);
  text('#password-rules', issue || passwordHint);
  $('#password-rules').classList.toggle('problem', Boolean(issue));
  $('#new-password').setAttribute('aria-invalid', String(Boolean(issue)));
  return issue;
}
passwordForm.oninput = () => {
  $('#password-error').hidden = true;
  showPasswordHint();
};

function openPassword(recover) {
  if (busy) return;
  notify();
  passwordForm.reset();
  showPasswordHint();
  $('#current-fields').hidden = $('#current-fields').disabled = recover;
  $('#recovery-fields').hidden = $('#recovery-fields').disabled = !recover;
  text('#password-title', recover ? '重置管理密码' : '修改管理密码');
  text('#password-effect', recover
    ? '重置后此浏览器将自动登录，其他设备需要重新登录。'
    : '修改后此浏览器保持登录，其他设备需要重新登录。原始口令仅用于重置密码。');
  text('#password-submit', recover ? '重置并登录' : '保存新密码');
  passwordDialog.showModal();
  $(recover ? '#recovery-key' : '#current-password').focus();
}

$('#change-password').onclick = () => openPassword(false);
$('#forgot-password').onclick = () => openPassword(true);
passwordDialog.oncancel = event => { if (busy) event.preventDefault(); };
$('#password-close').onclick = $('#password-cancel').onclick = () => { if (!busy) passwordDialog.close(); };
passwordDialog.onclose = () => {
  passwordForm.reset();
  $('#password-error').hidden = true;
};
passwordForm.onsubmit = event => {
  event.preventDefault();
  const recover = !$('#recovery-fields').disabled;
  const newPassword = $('#new-password').value;
  if (showPasswordHint()) {
    $('#new-password').focus();
    return;
  }
  if (newPassword !== $('#confirm-password').value) {
    $('#confirm-password').focus();
    return notify('两次输入的新密码不一致。', true);
  }
  action(async () => {
    const current = $(recover ? '#recovery-key' : '#current-password').value;
    if (current === newPassword) throw new Error('请使用不同于原密码或口令的新密码。');
    const salt = newSalt();
    const update = {salt, newPassword:await passwordProof(newPassword,salt)};
    if (recover) await api('recover', { recoveryKey: current, ...update });
    else {
      const loginInfo = await api('login-info');
      await api('password', { currentPassword: await passwordProof(current,loginInfo.salt), ...update });
    }
    passwordDialog.close();
    if (recover) {
      $('#password').value = '';
      render(await api('status'));
      setPolling();
    }
    notify(recover ? '密码已重置，已自动登录。' : '管理密码已修改，其他登录会话已失效。');
  });
};

$('#login-form').onsubmit = event => {
  event.preventDefault();
  action(async () => {
    const field = $('#password');
    try {
      const value = field.value;
      const loginInfo = await api('login-info');
      await api('login', { password: await passwordProof(value,loginInfo.salt) });
      render(await api('status'));
      setPolling();
    } finally {
      field.value = '';
    }
  });
};
$('#logout').onclick = () => action(async () => {
  await api('logout', {});
  signedIn(false);
});
$('#check').onclick = () => action(async () => {
  notify('正在检查已就绪的任务…');
  render(await api('check', {}));
  notify('本轮检查已完成，请查看各项结果。');
});
$('#reload').onclick = () => refresh(false, true);
$('#poll').onchange = setPolling;
const auth = new URL(location.href).searchParams.get('auth');
const authReason = new URL(location.href).searchParams.get('reason');
function authProblem() {
  const help = {
    session: '网页登录状态已变化，请在同一个浏览器重新授权。',
    expired: '授权已超时，请重新授权。',
    redirect_uri_mismatch: '请核对 Web 客户端的重定向地址。',
    invalid_client: '请核对客户端 ID 和密钥是否为同一组。',
    invalid_grant: '授权码已失效，请重新连接。',
    scope: '未获得 YouTube 评论权限，请核对授权范围。',
    no_refresh: 'Google 未返回离线授权，请重新连接。',
    access_denied: '没有授予访问权限。',
    network: '无法连接 Google 授权服务，请稍后再试。'
  };
  const code = /^[a-z0-9_]{1,32}$/.test(authReason || '') ? authReason : 'unknown';
  const detail = Object.hasOwn(help,code) ? help[code] : '请核对 Google 接入配置后重新授权。';
  return '授权未完成（' + code + '）。' + detail;
}
if (auth) history.replaceState(null, '', location.pathname);
refresh(true);
