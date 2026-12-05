const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const extension = path.resolve(__dirname, '../extension');
const read = name => fs.readFileSync(path.join(extension, name), 'utf8');
const chrome = process.env.CHROME_PATH || path.join(process.env.ProgramFiles || '', 'Google/Chrome/Application/chrome.exe');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-popup-test-'));

async function checkPopup() {
  const buttons = [...document.querySelectorAll('button')];
  const cleanup = document.getElementById('cleanup');
  const primary = buttons.filter(button => button !== cleanup);
  const rowBottom = Math.max(...primary.map(button => button.getBoundingClientRect().bottom));
  const gap = cleanup.getBoundingClientRect().top - rowBottom;
  const messages = [];
  chrome.runtime.sendMessage = async message => {
    messages.push(message.type);
    return { ok: true, closed: 2 };
  };
  for (const button of primary) button.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  // Run cleanup after the primary actions finish refreshing their status.
  cleanup.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  const elements = [...buttons, document.querySelector('input'), ...document.querySelectorAll('#status, #tasks, section')];
  parent.results.push({
    width: innerWidth, gap,
    overflow: elements.some(element => {
      const rect = element.getBoundingClientRect();
      return rect.left < 0 || rect.right > document.documentElement.clientWidth;
    }) || document.documentElement.scrollWidth > document.documentElement.clientWidth,
    tasks: document.querySelectorAll('section').length,
    messages,
    status: document.getElementById('status').textContent
  });
  parent.document.getElementById('results').textContent = JSON.stringify(parent.results);
}

try {
  const base = pathToFileURL(extension + path.sep).href;
  const mock = `globalThis.chrome = {
    storage: {
      local: { get: async () => ({ enabled: true, summary: [
        { name: '会员任务', mode: 'members', intervalSeconds: 155 },
        { name: '置顶评论任务', mode: 'pinned', intervalSeconds: 152 }
      ] }) },
      onChanged: { addListener() {} }
    },
    runtime: {}
  };`;
  const popup = read('popup.html')
    .replace('<head>', `<head><base href="${base}">`)
    .replace('<link rel="stylesheet" href="popup.css">', `<style>${read('popup.css')}</style>`)
    .replace('<script src="popup.js"></script>', `<script>${mock}\n${read('popup.js')}</script><script>(${checkPopup})();</script>`);
  const widths = [445, 320];
  const frames = widths.map(width => `const frame${width} = document.createElement('iframe');
    frame${width}.style.cssText = 'width:${width}px;height:600px;border:0';
    frame${width}.srcdoc = ${JSON.stringify(popup).replaceAll('<', '\\u003c')};
    document.body.append(frame${width});`).join('\n');
  const fixture = path.join(temp, 'popup-test.html');
  fs.writeFileSync(fixture, `<!doctype html><meta charset="utf-8"><pre id="results"></pre><script>window.results = []; ${frames}</script>`);
  const dom = execFileSync(chrome, ['--headless', '--disable-gpu', '--no-first-run', '--disable-background-networking',
    '--virtual-time-budget=3000', `--user-data-dir=${path.join(temp, 'chrome')}`, '--dump-dom', pathToFileURL(fixture).href],
  { encoding: 'utf8', timeout: 25000, stdio: ['ignore', 'pipe', 'pipe'] });
  const results = JSON.parse(dom.match(/<pre id="results">(.*?)<\/pre>/s)[1]);
  assert.equal(results.length, widths.length, 'both popup widths rendered');
  for (const result of results.sort((a, b) => b.width - a.width)) {
    assert.ok(result.gap >= 8, `${result.width}px: cleanup must be separated from primary buttons (got ${result.gap}px)`);
    assert.equal(result.overflow, false, `${result.width}px: popup must fit without horizontal overflow`);
    assert.equal(result.tasks, 2, 'both task cards still render');
    assert.deepEqual(result.messages.sort(), ['check', 'cleanup-tabs', 'start', 'stop']);
    assert.equal(result.status, '已关闭 2 个多余监控页');
  }
  console.log('PASS popup layout and controls at 445px and 320px');
} finally {
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
