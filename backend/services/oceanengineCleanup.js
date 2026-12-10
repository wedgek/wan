/**
 * 巨量智擎项目清理。
 * 策略决定扫哪些项目、消耗窗口和 ROI 门槛。任务先扫描出候选，确认后才调用删除。
 * 消耗和计费当日付费 ROI 来自自定义报表在整个窗口上的汇总，不是某一天。
 */
const db = require('../db')
const auth = require('./oceanengineAuth')

const API = 'https://api.oceanengine.com'
const PROJECT_LIST = '/open_api/v3.0/std_project/list/'
const PROJECT_DELETE = '/open_api/v3.0/project/delete/'
const REPORT = '/open_api/v3.0/report/custom/get/'
const COST_METRIC = 'stat_cost'
const ROI_METRIC = 'attribution_billing_game_in_app_roi_1day'
const PAGE_SIZE = 100
const ACCOUNT_CONCURRENCY = 6
const PAGE_CAP = 400
const DELETE_BATCH = 10
const ATTEMPTS = 6
const COPYRIGHTOWNERS = ['番茄', '点众']
const RAW_NUMBER_KEYS = new Set(['advertiser_id', 'project_id', 'project_ids'])
const REPORT_PLANS = [
  { topic: 'STD_BASIC_DATA', dimension: 'cdp_project_id' },
  { topic: 'BASIC_DATA', dimension: 'cdp_project_id' },
  { topic: 'STD_BASIC_DATA', dimension: 'project_id' },
  { topic: 'BASIC_DATA', dimension: 'project_id' },
]

const running = new Map()
let recovered = false

function database() {
  return db.getDb()
}

function pad(value) {
  return String(value).padStart(2, '0')
}

function nowText(date = new Date()) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function shanghaiToday(date = new Date()) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function addDays(ymd, days) {
  const [year, month, day] = String(ymd).split('-').map(Number)
  const next = new Date(Date.UTC(year, month - 1, day + days))
  return `${next.getUTCFullYear()}-${pad(next.getUTCMonth() + 1)}-${pad(next.getUTCDate())}`
}

function daysBetween(earlier, later) {
  const start = Date.parse(`${earlier}T00:00:00Z`)
  const end = Date.parse(`${later}T00:00:00Z`)
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null
  return Math.round((end - start) / 86400000)
}

function buildDay(year, month, day) {
  const next = new Date(Date.UTC(year, month - 1, day))
  if (next.getUTCFullYear() !== year || next.getUTCMonth() !== month - 1 || next.getUTCDate() !== day) return ''
  return `${next.getUTCFullYear()}-${pad(next.getUTCMonth() + 1)}-${pad(next.getUTCDate())}`
}

function calendarDay(value) {
  const text = String(value || '').trim().slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return ''
  const [year, month, day] = text.split('-').map(Number)
  return buildDay(year, month, day)
}

function resolveNameDay(nameDate, today) {
  const matched = String(nameDate || '').trim().match(/^(\d{1,2})\.(\d{1,2})$/)
  if (!matched) return ''
  const month = Number(matched[1])
  const day = Number(matched[2])
  const year = Number(String(today).slice(0, 4))
  let text = buildDay(year, month, day)
  if (text && text > today) text = buildDay(year - 1, month, day)
  return text
}

function dateChunks(start, end) {
  const chunks = []
  let cursor = start
  while (cursor && end && cursor <= end) {
    const chunkEnd = addDays(cursor, 29)
    const until = chunkEnd < end ? chunkEnd : end
    chunks.push([cursor, until])
    cursor = addDays(until, 1)
  }
  return chunks
}

