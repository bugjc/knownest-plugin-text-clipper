'use strict'

/**
 * text-clipper 采集阶段插件
 * 两种剪藏入口，产物统一为带来源 frontmatter 的知识库文档，落库即重索引：
 * 1. 网页剪藏（知识库右上角「剪藏」按钮 → 表单弹窗）：URL → 抓取正文 → Markdown，
 *    不经过 LLM，无 API Key 也能剪藏；入口按钮与面板均由本插件声明
 *    （plugin.json contributions + registerPanel），平台按声明渲染。
 *    B5 出网知情：勾选「翻译后入库」会把正文发送至 MyMemory（境外公共服务）机翻——首次须在
 *    「出网知情确认」选「是」（一次同意记入 storage，此后不再询问）；不翻译则纯本地零出网。
 * 2. 文本剪藏（Agent 工具 clip_text）：把任意文本（网页摘录、聊天结论、灵感）写入
 *    仓库 clippings/ 目录 → 触发重索引 → 立即可在编辑器/图谱中查到。
 */

const { join, dirname } = require('path')
const { homedir } = require('os')

const PLUGIN_ID = 'text-clipper'

let context = null

function sanitizeFileName(name) {
  const cleaned = String(name || '')
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  return cleaned || 'clip'
}

function timestamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

/** 解析目标仓库（repoId 缺省取第一个） */
async function resolveRepo(context, repoId) {
  const repos = (await context.listRepositories()) || []
  if (repos.length === 0) return null
  if (repoId) return repos.find((r) => r.id === repoId) || null
  return repos[0]
}

/** 按路径前缀找文件所属仓库（用于剪藏落盘后精准重索引） */
async function findRepoByPath(context, filePath) {
  const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const target = norm(filePath)
  return ((await context.listRepositories()) || []).find((r) => target.startsWith(norm(r.localPath) + '/')) || null
}

/** 网页正文抓取（批次 B 收编 0.9.0）：改走内核 ctx.web 统一材料通道——charset 嗅探转码（GBK 防乱码）、
 *  私网拦截、同域礼貌限速、响应缓存与审计在 WebCrawlerService；本插件不再自持正则提取副本。
 *  @returns {title, content, finalUrl} */
async function fetchAndExtract(url) {
  if (!context || !context.web || typeof context.web.read !== 'function') {
    throw new Error('$t{text-clipper.err.kernelWebMissing}')
  }
  const r = await context.web.read(url)
  return { title: String((r && r.title) || '剪藏页面'), content: String((r && r.content) || ''), finalUrl: String((r && r.finalUrl) || url) }
}

/** 文件写入某仓库目录内时触发该仓库重索引，并验证文档可检索 */
async function reindexIfInRepo(context, filePath, title) {
  const repo = await findRepoByPath(context, filePath)
  if (!repo) {
    if (context.log) context.log(`剪藏 ${title} 落点不在任何仓库内，跳过重索引: ${filePath}`)
    return
  }
  await context.reindexRepository(repo.id)
  const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const indexed = ((await context.getDocuments(repo.id)) || []).find((d) => norm(d.filePath) === norm(filePath))
  if (!indexed && context.log) context.log(`⚠️ 剪藏已写入 ${filePath}，但重索引后未在仓库「${repo.name}」文档列表中找到它`)
}


// ---- R3-S3 剪藏→翻译联动：MyMemory 免费直翻（0.13.1 起引擎收敛：委托平台共享内核
//      translate-core（沙箱经 knownest.stdlib 注入，与 translator 插件/宿主热键同一实现）——
//      段落感知分块串行，修复旧单请求 3000 字符超 MyMemory ≤500 上限的潜在缺陷；
//      stdlib 是平台通道，不破坏「跨包禁互依」：这里不 require translator，消费的是平台共享件）----
// 已知约束：匿名配额约 5k 字/天/IP、仅英→中方向（剪藏外文场景）、本处截断至 3000
const translateCore = (typeof knownest !== 'undefined' && knownest.stdlib && knownest.stdlib['translate-core']) || null
async function mmTranslate(text, targetLang) {
  if (!translateCore) throw new Error('$t{text-clipper.err.stdlibMissing}')
  const trimmed = String(text || '').trim().slice(0, 3000)
  if (!trimmed) return ''
  try {
    return await translateCore.translateChunks(trimmed, { langpair: 'en|' + encodeURIComponent(targetLang), errorPrefix: 'CLIP_TRANSLATE' })
  } catch (e) {
    const msg = String((e && e.message) || e)
    throw new Error(msg.startsWith('CLIP_TRANSLATE_') ? '$t{text-clipper.err.translateFailed}'.replace('{msg}', msg) : String((e && e.message) || msg))
  }
}

