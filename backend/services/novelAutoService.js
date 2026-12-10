/**
 * 新书自动任务：监测表格、打链接、等上传器、等线上素材、一本书一次搭建。
 * 上传由本机上传器领取。万相按设备空位派书，一台默认同时一本。
 */
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const db = require('../db')
const novelImport = require('./novelImportService')
const novelApi = require('../routes/novel')
const launch = require('./oceanengineLaunch')
const products = require('./oceanengineProduct')
const dianzhong = require('./dianzhongPromoClient')
const changdu = require('./changduPromoClient')

const AGENT_TOKEN_KEY = 'novel_auto_agent_token'
const TICK_MS = 8000
const REFRESH_GAP_MS = 60 * 1000
const REFRESH_TIMEOUT_MS = 30 * 60 * 1000
const REFRESH_CREATE_RETRIES = 2
const VIDEO_WAIT_MS = 60 * 1000
const UPLOADER_OFFLINE_MS = 45 * 1000
const UPLOADER_LEASE_MS = 60 * 1000
const UPLOADER_MAX_ATTEMPTS = 3
const MIN_RUN_MATERIALS = 5
const THIN_MATERIAL_MESSAGE = '素材不到 5 条，不执行'
const URL_RE = /https?:\/\/[^\s"'<>\\]+/gi
const SHEET_DIR = path.join(__dirname, '..', 'data', 'auto-sheets')
const DEFAULT_DZ_DIR = 'E:\\点众小说\\拉书'
const DEFAULT_FQ_DIR = 'E:\\番茄小说\\拉书'

const STEP_LABEL = {
  import: '认书',
  links: '打链接',
  refresh: '刷新链接',
  upload: '上传',
  videos: '等素材',
  launch: '搭建',
  done: '完成',
}

let ticking = false
let timer = null
let linkNextAt = 0

function database() {
  return db.getDb()
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function nowMs() {
  return Date.now()
}

function parseDetail(raw) {
  if (!raw) return {}
  try {
    const data = JSON.parse(raw)
    return data && typeof data === 'object' ? data : {}
  } catch {
    return {}
  }
}

function agentToken() {
  const current = db.getAppSetting(AGENT_TOKEN_KEY, '')
  if (current) return current
  const created = crypto.randomBytes(24).toString('hex')
  db.setAppSetting(AGENT_TOKEN_KEY, created)
  return created
}

function sourceOf(raw) {
  return raw === 'fanqie' || raw === 'changdu' ? 'fanqie' : 'dianzhong'
}

function storeSource(store) {
  const text = String(store || '')
  if (/番茄|常读/.test(text)) return 'fanqie'
  if (/点众/.test(text)) return 'dianzhong'
  return ''
}

function promoSource(source) {
  return sourceOf(source) === 'fanqie' ? 'changdu' : 'dianzhong'
}

function copyrightOf(source) {
  return sourceOf(source) === 'fanqie' ? '番茄' : '点众'
}

function linkPerMinuteMax(source) {
  return sourceOf(source) === 'fanqie' ? 10000 : 120
}

function defaultLinkPerMinute(source) {
  return sourceOf(source) === 'fanqie' ? 3000 : 30
}

function clampLinkPerMinute(value, source) {
  const n = Number(value)
  const fallback = defaultLinkPerMinute(source)
  return Math.min(linkPerMinuteMax(source), Math.max(1, Number.isFinite(n) && n > 0 ? n : fallback))
}

function sideOf(source) {
  return sourceOf(source) === 'fanqie' ? 'fanqie' : 'dianzhong'
}

function strategySource(row) {
  const raw = String((row && (row.source || row.source_key)) || '').trim()
  if (raw === 'fanqie' || raw === 'dianzhong') return raw
  const hasFanqie = Boolean(row && (row.fanqie_channel_id || row.fanqieChannelId || row.fanqie_launch_strategy_id || row.fanqieLaunchStrategyId))
  const hasDianzhong = Boolean(row && (row.dianzhong_channel_id || row.dianzhongChannelId || row.dianzhong_launch_strategy_id || row.dianzhongLaunchStrategyId))
  if (hasFanqie && !hasDianzhong) return 'fanqie'
  if (hasDianzhong && !hasFanqie) return 'dianzhong'
  return ''
}

function mapStrategy(row) {
  if (!row) return null
  const source = strategySource(row)
  return {
    id: row.id,
    name: row.name || '',
    source,
    copyright: source ? copyrightOf(source) : '',
    enabled: Number(row.enabled) === 1,
    intervalMinutes: Number(row.interval_minutes) || 60,
    dianzhongDir: row.dianzhong_dir || DEFAULT_DZ_DIR,
    fanqieDir: row.fanqie_dir || DEFAULT_FQ_DIR,
    dianzhongChannelId: row.dianzhong_channel_id || '',
    fanqieChannelId: row.fanqie_channel_id || '',
    dianzhongLaunchStrategyId: Number(row.dianzhong_launch_strategy_id) || 0,
    fanqieLaunchStrategyId: Number(row.fanqie_launch_strategy_id) || 0,
    convertMd5: Number(row.convert_md5) === 1,
    linkPerMinute: clampLinkPerMinute(row.link_per_minute, source),
    bookConcurrency: Math.min(5, Math.max(1, Number(row.book_concurrency) || 1)),
    productLibraryMode: row.product_library_mode === 'fixed' ? 'fixed' : 'random',
    productPlatformId: row.product_platform_id || '',
    preferUploaderId: Number(row.prefer_uploader_id) || 0,
    dianzhongLastFile: row.dianzhong_last_file || '',
    fanqieLastFile: row.fanqie_last_file || '',
    nextCheckAt: row.next_check_at || '',
    lastCheckAt: row.last_check_at || '',
    lastMessage: row.last_message || '',
    createTime: row.created_at || '',
    updateTime: row.updated_at || '',
  }
}

function mapRun(row) {
  if (!row) return null
  return {
    id: row.id,
    strategyId: row.strategy_id || 0,
    source: row.source || '',
    copyright: copyrightOf(row.source),
    xlsxPath: row.xlsx_path || '',
    filename: row.filename || path.basename(row.xlsx_path || ''),
    status: row.status || '',
    newCount: Number(row.new_count) || 0,
    skippedCount: Number(row.skipped_count) || 0,
    message: row.message || '',
    createTime: row.created_at || '',
    updateTime: row.updated_at || '',
    finishedAt: row.finished_at || '',
  }
}

function phaseOf(row) {
  const status = (row && row.status) || ''
  const runStatus = (row && row.run_status) || ''
  if (status === 'skipped') return 'skipped'
  if (status === 'stopped') return 'stopped'
  if (status === 'done') return 'done'
  if (status === 'failed') return 'failed'
  if (runStatus === 'held') return 'pending'
  if (status === 'running' || status === 'waiting') return 'doing'
  if (runStatus === 'queued' || runStatus === 'running') return 'queued'
  if (status === 'pending') return 'pending'
  return 'doing'
}

function mapBook(row) {
  if (!row) return null
  return {
    id: row.id,
    runId: row.run_id,
    source: row.source || '',
    bookName: row.book_name || '',
    externalBookId: row.external_book_id || '',
    store: row.store || '',
    localBookId: row.local_book_id || 0,
    step: row.step || '',
    stepLabel: STEP_LABEL[row.step] || row.step,
    status: row.status || '',
    message: row.message || '',
    uploadOk: Number(row.upload_ok) || 0,
    uploadFail: Number(row.upload_fail) || 0,
    uploadTotal: Number(row.upload_total) || 0,
    launchOk: Number(row.launch_added) || 0,
    launchFail: Number(row.launch_failed) || 0,
    launchTaskId: row.launch_task_id || 0,
    platformId: row.platform_id || '',
    workerName: row.worker_name || '',
    uploaderId: Number(row.uploader_id) || 0,
    uploaderName: row.uploader_name || '',
    uploaderDeviceId: row.uploader_device_id || '',
    uploadAttempt: Number(row.upload_attempt) || 0,
    copyright: copyrightOf(row.source),
    dramaName: row.drama_name || '',
    createTime: row.created_at || '',
    strategyName: row.strategy_name || '',
    isNew: Number(row.is_new) !== 0,
    materials: materialsOf(row.materials_json),
    materialCount: Number(row.material_count) || materialsOf(row.materials_json).length,
    updateTime: row.updated_at || '',
  }
}

function materialsOf(raw) {
  if (Array.isArray(raw)) return raw.filter(Boolean)
  if (!raw) return []
  try {
    const data = JSON.parse(raw)
    return Array.isArray(data) ? data.map((item) => String(item || '').trim()).filter(Boolean) : []
  } catch {
    return []
  }
}

function materialTotalOf(row) {
  if (!row) return 0
  const counted = Number(row.material_count != null ? row.material_count : row.materialCount) || 0
  const listed = Array.isArray(row.materials) ? row.materials.length : materialsOf(row.materials_json).length
  return Math.max(counted, listed)
}

function tooFewMaterials(row) {
  return materialTotalOf(row) < MIN_RUN_MATERIALS
}

function reportedTooFew(total, message) {
  if (/没有素材|素材不足|素材不够|素材不到/.test(String(message || ''))) return true
  return Number(total) > 0 && Number(total) < MIN_RUN_MATERIALS
}

function getStrategyRow(id) {
  return database().prepare('SELECT * FROM novel_auto_strategies WHERE id = ?').get(id)
}

function ensureDefaultStrategy() {
  const d = database()
  const count = d.prepare('SELECT COUNT(*) AS n FROM novel_auto_strategies').get().n
  if (!count) {
    d.prepare(
      `INSERT INTO novel_auto_strategies (
         name, enabled, interval_minutes, dianzhong_dir, fanqie_dir, link_per_minute, updated_at
       ) VALUES ('默认策略', 0, 60, ?, ?, 30, datetime('now'))`,
    ).run(DEFAULT_DZ_DIR, DEFAULT_FQ_DIR)
  }
  let launchRows = []
  try {
    launchRows = launch.listStrategies()
  } catch {
    launchRows = []
  }
  const dz = launchRows.find((item) => item.copyrightOwner === '点众')
  const fq = launchRows.find((item) => item.copyrightOwner === '番茄')
  const rows = d.prepare('SELECT id, dianzhong_launch_strategy_id, fanqie_launch_strategy_id FROM novel_auto_strategies').all()
  const upd = d.prepare(
    `UPDATE novel_auto_strategies
     SET dianzhong_launch_strategy_id = ?, fanqie_launch_strategy_id = ?, updated_at = datetime('now')
     WHERE id = ?`,
  )
  for (const row of rows) {
    const dzId = Number(row.dianzhong_launch_strategy_id) || (dz && dz.id) || 0
    const fqId = Number(row.fanqie_launch_strategy_id) || (fq && fq.id) || 0
    if (dzId !== Number(row.dianzhong_launch_strategy_id) || fqId !== Number(row.fanqie_launch_strategy_id)) {
      upd.run(dzId, fqId, row.id)
    }
  }
}

function listStrategies() {
  ensureDefaultStrategy()
  return database()
    .prepare('SELECT * FROM novel_auto_strategies ORDER BY id')
    .all()
    .map(mapStrategy)
}

function normalizeStrategyInput(input, current) {
  const src = input || {}
  const base = current || {}
  const interval = Number(src.intervalMinutes != null ? src.intervalMinutes : base.intervalMinutes)
  const perMinute = Number(src.linkPerMinute != null ? src.linkPerMinute : base.linkPerMinute)
  const concurrency = Number(src.bookConcurrency != null ? src.bookConcurrency : base.bookConcurrency)
  const picked = String(src.source != null ? src.source : base.source || '').trim()
  const source = picked === 'fanqie' ? 'fanqie' : picked === 'dianzhong' ? 'dianzhong' : ''
  return {
    source,
    name: String(src.name != null ? src.name : base.name || '').trim().slice(0, 40),
    enabled: src.enabled != null ? (src.enabled ? 1 : 0) : base.enabled ? 1 : 0,
    intervalMinutes: Math.min(24 * 60, Math.max(5, Number.isFinite(interval) ? interval : 60)),
    dianzhongDir: String(src.dianzhongDir != null ? src.dianzhongDir : base.dianzhongDir || DEFAULT_DZ_DIR).trim(),
    fanqieDir: String(src.fanqieDir != null ? src.fanqieDir : base.fanqieDir || DEFAULT_FQ_DIR).trim(),
    dianzhongChannelId: String(src.dianzhongChannelId != null ? src.dianzhongChannelId : base.dianzhongChannelId || '').trim(),
    fanqieChannelId: String(src.fanqieChannelId != null ? src.fanqieChannelId : base.fanqieChannelId || '').trim(),
    dianzhongLaunchStrategyId: Number(src.dianzhongLaunchStrategyId != null ? src.dianzhongLaunchStrategyId : base.dianzhongLaunchStrategyId) || 0,
    fanqieLaunchStrategyId: Number(src.fanqieLaunchStrategyId != null ? src.fanqieLaunchStrategyId : base.fanqieLaunchStrategyId) || 0,
    convertMd5: src.convertMd5 != null ? (src.convertMd5 ? 1 : 0) : base.convertMd5 ? 1 : 0,
    linkPerMinute: clampLinkPerMinute(perMinute, source),
    bookConcurrency: Math.min(5, Math.max(1, Number.isFinite(concurrency) ? concurrency : 1)),
    productLibraryMode: (src.productLibraryMode != null ? src.productLibraryMode : base.productLibraryMode) === 'fixed' ? 'fixed' : 'random',
    productPlatformId: String(src.productPlatformId != null ? src.productPlatformId : base.productPlatformId || '').trim(),
    preferUploaderId: Number(src.preferUploaderId != null ? src.preferUploaderId : base.preferUploaderId) || 0,
  }
}

function saveStrategy(input, id) {
  ensureDefaultStrategy()
  const d = database()
  const current = id ? mapStrategy(getStrategyRow(id)) : null
  if (id && !current) return { error: '策略不存在' }
  const next = normalizeStrategyInput(input, current)
  if (!next.name) return { error: '请填写策略名称' }
  if (!next.source && !id) return { error: '请选择版权' }
  if (id) {
    const enableNow = next.enabled && !current.enabled
    d.prepare(
      `UPDATE novel_auto_strategies SET
         name = ?, source = ?, enabled = ?, interval_minutes = ?, dianzhong_dir = ?, fanqie_dir = ?,
         dianzhong_channel_id = ?, fanqie_channel_id = ?,
         dianzhong_launch_strategy_id = ?, fanqie_launch_strategy_id = ?,
         convert_md5 = ?, link_per_minute = ?, book_concurrency = ?, product_library_mode = ?, product_platform_id = ?,
         prefer_uploader_id = ?,
         next_check_at = CASE WHEN ? = 1 THEN datetime('now') ELSE next_check_at END,
         updated_at = datetime('now')
       WHERE id = ?`,
    )    .run(
      next.name,
      next.source,
      next.enabled,
      next.intervalMinutes,
      next.dianzhongDir,
      next.fanqieDir,
      next.dianzhongChannelId,
      next.fanqieChannelId,
      next.dianzhongLaunchStrategyId,
      next.fanqieLaunchStrategyId,
      next.convertMd5,
      next.linkPerMinute,
      next.bookConcurrency,
      next.productLibraryMode,
      next.productPlatformId,
      next.preferUploaderId,
      enableNow ? 1 : 0,
      id,
    )
    const saved = mapStrategy(getStrategyRow(id))
    rememberActive(saved)
    if (saved && saved.enabled) absorbPending()
    else pauseStrategyBooks(id)
    return saved
  }
  const info = d
    .prepare(
      `INSERT INTO novel_auto_strategies (
         name, source, enabled, interval_minutes, dianzhong_dir, fanqie_dir,
         dianzhong_channel_id, fanqie_channel_id,
         dianzhong_launch_strategy_id, fanqie_launch_strategy_id,
         convert_md5, link_per_minute, book_concurrency, product_library_mode, product_platform_id,
         prefer_uploader_id, next_check_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CASE WHEN ? = 1 THEN datetime('now') ELSE '' END, datetime('now'))`,
    )
    .run(
      next.name,
      next.source,
      next.enabled,
      next.intervalMinutes,
      next.dianzhongDir,
      next.fanqieDir,
      next.dianzhongChannelId,
      next.fanqieChannelId,
      next.dianzhongLaunchStrategyId,
      next.fanqieLaunchStrategyId,
      next.convertMd5,
      next.linkPerMinute,
      next.bookConcurrency,
      next.productLibraryMode,
      next.productPlatformId,
      next.preferUploaderId,
      next.enabled,
    )
  const saved = mapStrategy(getStrategyRow(Number(info.lastInsertRowid)))
  rememberActive(saved)
  if (saved && saved.enabled) absorbPending()
  return saved
}

function removeStrategy(id) {
  const d = database()
  const row = getStrategyRow(id)
  if (!row) return { error: '策略不存在' }
  const active = d
    .prepare(`SELECT COUNT(*) AS n FROM novel_auto_runs WHERE strategy_id = ? AND status IN ('queued', 'running')`)
    .get(id).n
  if (active) return { error: '这条策略还有未完成的任务' }
  d.prepare('DELETE FROM novel_auto_strategies WHERE id = ?').run(id)
  clearActiveIf(id)
  return { id: Number(id) }
}

function options() {
  ensureDefaultStrategy()
  let launchStrategies = []
  try {
    launchStrategies = launch.listStrategies().map((item) => ({
      id: item.id,
      name: item.name,
      copyrightOwner: item.copyrightOwner || '',
    }))
  } catch (e) {
    launchStrategies = []
  }
  let libraries = []
  try {
    libraries = products
      .withLaunchFlags(products.localStoredLibraries())
      .filter((item) => item.launch)
      .map((item) => ({ id: item.id, name: item.name || '' }))
  } catch {
    libraries = []
  }
  return {
    strategies: listStrategies(),
    launchStrategies,
    libraries,
    dianzhongChannels: dianzhong.listChannels(),
    fanqieChannels: changdu.listChannels(),
    uploaders: listUploaders().map((item) => {
      const copy = { ...item }
      delete copy.secret
      return copy
    }),
    agentToken: agentToken(),
    activeDianzhong: (activeStrategy('dianzhong') || {}).id || 0,
    activeFanqie: (activeStrategy('fanqie') || {}).id || 0,
    steps: Object.entries(STEP_LABEL).map(([value, label]) => ({ value, label })),
  }
}

function cell(row, keys) {
  for (const [header, value] of Object.entries(row || {})) {
    if (keys.some((key) => String(header).includes(key))) return String(value == null ? '' : value).trim()
  }
  return ''
}

function planCount(text) {
  const raw = String(text || '').trim().replace(/,/g, '')
  if (!raw) return null
  const n = Number(raw)
  return Number.isFinite(n) ? Math.trunc(n) : null
}

function isNewBook(mark, count) {
  if (String(mark || '').includes('新书')) return true
  return count === 0 && !String(mark || '').includes('已在投')
}

function extractUrls(row) {
  const seen = new Set()
  const urls = []
  for (const [header, value] of Object.entries(row || {})) {
    const title = String(header || '')
    if (/数量/.test(title)) continue
    if (!/爆款|素材|新增/.test(title)) continue
    const text = String(value == null ? '' : value)
    const found = text.match(URL_RE) || []
    for (const raw of found) {
      const url = String(raw).replace(/[.,;，。]+$/, '').trim()
      if (!url || seen.has(url)) continue
      seen.add(url)
      urls.push(url)
    }
  }
  return urls
}

function sheetObjects(input) {
  if (Array.isArray(input)) return input
  const buf = Buffer.isBuffer(input) ? input : fs.readFileSync(input)
  return novelImport.parseXlsxBuffer(buf)
}

function parseSheetBooks(input) {
  const rows = sheetObjects(input)
  const books = []
  const seen = new Set()
  for (const row of rows) {
    const name = cell(row, ['书籍名称', '书名'])
    const bookId = cell(row, ['书籍ID', '书ID'])
    if (!name || !bookId || seen.has(bookId)) continue
    seen.add(bookId)
    const mark = cell(row, ['投放标记'])
    const count = planCount(cell(row, ['目前在投条数', '在投条数']))
    const materials = extractUrls(row)
    const sheetCount = planCount(cell(row, ['爆款素材数量']))
    books.push({
      bookName: name,
      externalBookId: bookId,
      store: cell(row, ['书城']),
      dramaName: cell(row, ['对应漫剧名称', '漫剧名称']),
      mark,
      planCount: count,
      isNew: isNewBook(mark, count),
      materials,
      materialCount: sheetCount == null ? materials.length : sheetCount,
    })
  }
  return books
}

function latestSheet(dir) {
  const root = String(dir || '').trim()
  if (!root || !fs.existsSync(root)) return null
  let best = null
  const consider = (file) => {
    let st
    try {
      st = fs.statSync(file)
    } catch {
      return
    }
    if (!st.isFile()) return
    if (!best || st.mtimeMs > best.mtimeMs) best = { path: file, mtimeMs: st.mtimeMs }
  }
  let entries = []
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return null
  }
  for (const ent of entries) {
    const full = path.join(root, ent.name)
    if (ent.isDirectory()) {
      let names = []
      try {
        names = fs.readdirSync(full)
      } catch {
        continue
      }
      for (const name of names) {
        if (name.startsWith('~$') || !name.toLowerCase().endsWith('.xlsx')) continue
        consider(path.join(full, name))
      }
    } else if (!ent.name.startsWith('~$') && ent.name.toLowerCase().endsWith('.xlsx')) {
      consider(full)
    }
  }
  return best
}

function fileMark(file) {
  return `${file.path}|${Math.round(file.mtimeMs)}`
}

function bookBlocked(source, externalBookId) {
  const row = database()
    .prepare(
      `SELECT b.status, b.step, r.status AS run_status
       FROM novel_auto_books b
       JOIN novel_auto_runs r ON r.id = b.run_id
       WHERE b.source = ? AND b.external_book_id = ?
       ORDER BY b.id DESC LIMIT 1`,
    )
    .get(source, externalBookId)
  if (!row) return ''
  if (row.run_status === 'held' && row.status === 'pending') return '已在待执行'
  if (row.run_status === 'queued' || row.run_status === 'running') {
    if (row.status !== 'failed' && row.status !== 'skipped') return '已在任务中'
  }
  if (row.step === 'done' && row.status === 'done') return '已经搭建过'
  return ''
}

function createRun(strategy, source, filePath, userId, extras = {}) {
  const d = database()
  const key = sourceOf(source)
  let parsed
  try {
    parsed = extras.books || parseSheetBooks(filePath)
  } catch (e) {
    return { error: `表格读不了：${e.message || e}` }
  }
  const enabled = Number(strategy.enabled) === 1 || strategy.enabled === true
  const rows = []
  let skipped = 0
  for (const book of parsed) {
    const store = book.store || (key === 'fanqie' ? '番茄常读' : '点众')
    const storeSide = storeSource(book.store)
    if (storeSide && storeSide !== key) {
      skipped += 1
      continue
    }
    if (!book.isNew || tooFewMaterials(book)) {
      skipped += 1
      continue
    }
    const reason = bookBlocked(key, book.externalBookId)
    if (reason) {
      skipped += 1
      continue
    }
    rows.push({
      book,
      store,
      step: 'import',
      status: 'pending',
      message: '等待执行',
    })
  }
  const fresh = rows
  let status = 'done'
  let message = skipped ? `没有要处理的新书，跳过 ${skipped} 本` : '表格里没有新书'
  if (fresh.length) {
    status = enabled ? 'queued' : 'held'
    message = enabled ? `新书 ${fresh.length} 本` : `新书 ${fresh.length} 本，策略未开启`
    if (skipped) message += `，跳过 ${skipped} 本`
  }
  const info = d
    .prepare(
      `INSERT INTO novel_auto_runs (strategy_id, source, xlsx_path, file_mark, filename, status, new_count, message, user_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`,
    )
    .run(
      strategy.id || 0,
      key,
      filePath,
      '',
      extras.filename || path.basename(filePath || ''),
      status,
      fresh.length,
      message,
      Number(userId) || 0,
    )
  const runId = Number(info.lastInsertRowid)
  if (status === 'done') {
    d.prepare(`UPDATE novel_auto_runs SET finished_at = datetime('now') WHERE id = ?`).run(runId)
  }
  const ins = d.prepare(
    `INSERT INTO novel_auto_books (
       run_id, source, book_name, external_book_id, store, drama_name, material_count, step, status, message, materials_json, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`,
  )
  for (const row of rows) {
    ins.run(
      runId,
      key,
      row.book.bookName,
      row.book.externalBookId,
      row.store,
      row.book.dramaName || '',
      Number(row.book.materialCount) || 0,
      row.step,
      row.status,
      row.message,
      JSON.stringify(row.book.materials || []),
    )
  }
  return mapRun({ ...d.prepare('SELECT * FROM novel_auto_runs WHERE id = ?').get(runId), skipped_count: skipped })
}

function safeFilename(name) {
  const base = path.basename(String(name || 'sheet.xlsx')).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
  return base.toLowerCase().endsWith('.xlsx') ? base : `${base}.xlsx`
}

function intakeSheet(input, userId) {
  ensureDefaultStrategy()
  const source = sourceOf(input && input.source)
  const buffer = input && input.buffer
  if (!Buffer.isBuffer(buffer) || !buffer.length) return { error: '请上传 xlsx 表格' }
  let parsed
  try {
    parsed = parseSheetBooks(buffer)
  } catch (e) {
    return { error: `表格读不了：${e.message || e}` }
  }
  if (!parsed.length) return { error: '表格里没有读到书籍' }
  let strategy = null
  if (input && input.strategyId) {
    strategy = mapStrategy(getStrategyRow(input.strategyId))
    if (!strategy) return { error: '策略不存在' }
    if (strategy.source && strategy.source !== source) {
      return { error: `这条策略是${strategy.copyright}的，不能接${copyrightOf(source)}的书` }
    }
  } else {
    strategy = activeStrategy(source)
  }
  if (!strategy) return { error: `${copyrightOf(source)}还没有打开的执行策略` }
  const day = novelImport.todayLocal()
  const dir = path.join(SHEET_DIR, source, day)
  fs.mkdirSync(dir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '_').slice(0, 15)
  const filename = `${stamp}_${safeFilename(input.filename)}`
  const filePath = path.join(dir, filename)
  fs.writeFileSync(filePath, buffer)
  const run = createRun(strategy, source, filePath, userId, { filename: input.filename || filename, books: parsed })
  if (!run.error) {
    database()
      .prepare(
        `UPDATE novel_auto_strategies SET last_message = ?, last_check_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`,
      )
      .run(run.message || '已交表', strategy.id)
  }
  return run
}

function scanSide(strategyRow, source, userId, forceFile) {
  const strategy = mapStrategy(strategyRow)
  const key = sourceOf(source)
  const dir = key === 'fanqie' ? strategy.fanqieDir : strategy.dianzhongDir
  const file = forceFile ? { path: forceFile, mtimeMs: fs.statSync(forceFile).mtimeMs } : latestSheet(dir)
  if (!file) {
    return { error: '', message: `${copyrightOf(key)}目录里没有表格`, run: null, changed: false }
  }
  const mark = fileMark(file)
  const last = key === 'fanqie' ? strategy.fanqieLastFile : strategy.dianzhongLastFile
  if (!forceFile && mark === last) {
    return { error: '', message: '', run: null, changed: false }
  }
  const active = database()
    .prepare(
      `SELECT id FROM novel_auto_runs
       WHERE xlsx_path = ? AND source = ? AND status IN ('queued', 'running') LIMIT 1`,
    )
    .get(file.path, key)
  if (active) {
    return { error: '', message: '这份表已在任务里', run: mapRun(database().prepare('SELECT * FROM novel_auto_runs WHERE id = ?').get(active.id)), changed: true }
  }
  const run = createRun(strategy, key, file.path, userId)
  if (run.error) return { error: run.error, run: null, changed: true }
  const column = key === 'fanqie' ? 'fanqie_last_file' : 'dianzhong_last_file'
  database()
    .prepare(`UPDATE novel_auto_strategies SET ${column} = ?, last_message = ?, last_check_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`)
    .run(mark, run.message, strategy.id)
  return { error: '', message: run.message, run, changed: true }
}

function checkStrategy(id, userId, source) {
  const row = getStrategyRow(id)
  if (!row) return { error: '策略不存在' }
  const owned = strategySource(row)
  if (source && owned && sourceOf(source) !== owned) {
    return { error: `这条策略是${copyrightOf(owned)}的，不能接${copyrightOf(source)}的书` }
  }
  const sides = source ? [sourceOf(source)] : owned ? [owned] : ['dianzhong', 'fanqie']
  const runs = []
  const messages = []
  for (const side of sides) {
    const result = scanSide(row, side, userId)
    if (result.error) return result
    if (result.run) runs.push(result.run)
    if (result.message) messages.push(result.message)
  }
  const minutes = Math.min(24 * 60, Math.max(5, Number(row.interval_minutes) || 60))
  database()
    .prepare(
      `UPDATE novel_auto_strategies
       SET next_check_at = datetime('now', ?), last_check_at = datetime('now'),
           last_message = ?, updated_at = datetime('now')
       WHERE id = ?`,
    )
    .run(`+${minutes} minutes`, messages.filter(Boolean).join('；') || '没有新表格', id)
  return { runs, message: messages.filter(Boolean).join('；') || '没有新表格' }
}

function startRun(input, userId) {
  ensureDefaultStrategy()
  const strategy = getStrategyRow(input && input.strategyId) || database().prepare('SELECT * FROM novel_auto_strategies ORDER BY id LIMIT 1').get()
  if (!strategy) return { error: '还没有策略' }
  const source = sourceOf(input && input.source)
  const given = String((input && input.xlsxPath) || '').trim()
  let filePath = given
  if (!filePath) {
    const dir = source === 'fanqie' ? strategy.fanqie_dir : strategy.dianzhong_dir
    const file = latestSheet(dir)
    if (!file) return { error: '目录里没有表格' }
    filePath = file.path
  }
  if (!filePath.toLowerCase().endsWith('.xlsx') || !fs.existsSync(filePath)) return { error: '找不到这个表格' }
  const active = database()
    .prepare(`SELECT id FROM novel_auto_runs WHERE xlsx_path = ? AND source = ? AND status IN ('queued', 'running') LIMIT 1`)
    .get(filePath, source)
  if (active) return { error: '这份表已经在执行', id: active.id }
  return createRun(mapStrategy(strategy), source, filePath, userId)
}

function previewBooks(books, source) {
  const key = sourceOf(source)
  return books.map((book) => ({
    bookName: book.bookName,
    externalBookId: book.externalBookId,
    store: book.store || (key === 'fanqie' ? '番茄常读' : '点众'),
    copyright: copyrightOf(key),
    dramaName: book.dramaName || '',
    materialCount: Number(book.materialCount) || (book.materials || []).length,
    materials: book.materials || [],
    isNew: !!book.isNew,
    mark: book.mark || (book.isNew ? '新书' : '已在投'),
    blocked: bookBlocked(key, book.externalBookId) || (tooFewMaterials(book) ? '素材不到 5 条' : ''),
  }))
}

function previewSheet(input) {
  const buffer = input && input.buffer
  if (!Buffer.isBuffer(buffer) || !buffer.length) return { error: '请上传 xlsx 表格' }
  let grid
  try {
    grid = novelImport.parseXlsxGrid(buffer)
  } catch (e) {
    return { error: `表格读不了：${e.message || e}` }
  }
  if (!grid.headers.length || !grid.rows.length) return { error: '表格里没有读到内容' }
  const objects = grid.rows.map((cells) => {
    const row = {}
    grid.headers.forEach((header, index) => {
      if (!header) return
      row[header] = cells[index] == null ? '' : cells[index]
    })
    return row
  })
  let parsed
  try {
    parsed = parseSheetBooks(objects)
  } catch (e) {
    return { error: `表格读不了：${e.message || e}` }
  }
  const books = previewBooks(parsed, input && input.source)
  const byId = new Map(books.map((book) => [book.externalBookId, book]))
  const seen = new Set()
  const rows = grid.rows.map((cells, index) => {
    const bookId = cell(objects[index], ['书籍ID', '书ID'])
    let book = null
    if (bookId && byId.has(bookId) && !seen.has(bookId)) {
      seen.add(bookId)
      book = byId.get(bookId)
    } else if (bookId && seen.has(bookId)) {
      book = { blocked: '表格里重复', externalBookId: bookId, bookName: cell(objects[index], ['书籍名称', '书名']) }
    }
    return { cells, book }
  })
  const fresh = books.filter((book) => book.isNew && !book.blocked).length
  return {
    headers: grid.headers,
    rows,
    total: books.length,
    fresh,
    skipped: books.length - fresh,
  }
}

function bookWhere(status) {
  if (status === 'pending') return `r.status = 'held' AND b.status = 'pending'`
  if (status === 'doing') return `b.status NOT IN ('failed', 'done', 'skipped', 'stopped') AND NOT (r.status = 'held' AND b.status = 'pending')`
  if (status === 'failed') return `b.status = 'failed'`
  if (status === 'done') return `b.status = 'done'`
  if (status === 'stopped') return `b.status = 'stopped'`
  if (status === 'active') return `b.status NOT IN ('failed', 'done', 'skipped', 'stopped')`
  if (status === 'closed') return `b.status IN ('stopped', 'failed')`
  return `b.status != 'skipped'`
}

function listBooks(query) {
  const page = Math.max(1, parseInt(query && query.pageNo, 10) || 1)
  const pageSize = Math.min(100, Math.max(1, parseInt(query && query.pageSize, 10) || 50))
  const source = query && query.source ? sourceOf(query.source) : ''
  let status = String((query && (query.status || query.scope)) || '').trim()
  if (status === 'progress') status = 'all'
  if (!['pending', 'doing', 'failed', 'done', 'stopped', 'active', 'closed', 'all'].includes(status)) status = 'all'
  const order = String((query && query.order) || '').toLowerCase() === 'asc' ? 'ASC' : 'DESC'
  const sourceSql = source ? ' AND b.source = ?' : ''
  const args = source ? [source] : []
  const d = database()
  const countsRow = d.prepare(
    `SELECT
       SUM(CASE WHEN r.status = 'held' AND b.status = 'pending' THEN 1 ELSE 0 END) AS pending,
       SUM(CASE WHEN b.status NOT IN ('failed', 'done', 'skipped', 'stopped') AND NOT (r.status = 'held' AND b.status = 'pending') THEN 1 ELSE 0 END) AS doing,
       SUM(CASE WHEN b.status = 'failed' THEN 1 ELSE 0 END) AS failed,
       SUM(CASE WHEN b.status = 'done' THEN 1 ELSE 0 END) AS done,
       SUM(CASE WHEN b.status = 'stopped' THEN 1 ELSE 0 END) AS stopped
     FROM novel_auto_books b
     JOIN novel_auto_runs r ON r.id = b.run_id
     WHERE b.status != 'skipped'${sourceSql}`,
  ).get(...args)
  const counts = {
    pending: Number(countsRow && countsRow.pending) || 0,
    doing: Number(countsRow && countsRow.doing) || 0,
    failed: Number(countsRow && countsRow.failed) || 0,
    done: Number(countsRow && countsRow.done) || 0,
    stopped: Number(countsRow && countsRow.stopped) || 0,
  }
  counts.all = counts.pending + counts.doing + counts.failed + counts.done + counts.stopped
  const where = bookWhere(status)
  const total = d.prepare(
    `SELECT COUNT(*) AS n FROM novel_auto_books b JOIN novel_auto_runs r ON r.id = b.run_id WHERE ${where}${sourceSql}`,
  ).get(...args).n
  const list = d.prepare(
    `SELECT b.*, r.status AS run_status, s.name AS strategy_name, u.name AS uploader_name, u.device_id AS uploader_device_id,
            t.added AS launch_added, t.failed AS launch_failed
     FROM novel_auto_books b
     JOIN novel_auto_runs r ON r.id = b.run_id
     LEFT JOIN novel_auto_strategies s ON s.id = r.strategy_id
     LEFT JOIN novel_auto_uploaders u ON u.id = b.uploader_id
     LEFT JOIN oceanengine_launch_tasks t ON t.id = b.launch_task_id
     WHERE ${where}${sourceSql}
     ORDER BY b.created_at ${order}, b.id ${order} LIMIT ? OFFSET ?`,
  ).all(...args, pageSize, (page - 1) * pageSize).map((row) => {
    const book = mapBook(row)
    book.runStatus = row.run_status || ''
    book.phase = phaseOf(row)
    return book
  })
  return { list, total, counts, status }
}

function urlsIn(value) {
  if (Array.isArray(value)) {
    return value.flatMap((item) => urlsIn(item))
  }
  const found = String(value || '').match(/https?:\/\/[^\s"'<>\\]+/gi) || []
  const seen = new Set()
  const urls = []
  for (const raw of found) {
    const url = String(raw).replace(/[.,;，。]+$/, '').trim()
    if (!url || seen.has(url)) continue
    seen.add(url)
    urls.push(url)
  }
  return urls
}

function flagNew(book) {
  if (!book || typeof book !== 'object') return true
  if (book.isNew === false || book.isNew === 0 || book.is_new === false || book.is_new === 0) return false
  if (book.isNew === true || book.isNew === 1 || book.is_new === true || book.is_new === 1) return true
  if (book.mark) return isNewBook(book.mark, planCount(book.planCount))
  return true
}

function normalizeIncoming(book, source) {
  if (!book || typeof book !== 'object') return null
  const bookName = String(book.bookName || book.book_name || book.name || '').trim()
  const externalBookId = String(book.externalBookId || book.external_book_id || book.bookId || book.book_id || '').trim()
  if (!bookName || !externalBookId) return null
  const materials = urlsIn(book.materials || book.links || [])
  let materialCount = planCount(book.materialCount != null ? book.materialCount : book.material_count)
  if (materialCount == null) materialCount = materials.length
  const key = sourceOf(source)
  return {
    bookName,
    externalBookId,
    dramaName: String(book.dramaName || book.drama_name || '').trim(),
    store: String(book.store || '').trim() || (key === 'fanqie' ? '番茄常读' : '点众'),
    materials,
    materialCount,
    isNew: flagNew(book),
  }
}

function inboxRun(d, strategyId, source, userId) {
  const existing = d.prepare(
    `SELECT id, strategy_id FROM novel_auto_runs WHERE source = ? AND status = 'held' ORDER BY id DESC LIMIT 1`,
  ).get(source)
  if (existing) {
    if (strategyId && Number(existing.strategy_id) !== Number(strategyId)) {
      d.prepare(`UPDATE novel_auto_runs SET strategy_id = ?, updated_at = datetime('now') WHERE id = ?`).run(strategyId, existing.id)
    }
    return existing.id
  }
  const info = d
    .prepare(
      `INSERT INTO novel_auto_runs (strategy_id, source, xlsx_path, file_mark, filename, status, new_count, message, user_id, created_at, updated_at)
       VALUES (?, ?, '', '', '', 'held', 0, '待执行', ?, datetime('now'), datetime('now'))`,
    )
    .run(strategyId || 0, source, Number(userId) || 0)
  return Number(info.lastInsertRowid)
}

function addPendingBooks(input, userId) {
  ensureDefaultStrategy()
  const source = sourceOf(input && input.source)
  const repeat = Boolean(input && (input.repeat || input.ignoreHistory))
  const raw = Array.isArray(input && input.books) ? input.books : []
  if (!raw.length) return { error: '没有要加入的书' }
  const strategy = activeStrategy(source)
  if (!strategy) return { error: `${copyrightOf(source)}还没有打开的执行策略` }
  const d = database()
  const added = []
  const skipped = []
  const seen = new Set()
  const insert = d.prepare(
    `INSERT INTO novel_auto_books (
       run_id, source, book_name, external_book_id, store, drama_name, material_count, is_new, step, status, message, materials_json, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'import', 'pending', '等待执行', ?, datetime('now'), datetime('now'))`,
  )
  const tx = d.transaction(() => {
    const runId = inboxRun(d, strategy && strategy.id, source, userId)
    for (const item of raw) {
      const book = normalizeIncoming(item, source)
      if (!book) {
        skipped.push({ bookName: '', externalBookId: '', reason: '缺少书名或书籍 ID' })
        continue
      }
      if (seen.has(book.externalBookId)) {
        skipped.push({ bookName: book.bookName, externalBookId: book.externalBookId, reason: '本次重复' })
        continue
      }
      seen.add(book.externalBookId)
      const storeSide = storeSource(book.store)
      if (storeSide && storeSide !== source) {
        skipped.push({
          bookName: book.bookName,
          externalBookId: book.externalBookId,
          reason: `书城是${copyrightOf(storeSide)}，不能进${copyrightOf(source)}`,
        })
        continue
      }
      if (tooFewMaterials(book)) {
        skipped.push({ bookName: book.bookName, externalBookId: book.externalBookId, reason: '素材不到 5 条' })
        continue
      }
      const reason = bookBlocked(source, book.externalBookId)
      if (reason && !(repeat && reason === '已经搭建过')) {
        skipped.push({ bookName: book.bookName, externalBookId: book.externalBookId, reason })
        continue
      }
      const info = insert.run(
        runId,
        source,
        book.bookName,
        book.externalBookId,
        book.store,
        book.dramaName,
        book.materialCount,
        book.isNew ? 1 : 0,
        JSON.stringify(book.materials),
      )
      added.push({ id: Number(info.lastInsertRowid), bookName: book.bookName, externalBookId: book.externalBookId, isNew: book.isNew })
    }
    const count = d.prepare(`SELECT COUNT(*) AS n FROM novel_auto_books WHERE run_id = ? AND status = 'pending'`).get(runId).n
    d.prepare(`UPDATE novel_auto_runs SET new_count = ?, message = ?, updated_at = datetime('now') WHERE id = ?`).run(
      count,
      `待执行 ${count} 本`,
      runId,
    )
  })
  tx()
  const taken = absorbPending()
  return { added: added.length, skipped, queued: taken.started || 0, books: added }
}

function queuedRunFor(d, strategyId, source) {
  const existing = d.prepare(
    `SELECT id FROM novel_auto_runs
     WHERE strategy_id = ? AND source = ? AND status IN ('queued', 'running')
     ORDER BY id DESC LIMIT 1`,
  ).get(strategyId, source)
  if (existing) return existing.id
  const info = d
    .prepare(
      `INSERT INTO novel_auto_runs (strategy_id, source, xlsx_path, file_mark, filename, status, new_count, message, user_id, created_at, updated_at)
       VALUES (?, ?, '', '', '', 'queued', 0, '排队执行', 0, datetime('now'), datetime('now'))`,
    )
    .run(strategyId, source)
  return Number(info.lastInsertRowid)
}

function settleHeldRuns(d) {
  const held = d.prepare(`SELECT id FROM novel_auto_runs WHERE status = 'held'`).all()
  for (const run of held) {
    const left = d.prepare(`SELECT COUNT(*) AS n FROM novel_auto_books WHERE run_id = ? AND status = 'pending'`).get(run.id).n
    if (left) {
      d.prepare(`UPDATE novel_auto_runs SET new_count = ?, message = ?, updated_at = datetime('now') WHERE id = ?`).run(left, `待执行 ${left} 本`, run.id)
    } else {
      d.prepare(
        `UPDATE novel_auto_runs SET status = 'done', new_count = 0, message = '书已开始执行', finished_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`,
      ).run(run.id)
    }
  }
}

function enabledStrategies() {
  return database()
    .prepare(`SELECT * FROM novel_auto_strategies WHERE enabled = 1 ORDER BY id`)
    .all()
    .map((row) => ({ id: row.id, source: strategySource(row), copyright: strategySource(row) ? copyrightOf(strategySource(row)) : '' }))
}

function activeKey(source) {
  return sourceOf(source) === 'fanqie' ? 'novel_auto_active_fanqie' : 'novel_auto_active_dianzhong'
}

function activeStrategy(source) {
  const side = sourceOf(source)
  const list = database()
    .prepare(`SELECT * FROM novel_auto_strategies WHERE enabled = 1 ORDER BY id`)
    .all()
    .map(mapStrategy)
    .filter((item) => !item.source || item.source === side)
  const saved = Number(db.getAppSetting(activeKey(side), '')) || 0
  const hit = list.find((item) => item.id === saved)
  if (hit) return hit
  if (list.length === 1) {
    db.setAppSetting(activeKey(side), String(list[0].id))
    return list[0]
  }
  return null
}

function clearActiveIf(strategyId) {
  for (const side of ['dianzhong', 'fanqie']) {
    if (Number(db.getAppSetting(activeKey(side), '')) === Number(strategyId)) {
      db.setAppSetting(activeKey(side), '')
    }
  }
}

function rememberActive(saved) {
  if (!saved) return
  if (!saved.enabled) {
    clearActiveIf(saved.id)
    return
  }
  const sides = saved.source ? [saved.source] : ['dianzhong', 'fanqie']
  for (const side of sides) {
    const currentId = Number(db.getAppSetting(activeKey(side), '')) || 0
    const current = currentId ? mapStrategy(getStrategyRow(currentId)) : null
    const usable = current && current.enabled && (!current.source || current.source === side)
    if (!usable) db.setAppSetting(activeKey(side), String(saved.id))
  }
}

function setActiveStrategy(source, strategyId) {
  const side = sourceOf(source)
  const row = mapStrategy(getStrategyRow(strategyId))
  if (!row) return { error: '策略不存在' }
  if (!row.enabled) return { error: '请先打开这条策略' }
  if (row.source && row.source !== side) return { error: `这条策略是${row.copyright}的，不能接${copyrightOf(side)}的书` }
  db.setAppSetting(activeKey(side), String(row.id))
  const taken = absorbPending()
  return { source: side, strategyId: row.id, strategyName: row.name, started: taken.started || 0 }
}

function strategiesForBook(strategies, bookSource) {
  const active = activeStrategy(bookSource)
  if (!active) return []
  if (strategies && strategies.length && !strategies.some((item) => item.id === active.id)) return []
  return [active]
}

function claimPendingBooks(strategies, source) {
  const pool = strategies || []
  if (!pool.length) return { error: '请先打开至少一条策略' }
  const side = source ? sourceOf(source) : ''
  const d = database()
  const books = d.prepare(
    `SELECT b.id, b.source FROM novel_auto_books b
     JOIN novel_auto_runs r ON r.id = b.run_id
     WHERE r.status = 'held' AND b.status = 'pending'
     ORDER BY b.id`,
  ).all().filter((book) => !side || book.source === side)
  if (!books.length) return { error: '没有待执行的书' }
  const move = d.prepare(
    `UPDATE novel_auto_books SET run_id = ?, message = '排队等待', updated_at = datetime('now') WHERE id = ?`,
  )
  let started = 0
  let skipped = 0
  const used = new Set()
  const cursor = { dianzhong: 0, fanqie: 0 }
  const tx = d.transaction(() => {
    for (const book of books) {
      const targets = strategiesForBook(pool, book.source)
      if (!targets.length) {
        skipped += 1
        continue
      }
      const key = sourceOf(book.source)
      const strategy = targets[cursor[key] % targets.length]
      cursor[key] += 1
      move.run(queuedRunFor(d, strategy.id, book.source), book.id)
      used.add(strategy.id)
      started += 1
    }
    if (started) settleHeldRuns(d)
  })
  tx()
  if (!started) return { error: '没有能接这些书的策略，点众和番茄要各自配一条' }
  return { started, skipped, strategies: used.size, status: 'queued' }
}

function absorbPending() {
  const enabled = enabledStrategies()
  if (!enabled.length) return { started: 0, skipped: 0 }
  const result = claimPendingBooks(enabled)
  if (result.error) return { started: 0, skipped: 0 }
  return result
}

function pauseStrategyBooks(strategyId) {
  const rows = database()
    .prepare(
      `SELECT b.id, b.launch_task_id, b.step
       FROM novel_auto_books b
       JOIN novel_auto_runs r ON r.id = b.run_id
       WHERE r.strategy_id = ?
         AND r.status IN ('queued', 'running')
         AND b.status IN ('pending', 'waiting', 'running')`,
    )
    .all(strategyId)
  for (const row of rows) {
    if (row.step === 'launch' && row.launch_task_id) {
      try {
        launch.stopTask(row.launch_task_id)
      } catch (e) {
        /* 搭建已经结束 */
      }
      patchBook(row.id, { status: 'stopped', message: '策略已关闭，搭建已停止' })
    }
  }
  database()
    .prepare(
      `UPDATE novel_auto_books
       SET message = '策略已关闭，暂停', updated_at = datetime('now')
       WHERE status IN ('pending', 'waiting')
         AND run_id IN (
           SELECT id FROM novel_auto_runs WHERE strategy_id = ? AND status IN ('queued', 'running')
         )`,
    )
    .run(strategyId)
}

function startPending(input) {
  const raw = input && typeof input === 'object' ? input : {}
  const wanted = Number(raw.strategyId) || 0
  const enabled = enabledStrategies()
  if (!enabled.length) return { error: '请先打开至少一条策略' }
  const targets = wanted ? enabled.filter((row) => Number(row.id) === wanted) : enabled
  if (!targets.length) return { error: '这条策略还没打开' }
  return claimPendingBooks(targets, raw.source)
}

function startBook(id, strategyId) {
  const d = database()
  const row = d.prepare(
    `SELECT b.*, r.status AS run_status FROM novel_auto_books b JOIN novel_auto_runs r ON r.id = b.run_id WHERE b.id = ?`,
  ).get(id)
  if (!row) return { error: '这本书不在列表里' }
  if (row.run_status !== 'held' || row.status !== 'pending') return { error: '这本书已经在执行' }
  const enabled = enabledStrategies()
  if (!enabled.length) return { error: '请先打开至少一条策略' }
  const wanted = Number(strategyId) || 0
  const matched = strategiesForBook(wanted ? enabled.filter((item) => Number(item.id) === wanted) : enabled, row.source)
  const target = matched[0]
  if (!target) return { error: `请先在拉书页选定一条${copyrightOf(row.source)}策略` }
  const tx = d.transaction(() => {
    const runId = queuedRunFor(d, target.id, row.source)
    d.prepare(`UPDATE novel_auto_books SET run_id = ?, message = '排队等待', updated_at = datetime('now') WHERE id = ?`).run(runId, row.id)
    settleHeldRuns(d)
  })
  tx()
  return { id: Number(id), strategyId: target.id, status: 'queued' }
}

function stopSource(source) {
  const key = sourceOf(source)
  const rows = database()
    .prepare(
      `SELECT b.id FROM novel_auto_books b
       JOIN novel_auto_runs r ON r.id = b.run_id
       WHERE b.source = ? AND r.status IN ('queued', 'running')
         AND b.status IN ('pending', 'waiting', 'running')`,
    )
    .all(key)
  let stopped = 0
  for (const row of rows) {
    const result = stopBook(row.id)
    if (!result.error) stopped += 1
  }
  return { stopped }
}

function idList(input) {
  const raw = Array.isArray(input) ? input : input && input.ids
  return [...new Set((Array.isArray(raw) ? raw : []).map((id) => Number(id)).filter((id) => id > 0))]
}

function deleteBook(id) {
  const d = database()
  const row = d.prepare(
    `SELECT b.*, r.status AS run_status FROM novel_auto_books b JOIN novel_auto_runs r ON r.id = b.run_id WHERE b.id = ?`,
  ).get(id)
  if (!row) return { error: '这本书不在列表里' }
  const running = ['pending', 'waiting', 'running'].includes(row.status) && !(row.run_status === 'held' && row.status === 'pending')
  if (running) return { error: '还在执行，先停止再删除' }
  if (row.run_status === 'held' && row.status === 'pending') return removePendingBook(id)
  d.prepare('DELETE FROM novel_auto_books WHERE id = ?').run(id)
  finishIfIdle(row.run_id)
  return { id: Number(id) }
}

function deleteBooks(ids) {
  const wanted = idList(ids)
  if (!wanted.length) return { error: '请选择要删除的书' }
  let deleted = 0
  for (const id of wanted) {
    const result = deleteBook(id)
    if (!result.error) deleted += 1
  }
  return { deleted, skipped: wanted.length - deleted }
}

function stopBooks(ids) {
  const wanted = idList(ids)
  if (!wanted.length) return { error: '请选择要停止的书' }
  let stopped = 0
  for (const id of wanted) {
    const result = stopBook(id)
    if (!result.error) stopped += 1
  }
  return { stopped, skipped: wanted.length - stopped }
}

function retryBooks(ids) {
  const wanted = idList(ids)
  if (!wanted.length) return { error: '请选择要重试的书' }
  let retried = 0
  for (const id of wanted) {
    const result = retryBook(id)
    if (!result.error) retried += 1
  }
  return { retried, skipped: wanted.length - retried }
}

const cancelledUploads = new Map()

function rememberUploadCancel(row) {
  const uploaderId = Number(row && row.uploader_id) || 0
  const bookId = Number(row && row.id) || 0
  if (!uploaderId || !bookId) return
  if (row.step !== 'upload') return
  if (row.status !== 'waiting' && row.status !== 'running') return
  if (!cancelledUploads.has(uploaderId)) cancelledUploads.set(uploaderId, new Set())
  cancelledUploads.get(uploaderId).add(bookId)
}

function takeUploadCancels(uploaderId) {
  const id = Number(uploaderId) || 0
  const pending = cancelledUploads.get(id)
  const remembered = pending && pending.size ? [...pending] : []
  if (pending) pending.clear()
  if (!id) return remembered
  const rows = database()
    .prepare(
      `SELECT id FROM novel_auto_books
       WHERE uploader_id = ? AND step = 'upload' AND status IN ('stopped', 'skipped')`,
    )
    .all(id)
  if (rows.length) {
    const marks = rows.map(() => '?').join(',')
    database()
      .prepare(
        `UPDATE novel_auto_books
         SET uploader_id = 0, worker_name = '', upload_lease_ms = 0, updated_at = datetime('now')
         WHERE id IN (${marks})`,
      )
      .run(...rows.map((row) => row.id))
  }
  return [...new Set([...remembered, ...rows.map((row) => row.id)])]
}

function stopBook(id) {
  const d = database()
  const row = d.prepare(
    `SELECT b.*, r.status AS run_status FROM novel_auto_books b JOIN novel_auto_runs r ON r.id = b.run_id WHERE b.id = ?`,
  ).get(id)
  if (!row) return { error: '这本书不在列表里' }
  if (row.status === 'done') return { error: '这本书已经完成' }
  if (row.status === 'stopped' || row.status === 'skipped') return { error: '这本书已经停了' }
  if (row.run_status === 'held' && row.status === 'pending') return { error: '还没开始，可以移出' }
  if (row.launch_task_id) {
    try {
      launch.stopTask(row.launch_task_id)
    } catch (e) {
      /* 搭建任务已经结束时忽略 */
    }
  }
  rememberUploadCancel(row)
  patchBook(id, {
    status: 'stopped',
    message: '已手动停止',
    uploaderId: 0,
    workerName: '',
    uploadLeaseMs: 0,
  })
  finishIfIdle(row.run_id)
  return { id: Number(id), status: 'stopped' }
}

function removePendingBook(id) {
  const d = database()
  const row = d.prepare('SELECT * FROM novel_auto_books WHERE id = ?').get(id)
  if (!row) return { error: '这本书不在列表里' }
  const run = d.prepare('SELECT status FROM novel_auto_runs WHERE id = ?').get(row.run_id)
  if (!run || run.status !== 'held' || row.status !== 'pending') return { error: '这本书已经开始执行' }
  d.prepare('DELETE FROM novel_auto_books WHERE id = ?').run(id)
  const count = d.prepare(`SELECT COUNT(*) AS n FROM novel_auto_books WHERE run_id = ? AND status = 'pending'`).get(row.run_id).n
  d.prepare(`UPDATE novel_auto_runs SET new_count = ?, message = ?, updated_at = datetime('now') WHERE id = ?`).run(
    count,
    count ? `待执行 ${count} 本` : '待执行',
    row.run_id,
  )
  return { id: Number(id) }
}

function listRuns(query) {
  const page = Math.max(1, parseInt(query && query.pageNo, 10) || 1)
  const pageSize = Math.min(50, Math.max(1, parseInt(query && query.pageSize, 10) || 20))
  const d = database()
  const total = d.prepare('SELECT COUNT(*) AS n FROM novel_auto_runs').get().n
  const rows = d
    .prepare(
      `SELECT r.*,
              (SELECT COUNT(*) FROM novel_auto_books b WHERE b.run_id = r.id AND b.status = 'skipped') AS skipped_count
       FROM novel_auto_runs r
       ORDER BY r.id DESC LIMIT ? OFFSET ?`,
    )
    .all(pageSize, (page - 1) * pageSize)
    .map(mapRun)
  return { list: rows, total }
}

function runDetail(id) {
  const row = database().prepare('SELECT * FROM novel_auto_runs WHERE id = ?').get(id)
  if (!row) return null
  const books = database()
    .prepare('SELECT * FROM novel_auto_books WHERE run_id = ? ORDER BY id')
    .all(id)
    .map(mapBook)
  const skippedCount = books.filter((item) => item.status === 'skipped').length
  return { ...mapRun({ ...row, skipped_count: skippedCount }), books }
}

function stopRun(id) {
  const d = database()
  const row = d.prepare('SELECT * FROM novel_auto_runs WHERE id = ?').get(id)
  if (!row) return { error: '任务不存在' }
  if (row.status === 'done' || row.status === 'stopped') return mapRun(row)
  const active = d
    .prepare(
      `SELECT * FROM novel_auto_books
       WHERE run_id = ? AND status IN ('pending', 'waiting', 'running') AND step != 'launch'`,
    )
    .all(id)
  for (const book of active) rememberUploadCancel(book)
  d.prepare(
    `UPDATE novel_auto_books
     SET status = 'skipped', message = '任务已停止', uploader_id = 0, worker_name = '', upload_lease_ms = 0, updated_at = datetime('now')
     WHERE run_id = ? AND status IN ('pending', 'waiting', 'running') AND step != 'launch'`,
  ).run(id)
  d.prepare(
    `UPDATE novel_auto_runs SET status = 'stopped', message = '已停止', finished_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`,
  ).run(id)
  return mapRun(d.prepare('SELECT * FROM novel_auto_runs WHERE id = ?').get(id))
}

function withoutRefreshClock(raw) {
  const detail = parseDetail(raw)
  delete detail.refreshStartedAt
  delete detail.nextAt
  delete detail.createRetries
  delete detail.lastRefresh
  delete detail.createWarnings
  return Object.keys(detail).length ? JSON.stringify(detail) : ''
}

function retryBook(id) {
  const d = database()
  const row = d.prepare('SELECT * FROM novel_auto_books WHERE id = ?').get(id)
  if (!row) return { error: '这本书不在任务里' }
  const step = row.step === 'done' ? 'launch' : row.step || 'import'
  const again = step === 'upload'
  d.prepare(
    `UPDATE novel_auto_books
     SET status = ?, step = ?, message = ?, detail_json = ?, worker_name = '',
         uploader_id = 0, upload_attempt = 0, upload_lease_ms = 0,
         upload_ok = CASE WHEN ? = 1 THEN 0 ELSE upload_ok END,
         upload_fail = CASE WHEN ? = 1 THEN 0 ELSE upload_fail END,
         upload_total = CASE WHEN ? = 1 THEN 0 ELSE upload_total END,
         launch_task_id = CASE WHEN ? = 'launch' THEN 0 ELSE launch_task_id END,
         updated_at = datetime('now')
     WHERE id = ?`,
  ).run(
    again ? 'waiting' : 'pending',
    step,
    again ? '等待下载器重新领取' : '准备重试',
    withoutRefreshClock(row.detail_json),
    again ? 1 : 0,
    again ? 1 : 0,
    again ? 1 : 0,
    step,
    id,
  )
  d.prepare(
    `UPDATE novel_auto_runs SET status = 'queued', finished_at = NULL, message = '继续执行', updated_at = datetime('now') WHERE id = ?`,
  ).run(row.run_id)
  return mapBook(d.prepare('SELECT * FROM novel_auto_books WHERE id = ?').get(id))
}

function bookStopped(id) {
  const row = database().prepare('SELECT status FROM novel_auto_books WHERE id = ?').get(id)
  return !row || row.status === 'stopped' || row.status === 'skipped'
}

function patchBook(id, fields) {
  const d = database()
  const row = d.prepare('SELECT * FROM novel_auto_books WHERE id = ?').get(id)
  if (!row) return
  if ((row.status === 'stopped' || row.status === 'skipped') && !fields.force) return
  const detail = fields.detail ? JSON.stringify({ ...parseDetail(row.detail_json), ...fields.detail }) : row.detail_json
  d.prepare(
    `UPDATE novel_auto_books SET
       local_book_id = ?, step = ?, status = ?, message = ?, detail_json = ?,
       upload_ok = ?, upload_fail = ?, upload_total = ?, launch_task_id = ?, platform_id = ?,
       worker_name = ?, uploader_id = ?, upload_attempt = ?, upload_lease_ms = ?,
       updated_at = datetime('now')
     WHERE id = ?`,
  ).run(
    fields.localBookId != null ? fields.localBookId : row.local_book_id,
    fields.step || row.step,
    fields.status || row.status,
    fields.message != null ? String(fields.message).slice(0, 500) : row.message,
    detail,
    fields.uploadOk != null ? fields.uploadOk : row.upload_ok,
    fields.uploadFail != null ? fields.uploadFail : row.upload_fail,
    fields.uploadTotal != null ? fields.uploadTotal : row.upload_total,
    fields.launchTaskId != null ? fields.launchTaskId : row.launch_task_id,
    fields.platformId != null ? fields.platformId : row.platform_id,
    fields.workerName != null ? String(fields.workerName).slice(0, 80) : row.worker_name,
    fields.uploaderId != null ? Number(fields.uploaderId) || 0 : Number(row.uploader_id) || 0,
    fields.uploadAttempt != null ? Number(fields.uploadAttempt) || 0 : Number(row.upload_attempt) || 0,
    fields.uploadLeaseMs != null ? Number(fields.uploadLeaseMs) || 0 : Number(row.upload_lease_ms) || 0,
    id,
  )
}

function touchRun(runId, message) {
  database()
    .prepare(`UPDATE novel_auto_runs SET message = ?, updated_at = datetime('now') WHERE id = ?`)
    .run(String(message || '').slice(0, 300), runId)
}

async function pauseLinks(perMinute) {
  const gap = Math.ceil(60000 / Math.max(1, Number(perMinute) || 30))
  const wait = Math.max(0, linkNextAt - nowMs())
  if (wait) await sleep(wait)
  linkNextAt = nowMs() + gap
}

function channelFor(strategy, source) {
  return sourceOf(source) === 'fanqie' ? strategy.fanqieChannelId : strategy.dianzhongChannelId
}

function launchStrategyFor(strategy, source) {
  return sourceOf(source) === 'fanqie' ? strategy.fanqieLaunchStrategyId : strategy.dianzhongLaunchStrategyId
}

function upsertBookOnly(book) {
  const d = database()
  const ext = String(book.external_book_id || '').trim()
  const store = String(book.store || '').trim()
  const name = String(book.book_name || '').trim()
  let row = store
    ? d.prepare('SELECT id FROM novel_books WHERE store = ? AND external_book_id = ?').get(store, ext)
    : null
  if (!row) row = d.prepare('SELECT id FROM novel_books WHERE external_book_id = ? ORDER BY id DESC LIMIT 1').get(ext)
  if (row) {
    d.prepare(
      `UPDATE novel_books SET
         name = CASE WHEN name = '' AND ? != '' THEN ? ELSE name END,
         store = CASE WHEN store = '' AND ? != '' THEN ? ELSE store END,
         last_seen_at = datetime('now'), updated_at = datetime('now')
       WHERE id = ?`,
    ).run(name, name, store, store, row.id)
    return row.id
  }
  const info = d
    .prepare(
      `INSERT INTO novel_books (external_book_id, store, name, first_seen_at, last_seen_at, launch_status, updated_at)
       VALUES (?, ?, ?, datetime('now'), datetime('now'), 'pending', datetime('now'))`,
    )
    .run(ext, store, name)
  return Number(info.lastInsertRowid)
}

async function doLinks(book, strategy) {
  patchBook(book.id, { status: 'running', message: '正在打链接' })
  const perMinute = strategy.linkPerMinute
  let result
  try {
    result = await novelApi.autoCreateBookLinks({
      source: promoSource(book.source),
      externalBookId: book.external_book_id,
      bookName: book.book_name,
      store: book.store,
      channelId: channelFor(strategy, book.source),
      pause: () => pauseLinks(perMinute),
    })
  } catch (e) {
    patchBook(book.id, { status: 'failed', message: e.message || '打链接失败' })
    return
  }
  if (bookStopped(book.id)) return
  if (result.error && !result.created) {
    patchBook(book.id, { status: 'failed', message: result.error, localBookId: result.localBookId || book.local_book_id })
    return
  }
  const warn = (result.warnings || []).join('；')
  const localBookId = result.localBookId || book.local_book_id
  const full = result.planned && !result.created && result.skipped === result.planned
  if (full && result.alreadyReady && !result.monitorMissing) {
    patchBook(book.id, {
      localBookId,
      step: 'upload',
      status: 'waiting',
      message: '每个充值模板都已有链接，跳过打链接',
    })
    assignWaitingUploads()
    return
  }
  if (full) {
    patchBook(book.id, {
      localBookId,
      step: 'refresh',
      status: 'pending',
      message: '每个充值模板都已有链接，不再重复创建',
      detail: { nextAt: 0, createWarnings: [] },
    })
    return
  }
  patchBook(book.id, {
    localBookId,
    step: 'refresh',
    status: 'pending',
    message: `新建 ${result.created || 0} 条，已有 ${result.skipped || 0} 条跳过${warn ? `。${warn}` : ''}`,
    detail: { nextAt: 0, createWarnings: (result.warnings || []).slice(0, 4) },
  })
}

function refreshLeftText(started) {
  const left = REFRESH_TIMEOUT_MS - (nowMs() - (Number(started) || nowMs()))
  const min = Math.max(1, Math.ceil(left / 60000))
  return `最多再等 ${min} 分钟`
}

function refreshGapText(result) {
  const missing = (result && result.missing) || []
  if (!missing.length) return '链接还没齐'
  const absent = new Set((result && result.absent) || [])
  const pending = new Set((result && result.pending) || [])
  return missing
    .slice(0, 4)
    .map((name) => {
      if (absent.has(name)) return `${name} 没打成`
      if (pending.has(name)) return `${name} 已打，链接还没回来`
      return name
    })
    .join('、')
}

function refreshWarnings(detail, created) {
  const rows = []
    .concat((detail && detail.createWarnings) || [])
    .concat((created && created.warnings) || [])
  if (created && created.error && !created.created) rows.push(created.error)
  return [...new Set(rows.map((item) => String(item || '').trim()).filter(Boolean))].slice(-4)
}

function refreshNote(result, detail) {
  const parts = [refreshGapText(result)]
  const warns = refreshWarnings(detail)
  const extra = result && result.warning ? String(result.warning).trim() : ''
  if (extra && !warns.includes(extra)) warns.push(extra)
  if (warns.length) parts.push(warns.join('；'))
  return parts.filter(Boolean).join('。')
}

async function doRefresh(book, strategy) {
  const detail = parseDetail(book.detail_json)
  if (detail.nextAt && nowMs() < detail.nextAt) return
  const started = Number(detail.refreshStartedAt) || nowMs()
  let retries = Number(detail.createRetries) || 0
  const source = promoSource(book.source)
  const channelId = channelFor(strategy, book.source)
  const localBookId = book.local_book_id

  const finishReady = (result) => {
    const extra = result.monitorMissing ? `，${result.monitorMissing} 条还没有监测链接` : ''
    patchBook(book.id, {
      step: 'upload',
      status: 'waiting',
      message: `链接已齐${extra}，等待上传器`,
    })
    assignWaitingUploads()
  }
  const finishPartial = (result) => {
    patchBook(book.id, {
      step: 'upload',
      status: 'waiting',
      message: `缺的档位先跳过：${refreshNote(result, detail)}。其余继续，等待上传器`,
      detail: { refreshStartedAt: started, createRetries: retries, createWarnings: refreshWarnings(detail) },
    })
    assignWaitingUploads()
  }
  const holdRefresh = (result, message) => {
    const note = message || `${refreshNote(result, detail)}，${refreshLeftText(started)}`
    patchBook(book.id, {
      status: 'pending',
      step: 'refresh',
      message: note,
      detail: {
        nextAt: nowMs() + REFRESH_GAP_MS,
        refreshStartedAt: started,
        createRetries: retries,
        createWarnings: refreshWarnings(detail),
        lastRefresh: note,
      },
    })
  }

  patchBook(book.id, { status: 'running', message: '正在刷新链接', detail: { refreshStartedAt: started } })
  let result
  try {
    result = await novelApi.autoRefreshBookLinks({
      source,
      externalBookId: book.external_book_id,
      localBookId,
      channelId,
    })
  } catch (e) {
    const note = e.message || '刷新失败'
    if (nowMs() - started > REFRESH_TIMEOUT_MS) {
      const local = novelApi.autoLinkStatus(localBookId, source, channelId)
      if (local && local.readyCount > 0) {
        finishPartial({ ...local, warning: note })
        return
      }
      patchBook(book.id, {
        status: 'failed',
        message: `刷新超过 30 分钟。${note}`,
        detail: { refreshStartedAt: started, createRetries: retries, createWarnings: refreshWarnings(detail) },
      })
      return
    }
    holdRefresh(null, `${note}，${refreshLeftText(started)}`)
    return
  }
  if (bookStopped(book.id)) return
  if (result.error && !result.templateCount) {
    const local = novelApi.autoLinkStatus(localBookId, source, channelId)
    if (local && local.ready) {
      finishReady(local)
      return
    }
    if (local && local.readyCount > 0 && nowMs() - started > REFRESH_TIMEOUT_MS) {
      finishPartial({ ...local, warning: result.error })
      return
    }
    if (nowMs() - started > REFRESH_TIMEOUT_MS) {
      patchBook(book.id, {
        status: 'failed',
        message: `刷新超过 30 分钟。${result.error}`,
        detail: { refreshStartedAt: started, createRetries: retries, createWarnings: refreshWarnings(detail) },
      })
      return
    }
    holdRefresh(local && local.templateCount ? local : null, `${result.error}，${refreshLeftText(started)}`)
    return
  }
  if (result.ready) {
    finishReady(result)
    return
  }

  const timedOut = nowMs() - started > REFRESH_TIMEOUT_MS
  if (!timedOut && (result.absent || []).length && retries < REFRESH_CREATE_RETRIES) {
    patchBook(book.id, {
      status: 'running',
      message: '正在补打缺的档位',
      detail: { refreshStartedAt: started, createRetries: retries },
    })
    let created = null
    try {
      created = await novelApi.autoCreateBookLinks({
        source,
        externalBookId: book.external_book_id,
        bookName: book.book_name,
        store: book.store,
        channelId,
        pause: () => pauseLinks(strategy.linkPerMinute),
      })
    } catch (e) {
      created = { error: e.message || '补打链接失败', warnings: [e.message || '补打链接失败'] }
    }
    if (bookStopped(book.id)) return
    retries += 1
    detail.createWarnings = refreshWarnings(detail, created)
    const bookId = (created && created.localBookId) || localBookId
    const local = novelApi.autoLinkStatus(bookId, source, channelId)
    result = local && local.templateCount ? local : result
    if (created && created.error && !created.created && !(result.readyCount > 0)) {
      patchBook(book.id, {
        status: 'failed',
        message: created.error,
        detail: { refreshStartedAt: started, createRetries: retries, createWarnings: detail.createWarnings },
      })
      return
    }
    if (result.ready) {
      finishReady(result)
      return
    }
  }

  const absentLeft = (result.absent || []).length > 0
  const pathLeft = (result.pending || []).length > 0
  const settled = absentLeft && !pathLeft && retries >= REFRESH_CREATE_RETRIES
  if ((timedOut || settled) && result.readyCount > 0) {
    finishPartial(result)
    return
  }
  if (timedOut) {
    patchBook(book.id, {
      status: 'failed',
      message: `刷新超过 30 分钟。${refreshNote(result, detail)}`,
      detail: { refreshStartedAt: started, createRetries: retries, createWarnings: refreshWarnings(detail), lastRefresh: refreshNote(result, detail) },
    })
    return
  }
  holdRefresh(result)
}

async function doVideos(book, strategy) {
  const detail = parseDetail(book.detail_json)
  if (detail.nextAt && nowMs() < detail.nextAt) return
  const strategyId = launchStrategyFor(strategy, book.source)
  if (!strategyId) {
    patchBook(book.id, { status: 'failed', message: '策略里还没选这条版权的批量基建模板' })
    return
  }
  let plan
  try {
    plan = await launch.preview({
      strategyId,
      bookName: book.book_name,
      externalBookId: book.external_book_id,
      localBookId: book.local_book_id || 0,
      copyrightOwner: copyrightOf(book.source),
    })
  } catch (e) {
    patchBook(book.id, { status: 'pending', message: e.message || '拉素材失败', detail: { nextAt: nowMs() + VIDEO_WAIT_MS } })
    return
  }
  if (plan.error) {
    const text = String(plan.error)
    if (/推广链接|策略模板/.test(text)) {
      patchBook(book.id, { status: 'failed', message: text })
      return
    }
    patchBook(book.id, { status: 'pending', message: text, detail: { nextAt: nowMs() + VIDEO_WAIT_MS } })
    return
  }
  const count = Number(plan.videoCount) || 0
  if (!count) {
    patchBook(book.id, { status: 'pending', message: '线上还没有这部书的视频', detail: { nextAt: nowMs() + VIDEO_WAIT_MS } })
    return
  }
  if (count < MIN_RUN_MATERIALS) {
    patchBook(book.id, { status: 'stopped', message: `线上只有 ${count} 条视频，不到 5 条，不执行` })
    return
  }
  patchBook(book.id, { step: 'launch', status: 'pending', message: `线上 ${count} 条视频，等待搭建` })
}

function pickLibrary(book, strategy) {
  if (strategy && strategy.productLibraryMode === 'fixed' && strategy.productPlatformId) {
    return String(strategy.productPlatformId)
  }
  if (book.platform_id) return book.platform_id
  const list = products.withLaunchFlags(products.localStoredLibraries())
  const named = list.filter((item) => item.launch && /自动搭建-(小说库|漫剧库)/.test(item.name || ''))
  const pool = named.length ? named : list.filter((item) => item.launch)
  if (!pool.length) return ''
  return String(pool[Math.floor(Math.random() * pool.length)].id || '')
}

async function doLaunch(book, run, strategy) {
  if (book.launch_task_id && book.status === 'running') {
    const task = launch.taskById(book.launch_task_id)
    if (!task) {
      patchBook(book.id, { status: 'failed', message: '搭建任务不见了' })
      return
    }
    if (task.status === 'done' || task.status === 'partial') {
      patchBook(book.id, {
        step: 'done',
        status: 'done',
        message: task.status === 'partial'
          ? `搭建完成，有失败 ${task.failed || 0}，已记在任务记录 #${book.launch_task_id}`
          : `搭建完成，已记在任务记录 #${book.launch_task_id}`,
      })
      return
    }
    if (task.status === 'fail' || task.status === 'stopped') {
      patchBook(book.id, { status: 'failed', message: task.status === 'stopped' ? '搭建已停止' : '搭建失败' })
      return
    }
    patchBook(book.id, { status: 'running', message: `搭建中 ${task.added || 0} 成功 / ${task.failed || 0} 失败` })
    return
  }
  const strategyId = launchStrategyFor(strategy, book.source)
  const platformId = pickLibrary(book, strategy)
  if (!platformId) {
    patchBook(book.id, { status: 'failed', message: '没有可随机的自动搭建商品库' })
    return
  }
  let plan
  try {
    plan = await launch.preview({
      strategyId,
      bookName: book.book_name,
      externalBookId: book.external_book_id,
      localBookId: book.local_book_id || 0,
      copyrightOwner: copyrightOf(book.source),
      platformId,
    })
  } catch (e) {
    patchBook(book.id, { status: 'failed', message: e.message || '搭建预览失败', platformId })
    return
  }
  if (plan.error) {
    patchBook(book.id, { status: 'failed', message: plan.error, platformId })
    return
  }
  const submitInput = {
    strategyId,
    bookName: book.book_name,
    externalBookId: book.external_book_id,
    localBookId: book.local_book_id || 0,
    copyrightOwner: copyrightOf(book.source),
    platformId,
    productMode: 'fresh',
    tiers: plan.selectedTiers || [],
  }
  if (plan.suggestedAccountIds && plan.suggestedAccountIds.length) submitInput.advertiserIds = plan.suggestedAccountIds
  if (bookStopped(book.id)) return
  let submitted
  try {
    submitted = await launch.submit(submitInput, run.user_id || 1)
  } catch (e) {
    patchBook(book.id, { status: 'failed', message: e.message || '搭建提交失败', platformId })
    return
  }
  if (bookStopped(book.id)) {
    if (submitted && submitted.id) {
      try {
        launch.stopTask(submitted.id)
      } catch (e) {
        /* 任务已结束 */
      }
    }
    return
  }
  if (submitted.error) {
    patchBook(book.id, { status: 'failed', message: submitted.error, platformId })
    return
  }
  patchBook(book.id, {
    status: 'running',
    launchTaskId: submitted.id,
    platformId,
    message: `已创建投放任务，记在任务记录 #${submitted.id}`,
  })
}

function finishIfIdle(runId) {
  const d = database()
  const rows = d.prepare('SELECT status FROM novel_auto_books WHERE run_id = ?').all(runId)
  if (!rows.length) return
  if (rows.some((row) => !['done', 'failed', 'skipped', 'stopped'].includes(row.status))) return
  const failed = rows.filter((row) => row.status === 'failed').length
  const done = rows.filter((row) => row.status === 'done').length
  const status = done && failed ? 'done' : failed && !done ? 'failed' : 'done'
  const message = failed ? `完成 ${done} 本，失败 ${failed} 本` : `完成 ${done} 本`
  d.prepare(
    `UPDATE novel_auto_runs SET status = ?, message = ?, finished_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`,
  ).run(status, message, runId)
}

function bookOpen(row) {
  return !['failed', 'done', 'skipped', 'stopped'].includes(row.status)
}

function bookDue(row) {
  const detail = parseDetail(row.detail_json)
  return !detail.nextAt || nowMs() >= detail.nextAt
}

function stopThinBook(row) {
  if (!row || Number(row.launch_task_id) > 0) return false
  if (row.status === 'done' || row.status === 'stopped' || row.status === 'skipped') return false
  if (!tooFewMaterials(row)) return false
  rememberUploadCancel(row)
  patchBook(row.id, {
    status: 'stopped',
    message: THIN_MATERIAL_MESSAGE,
    uploaderId: 0,
    workerName: '',
    uploadLeaseMs: 0,
  })
  return true
}

function settleThinBooks() {
  const rows = database()
    .prepare(
      `SELECT * FROM novel_auto_books
       WHERE status NOT IN ('done', 'stopped', 'skipped') AND IFNULL(launch_task_id, 0) = 0`,
    )
    .all()
  const runs = new Set()
  for (const row of rows) {
    if (!stopThinBook(row)) continue
    runs.add(row.run_id)
  }
  for (const runId of runs) finishIfIdle(runId)
}

async function advanceBook(book, run, strategy) {
  if (bookStopped(book.id)) return
  if (stopThinBook(book)) return
  touchRun(run.id, `${book.book_name} · ${STEP_LABEL[book.step] || book.step}`)
  if (book.step === 'import') {
    const localBookId = upsertBookOnly(book)
    patchBook(book.id, { localBookId, step: 'links', status: 'pending', message: '已写入书籍' })
    return
  }
  if (book.step === 'links') {
    await doLinks(book, strategy)
    return
  }
  if (book.step === 'refresh') {
    await doRefresh(book, strategy)
    return
  }
  if (book.step === 'videos') {
    await doVideos(book, strategy)
    return
  }
  if (book.step === 'launch') {
    await doLaunch(book, run, strategy)
  }
}

async function tickRun(run) {
  const strategy = mapStrategy(getStrategyRow(run.strategy_id)) || mapStrategy({
    id: 0,
    interval_minutes: 60,
    link_per_minute: 30,
    dianzhong_dir: DEFAULT_DZ_DIR,
    fanqie_dir: DEFAULT_FQ_DIR,
  })
  const books = database().prepare('SELECT * FROM novel_auto_books WHERE run_id = ? ORDER BY id').all(run.id)
  const launching = books.find((row) => row.step === 'launch' && row.status === 'running')
  if (launching) {
    await advanceBook(launching, run, strategy)
    finishIfIdle(run.id)
    return
  }
  const first = books.find((row) => bookOpen(row))
  if (!first) {
    finishIfIdle(run.id)
    return
  }
  const firstReady = first.step === 'launch' || ((first.step === 'refresh' || first.step === 'videos') && bookDue(first)) || first.step === 'import' || first.step === 'links'
  if (firstReady && first.step !== 'upload') {
    await advanceBook(first, run, strategy)
    finishIfIdle(run.id)
    return
  }
  const later = books.find((row) => {
    if (row.id === first.id || !bookOpen(row) || row.step === 'launch' || row.step === 'upload') return false
    if (row.step === 'refresh' || row.step === 'videos') return bookDue(row)
    return row.step === 'import' || row.step === 'links'
  })
  if (later) {
    await advanceBook(later, run, strategy)
    finishIfIdle(run.id)
    return
  }
  const waiting = books.filter((row) => bookOpen(row) && row.step === 'upload').length
  if (waiting) touchRun(run.id, `等待上传器处理 ${waiting} 本书`)
  else touchRun(run.id, `${first.book_name} · ${first.message || STEP_LABEL[first.step] || ''}`)
  finishIfIdle(run.id)
}

function uploaderCapacity(row) {
  return Math.min(3, Math.max(1, Number(row && row.capacity) || 1))
}

function uploaderOnline(row, now) {
  const seen = Number(row && row.last_seen_ms) || 0
  return seen > 0 && (now || nowMs()) - seen <= UPLOADER_OFFLINE_MS
}

function uploaderAccepts(uploader, source) {
  const own = String((uploader && uploader.source) || '')
  return !own || own === sourceOf(source)
}

function formatSeen(ms) {
  const n = Number(ms) || 0
  if (!n) return ''
  const d = new Date(n)
  const p = (v) => String(v).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

function uploaderLoads() {
  const rows = database()
    .prepare(
      `SELECT uploader_id,
              SUM(CASE WHEN step = 'upload' AND status = 'running' THEN 1 ELSE 0 END) AS running,
              SUM(CASE WHEN step = 'upload' AND status = 'waiting' THEN 1 ELSE 0 END) AS waiting,
              SUM(CASE WHEN step = 'upload' AND status IN ('waiting', 'running') THEN 1 ELSE 0 END) AS assigned
       FROM novel_auto_books
       WHERE uploader_id > 0
       GROUP BY uploader_id`,
    )
    .all()
  const map = new Map()
  for (const row of rows) {
    map.set(row.uploader_id, {
      running: Number(row.running) || 0,
      waiting: Number(row.waiting) || 0,
      assigned: Number(row.assigned) || 0,
    })
  }
  return map
}

function usedSlots(load) {
  if (!load) return 0
  return load.running + load.waiting
}

function mapUploader(row, load) {
  if (!row) return null
  const source = row.source === 'fanqie' || row.source === 'dianzhong' ? row.source : ''
  return {
    id: row.id,
    name: row.name || '',
    deviceId: row.device_id || '',
    secret: row.secret || '',
    enabled: Number(row.enabled) === 1,
    capacity: uploaderCapacity(row),
    source,
    copyright: source ? copyrightOf(source) : '不限',
    online: uploaderOnline(row),
    lastSeenAt: formatSeen(row.last_seen_ms),
    running: Number(load && load.running) || 0,
    waiting: Number(load && load.waiting) || 0,
    assigned: Number(load && load.assigned) || 0,
    createTime: row.created_at || '',
  }
}

function listUploaders() {
  const loads = uploaderLoads()
  return database()
    .prepare('SELECT * FROM novel_auto_uploaders ORDER BY id')
    .all()
    .map((row) => mapUploader(row, loads.get(row.id)))
}

function uploaderByDevice(deviceId) {
  const key = String(deviceId || '').trim()
  if (!key) return null
  return database().prepare('SELECT * FROM novel_auto_uploaders WHERE device_id = ?').get(key) || null
}

function touchUploaderSeen(id) {
  database()
    .prepare(`UPDATE novel_auto_uploaders SET last_seen_ms = ?, updated_at = datetime('now') WHERE id = ?`)
    .run(nowMs(), id)
}

function newUploaderSecret() {
  return crypto.randomBytes(32).toString('hex')
}

function newUploaderDeviceId() {
  const d = database()
  for (let i = 0; i < 5; i += 1) {
    const deviceId = `up${crypto.randomBytes(4).toString('hex')}`
    const exists = d.prepare('SELECT id FROM novel_auto_uploaders WHERE device_id = ?').get(deviceId)
    if (!exists) return deviceId
  }
  return `up${crypto.randomBytes(8).toString('hex')}`
}

function normalizeUploaderInput(input, current) {
  const src = input || {}
  const base = current || {}
  const capacity = Number(src.capacity != null ? src.capacity : base.capacity)
  const picked = String(src.source != null ? src.source : base.source || '').trim()
  return {
    name: String(src.name != null ? src.name : base.name || '').trim().slice(0, 40),
    enabled: src.enabled != null ? (src.enabled ? 1 : 0) : base.enabled ? 1 : 0,
    capacity: Math.min(3, Math.max(1, Number.isFinite(capacity) ? capacity : 1)),
    source: picked === 'fanqie' ? 'fanqie' : picked === 'dianzhong' ? 'dianzhong' : '',
  }
}

function saveUploader(input, id) {
  const d = database()
  const current = id ? d.prepare('SELECT * FROM novel_auto_uploaders WHERE id = ?').get(id) : null
  if (id && !current) return { error: '上传器不存在' }
  const next = normalizeUploaderInput(input, current ? mapUploader(current) : null)
  if (!next.name) return { error: '请填写名称' }
  if (id) {
    d.prepare(
      `UPDATE novel_auto_uploaders
       SET name = ?, enabled = ?, capacity = ?, source = ?, updated_at = datetime('now')
       WHERE id = ?`,
    ).run(next.name, next.enabled, next.capacity, next.source, id)
    assignWaitingUploads()
    const loads = uploaderLoads()
    return mapUploader(d.prepare('SELECT * FROM novel_auto_uploaders WHERE id = ?').get(id), loads.get(Number(id)))
  }
  const info = d
    .prepare(
      `INSERT INTO novel_auto_uploaders (name, device_id, secret, enabled, capacity, source, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`,
    )
    .run(next.name, newUploaderDeviceId(), newUploaderSecret(), next.enabled, next.capacity, next.source)
  assignWaitingUploads()
  const createdId = Number(info.lastInsertRowid)
  return mapUploader(d.prepare('SELECT * FROM novel_auto_uploaders WHERE id = ?').get(createdId), uploaderLoads().get(createdId))
}

function resetUploaderSecret(id) {
  const d = database()
  const row = d.prepare('SELECT * FROM novel_auto_uploaders WHERE id = ?').get(id)
  if (!row) return { error: '上传器不存在' }
  const secret = newUploaderSecret()
  d.prepare(`UPDATE novel_auto_uploaders SET secret = ?, updated_at = datetime('now') WHERE id = ?`).run(secret, id)
  return mapUploader(d.prepare('SELECT * FROM novel_auto_uploaders WHERE id = ?').get(id), uploaderLoads().get(Number(id)))
}

function removeUploader(id) {
  const d = database()
  const row = d.prepare('SELECT * FROM novel_auto_uploaders WHERE id = ?').get(id)
  if (!row) return { error: '上传器不存在' }
  const books = d
    .prepare(
      `SELECT * FROM novel_auto_books
       WHERE uploader_id = ? AND step = 'upload' AND status IN ('waiting', 'running')`,
    )
    .all(id)
  for (const book of books) {
    if (book.status === 'running') releaseUploaderBook(book, `${row.name} 已删除，等待其他上传器`)
    else patchBook(book.id, { uploaderId: 0, workerName: '', uploadLeaseMs: 0, message: '等待上传器上线' })
  }
  d.prepare(`UPDATE novel_auto_strategies SET prefer_uploader_id = 0, updated_at = datetime('now') WHERE prefer_uploader_id = ?`).run(id)
  d.prepare('DELETE FROM novel_auto_uploaders WHERE id = ?').run(id)
  assignWaitingUploads()
  return { id: Number(id) }
}

function releaseUploaderBook(book, reason) {
  const attempt = (Number(book.upload_attempt) || 0) + 1
  if (attempt >= UPLOADER_MAX_ATTEMPTS) {
    patchBook(book.id, {
      status: 'failed',
      uploaderId: 0,
      workerName: '',
      uploadAttempt: attempt,
      uploadLeaseMs: 0,
      message: '上传器多次掉线',
    })
    finishIfIdle(book.run_id)
    return
  }
  patchBook(book.id, {
    status: 'waiting',
    uploaderId: 0,
    workerName: '',
    uploadAttempt: attempt,
    uploadLeaseMs: 0,
    message: String(reason || '等待其他上传器').slice(0, 500),
  })
}

function reclaimUploaderBooks() {
  const now = nowMs()
  const uploaders = database().prepare('SELECT * FROM novel_auto_uploaders').all()
  const byId = new Map(uploaders.map((row) => [row.id, row]))
  const rows = database()
    .prepare(`SELECT * FROM novel_auto_books WHERE step = 'upload' AND status = 'running'`)
    .all()
  for (const book of rows) {
    const uploader = byId.get(book.uploader_id)
    const offline = !uploader || !uploaderOnline(uploader, now)
    const leaseDead = now > (Number(book.upload_lease_ms) || 0)
    if (!offline && !leaseDead) continue
    const name = (uploader && uploader.name) || book.worker_name || '上传器'
    releaseUploaderBook(book, offline ? `${name} 离线，等待其他上传器` : `${name} 没有进度，等待其他上传器`)
  }
}

function pickUploader(book, uploaders, loads, now, strategyCache, bannedId) {
  const strategyId = Number(book.strategy_id) || 0
  if (!strategyCache.has(strategyId)) strategyCache.set(strategyId, strategyId ? getStrategyRow(strategyId) : null)
  const preferId = Number(strategyCache.get(strategyId) && strategyCache.get(strategyId).prefer_uploader_id) || 0
  const candidates = uploaders.filter((row) => {
    if (bannedId && row.id === bannedId) return false
    if (Number(row.enabled) !== 1 || !uploaderOnline(row, now) || !uploaderAccepts(row, book.source)) return false
    const load = loads.get(row.id)
    return uploaderCapacity(row) - usedSlots(load) > 0
  })
  if (!candidates.length) return null
  const prefer = candidates.find((row) => row.id === preferId)
  if (prefer) return prefer
  candidates.sort((a, b) => usedSlots(loads.get(a.id)) - usedSlots(loads.get(b.id)) || a.id - b.id)
  return candidates[0]
}

function releaseUnclaimed() {
  const rows = database()
    .prepare(
      `SELECT * FROM novel_auto_books
       WHERE step = 'upload' AND status = 'waiting' AND uploader_id > 0
         AND updated_at < datetime('now', '-2 minutes')`,
    )
    .all()
  for (const book of rows) {
    patchBook(book.id, { uploaderId: 0, workerName: '', uploadLeaseMs: 0, message: '上传器未领取，等待其他上传器' })
  }
}

function assignWaitingUploads(skip) {
  settleThinBooks()
  releaseUnclaimed()
  const now = nowMs()
  const d = database()
  const uploaders = d.prepare('SELECT * FROM novel_auto_uploaders').all()
  const loads = uploaderLoads()
  const byId = new Map(uploaders.map((row) => [row.id, row]))
  const assigned = d
    .prepare(
      `SELECT b.*, r.strategy_id
       FROM novel_auto_books b
       JOIN novel_auto_runs r ON r.id = b.run_id
       WHERE r.status IN ('queued', 'running') AND b.step = 'upload' AND b.status = 'waiting' AND b.uploader_id > 0
       ORDER BY b.id`,
    )
    .all()
  for (const book of assigned) {
    const uploader = byId.get(book.uploader_id)
    const ok = uploader && Number(uploader.enabled) === 1 && uploaderOnline(uploader, now) && uploaderAccepts(uploader, book.source)
    if (ok) continue
    patchBook(book.id, { uploaderId: 0, workerName: '', uploadLeaseMs: 0, message: '等待上传器上线' })
    const load = loads.get(book.uploader_id)
    if (load) load.waiting = Math.max(0, load.waiting - 1)
  }
  for (const uploader of uploaders) {
    const load = loads.get(uploader.id) || { running: 0, waiting: 0 }
    let extra = usedSlots(load) - uploaderCapacity(uploader)
    if (extra <= 0) continue
    const waitingBooks = d
      .prepare(
        `SELECT * FROM novel_auto_books
         WHERE uploader_id = ? AND step = 'upload' AND status = 'waiting'
         ORDER BY id DESC`,
      )
      .all(uploader.id)
    for (const book of waitingBooks) {
      if (extra <= 0) break
      patchBook(book.id, { uploaderId: 0, workerName: '', uploadLeaseMs: 0, message: '上传器都在忙' })
      load.waiting = Math.max(0, load.waiting - 1)
      extra -= 1
    }
    loads.set(uploader.id, load)
  }
  const open = d
    .prepare(
      `SELECT b.*, r.strategy_id
       FROM novel_auto_books b
       JOIN novel_auto_runs r ON r.id = b.run_id
       WHERE r.status IN ('queued', 'running') AND b.step = 'upload' AND b.status = 'waiting' AND b.uploader_id = 0
       ORDER BY b.id`,
    )
    .all()
  const strategyCache = new Map()
  for (const book of open) {
    const pick = pickUploader(book, uploaders, loads, now, strategyCache, skip && skip.get(book.id))
    if (!pick) {
      const busy = uploaders.some(
        (row) => Number(row.enabled) === 1 && uploaderOnline(row, now) && uploaderAccepts(row, book.source),
      )
      const message = busy ? '上传器都在忙' : '等待上传器上线'
      if (book.message !== message || book.uploader_id) {
        patchBook(book.id, { uploaderId: 0, workerName: '', uploadLeaseMs: 0, message })
      }
      continue
    }
    patchBook(book.id, {
      uploaderId: pick.id,
      workerName: pick.name || '',
      message: `已分给 ${pick.name}`,
    })
    const load = loads.get(pick.id) || { running: 0, waiting: 0 }
    load.waiting += 1
    loads.set(pick.id, load)
  }
}

function jobsForUploader(uploader) {
  const rows = database()
    .prepare(
      `SELECT b.*, s.convert_md5
       FROM novel_auto_books b
       JOIN novel_auto_runs r ON r.id = b.run_id
       LEFT JOIN novel_auto_strategies s ON s.id = r.strategy_id
       WHERE b.uploader_id = ? AND b.step = 'upload' AND b.status IN ('waiting', 'running')
         AND r.status IN ('queued', 'running')
       ORDER BY b.id`,
    )
    .all(uploader.id)
  return rows.map((row) => ({
    id: row.id,
    runId: row.run_id,
    side: sideOf(row.source),
    copyright: copyrightOf(row.source),
    bookId: row.external_book_id || '',
    bookName: row.book_name || '',
    convertMd5: Number(row.convert_md5) === 1,
    onlyNew: true,
    status: row.status,
    attempt: Number(row.upload_attempt) || 0,
    materials: materialsOf(row.materials_json),
  }))
}

function uploaderView(uploader) {
  const fresh = database().prepare('SELECT * FROM novel_auto_uploaders WHERE id = ?').get(uploader.id) || uploader
  const view = mapUploader(fresh, uploaderLoads().get(fresh.id))
  delete view.secret
  return { fresh, view }
}

function pauseUploader(uploader) {
  database()
    .prepare(`UPDATE novel_auto_uploaders SET last_seen_ms = 0, updated_at = datetime('now') WHERE id = ?`)
    .run(uploader.id)
  reclaimUploaderBooks()
  assignWaitingUploads()
  const { view } = uploaderView(uploader)
  return { uploader: view, jobs: [], stopped: takeUploadCancels(uploader.id) }
}

function heartbeatUploader(uploader, input) {
  const autoOn = input && input.auto
  if (autoOn === false || autoOn === 0 || autoOn === '0' || autoOn === 'false') return pauseUploader(uploader)
  const ping = input && (input.ping === true || input.ping === 1 || input.ping === '1' || input.ping === 'true')
  touchUploaderSeen(uploader.id)
  if (!ping) {
    reclaimUploaderBooks()
    assignWaitingUploads()
  }
  const { fresh, view } = uploaderView(uploader)
  return {
    uploader: view,
    jobs: ping ? [] : jobsForUploader(fresh),
    stopped: ping ? [] : takeUploadCancels(fresh.id),
  }
}

async function tickStrategy(strategy) {
  const runs = database()
    .prepare(`SELECT * FROM novel_auto_runs WHERE strategy_id = ? AND status IN ('queued', 'running') ORDER BY id`)
    .all(strategy.id)
  for (const run of runs) {
    if (run.status === 'queued') {
      database().prepare(`UPDATE novel_auto_runs SET status = 'running', updated_at = datetime('now') WHERE id = ?`).run(run.id)
      run.status = 'running'
    }
    while (true) {
      const books = database().prepare('SELECT * FROM novel_auto_books WHERE run_id = ? ORDER BY id').all(run.id)
      const launching = books.find((row) => row.step === 'launch' && row.status === 'running')
      if (launching) {
        await advanceBook(launching, run, strategy)
        break
      }
      const next = books.find((row) => {
        if (!bookOpen(row) || row.step === 'upload') return false
        if (row.step === 'refresh' || row.step === 'videos') return bookDue(row)
        return row.step === 'import' || row.step === 'links' || row.step === 'launch'
      })
      if (!next) break
      await advanceBook(next, run, strategy)
    }
    const books = database().prepare('SELECT * FROM novel_auto_books WHERE run_id = ? ORDER BY id').all(run.id)
    const waiting = books.filter((row) => bookOpen(row) && row.step === 'upload').length
    if (waiting) touchRun(run.id, `等待上传器处理 ${waiting} 本书`)
    finishIfIdle(run.id)
  }
}

async function tick() {
  if (ticking) return
  ticking = true
  try {
    ensureDefaultStrategy()
    settleThinBooks()
    reclaimUploaderBooks()
    assignWaitingUploads()
    absorbPending()
    const rows = database().prepare(`SELECT * FROM novel_auto_strategies WHERE enabled = 1 ORDER BY id`).all()
    for (const row of rows) {
      await tickStrategy(mapStrategy(row))
    }
  } catch (e) {
    console.error('[novel-auto] tick', e.message)
  } finally {
    ticking = false
  }
}

function start() {
  if (timer) return
  timer = setInterval(() => {
    tick().catch((e) => console.error('[novel-auto] tick', e.message))
  }, TICK_MS)
  if (timer.unref) timer.unref()
  setTimeout(() => {
    tick().catch((e) => console.error('[novel-auto] tick', e.message))
  }, 3000).unref()
}

function pendingUploads(uploader) {
  touchUploaderSeen(uploader.id)
  reclaimUploaderBooks()
  assignWaitingUploads()
  const fresh = database().prepare('SELECT * FROM novel_auto_uploaders WHERE id = ?').get(uploader.id)
  const current = fresh || uploader
  return { jobs: jobsForUploader(current), stopped: takeUploadCancels(current.id) }
}

function claimUploads(uploader, ids) {
  touchUploaderSeen(uploader.id)
  const wanted = [...new Set((Array.isArray(ids) ? ids : []).map((id) => Number(id)).filter((id) => id > 0))]
  if (!wanted.length) return { claimed: [] }
  const d = database()
  const marks = wanted.map(() => '?').join(',')
  const rows = d
    .prepare(
      `SELECT id FROM novel_auto_books
       WHERE id IN (${marks}) AND uploader_id = ? AND step = 'upload' AND status = 'waiting'`,
    )
    .all(...wanted, uploader.id)
  const claimed = rows.map((row) => row.id)
  if (claimed.length) {
    const name = String(uploader.name || '').slice(0, 80)
    d.prepare(
      `UPDATE novel_auto_books
       SET status = 'running', message = ?, worker_name = ?, upload_lease_ms = ?, updated_at = datetime('now')
       WHERE id IN (${claimed.map(() => '?').join(',')})`,
    ).run(`${name} 上传中`, name, nowMs() + UPLOADER_LEASE_MS, ...claimed)
  }
  return { claimed }
}

function reportRetryable(input) {
  const flag = input && input.retryable
  return flag === true || flag === 1 || flag === '1' || flag === 'true'
}

function reportUpload(uploader, input) {
  touchUploaderSeen(uploader.id)
  const id = Number(input && input.id) || 0
  const row = database().prepare('SELECT * FROM novel_auto_books WHERE id = ?').get(id)
  if (!row || row.step !== 'upload') return { error: '没有这条待上传的书' }
  if (row.status === 'stopped' || row.status === 'skipped' || Number(row.uploader_id) !== Number(uploader.id)) {
    return { error: '这本书没有分给这台上传器' }
  }
  const status = String((input && input.status) || '').trim()
  const okCount = Number(input && input.ok) || 0
  const fail = Number(input && input.fail) || 0
  const total = Number(input && input.total) || okCount + fail
  const message = String((input && input.message) || '').trim()
  if (reportedTooFew(total, message)) {
    rememberUploadCancel(row)
    patchBook(id, {
      status: 'stopped',
      uploadOk: okCount,
      uploadFail: fail,
      uploadTotal: total,
      uploadLeaseMs: 0,
      uploaderId: 0,
      workerName: '',
      message: THIN_MATERIAL_MESSAGE,
    })
    finishIfIdle(row.run_id)
    return mapBook(database().prepare('SELECT * FROM novel_auto_books WHERE id = ?').get(id))
  }
  if (status === 'running') {
    patchBook(id, {
      status: 'running',
      uploadOk: okCount,
      uploadFail: fail,
      uploadTotal: total,
      uploadLeaseMs: nowMs() + UPLOADER_LEASE_MS,
      message: message || `上传中 ${okCount}/${total || '?'}`,
    })
    return mapBook(database().prepare('SELECT * FROM novel_auto_books WHERE id = ?').get(id))
  }
  if (status === 'failed' || (status === 'done' && okCount <= 0 && fail > 0)) {
    if (status === 'failed' && reportRetryable(input)) {
      releaseUploaderBook(row, message || `${uploader.name} 上传中断，等待其他上传器`)
      assignWaitingUploads(new Map([[row.id, Number(uploader.id)]]))
      return mapBook(database().prepare('SELECT * FROM novel_auto_books WHERE id = ?').get(id))
    }
    patchBook(id, {
      status: 'failed',
      uploadOk: okCount,
      uploadFail: fail,
      uploadTotal: total,
      uploadLeaseMs: 0,
      message: message || '上传失败',
    })
    finishIfIdle(row.run_id)
    return mapBook(database().prepare('SELECT * FROM novel_auto_books WHERE id = ?').get(id))
  }
  if (status === 'done' || status === 'partial') {
    patchBook(id, {
      step: 'videos',
      status: 'pending',
      uploadOk: okCount,
      uploadFail: fail,
      uploadTotal: total,
      uploadLeaseMs: 0,
      message: message || (fail ? `上传完成，失败 ${fail} 条` : `上传完成 ${okCount} 条`),
      detail: { nextAt: 0 },
    })
    assignWaitingUploads()
    return mapBook(database().prepare('SELECT * FROM novel_auto_books WHERE id = ?').get(id))
  }
  return { error: '状态只接受 running、done、partial、failed' }
}

module.exports = {
  STEP_LABEL,
  agentToken,
  options,
  listStrategies,
  saveStrategy,
  removeStrategy,
  checkStrategy,
  startRun,
  listRuns,
  runDetail,
  stopRun,
  retryBook,
  listUploaders,
  saveUploader,
  removeUploader,
  resetUploaderSecret,
  uploaderByDevice,
  heartbeatUploader,
  pauseUploader,
  pendingUploads,
  claimUploads,
  reportUpload,
  parseSheetBooks,
  previewSheet,
  listBooks,
  addPendingBooks,
  startPending,
  setActiveStrategy,
  startBook,
  stopBook,
  stopSource,
  stopBooks,
  retryBooks,
  deleteBooks,
  removePendingBook,
  intakeSheet,
  isNewBook,
  start,
  tick,
}
