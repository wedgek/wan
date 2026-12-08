/**
 * 新书自动任务：拉书、策略配置、任务列表，以及给下载器的领取接口。
 */
const express = require('express')
const multer = require('multer')
const { requireAuth } = require('./auth')
const { ok, fail } = require('../utils/response')
const auto = require('../services/novelAutoService')

function decodeUploadName(name) {
  const raw = String(name || '').trim()
  if (!raw) return 'sheet.xlsx'
  try {
    const utf8 = Buffer.from(raw, 'latin1').toString('utf8')
    if (/[\u4e00-\u9fff]/.test(utf8)) return utf8
  } catch (_) {
    /* keep original */
  }
  return raw
}

const router = express.Router()
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024, files: 1 },
}).single('file')

function agentOrUser(req, res, next) {
  const header = String(req.headers['x-novel-auto-token'] || '').trim()
  const bearer = String(req.headers.authorization || '')
  const token = header || (bearer.startsWith('Bearer ') ? bearer.slice(7).trim() : '')
  if (token && token === auto.agentToken()) {
    req.userId = 1
    req.agent = true
    return next()
  }
  return requireAuth(req, res, next)
}

function requireUploader(req, res, next) {
  const deviceId = String(
    req.headers['x-uploader-id'] || req.query.deviceId || (req.body && req.body.deviceId) || '',
  ).trim()
  const secret = String(
    req.headers['x-uploader-secret'] || req.query.secret || (req.body && req.body.secret) || '',
  ).trim()
  const row = deviceId ? auto.uploaderByDevice(deviceId) : null
  if (!row || !secret || secret !== row.secret) return res.json(fail(401, '上传器编号或密钥不对'))
  req.uploader = row
  next()
}

router.get('/options', requireAuth, (req, res) => {
  try {
    res.json(ok(auto.options()))
  } catch (e) {
    console.error('[novel-auto] options', e.message)
    res.json(fail(500, '读取自动任务失败'))
  }
})

router.get('/strategies', requireAuth, (req, res) => {
  try {
    res.json(ok(auto.listStrategies()))
  } catch (e) {
    console.error('[novel-auto] strategies', e.message)
    res.json(fail(500, '读取策略失败'))
  }
})

router.post('/strategies', requireAuth, (req, res) => {
  try {
    const saved = auto.saveStrategy(req.body || {})
    if (saved.error) return res.json(fail(400, saved.error))
    res.json(ok(saved))
  } catch (e) {
    console.error('[novel-auto] strategy create', e.message)
    res.json(fail(500, '保存策略失败'))
  }
})

router.post('/strategies/:id', requireAuth, (req, res) => {
  try {
    const saved = auto.saveStrategy(req.body || {}, req.params.id)
    if (saved.error) return res.json(fail(400, saved.error))
    res.json(ok(saved))
  } catch (e) {
    console.error('[novel-auto] strategy update', e.message)
    res.json(fail(500, '保存策略失败'))
  }
})

router.post('/strategies/:id/delete', requireAuth, (req, res) => {
  try {
    const result = auto.removeStrategy(req.params.id)
    if (result.error) return res.json(fail(400, result.error))
    res.json(ok(result))
  } catch (e) {
    console.error('[novel-auto] strategy delete', e.message)
    res.json(fail(500, '删除策略失败'))
  }
})

router.post('/strategies/:id/check', requireAuth, (req, res) => {
  try {
    const result = auto.checkStrategy(req.params.id, req.userId, req.body && req.body.source)
    if (result.error) return res.json(fail(400, result.error))
    res.json(ok(result))
  } catch (e) {
    console.error('[novel-auto] check', e.message)
    res.json(fail(500, '检查表格失败'))
  }
})

router.post('/preview', requireAuth, (req, res) => {
  upload(req, res, (err) => {
    if (err) return res.json(fail(400, '表格上传失败'))
    try {
      const file = req.file
      if (!file || !file.buffer) return res.json(fail(400, '请上传 xlsx 表格'))
      const result = auto.previewSheet({
        source: (req.body && req.body.source) || req.query.source,
        buffer: file.buffer,
      })
      if (result.error) return res.json(fail(400, result.error))
      res.json(ok(result))
    } catch (e) {
      console.error('[novel-auto] preview', e.message)
      res.json(fail(500, '读取表格失败'))
    }
  })
})

router.get('/books', requireAuth, (req, res) => {
  try {
    res.json(ok(auto.listBooks(req.query)))
  } catch (e) {
    console.error('[novel-auto] books', e.message)
    res.json(fail(500, '读取书单失败'))
  }
})

router.post('/books', requireAuth, (req, res) => {
  try {
    const result = auto.addPendingBooks(req.body || {}, req.userId)
    if (result.error) return res.json(fail(400, result.error))
    res.json(ok(result))
  } catch (e) {
    console.error('[novel-auto] books add', e.message)
    res.json(fail(500, '加入书单失败'))
  }
})