function clampInt(value, min, max, fallback) {
  const n = Math.round(Number(value))
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

function money(value, fallback) {
  if (value == null || value === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.round(n * 100) / 100
}

function normalizeTier(value) {
  const text = String(value == null ? '' : value).trim()
  if (!text) return ''
  const n = Number(text)
  if (!Number.isFinite(n) || n <= 0 || n > 9999) return ''
  return String(n)
}

function normalizeConfig(source) {
  const raw = source && typeof source === 'object' ? source : {}
  const spendDays = clampInt(raw.spendDays, 7, 180, 90)
  const minAgeDays = clampInt(raw.minAgeDays, 0, 179, 14)
  const copyrights = []
  for (const item of Array.isArray(raw.copyrights) ? raw.copyrights : []) {
    const text = String(item || '').trim()
    if (COPYRIGHTOWNERS.includes(text) && !copyrights.includes(text)) copyrights.push(text)
  }
  const tiers = []
  for (const item of Array.isArray(raw.tiers) ? raw.tiers : []) {
    const tier = normalizeTier(item)
    if (tier && !tiers.includes(tier)) tiers.push(tier)
    if (tiers.length >= 20) break
  }
  let nameDate = String(raw.nameDate || '').trim()
  const createStart = calendarDay(raw.createStart)
  const createEnd = calendarDay(raw.createEnd)
  const maxCost = money(raw.maxCost, 0)
  const roiEnabled = !!raw.roiEnabled
  const maxRoi = money(raw.maxRoi, 0.8)
  const roiMaxCost = money(raw.roiMaxCost, 50)
  if (minAgeDays >= spendDays && !nameDate && !createStart) return { error: '最少创建天数要小于统计天数' }
  if ((String(raw.createStart || '').trim() && !createStart) || (String(raw.createEnd || '').trim() && !createEnd)) {
    return { error: '创建时间要写成 2026-11-22' }
  }
  if ((createStart && !createEnd) || (!createStart && createEnd)) return { error: '创建时间要同时选开始和结束' }
  if (createStart && createEnd && createStart > createEnd) return { error: '创建开始日期要早于结束日期' }
  if (createStart && createEnd && daysBetween(createStart, createEnd) > 180) return { error: '创建时间跨度不要超过 180 天' }
  if (maxCost == null || maxCost < 0 || maxCost > 999999) return { error: '消耗上限要在 0 到 999999 之间' }
  if (maxRoi == null || maxRoi < 0 || maxRoi > 100) return { error: 'ROI 上限要在 0 到 100 之间' }
  if (roiMaxCost == null || roiMaxCost < 0 || roiMaxCost > 999999) return { error: 'ROI 消耗上限要在 0 到 999999 之间' }
  if (nameDate && !/^\d{1,2}\.\d{1,2}$/.test(nameDate)) return { error: '名字日期写成 11.22 这种' }
  if (nameDate) {
    const nameDay = resolveNameDay(nameDate, shanghaiToday())
    if (!nameDay) return { error: '名字日期不是有效的月日' }
    const parts = nameDay.split('-')
    nameDate = `${Number(parts[1])}.${Number(parts[2])}`
  }
  return {
    spendDays,
    minAgeDays,
    copyrights,
    tiers,
    nameDate,
    createStart,
    createEnd,
    maxCost,
    roiEnabled,
    maxRoi,
    roiMaxCost,
  }
}

function summarizeConfig(config) {
  const bits = []
  if (config.createStart && config.createEnd) bits.push(`只扫创建于 ${config.createStart} ~ ${config.createEnd} 的项目`)
  else if (config.nameDate) bits.push(`只扫名字日期 ${config.nameDate}`)
  else bits.push(`最近 ${config.minAgeDays} 天创建的不动，只扫更早且仍在这 ${config.spendDays} 天里的项目`)
  bits.push(`消耗按最近 ${config.spendDays} 天累计`)
  bits.push(config.maxCost <= 0 ? '有消耗就保留' : `消耗不超过 ${config.maxCost} 元才进入候选`)
  if (config.roiEnabled) {
    bits.push(`消耗不超过 ${config.roiMaxCost} 元且计费当日付费 ROI 不超过 ${config.maxRoi} 的也进入候选`)
  }
  if (config.copyrights.length) bits.push(config.copyrights.join('、'))
  if (config.tiers.length) bits.push(`档位 ${config.tiers.join('、')}`)
  return bits.join('；')
}

function parseProjectName(name, today) {
  const text = String(name || '').trim()
  const matched = text.match(/^(\d+(?:\.\d+)?)(番茄|点众)-(.+)-(\d{1,2}\.\d{1,2})$/)
  if (!matched) return { tier: '', copyright: '', book: '', nameDate: '', nameDay: '' }
  const nameDate = `${Number(matched[4].split('.')[0])}.${Number(matched[4].split('.')[1])}`
  return {
    tier: normalizeTier(matched[1]),
    copyright: matched[2],
    book: matched[3],
    nameDate,
    nameDay: resolveNameDay(nameDate, today),
  }
}

function metricNumber(value) {
  if (value == null || value === '' || value === '-' || value === '--') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function judgeProject(project, metric, config, ctx) {
  const today = ctx.today
  const parsed = parseProjectName(project.name, today)
  const createDay = String(project.createTime || '').slice(0, 10)
  const age = /^\d{4}-\d{2}-\d{2}$/.test(createDay) ? daysBetween(createDay, today) : null
  const base = {
    tier: parsed.tier,
    copyright: parsed.copyright,
    nameDate: parsed.nameDate,
    createTime: String(project.createTime || ''),
  }
  if (age == null) return { ...base, decision: 'unknown', reason: '没有创建时间' }
  if (config.createStart && createDay < config.createStart) {
    return { ...base, decision: 'keep', reason: '创建时间早于策略' }
  }
  if (config.createEnd && createDay > config.createEnd) {
    return { ...base, decision: 'keep', reason: '创建时间晚于策略' }
  }
  if (config.nameDate && parsed.nameDate !== config.nameDate) {
    return { ...base, decision: 'keep', reason: parsed.nameDate ? '名字日期不在策略里' : '名字里没有日期' }
  }
  if (age < config.minAgeDays) {
    return { ...base, decision: 'keep', reason: `创建时间在最近 ${config.minAgeDays} 天内` }
  }
  if (config.copyrights.length && !config.copyrights.includes(parsed.copyright)) {
    return { ...base, decision: 'keep', reason: parsed.copyright ? '版权方不在策略里' : '名字里没有版权方' }
  }
  if (config.tiers.length && !config.tiers.includes(parsed.tier)) {
    return { ...base, decision: 'keep', reason: parsed.tier ? '档位不在策略里' : '名字里没有档位' }
  }
  if (!ctx.reportOk) return { ...base, decision: 'unknown', reason: '这个账户的消耗没有拉到' }
  if (metric && metric.cost == null) {
    return { ...base, decision: 'unknown', reason: '报表里有这个项目，但消耗没有读出来', roi: metric.roi }
  }
  const cost = metric ? metric.cost : 0
  const roi = metric ? metric.roi : null
  if (cost <= config.maxCost) {
    const reason = cost <= 0 ? `最近 ${config.spendDays} 天没有消耗` : `最近 ${config.spendDays} 天消耗 ${cost} 元，不超过 ${config.maxCost} 元`
    return { ...base, decision: 'match', reason, cost, roi }
  }
  if (config.roiEnabled && cost <= config.roiMaxCost) {
    if (roi == null) return { ...base, decision: 'unknown', reason: '有消耗，但没有拉到 ROI', cost, roi }
    if (roi <= config.maxRoi) {
      return {
        ...base,
        decision: 'match',
        reason: `最近 ${config.spendDays} 天消耗 ${cost} 元，计费当日付费 ROI ${roi}，不超过 ${config.maxRoi}`,
        cost,
        roi,
      }
    }
  }
  return { ...base, decision: 'keep', reason: `最近 ${config.spendDays} 天有消耗 ${cost} 元`, cost, roi }
}

function parseOceanBody(text) {
  const safe = String(text).replace(/([:\[,]\s*)(-?\d{16,})(?=\s*[,}\]])/g, '$1"$2"')
  return JSON.parse(safe)
}

function stringifyOcean(value, key) {
  if (value == null) return 'null'
  if (Array.isArray(value)) {
    const itemKey = key === 'project_ids' ? 'project_id' : ''
    return `[${value.map((item) => stringifyOcean(item, itemKey)).join(',')}]`
  }
  if (typeof value === 'object') {
    const parts = []
    for (const [childKey, item] of Object.entries(value)) {
      if (item === undefined) continue
      parts.push(`${JSON.stringify(childKey)}:${stringifyOcean(item, childKey)}`)
    }
    return `{${parts.join(',')}}`
  }
  if (typeof value === 'string' && RAW_NUMBER_KEYS.has(key) && /^\d+$/.test(value)) return value
  return JSON.stringify(value)
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function mapPool(items, limit, worker) {
  const list = Array.isArray(items) ? items : []
  if (!list.length) return
  let cursor = 0
  const runners = Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (cursor < list.length) {
      const index = cursor
      cursor += 1
      await worker(list[index], index)
    }
  })
  await Promise.all(runners)
}

function rateLimited(result) {
  const code = result && result.code
  if (code === 40100 || code === 40110 || code === 40130) return true
  return /限频|40100|40110|40130|请求频率|too many/i.test(String((result && result.error) || ''))
}

function configError(message) {
  return /指标|维度|data_topic|不支持|字段|metric|dimension|主题/i.test(String(message || ''))
}

async function oceanSend(token, method, path, { query, body, timeout = 30000 } = {}) {
  const url = new URL(API + path)
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value == null || value === '') continue
      url.searchParams.set(key, typeof value === 'object' ? JSON.stringify(value) : String(value))
    }
  }
  let res
  try {
    res = await fetch(url, {
      method,
      headers: {
        'Access-Token': token,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? stringifyOcean(body) : undefined,
      signal: AbortSignal.timeout(timeout),
    })
  } catch (e) {
    return { error: `巨量接口请求失败：${e.message || e}` }
  }
  let json
  try {
    json = parseOceanBody(await res.text())
  } catch {
    return { error: `巨量返回不是 JSON（HTTP ${res.status}）` }
  }
  if (!json || json.code !== 0) {
    const code = json && json.code
    return {
      error: (json && (json.message || json.msg)) || `巨量接口失败（code=${code}）`,
      code,
      data: json && json.data,
    }
  }
  return { data: json.data != null ? json.data : {} }
}

