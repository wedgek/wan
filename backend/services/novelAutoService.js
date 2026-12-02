/**
 * 新书自动任务：监测表格、打链接、等上传器、等线上素材、一本书一次搭建。
 * 上传本身由本机「巨量素材上传器」领取任务后执行。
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
const VIDEO_WAIT_MS = 60 * 1000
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

function promoSource(source) {
  return sourceOf(source) === 'fanqie' ? 'changdu' : 'dianzhong'
}

function copyrightOf(source) {
  return sourceOf(source) === 'fanqie' ? '番茄' : '点众'
}

function sideOf(source) {
  return sourceOf(source) === 'fanqie' ? 'fanqie' : 'dianzhong'
}

function mapStrategy(row) {
  if (!row) return null
  return {
    id: row.id,
    name: row.name || '',
    enabled: Number(row.enabled) === 1,
    intervalMinutes: Number(row.interval_minutes) || 60,
    dianzhongDir: row.dianzhong_dir || DEFAULT_DZ_DIR,
    fanqieDir: row.fanqie_dir || DEFAULT_FQ_DIR,
    dianzhongChannelId: row.dianzhong_channel_id || '',
    fanqieChannelId: row.fanqie_channel_id || '',
    dianzhongLaunchStrategyId: Number(row.dianzhong_launch_strategy_id) || 0,
    fanqieLaunchStrategyId: Number(row.fanqie_launch_strategy_id) || 0,
    convertMd5: Number(row.convert_md5) === 1,
    linkPerMinute: Math.min(120, Math.max(1, Number(row.link_per_minute) || 30)),
    productLibraryMode: row.product_library_mode === 'fixed' ? 'fixed' : 'random',
    productPlatformId: row.product_platform_id || '',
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
    launchTaskId: row.launch_task_id || 0,
    platformId: row.platform_id || '',
    workerName: row.worker_name || '',
    materialCount: materialsOf(row.materials_json).length,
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
  return {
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
    linkPerMinute: Math.min(120, Math.max(1, Number.isFinite(perMinute) ? perMinute : 30)),
    productLibraryMode: (src.productLibraryMode != null ? src.productLibraryMode : base.productLibraryMode) === 'fixed' ? 'fixed' : 'random',
    productPlatformId: String(src.productPlatformId != null ? src.productPlatformId : base.productPlatformId || '').trim(),
  }
}

function saveStrategy(input, id) {
  ensureDefaultStrategy()
  const d = database()
  const current = id ? mapStrategy(getStrategyRow(id)) : null
  if (id && !current) return { error: '策略不存在' }
  const next = normalizeStrategyInput(input, current)
  if (!next.name) return { error: '请填写策略名称' }
  if (id) {
    const enableNow = next.enabled && !current.enabled
    d.prepare(
      `UPDATE novel_auto_strategies SET
         name = ?, enabled = ?, interval_minutes = ?, dianzhong_dir = ?, fanqie_dir = ?,
         dianzhong_channel_id = ?, fanqie_channel_id = ?,
         dianzhong_launch_strategy_id = ?, fanqie_launch_strategy_id = ?,
         convert_md5 = ?, link_per_minute = ?, product_library_mode = ?, product_platform_id = ?,
         next_check_at = CASE WHEN ? = 1 THEN datetime('now') ELSE next_check_at END,
         updated_at = datetime('now')
       WHERE id = ?`,
    ).run(
      next.name,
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
      next.productLibraryMode,
      next.productPlatformId,
      enableNow ? 1 : 0,
      id,
    )
    if (enableNow) releaseHeldRuns(id)
    return mapStrategy(getStrategyRow(id))
  }
  const info = d
    .prepare(
      `INSERT INTO novel_auto_strategies (
         name, enabled, interval_minutes, dianzhong_dir, fanqie_dir,
         dianzhong_channel_id, fanqie_channel_id,
         dianzhong_launch_strategy_id, fanqie_launch_strategy_id,
         convert_md5, link_per_minute, product_library_mode, product_platform_id,
         next_check_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CASE WHEN ? = 1 THEN datetime('now') ELSE '' END, datetime('now'))`,
    )
    .run(
      next.name,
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
      next.productLibraryMode,
      next.productPlatformId,
      next.enabled,
    )
  return mapStrategy(getStrategyRow(Number(info.lastInsertRowid)))
}

function releaseHeldRuns(strategyId) {
  database()
    .prepare(
      `UPDATE novel_auto_runs SET status = 'queued', message = '策略已开启', updated_at = datetime('now')
       WHERE strategy_id = ? AND status = 'held'`,
    )
    .run(strategyId)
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
    agentToken: agentToken(),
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

function parseSheetBooks(input) {
  const buf = Buffer.isBuffer(input) ? input : fs.readFileSync(input)
  const rows = novelImport.parseXlsxBuffer(buf)
  const books = []
  const seen = new Set()
  for (const row of rows) {
    const name = cell(row, ['书籍名称', '书名'])
    const bookId = cell(row, ['书籍ID', '书ID'])
    if (!name || !bookId || seen.has(bookId)) continue
    seen.add(bookId)
    const mark = cell(row, ['投放标记'])
    const count = planCount(cell(row, ['目前在投条数', '在投条数']))
    books.push({
      bookName: name,
      externalBookId: bookId,
      store: cell(row, ['书城']),
      mark,
      planCount: count,
      isNew: isNewBook(mark, count),
      materials: extractUrls(row),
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
  for (const book of parsed) {
    const store = book.store || (key === 'fanqie' ? '番茄常读' : '点众')
    if (!book.isNew) {
      rows.push({
        book,
        store,
        step: 'done',
        status: 'skipped',
        message: '已在投，不处理',
      })
      continue
    }
    const reason = bookBlocked(key, book.externalBookId)
    if (reason) {
      rows.push({ book, store, step: 'done', status: 'skipped', message: reason })
      continue
    }
    rows.push({
      book,
      store,
      step: 'import',
      status: 'pending',
      message: '等待处理',
    })
  }
  const fresh = rows.filter((row) => row.status === 'pending')
  const skipped = rows.length - fresh.length
  let status = 'done'
  let message = skipped ? `没有要处理的新书，跳过 ${skipped} 本` : '表格里没有新书'
  if (fresh.length) {
    status = enabled ? 'queued' : 'held'
    message = enabled ? `新书 ${fresh.length} 本` : `新书 ${fresh.length} 本，策略未开启`
    if (skipped) message += `，跳过 ${skipped} 本`
  }
  const info = d
    .prepare(
      `INSERT INTO novel_auto_runs (strategy_id, source, xlsx_path, file_mark, filename, status, new_count, message, user_id, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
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
       run_id, source, book_name, external_book_id, store, step, status, message, materials_json, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
  )
  for (const row of rows) {
    ins.run(
      runId,
      key,
      row.book.bookName,
      row.book.externalBookId,
      row.store,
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
  const strategy =
    (input && input.strategyId && getStrategyRow(input.strategyId)) ||
    database().prepare('SELECT * FROM novel_auto_strategies ORDER BY id LIMIT 1').get()
  if (!strategy) return { error: '还没有策略配置，请先到策略配置页保存' }
  const day = novelImport.todayLocal()
  const dir = path.join(SHEET_DIR, source, day)
  fs.mkdirSync(dir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '_').slice(0, 15)
  const filename = `${stamp}_${safeFilename(input.filename)}`
  const filePath = path.join(dir, filename)
  fs.writeFileSync(filePath, buffer)
  const run = createRun(mapStrategy(strategy), source, filePath, userId, { filename: input.filename || filename, books: parsed })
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
  const sides = source ? [sourceOf(source)] : ['dianzhong', 'fanqie']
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
  d.prepare(
    `UPDATE novel_auto_books SET status = 'skipped', message = '任务已停止', updated_at = datetime('now')
     WHERE run_id = ? AND status IN ('pending', 'waiting', 'running') AND step != 'launch'`,
  ).run(id)
  d.prepare(
    `UPDATE novel_auto_runs SET status = 'stopped', message = '已停止', finished_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`,
  ).run(id)
  return mapRun(d.prepare('SELECT * FROM novel_auto_runs WHERE id = ?').get(id))
}

function retryBook(id) {
  const d = database()
  const row = d.prepare('SELECT * FROM novel_auto_books WHERE id = ?').get(id)
  if (!row) return { error: '这本书不在任务里' }
  const step = row.step === 'done' ? 'launch' : row.step || 'import'
  d.prepare(
    `UPDATE novel_auto_books
     SET status = 'pending', step = ?, message = '准备重试', launch_task_id = CASE WHEN ? = 'launch' THEN 0 ELSE launch_task_id END,
         updated_at = datetime('now')
     WHERE id = ?`,
  ).run(step, step, id)
  d.prepare(
    `UPDATE novel_auto_runs SET status = 'queued', finished_at = NULL, message = '继续执行', updated_at = datetime('now') WHERE id = ?`,
  ).run(row.run_id)
  return mapBook(d.prepare('SELECT * FROM novel_auto_books WHERE id = ?').get(id))
}

function patchBook(id, fields) {
  const d = database()
  const row = d.prepare('SELECT * FROM novel_auto_books WHERE id = ?').get(id)
  if (!row) return
  const detail = fields.detail ? JSON.stringify({ ...parseDetail(row.detail_json), ...fields.detail }) : row.detail_json
  d.prepare(
    `UPDATE novel_auto_books SET
       local_book_id = ?, step = ?, status = ?, message = ?, detail_json = ?,
       upload_ok = ?, upload_fail = ?, upload_total = ?, launch_task_id = ?, platform_id = ?,
       worker_name = ?,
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
  if (result.error && !result.created) {
    patchBook(book.id, { status: 'failed', message: result.error, localBookId: result.localBookId || book.local_book_id })
    return
  }
  const warn = (result.warnings || []).join('；')
  patchBook(book.id, {
    localBookId: result.localBookId || book.local_book_id,
    step: 'refresh',
    status: 'pending',
    message: `新建 ${result.created || 0} 条，跳过 ${result.skipped || 0} 条${warn ? `。${warn}` : ''}`,
    detail: { nextAt: 0 },
  })
}

async function doRefresh(book, strategy) {
  const detail = parseDetail(book.detail_json)
  if (detail.nextAt && nowMs() < detail.nextAt) return
  const started = Number(detail.refreshStartedAt) || nowMs()
  if (nowMs() - started > REFRESH_TIMEOUT_MS) {
    patchBook(book.id, {
      status: 'failed',
      message: detail.lastRefresh ? `刷新超过 30 分钟。${detail.lastRefresh}` : '刷新超过 30 分钟，链接还没齐',
      detail: { refreshStartedAt: started },
    })
    return
  }
  patchBook(book.id, { status: 'running', message: '正在刷新链接', detail: { refreshStartedAt: started } })
  let result
  try {
    result = await novelApi.autoRefreshBookLinks({
      source: promoSource(book.source),
      externalBookId: book.external_book_id,
      localBookId: book.local_book_id,
      channelId: channelFor(strategy, book.source),
    })
  } catch (e) {
    patchBook(book.id, {
      status: 'pending',
      step: 'refresh',
      message: e.message || '刷新失败',
      detail: { nextAt: nowMs() + REFRESH_GAP_MS, refreshStartedAt: started },
    })
    return
  }
  if (result.error && !result.templateCount) {
    patchBook(book.id, { status: 'failed', message: result.error, detail: { refreshStartedAt: started } })
    return
  }
  if (result.ready) {
    const extra = result.monitorMissing ? `，${result.monitorMissing} 条还没有监测链接` : ''
    patchBook(book.id, {
      step: 'upload',
      status: 'waiting',
      message: `链接已齐${extra}，等待下载器`,
    })
    return
  }
  const missing = (result.missing || []).slice(0, 4).join('、')
  const waitText = result.warning || `还缺 ${result.templateCount - result.readyCount} 个档位${missing ? `：${missing}` : ''}`
  patchBook(book.id, {
    status: 'pending',
    step: 'refresh',
    message: waitText,
    detail: { nextAt: nowMs() + REFRESH_GAP_MS, refreshStartedAt: started, lastRefresh: waitText },
  })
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
        message: task.status === 'partial' ? `搭建完成，有失败 ${task.failed || 0}` : '搭建完成',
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
    copyrightOwner: copyrightOf(book.source),
    platformId,
    productMode: 'fresh',
    tiers: plan.selectedTiers || [],
  }
  if (plan.suggestedAccountIds && plan.suggestedAccountIds.length) submitInput.advertiserIds = plan.suggestedAccountIds
  let submitted
  try {
    submitted = await launch.submit(submitInput, run.user_id || 1)
  } catch (e) {
    patchBook(book.id, { status: 'failed', message: e.message || '搭建提交失败', platformId })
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
    message: `已提交搭建 #${submitted.id}`,
  })
}

function finishIfIdle(runId) {
  const d = database()
  const rows = d.prepare('SELECT status FROM novel_auto_books WHERE run_id = ?').all(runId)
  if (!rows.length) return
  if (rows.some((row) => !['done', 'failed', 'skipped'].includes(row.status))) return
  const failed = rows.filter((row) => row.status === 'failed').length
  const done = rows.filter((row) => row.status === 'done').length
  const status = done && failed ? 'done' : failed && !done ? 'failed' : 'done'
  const message = failed ? `完成 ${done} 本，失败 ${failed} 本` : `完成 ${done} 本`
  d.prepare(
    `UPDATE novel_auto_runs SET status = ?, message = ?, finished_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`,
  ).run(status, message, runId)
}

function bookOpen(row) {
  return !['failed', 'done', 'skipped'].includes(row.status)
}

function bookDue(row) {
  const detail = parseDetail(row.detail_json)
  return !detail.nextAt || nowMs() >= detail.nextAt
}

async function advanceBook(book, run, strategy) {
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

function reclaimStaleUploads() {
  database()
    .prepare(
      `UPDATE novel_auto_books
       SET status = 'waiting', message = '上传器超时，重新等待', updated_at = datetime('now')
       WHERE step = 'upload' AND status = 'running' AND updated_at < datetime('now', '-30 minutes')`,
    )
    .run()
}

async function tick() {
  if (ticking) return
  ticking = true
  try {
    ensureDefaultStrategy()
    reclaimStaleUploads()
    const enabled = database().prepare(`SELECT id FROM novel_auto_strategies WHERE enabled = 1`).all()
    for (const row of enabled) releaseHeldRuns(row.id)
    const active = database().prepare(`SELECT * FROM novel_auto_runs WHERE status = 'running' ORDER BY id LIMIT 1`).get()
    let run = active
    if (!run) {
      run = database().prepare(`SELECT * FROM novel_auto_runs WHERE status = 'queued' ORDER BY id LIMIT 1`).get()
      if (run) {
        database().prepare(`UPDATE novel_auto_runs SET status = 'running', updated_at = datetime('now') WHERE id = ?`).run(run.id)
        run.status = 'running'
      }
    }
    if (run) await tickRun(run)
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

function pendingUploads() {
  const rows = database()
    .prepare(
      `SELECT b.*, r.xlsx_path, r.user_id, s.convert_md5
       FROM novel_auto_books b
       JOIN novel_auto_runs r ON r.id = b.run_id
       LEFT JOIN novel_auto_strategies s ON s.id = r.strategy_id
       WHERE r.status IN ('running', 'queued') AND b.step = 'upload' AND b.status IN ('waiting', 'running')
       ORDER BY b.id`,
    )
    .all()
  return rows.map((row) => ({
    id: row.id,
    runId: row.run_id,
    side: sideOf(row.source),
    copyright: copyrightOf(row.source),
    xlsxPath: row.xlsx_path || '',
    bookId: row.external_book_id || '',
    bookName: row.book_name || '',
    convertMd5: Number(row.convert_md5) === 1,
    onlyNew: true,
    status: row.status,
    workerName: row.worker_name || '',
    materials: materialsOf(row.materials_json),
  }))
}

function claimUploads(ids, workerName) {
  const wanted = [...new Set((Array.isArray(ids) ? ids : []).map((id) => Number(id)).filter((id) => id > 0))]
  if (!wanted.length) return { claimed: [] }
  const d = database()
  const marks = wanted.map(() => '?').join(',')
  const rows = d
    .prepare(
      `SELECT id FROM novel_auto_books
       WHERE id IN (${marks}) AND step = 'upload' AND status = 'waiting'`,
    )
    .all(...wanted)
  const claimed = rows.map((row) => row.id)
  const worker = String(workerName || '').trim().slice(0, 80)
  if (claimed.length) {
    d.prepare(
      `UPDATE novel_auto_books SET status = 'running', message = ?, worker_name = ?, updated_at = datetime('now')
       WHERE id IN (${claimed.map(() => '?').join(',')})`,
    ).run(worker ? `${worker} 处理中` : '下载器处理中', worker, ...claimed)
  }
  return { claimed }
}

function reportUpload(input) {
  const id = Number(input && input.id) || 0
  const row = database().prepare('SELECT * FROM novel_auto_books WHERE id = ?').get(id)
  if (!row || row.step !== 'upload') return { error: '没有这条待上传的书' }
  const status = String((input && input.status) || '').trim()
  const ok = Number(input && input.ok) || 0
  const fail = Number(input && input.fail) || 0
  const total = Number(input && input.total) || ok + fail
  const message = String((input && input.message) || '').trim()
  if (status === 'running') {
    patchBook(id, {
      status: 'running',
      uploadOk: ok,
      uploadFail: fail,
      uploadTotal: total,
      message: message || `上传中 ${ok}/${total || '?'}`,
    })
    return mapBook(database().prepare('SELECT * FROM novel_auto_books WHERE id = ?').get(id))
  }
  if (status === 'failed' || (status === 'done' && ok <= 0 && fail > 0)) {
    patchBook(id, {
      status: 'failed',
      uploadOk: ok,
      uploadFail: fail,
      uploadTotal: total,
      message: message || '上传失败',
    })
    finishIfIdle(row.run_id)
    return mapBook(database().prepare('SELECT * FROM novel_auto_books WHERE id = ?').get(id))
  }
  if (status === 'done' || status === 'partial') {
    patchBook(id, {
      step: 'videos',
      status: 'pending',
      uploadOk: ok,
      uploadFail: fail,
      uploadTotal: total,
      message: message || (fail ? `上传完成，失败 ${fail} 条` : `上传完成 ${ok} 条`),
      detail: { nextAt: 0 },
    })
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
  pendingUploads,
  claimUploads,
  reportUpload,
  parseSheetBooks,
  intakeSheet,
  isNewBook,
  start,
  tick,
}