/** 出网知情同意（B5 首次一次性）：storage 键 'consent'/'outbound'（{at}）。翻译后入库=正文发送至
 *  MyMemory（境外公共服务），首次须用户同意，一次同意后不再重复要求。读失败按未同意（fail-closed：
 *  宁可多问一次，不可未告知出境；测试桩可能未注入 ctx.storage） */
async function hasOutboundConsent() {
  try { return !!(await context.storage.get('consent', 'outbound')) } catch { return false }
}

/**
 * 网页剪藏（表单面板的 submit 方法，经 plugin:invoke 调用）。
 * @param {url: string, dirPath?: string} params dirPath 由渲染端 target_dir 字段解析注入
 * @returns {filePath, title, message?} filePath 供渲染端约定式打开（产出落盘即打开）；
 *   去重命中时 filePath=已有产物（约定式打开直达旧文档），message 携带说明
 */
async function saveClip(params) {
  if (!context) throw new Error('$t{text-clipper.err.notActivated}')
  const url = String(params?.url || '').trim()
  if (!/^https?:\/\//.test(url)) throw new Error('$t{text-clipper.err.invalidUrl}')

  const { title, content, finalUrl } = await fetchAndExtract(url)

  // 空抓取设防：正文过短说明页面疑似动态渲染/反爬，落盘一篇空文档只会误导用户
  if (String(content || '').trim().length < 30) {
    throw new Error('$t{text-clipper.err.tooShort}')
  }

  // 同源去重（CLIP CL1-4 通道化）：与碎片提炼通道共用规范化 finalUrl 台账——命中且旧产物
  // 仍在 → 不落重复文档，返回已有路径（渲染端约定式打开直达旧文档）。ctx.clip 为可选面
  // （旧宿主缺面=不去重，守卫降级）；「想重新剪」的出口=删除旧文档（命中判定要求产物仍在）。
  // deduped=true 为通用表单结果约定：渲染端以内核词典出词提示「已打开既有文档」
  // （插件运行时文案不新增 zh 串——内核 i18n 冻结计数门禁只许降不许升）
  if (context.clip && typeof context.clip.findDuplicate === 'function') {
    const dup = await context.clip.findDuplicate(finalUrl).catch(() => null)
    if (dup && dup.filePath) {
      return { filePath: dup.filePath, title: dup.title || title, deduped: true }
    }
  }

  // R3-S3 翻译后入库（可选）：勾选目标语言 → MyMemory 直翻 → 对照节追加（原文全文保留在上）。
  // B5 出网知情门（首次一次性同意）：翻译入库=正文出境至 MyMemory（境外公共服务）。仅当用户选择了
  // 翻译入库才校验；未同意（字段非「是」且无同意记录）→ 拒绝落盘并指引（选「是」重试或改「不翻译」
  // 纯本地保存）。宿主表单卡无 warning 分支（warning 会被静默吞掉），按 DeckFormCard 契约走 error 通道
  const translateLang = String(params?.translate_lang || '').trim()
  let translationSection = ''
  if (translateLang && translateLang !== 'none') {
    if (!(String(params?.outbound_consent || '') === '是' || (await hasOutboundConsent()))) {
      return {
        error: '$t{text-clipper.err.noConsent}',
      }
    }
    const truncated = content.length > 3000
    const translation = await mmTranslate(truncated ? content.slice(0, 3000) : content, translateLang)
    // 原文确已出境 → 落一次性同意记录（{at} 时间戳；此后翻译入库不再重复询问；写失败不阻塞剪藏）
    try { await context.storage.set('consent', 'outbound', { at: new Date().toISOString() }) } catch { /* 同意记录失败不阻塞 */ }
    translationSection = [
      '---',
      '',
      '## 译文（' + translateLang + (truncated ? '，截断至前 3000 字符' : '') + '，MyMemory 自动翻译）',
      '',
      translation,
      '',
    ].join('\n')
  }

  // 落盘：dirPath（渲染端传入：目标芯片目录或活动仓库/剪藏）；缺省回退首个仓库 clippings/，再退 ~/.knownest/clips
  let targetDir = String(params?.dirPath || '').trim()
  if (!targetDir) {
    const repo = await resolveRepo(context)
    targetDir = repo ? `${repo.localPath.replace(/[\\/]+$/, '')}/clippings` : join(homedir(), '.knownest', 'clips')
  }
  const { filePath } = await writeClipDoc({ title, content, finalUrl, dirPath: targetDir, translationSection })
  await reindexIfInRepo(context, filePath, title)
  return { filePath, title }
}

// ---- 图片本地化（UX 批 2026-10-27，三轮定稿）：抓到的 Markdown 里远端图片（微信公众号图床
// 有防盗链与有效期）下载到 knownest-sys-hub 系统仓库插件目录 text-clipper/clips/<ASCII键>/，文档用
// knclip:// 应用协议引用——请求时按当前机器 knownest-sys-hub 根解析，knownest-sys-hub 同步后换机仍可显示
// （file:/// 绝对路径换机即挂，已弃用）。单图上限 20MB（微信动图 6.75MB 实证超 5MB 旧帽）。
// 下载失败的图用占位符文本替代远端链接——远端保留会渲染出「未经允许不可引用」防盗链假图。
// 走内核 ctx.web.fetchAsset（SSRF/限速/大小硬帽，不占 read 配额）+ ctx.writeBinary 落盘；
// knownest-sys-hub 缺失/旧宿主缺面整篇降级保留远端链接 ----
const IMAGE_LOCALIZE_MAX = 20
const IMAGE_LOCALIZE_CONCURRENCY = 4
const IMAGE_LOCALIZE_MAX_BYTES = 20 * 1024 * 1024
const IMAGE_EXT_BY_TYPE = {
  'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/gif': 'gif',
  'image/webp': 'webp', 'image/svg+xml': 'svg', 'image/bmp': 'bmp', 'image/x-icon': 'ico',
}
const IMAGE_EXT_ALLOWED = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'bmp', 'ico'])