async function oceanSendRetry(token, method, path, options) {
  let last = { error: '巨量接口失败' }
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    last = await oceanSend(token, method, path, options)
    if (!last.error) return last
    if (!rateLimited(last) || attempt === ATTEMPTS - 1) return last
    await sleep(Math.min(5000, 600 * (attempt + 1) + (last.code === 40100 ? 1500 : 0)))
  }
  return last
}

function asList(data) {
  if (!data) return []
  if (Array.isArray(data)) return data
  if (Array.isArray(data.list)) return data.list
  if (Array.isArray(data.rows)) return data.rows
  return []
}

function pageCount(data, size) {
  const info = (data && (data.page_info || data.pageInfo)) || {}
  const total = Number(info.total_page || info.totalPage || 0)
  if (total > 0) return total
  return size
}

function ensureRecovered() {
  if (recovered) return
  recovered = true
  try {
    database()
      .prepare(
        `UPDATE oceanengine_cleanup_tasks
         SET status = 'stopped', message = '服务重启，任务已中断', updated_at = ?
         WHERE status IN ('running', 'deleting')`,
      )
      .run(nowText())
  } catch (e) {
    recovered = false
    console.error('[oceanengine] cleanup recover', e.message)
  }
}

function readConfig(text) {
  try {
    const parsed = JSON.parse(text || '{}')
    return normalizeConfig(parsed)
  } catch {
    return normalizeConfig({})
  }
}

function toStrategy(row) {
  const config = readConfig(row.config)
  const safe = config.error ? normalizeConfig({}) : config
  return {
    id: row.id,
    name: row.name,
    config: safe,
    summary: summarizeConfig(safe),
    createdAt: row.created_at || '',
    updatedAt: row.updated_at || row.created_at || '',
  }
}

function listStrategies() {
  ensureRecovered()
  return database()
    .prepare(`SELECT id, name, config, created_at, updated_at FROM oceanengine_cleanup_strategies ORDER BY id DESC`)
    .all()
    .map(toStrategy)
}

function strategyById(id) {
  const row = database()
    .prepare(`SELECT id, name, config, created_at, updated_at FROM oceanengine_cleanup_strategies WHERE id = ?`)
    .get(Number(id))
  return row ? toStrategy(row) : null
}

