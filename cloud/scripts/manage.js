import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline/promises'
import { isDeepStrictEqual } from 'node:util'

// 都从 cloud 目录运行。把 Wrangler 的相对入口交给 Node，避开 Windows 的命令行转义。
process.chdir(path.resolve(import.meta.dirname, '..'))
const configFile = 'wrangler.local.json'
const urlFile = 'private/url.txt'
const workerName = /^youtube-watch-[a-f0-9]{10}$/
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const scopes = ['account:read', 'user:read', 'workers_scripts:write', 'd1:write']

class Notice extends Error {}

async function readText(file) {
  try {
    if (!(await fs.lstat(file)).isFile()) throw new Notice('请使用普通文件，禁止链接或目录。')
    return (await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, '').trim()
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function parse(text) {
  try {
    return JSON.parse(text)
  } catch {
    throw new Notice('配置文件格式错误，请从换机包恢复原始 JSON。')
  }
}

async function configFor(name, id) {
  if (typeof name !== 'string' || !workerName.test(name)) throw new Notice('Worker 名应为 youtube-watch- 后接 10 位小写十六进制字符。')
  if (typeof id !== 'string' || !uuid.test(id) || /^0{8}-(0{4}-){3}0{12}$/.test(id)) {
    throw new Notice('请核对已建 D1 数据库的 UUID。')
  }
  const template = parse(await readText('wrangler.json'))
  const db = template?.d1_databases?.[0]
  if (!db || db.binding !== 'DB' || template.d1_databases.length !== 1 ||
      template.main !== 'src/index.js' || template.assets?.directory !== './public' ||
      template.vars || template.env || template.build || template.secrets) {
    throw new Notice('请恢复项目自带的 wrangler.json 模板后重试。')
  }
  template.name = name
  db.database_name = name
  db.database_id = id
  return template
}

// 只允许在模板里替换三个部署标识，防止操作其他项目或打包本地变量。
async function checkConfig(text) {
  if (text === null) throw new Notice('缺少本机配置，请先运行 npm run setup。')
  const local = parse(text)
  const expected = await configFor(local?.name, local?.d1_databases?.[0]?.database_id)
  if (!isDeepStrictEqual(local, expected)) {
    throw new Notice('本机配置与项目模板不符。请核对 Worker 和 D1 是否同名，移除额外字段。')
  }
  return local.name
}

function checkUrl(name, text) {
  if (!text?.startsWith('https://' + name + '.') ||
      !/^https:\/\/youtube-watch-[a-f0-9]{10}\.[a-z0-9-]+\.workers\.dev\/?$/.test(text)) {
    throw new Notice('请核对 private/url.txt 中该 Worker 的 HTTPS 首页地址，不含参数。')
  }
  return new URL(text).origin
}

async function setup() {
  console.log('只配置本机，不新建资源或更换密钥。已有换机包时直接进入恢复后的目录运行。')
  const local = await readText(configFile)
  const saved = await readText(urlFile)
  const prompt = createInterface({ input: process.stdin, output: process.stdout })
  const ask = async label => (await prompt.question(label + '  ')).trim()
  try {
    let name, config
    if (local === null) {
      name = await ask('请输入已创建的 Worker 名')
      const db = await ask('请输入对应的 D1 数据库名（与 Worker 同名可按回车）')
      if (db && db !== name) throw new Notice('本项目仅支持与 Worker 同名的 D1 数据库。')
      config = await configFor(name, await ask('请输入该 D1 的 UUID'))
    } else {
      name = await checkConfig(local)
    }
    const origin = checkUrl(name, saved ?? await ask('请输入该 Worker 的 HTTPS 首页地址'))
    const options = { flag: 'wx', mode: 0o600 }
    if (saved === null) {
      await fs.mkdir('private', { recursive: true, mode: 0o700 })
      await fs.writeFile(urlFile, origin + '\n', options)
    }
    if (config) await fs.writeFile(configFile, JSON.stringify(config, null, 2) + '\n', options)
    console.log('本机配置已就绪。可用 npm run verify 检查网页和登录保护。')
  } finally {
    prompt.close()
  }
}

async function wrangler(...args) {
  const base = process.platform === 'win32' ? process.env.LOCALAPPDATA : path.join(homedir(), '.config')
  if (!base) throw new Notice('未找到当前用户的本地应用目录。')
  const home = path.join(base, 'YouTubeWatchCloud', 'cli')
  await fs.mkdir(home, { recursive: true, mode: 0o700 })
  // 不沿用其他项目的 Cloudflare 令牌、账号选择、输出路径或调试开关。
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(CF_|CLOUDFLARE_|WRANGLER_|NODE_DEBUG|NODE_OPTIONS|DEBUG$|HOME$|USERPROFILE$|XDG_CONFIG_HOME$)/i.test(key)))
  Object.assign(env, {
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home,
    WRANGLER_SEND_METRICS: 'false', WRANGLER_WRITE_LOGS: 'false', WRANGLER_LOG_SANITIZE: 'true',
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false', CLOUDFLARE_INCLUDE_PROCESS_ENV: 'false'
  })
  const entry = 'node_modules/wrangler/bin/wrangler.js'
  const child = spawnSync(process.execPath, [entry, ...args], { env, stdio: 'inherit', windowsHide: true })
  if (child.error || child.status !== 0) {
    throw new Notice('Wrangler 未完成，后续操作已停止。请检查 npm ci 安装结果、登录状态和上方提示。')
  }
}