function extFromUrl(url) {
  const m = String(url || '').split(/[?#]/)[0].match(/\.([a-z0-9]{2,5})$/i)
  return m ? m[1].toLowerCase() : ''
}

function sha8(text) {
  // djb2 变体纯 JS 哈希：沙箱 require 白名单无 crypto（子进程 vm 领域），散列用途碰撞可控
  let h = 5381
  const s = String(text)
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0
  return h.toString(16).padStart(8, '0').slice(-8)
}

/** 系统仓名镜像（内核 core/constants.SYS_HUB_REPO_NAME 同值，2026-11-04 改名跟随；插件 lib 不可 require 内核层） */
const SYS_HUB_REPO_NAME = 'knownest-sys-hub'

/** 解析系统仓本地路径（translator 落盘同款口径；不存在返回空串） */
async function resolveSysHubPath() {
  const repos = (await context.listRepositories()) || []
  const hub = repos.find((r) => r.name === SYS_HUB_REPO_NAME)
  return hub ? String(hub.localPath || '').replace(/[\\/]+$/, '') : ''
}

/** 把 Markdown 正文里的远端图片下载本地化；返回 { markdown, localized, failed } */
async function localizeClipImages(markdown, sourceUrl) {
  const urls = []
  const seen = new Set()
  for (const m of String(markdown || '').matchAll(/!\[[^\]]*\]\((https?:\/\/[^)\s]+)[^)]*\)/g)) {
    const url = m[1]
    if (!seen.has(url) && urls.length < IMAGE_LOCALIZE_MAX) {
      seen.add(url)
      urls.push(url)
    }
  }
  if (urls.length === 0) return { markdown, localized: 0, failed: 0 }
  if (!context.web || typeof context.web.fetchAsset !== 'function' || typeof context.writeBinary !== 'function') {
    if (context.log) context.log('剪藏图片本地化：宿主缺 fetchAsset/writeBinary 面，保留远端链接')
    return { markdown, localized: 0, failed: 0 }
  }
  const sysHub = await resolveSysHubPath()
  if (!sysHub) {
    if (context.log) context.log('剪藏图片本地化：未找到 knownest-sys-hub 系统仓库，保留远端链接')
    return { markdown, localized: 0, failed: 0 }
  }
  // 目录键纯 ASCII（时间戳+来源散列）：文件系统/URL 编码零歧义
  const clipKey = `${timestamp()}-${sha8(sourceUrl)}`
  const assetDir = join(sysHub, 'text-clipper', 'clips', clipKey)
  const saved = new Map() // url -> knclip:// 应用协议链接
  const failedList = [] // { alt, url } 下载失败的图（占位符文本替代）
  const downloadOne = async (url, index) => {
    try {
      const r = await context.web.fetchAsset(url, { maxBytes: IMAGE_LOCALIZE_MAX_BYTES })
      const ext = IMAGE_EXT_BY_TYPE[String(r.contentType || '').toLowerCase()] || extFromUrl(url)
      if (!ext || !IMAGE_EXT_ALLOWED.has(ext)) throw new Error(`非图片类型 ${r.contentType || 'unknown'}`)
      const relName = `${String(index + 1).padStart(2, '0')}-${sha8(url)}.${ext}`
      await context.writeBinary(join(assetDir, relName), r.base64)
      saved.set(url, `knclip://clips/${clipKey}/${relName}`)
    } catch (e) {
      failedList.push({ url })
      if (context.log) context.log(`剪藏图片本地化失败（占位符替代）: ${String(url).slice(0, 80)} — ${String((e && e.message) || e)}`)
    }
  }
  let next = 0
  const worker = async () => {
    while (next < urls.length) {
      const i = next++
      await downloadOne(urls[i], i)
    }
  }
  await Promise.all(Array.from({ length: Math.min(IMAGE_LOCALIZE_CONCURRENCY, urls.length) }, worker))
  let out = markdown
  for (const [url, fileUrl] of saved) {
    out = out.split(url).join(fileUrl)
  }
  // 下载失败的图：整条图片语法替换为占位符文本（远端保留会渲染出防盗链假图，误导阅读）
  for (const { url } of failedList) {
    out = out.replace(new RegExp(`!\\[[^\\]]*\\]\\(${url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^)]*\\)`), '> [图片未能本地化，源图已失效或不可访问]')
  }
  return { markdown: out, localized: saved.size, failed: failedList.length }
}

