process.env.TZ = 'Asia/Shanghai'

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const Database = require('better-sqlite3')
const {
  purgeModelCatalogSeed,
  normalizeModelCatalogVendors,
  normalizeModelCatalogDisplayNames,
  normalizeModelCatalogCapabilities,
  normalizeModelCatalogSyncMeta,
  normalizeVideoModelsModality,
  normalizeModelCatalogApiProfiles,
  normalizeModelCatalogApiProviders,
} = require('./services/modelCatalogService')

function hashPassword(password) {
  return crypto.createHash('sha256').update(`wan-ai:${password}`, 'utf8').digest('hex')
}

let dbInstance = null
let clockInstalled = false

function rewriteClockSql(sql) {
  if (typeof sql !== 'string') return sql
  if (!sql.includes('date')) return sql
  // SQLite 的 localtime 走 C 运行时。Windows 不认 TZ=Asia/Shanghai，会把本地时间当成 UTC。
  // 中国没有夏令时，统一写成 UTC+8，和线上 Linux 的北京时间一致。
  return sql
    .replace(/datetime\(\s*'now'\s*(?:,\s*'localtime'\s*)?\)/g, "datetime('now', '+8 hours')")
    .replace(/datetime\(\s*'now'\s*,\s*([^)]+)\)/g, (full, rest) => {
      const body = String(rest || '').trim()
      if (body === '+8 hours' || body.startsWith('+8 hours,') || body.startsWith("'+8 hours'")) return full
      return `datetime('now', '+8 hours', ${body})`
    })
    .replace(/date\(\s*'now'\s*(?:,\s*'localtime'\s*)?\)/g, "date('now', '+8 hours')")
    .replace(/datetime\(\s*([A-Za-z_][\w.]*)\s*,\s*'localtime'\s*\)/g, '$1')
}

function installBeijingClock(db) {
  if (clockInstalled) return
  const prepare = db.prepare.bind(db)
  const exec = db.exec.bind(db)
  db.prepare = (sql) => prepare(rewriteClockSql(sql))
  db.exec = (sql) => exec(rewriteClockSql(sql))
  clockInstalled = true
}

function quoteSqlIdent(name) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return ''
  return `"${name}"`
}

const CLOCK_COLUMNS = new Set([
  'created_at',
  'updated_at',
  'first_seen_at',
  'last_seen_at',
  'launched_at',
  'finished_at',
  'convert_at',
  'synced_at',
  'summary_updated_at',
])

let shiftedAllClocksThisBoot = false

function shiftNaiveUtcClock(dbi, key, tables) {
  try {
    if (dbi.prepare('SELECT 1 FROM app_settings WHERE key = ?').get(key)) return
    if (shiftedAllClocksThisBoot) {
      dbi.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, '1', datetime('now'))`).run(key)
      return
    }
    dbi.transaction(() => {
      for (const [name, cols] of tables) {
        if (!dbi.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)) continue
        const table = quoteSqlIdent(name)
        if (!table) continue
        for (const col of cols) {
          const ident = quoteSqlIdent(col)
          if (!ident) continue
          dbi
            .prepare(
              `UPDATE ${table}
               SET ${ident} = datetime(${ident}, '+8 hours')
               WHERE ${ident} GLOB '????-??-?? ??:??:??'
                 AND datetime(${ident}) <= datetime('now', '+2 hours')`,
            )
            .run()
        }
      }
      dbi.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, '1', datetime('now'))`).run(key)
    })()
  } catch (e) {
    console.error('[db] shift clock', key, e.message)
  }
}

function fixNovelAutoCreatedDefaults(dbi) {
  const key = 'time.novel_auto_created_default_v2'
  try {
    if (dbi.prepare('SELECT 1 FROM app_settings WHERE key = ?').get(key)) return
    const fix = (table) => {
      if (!dbi.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) return
      dbi
        .prepare(
          `UPDATE ${table}
           SET created_at = datetime(created_at, '+8 hours')
           WHERE created_at GLOB '????-??-?? ??:??:??'
             AND updated_at GLOB '????-??-?? ??:??:??'
             AND datetime(created_at, '+7 hours') <= datetime(updated_at)`,
        )
        .run()
    }
    dbi.transaction(() => {
      fix('novel_auto_books')
      fix('novel_auto_runs')
      dbi.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, '1', datetime('now'))`).run(key)
    })()
  } catch (e) {
    console.error('[db] novel auto created_at', e.message)
  }
}

function shiftStoredUtcToBeijing(dbi) {
  const key = 'time.beijing_wall_v1'
  try {
    if (dbi.prepare('SELECT 1 FROM app_settings WHERE key = ?').get(key)) return
    const tables = dbi.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()
    dbi.transaction(() => {
      for (const { name } of tables) {
        const table = quoteSqlIdent(name)
        if (!table) continue
        for (const col of dbi.prepare(`PRAGMA table_info(${table})`).all()) {
          if (!CLOCK_COLUMNS.has(col.name)) continue
          const ident = quoteSqlIdent(col.name)
          dbi
            .prepare(
              `UPDATE ${table}
               SET ${ident} = datetime(${ident}, '+8 hours')
               WHERE ${ident} GLOB '????-??-?? ??:??:??'
                 AND datetime(${ident}) <= datetime('now', '+2 hours')`,
            )
            .run()
        }
      }
      dbi
        .prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, '1', datetime('now'))`)
        .run(key)
      shiftedAllClocksThisBoot = true
    })()
  } catch (e) {
    console.error('[db] shift utc to beijing', e.message)
  }
}

function getDataDir() {
  const dir = process.env.DATA_DIR || path.join(__dirname, 'data')
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true })
  }
  return dir
}

function getDbPath() {
  return path.join(getDataDir(), 'wan-ai.db')
}