function saveStrategy(id, body) {
  const name = String((body && body.name) || '').trim().slice(0, 40)
  if (!name) return { error: '请填写策略名称' }
  const config = normalizeConfig(body || {})
  if (config.error) return config
  const payload = JSON.stringify(config)
  const now = nowText()
  if (id) {
    const current = strategyById(id)
    if (!current) return { error: '没有这个策略' }
    database()
      .prepare(`UPDATE oceanengine_cleanup_strategies SET name = ?, config = ?, updated_at = ? WHERE id = ?`)
      .run(name, payload, now, current.id)
    return strategyById(current.id)
  }
  const info = database()
    .prepare(`INSERT INTO oceanengine_cleanup_strategies (name, config, created_at, updated_at) VALUES (?, ?, ?, ?)`)
    .run(name, payload, now, now)
  return strategyById(info.lastInsertRowid)
}

function removeStrategy(id) {
  const current = strategyById(id)
  if (!current) return { error: '没有这个策略' }
  const active = database()
    .prepare(`SELECT id FROM oceanengine_cleanup_tasks WHERE strategy_id = ? AND status IN ('running', 'deleting') LIMIT 1`)
    .get(current.id)
  if (active) return { error: '这个策略还有任务在跑' }
  database().prepare(`DELETE FROM oceanengine_cleanup_strategies WHERE id = ?`).run(current.id)
  return { id: current.id }
}

function itemCounts(taskId) {
  const row = database()
    .prepare(
      `SELECT COUNT(*) AS matched,
              SUM(CASE WHEN delete_status = 'deleted' THEN 1 ELSE 0 END) AS deleted,
              SUM(CASE WHEN delete_status = 'failed' THEN 1 ELSE 0 END) AS failed
       FROM oceanengine_cleanup_items WHERE task_id = ?`,
    )
    .get(taskId)
  return {
    matched: Number(row && row.matched) || 0,
    deleted: Number(row && row.deleted) || 0,
    deleteFailed: Number(row && row.failed) || 0,
  }
}

function statusLabel(status) {
  if (status === 'running') return '扫描中'
  if (status === 'deleting') return '删除中'
  if (status === 'ready') return '待确认'
  if (status === 'stopped') return '已停止'
  if (status === 'failed') return '失败'
  if (status === 'done') return '已删完'
  return status || ''
}

function toTask(row) {
  const counts = itemCounts(row.id)
  let snap = {}
  try {
    snap = JSON.parse(row.snapshot || '{}')
  } catch {
    snap = {}
  }
  const state = running.get(row.id)
  const pending = Math.max(0, counts.matched - counts.deleted)
  return {
    id: row.id,
    strategyId: row.strategy_id,
    strategyName: row.strategy_name,
    status: row.status,
    statusLabel: statusLabel(row.status),
    message: row.message || '',
    accountTotal: row.account_total || 0,
    accountDone: row.account_done || 0,
    accountName: state ? state.accountName : '',
    scanned: row.scanned || 0,
    matched: counts.matched,
    kept: row.kept || 0,
    unknown: row.unknown || 0,
    deleted: counts.deleted,
    deleteFailed: counts.deleteFailed,
    pending,
    windowText: snap.windowText || '',
    summary: snap.summary || '',
    createdAt: row.created_at || '',
    updatedAt: row.updated_at || '',
  }
}

function taskRow(id) {
  return database().prepare(`SELECT * FROM oceanengine_cleanup_tasks WHERE id = ?`).get(Number(id))
}

function listTasks() {
  ensureRecovered()
  return database()
    .prepare(`SELECT * FROM oceanengine_cleanup_tasks ORDER BY id DESC LIMIT 30`)
    .all()
    .map(toTask)
}

function taskById(id) {
  ensureRecovered()
  const row = taskRow(id)
  return row ? toTask(row) : null
}

function touch(id, fields) {
  const allowed = [
    'status',
    'message',
    'account_total',
    'account_done',
    'scanned',
    'matched',
    'kept',
    'unknown',
    'deleted',
    'delete_failed',
    'snapshot',
  ]
  const sets = []
  const args = []
  for (const key of allowed) {
    if (!Object.prototype.hasOwnProperty.call(fields, key)) continue
    sets.push(`${key} = ?`)
    args.push(fields[key])
  }
  if (!sets.length) return
  sets.push('updated_at = ?')
  args.push(nowText(), id)
  database().prepare(`UPDATE oceanengine_cleanup_tasks SET ${sets.join(', ')} WHERE id = ?`).run(...args)
}

function loadAccounts(config) {
  const rows = database()
    .prepare(
      `SELECT advertiser_id, name, copyright_owner
       FROM oceanengine_advertisers
       WHERE in_use = 1
       ORDER BY advertiser_id`,
    )
    .all()
  return rows
    .map((row) => ({
      advertiserId: String(row.advertiser_id || '').trim(),
      name: String(row.name || '').trim(),
      copyright: String(row.copyright_owner || '').trim(),
    }))
    .filter((row) => row.advertiserId)
    .filter((row) => !config.copyrights.length || config.copyrights.includes(row.copyright))
}

function stopped(taskId) {
  const state = running.get(taskId)
  return !state || state.stop
}

