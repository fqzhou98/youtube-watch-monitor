const API = 'http://127.0.0.1:18964';
const ALARM = 'watch-scheduler';
const OWNED = 'ownedTabs';
let stateQueue = Promise.resolve();

async function serialize(action) {
  const previous = stateQueue;
  let release;
  stateQueue = new Promise(resolve => { release = resolve; });
  await previous;
  try { return await action(); } finally { release(); }
}

let readerTimer, pumping = false;

function scheduler(force = false) { return serialize(() => runScheduler(force)).finally(startReaderPump); }

function startReaderPump() {
  if (!readerTimer) readerTimer = setInterval(pumpReaders, 1500);
}

async function pumpReaders() {
  if (pumping) return;
  pumping = true;
  try {
    const { enabled, taskEntries = {} } = await chrome.storage.local.get(['enabled', 'taskEntries']);
    const running = enabled ? Object.values(taskEntries).filter(entry => entry.running && entry.tabId) : [];
    if (!running.length) { clearInterval(readerTimer); readerTimer = undefined; return; }
    for (const entry of running) {
      try { await chrome.tabs.sendMessage(entry.tabId, { type: 'monitor-tick', scanId: entry.scanId }); }
      catch { /* Content scripts are temporarily unavailable during navigation. */ }
    }
  } finally { pumping = false; }
}

async function request(path, body, code) {
  if (!code) code = (await chrome.storage.local.get('pairCode')).pairCode;
  if (!code) throw new Error('请先填写本机配对码');
  const response = await fetch(API + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Monitor-Token': code },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) throw new Error(response.status === 401 ? '配对码错误' : `本机程序返回 ${response.status}，请确认两端均已升级`);
  return response.json();
}

function taskURL(task, resolvedURL) {
  const url = new URL(resolvedURL || task.url);
  url.searchParams.delete('qoderWatchTask');
  if (task.mode === 'comment') url.searchParams.set('lc', task.commentId);
  return url.href;
}

function samePage(actualURL, expectedURL) {
  try {
    const actual = new URL(actualURL || '');
    const expected = new URL(expectedURL);
    return actual.origin === 'https://www.youtube.com' && actual.origin === expected.origin &&
      actual.pathname === expected.pathname &&
      actual.searchParams.get('v') === expected.searchParams.get('v') &&
      actual.searchParams.get('list') === expected.searchParams.get('list');
  } catch { return false; }
}

// 一个任务可能合法地停在多个页面上：频道页、已解析出的会员专享列表页、上一次导航目标，
// 以及导航尚未提交时的旧地址。判断“这个页面还属于本任务吗”必须按集合来，不能只比一个 URL，
// 否则两步跳转期间会被误判成“标签页不可用”，进而多开一个标签页。
function pageURLs(task, entry) {
  return [taskURL(task), entry?.resolvedURL ? taskURL(task, entry.resolvedURL) : undefined, entry?.tabURL].filter(Boolean);
}

function isTaskPage(actualURL, task, entry) {
  if (pageURLs(task, entry).some(expected => samePage(actualURL, expected))) return true;
  if (task.mode !== 'members') return false;
  try {
    const actual = new URL(actualURL || ''), home = new URL(task.url);
    return home.origin === 'https://www.youtube.com' && actual.origin === home.origin &&
      (actual.pathname === home.pathname || actual.pathname.startsWith(home.pathname + '/'));
  } catch { return false; }
}

function ownedTab(tab, task, entry) {
  return tab.id === entry.tabId && isTaskPage(tab.url, task, entry);
}

async function liveTab(tabId) {
  if (!tabId) return null;
  try { return await chrome.tabs.get(tabId); } catch { return null; }
}

// 取回属于本任务的标签页：优先用记录的那个，其次认领注册表里的其它同类标签页。
// 只有确实一个都不存在时才允许新建，这样“一项任务一个标签页”是结构性保证而不是运气。
async function claimTab(task, entry, owned, entries) {
  const reserved = new Set(Object.entries(entries)
    .filter(([id]) => id !== task.id)
    .map(([, other]) => other.tabId));
  const current = await liveTab(entry.tabId);
  if (current && !reserved.has(current.id) &&
      (owned[current.id] === task.id ||
       (owned[current.id] === undefined && isTaskPage(current.pendingUrl || current.url, task, entry)))) return current;
  for (const [key, taskId] of Object.entries(owned)) {
    if (taskId !== task.id || reserved.has(Number(key))) continue;
    const tab = await liveTab(Number(key));
    if (tab) return tab;
    delete owned[key];
  }
  // Chrome can expose restored or navigating pages only through pendingUrl.
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    if (reserved.has(tab.id) || owned[tab.id] !== undefined) continue;
    if (!isTaskPage(tab.pendingUrl, task, entry) && !isTaskPage(tab.url, task, entry)) continue;
    if (isOurTab(tab, owned) || await markedAsMonitor(tab.id)) return tab;
  }
  return null;
}