function ensureColumn(db, table, column, defSql) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name)
  if (!cols.includes(column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${defSql}`)
  }
}

/** 只在进程启动时补表。生产靠 PM2 重启加载新代码，不能在每个请求上重跑。 */
function applySchemaPatches(dbi) {
  if (!dbi) return
  try {
    dbi.exec(`
      CREATE TABLE IF NOT EXISTS user_quick_entries (
        user_id INTEGER NOT NULL,
        menu_id INTEGER NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now')),
        PRIMARY KEY (user_id, menu_id)
      );
      CREATE TABLE IF NOT EXISTS ai_prompts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        scene TEXT,
        content TEXT NOT NULL,
        sort INTEGER DEFAULT 0,
        status INTEGER DEFAULT 0,
        remark TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT
      );
    `)
    ensureAiPromptMenus(dbi)
    ensureVideoSchema(dbi)
    ensureVideoMenus(dbi)
    ensureAiStudioPatch(dbi)
    ensureVideoChatSchema(dbi)
    ensureVideoChatMenu(dbi)
    ensureTextChatSchema(dbi)
    ensureTextChatMenu(dbi)
    ensureAiVideoManageMenu(dbi)
    ensureProductLibrarySchema(dbi)
    ensureProductLibraryMenu(dbi)
    ensureDouyinParseSchema(dbi)
    ensureAppSettingsSchema(dbi)
    ensureDouyinParseMenu(dbi)
    ensureNovelSchema(dbi)
    ensureNovelMenus(dbi)
    ensureOceanEngineSchema(dbi)
    dbi.exec(`
      CREATE TABLE IF NOT EXISTS oceanengine_upload_records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL DEFAULT 0,
        task_key TEXT NOT NULL DEFAULT '',
        org_id TEXT NOT NULL DEFAULT '',
        org_name TEXT NOT NULL DEFAULT '',
        filename TEXT NOT NULL DEFAULT '',
        local_size INTEGER NOT NULL DEFAULT 0,
        remote_size INTEGER NOT NULL DEFAULT 0,
        size_matched INTEGER,
        status TEXT NOT NULL DEFAULT '',
        error TEXT NOT NULL DEFAULT '',
        video_id TEXT NOT NULL DEFAULT '',
        material_id TEXT NOT NULL DEFAULT '',
        created_at TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_ocean_upload_records_user ON oceanengine_upload_records(user_id, id);
      CREATE TABLE IF NOT EXISTS oceanengine_upload_tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL DEFAULT 0,
        org_id TEXT NOT NULL DEFAULT '',
        org_name TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'running',
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT
      );
      CREATE TABLE IF NOT EXISTS oceanengine_upload_task_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id INTEGER NOT NULL,
        filename TEXT NOT NULL DEFAULT '',
        file_path TEXT NOT NULL DEFAULT '',
        local_size INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'waiting',
        error TEXT NOT NULL DEFAULT '',
        video_id TEXT NOT NULL DEFAULT '',
        material_id TEXT NOT NULL DEFAULT '',
        remote_size INTEGER NOT NULL DEFAULT 0,
        size_matched INTEGER,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_ocean_upload_task_items_task ON oceanengine_upload_task_items(task_id, status);
      CREATE TABLE IF NOT EXISTS oceanengine_launch_tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT '',
        book_count INTEGER NOT NULL DEFAULT 0,
        account_count INTEGER NOT NULL DEFAULT 0,
        added INTEGER NOT NULL DEFAULT 0,
        failed INTEGER NOT NULL DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT
      );
      CREATE TABLE IF NOT EXISTS oceanengine_launch_task_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id INTEGER NOT NULL,
        advertiser_id TEXT NOT NULL DEFAULT '',
        account_name TEXT NOT NULL DEFAULT '',
        book_name TEXT NOT NULL DEFAULT '',
        project_id TEXT NOT NULL DEFAULT '',
        promotion_id TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT '',
        message TEXT NOT NULL DEFAULT '',
        created_at TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_ocean_launch_items_task ON oceanengine_launch_task_items(task_id, id);
      CREATE INDEX IF NOT EXISTS idx_ocean_launch_tasks_status ON oceanengine_launch_tasks(status, id);
      CREATE TABLE IF NOT EXISTS oceanengine_launch_strategies (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL DEFAULT '',
        config TEXT NOT NULL DEFAULT '{}',
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT
      );
      CREATE TABLE IF NOT EXISTS oceanengine_cleanup_strategies (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL DEFAULT '',
        config TEXT NOT NULL DEFAULT '{}',
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT
      );
      CREATE TABLE IF NOT EXISTS oceanengine_cleanup_tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        strategy_id INTEGER NOT NULL DEFAULT 0,
        strategy_name TEXT NOT NULL DEFAULT '',
        user_id INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT '',
        snapshot TEXT NOT NULL DEFAULT '',
        account_total INTEGER NOT NULL DEFAULT 0,
        account_done INTEGER NOT NULL DEFAULT 0,
        scanned INTEGER NOT NULL DEFAULT 0,
        matched INTEGER NOT NULL DEFAULT 0,
        kept INTEGER NOT NULL DEFAULT 0,
        unknown INTEGER NOT NULL DEFAULT 0,
        deleted INTEGER NOT NULL DEFAULT 0,
        delete_failed INTEGER NOT NULL DEFAULT 0,
        message TEXT NOT NULL DEFAULT '',
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT
      );
      CREATE TABLE IF NOT EXISTS oceanengine_cleanup_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id INTEGER NOT NULL,
        advertiser_id TEXT NOT NULL DEFAULT '',
        account_name TEXT NOT NULL DEFAULT '',
        project_id TEXT NOT NULL DEFAULT '',
        project_name TEXT NOT NULL DEFAULT '',
        tier TEXT NOT NULL DEFAULT '',
        copyright TEXT NOT NULL DEFAULT '',
        name_date TEXT NOT NULL DEFAULT '',
        create_time TEXT NOT NULL DEFAULT '',
        cost REAL,
        roi REAL,
        decision TEXT NOT NULL DEFAULT '',
        reason TEXT NOT NULL DEFAULT '',
        delete_status TEXT NOT NULL DEFAULT '',
        delete_message TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_ocean_cleanup_items_task ON oceanengine_cleanup_items(task_id, delete_status, id);
      CREATE INDEX IF NOT EXISTS idx_ocean_cleanup_tasks_status ON oceanengine_cleanup_tasks(status, id);
    `)
    ensureColumn(dbi, 'oceanengine_upload_tasks', 'dismissed', 'INTEGER NOT NULL DEFAULT 0')
    ensureColumn(dbi, 'oceanengine_launch_tasks', 'strategy_name', "TEXT NOT NULL DEFAULT ''")
    ensureColumn(dbi, 'oceanengine_launch_tasks', 'name', "TEXT NOT NULL DEFAULT ''")
    ensureColumn(dbi, 'oceanengine_launch_tasks', 'product_library', "TEXT NOT NULL DEFAULT ''")
    ensureColumn(dbi, 'oceanengine_launch_tasks', 'product_span', "TEXT NOT NULL DEFAULT ''")
    ensureColumn(dbi, 'oceanengine_launch_tasks', 'snapshot', "TEXT NOT NULL DEFAULT ''")
    ensureColumn(dbi, 'oceanengine_launch_task_items', 'promo_path', "TEXT NOT NULL DEFAULT ''")
    ensureColumn(dbi, 'oceanengine_launch_task_items', 'material_count', 'INTEGER NOT NULL DEFAULT 0')
    ensureColumn(dbi, 'oceanengine_launch_task_items', 'payload', "TEXT NOT NULL DEFAULT ''")
    ensureColumn(dbi, 'oceanengine_launch_task_items', 'error_code', "TEXT NOT NULL DEFAULT ''")
    ensureColumn(dbi, 'oceanengine_launch_task_items', 'error_kind', "TEXT NOT NULL DEFAULT ''")
    ensureColumn(dbi, 'oceanengine_launch_task_items', 'retryable', 'INTEGER NOT NULL DEFAULT 0')
    try {
      const key = 'time.upload_records_beijing_v1'
      dbi.transaction(() => {
        if (dbi.prepare('SELECT 1 FROM app_settings WHERE key = ?').get(key)) return
        dbi.prepare(
          `UPDATE oceanengine_upload_records
           SET created_at = datetime(created_at, '+8 hours')
           WHERE created_at GLOB '????-??-?? ??:??:??'`,
        ).run()
        dbi.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, '1', datetime('now'))`).run(key)
      }).immediate()
    } catch (e) {
      console.error('[db] upload record time', e.message)
    }
    try {
      const key = 'time.upload_clock_utc_v2'
      const repairs = [
        ['oceanengine_upload_records', ['created_at']],
        ['oceanengine_upload_tasks', ['created_at', 'updated_at']],
        ['oceanengine_upload_task_items', ['created_at', 'updated_at']],
      ]
      dbi.transaction(() => {
        if (dbi.prepare('SELECT 1 FROM app_settings WHERE key = ?').get(key)) return
        for (const [table, cols] of repairs) {
          for (const col of cols) {
            dbi.prepare(
              `UPDATE ${table}
               SET ${col} = datetime(${col}, '+8 hours')
               WHERE ${col} GLOB '????-??-?? ??:??:??'
                 AND datetime(${col}) <= datetime('now', '+2 hours')`,
            ).run()
          }
        }
        dbi.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, '1', datetime('now'))`).run(key)
      }).immediate()
    } catch (e) {
      console.error('[db] upload clock utc', e.message)
    }
    ensureColumn(dbi, 'oceanengine_library_prefs', 'launch', 'INTEGER')
    ensureColumn(dbi, 'oceanengine_advertisers', 'in_use', 'INTEGER NOT NULL DEFAULT 0')
    ensureColumn(dbi, 'oceanengine_advertisers', 'copyright_owner', "TEXT NOT NULL DEFAULT ''")
    dbi.exec(`
      CREATE TABLE IF NOT EXISTS oceanengine_mini_apps (
        app_id TEXT PRIMARY KEY,
        name TEXT NOT NULL DEFAULT '',
        copyright_owner TEXT NOT NULL DEFAULT '',
        audit_status TEXT NOT NULL DEFAULT '',
        synced_at TEXT
      );
    `)
    ensureColumn(dbi, 'oceanengine_mini_apps', 'audit_status', "TEXT NOT NULL DEFAULT ''")
    ensureColumn(dbi, 'oceanengine_mini_apps', 'remark', "TEXT NOT NULL DEFAULT ''")
    ensureColumn(dbi, 'oceanengine_mini_apps', 'category', "TEXT NOT NULL DEFAULT ''")
    ensureColumn(dbi, 'oceanengine_mini_apps', 'ocean_create_time', "TEXT NOT NULL DEFAULT ''")
    ensureColumn(dbi, 'oceanengine_mini_apps', 'ocean_modify_time', "TEXT NOT NULL DEFAULT ''")
    ensureColumn(dbi, 'oceanengine_mini_apps', 'reason', "TEXT NOT NULL DEFAULT ''")
    ensureColumn(dbi, 'oceanengine_mini_apps', 'ebp_asset', 'INTEGER NOT NULL DEFAULT 0')
    dbi.prepare(
      `UPDATE oceanengine_advertisers SET copyright_owner = '点众'
       WHERE copyright_owner = '' AND name LIKE '%点众小说%'`,
    ).run()
    ensureColumn(dbi, 'oceanengine_catalog_items', 'first_category', "TEXT NOT NULL DEFAULT ''")
    ensureColumn(dbi, 'oceanengine_catalog_items', 'sub_category', "TEXT NOT NULL DEFAULT ''")
    ensureColumn(dbi, 'oceanengine_catalog_items', 'third_category', "TEXT NOT NULL DEFAULT ''")
    ensureColumn(dbi, 'oceanengine_catalog_items', 'online_time', 'INTEGER NOT NULL DEFAULT 0')
    dbi.exec(`CREATE INDEX IF NOT EXISTS idx_ocean_catalog_platform_name ON oceanengine_catalog_items(platform_id, name)`)
    ensureAiVideoModelMenuInSidebar(dbi)
    ensureModelCatalogSchema(dbi)
    ensureModelCatalogMenu(dbi)
    ensureAuthSessionsSchema(dbi)
    ensureWorkflowMenuSync(dbi)
    seedVideoModelsIfEmpty(dbi)
    purgeModelCatalogSeed(dbi)
    normalizeModelCatalogVendors(dbi)
    normalizeModelCatalogDisplayNames(dbi)
    normalizeModelCatalogCapabilities(dbi)
    normalizeModelCatalogSyncMeta(dbi)
    normalizeVideoModelsModality(dbi)
    normalizeModelCatalogApiProfiles(dbi)
    normalizeModelCatalogApiProviders(dbi)
    ensureModelMenuOrder(dbi)
    dedupeMenusByComponentName(dbi)
    ensureSuperAdminAllMenuIds(dbi)
  } catch (e) {
    console.error('[db] applySchemaPatches failed', e.message)
  }
}

/** 旧库升级：补「AI 应用 / 提示词管理」菜单并授权给超级管理员（空库由下方 seed 写入，此处跳过） */
function ensureAiPromptMenus(dbi) {
  const hit = dbi.prepare('SELECT 1 FROM menus WHERE component_name = ? LIMIT 1').get('aiPromptManage')
  if (hit) return
  const menuCount = dbi.prepare('SELECT COUNT(*) AS c FROM menus').get().c
  if (!menuCount) return
  const maxRow = dbi.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM menus').get()
  const parentId = maxRow.m + 1
  const childId = maxRow.m + 2
  const ins = dbi.prepare(`
    INSERT INTO menus (id, parent_id, type, name, path, component_name, icon, sort, permission, status, visible, keep_alive)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  ins.run(parentId, 0, 1, 'AI 应用', '/ai', '', 'Cpu', 5, '', 0, 1, 0)
  ins.run(childId, parentId, 2, '提示词管理', 'prompts', 'aiPromptManage', 'Document', 1, 'ai:prompt:list', 0, 1, 0)
  const ir = dbi.prepare('INSERT OR IGNORE INTO role_menus (role_id, menu_id) VALUES (?, ?)')
  ir.run(1, parentId)
  ir.run(1, childId)
  try {
    dbi.prepare('INSERT OR REPLACE INTO sqlite_sequence (name, seq) VALUES (?, ?)').run('menus', childId)
  } catch (_) {
    /* ignore */
  }
}

/** 视频模型、方舟任务记录；热升级补表 */
function ensureVideoSchema(dbi) {
  dbi.exec(`
    CREATE TABLE IF NOT EXISTS video_models (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      api_model_id TEXT NOT NULL,
      sort INTEGER DEFAULT 0,
      status INTEGER DEFAULT 0,
      is_default INTEGER DEFAULT 0,
      remark TEXT,
      default_params TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT
    );
  `)
  const tj = dbi.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='video_jobs'").get()
  const bad = tj && String(tj.sql || '').includes('PRIMARY PRIMARY')
  if (bad) {
    dbi.exec('DROP TABLE IF EXISTS video_jobs')
  }
  dbi.exec(`
    CREATE TABLE IF NOT EXISTS video_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      video_model_id INTEGER NOT NULL,
      external_task_id TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      prompt TEXT NOT NULL,
      request_payload TEXT,
      result_url TEXT,
      error_message TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT,
      FOREIGN KEY (video_model_id) REFERENCES video_models(id)
    );
    CREATE INDEX IF NOT EXISTS idx_video_jobs_user ON video_jobs(user_id);
    CREATE INDEX IF NOT EXISTS idx_video_jobs_external ON video_jobs(external_task_id);
  `)
  /** 能力开关：是否在对话/画布中允许「参考视频」；由后台视频模型配置维护 */
  ensureColumn(dbi, 'video_models', 'supports_reference_video', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn(dbi, 'video_models', 'catalog_id', 'INTEGER')
  ensureColumn(dbi, 'video_models', 'modality', "TEXT NOT NULL DEFAULT 'video'")
  ensureColumn(dbi, 'video_models', 'tags', 'TEXT')
  ensureColumn(dbi, 'video_models', 'api_profile', 'TEXT')
  ensureColumn(dbi, 'video_models', 'api_provider', 'TEXT')
  ensureColumn(dbi, 'video_jobs', 'api_profile', 'TEXT')
  ensureColumn(dbi, 'video_jobs', 'api_provider', 'TEXT')
  ensureColumn(dbi, 'video_jobs', 'usage_input_tokens', 'INTEGER')
  ensureColumn(dbi, 'video_jobs', 'usage_output_tokens', 'INTEGER')
  ensureColumn(dbi, 'video_jobs', 'cost_yuan', 'REAL')
}

/** 模型目录：DMXAPI 同步 / 手动维护的候选模型库 */
function ensureModelCatalogSchema(dbi) {
  dbi.exec(`
    CREATE TABLE IF NOT EXISTS model_catalog (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      api_model_id TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      modality TEXT NOT NULL DEFAULT 'unknown',
      vendor TEXT,
      source TEXT NOT NULL DEFAULT 'manual',
      status INTEGER NOT NULL DEFAULT 0,
      tags TEXT,
      capabilities_json TEXT,
      default_params TEXT,
      remark TEXT,
      raw_meta_json TEXT,
      synced_at TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_model_catalog_modality ON model_catalog(modality);
    CREATE INDEX IF NOT EXISTS idx_model_catalog_status ON model_catalog(status);
  `)
  ensureColumn(dbi, 'model_catalog', 'dmxapi_price_text', 'TEXT')
  ensureColumn(dbi, 'model_catalog', 'dmxapi_price_json', 'TEXT')
  ensureColumn(dbi, 'model_catalog', 'api_profile', 'TEXT')
  ensureColumn(dbi, 'model_catalog', 'api_provider', 'TEXT')
}

/** 视频创作 Hub：项目表 + 任务字段；幂等 */
function ensureStudioSchema(dbi) {
  dbi.exec(`
    CREATE TABLE IF NOT EXISTS video_projects (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      name TEXT NOT NULL DEFAULT '未命名项目',
      graph_json TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_video_projects_user ON video_projects(user_id);
  `)
  ensureColumn(dbi, 'video_jobs', 'project_id', 'INTEGER')
  ensureColumn(dbi, 'video_jobs', 'mode', "TEXT DEFAULT 'text'")
  ensureColumn(dbi, 'video_jobs', 'source_image_url', 'TEXT')
  ensureColumn(dbi, 'video_jobs', 'source_video_urls', 'TEXT')
}

/** 对话式视频创作：会话与消息 */
function ensureVideoChatSchema(dbi) {
  dbi.exec(`
    CREATE TABLE IF NOT EXISTS video_chat_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      title TEXT NOT NULL DEFAULT '新对话',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_vchat_sess_user ON video_chat_sessions(user_id);
    CREATE TABLE IF NOT EXISTS video_chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL DEFAULT '',
      attachments_json TEXT,
      video_job_id INTEGER,
      status TEXT,
      result_url TEXT,
      error_message TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (session_id) REFERENCES video_chat_sessions(id)
    );
    CREATE INDEX IF NOT EXISTS idx_vchat_msg_session ON video_chat_messages(session_id);
    CREATE INDEX IF NOT EXISTS idx_vchat_msg_user ON video_chat_messages(user_id);
    CREATE INDEX IF NOT EXISTS idx_vchat_msg_job ON video_chat_messages(video_job_id);
  `)
  /** 助手消息：当时的视频模型展示名（快照）；历史数据可由 JOIN video_jobs 回填 */
  ensureColumn(dbi, 'video_chat_messages', 'video_model_name', 'TEXT')
}

/** 对话创作（文本/图片多模态 LLM 会话） */
function ensureTextChatSchema(dbi) {
  dbi.exec(`
    CREATE TABLE IF NOT EXISTS text_chat_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      title TEXT NOT NULL DEFAULT '新对话',
      model_id INTEGER,
      summary TEXT NOT NULL DEFAULT '',
      summary_updated_at TEXT,
      context_budget_tokens INTEGER,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_tchat_sess_user ON text_chat_sessions(user_id);
    CREATE TABLE IF NOT EXISTS text_chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL DEFAULT '',
      attachments_json TEXT,
      token_estimate INTEGER NOT NULL DEFAULT 0,
      included_in_summary INTEGER NOT NULL DEFAULT 0,
      model_name TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (session_id) REFERENCES text_chat_sessions(id)
    );
    CREATE INDEX IF NOT EXISTS idx_tchat_msg_session ON text_chat_messages(session_id);
    CREATE INDEX IF NOT EXISTS idx_tchat_msg_user ON text_chat_messages(user_id);
  `)
  ensureColumn(dbi, 'text_chat_sessions', 'image_model_id', 'INTEGER')
  ensureColumn(dbi, 'text_chat_messages', 'generation_mode', "TEXT DEFAULT 'reply'")
  ensureColumn(dbi, 'text_chat_messages', 'status', 'TEXT')
  ensureColumn(dbi, 'text_chat_messages', 'result_urls_json', 'TEXT')
  ensureColumn(dbi, 'text_chat_messages', 'error_message', 'TEXT')
}

/** 登录会话持久化（access / refresh），进程重启后仍有效 */
function ensureAuthSessionsSchema(dbi) {
  dbi.exec(`
    CREATE TABLE IF NOT EXISTS auth_access_tokens (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      exp_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_auth_access_user ON auth_access_tokens(user_id);
    CREATE INDEX IF NOT EXISTS idx_auth_access_exp ON auth_access_tokens(exp_ms);
    CREATE TABLE IF NOT EXISTS auth_refresh_tokens (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      exp_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_auth_refresh_user ON auth_refresh_tokens(user_id);
    CREATE INDEX IF NOT EXISTS idx_auth_refresh_exp ON auth_refresh_tokens(exp_ms);
  `)
}

/** 工作流（Studio）：仅校正 path，不改菜单名称（名称由菜单管理维护）。 */
function ensureWorkflowMenuSync(dbi) {
  try {
    dbi.prepare(`UPDATE menus SET path = 'studio' WHERE component_name = 'aiVideoStudio'`).run()
  } catch (e) {
    console.error('[db] ensureWorkflowMenuSync', e.message)
  }
}

function ensureVideoChatMenu(dbi) {
  if (dbi.prepare('SELECT 1 FROM menus WHERE component_name = ? LIMIT 1').get('aiVideoChat')) return
  const aiRow = dbi.prepare(`SELECT id FROM menus WHERE parent_id = 0 AND path = '/ai' LIMIT 1`).get()
  if (!aiRow) return
  const parentId = aiRow.id
  const maxRow = dbi.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM menus').get()
  const id = maxRow.m + 1
  const ins = dbi.prepare(`
    INSERT INTO menus (id, parent_id, type, name, path, component_name, icon, sort, permission, status, visible, keep_alive)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  ins.run(id, parentId, 2, '视频生成', 'video-chat', 'aiVideoChat', 'VideoCamera', 2, 'ai:canvas:access', 0, 1, 0)
  dbi.prepare(`UPDATE menus SET sort = 3 WHERE component_name = 'aiPromptManage' AND parent_id = ?`).run(parentId)
  const ir = dbi.prepare('INSERT OR IGNORE INTO role_menus (role_id, menu_id) VALUES (?, ?)')
  ir.run(1, id)
  try {
    dbi.prepare('INSERT OR REPLACE INTO sqlite_sequence (name, seq) VALUES (?, ?)').run('menus', id)
  } catch (_) {
    /* ignore */
  }
}

/** AI 应用 · 对话创作（文本/图片 LLM 多轮对话） */
function ensureTextChatMenu(dbi) {
  if (dbi.prepare('SELECT 1 FROM menus WHERE component_name = ? LIMIT 1').get('aiTextChat')) return
  const videoRow = dbi
    .prepare(`SELECT id, parent_id, sort FROM menus WHERE component_name = 'aiVideoChat' LIMIT 1`)
    .get()
  if (!videoRow) return
  const parentId = videoRow.parent_id
  const targetSort = (videoRow.sort ?? 2) + 1
  dbi
    .prepare(
      `UPDATE menus SET sort = sort + 1 WHERE parent_id = ? AND sort >= ? AND component_name != 'aiTextChat'`,
    )
    .run(parentId, targetSort)
  const maxRow = dbi.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM menus').get()
  const id = maxRow.m + 1
  const ins = dbi.prepare(`
    INSERT INTO menus (id, parent_id, type, name, path, component_name, icon, sort, permission, status, visible, keep_alive)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  ins.run(
    id,
    parentId,
    2,
    '对话创作',
    'text-chat',
    'aiTextChat',
    'ChatDotRound',
    targetSort,
    'ai:text-chat:access',
    0,
    1,
    0,
  )
  const ir = dbi.prepare('INSERT OR IGNORE INTO role_menus (role_id, menu_id) VALUES (?, ?)')
  ir.run(1, id)
  try {
    dbi.prepare('INSERT OR REPLACE INTO sqlite_sequence (name, seq) VALUES (?, ?)').run('menus', id)
  } catch (_) {
    /* ignore */
  }
}

/** AI 应用 · 创作日志（原「视频管理」）：跨用户查看生成任务（权限 ai:video-manage:list） */
function ensureAiVideoManageMenu(dbi) {
  if (dbi.prepare('SELECT 1 FROM menus WHERE component_name = ? LIMIT 1').get('aiVideoManage')) return
  const aiRow = dbi.prepare(`SELECT id FROM menus WHERE parent_id = 0 AND path = '/ai' LIMIT 1`).get()
  if (!aiRow) return
  const parentId = aiRow.id
  const maxRow = dbi.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM menus').get()
  const id = maxRow.m + 1
  const ins = dbi.prepare(`
    INSERT INTO menus (id, parent_id, type, name, path, component_name, icon, sort, permission, status, visible, keep_alive)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  ins.run(id, parentId, 2, '创作日志', 'video-manage', 'aiVideoManage', 'Film', 4, 'ai:video-manage:list', 0, 1, 0)
  const ir = dbi.prepare('INSERT OR IGNORE INTO role_menus (role_id, menu_id) VALUES (?, ?)')
  ir.run(1, id)
  try {
    dbi.prepare('INSERT OR REPLACE INTO sqlite_sequence (name, seq) VALUES (?, ?)').run('menus', id)
  } catch (_) {
    /* ignore */
  }
}

/** 抖音解析：粘贴分享链接/文案，后端解析原链接素材后落库的记录表 */
function ensureDouyinParseSchema(dbi) {
  dbi.exec(`
    CREATE TABLE IF NOT EXISTS douyin_parse_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      biz_type TEXT NOT NULL DEFAULT 'ecommerce',
      input_text TEXT,
      douyin_url TEXT,
      aweme_id TEXT,
      title TEXT,
      author TEXT,
      cover TEXT,
      media_type TEXT NOT NULL DEFAULT 'video',
      is_video INTEGER NOT NULL DEFAULT 1,
      result_url TEXT,
      images TEXT,
      source TEXT NOT NULL DEFAULT 'aggregator',
      status TEXT NOT NULL DEFAULT 'success',
      error_message TEXT,
      duration_ms INTEGER,
      expires_at TEXT,
      quality TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_douyin_logs_user ON douyin_parse_logs(user_id);
    CREATE TABLE IF NOT EXISTS douyin_paid_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      log_id INTEGER,
      user_id INTEGER,
      url TEXT,
      ok INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      billed_at TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_douyin_paid_calls_log ON douyin_paid_calls(log_id);
    CREATE INDEX IF NOT EXISTS idx_douyin_paid_calls_created ON douyin_paid_calls(created_at);
  `)
  ensureColumn(dbi, 'douyin_parse_logs', 'quality', 'TEXT')
  ensureColumn(dbi, 'douyin_parse_logs', 'paid_attempted', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn(dbi, 'douyin_parse_logs', 'paid_call_count', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn(dbi, 'douyin_parse_logs', 'paid_at', 'TEXT')
  ensureColumn(dbi, 'douyin_paid_calls', 'billed_at', 'TEXT')
  // 电商 / 小说分库存。历史行没有该列，补列默认 ecommerce，空值再归一次电商。
  ensureColumn(dbi, 'douyin_parse_logs', 'biz_type', "TEXT NOT NULL DEFAULT 'ecommerce'")
  dbi
    .prepare(
      `UPDATE douyin_parse_logs SET biz_type = 'ecommerce' WHERE biz_type IS NULL OR TRIM(biz_type) = ''`,
    )
    .run()
  dbi.exec(`CREATE INDEX IF NOT EXISTS idx_douyin_logs_biz ON douyin_parse_logs(biz_type, user_id)`)
}

/** 全局键值配置（如抖音聚合方式）；缺省键用 INSERT OR IGNORE 种子，不覆盖已入库值 */
function ensureAppSettingsSchema(dbi) {
  dbi.exec(`
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL DEFAULT '',
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `)
  const envSide = String(process.env.DOUYIN_AGG_SIDE || 'server').trim().toLowerCase()
  const seedSide = envSide === 'browser' || envSide === 'client' ? 'browser' : 'server'
  dbi
    .prepare(
      `INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES (?, ?, datetime('now'))`,
    )
    .run('douyin.agg_side', seedSide)
}

function getAppSetting(key, fallback = '') {
  try {
    const row = getDb().prepare('SELECT value FROM app_settings WHERE key = ?').get(String(key || ''))
    return row != null ? String(row.value ?? '') : fallback
  } catch (_) {
    return fallback
  }
}

function setAppSetting(key, value) {
  const k = String(key || '').trim()
  if (!k) throw new Error('setting key required')
  getDb()
    .prepare(
      `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
    )
    .run(k, String(value ?? ''))
}

/** 顶级「AI工具」目录：与「AI 应用」并列，收纳工具/素材类功能。返回其 id */
function ensureToolsMenu(dbi) {
  const existing = dbi.prepare(`SELECT id FROM menus WHERE parent_id = 0 AND path = '/tools' LIMIT 1`).get()
  if (existing) return existing.id
  const maxRow = dbi.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM menus').get()
  const id = maxRow.m + 1
  dbi
    .prepare(`
      INSERT INTO menus (id, parent_id, type, name, path, component_name, icon, sort, permission, status, visible, keep_alive)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(id, 0, 1, 'AI工具', '/tools', '', 'Sunset', 6, '', 0, 1, 0)
  dbi.prepare('INSERT OR IGNORE INTO role_menus (role_id, menu_id) VALUES (?, ?)').run(1, id)
  try {
    dbi.prepare('INSERT OR REPLACE INTO sqlite_sequence (name, seq) VALUES (?, ?)').run('menus', id)
  } catch (_) {
    /* ignore */
  }
  return id
}

/** AI工具 · 抖音素材提取：粘贴抖音链接提取原链接素材（权限 tools:douyin-parse:list） */
function ensureDouyinParseMenu(dbi) {
  const toolsId = ensureToolsMenu(dbi)
  if (!toolsId) return
  // 兼容旧版：曾以 aiDouyinParse 挂在「AI 应用」下，这里统一迁移到工具箱并改名/换权限
  const row = dbi
    .prepare(`SELECT id, component_name, parent_id, permission FROM menus WHERE component_name IN ('aiDouyinParse', 'toolsDouyinParse') LIMIT 1`)
    .get()
  if (row) {
    if (row.component_name === 'aiDouyinParse') {
      // 仅旧版做一次性结构迁移（含名称/图标默认值）。
      dbi
        .prepare(`
          UPDATE menus SET parent_id = ?, type = 2, name = '抖音素材提取', path = 'douyin-parse',
            component_name = 'toolsDouyinParse', icon = 'VideoCamera', sort = 1,
            permission = 'tools:douyin-parse:list', status = 0, visible = 1
          WHERE id = ?
        `)
        .run(toolsId, row.id)
    } else if (row.parent_id !== toolsId || row.permission !== 'tools:douyin-parse:list') {
      // 已是新版：仅兜底修正必须与代码一致的结构字段（父级/权限/组件名/路由）。
      // 不覆盖用户可自定义的展示字段（图标/名称/排序/显隐），避免每次启动重置用户在菜单管理里的修改。
      dbi
        .prepare(`
          UPDATE menus SET parent_id = ?, type = 2, component_name = 'toolsDouyinParse',
            path = 'douyin-parse', permission = 'tools:douyin-parse:list', status = 0
          WHERE id = ?
        `)
        .run(toolsId, row.id)
    }
    dbi.prepare('INSERT OR IGNORE INTO role_menus (role_id, menu_id) VALUES (1, ?)').run(row.id)
    return
  }
  const maxRow = dbi.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM menus').get()
  const id = maxRow.m + 1
  dbi
    .prepare(`
      INSERT INTO menus (id, parent_id, type, name, path, component_name, icon, sort, permission, status, visible, keep_alive)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(id, toolsId, 2, '抖音素材提取', 'douyin-parse', 'toolsDouyinParse', 'VideoCamera', 1, 'tools:douyin-parse:list', 0, 1, 0)
  dbi.prepare('INSERT OR IGNORE INTO role_menus (role_id, menu_id) VALUES (?, ?)').run(1, id)
  try {
    dbi.prepare('INSERT OR REPLACE INTO sqlite_sequence (name, seq) VALUES (?, ?)').run('menus', id)
  } catch (_) {
    /* ignore */
  }
}

/** 顶级「小说投流」：抖音素材提取 / 素材 / 书籍，其后为产品图与商品库等（同步记录菜单隐藏） */
function ensureNovelMenu(dbi) {
  const existing = dbi.prepare(`SELECT id FROM menus WHERE parent_id = 0 AND path = '/novel' LIMIT 1`).get()
  if (existing) return existing.id
  const maxRow = dbi.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM menus').get()
  const id = maxRow.m + 1
  dbi
    .prepare(`
      INSERT INTO menus (id, parent_id, type, name, path, component_name, icon, sort, permission, status, visible, keep_alive)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(id, 0, 1, '小说投流', '/novel', '', 'Reading', 7, '', 0, 1, 0)
  dbi.prepare('INSERT OR IGNORE INTO role_menus (role_id, menu_id) VALUES (?, ?)').run(1, id)
  try {
    dbi.prepare('INSERT OR REPLACE INTO sqlite_sequence (name, seq) VALUES (?, ?)').run('menus', id)
  } catch (_) {
    /* ignore */
  }
  return id
}

function ensureNovelMenus(dbi) {
  const parentId = ensureNovelMenu(dbi)
  if (!parentId) return
  const ins = dbi.prepare(`
    INSERT INTO menus (id, parent_id, type, name, path, component_name, icon, sort, permission, status, visible, keep_alive)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const upsert = (spec) => {
    const row = spec.component
      ? dbi.prepare(`SELECT id FROM menus WHERE component_name = ? LIMIT 1`).get(spec.component)
      : null
    if (row) {
      dbi
        .prepare(
          `UPDATE menus SET parent_id = ?, type = ?, name = ?, component_name = ?, path = ?, icon = ?, permission = ?,
             status = 0, visible = ?, sort = ? WHERE id = ?`,
        )
        .run(
          spec.parentId,
          spec.type,
          spec.name,
          spec.component,
          spec.path,
          spec.icon,
          spec.perm || '',
          spec.visible,
          spec.sort,
          row.id,
        )
      dbi.prepare('INSERT OR IGNORE INTO role_menus (role_id, menu_id) VALUES (1, ?)').run(row.id)
      return row.id
    }
    const id = dbi.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM menus').get().m + 1
    ins.run(
      id,
      spec.parentId,
      spec.type,
      spec.name,
      spec.path,
      spec.component,
      spec.icon,
      spec.sort,
      spec.perm || '',
      0,
      spec.visible,
      0,
    )
    dbi.prepare('INSERT OR IGNORE INTO role_menus (role_id, menu_id) VALUES (1, ?)').run(id)
    try {
      dbi.prepare('INSERT OR REPLACE INTO sqlite_sequence (name, seq) VALUES (?, ?)').run('menus', id)
    } catch (_) {
      /* ignore */
    }
    return id
  }
  const materialId = upsert({
    parentId, type: 1, name: '素材', path: 'material', component: 'novelGroupMaterial', icon: 'Film', sort: 1, perm: '', visible: 1,
  })
  const configId = upsert({
    parentId, type: 1, name: '配置', path: 'ocean', component: 'novelGroupOcean', icon: 'Setting', sort: 2, perm: '', visible: 1,
  })
  const launchId = upsert({
    parentId, type: 1, name: '投放', path: 'book', component: 'novelGroupBook', icon: 'Aim', sort: 3, perm: '', visible: 1,
  })
  const autoId = upsert({
    parentId, type: 1, name: '自动投放', path: 'auto', component: 'novelGroupAuto', icon: 'Timer', sort: 4, perm: '', visible: 1,
  })
  const pages = [
    { parentId: materialId, name: '抖音提取', path: '/novel/douyin-parse', component: 'novelDouyinParse', icon: 'Film', sort: 1, perm: 'novel:douyin-parse:list', visible: 1 },
    { parentId: materialId, name: '素材库', path: '/novel/materials', component: 'novelMaterials', icon: 'VideoCamera', sort: 2, perm: 'novel:materials:list', visible: 1 },
    { parentId: materialId, name: '素材上传', path: '/novel/ocean-upload', component: 'novelOceanUpload', icon: 'Upload', sort: 3, perm: 'novel:ocean-product:list', visible: 1 },
    { parentId: materialId, name: '产品图', path: '/novel/product-images', component: 'novelProductImages', icon: 'Picture', sort: 4, perm: 'novel:ocean-product:list', visible: 1 },
    { parentId: configId, name: '授权', path: '/novel/ocean-settings', component: 'novelOceanSettings', icon: 'Key', sort: 1, perm: 'novel:ocean-product:list', visible: 1 },
    { parentId: configId, name: '充值模板', path: '/novel/recharge-templates', component: 'novelRechargeTemplates', icon: 'Coin', sort: 2, perm: 'novel:promo:list', visible: 1 },
    { parentId: configId, name: '小程序', path: '/novel/ocean-mini-apps', component: 'novelOceanMiniApps', icon: 'Cellphone', sort: 3, perm: 'novel:ocean-product:list', visible: 1 },
    { parentId: configId, name: '投放账户', path: '/novel/ocean-accounts', component: 'novelOceanAccounts', icon: 'User', sort: 4, perm: 'novel:ocean-account:list', visible: 1 },
    { parentId: configId, name: '事件管理', path: '/novel/ocean-events', component: 'novelOceanEvents', icon: 'Bell', sort: 5, perm: 'novel:ocean-product:list', visible: 1 },
    { parentId: configId, name: '落地页', path: '/novel/ocean-sites', component: 'novelOceanSites', icon: 'Document', sort: 6, perm: 'novel:ocean-product:list', visible: 1 },
    { parentId: configId, name: '标题库', path: '/novel/ocean-titles', component: 'novelOceanTitles', icon: 'EditPen', sort: 7, perm: 'novel:ocean-product:list', visible: 1 },
    { parentId: configId, name: '出价策略', path: '/novel/ocean-bids', component: 'novelOceanBids', icon: 'Money', sort: 8, perm: 'novel:ocean-product:list', visible: 1 },
    { parentId: launchId, name: '商品库', path: '/novel/ocean-products', component: 'novelOceanProducts', icon: 'Goods', sort: 1, perm: 'novel:ocean-product:list', visible: 1 },
    { parentId: launchId, name: '策略模板', path: '/novel/ocean-strategies', component: 'novelOceanStrategies', icon: 'Collection', sort: 2, perm: 'novel:ocean-product:list', visible: 1 },
    { parentId: launchId, name: '推广链接', path: '/novel/promo-links', component: 'novelPromoLinks', icon: 'Link', sort: 3, perm: 'novel:promo:list', visible: 1 },
    { parentId: launchId, name: '批量基建', path: '/novel/ocean-launch', component: 'novelOceanLaunch', icon: 'Files', sort: 4, perm: 'novel:ocean-product:list', visible: 1 },
    { parentId: launchId, name: '项目清理', path: '/novel/ocean-cleanup', component: 'novelOceanCleanup', icon: 'Delete', sort: 8, perm: 'novel:ocean-product:list', visible: 1 },
    { parentId: launchId, name: '书籍', path: '/novel/books', component: 'novelBooks', icon: 'Notebook', sort: 5, perm: 'novel:books:list', visible: 0 },
    { parentId: launchId, name: '推广模板', path: '/novel/promo-templates', component: 'novelPromoTemplates', icon: 'Ticket', sort: 6, perm: 'novel:promo:list', visible: 0 },
    { parentId: launchId, name: '同步记录', path: '/novel/sync', component: 'novelSync', icon: 'Upload', sort: 7, perm: 'novel:sync:list', visible: 0 },
    { parentId: autoId, name: '策略', path: '/novel/auto-strategies', component: 'novelAutoStrategies', icon: 'Collection', sort: 1, perm: 'novel:ocean-product:list', visible: 1 },
    { parentId: autoId, name: '上传器', path: '/novel/auto-uploaders', component: 'novelAutoUploaders', icon: 'Monitor', sort: 2, perm: 'novel:ocean-product:list', visible: 1 },
    { parentId: autoId, name: '任务', path: '/novel/auto-tasks', component: 'novelAutoTasks', icon: 'List', sort: 3, perm: 'novel:ocean-product:list', visible: 1 },
    { parentId: autoId, name: '拉书', path: '/novel/auto-tasks', component: 'novelAutoIntake', icon: 'Download', sort: 4, perm: 'novel:ocean-product:list', visible: 0 },
  ]
  for (const page of pages) upsert({ ...page, type: 2 })
  dbi.prepare(`UPDATE menus SET name = '批量基建' WHERE path = '/novel/ocean-launch'`).run()
  const grantGroup = (groupId, components) => {
    const ph = components.map(() => '?').join(',')
    const children = dbi.prepare(`SELECT id FROM menus WHERE component_name IN (${ph})`).all(...components)
    const ir = dbi.prepare('INSERT OR IGNORE INTO role_menus (role_id, menu_id) VALUES (?, ?)')
    for (const child of children) {
      const roles = dbi.prepare('SELECT role_id FROM role_menus WHERE menu_id = ?').all(child.id)
      for (const role of roles) ir.run(role.role_id, groupId)
    }
  }
  grantGroup(materialId, ['novelDouyinParse', 'novelMaterials', 'novelOceanUpload', 'novelProductImages'])
  grantGroup(configId, ['novelOceanSettings', 'novelOceanAccounts', 'novelRechargeTemplates', 'novelOceanEvents', 'novelOceanMiniApps', 'novelOceanSites', 'novelOceanTitles', 'novelOceanBids'])
  grantGroup(launchId, ['novelPromoLinks', 'novelOceanProducts', 'novelOceanStrategies', 'novelOceanLaunch', 'novelOceanCleanup', 'novelBooks', 'novelPromoTemplates', 'novelSync'])
  grantGroup(autoId, ['novelAutoIntake', 'novelAutoStrategies', 'novelAutoTasks', 'novelAutoUploaders'])
  const oceanMenus = dbi
    .prepare(`SELECT id FROM menus WHERE component_name IN ('novelOceanProducts', 'novelOceanStrategies', 'novelOceanLaunch', 'novelOceanCleanup', 'novelOceanUpload', 'novelProductImages', 'novelOceanSettings', 'novelOceanEvents', 'novelOceanMiniApps', 'novelOceanSites', 'novelOceanTitles', 'novelOceanBids')`)
    .all()
  if (oceanMenus.length) {
    const sources = dbi
      .prepare(`SELECT id FROM menus WHERE component_name IN ('novelBooks', 'novelRechargeTemplates', 'novelPromoLinks', 'novelOceanSettings')`)
      .all()
    const irOcean = dbi.prepare('INSERT OR IGNORE INTO role_menus (role_id, menu_id) VALUES (?, ?)')
    for (const src of sources) {
      const roles = dbi.prepare('SELECT role_id FROM role_menus WHERE menu_id = ?').all(src.id)
      for (const menu of oceanMenus) {
        for (const r of roles) irOcean.run(r.role_id, menu.id)
      }
    }
  }
  const promo = dbi.prepare(`SELECT id FROM menus WHERE component_name = 'novelPromoLinks' LIMIT 1`).get()
  if (promo) {
    const extra = dbi
      .prepare(`SELECT id FROM menus WHERE component_name IN ('novelPromoTemplates', 'novelRechargeTemplates')`)
      .all()
    const roles = dbi.prepare('SELECT role_id FROM role_menus WHERE menu_id = ?').all(promo.id)
    const ir = dbi.prepare('INSERT OR IGNORE INTO role_menus (role_id, menu_id) VALUES (?, ?)')
    for (const m of extra) {
      for (const r of roles) ir.run(r.role_id, m.id)
    }
  }
  const uploadMenu = dbi.prepare(`SELECT id FROM menus WHERE component_name = 'novelOceanUpload' LIMIT 1`).get()
  const productMenu = dbi.prepare(`SELECT id FROM menus WHERE component_name = 'novelOceanProducts' LIMIT 1`).get()
  if (uploadMenu && productMenu) {
    const uploadRoles = dbi.prepare('SELECT role_id FROM role_menus WHERE menu_id = ?').all(productMenu.id)
    const grantUpload = dbi.prepare('INSERT OR IGNORE INTO role_menus (role_id, menu_id) VALUES (?, ?)')
    for (const role of uploadRoles) grantUpload.run(role.role_id, uploadMenu.id)
  }
  const autoMenus = dbi
    .prepare(`SELECT id FROM menus WHERE component_name IN ('novelGroupAuto', 'novelAutoIntake', 'novelAutoStrategies', 'novelAutoTasks', 'novelAutoUploaders')`)
    .all()
  if (autoMenus.length) {
    const sources = dbi
      .prepare(`SELECT id FROM menus WHERE component_name IN ('novelPromoLinks', 'novelOceanLaunch', 'novelOceanProducts')`)
      .all()
    const irAuto = dbi.prepare('INSERT OR IGNORE INTO role_menus (role_id, menu_id) VALUES (?, ?)')
    for (const src of sources) {
      const roles = dbi.prepare('SELECT role_id FROM role_menus WHERE menu_id = ?').all(src.id)
      for (const menu of autoMenus) {
        for (const r of roles) irAuto.run(r.role_id, menu.id)
      }
    }
  }
  const accountMenu = dbi.prepare(`SELECT id FROM menus WHERE component_name = 'novelOceanAccounts' LIMIT 1`).get()
  if (accountMenu) {
    const sources = dbi
      .prepare(`SELECT id FROM menus WHERE component_name IN ('novelPromoLinks', 'novelOceanSettings', 'novelOceanProducts')`)
      .all()
    const irAccount = dbi.prepare('INSERT OR IGNORE INTO role_menus (role_id, menu_id) VALUES (?, ?)')
    for (const src of sources) {
      const roles = dbi.prepare('SELECT role_id FROM role_menus WHERE menu_id = ?').all(src.id)
      for (const r of roles) irAccount.run(r.role_id, accountMenu.id)
    }
  }
}

/** 巨量引擎授权 Token，与点众 novel_dianzhong_callbacks 分开 */
function ensureOceanEngineSchema(dbi) {
  dbi.exec(`
    CREATE TABLE IF NOT EXISTS oceanengine_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      app_id TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT '',
      access_token TEXT NOT NULL DEFAULT '',
      refresh_token TEXT NOT NULL DEFAULT '',
      advertiser_ids TEXT NOT NULL DEFAULT '',
      access_expires_at TEXT,
      refresh_expires_at TEXT,
      last_error TEXT NOT NULL DEFAULT '',
      updated_at TEXT,
      UNIQUE(app_id)
    );
    CREATE TABLE IF NOT EXISTS oceanengine_apps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      app_id TEXT NOT NULL,
      secret TEXT NOT NULL DEFAULT '',
      redirect_uri TEXT NOT NULL DEFAULT '',
      account_id TEXT NOT NULL DEFAULT '',
      platform_id TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT,
      UNIQUE(app_id)
    );
    CREATE TABLE IF NOT EXISTS oceanengine_authorizations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      app_pk INTEGER NOT NULL,
      access_token TEXT NOT NULL DEFAULT '',
      refresh_token TEXT NOT NULL DEFAULT '',
      advertiser_ids TEXT NOT NULL DEFAULT '',
      access_expires_at TEXT,
      refresh_expires_at TEXT,
      last_error TEXT NOT NULL DEFAULT '',
      updated_at TEXT,
      UNIQUE(app_pk)
    );
    CREATE TABLE IF NOT EXISTS oceanengine_oauth_states (
      state TEXT PRIMARY KEY,
      app_pk INTEGER NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS oceanengine_library_prefs (
      platform_id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS oceanengine_novel_templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      category_key TEXT NOT NULL DEFAULT 'ancient',
      gender TEXT NOT NULL DEFAULT '男频书',
      char_count TEXT NOT NULL DEFAULT '1w-10w',
      copyright_owner TEXT NOT NULL DEFAULT '点众',
      author TEXT NOT NULL DEFAULT '无名',
      pay_start_chapter TEXT NOT NULL DEFAULT '0',
      chapter_price TEXT NOT NULL DEFAULT '1',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS oceanengine_cover_images (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      url TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS oceanengine_libraries (
      platform_id TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      industry TEXT NOT NULL DEFAULT '',
      product_count INTEGER NOT NULL DEFAULT 0,
      synced_at TEXT
    );
    CREATE TABLE IF NOT EXISTS oceanengine_catalog_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      platform_id TEXT NOT NULL,
      platform_name TEXT NOT NULL DEFAULT '',
      product_id TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT '',
      audit_status TEXT NOT NULL DEFAULT '',
      image_url TEXT NOT NULL DEFAULT '',
      raw_json TEXT NOT NULL DEFAULT '',
      first_category TEXT NOT NULL DEFAULT '',
      sub_category TEXT NOT NULL DEFAULT '',
      third_category TEXT NOT NULL DEFAULT '',
      online_time INTEGER NOT NULL DEFAULT 0,
      synced_at TEXT,
      UNIQUE(platform_id, product_id)
    );
    CREATE TABLE IF NOT EXISTS oceanengine_products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_name TEXT NOT NULL,
      book_id TEXT NOT NULL DEFAULT '',
      account_id TEXT NOT NULL DEFAULT '',
      platform_id TEXT NOT NULL DEFAULT '',
      platform_name TEXT NOT NULL DEFAULT '',
      product_id TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT '',
      error_message TEXT NOT NULL DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS oceanengine_advertisers (
      advertiser_id TEXT PRIMARY KEY,
      app_pk INTEGER NOT NULL DEFAULT 0,
      name TEXT NOT NULL DEFAULT '',
      company TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT '',
      avatar_url TEXT NOT NULL DEFAULT '',
      org_id TEXT NOT NULL DEFAULT '',
      org_name TEXT NOT NULL DEFAULT '',
      create_time TEXT NOT NULL DEFAULT '',
      synced_at TEXT,
      in_use INTEGER NOT NULL DEFAULT 0,
      copyright_owner TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_oceanengine_advertisers_company ON oceanengine_advertisers(company);
    CREATE INDEX IF NOT EXISTS idx_oceanengine_advertisers_app ON oceanengine_advertisers(app_pk);
    CREATE TABLE IF NOT EXISTS oceanengine_mini_apps (
      app_id TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      copyright_owner TEXT NOT NULL DEFAULT '',
      audit_status TEXT NOT NULL DEFAULT '',
      synced_at TEXT
    );
    CREATE TABLE IF NOT EXISTS oceanengine_title_libraries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL DEFAULT '',
      remark TEXT NOT NULL DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS oceanengine_title_groups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      library_id INTEGER NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      sort INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS oceanengine_titles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      text TEXT NOT NULL DEFAULT '',
      sort INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_ocean_title_groups_lib ON oceanengine_title_groups(library_id, id);
    CREATE INDEX IF NOT EXISTS idx_ocean_titles_group ON oceanengine_titles(group_id, sort, id);
    CREATE TABLE IF NOT EXISTS oceanengine_bid_strategies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL DEFAULT '',
      tiers TEXT NOT NULL DEFAULT '[]',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS oceanengine_event_status (
      advertiser_id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      asset_id TEXT NOT NULL DEFAULT '',
      asset_name TEXT NOT NULL DEFAULT '',
      pay INTEGER NOT NULL DEFAULT 0,
      roi INTEGER NOT NULL DEFAULT 0,
      error TEXT NOT NULL DEFAULT '',
      synced_at TEXT NOT NULL DEFAULT '',
      asset_names TEXT NOT NULL DEFAULT '',
      matched_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (advertiser_id, app_id)
    );
    CREATE INDEX IF NOT EXISTS idx_ocean_event_status_app ON oceanengine_event_status(app_id);
    CREATE TABLE IF NOT EXISTS oceanengine_site_status (
      advertiser_id TEXT PRIMARY KEY,
      sites TEXT NOT NULL DEFAULT '[]',
      total INTEGER NOT NULL DEFAULT 0,
      error TEXT NOT NULL DEFAULT '',
      synced_at TEXT NOT NULL DEFAULT ''
    );
  `)
  ensureColumn(dbi, 'oceanengine_event_status', 'asset_names', "TEXT NOT NULL DEFAULT ''")
  ensureColumn(dbi, 'oceanengine_event_status', 'matched_count', 'INTEGER NOT NULL DEFAULT 0')
}

/** 小说投流：书籍主档、效果快照、素材、推广链接、同步批次 */
function ensureNovelSchema(dbi) {
  dbi.exec(`
    CREATE TABLE IF NOT EXISTS novel_books (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      external_book_id TEXT NOT NULL,
      store TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL DEFAULT '',
      author TEXT NOT NULL DEFAULT '',
      cover_url TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT '',
      remark TEXT NOT NULL DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT,
      UNIQUE(store, external_book_id)
    );
    CREATE TABLE IF NOT EXISTS novel_book_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL,
      stat_date TEXT NOT NULL,
      slot TEXT NOT NULL DEFAULT 'morning',
      recharge_users INTEGER DEFAULT 0,
      recharge_orders INTEGER DEFAULT 0,
      avg_orders REAL DEFAULT 0,
      first_recharge_orders INTEGER DEFAULT 0,
      recharge_amount REAL DEFAULT 0,
      arpu REAL DEFAULT 0,
      is_hot INTEGER DEFAULT 0,
      batch_id INTEGER,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT,
      UNIQUE(book_id, stat_date, slot)
    );
    CREATE TABLE IF NOT EXISTS novel_materials (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER,
      external_id TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      cover_url TEXT NOT NULL DEFAULT '',
      play_url TEXT NOT NULL DEFAULT '',
      heat REAL DEFAULT 0,
      convert_status TEXT NOT NULL DEFAULT 'collected',
      converted_url TEXT NOT NULL DEFAULT '',
      convert_remark TEXT NOT NULL DEFAULT '',
      convert_user_id INTEGER,
      convert_at TEXT,
      first_seen_at TEXT DEFAULT (datetime('now')),
      last_seen_at TEXT DEFAULT (datetime('now')),
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS novel_material_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      material_id INTEGER NOT NULL,
      stat_date TEXT NOT NULL,
      slot TEXT NOT NULL DEFAULT 'morning',
      cost REAL DEFAULT 0,
      impressions INTEGER DEFAULT 0,
      clicks INTEGER DEFAULT 0,
      ctr REAL DEFAULT 0,
      conversions INTEGER DEFAULT 0,
      recharge_amount REAL DEFAULT 0,
      heat REAL DEFAULT 0,
      is_hot INTEGER DEFAULT 0,
      batch_id INTEGER,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT,
      UNIQUE(material_id, stat_date, slot)
    );
    CREATE TABLE IF NOT EXISTS novel_promo_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      url TEXT NOT NULL,
      store TEXT NOT NULL DEFAULT '',
      channel TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      remark TEXT NOT NULL DEFAULT '',
      external_id TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'manual',
      referral_id TEXT NOT NULL DEFAULT '',
      media_source TEXT NOT NULL DEFAULT '',
      path TEXT NOT NULL DEFAULT '',
      monitor1 TEXT NOT NULL DEFAULT '',
      monitor2 TEXT NOT NULL DEFAULT '',
      chapter_idx INTEGER,
      chapter_charge_start INTEGER,
      chapter_kandian INTEGER,
      goods TEXT NOT NULL DEFAULT '',
      callback_config_id TEXT NOT NULL DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT,
      UNIQUE(book_id, url)
    );
    CREATE TABLE IF NOT EXISTS novel_dianzhong_callbacks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL DEFAULT '',
      xurl TEXT NOT NULL DEFAULT '',
      query_json TEXT NOT NULL DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS novel_promo_templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      channel_id TEXT NOT NULL DEFAULT '',
      media_source TEXT NOT NULL DEFAULT 'dy',
      chapter_idx INTEGER NOT NULL DEFAULT 1,
      count INTEGER NOT NULL DEFAULT 1,
      recharge_template_id INTEGER,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS novel_recharge_templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      batch_id TEXT NOT NULL DEFAULT '',
      remark TEXT NOT NULL DEFAULT '',
      channel_id TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      locked INTEGER NOT NULL DEFAULT 0,
      creator TEXT NOT NULL DEFAULT '',
      remote_created_at TEXT,
      remote_updated_at TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS novel_recharge_removed (
      batch_id TEXT NOT NULL PRIMARY KEY
    );
    CREATE TABLE IF NOT EXISTS novel_sync_batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL,
      stat_date TEXT NOT NULL,
      slot TEXT NOT NULL DEFAULT 'morning',
      filename TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      total_count INTEGER DEFAULT 0,
      success_count INTEGER DEFAULT 0,
      fail_count INTEGER DEFAULT 0,
      error_message TEXT NOT NULL DEFAULT '',
      fail_reasons TEXT,
      user_id INTEGER,
      created_at TEXT DEFAULT (datetime('now')),
      finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_novel_book_snapshots_date ON novel_book_snapshots(stat_date, slot);
    CREATE INDEX IF NOT EXISTS idx_novel_book_snapshots_book ON novel_book_snapshots(book_id, stat_date);
    CREATE INDEX IF NOT EXISTS idx_novel_book_snapshots_latest ON novel_book_snapshots(book_id, id);
    CREATE INDEX IF NOT EXISTS idx_novel_material_snapshots_latest ON novel_material_snapshots(material_id, id);
    CREATE INDEX IF NOT EXISTS idx_novel_materials_book ON novel_materials(book_id);
    CREATE INDEX IF NOT EXISTS idx_novel_materials_ext ON novel_materials(external_id);
    CREATE INDEX IF NOT EXISTS idx_novel_promo_book ON novel_promo_links(book_id);
    CREATE INDEX IF NOT EXISTS idx_novel_sync_date ON novel_sync_batches(stat_date, type);
  `)
  ensureColumn(dbi, 'novel_books', 'launch_status', "TEXT NOT NULL DEFAULT 'pending'")
  ensureColumn(dbi, 'novel_books', 'launched_at', 'TEXT')
  ensureColumn(dbi, 'novel_books', 'launch_user_id', 'INTEGER')
  ensureColumn(dbi, 'novel_materials', 'first_seen_at', 'TEXT')
  ensureColumn(dbi, 'novel_materials', 'last_seen_at', 'TEXT')
  ensureColumn(dbi, 'novel_promo_links', 'referral_id', "TEXT NOT NULL DEFAULT ''")
  ensureColumn(dbi, 'novel_promo_links', 'media_source', "TEXT NOT NULL DEFAULT ''")
  ensureColumn(dbi, 'novel_promo_links', 'path', "TEXT NOT NULL DEFAULT ''")
  ensureColumn(dbi, 'novel_promo_links', 'monitor1', "TEXT NOT NULL DEFAULT ''")
  ensureColumn(dbi, 'novel_promo_links', 'monitor2', "TEXT NOT NULL DEFAULT ''")
  ensureColumn(dbi, 'novel_promo_links', 'chapter_idx', 'INTEGER')
  ensureColumn(dbi, 'novel_promo_links', 'chapter_charge_start', 'INTEGER')
  ensureColumn(dbi, 'novel_promo_links', 'chapter_kandian', 'INTEGER')
  ensureColumn(dbi, 'novel_promo_links', 'goods', "TEXT NOT NULL DEFAULT ''")
  ensureColumn(dbi, 'novel_promo_links', 'callback_config_id', "TEXT NOT NULL DEFAULT ''")
  ensureColumn(dbi, 'novel_promo_links', 'goods_batch_id', "TEXT NOT NULL DEFAULT ''")
  ensureColumn(dbi, 'novel_promo_templates', 'recharge_template_id', 'INTEGER')
  ensureColumn(dbi, 'novel_recharge_templates', 'channel_id', "TEXT NOT NULL DEFAULT ''")
  ensureColumn(dbi, 'novel_recharge_templates', 'enabled', 'INTEGER NOT NULL DEFAULT 1')
  ensureColumn(dbi, 'novel_recharge_templates', 'locked', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn(dbi, 'novel_recharge_templates', 'creator', "TEXT NOT NULL DEFAULT ''")
  ensureColumn(dbi, 'novel_recharge_templates', 'remote_created_at', 'TEXT')
  ensureColumn(dbi, 'novel_recharge_templates', 'remote_updated_at', 'TEXT')
  ensureColumn(dbi, 'novel_recharge_templates', 'source', "TEXT NOT NULL DEFAULT 'dianzhong'")
  try {
    dbi.exec(
      `UPDATE novel_recharge_templates SET source = 'dianzhong' WHERE source IS NULL OR source = ''`,
    )
  } catch (_) {
    /* ignore */
  }
  try {
    dbi.exec(`DROP INDEX IF EXISTS idx_novel_recharge_batch`)
  } catch (_) {
    /* ignore */
  }
  try {
    dbi.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_novel_recharge_source_batch
       ON novel_recharge_templates(source, batch_id) WHERE batch_id != ''`,
    )
  } catch (_) {
    /* 旧数据可能冲突 */
  }
  try {
    dbi.exec(`DROP INDEX IF EXISTS idx_novel_recharge_channel_batch`)
  } catch (_) {
    /* ignore */
  }
  try {
    dbi.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_novel_recharge_source_channel_batch
       ON novel_recharge_templates(source, channel_id, batch_id) WHERE batch_id != ''`,
    )
  } catch (_) {
    /* 旧数据可能冲突 */
  }
  try {
    dbi.exec(`
      UPDATE novel_materials SET first_seen_at = COALESCE(first_seen_at, created_at) WHERE first_seen_at IS NULL;
      UPDATE novel_materials SET last_seen_at = COALESCE(last_seen_at, created_at) WHERE last_seen_at IS NULL;
    `)
  } catch (_) {
    /* ignore */
  }
  try {
    dbi.exec(`DROP INDEX IF EXISTS idx_novel_promo_referral`)
  } catch (_) {
    /* ignore */
  }
  try {
    dbi.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_novel_promo_source_referral
       ON novel_promo_links(source, referral_id) WHERE referral_id != ''`,
    )
  } catch (_) {
    /* 旧数据可能冲突，列表仍按 book_id+url 去重 */
  }
  try {
    dbi.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_novel_materials_ext_uniq ON novel_materials(external_id) WHERE external_id != ''`,
    )
  } catch (_) {
    /* 历史重复素材仍按应用层 upsert */
  }
  try {
    dbi.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_novel_materials_url_uniq ON novel_materials(play_url) WHERE play_url != ''`,
    )
  } catch (_) {
    /* 历史重复素材仍按应用层 upsert */
  }
  dbi.exec(`
    CREATE TABLE IF NOT EXISTS novel_auto_strategies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 0,
      interval_minutes INTEGER NOT NULL DEFAULT 60,
      dianzhong_dir TEXT NOT NULL DEFAULT '',
      fanqie_dir TEXT NOT NULL DEFAULT '',
      dianzhong_channel_id TEXT NOT NULL DEFAULT '',
      fanqie_channel_id TEXT NOT NULL DEFAULT '',
      dianzhong_launch_strategy_id INTEGER NOT NULL DEFAULT 0,
      fanqie_launch_strategy_id INTEGER NOT NULL DEFAULT 0,
      convert_md5 INTEGER NOT NULL DEFAULT 0,
      link_per_minute INTEGER NOT NULL DEFAULT 30,
      dianzhong_last_file TEXT NOT NULL DEFAULT '',
      fanqie_last_file TEXT NOT NULL DEFAULT '',
      next_check_at TEXT NOT NULL DEFAULT '',
      last_check_at TEXT NOT NULL DEFAULT '',
      last_message TEXT NOT NULL DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS novel_auto_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      strategy_id INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT '',
      xlsx_path TEXT NOT NULL DEFAULT '',
      file_mark TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'queued',
      new_count INTEGER NOT NULL DEFAULT 0,
      message TEXT NOT NULL DEFAULT '',
      user_id INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now', '+8 hours')),
      updated_at TEXT,
      finished_at TEXT
    );
    CREATE TABLE IF NOT EXISTS novel_auto_books (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER NOT NULL,
      source TEXT NOT NULL DEFAULT '',
      book_name TEXT NOT NULL DEFAULT '',
      external_book_id TEXT NOT NULL DEFAULT '',
      store TEXT NOT NULL DEFAULT '',
      local_book_id INTEGER NOT NULL DEFAULT 0,
      step TEXT NOT NULL DEFAULT 'import',
      status TEXT NOT NULL DEFAULT 'pending',
      message TEXT NOT NULL DEFAULT '',
      upload_ok INTEGER NOT NULL DEFAULT 0,
      upload_fail INTEGER NOT NULL DEFAULT 0,
      upload_total INTEGER NOT NULL DEFAULT 0,
      launch_task_id INTEGER NOT NULL DEFAULT 0,
      platform_id TEXT NOT NULL DEFAULT '',
      detail_json TEXT NOT NULL DEFAULT '',
      created_at TEXT DEFAULT (datetime('now', '+8 hours')),
      updated_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_novel_auto_runs_status ON novel_auto_runs(status, id);
    CREATE INDEX IF NOT EXISTS idx_novel_auto_books_run ON novel_auto_books(run_id, id);
  `)
  ensureColumn(dbi, 'novel_auto_strategies', 'product_library_mode', "TEXT NOT NULL DEFAULT 'random'")
  ensureColumn(dbi, 'novel_auto_strategies', 'product_platform_id', "TEXT NOT NULL DEFAULT ''")
  ensureColumn(dbi, 'novel_auto_runs', 'filename', "TEXT NOT NULL DEFAULT ''")
  ensureColumn(dbi, 'novel_auto_books', 'materials_json', "TEXT NOT NULL DEFAULT '[]'")
  ensureColumn(dbi, 'novel_auto_books', 'worker_name', "TEXT NOT NULL DEFAULT ''")
  ensureColumn(dbi, 'novel_auto_books', 'drama_name', "TEXT NOT NULL DEFAULT ''")
  ensureColumn(dbi, 'novel_auto_books', 'material_count', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn(dbi, 'novel_auto_books', 'is_new', 'INTEGER NOT NULL DEFAULT 1')
  ensureColumn(dbi, 'novel_auto_strategies', 'book_concurrency', 'INTEGER NOT NULL DEFAULT 1')
  ensureColumn(dbi, 'novel_auto_strategies', 'source', "TEXT NOT NULL DEFAULT ''")
  ensureColumn(dbi, 'novel_auto_strategies', 'prefer_uploader_id', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn(dbi, 'novel_auto_books', 'uploader_id', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn(dbi, 'novel_auto_books', 'upload_attempt', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn(dbi, 'novel_auto_books', 'upload_lease_ms', 'INTEGER NOT NULL DEFAULT 0')
  dbi.exec(`
    CREATE TABLE IF NOT EXISTS novel_auto_uploaders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL DEFAULT '',
      device_id TEXT NOT NULL DEFAULT '',
      secret TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      capacity INTEGER NOT NULL DEFAULT 1,
      source TEXT NOT NULL DEFAULT '',
      work_dir TEXT NOT NULL DEFAULT '',
      last_seen_ms INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_novel_auto_uploaders_device ON novel_auto_uploaders(device_id);
  `)
  // 旧表的 DEFAULT datetime('now') 写在表结构里，不经过 SQL 改写，插入时会落成 UTC。
  // 新插入若仍是世界时（和 UTC 现在相差两小时以内），补成北京时间。已经是北京时间的不动。
  dbi.exec(`
    CREATE TRIGGER IF NOT EXISTS novel_auto_books_created_beijing
    AFTER INSERT ON novel_auto_books
    WHEN NEW.created_at GLOB '????-??-?? ??:??:??'
     AND datetime(NEW.created_at) <= datetime('now', '+2 hours')
     AND datetime(NEW.created_at) >= datetime('now', '-2 hours')
    BEGIN
      UPDATE novel_auto_books
      SET created_at = datetime(NEW.created_at, '+8 hours')
      WHERE id = NEW.id;
    END;
    CREATE TRIGGER IF NOT EXISTS novel_auto_runs_created_beijing
    AFTER INSERT ON novel_auto_runs
    WHEN NEW.created_at GLOB '????-??-?? ??:??:??'
     AND datetime(NEW.created_at) <= datetime('now', '+2 hours')
     AND datetime(NEW.created_at) >= datetime('now', '-2 hours')
    BEGIN
      UPDATE novel_auto_runs
      SET created_at = datetime(NEW.created_at, '+8 hours')
      WHERE id = NEW.id;
    END;
  `)
}

/** 对话等产品图：按用户隔离的产品库条目（多图 URL 存 JSON 数组） */
function ensureProductLibrarySchema(dbi) {
  try {
    dbi.exec(`
      CREATE TABLE IF NOT EXISTS product_library_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        remark TEXT,
        image_urls TEXT NOT NULL DEFAULT '[]',
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_product_library_user ON product_library_items(user_id);
    `)
  } catch (e) {
    console.error('[db] ensureProductLibrarySchema', e.message)
  }
}

/** AI 应用 · 产品库：个人产品多图，排序在创作日志之上（权限 ai:product-library:list） */
function ensureProductLibraryMenu(dbi) {
  if (dbi.prepare('SELECT 1 FROM menus WHERE component_name = ? LIMIT 1').get('aiProductLibrary')) return
  const aiRow = dbi.prepare(`SELECT id FROM menus WHERE parent_id = 0 AND path = '/ai' LIMIT 1`).get()
  if (!aiRow) return
  const parentId = aiRow.id
  try {
    dbi
      .prepare(`UPDATE menus SET sort = 5 WHERE component_name = 'aiVideoManage' AND parent_id = ?`)
      .run(parentId)
  } catch (e) {
    console.error('[db] ensureProductLibraryMenu bump video-manage sort', e.message)
  }
  const maxRow = dbi.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM menus').get()
  const id = maxRow.m + 1
  const ins = dbi.prepare(`
    INSERT INTO menus (id, parent_id, type, name, path, component_name, icon, sort, permission, status, visible, keep_alive)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  ins.run(id, parentId, 2, '产品库', 'product-library', 'aiProductLibrary', 'Goods', 4, 'ai:product-library:list', 0, 1, 0)
  const ir = dbi.prepare('INSERT OR IGNORE INTO role_menus (role_id, menu_id) VALUES (?, ?)')
  ir.run(1, id)
  try {
    dbi.prepare('INSERT OR REPLACE INTO sqlite_sequence (name, seq) VALUES (?, ?)').run('menus', id)
  } catch (_) {
    /* ignore */
  }
}

/**
 * 侧栏展示「模型管理」（`/ai/video-models`）；历史库曾默认 visible=0。
 * 缺行时补插入并授权超级管理员。
 */
function ensureAiVideoModelMenuInSidebar(dbi) {
  try {
    const row = dbi.prepare(`SELECT id FROM menus WHERE component_name = ?`).get('aiVideoModelManage')
    if (!row) {
      const aiRow = dbi.prepare(`SELECT id FROM menus WHERE parent_id = 0 AND path = '/ai' LIMIT 1`).get()
      if (!aiRow) return
      const parentId = aiRow.id
      const maxRow = dbi.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM menus').get()
      const id = maxRow.m + 1
      const ins = dbi.prepare(`
        INSERT INTO menus (id, parent_id, type, name, path, component_name, icon, sort, permission, status, visible, keep_alive)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      ins.run(id, parentId, 2, '模型商店', 'video-models', 'aiVideoModelManage', 'VideoCamera', 99, 'ai:video-model:list', 0, 1, 0)
      dbi.prepare('INSERT OR IGNORE INTO role_menus (role_id, menu_id) VALUES (1, ?)').run(id)
      try {
        dbi.prepare('INSERT OR REPLACE INTO sqlite_sequence (name, seq) VALUES (?, ?)').run('menus', id)
      } catch (_) {
        /* ignore */
      }
      return
    }
    dbi.prepare(`UPDATE menus SET visible = 1, sort = 99 WHERE component_name = 'aiVideoModelManage'`).run()
  } catch (e) {
    console.error('[db] ensureAiVideoModelMenuInSidebar', e.message)
  }
}

/** 模型商店在上、模型目录在下（sort 越小越靠前） */
function ensureModelMenuOrder(dbi) {
  try {
    dbi.prepare(`UPDATE menus SET sort = 99 WHERE component_name = 'aiVideoModelManage'`).run()
    dbi.prepare(`UPDATE menus SET sort = 100 WHERE component_name = 'aiModelCatalog'`).run()
  } catch (e) {
    console.error('[db] ensureModelMenuOrder', e.message)
  }
}

/** 侧栏「模型目录」菜单 */
function ensureModelCatalogMenu(dbi) {
  try {
    const row = dbi.prepare(`SELECT id FROM menus WHERE component_name = ?`).get('aiModelCatalog')
    if (row) {
      dbi.prepare(`UPDATE menus SET visible = 1, sort = 100 WHERE component_name = 'aiModelCatalog'`).run()
      dbi.prepare(`UPDATE menus SET sort = 99 WHERE component_name = 'aiVideoModelManage'`).run()
      return
    }
    const aiRow = dbi.prepare(`SELECT id FROM menus WHERE parent_id = 0 AND path = '/ai' LIMIT 1`).get()
    if (!aiRow) return
    const parentId = aiRow.id
    const maxRow = dbi.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM menus').get()
    const id = maxRow.m + 1
    const ins = dbi.prepare(`
      INSERT INTO menus (id, parent_id, type, name, path, component_name, icon, sort, permission, status, visible, keep_alive)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    ins.run(
      id,
      parentId,
      2,
      '模型目录',
      'model-catalog',
      'aiModelCatalog',
      'Collection',
      100,
      'ai:model-catalog:list',
      0,
      1,
      0,
    )
    dbi.prepare('INSERT OR IGNORE INTO role_menus (role_id, menu_id) VALUES (1, ?)').run(id)
    try {
      dbi.prepare('INSERT OR REPLACE INTO sqlite_sequence (name, seq) VALUES (?, ?)').run('menus', id)
    } catch (_) {
      /* ignore */
    }
  } catch (e) {
    console.error('[db] ensureModelCatalogMenu', e.message)
  }
}

/**
 * 菜单收敛：创意画布 → 工作流（Studio）；隐藏无实现占位项。
 * 不在此重复覆盖 visible / sort（否则与菜单管理接口互相覆盖）。
 */
function ensureAiStudioPatch(dbi) {
  ensureStudioSchema(dbi)
  try {
    const aiRow = dbi.prepare(`SELECT id FROM menus WHERE parent_id = 0 AND path = '/ai' LIMIT 1`).get()
    const aiParentId = aiRow ? aiRow.id : null
    if (aiParentId != null) {
      const studioExists = dbi
        .prepare(
          `SELECT 1 FROM menus WHERE parent_id = ? AND component_name = 'aiVideoStudio' LIMIT 1`
        )
        .get(aiParentId)
      if (studioExists) {
        const canvasIds = dbi
          .prepare(`SELECT id FROM menus WHERE parent_id = ? AND component_name = 'aiVideoCanvas'`)
          .all(aiParentId)
          .map((r) => r.id)
        for (const cid of canvasIds) {
          dbi.prepare('DELETE FROM role_menus WHERE menu_id = ?').run(cid)
          dbi.prepare('DELETE FROM user_quick_entries WHERE menu_id = ?').run(cid)
          dbi.prepare('DELETE FROM menus WHERE id = ?').run(cid)
        }
      } else {
        dbi
          .prepare(
            `UPDATE menus SET component_name = 'aiVideoStudio', path = 'studio', icon = 'Grid'
             WHERE component_name = 'aiVideoCanvas'`
          )
          .run()
      }
    }
    /* 「模型管理」侧栏可见性由 ensureAiVideoModelMenuInSidebar 维护。 */
    dbi
      .prepare(
        `UPDATE menus SET visible = 0
         WHERE type = 2 AND name IN ('视频生成', '智能体')
           AND (component_name IS NULL OR TRIM(component_name) = '')`
      )
      .run()
    /* 不在此强制 sort：否则菜单管理里改的「显示排序」会在下一次 API 时被改回固定 1/2/3。
       默认顺序仅在 ensureVideoMenus / ensureVideoChatMenu 首次插入时写入。 */
  } catch (e) {
    console.error('[db] ensureAiStudioPatch', e.message)
  }
}

function seedVideoModelsIfEmpty(_dbi) {
  /* 模型商店改由 DMXAPI 同步 + 从目录上架，不再预置示例条目 */
}

/**
 * 合并脏数据：同一父节点下相同 component_name 的多条菜单只保留 id 最小的一条，
 * 并把 role_menus / user_quick_entries / 子菜单 parent_id 迁到保留项上。
 */
function dedupeMenusByComponentName(dbi) {
  try {
    const dups = dbi
      .prepare(
        `SELECT parent_id, component_name, MIN(id) AS keeper_id, COUNT(*) AS c
         FROM menus
         WHERE TRIM(COALESCE(component_name, '')) != ''
         GROUP BY parent_id, component_name
         HAVING c > 1`
      )
      .all()
    if (!dups.length) return
    const rmIns = dbi.prepare('INSERT OR IGNORE INTO role_menus (role_id, menu_id) VALUES (?, ?)')
    const rmDel = dbi.prepare('DELETE FROM role_menus WHERE menu_id = ?')
    const qeDel = dbi.prepare('DELETE FROM user_quick_entries WHERE menu_id = ?')
    const orphans = dbi.prepare('UPDATE menus SET parent_id = ? WHERE parent_id = ?')
    const delMenu = dbi.prepare('DELETE FROM menus WHERE id = ?')
    for (const g of dups) {
      const keeper = g.keeper_id
      const dropRows = dbi
        .prepare(
          `SELECT id FROM menus
           WHERE parent_id = ? AND component_name = ? AND id != ?`
        )
        .all(g.parent_id, g.component_name, keeper)
      for (const { id } of dropRows) {
        const roles = dbi.prepare('SELECT role_id FROM role_menus WHERE menu_id = ?').all(id)
        for (const { role_id } of roles) rmIns.run(role_id, keeper)
        rmDel.run(id)
        qeDel.run(id)
        orphans.run(keeper, id)
        delMenu.run(id)
      }
    }
    console.info('[db] dedupeMenusByComponentName: merged duplicate menu rows by (parent_id, component_name)')
  } catch (e) {
    console.error('[db] dedupeMenusByComponentName', e.message)
  }
}

/** 超级管理员（role_id=1）补齐与当前 menus 表一致的授权，避免迁移/去重后漏配 */
function ensureSuperAdminAllMenuIds(dbi) {
  try {
    const ins = dbi.prepare('INSERT OR IGNORE INTO role_menus (role_id, menu_id) VALUES (1, ?)')
    const ids = dbi.prepare('SELECT id FROM menus').all()
    for (const { id } of ids) ins.run(id)
  } catch (e) {
    console.error('[db] ensureSuperAdminAllMenuIds', e.message)
  }
}

/** 补「工作流」「模型管理」菜单并授权超级管理员 */
function ensureVideoMenus(dbi) {
  const hit = dbi
    .prepare(
      `SELECT 1 FROM menus WHERE component_name IN ('aiVideoCanvas', 'aiVideoStudio') LIMIT 1`
    )
    .get()
  if (hit) return
  const parent = dbi
    .prepare(`SELECT id FROM menus WHERE parent_id = 0 AND (path = '/ai' OR path = 'ai') LIMIT 1`)
    .get()
  const parentRow = parent || dbi.prepare(`SELECT id FROM menus WHERE name = ? AND parent_id = 0 LIMIT 1`).get('AI 应用')
  if (!parentRow) return
  const parentId = parentRow.id
  const maxRow = dbi.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM menus').get()
  const id1 = maxRow.m + 1
  const id2 = maxRow.m + 2
  const ins = dbi.prepare(`
    INSERT INTO menus (id, parent_id, type, name, path, component_name, icon, sort, permission, status, visible, keep_alive)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  ins.run(id1, parentId, 2, '工作流', 'studio', 'aiVideoStudio', 'Grid', 1, 'ai:canvas:access', 0, 1, 0)
  ins.run(id2, parentId, 2, '模型商店', 'video-models', 'aiVideoModelManage', 'VideoCamera', 99, 'ai:video-model:list', 0, 1, 0)
  dbi.prepare(`UPDATE menus SET sort = 2 WHERE component_name = 'aiPromptManage' AND parent_id = ?`).run(parentId)
  const ir = dbi.prepare('INSERT OR IGNORE INTO role_menus (role_id, menu_id) VALUES (?, ?)')
  ir.run(1, id1)
  ir.run(1, id2)
  try {
    dbi.prepare('INSERT OR REPLACE INTO sqlite_sequence (name, seq) VALUES (?, ?)').run('menus', id2)
  } catch (_) {
    /* ignore */
  }
}

function initDb() {
  if (dbInstance) return dbInstance

  const dbPath = getDbPath()
  dbInstance = new Database(dbPath)
  dbInstance.pragma('journal_mode = WAL')
  dbInstance.pragma('synchronous = NORMAL')
  dbInstance.pragma('busy_timeout = 5000')

  dbInstance.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      nickname TEXT,
      avatar TEXT,
      dept_id INTEGER DEFAULT 0,
      status INTEGER DEFAULT 0,
      mobile TEXT,
      email TEXT,
      sex INTEGER DEFAULT 0,
      remark TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS departments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      parent_id INTEGER DEFAULT 0,
      name TEXT NOT NULL,
      sort INTEGER DEFAULT 0,
      leader_user_id INTEGER,
      phone TEXT,
      email TEXT,
      status INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS roles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      code TEXT UNIQUE NOT NULL,
      sort INTEGER DEFAULT 0,
      status INTEGER DEFAULT 0,
      type INTEGER DEFAULT 2,
      remark TEXT,
      data_scope INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS menus (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      parent_id INTEGER DEFAULT 0,
      type INTEGER DEFAULT 1,
      name TEXT NOT NULL,
      path TEXT,
      component_name TEXT,
      icon TEXT,
      sort INTEGER DEFAULT 0,
      permission TEXT,
      status INTEGER DEFAULT 0,
      visible INTEGER DEFAULT 1,
      keep_alive INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS role_menus (
      role_id INTEGER NOT NULL,
      menu_id INTEGER NOT NULL,
      PRIMARY KEY (role_id, menu_id)
    );

    CREATE TABLE IF NOT EXISTS user_roles (
      user_id INTEGER NOT NULL,
      role_id INTEGER NOT NULL,
      PRIMARY KEY (user_id, role_id)
    );

    CREATE TABLE IF NOT EXISTS role_data_scope_depts (
      role_id INTEGER NOT NULL,
      dept_id INTEGER NOT NULL,
      PRIMARY KEY (role_id, dept_id)
    );

    CREATE TABLE IF NOT EXISTS ai_prompts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      scene TEXT,
      content TEXT NOT NULL,
      sort INTEGER DEFAULT 0,
      status INTEGER DEFAULT 0,
      remark TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT
    );
  `)

  applySchemaPatches(dbInstance)

  // 老库迁移
  ensureColumn(dbInstance, 'users', 'dept_id', 'INTEGER DEFAULT 0')
  ensureColumn(dbInstance, 'users', 'status', 'INTEGER DEFAULT 0')
  ensureColumn(dbInstance, 'users', 'mobile', 'TEXT')
  ensureColumn(dbInstance, 'users', 'email', 'TEXT')
  ensureColumn(dbInstance, 'users', 'sex', 'INTEGER DEFAULT 0')
  ensureColumn(dbInstance, 'users', 'remark', 'TEXT')

  const defaultUser = process.env.ADMIN_USERNAME || 'admin'
  const defaultPass = process.env.ADMIN_PASSWORD || 'admin123'

  const hasDept = dbInstance.prepare('SELECT COUNT(*) as c FROM departments').get().c
  if (!hasDept) {
    dbInstance
      .prepare(
        'INSERT INTO departments (id, parent_id, name, sort, status) VALUES (1, 0, ?, 1, 0)'
      )
      .run('万相中台')
    dbInstance.prepare("UPDATE sqlite_sequence SET seq = 1 WHERE name = 'departments'").run()
  }

  const hasRole = dbInstance.prepare('SELECT COUNT(*) as c FROM roles').get().c
  if (!hasRole) {
    dbInstance
      .prepare(
        `INSERT INTO roles (id, name, code, sort, status, type, remark, data_scope)
         VALUES (1, '超级管理员', 'super_admin', 1, 0, 1, '内置', 1)`
      )
      .run()
    dbInstance.prepare("UPDATE sqlite_sequence SET seq = 1 WHERE name = 'roles'").run()
  }

  const hasMenu = dbInstance.prepare('SELECT COUNT(*) as c FROM menus').get().c
  if (!hasMenu) {
    const stmt = dbInstance.prepare(`
      INSERT INTO menus (id, parent_id, type, name, path, component_name, icon, sort, permission, status, visible, keep_alive)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    stmt.run(1, 0, 1, '系统管理', '/manage', '', 'Setting', 1, '', 0, 1, 0)
    stmt.run(2, 1, 2, '菜单管理', 'permission/menu', 'managePermissionMenu', 'Menu', 1, 'system:menu:list', 0, 1, 0)
    stmt.run(3, 1, 2, '角色管理', 'permission/role', 'managePermissionRole', 'UserFilled', 2, 'system:role:list', 0, 1, 0)
    stmt.run(4, 1, 2, '成员管理', 'permission/member', 'managePermissionMember', 'Postcard', 3, 'system:user:list', 0, 1, 0)
    stmt.run(5, 0, 1, 'AI 应用', '/ai', '', 'Cpu', 5, '', 0, 1, 0)
    stmt.run(6, 5, 2, '提示词管理', 'prompts', 'aiPromptManage', 'Document', 1, 'ai:prompt:list', 0, 1, 0)
    dbInstance.prepare("UPDATE sqlite_sequence SET seq = 6 WHERE name = 'menus'").run()

    const mids = [1, 2, 3, 4, 5, 6]
    const ir = dbInstance.prepare('INSERT OR IGNORE INTO role_menus (role_id, menu_id) VALUES (?, ?)')
    for (const mid of mids) ir.run(1, mid)
  }

  let admin = dbInstance.prepare('SELECT id FROM users WHERE username = ?').get(defaultUser)
  if (!admin) {
    const info = dbInstance
      .prepare(
        'INSERT INTO users (username, password_hash, nickname, dept_id, status, mobile, email) VALUES (?, ?, ?, 1, 0, ?, ?)'
      )
      .run(defaultUser, hashPassword(defaultPass), '管理员', '', '')
    admin = { id: info.lastInsertRowid }
  } else {
    dbInstance.prepare('UPDATE users SET dept_id = COALESCE(NULLIF(dept_id, 0), 1) WHERE id = ?').run(admin.id)
  }

  dbInstance.prepare('INSERT OR IGNORE INTO user_roles (user_id, role_id) VALUES (?, 1)').run(admin.id)

  for (const t of ['menus', 'departments', 'roles', 'users']) {
    try {
      const row = dbInstance.prepare(`SELECT MAX(id) as x FROM ${t}`).get()
      const m = row && row.x != null ? row.x : 0
      if (m > 0) {
        dbInstance.prepare('INSERT OR REPLACE INTO sqlite_sequence (name, seq) VALUES (?, ?)').run(t, m)
      }
    } catch (e) {
      /* sqlite_sequence 可能尚未创建 */
    }
  }

  /* 菜单等种子数据写入后再跑一次补丁，保证新库也能挂上视频相关菜单 */
  applySchemaPatches(dbInstance)
  shiftStoredUtcToBeijing(dbInstance)
  shiftNaiveUtcClock(dbInstance, 'time.novel_auto_beijing_v1', [
    ['novel_auto_books', ['created_at', 'updated_at']],
    ['novel_auto_runs', ['created_at', 'updated_at', 'finished_at']],
    ['novel_auto_strategies', ['created_at', 'updated_at', 'next_check_at', 'last_check_at']],
    ['novel_auto_uploaders', ['created_at', 'updated_at']],
  ])
  fixNovelAutoCreatedDefaults(dbInstance)
  installBeijingClock(dbInstance)

  return dbInstance
}

function getDb() {
  if (!dbInstance) initDb()
  return dbInstance
}

function findUserByUsername(username) {
  return getDb().prepare('SELECT * FROM users WHERE username = ?').get(username)
}

function findUserById(id) {
  return getDb()
    .prepare(
      `SELECT u.id, u.username, u.nickname, u.avatar, u.dept_id, u.status, u.mobile, u.email, u.sex, u.remark,
              datetime(u.created_at, 'localtime') as create_time
       FROM users u WHERE u.id = ?`
    )
    .get(id)
}

function updateUserAvatar(id, avatar) {
  const r = getDb().prepare('UPDATE users SET avatar = ? WHERE id = ?').run(avatar, id)
  return r.changes > 0
}

function rowToUser(r) {
  if (!r) return null
  return {
    id: r.id,
    username: r.username,
    nickname: r.nickname || '',
    avatar: r.avatar || '',
    deptId: r.dept_id ?? 0,
    status: r.status ?? 0,
    mobile: r.mobile || '',
    email: r.email || '',
    sex: r.sex ?? 0,
    remark: r.remark || '',
    createTime: r.create_time ? String(r.create_time).replace('T', ' ').slice(0, 19) : '',
  }
}

function rowToMenu(r) {
  if (!r) return null
  return {
    id: r.id,
    parentId: r.parent_id,
    type: r.type,
    name: r.name,
    path: r.path || '',
    componentName: r.component_name || '',
    icon: r.icon || '',
    sort: r.sort ?? 0,
    permission: r.permission || '',
    status: r.status ?? 0,
    visible: r.visible === 1,
    keepAlive: r.keep_alive === 1,
  }
}

function rowToDept(r) {
  if (!r) return null
  return {
    id: r.id,
    parentId: r.parent_id,
    name: r.name,
    sort: r.sort ?? 0,
    leaderUserId: r.leader_user_id,
    leaderUserName: r.leader_user_name || '',
    phone: r.phone || '',
    email: r.email || '',
    status: r.status ?? 0,
    createTime: r.create_time ? String(r.create_time).replace('T', ' ').slice(0, 19) : '',
  }
}

function roleRow(r) {
  if (!r) return null
  return {
    id: r.id,
    name: r.name,
    code: r.code,
    sort: r.sort ?? 0,
    status: r.status ?? 0,
    type: r.type ?? 2,
    remark: r.remark || '',
    dataScope: r.data_scope ?? 1,
    createTime: r.create_time ? String(r.create_time).replace('T', ' ').slice(0, 19) : '',
  }
}

/**
 * 启动对账：进程重启后，内存里的抖音解析后台任务已丢失，
 * 把 DB 中残留的 processing/pending 行统一判失败，避免永远卡在「解析中」。
 */
function reconcileDouyinProcessingOnBoot() {
  try {
    const dbi = getDb()
    const r = dbi
      .prepare(
        `UPDATE douyin_parse_logs
         SET status = 'failed', error_message = '服务重启，任务已中断，请重新获取', updated_at = datetime('now')
         WHERE status IN ('processing', 'pending')`,
      )
      .run()
    if (r.changes > 0) {
      console.info(`[db] 抖音解析启动对账：${r.changes} 条「解析中」任务因重启判失败`)
    }
  } catch (e) {
    console.warn('[db] reconcileDouyinProcessingOnBoot skipped:', e && e.message)
  }
}

/** 启动时清掉超过 3 天仍「生成中」的视频任务，避免对已失效远端 task 死循环拉取 */
function reconcileStaleVideoJobsOnBoot() {
  try {
    const dbi = getDb()
    const stale = dbi
      .prepare(
        `SELECT id FROM video_jobs
         WHERE status IN ('pending', 'processing')
           AND datetime(COALESCE(created_at, updated_at)) < datetime('now', '-3 days')`,
      )
      .all()
    if (!stale.length) return
    const msg = '任务已超时或远端已失效，已自动结束'
    const upd = dbi.prepare(
      `UPDATE video_jobs SET status = 'failed', error_message = ?, updated_at = datetime('now') WHERE id = ?`,
    )
    const updMsg = dbi.prepare(
      `UPDATE video_chat_messages SET status = 'failed', error_message = ?
       WHERE video_job_id = ? AND status IN ('pending', 'processing')`,
    )
    const tx = dbi.transaction((rows) => {
      for (const row of rows) {
        upd.run(msg, row.id)
        updMsg.run(msg, row.id)
      }
    })
    tx(stale)
    console.info(`[db] 视频任务启动对账：${stale.length} 条超过 3 天的「生成中」任务已判失败`)
  } catch (e) {
    console.warn('[db] reconcileStaleVideoJobsOnBoot skipped:', e && e.message)
  }
}

module.exports = {
  initDb,
  getDb,
  hashPassword,
  findUserByUsername,
  findUserById,
  updateUserAvatar,
  rowToUser,
  rowToMenu,
  rowToDept,
  roleRow,
  getAppSetting,
  setAppSetting,
  reconcileDouyinProcessingOnBoot,
  reconcileStaleVideoJobsOnBoot,
}