async function listAccountProjects(token, advertiserId, chunks, taskId) {
  const rows = []
  const seen = new Set()
  for (const [start, end] of chunks) {
    let page = 1
    let totalPage = 1
    while (page <= totalPage && page <= PAGE_CAP) {
      if (stopped(taskId)) return { error: '已停止', stopped: true, rows }
      const result = await oceanSendRetry(token, 'GET', PROJECT_LIST, {
        query: {
          advertiser_id: advertiserId,
          filtering: {
            status_first: 'ALL_EXCEPT_DELETE',
            project_create_start_time: `${start} 00:00:00`,
            project_create_end_time: `${end} 23:59:59`,
          },
          page,
          page_size: PAGE_SIZE,
        },
      })
      if (result.error) return { error: result.error, rows }
      const list = asList(result.data)
      for (const item of list) {
        const projectId = String(item.project_id || item.id || '').trim()
        if (!projectId || seen.has(projectId)) continue
        seen.add(projectId)
        rows.push({
          projectId,
          name: String(item.name || item.project_name || '').trim(),
          createTime: String(item.project_create_time || '').trim(),
        })
      }
      totalPage = pageCount(result.data, page + (list.length >= PAGE_SIZE ? 1 : 0))
      if (list.length < PAGE_SIZE) break
      page += 1
    }
    if (page > PAGE_CAP) return { error: '这个账户的项目超过 4 万条，先缩小日期再扫', rows }
  }
  return { rows }
}

async function loadReport(token, advertiserId, plan, start, end, taskId) {
  const map = new Map()
  let page = 1
  let totalPage = 1
  while (page <= totalPage && page <= PAGE_CAP) {
    if (stopped(taskId)) return { error: '已停止', stopped: true }
    const result = await oceanSendRetry(token, 'GET', REPORT, {
      query: {
        advertiser_id: advertiserId,
        data_topic: plan.topic,
        dimensions: [plan.dimension],
        metrics: [COST_METRIC, ROI_METRIC],
        filters: [],
        start_time: `${start} 00:00:00`,
        end_time: `${end} 23:59:59`,
        order_by: [{ field: COST_METRIC, type: 'DESC' }],
        page,
        page_size: PAGE_SIZE,
      },
    })
    if (result.error) return { error: result.error, code: result.code }
    const list = asList(result.data)
    for (const item of list) {
      const dimensions = (item && item.dimensions) || {}
      const metrics = (item && item.metrics) || {}
      const projectId = String(dimensions[plan.dimension] || dimensions.cdp_project_id || dimensions.project_id || '').trim()
      if (!projectId) continue
      map.set(projectId, {
        cost: metricNumber(metrics[COST_METRIC]),
        roi: metricNumber(metrics[ROI_METRIC]),
      })
    }
    totalPage = pageCount(result.data, page + (list.length >= PAGE_SIZE ? 1 : 0))
    if (list.length < PAGE_SIZE) break
    page += 1
  }
  if (page > PAGE_CAP) return { error: '消耗报表超过 4 万行，先缩小统计天数' }
  return { map }
}

async function resolveReportPlan(token, advertiserId, start, end, taskId) {
  let last = { error: '消耗报表没有可用的指标' }
  for (const plan of REPORT_PLANS) {
    const result = await loadReport(token, advertiserId, plan, start, end, taskId)
    if (result.stopped) return result
    if (!result.error) return { plan, map: result.map }
    last = result
    if (!configError(result.error)) return result
  }
  return last
}

function insertMatches(taskId, rows) {
  if (!rows.length) return
  const stmt = database().prepare(
    `INSERT INTO oceanengine_cleanup_items (
       task_id, advertiser_id, account_name, project_id, project_name, tier, copyright, name_date,
       create_time, cost, roi, decision, reason, delete_status, delete_message
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'match', ?, '', '')`,
  )
  const write = database().transaction((items) => {
    for (const item of items) {
      stmt.run(
        taskId,
        item.advertiserId,
        item.accountName,
        item.projectId,
        item.projectName,
        item.tier,
        item.copyright,
        item.nameDate,
        item.createTime,
        item.cost == null ? null : item.cost,
        item.roi == null ? null : item.roi,
        item.reason,
      )
    }
  })
  for (let i = 0; i < rows.length; i += 200) write(rows.slice(i, i + 200))
}

function scanWindow(config, today) {
  const spendStart = addDays(today, -(config.spendDays - 1))
  const spendEnd = today
  const protectedEnd = addDays(today, -config.minAgeDays)
  if (config.createStart && config.createEnd) {
    const listEnd = config.createEnd < protectedEnd ? config.createEnd : protectedEnd
    if (listEnd < config.createStart) return { error: `这个时间段还在最近 ${config.minAgeDays} 天里，不会扫描` }
    if (daysBetween(config.createStart, today) > 366) return { error: '只支持一年内的创建时间' }
    return {
      spendStart,
      spendEnd,
      listStart: config.createStart,
      listEnd,
      windowText: `消耗 ${spendStart} ~ ${spendEnd}，项目创建于 ${config.createStart} ~ ${listEnd}`,
    }
  }
  if (config.nameDate) {
    const nameDay = resolveNameDay(config.nameDate, today)
    if (!nameDay) return { error: '名字日期不是有效的月日' }
    if (nameDay > today) return { error: '这个日期还没到' }
    const age = daysBetween(nameDay, today)
    if (age > 366) return { error: '只支持一年内的名字日期' }
    if (age < config.minAgeDays) return { error: `这个日期还不满 ${config.minAgeDays} 天` }
    return {
      spendStart,
      spendEnd,
      listStart: nameDay,
      listEnd: nameDay,
      windowText: `消耗 ${spendStart} ~ ${spendEnd}，只扫名字日期 ${config.nameDate}`,
    }
  }
  const listEnd = addDays(today, -config.minAgeDays)
  if (listEnd < spendStart) return { error: '最少创建天数已经盖过统计窗口' }
  return {
    spendStart,
    spendEnd,
    listStart: spendStart,
    listEnd,
    windowText: `消耗 ${spendStart} ~ ${spendEnd}，项目创建于 ${spendStart} ~ ${listEnd}`,
  }
}