/** 落盘核心（剪藏/重新采集共用）：写 Markdown 文档（带来源 frontmatter）+ 反向记账台账。
 *  不含重索引——重新采集路径要先删旧产物再重建索引（旧行随重建剔除），由调用方择机收口。
 *  记账失败不阻塞剪藏主链（与台账 fail-open 语义同向：最坏=放行一次未来重复） */
async function writeClipDoc({ title, content, finalUrl, dirPath, translationSection }) {
  const fileName = `${timestamp()}-${sanitizeFileName(title)}.md`
  const filePath = join(dirPath, fileName)
  // 图片本地化（失败保留远端链接，不阻塞主链）
  let body = [content, ...(translationSection ? [translationSection] : [])].join('\n')
  try {
    const loc = await localizeClipImages(body, finalUrl)
    body = loc.markdown
    if (loc.localized > 0 && context.log) context.log(`剪藏图片本地化：${loc.localized} 张已本地化至 knownest-sys-hub${loc.failed ? `，${loc.failed} 张以占位符替代` : ''}`)
  } catch (e) {
    if (context.log) context.log(`剪藏图片本地化异常（保留远端链接）: ${String((e && e.message) || e)}`)
  }
  const md = [
    '---',
    'type: clip',
    // title 入 frontmatter：索引器 documents.title = frontmatter.title || 文件名推导——
    // 不写则历史表/检索列显示带时间戳前缀的文件名（2026-10-22 用户反馈修正）
    `title: ${title}`,
    `clipped-at: ${new Date().toISOString()}`,
    `source: ${finalUrl}`,
    '---',
    '',
    `# ${title}`,
    '',
    `> 来源：<${finalUrl}>`,
    '',
    body,
    '',
  ].join('\n')
  await context.writeFile(filePath, md)
  // 反向记账（CLIP CL1-4）：插件页产物入同一本台账，碎片提炼通道同源去重才能看见它
  if (context.clip && typeof context.clip.record === 'function') {
    await context.clip.record(finalUrl, { filePath, title }).catch(() => { /* 记账失败不阻塞 */ })
  }
  return { filePath, title }
}

/** 按路径查索引行（分隔符归一比较：Windows 存反斜杠，行值来自同一张表，双保险） */
async function findDocRowByPath(filePath) {
  const norm = String(filePath || '').replace(/\\/g, '/')
  const rows = (await context.query(
    `SELECT title, file_path AS filePath, frontmatter AS frontmatter FROM documents
     WHERE LOWER(REPLACE(file_path, ?, '/')) = LOWER(?) LIMIT 1`,
    ['\\', norm],
  )) || []
  return rows[0] || null
}

// ---- 重新采集后台作业台账（UX 批 2026-10-27）：作业在插件进程内异步跑，页面即点即走 ——
// 台账=子进程内存态（导航离开不影响），pageClipHistory 据此渲染「状态」列；
// running 超 3 分钟按失败显示（兜底进程被回收的极端态），失败标记保留 10 分钟供用户看见后翻篇
const reclipJobs = new Map() // 归一路径 -> { status:'running'|'failed', startedAt, finishedAt?, error?, promise }
const RECLIP_STALE_MS = 3 * 60 * 1000
const RECLIP_FAIL_TTL_MS = 10 * 60 * 1000

function reclipJobKey(filePath) {
  return String(filePath || '').replace(/\\/g, '/').toLowerCase()
}

/** 重新采集后台作业体：抓取→落新文档→旧版入回收站→重索引。成功即从台账翻篇
 *  （旧行消失、新行照常展示）；失败记账（状态列可见，可重试）。绝不抛出到调用点 */
