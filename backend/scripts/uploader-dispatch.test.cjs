/**
 * 上传器派活烟测。包在事务里，结束回滚，不改现有数据。
 * 运行：node scripts/uploader-dispatch.test.cjs
 */
const assert = require('assert')
const db = require('../db')

db.initDb()
const auto = require('../services/novelAutoService')
const d = db.getDb()

function bookRow(id) {
  return d.prepare('SELECT * FROM novel_auto_books WHERE id = ?').get(id)
}

function insertBook(runId, externalId) {
  const info = d
    .prepare(
      `INSERT INTO novel_auto_books (
         run_id, source, book_name, external_book_id, step, status, message, materials_json, updated_at
       ) VALUES (?, 'dianzhong', ?, ?, 'upload', 'waiting', '', '["https://example.com/a.mp4"]', datetime('now'))`,
    )
    .run(runId, `书${externalId}`, externalId)
  return Number(info.lastInsertRowid)
}

d.exec('BEGIN IMMEDIATE')
try {
  d.prepare(`UPDATE novel_auto_books SET status = 'stopped' WHERE step = 'upload' AND status IN ('waiting', 'running')`).run()
  const first = auto.saveUploader({
    name: '点众这台',
    enabled: true,
    capacity: 1,
    source: 'dianzhong',
  })
  assert.ok(!first.error, first.error)
  assert.ok(String(first.deviceId).startsWith('up'))
  assert.ok(first.secret && first.secret.length >= 16)
  assert.strictEqual(auto.uploaderByDevice(first.deviceId).secret, first.secret)
  assert.strictEqual(auto.uploaderByDevice('missing'), null)

  const run = d
    .prepare(`INSERT INTO novel_auto_runs (strategy_id, source, status, message, updated_at) VALUES (0, 'dianzhong', 'running', 't', datetime('now'))`)
    .run()
  const runId = Number(run.lastInsertRowid)
  const bookA = insertBook(runId, 'a')
  const bookB = insertBook(runId, 'b')

  const beat = auto.heartbeatUploader(auto.uploaderByDevice(first.deviceId))
  assert.strictEqual(beat.uploader.online, true)
  assert.strictEqual(beat.uploader.secret, undefined)
  assert.strictEqual(beat.jobs.length, 1)
  assert.strictEqual(beat.jobs[0].workDir, undefined)
  assert.strictEqual(beat.jobs[0].onlyNew, true)
  assert.deepStrictEqual(beat.jobs[0].materials, ['https://example.com/a.mp4'])
  const held = beat.jobs[0].id
  const other = held === bookA ? bookB : bookA
  assert.strictEqual(bookRow(other).message, '上传器都在忙')

  const fanqie = auto.saveUploader({
    name: '番茄那台',
    enabled: true,
    capacity: 1,
    source: 'fanqie',
  })
  const fanqieBeat = auto.heartbeatUploader(auto.uploaderByDevice(fanqie.deviceId))
  assert.strictEqual(fanqieBeat.jobs.length, 0)
  assert.strictEqual(bookRow(other).uploader_id, 0)

  const second = auto.saveUploader({
    name: '点众另一台',
    enabled: true,
    capacity: 1,
    source: 'dianzhong',
  })
  const secondBeat = auto.heartbeatUploader(auto.uploaderByDevice(second.deviceId))
  assert.strictEqual(secondBeat.jobs.length, 1)
  assert.strictEqual(secondBeat.jobs[0].id, other)

  const claimed = auto.claimUploads(auto.uploaderByDevice(first.deviceId), [held, other])
  assert.deepStrictEqual(claimed.claimed, [held])
  assert.strictEqual(bookRow(held).status, 'running')

  const progress = auto.reportUpload(auto.uploaderByDevice(first.deviceId), {
    id: held,
    status: 'running',
    ok: 1,
    fail: 0,
    total: 3,
  })
  assert.ok(!progress.error, progress.error)
  assert.ok(Number(bookRow(held).upload_lease_ms) > Date.now())

  const wrong = auto.reportUpload(auto.uploaderByDevice(second.deviceId), { id: held, status: 'running', ok: 1, total: 3 })
  assert.strictEqual(wrong.error, '这本书没有分给这台上传器')

  d.prepare('UPDATE novel_auto_books SET upload_lease_ms = 1 WHERE id = ?').run(held)
  const expired = auto.heartbeatUploader(auto.uploaderByDevice(first.deviceId))
  const again = expired.jobs.find((job) => job.id === held)
  assert.ok(again, '收回后还有空位，应该补回这本')
  assert.strictEqual(again.status, 'waiting')
  assert.strictEqual(again.attempt, 1)

  auto.claimUploads(auto.uploaderByDevice(first.deviceId), [held])
  const moved = auto.reportUpload(auto.uploaderByDevice(first.deviceId), {
    id: held,
    status: 'failed',
    retryable: true,
    ok: 1,
    fail: 0,
    total: 3,
    message: '磁盘满了',
  })
  assert.ok(!moved.error, moved.error)
  assert.notStrictEqual(Number(bookRow(held).uploader_id), first.id)

  const reset = auto.resetUploaderSecret(first.id)
  assert.notStrictEqual(reset.secret, first.secret)
  assert.strictEqual(auto.uploaderByDevice(first.deviceId).secret, reset.secret)

  const strategy = auto.saveStrategy({
    name: '派活测试策略',
    source: 'dianzhong',
    enabled: false,
    preferUploaderId: second.id,
    linkPerMinute: 30,
    bookConcurrency: 1,
  })
  assert.ok(!strategy.error, strategy.error)
  assert.strictEqual(strategy.preferUploaderId, second.id)

  auto.heartbeatUploader(auto.uploaderByDevice(first.deviceId))
  const paused = auto.heartbeatUploader(auto.uploaderByDevice(first.deviceId), { auto: false })
  assert.strictEqual(paused.uploader.online, false)
  assert.deepStrictEqual(paused.jobs, [])
  assert.strictEqual(Number(auto.uploaderByDevice(first.deviceId).last_seen_ms) || 0, 0)
  const resumed = auto.heartbeatUploader(auto.uploaderByDevice(first.deviceId), {})
  assert.strictEqual(resumed.uploader.online, true)
  const offline = auto.pauseUploader(auto.uploaderByDevice(first.deviceId))
  assert.strictEqual(offline.uploader.online, false)
  const bookC = insertBook(runId, 'c')
  d.prepare(`UPDATE novel_auto_books SET uploader_id = ?, status = 'running', step = 'upload', worker_name = ? WHERE id = ?`).run(first.id, first.name, bookC)
  const stoppedBook = auto.stopBook(bookC)
  assert.strictEqual(stoppedBook.status, 'stopped')
  assert.strictEqual(Number(bookRow(bookC).uploader_id), 0)
  const rejected = auto.reportUpload(auto.uploaderByDevice(first.deviceId), { id: bookC, status: 'running', ok: 2, total: 3 })
  assert.strictEqual(rejected.error, '这本书没有分给这台上传器')
  const afterStop = auto.heartbeatUploader(auto.uploaderByDevice(first.deviceId))
  assert.ok(afterStop.stopped.includes(bookC))
  assert.ok(!afterStop.jobs.some((job) => job.id === bookC))

  const open = auto.saveUploader({ name: '不限这台', enabled: true, capacity: 1 })
  assert.strictEqual(open.source, '')
  assert.strictEqual(open.copyright, '不限')
  assert.strictEqual(open.workDir, undefined)

  console.log('uploader dispatch ok')
} catch (error) {
  console.error(error)
  process.exitCode = 1
} finally {
  d.exec('ROLLBACK')
}