function isOurTab(tab, owned) {
  return owned[tab.id] !== undefined ||
    (tab.mutedInfo?.muted === true && tab.mutedInfo.extensionId === chrome.runtime.id);
}

// 页面里的标记：只要这个标签页真的被我们当过监控页，DOM 上就会带着记号。
// 它不依赖标签页编号和静音状态——浏览器重排编号、静音状态丢失时仍然认得出来。
async function markTab(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, func: () => { document.documentElement.dataset.qoderMonitor = '1'; } });
  } catch { /* 页面还没加载出来；content.js 收到下一轮 tick 时会补上标记 */ }
}

async function markedAsMonitor(tabId) {
  try {
    const [hit] = await chrome.scripting.executeScript({ target: { tabId }, func: () => document.documentElement?.dataset?.qoderMonitor === '1' });
    return hit?.result === true;
  } catch { return false; }
}

// 清理历史遗留的重复标签页：同一项任务只保留 entry.tabId 那一个。
async function closeLeakedTabs(tasks, entries, owned) {
  let closed = 0;
  try {
    const tabs = await chrome.tabs.query({});
    const keep = new Set(Object.values(entries).map(entry => entry.tabId).filter(Boolean));
    for (const tab of tabs) {
      if (keep.has(tab.id)) continue;
      if (owned[tab.id] === undefined &&
          !tasks.some(task => isTaskPage(tab.pendingUrl || tab.url, task, entries[task.id]))) continue;
      if (!isOurTab(tab, owned) && !(await markedAsMonitor(tab.id))) continue;
      try { await chrome.tabs.remove(tab.id); } catch { continue; }
      delete owned[tab.id];
      closed++;
    }
    if (closed) await chrome.storage.local.set({ [OWNED]: owned });
  } catch { /* 查询失败时保持现状，下次再清 */ }
  return closed;
}

async function setSummary(tasks, entries) {
  await chrome.storage.local.set({
    summary: tasks.map(task => ({
      id: task.id, name: task.name, mode: task.mode, intervalSeconds: task.intervalSeconds,
      status: entries[task.id]?.status || '等待检查', checkedAt: entries[task.id]?.checkedAt || ''
    }))
  });
}