async function execute(taskId, token, accounts, config, window) {
  const state = running.get(taskId)
  const errors = []
  let scanned = 0
  let matched = 0
  let kept = 0
  let unknown = 0
  let plan = null
  let finished = 0
  let aborted = false
  const authFailed = (message) => {
    if (!/授权|access_token|无权限/.test(message || '')) return false
    aborted = true
    return true
  }
  const chunks = dateChunks(window.listStart, window.listEnd)
  try {
    const probed = await resolveReportPlan(token, accounts[0].advertiserId, window.spendStart, window.spendEnd, taskId)
    if (stopped(taskId)) {
      touch(taskId, { status: 'stopped', message: '已停止，已扫出的候选还在', snapshot: JSON.stringify({ config, summary: summarizeConfig(config), windowText: window.windowText }) })
      return
    }
    if (probed.error || !probed.plan) {
      touch(taskId, {
        status: 'failed',
        message: probed.error || '消耗报表失败',
        snapshot: JSON.stringify({ config, summary: summarizeConfig(config), windowText: window.windowText, errors: [probed.error || '消耗报表失败'] }),
      })
      return
    }
    plan = probed.plan
    console.log('[oceanengine] cleanup report', { taskId, topic: plan.topic, dimension: plan.dimension })
    await mapPool(accounts, ACCOUNT_CONCURRENCY, async (account, index) => {
      if (stopped(taskId) || aborted) return
      const accountName = account.name || account.advertiserId
      state.accountName = accountName
      touch(taskId, {
        account_done: finished,
        scanned,
        matched,
        kept,
        unknown,
        message: `正在扫描 ${accountName}（${index + 1}/${accounts.length}）`,
      })
      const listed = await listAccountProjects(token, account.advertiserId, chunks, taskId)
      if (listed.stopped || stopped(taskId) || aborted) return
      if (listed.error) {
        errors.push(`${accountName}：${listed.error}`)
        unknown += listed.rows.length
        authFailed(listed.error)
        return
      }
      finished += 1
      if (!listed.rows.length) return
      const report = await loadReport(token, account.advertiserId, plan, window.spendStart, window.spendEnd, taskId)
      if (report.stopped || stopped(taskId)) return
      if (report.error) {
        errors.push(`${accountName}：${report.error}`)
        unknown += listed.rows.length
        if (/parameter|filters|参数/.test(report.error)) aborted = true
        authFailed(report.error)
        return
      }
      const batch = []
      for (const project of listed.rows) {
        const judged = judgeProject(
          project,
          report.map.get(project.projectId),
          config,
          { today: window.spendEnd, reportOk: true },
        )
        scanned += 1
        if (judged.decision === 'match') {
          matched += 1
          batch.push({
            advertiserId: account.advertiserId,
            accountName: account.name,
            projectId: project.projectId,
            projectName: project.name,
            tier: judged.tier,
            copyright: judged.copyright,
            nameDate: judged.nameDate,
            createTime: judged.createTime,
            cost: judged.cost,
            roi: judged.roi,
            reason: judged.reason,
          })
        } else if (judged.decision === 'unknown') unknown += 1
        else kept += 1
      }
      insertMatches(taskId, batch)
      console.log('[oceanengine] cleanup account', {
        taskId,
        advertiserId: account.advertiserId,
        projects: listed.rows.length,
        matched: batch.length,
      })
    })
    const halt = stopped(taskId)
    const message = errors.slice(0, 3).join('；')
    let status = 'ready'
    if (halt) status = 'stopped'
    else if (aborted && !matched) status = 'failed'
    else if (!matched && !kept && !scanned && (errors.length || aborted)) status = 'failed'
    touch(taskId, {
      status,
      account_done: halt || aborted ? finished : accounts.length,
      scanned,
      matched,
      kept,
      unknown,
      message: halt ? '已停止，已扫出的候选还在' : message || (matched ? `扫出 ${matched} 个候选` : '没有可删除的项目'),
      snapshot: JSON.stringify({
        config,
        summary: summarizeConfig(config),
        windowText: window.windowText,
        spendStart: window.spendStart,
        spendEnd: window.spendEnd,
        listStart: window.listStart,
        listEnd: window.listEnd,
        report: plan || null,
        errors: errors.slice(0, 8),
      }),
    })
  } catch (e) {
    console.error('[oceanengine] cleanup task', taskId, e)
    touch(taskId, {
      status: 'failed',
      scanned,
      matched,
      kept,
      unknown,
      message: e.message || '扫描失败',
    })
  } finally {
    running.delete(taskId)
    console.log('[oceanengine] cleanup done', { taskId, scanned, matched, kept, unknown })
  }
}

async function runStrategy(id, userId) {
  ensureRecovered()
  const strategy = strategyById(id)
  if (!strategy) return { error: '没有这个策略' }
  const active = database()
    .prepare(`SELECT id FROM oceanengine_cleanup_tasks WHERE status IN ('running', 'deleting') LIMIT 1`)
    .get()
  if (active) return { error: '已有清理任务在跑，先等它结束或停止' }
  const tokenResult = await auth.getAccessToken()
  if (tokenResult.error) return tokenResult
  const accounts = loadAccounts(strategy.config)
  if (!accounts.length) return { error: '没有可扫描的在用账户' }
  const today = shanghaiToday()
  const window = scanWindow(strategy.config, today)
  if (window.error) return window
  const now = nowText()
  const snapshot = JSON.stringify({
    config: strategy.config,
    summary: strategy.summary,
    windowText: window.windowText,
  })
  const info = database()
    .prepare(
      `INSERT INTO oceanengine_cleanup_tasks (
         strategy_id, strategy_name, user_id, status, snapshot, account_total, message, created_at, updated_at
       ) VALUES (?, ?, ?, 'running', ?, ?, '开始扫描', ?, ?)`,
    )
    .run(strategy.id, strategy.name, Number(userId) || 0, snapshot, accounts.length, now, now)
  const taskId = Number(info.lastInsertRowid)
  running.set(taskId, { stop: false, accountName: '', accountDone: 0 })
  setImmediate(() => {
    execute(taskId, tokenResult.token, accounts, strategy.config, window).catch((e) => {
      console.error('[oceanengine] cleanup start', e)
    })
  })
  return taskById(taskId)
}