async function performReclip(p, key, source, job) {
  try {
    const { title, content, finalUrl } = await fetchAndExtract(source)
    // 空抓取设防：与 saveClip 同阈值。判废即中止——旧文档保持原样，绝不拿空文档顶掉旧产物
    if (String(content || '').trim().length < 30) {
      throw new Error('$t{text-clipper.err.reclipTooShort}')
    }
    const { filePath: newPath } = await writeClipDoc({ title, content, finalUrl, dirPath: dirname(p) })
    // 旧产物移入回收站（宿主 FileService 快照可恢复）；同秒同名碰撞（newPath===p）时新内容已就位，跳过删除。
    // 删除先行于重索引：重建式索引会剔除已删文件，旧行不残留
    if (reclipJobKey(newPath) !== key) {
      if (typeof context.deleteFile !== 'function') throw new Error('$t{text-clipper.err.deleteMissing}')
      try {
        await context.deleteFile(p)
      } catch (e) {
        if (context.log) context.log(`⚠️ 重新采集：旧版本回收失败（新文档已生成）: ${String((e && e.message) || e)}`)
      }
    }
    await reindexIfInRepo(context, newPath, title)
    reclipJobs.delete(key)
    // 成功标记挂在「新路径」上：新行短期显示绿色「已更新」（用户回来一眼看到哪行刚刷新过），
    // 超窗后翻篇回常态
    reclipJobs.set(reclipJobKey(newPath), { status: 'ok', startedAt: job.startedAt, finishedAt: Date.now() })
  } catch (e) {
    job.status = 'failed'
    job.error = String((e && e.message) || e).slice(0, 80)
    job.finishedAt = Date.now()
  }
}

/**
 * 重新采集（剪藏历史行动作，异步非阻塞 UX）：即点即走——校验与登记同步完成立即返回，
 * 抓取在后台作业体执行；用户可离开本页，列表经自动刷新跟上（状态列：采集中→完成/重采失败）。
 * 完成后不自动打开文档（阅读意图由用户行点击自主发起）。
 * @param {string} filePath 行参数（paramKey=filePath）
 */
async function reclip(filePath) {
  if (!context) throw new Error('$t{text-clipper.err.notActivated}')
  const p = String(filePath || '').trim()
  if (!p) throw new Error('$t{text-clipper.err.missingPath}')
  const key = reclipJobKey(p)
  const existing = reclipJobs.get(key)
  if (existing && existing.status === 'running') {
    return { message: '$t{text-clipper.msg.reclipBusy}' }
  }
  const row = await findDocRowByPath(p)
  const meta = row ? parseClipMeta(row.frontmatter) : { isClip: false, source: '', clippedAt: '' }
  if (!meta.source) throw new Error('$t{text-clipper.err.noSource}')
  const job = { status: 'running', startedAt: Date.now(), error: '', finishedAt: 0, promise: null }
  job.promise = performReclip(p, key, meta.source, job)
  reclipJobs.set(key, job)
  return { message: '$t{text-clipper.msg.reclipStarted}' }
}

/**
 * 删除（剪藏历史行动作）：文件移入回收站（可恢复）+ 重索引剔除索引行，历史行即时消失。
 * @param {string} filePath 行参数（paramKey=filePath）
 */
async function deleteClip(filePath) {
  if (!context) throw new Error('$t{text-clipper.err.notActivated}')
  const p = String(filePath || '').trim()
  if (!p) throw new Error('$t{text-clipper.err.missingPath}')
  if (typeof context.deleteFile !== 'function') throw new Error('$t{text-clipper.err.deleteMissing}')
  await context.deleteFile(p)
  const row = await findDocRowByPath(p)
  await reindexIfInRepo(context, p, (row && row.title) || '')
  return { message: '$t{text-clipper.msg.deleted}' }
}

/** frontmatter 双格式解析：宿主索引器存 JSON.stringify(对象)（`{"type":"clip","source":...}`），
 *  兼容旧 YAML 文本行；产出 { isClip, source, clippedAt }。
 *  E2E 实证回归：原查询 LIKE '%type: clip%'（YAML 带空格文本）对 JSON 存储永不命中，剪藏历史页恒为空。 */
function parseClipMeta(frontmatter) {
  const raw = String(frontmatter || '')
  if (!raw) return { isClip: false, source: '', clippedAt: '' }
  const lineOf = (key) => {
    const l = raw.split(/\r?\n/).find((x) => x.trim().startsWith(`${key}:`)) || ''
    return l ? l.trim().slice(key.length + 1).trim() : ''
  }
  try {
    const fm = JSON.parse(raw)
    if (fm && typeof fm === 'object' && !Array.isArray(fm)) {
      return {
        isClip: fm.type === 'clip',
        source: String(fm.source || '').trim(),
        clippedAt: String(fm['clipped-at'] || '').trim(),
      }
    }
  } catch { /* 非 JSON：按旧文本格式解析 */ }
  return { isClip: raw.includes('type: clip'), source: lineOf('source'), clippedAt: lineOf('clipped-at') }
}