async function runScheduler(force = false) {
  try {
    const saved = await chrome.storage.local.get(['enabled', 'taskEntries', 'forceCheck', 'tasks', OWNED]);
    if (!saved.enabled) return;
    const config = await request('/tasks');
    if (config.version !== 2 || !Array.isArray(config.tasks)) throw new Error('请先启动新版多任务监控程序');
    const tasks = config.tasks.filter(task => task.enabled);
    const entries = saved.taskEntries || {};
    const owned = saved[OWNED] || {};
    if (config.forceCheck !== saved.forceCheck) force = true;
    for (const id of Object.keys(entries)) {
      const configured = config.tasks.find(task => task.id === id);
      if (configured?.enabled) continue;
      delete entries[id];
    }
    // 即使这一轮所有任务都还没到点，也要把清理与重建结果落盘，避免下次又从旧状态重新推导。
    await chrome.storage.local.set({ taskEntries: entries, tasks });
    for (const task of tasks) {
      let entry = entries[task.id];
      if (!entry || entry.revision !== task.revision) {
        const key = task.mode + '|' + task.url;
        entry = {
          tabId: entry?.tabId, tabURL: entry?.tabURL,
          resolvedURL: entry?.resolvedKey === key ? entry?.resolvedURL : undefined, resolvedKey: key,
          running: entry?.running, startedAt: entry?.startedAt, scanId: entry?.scanId,
          revision: task.revision, nextAt: 0, status: '任务配置已更新'
        };
        entries[task.id] = entry;
      }
      if (entry.running && Date.now() - entry.startedAt < 165000) continue;
      if (entry.running) {
        entry.running = false;
        entry.status = '页面超时，保留上次正常内容';
        await request('/observe', { taskId: task.id, revision: task.revision, scanId: entry.scanId, ok: false, error: entry.status });
      }
      if (!force && Date.now() < (entry.nextAt || 0)) continue;
      entry.scanId = crypto.randomUUID();
      entry.startedAt = Date.now();
      entry.running = true;
      entry.nextAt = Date.now() + task.intervalSeconds * 1000;
      entry.status = '正在加载页面…';
      entries[task.id] = entry;
      await chrome.storage.local.set({ taskEntries: entries, tasks, [OWNED]: owned });
      try {
        const tab = await claimTab(task, entry, owned, entries);
        const targetURL = taskURL(task, entry.resolvedURL);
        const selected = tab || await chrome.tabs.create({ url: 'about:blank', active: false });
        entry.tabId = selected.id;
        entry.tabURL = targetURL;
        owned[selected.id] = task.id;
        await chrome.storage.local.set({ taskEntries: entries, [OWNED]: owned });
        await chrome.tabs.update(entry.tabId, { muted: true });
        if (!tab) {
          await chrome.tabs.update(selected.id, { url: targetURL });
        } else if (tab.pendingUrl !== targetURL) {
          if (tab.pendingUrl || !samePage(tab.url, targetURL) ||
              (task.mode === 'comment' && new URL(tab.url).searchParams.get('lc') !== task.commentId)) {
            await chrome.tabs.update(tab.id, { url: targetURL });
          } else await chrome.tabs.reload(tab.id);
        }
        await markTab(entry.tabId);
      } catch (error) {
        entry.running = false;
        entry.status = `加载失败：${error.message}`;
        await request('/observe', { taskId: task.id, revision: task.revision, scanId: entry.scanId, ok: false, error: entry.status });
      }
      await chrome.storage.local.set({ taskEntries: entries, [OWNED]: owned });
    }
    await closeLeakedTabs([...config.tasks, ...(saved.tasks || [])], entries, owned);
    const latest = (await chrome.storage.local.get('taskEntries')).taskEntries || entries;
    await setSummary(tasks, latest);
    await chrome.storage.local.set({ forceCheck: config.forceCheck, status: tasks.length ? `已同步 ${tasks.length} 项任务，按各自间隔检查` : '当前没有启用的任务，请在桌面程序中添加或启用' });
    await chrome.action.setBadgeText({ text: tasks.length ? String(tasks.length) : '0' });
    await chrome.action.setBadgeBackgroundColor({ color: '#167548' });
  } catch (error) {
    await chrome.storage.local.set({ status: `${error.message}（请确认桌面程序已启动）` });
    await chrome.action.setBadgeText({ text: '!' });
    await chrome.action.setBadgeBackgroundColor({ color: '#b45309' });
  }
}