function stopTask(id) {
  ensureRecovered()
  const row = taskRow(id)
  if (!row) return { error: '没有这个任务' }
  if (row.status !== 'running' && row.status !== 'deleting') return { error: '这个任务没在跑' }
  const state = running.get(row.id)
  if (state) {
    state.stop = true
    return taskById(row.id)
  }
  touch(row.id, { status: 'stopped', message: '已停止' })
  return taskById(row.id)
}

function itemFilter(taskId, query, { pendingOnly = false, skipNameDate = false } = {}) {
  const source = query && typeof query === 'object' ? query : {}
  const where = ['task_id = ?', "decision = 'match'"]
  const args = [taskId]
  const status = String(source.deleteStatus || '').trim()
  if (pendingOnly) where.push("delete_status != 'deleted'")
  else if (status === 'pending' || status === 'deleted' || status === 'failed') {
    where.push('delete_status = ?')
    args.push(status === 'pending' ? '' : status)
  }
  const keyword = String(source.keyword || '').trim().slice(0, 40)
  if (keyword) {
    where.push('(account_name LIKE ? OR project_name LIKE ? OR project_id LIKE ?)')
    const like = `%${keyword}%`
    args.push(like, like, like)
  }
  const copyright = String(source.copyright || '').trim()
  if (COPYRIGHTOWNERS.includes(copyright)) {
    where.push('copyright = ?')
    args.push(copyright)
  }
  const tier = normalizeTier(source.tier)
  if (tier) {
    where.push('tier = ?')
    args.push(tier)
  }
  const nameDate = String(source.nameDate || '').trim()
  if (!skipNameDate && /^\d{1,2}\.\d{1,2}$/.test(nameDate)) {
    const parts = nameDate.split('.')
    where.push('name_date = ?')
    args.push(`${Number(parts[0])}.${Number(parts[1])}`)
  }
  const createStart = calendarDay(source.createStart)
  const createEnd = calendarDay(source.createEnd)
  if (createStart) {
    where.push('substr(create_time, 1, 10) >= ?')
    args.push(createStart)
  }
  if (createEnd) {
    where.push('substr(create_time, 1, 10) <= ?')
    args.push(createEnd)
  }
  const costMode = String(source.costMode || '').trim()
  if (costMode === 'zero') where.push('IFNULL(cost, 0) <= 0')
  else if (costMode === 'positive') where.push('IFNULL(cost, 0) > 0')
  return { sql: where.join(' AND '), args }
}

function mapItem(row) {
  return {
    id: row.id,
    advertiserId: row.advertiser_id,
    accountName: row.account_name,
    projectId: row.project_id,
    projectName: row.project_name,
    tier: row.tier,
    copyright: row.copyright,
    nameDate: row.name_date,
    createTime: row.create_time,
    cost: row.cost == null ? null : row.cost,
    roi: row.roi == null ? null : row.roi,
    reason: row.reason,
    deleteStatus: row.delete_status,
    deleteMessage: row.delete_message,
  }
}

function listItems(id, query) {
  ensureRecovered()
  const task = taskRow(id)
  if (!task) return { error: '没有这个任务' }
  const pageSize = Math.min(100, Math.max(1, Number(query && query.pageSize) || 50))
  const page = Math.max(1, Number(query && query.page) || 1)
  const filter = itemFilter(task.id, query)
  const total = Number(database().prepare(`SELECT COUNT(*) AS n FROM oceanengine_cleanup_items WHERE ${filter.sql}`).get(...filter.args).n) || 0
  const rows = database()
    .prepare(
      `SELECT * FROM oceanengine_cleanup_items
       WHERE ${filter.sql}
       ORDER BY substr(create_time, 1, 10), IFNULL(cost, 0), id
       LIMIT ? OFFSET ?`,
    )
    .all(...filter.args, pageSize, (page - 1) * pageSize)
  const summaryFilter = itemFilter(task.id, { ...(query || {}), deleteStatus: 'pending' })
  const summary = database()
    .prepare(
      `SELECT COUNT(*) AS pending,
              SUM(CASE WHEN IFNULL(cost, 0) <= 0 THEN 1 ELSE 0 END) AS zeroCost,
              SUM(CASE WHEN IFNULL(cost, 0) > 0 THEN 1 ELSE 0 END) AS positiveCost,
              ROUND(SUM(IFNULL(cost, 0)), 2) AS costSum
       FROM oceanengine_cleanup_items WHERE ${summaryFilter.sql}`,
    )
    .get(...summaryFilter.args)
  const dates = itemFilter(task.id, query, { skipNameDate: true, pendingOnly: true })
  const nameDates = database()
    .prepare(
      `SELECT name_date AS nameDate, COUNT(*) AS count
       FROM oceanengine_cleanup_items
       WHERE ${dates.sql} AND name_date != ''
       GROUP BY name_date
       ORDER BY count DESC, name_date
       LIMIT 24`,
    )
    .all(...dates.args)
  return {
    list: rows.map(mapItem),
    total,
    page,
    pageSize,
    summary: {
      pending: Number(summary && summary.pending) || 0,
      zeroCost: Number(summary && summary.zeroCost) || 0,
      positiveCost: Number(summary && summary.positiveCost) || 0,
      costSum: Number(summary && summary.costSum) || 0,
    },
    nameDates: nameDates.map((row) => ({ nameDate: row.nameDate, count: Number(row.count) || 0 })),
  }
}