/** nav.entry 页数据入口（ADR-202 Phase 2；2026-09-28 单入口收敛轮升级 v2 复合页）：
 *  顶部「网页剪藏」表单卡（原 modal 表单面板迁入，submitMethod=saveClip，完成后约定式打开）
 *  + 下方「剪藏历史」表格卡（type: clip 的已索引文档）——剪藏的全部动线收进本插件页。
 *  2026-10-22 走查批：行点击 openKey 打开产物（FR-168 阅读意图默认预览）；来源列 link
 *  化（系统浏览器打开原网页）。 */
async function pageClipHistory() {
  if (!context) throw new Error('$t{text-clipper.err.notActivated}')
  const rows = (await context.query(
    `SELECT d.title, d.file_path AS filePath, d.frontmatter AS frontmatter, d.created_at AS createdAt
     FROM documents d WHERE d.frontmatter LIKE '%clip%'
     ORDER BY d.created_at DESC LIMIT 300`,
  )) || []
  const items = []
  // 作业台账维护：running 超时按失败显示（兜底进程被回收的极端态）；失败/已更新标记超窗翻篇
  const now = Date.now()
  for (const [k, job] of reclipJobs) {
    if (job.status === 'running' && now - job.startedAt > RECLIP_STALE_MS) {
      job.status = 'failed'
      job.error = '$t{text-clipper.ui.statusFailed}'
      job.finishedAt = now
    }
    const done = job.status !== 'running'
    if (done && now - (job.finishedAt || 0) > RECLIP_FAIL_TTL_MS) reclipJobs.delete(k)
  }
  let runningCount = 0
  for (const r of rows) {
    const meta = parseClipMeta(r.frontmatter)
    if (!meta.isClip) continue
    const job = reclipJobs.get(reclipJobKey(r.filePath))
    const running = !!job && job.status === 'running'
    if (running) runningCount++
    const status = !job ? '' : running ? '$t{text-clipper.ui.statusClipping}' : job.status === 'ok' ? '$t{text-clipper.ui.statusUpdated}' : '$t{text-clipper.ui.statusFailed}'
    items.push({
      title: r.title || r.filePath,
      source: meta.source,
      clipKind: meta.source ? 'web' : 'text',
      filePath: r.filePath,
      // 剪藏日期：优先 frontmatter clipped-at（真实剪藏时刻，文件搬移后仍准），缺省回退索引 birthtime
      createdAt: (meta.clippedAt || r.createdAt || '').slice(0, 10),
      // 状态列（tones 渲染语义色 Tag）：采集中/已更新/重采失败；空=常态静音隐藏
      status,
      // 行动作可见性（when 等值过滤词汇）：仅运行中的行按钮收起（防删除竞态）；失败行可重试/可删
      canReclip: meta.source && !running ? '1' : '',
      canDelete: !running ? '1' : '',
    })
  }
  const subtitle = items.length === 0
    ? '$t{text-clipper.ui.subtitleEmpty}'
    : runningCount > 0
      ? '$t{text-clipper.ui.subtitleCountRunning}'
      : '$t{text-clipper.ui.subtitleCount}'
  return {
    title: '$t{text-clipper.nav.clip-history}',
    subtitle,
    subtitleParams: { total: items.length, running: runningCount },
    searchPlaceholder: '$t{text-clipper.ui.searchPlaceholder}',
    // 自动刷新（UX 批 2026-10-27）：重新采集为后台作业——用户即点即走，本页按周期静默重拉，
    // 回到现场（或停留时）状态列与剪藏日期自动跟上，无需手动刷新
    autoRefreshSeconds: 20,
    cards: [
      {
        type: 'form',
        // 标准布局（2026-12-03）：网页剪藏表单收进页头「+ 网页剪藏」主按钮+精炼弹窗（同收件箱），
        // 首屏完整让给剪藏历史；翻译与目录归入折叠高级选项，出网知情仅在开启翻译时条件显露
        presentation: 'modal',
        triggerLabel: '$t{text-clipper.ui.formTitle}',
        title: '$t{text-clipper.ui.formTitle}',
        hint: '$t{text-clipper.ui.modalHint}',
        advancedLabel: '$t{text-clipper.ui.advancedOptions}',
        fields: [
          { key: 'url', label: '$t{text-clipper.ui.fieldUrl}', type: 'url', placeholder: 'https://example.com/article', required: true },
          {
            key: 'translate_lang',
            label: '$t{text-clipper.ui.fieldTranslate}',
            type: 'select',
            defaultValue: 'none',
            advanced: true,
            placeholder: '$t{text-clipper.ui.optNone}',
            options: [
              { value: 'none', label: '$t{text-clipper.ui.optNone}' },
              { value: 'zh-CN', label: '$t{text-clipper.ui.optZh}' },
              { value: 'en', label: '$t{text-clipper.ui.optEn}' },
            ],
          },
          // B5 出网知情确认（首次一次性同意；仅约束「翻译后入库」的 MyMemory 出境，不翻译=纯本地零出网）
          {
            key: 'outbound_consent',
            label: '$t{text-clipper.ui.fieldConsent}',
            type: 'select',
            advanced: true,
            showWhen: { key: 'translate_lang', notIn: ['', 'none'] },
            help: '$t{text-clipper.ui.consentHelp}',
            defaultValue: (await hasOutboundConsent()) ? '是' : '否',
            options: [
              { value: '是', label: '$t{text-clipper.ui.optYes}' },
              { value: '否', label: '$t{text-clipper.ui.optNo}' },
            ],
          },
          {
            key: 'dirPath',
            label: '$t{text-clipper.ui.fieldDir}',
            type: 'text',
            advanced: true,
            placeholder: 'D:/notes/clippings',
          },
        ],
        submitLabel: '$t{text-clipper.ui.submitLabel}',
        submitMethod: 'saveClip',
      },
      {
        type: 'table',
        title: '$t{text-clipper.ui.historyTitle}',
        flat: true,
        hideWhenEmpty: ['status'],
        filterTabs: {
          key: 'clipKind',
          options: [
            { value: '', label: '$t{text-clipper.ui.tabAll}' },
            { value: 'web', label: '$t{text-clipper.ui.tabWeb}' },
            { value: 'text', label: '$t{text-clipper.ui.tabText}' },
          ],
        },
        searchKeys: ['title', 'source'],
        emptyHint: '$t{text-clipper.ui.emptyHint}',
        emptyCta: { label: '$t{text-clipper.ui.formTitle}', formMethod: 'saveClip' },
        columns: [
          { key: 'title', label: '$t{text-clipper.ui.colTitle}', sortable: 'text', ellipsis: true, tier: 'essential', emphasis: 'title' },
          { key: 'source', label: '$t{text-clipper.ui.colSource}', sortable: 'text', link: true, linkDomain: true, ellipsis: true, width: 200 },
          { key: 'createdAt', label: '$t{text-clipper.ui.colDate}', width: 112, sortable: 'text', tier: 'essential', emphasis: 'tabular' },
          {
            key: 'status',
            label: '$t{text-clipper.ui.colStatus}',
            width: 96,
            i18nCell: true,
            tones: {
              '$t{text-clipper.ui.statusClipping}': 'warning',
              '$t{text-clipper.ui.statusUpdated}': 'success',
              '$t{text-clipper.ui.statusFailed}': 'error',
            },
          },
        ],
        rows: items,
        // 行点击打开产物文档（openKey 契约=编辑器预览）；来源列点击走 link 不冒泡，两不干扰
        openKey: 'filePath',
        // 行级动作（操作列自动渲染，「操作」列头走内核词典）：重新采集=后台重抓替换旧版（非阻塞）；
        // 删除=文件入回收站+重索引（Popconfirm 轻确认）。when 等值过滤：作业进行中的行两按钮收起
        rowActions: [
          { label: '$t{text-clipper.ui.actReclip}', method: 'reclip', paramKey: 'filePath', when: { key: 'canReclip', value: '1' } },
          { label: '$t{text-clipper.ui.actDelete}', method: 'deleteClip', paramKey: 'filePath', danger: true, confirm: '$t{text-clipper.ui.deleteConfirm}', when: { key: 'canDelete', value: '1' } },
        ],
        rowKeyField: 'filePath',
        // 默认序=SQL created_at DESC（v2.9 orderBy 契约声明化；无日期行沉底；行键=filePath）
        orderBy: [{ key: 'createdAt', order: 'desc' }],
      },
    ],
  }
}

