process.env.TZ = "Asia/Shanghai"

/**
 * 强制对外网络走 IPv4，必须在任何网络请求之前执行。
 * 线上服务器无可用的全局 IPv6，但 Node/undici 默认会尝试 IPv6/AAAA，
 * 导致对外 fetch（抖音解析、大模型等）偶发卡到超时（~10s）再失败（表现为“时好时坏”）。
 * 双管齐下：① DNS 结果优先 IPv4；② 关闭 Happy-Eyeballs 的并行 IPv6 尝试，
 * 让连接只落在 IPv4 上，从根上杜绝偶发的 IPv6 卡顿。写在代码里最保险，随部署生效。
 */
try {
  require("node:dns").setDefaultResultOrder("ipv4first")
} catch (_) {
  /* 老版本 Node 不支持 setDefaultResultOrder 则忽略 */
}
try {
  // Node 18.20+/20.13+ 支持；关闭后连接只用 DNS 返回的首个地址（配合上面的 ipv4first 即 IPv4）
  require("node:net").setDefaultAutoSelectFamily(false)
} catch (_) {
  /* 不支持则忽略，仍有 ipv4first 兜底 */
}

const path = require("path")
const fs = require("fs")

/** 本地可从 backend/.env 加载；已有环境变量不会被覆盖（dotenv 默认行为） */
require("dotenv").config({ path: path.join(__dirname, ".env") })
const http = require("http")
const express = require("express")
const db = require("./db")
const apiRouter = require("./routes")

const HOST = process.env.HOST || "0.0.0.0"
const isProd = process.env.NODE_ENV === "production"
const DEV_PORT_FILE = path.join(__dirname, ".dev-port")

/** 是否显式指定端口（此时占用则直接失败，不自增） */
const rawPort = process.env.PORT
const hasExplicitPort = rawPort !== undefined && rawPort !== "" && !Number.isNaN(Number(rawPort))

db.initDb()
db.reconcileDouyinProcessingOnBoot()
db.reconcileStaleVideoJobsOnBoot()
require("./services/novelAutoService").start()

const app = express()
app.disable("x-powered-by")
// JSON 接口不要 ETag。Chrome 对 304/校验异常时可能把 XHR 一直停在 Pending，登录后拉权限会卡死
app.set("etag", false)
// 置于 Nginx 后时启用：export TRUST_PROXY=1，以便 req.ip / 限流等识别真实客户端
if (process.env.TRUST_PROXY === "1") {
  app.set("trust proxy", 1)
}
app.use(express.json({ limit: "2mb" }))

app.use("/admin-api", apiRouter)

if (isProd) {
  const distPath = path.join(__dirname, "..", "frontend", "dist")
  if (fs.existsSync(distPath)) {
    app.use(express.static(distPath, { index: false }))
    app.get("*", (req, res, next) => {
      if (req.path.startsWith("/admin-api")) return next()
      res.sendFile(path.join(distPath, "index.html"))
    })
  } else {
    console.warn("[wan-ai] dist 目录不存在，请先执行 npm run build:prod")
  }
}

function writeDevPort(port) {
  if (isProd) return
  try {
    fs.writeFileSync(DEV_PORT_FILE, String(port), "utf8")
  } catch (e) {
    console.warn("[wan-ai] 无法写入 .dev-port，Vite 代理可能仍指向默认端口：", e.message)
  }
}

function removeDevPortFile() {
  if (isProd) return
  try {
    fs.unlinkSync(DEV_PORT_FILE)
  } catch (_) {
    /* 无文件 */
  }
}

const server = http.createServer(app)
// 默认 5 分钟会截断大视频原文件转发。与 Nginx proxy_read_timeout 对齐。
server.requestTimeout = 600000

/** 日志里展示本机可访问地址（绑定 0.0.0.0 / :: 时监听范围不变，仅便于终端点开） */
function listeningUrlHostForLog() {
  if (HOST === "0.0.0.0" || HOST === "::") return "127.0.0.1"
  return HOST
}

server.on("listening", () => {
  const addr = server.address()
  const port = typeof addr === "object" && addr ? addr.port : null
  if (port != null) {
    writeDevPort(port)
    console.log(
      `[wan-ai] server listening on http://${listeningUrlHostForLog()}:${port} (${isProd ? "production" : "development"})`,
    )
    try {
      require("./services/oceanengineAuth").startTokenRefresh()
    } catch (e) {
      console.warn("[wan-ai] 巨量 token 续期未启动:", e.message)
    }
    if (!isProd) {
      if (!hasExplicitPort && port !== 3000) {
        console.warn(
          `[wan-ai] 提示：3000 已被占用，已改用 ${port}。Vite dev 会读取 backend/.dev-port 代理到该端口。`,
        )
      }
      console.log(
        "[wan-ai] API · 快捷入口: GET/PUT /admin-api/system/quick-entries（与 /admin-api/system/workbench/quick-entries）",
      )
      try {
        const tos = require("./services/tosClient")
        if (tos.isConfigured()) {
          const c = tos.getConfig()
          console.log(
            `[wan-ai] TOS 生效参数: bucket=${c.bucket || "(空)"} region=${c.region || "(空)"} endpoint=${c.endpoint || "(空)"}`,
          )
          console.log("[wan-ai] 若上传报 bucket 不存在，请在 backend 目录执行: npm run tos:check")
        } else {
          console.warn("[wan-ai] TOS 未配置完整，上传接口将返回 503")
        }
      } catch (e) {
        console.warn("[wan-ai] TOS 配置检查:", e.message)
      }
    }
  }
})

server.on("listening", () => {
  try {
    require("./services/oceanengineLaunch").resumeInterrupted()
  } catch (e) {
    console.error("[oceanengine] launch resume", e.message)
  }
})

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    const p = server.__wanTryPort
    if (!isProd && !hasExplicitPort && typeof p === "number" && p < 3009) {
      const next = p + 1
      console.warn(`[wan-ai] 端口 ${p} 已被占用，尝试 ${next} …`)
      server.__wanTryPort = next
      server.listen(next, HOST)
      return
    }
    console.error(`[wan-ai] 端口 ${p ?? "?"} 已被占用（EADDRINUSE）。`)
    if (!hasExplicitPort && !isProd) {
      console.error("[wan-ai] 已尝试 3000–3009 仍不可用，请手动结束占用进程。")
    }
    console.error("[wan-ai] Windows 排查: netstat -ano | findstr :3000  再 taskkill /PID <pid> /F")
    console.error("[wan-ai] 或指定端口: cross-env PORT=3010 npm run server:dev（并配置前端直连该端口）")
    removeDevPortFile()
    process.exit(1)
    return
  }
  console.error("[wan-ai] 服务启动失败:", err)
  removeDevPortFile()
  process.exit(1)
})

if (hasExplicitPort) {
  const p = Number(rawPort)
  server.__wanTryPort = p
  server.listen(p, HOST)
} else if (isProd) {
  const p = Number(process.env.PORT) || 3000
  server.__wanTryPort = p
  server.listen(p, HOST)
} else {
  server.__wanTryPort = 3000
  server.listen(3000, HOST)
}

function shutdown() {
  removeDevPortFile()
  server.close(() => process.exit(0))
}
process.on("SIGINT", shutdown)
process.on("SIGTERM", shutdown)