async function senderTask(sender) {
  const saved = await chrome.storage.local.get(['enabled', 'tasks', 'taskEntries']);
  if (!saved.enabled || !sender.tab) return null;
  const task = (saved.tasks || []).find(item => saved.taskEntries?.[item.id]?.tabId === sender.tab.id);
  if (!task) return null;
  const entry = saved.taskEntries[task.id];
  return ownedTab(sender.tab, task, entry) && entry.running ? { task, entry, saved } : null;
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  (async () => {
    if (['monitor-config', 'member-list', 'observation'].includes(message.type)) {
      return serialize(async () => {
        const match = await senderTask(sender);
        if (!match) return { ignored: true };
        const { task, entry } = match;
        if (message.type === 'monitor-config') return { task, scanId: entry.scanId };
        if (message.scanId !== entry.scanId) return { ignored: true };
        if (message.type === 'member-list') {
          const resolved = new URL(message.url);
          if (task.mode !== 'members' || resolved.origin !== 'https://www.youtube.com' || resolved.pathname !== '/playlist' || !/^UUMO[A-Za-z0-9_-]{20,}$/.test(resolved.searchParams.get('list') || '')) throw new Error('不是有效的会员专享列表');
          entry.resolvedURL = `https://www.youtube.com/playlist?list=${encodeURIComponent(resolved.searchParams.get('list'))}`;
          entry.resolvedKey = task.mode + '|' + task.url;
          entry.tabURL = taskURL(task, entry.resolvedURL);
          const saved = await chrome.storage.local.get(['taskEntries', OWNED]);
          saved.taskEntries[task.id] = entry;
          const owned = saved[OWNED] || {};
          owned[sender.tab.id] = task.id;
          await chrome.storage.local.set({ taskEntries: saved.taskEntries, [OWNED]: owned });
          await chrome.tabs.update(sender.tab.id, { url: taskURL(task, entry.resolvedURL), muted: true });
          await markTab(sender.tab.id);
          return { ok: true };
        }
        const payload = { ...message.payload, taskId: task.id, revision: task.revision, scanId: entry.scanId };
        const result = await request('/observe', payload);
        const saved = await chrome.storage.local.get('taskEntries');
        const current = saved.taskEntries?.[task.id];
        if (current?.scanId === entry.scanId) {
          current.running = false;
          current.checkedAt = new Date().toISOString();
          current.status = result.status;
          await chrome.storage.local.set({ taskEntries: saved.taskEntries, checkedAt: current.checkedAt });
          await setSummary(match.saved.tasks, saved.taskEntries);
        }
        return { ok: true };
      });
    }
    if (sender.tab || sender.id !== chrome.runtime.id) throw new Error('无效操作来源');
    if (message.type === 'cleanup-tabs') return serialize(async () => {
      const { taskEntries = {}, tasks = [], [OWNED]: owned = {} } = await chrome.storage.local.get(['taskEntries', 'tasks', OWNED]);
      return { ok: true, closed: await closeLeakedTabs(tasks, taskEntries, owned) };
    });
    if (message.type === 'start') {
      if (!/^[a-f0-9]{64}$/.test(message.pairCode || '')) throw new Error('请粘贴本机程序提供的完整配对码');
      const health = await request('/health', undefined, message.pairCode);
      if (health.version !== 2) throw new Error('请先启动新版多任务程序');
      await chrome.storage.local.set({ enabled: true, pairCode: message.pairCode.trim(), status: '已配对，正在同步任务…' });
      await chrome.alarms.create(ALARM, { periodInMinutes: 0.5 });
      await scheduler(true);
      return { ok: true };
    }
    if (message.type === 'stop') {
      await chrome.storage.local.set({ enabled: false, status: '全部监控已暂停' });
      await chrome.alarms.clear(ALARM);
      await chrome.action.setBadgeText({ text: '停' });
      return { ok: true };
    }
    if (message.type === 'check') { await scheduler(true); return { ok: true }; }
    throw new Error('未知操作');
  })().then(respond).catch(async error => {
    await chrome.storage.local.set({ status: error.message });
    respond({ error: error.message });
  });
  return true;
});

chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === ALARM) scheduler(); });

chrome.tabs.onRemoved.addListener(tabId => {
  serialize(async () => {
    const { ownedTabs = {} } = await chrome.storage.local.get(OWNED);
    if (ownedTabs[tabId] === undefined) return;
    delete ownedTabs[tabId];
    await chrome.storage.local.set({ ownedTabs });
  });
});

async function keepReaderReadable(tabId) {
  const { enabled, taskEntries = {}, tasks = [] } = await chrome.storage.local.get(['enabled', 'taskEntries', 'tasks']);
  if (!enabled) return;
  const owned = tasks.find(task => task.mode !== 'members' && task.enabled && taskEntries[task.id]?.tabId === tabId);
  if (!owned) return;
  try { await chrome.scripting.executeScript({ target: { tabId }, files: ['inject.js'], world: 'MAIN', injectImmediately: true }); } catch { /* The page may already be moving to the next navigation. */ }
}

chrome.webNavigation.onCommitted.addListener(details => { if (details.frameId === 0) keepReaderReadable(details.tabId); });
async function restore() {
  return serialize(async () => {
    await chrome.alarms.clear('pinned-watch');
    const { enabled, taskEntries = {} } = await chrome.storage.local.get(['enabled', 'taskEntries']);
    if (!enabled) return;
    for (const entry of Object.values(taskEntries)) entry.running = false;
    await chrome.storage.local.set({ taskEntries });
    await chrome.alarms.create(ALARM, { periodInMinutes: 0.5 });
    await runScheduler(true);
  }).finally(startReaderPump);
}
startReaderPump();
chrome.runtime.onStartup.addListener(restore);
chrome.runtime.onInstalled.addListener(restore);