module.exports = {
  id: PLUGIN_ID,
  name: '文本剪藏',
  // 版本权威=plugin.json（0.19.0 剪藏页按标准布局重设计：页头搜索+主按钮弹窗表单+高级选项折叠+无重卡列表+Tabs计数筛选）
  version: '0.19.1',
  description: '网页剪藏 + 文本剪藏：抓取网页正文或收藏任意文本为知识库文档，自动重索引立即可查',

  activate(ctx) {
    context = ctx

    // 2026-09-28 单入口收敛：clipper.form 声明式表单面板（modal 承载）已退役——
    // 网页剪藏表单迁入本插件页（pageClipHistory v2 表单卡），全局工作面不再挂载插件入口。

    ctx.registerAgentTool(
      {
        name: 'clip_text',
        // P3-1 注册即声明（exposure 与 tool-exposure.js 基线快照同值——改基线=评审可见；
        // rationale 同批补登 NOTES 基线行）
        exposure: 'full',
        rationale: '文档写副作用：剪藏正文落盘为知识库文档（clippings/，带来源 frontmatter）+ 触发重索引',
        description: '把一段文本剪藏为知识库文档（存入仓库 clippings/ 目录，带来源 frontmatter），并自动重建索引使其立即可查、可出题、可进图谱。用户说"收藏/剪藏/存一段话/记一下"时使用。',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: '文档标题（将作为文件名）' },
            content: { type: 'string', description: '要保存的正文（Markdown）' },
            tags: { type: 'array', items: { type: 'string' }, description: '可选标签' },
            sourceUrl: { type: 'string', description: '可选：来源 URL 或出处说明' },
            repoId: { type: 'string', description: '可选：目标仓库 ID，缺省取第一个仓库' }
          },
          required: ['title', 'content']
        }
      },
      async (args) => {
        const repo = await resolveRepo(ctx, args.repoId)
        if (!repo) return { output: '', error: '没有可用仓库：请先在「仓库管理」添加至少一个仓库' }

        const tagLine = Array.isArray(args.tags) && args.tags.length > 0
          ? `tags: [${args.tags.map((t) => String(t)).join(', ')}]\n`
          : ''
        const sourceLine = args.sourceUrl ? `source: ${String(args.sourceUrl)}\n` : ''
        const md = [
          '---',
          'type: clip',
          `title: ${args.title}`,
          `clipped-at: ${new Date().toISOString()}`,
          sourceLine + tagLine + '---',
          '',
          `# ${args.title}`,
          '',
          String(args.content).trim(),
          ''
        ].join('\n')

        const filePath = `${repo.localPath.replace(/[\\/]+$/, '')}/clippings/${timestamp()}-${sanitizeFileName(args.title)}.md`
        await ctx.writeFile(filePath, md)
        await ctx.reindexRepository(repo.id)

        // 验证：重索引后文档应能被知识库检索到（路径规范化比较，避免分隔符差异误报）
        const norm = (p) => String(p || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
        const indexed = ((await ctx.getDocuments(repo.id)) || []).find((d) => norm(d.filePath) === norm(filePath));

        return {
          output: indexed
            ? `✅ 已剪藏并完成索引：《${args.title}》\n路径: ${filePath}\n已可被搜索、出题与图谱关联。`
            : `⚠️ 文件已写入 ${filePath}，但重索引后未在文档列表中找到它，请检查仓库路径配置。`,
          ui: indexed
            ? { intent: 'open_document', filePath }
            : { intent: 'notify', type: 'warning', message: '剪藏文件已写入，但索引验证未通过' }
        }
      }
    )

    ctx.registerAgentTool(
      {
        name: 'list_clippings',
        // P3-1 注册即声明（exposure 与 tool-exposure.js 基线快照同值——改基线=评审可见；
        // rationale 同批补登 NOTES 基线行）
        exposure: 'read-only',
        rationale: '纯读：遍历仓库文档清单过滤 clippings 目录，零写零外联',
        description: '列出通过文本剪藏收集的所有文档（clippings 目录）。用于回顾采集了哪些内容。',
        parameters: { type: 'object', properties: {} }
      },
      async () => {
        const repos = (await ctx.listRepositories()) || []
        const rows = []
        for (const repo of repos) {
          for (const d of (await ctx.getDocuments(repo.id)) || []) {
            // 路径分隔符归一：Windows 存储为反斜杠，统一按正斜杠判断（修复 list_clippings 在 Windows 恒空）
            const p = String(d.filePath || '').replace(/\\/g, '/')
            if (p.includes('/clippings/') || p.includes('/剪藏/')) {
              rows.push({ title: d.title || d.filePath, repo: repo.name || repo.id, path: d.filePath })
            }
          }
        }
        if (rows.length === 0) return { output: '还没有任何剪藏。用 clip_text 收藏你的第一段内容吧。' }
        return {
          output: `共有 ${rows.length} 条剪藏：\n${rows.map((r) => `- 《${r.title}》(${r.repo})`).join('\n')}`,
          ui: { intent: 'show_view', view: { title: '剪藏收集箱', columns: [
            { key: 'title', label: '标题' }, { key: 'repo', label: '仓库' }, { key: 'path', label: '路径' }
          ], rows } }
        }
      }
    )
  },

  deactivate() {
    context = null
  },

  saveClip,
  pageClipHistory,
  reclip,
  deleteClip,
  // 测试钩子：后台作业台账（单测等待异步作业收敛/注入状态用；非插件能力面）
  reclipJobs,
}