router.post('/pending/start', requireAuth, (req, res) => {
  try {
    const result = auto.startPending(req.body || {})
    if (result.error) return res.json(fail(400, result.error))
    res.json(ok(result))
  } catch (e) {
    console.error('[novel-auto] pending start', e.message)
    res.json(fail(500, '开始执行失败'))
  }
})

router.post('/active-strategy', requireAuth, (req, res) => {
  try {
    const body = req.body || {}
    const result = auto.setActiveStrategy(body.source, body.strategyId)
    if (result.error) return res.json(fail(400, result.error))
    res.json(ok(result))
  } catch (e) {
    console.error('[novel-auto] active strategy', e.message)
    res.json(fail(500, '设置执行策略失败'))
  }
})

router.post('/strategies/:id/start', requireAuth, (req, res) => {
  try {
    const result = auto.startPending({ strategyId: req.params.id })
    if (result.error) return res.json(fail(400, result.error))
    res.json(ok(result))
  } catch (e) {
    console.error('[novel-auto] strategy start', e.message)
    res.json(fail(500, '开始执行失败'))
  }
})

router.post('/books/:id/start', requireAuth, (req, res) => {
  try {
    const result = auto.startBook(req.params.id, req.body && req.body.strategyId)
    if (result.error) return res.json(fail(400, result.error))
    res.json(ok(result))
  } catch (e) {
    console.error('[novel-auto] book start', e.message)
    res.json(fail(500, '开始失败'))
  }
})

router.post('/books/stop', requireAuth, (req, res) => {
  try {
    const result = auto.stopSource((req.body && req.body.source) || req.query.source)
    res.json(ok(result))
  } catch (e) {
    console.error('[novel-auto] books stop', e.message)
    res.json(fail(500, '停止失败'))
  }
})

router.post('/books/stop-batch', requireAuth, (req, res) => {
  try {
    const result = auto.stopBooks((req.body && req.body.ids) || [])
    if (result.error) return res.json(fail(400, result.error))
    res.json(ok(result))
  } catch (e) {
    console.error('[novel-auto] books stop batch', e.message)
    res.json(fail(500, '停止失败'))
  }
})

router.post('/books/delete-batch', requireAuth, (req, res) => {
  try {
    const result = auto.deleteBooks((req.body && req.body.ids) || [])
    if (result.error) return res.json(fail(400, result.error))
    res.json(ok(result))
  } catch (e) {
    console.error('[novel-auto] books delete batch', e.message)
    res.json(fail(500, '删除失败'))
  }
})

router.post('/books/retry-batch', requireAuth, (req, res) => {
  try {
    const result = auto.retryBooks((req.body && req.body.ids) || [])
    if (result.error) return res.json(fail(400, result.error))
    res.json(ok(result))
  } catch (e) {
    console.error('[novel-auto] books retry batch', e.message)
    res.json(fail(500, '重试失败'))
  }
})

router.post('/books/:id/stop', requireAuth, (req, res) => {
  try {
    const result = auto.stopBook(req.params.id)
    if (result.error) return res.json(fail(400, result.error))
    res.json(ok(result))
  } catch (e) {
    console.error('[novel-auto] book stop', e.message)
    res.json(fail(500, '停止失败'))
  }
})

router.post('/books/:id/remove', requireAuth, (req, res) => {
  try {
    const result = auto.removePendingBook(req.params.id)
    if (result.error) return res.json(fail(400, result.error))
    res.json(ok(result))
  } catch (e) {
    console.error('[novel-auto] book remove', e.message)
    res.json(fail(500, '移出失败'))
  }
})

router.post('/agent/books', agentOrUser, (req, res) => {
  try {
    const result = auto.addPendingBooks(req.body || {}, req.userId || 1)
    if (result.error) return res.json(fail(400, result.error))
    res.json(ok(result))
  } catch (e) {
    console.error('[novel-auto] agent books', e.message)
    res.json(fail(500, '推入书单失败'))
  }
})

router.post('/intake', requireAuth, (req, res) => {
  upload(req, res, (err) => {
    if (err) return res.json(fail(400, '表格上传失败'))
    try {
      const file = req.file
      if (!file || !file.buffer) return res.json(fail(400, '请上传 xlsx 表格'))
      const result = auto.intakeSheet(
        {
          source: (req.body && req.body.source) || req.query.source,
          strategyId: (req.body && req.body.strategyId) || req.query.strategyId,
          filename: decodeUploadName(file.originalname),
          buffer: file.buffer,
        },
        req.userId,
      )
      if (result.error) return res.json(fail(400, result.error))
      res.json(ok(result))
    } catch (e) {
      console.error('[novel-auto] intake', e.message)
      res.json(fail(500, '拉书失败'))
    }
  })
})

router.get('/runs', requireAuth, (req, res) => {
  try {
    res.json(ok(auto.listRuns(req.query)))
  } catch (e) {
    console.error('[novel-auto] runs', e.message)
    res.json(fail(500, '读取任务失败'))
  }
})