function markDeleted(ids, status, message) {
  if (!ids.length) return
  const stmt = database().prepare(
    `UPDATE oceanengine_cleanup_items SET delete_status = ?, delete_message = ? WHERE id = ? AND delete_status != 'deleted'`,
  )
  const write = database().transaction((items) => {
    for (const id of items) stmt.run(status, message, id)
  })
  write(ids)
}

async function deleteRows(taskId, rows) {
  const state = running.get(taskId)
  const tokenResult = await auth.getAccessToken()
  if (tokenResult.error) {
    touch(taskId, { status: 'ready', message: tokenResult.error })
    running.delete(taskId)
    return
  }
  const groups = new Map()
  for (const row of rows) {
    if (!groups.has(row.advertiser_id)) groups.set(row.advertiser_id, [])
    groups.get(row.advertiser_id).push(row)
  }
  let deleted = 0
  let failed = 0
  try {
    for (const [advertiserId, items] of groups) {
      for (let i = 0; i < items.length; i += DELETE_BATCH) {
        if (state && state.stop) {
          touch(taskId, { status: 'ready', message: `已停止，删掉 ${deleted} 个，失败 ${failed} 个` })
          return
        }
        const chunk = items.slice(i, i + DELETE_BATCH)
        const result = await oceanSendRetry(tokenResult.token, 'POST', PROJECT_DELETE, {
          body: {
            advertiser_id: advertiserId,
            project_ids: chunk.map((item) => item.project_id),
          },
        })
        if (result.error) {
          failed += chunk.length
          markDeleted(chunk.map((item) => item.id), 'failed', result.error)
          continue
        }
        const data = result.data || {}
        const okIds = new Set((data.project_ids || data.projectIds || []).map((item) => String(item)))
        const bad = new Map()
        for (const item of data.errors || []) {
          bad.set(String(item.project_id || item.projectId || ''), item.error_message || item.errorMessage || '删除失败')
        }
        const success = []
        for (const item of chunk) {
          if (okIds.has(item.project_id)) {
            success.push(item.id)
            deleted += 1
            continue
          }
          failed += 1
          markDeleted([item.id], 'failed', bad.get(item.project_id) || '巨量没有返回删除结果')
        }
        markDeleted(success, 'deleted', '')
        touch(taskId, { message: `正在删除，已删 ${deleted} 个` })
        await sleep(200)
      }
    }
    const counts = itemCounts(taskId)
    touch(taskId, {
      status: counts.matched && counts.deleted >= counts.matched ? 'done' : 'ready',
      message: failed ? `已删除 ${deleted} 个，失败 ${failed} 个` : `已删除 ${deleted} 个`,
    })
  } catch (e) {
    console.error('[oceanengine] cleanup delete', e)
    touch(taskId, { status: 'ready', message: e.message || '删除中断' })
  } finally {
    running.delete(taskId)
  }
}

function startDelete(id, body) {
  ensureRecovered()
  const row = taskRow(id)
  if (!row) return { error: '没有这个任务' }
  if (row.status === 'running' || row.status === 'deleting') return { error: '任务还在跑' }
  const all = !!(body && body.all)
  const filtered = !!(body && body.filtered)
  const ids = [...new Set((Array.isArray(body && body.itemIds) ? body.itemIds : []).map((item) => Number(item)).filter((item) => item > 0))]
  let rows = []
  if (all || filtered) {
    const filter = filtered ? itemFilter(row.id, body.filters || {}, { pendingOnly: true }) : itemFilter(row.id, {}, { pendingOnly: true })
    rows = database()
      .prepare(
        `SELECT id, advertiser_id, project_id FROM oceanengine_cleanup_items
         WHERE ${filter.sql}
         ORDER BY id`,
      )
      .all(...filter.args)
  } else {
    if (!ids.length) return { error: '请选择要删除的项目' }
    if (ids.length > 500) return { error: '一次最多勾选 500 个，更多请用删除全部' }
    const ph = ids.map(() => '?').join(',')
    rows = database()
      .prepare(
        `SELECT id, advertiser_id, project_id FROM oceanengine_cleanup_items
         WHERE task_id = ? AND id IN (${ph}) AND decision = 'match' AND delete_status != 'deleted'`,
      )
      .all(row.id, ...ids)
  }
  if (!rows.length) return { error: '没有可删除的项目' }
  const active = database()
    .prepare(`SELECT id FROM oceanengine_cleanup_tasks WHERE status IN ('running', 'deleting') LIMIT 1`)
    .get()
  if (active) return { error: '已有清理任务在跑' }
  touch(row.id, { status: 'deleting', message: `准备删除 ${rows.length} 个项目` })
  running.set(row.id, { stop: false, accountName: '' })
  setImmediate(() => {
    deleteRows(row.id, rows).catch((e) => console.error('[oceanengine] cleanup delete', e))
  })
  return { id: row.id, count: rows.length }
}

module.exports = {
  parseProjectName,
  resolveNameDay,
  dateChunks,
  normalizeConfig,
  summarizeConfig,
  judgeProject,
  listStrategies,
  saveStrategy,
  removeStrategy,
  listTasks,
  taskById,
  listItems,
  runStrategy,
  stopTask,
  startDelete,
}