async function deploy() {
  const name = await checkConfig(await readText(configFile))
  console.log('正在更新 ' + name + ' 的同名 D1 和 Worker，保留现有云端密钥。')
  await wrangler('d1', 'migrations', 'apply', 'DB', '--remote', '-c', configFile)
  await wrangler('deploy', '--keep-vars', '-c', configFile)
  console.log('更新完成，请运行 npm run verify 检查访问保护。')
}

async function verify() {
  const name = await checkConfig(await readText(configFile))
  const origin = checkUrl(name, await readText(urlFile))
  const get = route => fetch(origin + route, {
    redirect: 'error', credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(15000)
  })
  const page = await get('/')
  if (page.status !== 200 || !(await page.text()).includes('YouTube 监控助手')) {
    throw new Notice('未找到预期的管理页，请核对部署和地址。')
  }
  const status = await get('/api/status')
  await status.body?.cancel()
  if (status.status !== 401) throw new Notice('未登录访问状态接口未返回 401，请检查登录保护。')
  console.log('管理页可用，未登录访问已被拒绝。未读取会员数据或触发推送。')
}

// 增加业务模块或静态资源时同步更新清单。迁移和回归测试按项目命名约定收集。
async function backup() {
  const name = await checkConfig(await readText(configFile))
  checkUrl(name, await readText(urlFile))
  const files = [
    '.gitignore', 'package.json', 'package-lock.json', 'README.md', 'GOOGLE.md',
    'wrangler.json', configFile, urlFile, 'scripts/manage.js', '查看管理口令.cmd',
    'src/password.js', 'public/password.js', 'src/alerts.js', 'src/wechat-sync.js', 'watchdog/Watchdog.gs', 'watchdog/README.md',
    'src/google.js', 'src/index.js', 'src/monitor.js', 'src/push.js', 'src/store.js', 'src/vault.js', 'src/youtube.js', 'src/delivery.js',
    'src/comment-changes.js',
    'public/_headers', 'public/app.js', 'public/index.html', 'public/icon.svg', 'public/privacy.css', 'public/privacy.html', 'public/style.css'
  ]
  const rules = {
    migrations: /^\d+_[\w-]+\.sql$/,
    test: /^[a-z][\w-]*\.test\.js$/
  }
  for (const [dir, pattern] of Object.entries(rules)) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (entry.isFile() && pattern.test(entry.name)) files.push(path.join(dir, entry.name))
    }
  }
  for (const file of files) {
    const info = await fs.lstat(file).catch(() => null)
    if (!info?.isFile() || !(await fs.lstat(path.dirname(file))).isDirectory()) {
      throw new Notice('换机文件缺失或包含链接，请检查 ' + file)
    }
  }
  await fs.mkdir('dist', { recursive: true })
  const destination = await fs.mkdtemp(path.join('dist', 'youtube-watch-backup-'))
  for (const file of files) {
    await fs.cp(file, path.join(destination, file), { force: false, errorOnExist: true })
  }
  console.log('换机目录已生成于 ' + path.resolve(destination))
  console.log('目录含部署标识，请私下转移。口令及加密密钥请另存密码管理器。新电脑运行 npm ci 和 npm run setup。')
}

try {
  switch (process.argv[2]) {
    case 'setup': await setup(); break
    case 'login':
      console.log('请在浏览器内确认 Cloudflare 账号及助手所需的权限。')
      await wrangler('login', '--scopes', ...scopes)
      break
    case 'logout': await wrangler('logout'); break
    case 'deploy': await deploy(); break
    case 'verify': await verify(); break
    case 'backup': await backup(); break
    default: throw new Notice('用法  node scripts/manage.js setup | login | logout | deploy | verify | backup')
  }
} catch (error) {
  console.error(error instanceof Notice ? error.message : '操作未完成，请检查文件权限、配置和网络连接。')
  process.exitCode = 1
}