router.get('/runs/:id', requireAuth, (req, res) => {
  try {
    const detail = auto.runDetail(req.params.id)
    if (!detail) return res.json(fail(404, '任务不存在'))
    res.json(ok(detail))
  } catch (e) {
    console.error('[novel-auto] run', e.message)
    res.json(fail(500, '读取任务失败'))
  }
})

router.post('/runs', requireAuth, (req, res) => {
  try {
    const result = auto.startRun(req.body || {}, req.userId)
    if (result.error) return res.json(fail(400, result.error))
    res.json(ok(result))
  } catch (e) {
    console.error('[novel-auto] run create', e.message)
    res.json(fail(500, '创建任务失败'))
  }
})

router.post('/runs/:id/stop', requireAuth, (req, res) => {
  try {
    const result = auto.stopRun(req.params.id)
    if (result.error) return res.json(fail(400, result.error))
    res.json(ok(result))
  } catch (e) {
    console.error('[novel-auto] stop', e.message)
    res.json(fail(500, '停止任务失败'))
  }
})

router.post('/books/:id/retry', requireAuth, (req, res) => {
  try {
    const result = auto.retryBook(req.params.id)
    if (result.error) return res.json(fail(400, result.error))
    res.json(ok(result))
  } catch (e) {
    console.error('[novel-auto] retry', e.message)
    res.json(fail(500, '重试失败'))
  }
})

router.get('/uploaders', requireAuth, (req, res) => {
  try {
    res.json(ok(auto.listUploaders()))
  } catch (e) {
    console.error('[novel-auto] uploaders', e.message)
    res.json(fail(500, '读取上传器失败'))
  }
})

router.post('/uploaders', requireAuth, (req, res) => {
  try {
    const saved = auto.saveUploader(req.body || {})
    if (saved.error) return res.json(fail(400, saved.error))
    res.json(ok(saved))
  } catch (e) {
    console.error('[novel-auto] uploader create', e.message)
    res.json(fail(500, '添加上传器失败'))
  }
})

router.post('/uploaders/:id', requireAuth, (req, res) => {
  try {
    const saved = auto.saveUploader(req.body || {}, req.params.id)
    if (saved.error) return res.json(fail(400, saved.error))
    res.json(ok(saved))
  } catch (e) {
    console.error('[novel-auto] uploader update', e.message)
    res.json(fail(500, '保存上传器失败'))
  }
})

router.post('/uploaders/:id/reset-secret', requireAuth, (req, res) => {
  try {
    const saved = auto.resetUploaderSecret(req.params.id)
    if (saved.error) return res.json(fail(400, saved.error))
    res.json(ok(saved))
  } catch (e) {
    console.error('[novel-auto] uploader secret', e.message)
    res.json(fail(500, '重置密钥失败'))
  }
})

router.post('/uploaders/:id/delete', requireAuth, (req, res) => {
  try {
    const result = auto.removeUploader(req.params.id)
    if (result.error) return res.json(fail(400, result.error))
    res.json(ok(result))
  } catch (e) {
    console.error('[novel-auto] uploader delete', e.message)
    res.json(fail(500, '删除上传器失败'))
  }
})

router.post('/agent/heartbeat', requireUploader, (req, res) => {
  try {
    res.json(ok(auto.heartbeatUploader(req.uploader, req.body || {})))
  } catch (e) {
    console.error('[novel-auto] heartbeat', e.message)
    res.json(fail(500, '心跳失败'))
  }
})

router.post('/agent/offline', requireUploader, (req, res) => {
  try {
    res.json(ok(auto.pauseUploader(req.uploader)))
  } catch (e) {
    console.error('[novel-auto] offline', e.message)
    res.json(fail(500, '下线失败'))
  }
})

router.get('/agent/uploads', requireUploader, (req, res) => {
  try {
    const feed = auto.pendingUploads(req.uploader)
    res.json(ok({ jobs: feed.jobs || [], stopped: feed.stopped || [] }))
  } catch (e) {
    console.error('[novel-auto] uploads', e.message)
    res.json(fail(500, '读取上传任务失败'))
  }
})

router.post('/agent/uploads/claim', requireUploader, (req, res) => {
  try {
    res.json(ok(auto.claimUploads(req.uploader, (req.body && req.body.ids) || [])))
  } catch (e) {
    console.error('[novel-auto] claim', e.message)
    res.json(fail(500, '领取上传任务失败'))
  }
})

router.post('/agent/uploads/report', requireUploader, (req, res) => {
  try {
    const result = auto.reportUpload(req.uploader, req.body || {})
    if (result.error) return res.json(fail(400, result.error))
    res.json(ok(result))
  } catch (e) {
    console.error('[novel-auto] report', e.message)
    res.json(fail(500, '回报上传结果失败'))
  }
})

module.exports = router
