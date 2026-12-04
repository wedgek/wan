<template>
  <div class="page-container novel-page has-toolbar has-copyright-tabs novel-auto-tasks">
    <el-tabs v-model="source" class="copyright-tabs">
      <el-tab-pane name="dianzhong" label="点众" />
      <el-tab-pane name="fanqie" label="番茄" />
    </el-tabs>

    <div class="page-table-header">
      <div class="page-table-header-left">
        <el-button type="primary" :icon="$icons.Upload" @click="openPull">拉书</el-button>
        <el-button type="danger" plain :disabled="!counts.doing" :loading="stopping" @click="stopAll">停止</el-button>
        <el-select
          :model-value="activeId || undefined"
          class="filter-select"
          placeholder="选择执行策略"
          @change="saveActive"
        >
          <el-option v-for="item in sideStrategies" :key="item.id" :label="item.name" :value="item.id" />
        </el-select>
      </div>
      <div class="page-table-header-actions">
        <el-button :disabled="!agentToken" @click="copyToken">复制令牌</el-button>
        <el-button :icon="$icons.Refresh" :loading="loading" @click="refreshPage">刷新</el-button>
      </div>
    </div>

    <div class="page-table-box table-wrap">
      <el-table :data="books" v-loading="loading" border height="100%" :header-cell-style="{ 'text-align': 'center' }">
        <el-table-column label="进入时间" width="170" align="center">
          <template #default="{ row }">{{ row.createTime || "" }}</template>
        </el-table-column>
        <el-table-column label="书籍名称" min-width="200" show-overflow-tooltip>
          <template #default="{ row }">
            <span>{{ row.bookName }}</span>
            <el-tag v-if="row.isNew" class="name-tag" size="small" type="success">新书</el-tag>
          </template>
        </el-table-column>
        <el-table-column prop="externalBookId" label="书籍 ID" width="140" align="center" />
        <el-table-column prop="dramaName" label="对应漫剧" min-width="160" show-overflow-tooltip />
        <el-table-column prop="materialCount" label="爆款素材" width="100" align="center" />
        <el-table-column label="执行状态" width="100" align="center">
          <template #default="{ row }">
            <el-tag :type="phaseTag(row.phase)" size="small">{{ phaseLabel(row.phase) }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="策略" width="120" show-overflow-tooltip>
          <template #default="{ row }">{{ row.strategyName || "未分配" }}</template>
        </el-table-column>
        <el-table-column label="进度" min-width="180">
          <template #default="{ row }">
            <div class="progress-cell">
              <el-progress :percentage="progressOf(row).percent" :stroke-width="6" :show-text="false" :status="progressStatus(row)" />
              <span>{{ progressOf(row).text }}</span>
            </div>
          </template>
        </el-table-column>
        <el-table-column prop="message" label="说明" min-width="220" show-overflow-tooltip />
        <el-table-column label="操作" width="150" align="center" fixed="right">
          <template #default="{ row }">
            <el-button v-if="row.phase === 'pending'" link type="primary" @click="startRow(row)">开始</el-button>
            <el-button v-if="row.phase === 'queued' || row.phase === 'doing'" link type="danger" @click="stopRow(row)">停止</el-button>
            <el-button v-if="row.launchTaskId" link type="primary" @click="openRecord(row)">记录</el-button>
            <el-button v-if="row.phase === 'pending'" link type="danger" @click="removeRow(row)">移出</el-button>
            <el-button v-else-if="row.phase === 'failed' || row.phase === 'stopped'" link type="primary" @click="retryBook(row)">重试</el-button>
          </template>
        </el-table-column>
        <template #empty>
          <div class="empty-box">
            <p>还没有书</p>
            <span>拉书或接口推入后出现在这里。进度按步骤走，停止会停掉这一页正在跑的书</span>
          </div>
        </template>
      </el-table>
    </div>

    <el-dialog v-model="pullVisible" :title="`拉书 · ${sourceLabel}`" width="980px" align-center destroy-on-close @closed="resetPull">
      <div class="pull-bar">
        <el-upload
          :auto-upload="false"
          :show-file-list="false"
          accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          :on-change="onFile"
        >
          <el-button :icon="$icons.Upload">选择表格</el-button>
        </el-upload>
        <span v-if="fileName" class="file-name">{{ fileName }}</span>
        <el-button type="primary" plain :disabled="!file" :loading="parsing" @click="parseFile">解析</el-button>
      </div>
      <p v-if="parseNote" class="parse-note">{{ parseNote }}</p>
      <el-table
        v-if="parsed.length"
        ref="pickTable"
        :data="parsed"
        v-loading="parsing"
        row-key="externalBookId"
        border
        max-height="420"
        :header-cell-style="{ 'text-align': 'center' }"
        @selection-change="onPick"
      >
        <el-table-column type="selection" width="48" align="center" :selectable="(row) => !row.blocked" />
        <el-table-column label="书籍名称" min-width="180" show-overflow-tooltip>
          <template #default="{ row }">
            <span>{{ row.bookName }}</span>
            <el-tag v-if="row.isNew" class="name-tag" size="small" type="success">新书</el-tag>
          </template>
        </el-table-column>
        <el-table-column prop="externalBookId" label="书籍 ID" width="140" align="center" />
        <el-table-column prop="dramaName" label="对应漫剧" min-width="160" show-overflow-tooltip />
        <el-table-column prop="materialCount" label="爆款素材数量" width="120" align="center" />
        <el-table-column label="爆款素材" min-width="220" show-overflow-tooltip>
          <template #default="{ row }">{{ materialText(row) }}</template>
        </el-table-column>
        <el-table-column label="说明" width="110" show-overflow-tooltip>
          <template #default="{ row }">{{ row.blocked || (row.isNew ? "" : "已在投") }}</template>
        </el-table-column>
      </el-table>
      <div v-else class="empty-box dialog-empty">
        <p>先把投放素材表解析出来</p>
        <span>新书会默认勾上并带标签，加入后就出现在这页的待执行里</span>
      </div>
      <template #footer>
        <el-button @click="pullVisible = false">取消</el-button>
        <el-button type="primary" :loading="adding" :disabled="!picked.length" @click="addPicked">
          加入待执行{{ picked.length ? `（${picked.length}）` : "" }}
        </el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup name="novelAutoTasks">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue"
import { ElMessage, ElMessageBox } from "element-plus"
import { useRoute, useRouter } from "vue-router"
import request from "@/request"
import { copyText } from "../shared"

const route = useRoute()
const router = useRouter()
const source = ref(route.query.source === "fanqie" ? "fanqie" : "dianzhong")
const sourceLabel = computed(() => (source.value === "fanqie" ? "番茄" : "点众"))
const strategies = ref([])
const activeMap = ref({ dianzhong: 0, fanqie: 0 })
const sideStrategies = computed(() =>
  strategies.value.filter((item) => item.enabled && (!item.source || item.source === source.value)),
)
const activeId = computed(() => Number(activeMap.value[source.value]) || 0)
const books = ref([])
const counts = ref({ all: 0, pending: 0, doing: 0, failed: 0, done: 0 })
const loading = ref(false)
const stopping = ref(false)
const agentToken = ref("")
const pullVisible = ref(false)
const file = ref(null)
const fileName = ref("")
const parsing = ref(false)
const adding = ref(false)
const parsed = ref([])
const picked = ref([])
const parseNote = ref("")
const pickTable = ref(null)
let timer = 0

function phaseLabel(phase) {
  return { pending: "待执行", queued: "排队中", doing: "进行中", failed: "未完成", done: "已完成", stopped: "已停止" }[phase] || phase
}
function phaseTag(phase) {
  return { pending: "info", queued: "info", doing: "warning", failed: "danger", done: "success", stopped: "info" }[phase] || "info"
}
const STEP_ORDER = ["import", "links", "refresh", "upload", "videos", "launch"]
function progressOf(row) {
  if (row.phase === "pending") return { percent: 0, text: "未开始" }
  if (row.phase === "stopped") return { percent: 0, text: "已停止" }
  if (row.phase === "failed") return { percent: stepPercent(row.step), text: `未完成 · ${row.stepLabel || ""}` }
  if (row.phase === "done" || row.step === "done") return { percent: 100, text: "完成" }
  if (row.step === "upload") return uploadProgress(row)
  if (row.phase === "queued") return { percent: stepPercent(row.step), text: `排队 · ${row.stepLabel || "未开始"}` }
  return { percent: stepPercent(row.step), text: row.stepLabel || "进行中" }
}
function uploadProgress(row) {
  const total = row.uploadTotal || row.materialCount || 0
  const done = (row.uploadOk || 0) + (row.uploadFail || 0)
  const percent = total ? Math.min(100, Math.round((done / total) * 100)) : stepPercent("upload")
  if (row.status === "waiting" || row.phase === "queued") {
    return { percent, text: total ? `等下载器领取 ${total} 条` : "等下载器领取" }
  }
  const who = row.workerName ? `${row.workerName} ` : ""
  const fail = row.uploadFail ? `，失败 ${row.uploadFail}` : ""
  return { percent, text: `${who}上传 ${done}/${total || "?"}${fail}` }
}
function stepPercent(step) {
  const index = STEP_ORDER.indexOf(step)
  if (index < 0) return 0
  return Math.round(((index + 1) / STEP_ORDER.length) * 100)
}
function progressStatus(row) {
  if (row.phase === "failed") return "exception"
  if (row.phase === "done") return "success"
  return undefined
}

async function loadOptions() {
  const res = await request({ url: "/admin-api/novel/auto/options" })
  if (res.code !== 0) return
  agentToken.value = (res.data && res.data.agentToken) || ""
  strategies.value = (res.data && res.data.strategies) || []
  activeMap.value = {
    dianzhong: Number(res.data && res.data.activeDianzhong) || 0,
    fanqie: Number(res.data && res.data.activeFanqie) || 0,
  }
}

async function saveActive(strategyId) {
  const res = await request({
    url: "/admin-api/novel/auto/active-strategy",
    method: "POST",
    data: { source: source.value, strategyId },
  })
  if (res.code !== 0) {
    ElMessage.error(res.msg || "设置策略失败")
    return
  }
  activeMap.value = { ...activeMap.value, [source.value]: Number(strategyId) || 0 }
  const started = (res.data && res.data.started) || 0
  if (started) ElMessage.success(`这批待执行的书改走「${res.data.strategyName}」`)
  await loadBooks()
}

async function loadBooks(quiet) {
  if (!quiet) loading.value = true
  try {
    const res = await request({
      url: "/admin-api/novel/auto/books",
      params: { status: "all", pageSize: 100, source: source.value },
    })
    if (res.code !== 0) {
      if (!quiet) ElMessage.error(res.msg || "读取失败")
      return
    }
    books.value = (res.data && res.data.list) || []
    counts.value = (res.data && res.data.counts) || counts.value
  } finally {
    if (!quiet) loading.value = false
  }
}

async function refreshPage() {
  await Promise.all([loadOptions(), loadBooks()])
}

function materialText(row) {
  const links = row.materials || []
  if (!links.length) return ""
  return links.length > 1 ? `${links[0]} 等 ${links.length} 条` : links[0]
}

function openPull() {
  pullVisible.value = true
}

function onFile(uploadFile) {
  const raw = uploadFile && uploadFile.raw
  if (!raw) return
  const name = raw.name || ""
  if (name && !name.toLowerCase().endsWith(".xlsx")) {
    ElMessage.error("请选择 xlsx 表格")
    return
  }
  file.value = raw
  fileName.value = name
  parsed.value = []
  picked.value = []
  parseNote.value = "已选表格，点解析后勾选要加入的书"
}

async function parseFile() {
  if (!file.value) {
    ElMessage.error("请先选择表格")
    return
  }
  parsing.value = true
  try {
    const data = new FormData()
    data.append("file", file.value)
    data.append("source", source.value)
    const res = await request({ url: "/admin-api/novel/auto/preview", method: "POST", data, timeout: 60000 })
    if (res.code !== 0) {
      ElMessage.error(res.msg || "解析失败")
      return
    }
    parsed.value = (res.data && res.data.books) || []
    const fresh = parsed.value.filter((row) => row.isNew && !row.blocked).length
    const old = parsed.value.filter((row) => !row.isNew).length
    parseNote.value = `读到 ${parsed.value.length} 本，新书 ${fresh} 本已勾选${old ? `，已在投 ${old} 本未勾选` : ""}`
    await nextTick()
    const table = pickTable.value
    if (!table) return
    table.clearSelection()
    parsed.value.forEach((row) => {
      if (row.isNew && !row.blocked) table.toggleRowSelection(row, true)
    })
  } finally {
    parsing.value = false
  }
}

function onPick(list) {
  picked.value = list || []
}

function resetPull() {
  file.value = null
  fileName.value = ""
  parsed.value = []
  picked.value = []
  parseNote.value = ""
}

async function addPicked() {
  if (!picked.value.length) return
  adding.value = true
  try {
    const res = await request({
      url: "/admin-api/novel/auto/books",
      method: "POST",
      data: {
        source: source.value,
        books: picked.value.map((row) => ({
          bookName: row.bookName,
          externalBookId: row.externalBookId,
          dramaName: row.dramaName,
          store: row.store,
          materialCount: row.materialCount,
          materials: row.materials || [],
          isNew: !!row.isNew,
          mark: row.mark,
        })),
      },
    })
    if (res.code !== 0) {
      ElMessage.error(res.msg || "加入失败")
      return
    }
    const added = (res.data && res.data.added) || 0
    const skipped = (res.data && res.data.skipped && res.data.skipped.length) || 0
    if (!added) {
      ElMessage.error(skipped ? `没有加入，跳过 ${skipped} 本` : "没有加入")
      return
    }
    ElMessage.success(skipped ? `已加入 ${added} 本，跳过 ${skipped} 本` : `已加入 ${added} 本`)
    pullVisible.value = false
    await loadBooks()
  } finally {
    adding.value = false
  }
}

async function stopAll() {
  try {
    await ElMessageBox.confirm(`停掉${sourceLabel.value}正在排队和执行的书？已经在搭建的计划也会停。`, "停止")
  } catch {
    return
  }
  stopping.value = true
  try {
    const res = await request({
      url: "/admin-api/novel/auto/books/stop",
      method: "POST",
      data: { source: source.value },
    })
    if (res.code !== 0) {
      ElMessage.error(res.msg || "停止失败")
      return
    }
    ElMessage.success(`已停止 ${res.data.stopped || 0} 本`)
    await loadBooks()
  } finally {
    stopping.value = false
  }
}

async function startRow(row) {
  const res = await request({ url: `/admin-api/novel/auto/books/${row.id}/start`, method: "POST" })
  if (res.code !== 0) {
    ElMessage.error(res.msg || "开始失败")
    return
  }
  await loadBooks()
}

async function stopRow(row) {
  try {
    await ElMessageBox.confirm(`停止「${row.bookName}」？已经在搭建的计划也会停。`, "停止")
  } catch {
    return
  }
  const res = await request({ url: `/admin-api/novel/auto/books/${row.id}/stop`, method: "POST" })
  if (res.code !== 0) {
    ElMessage.error(res.msg || "停止失败")
    return
  }
  await loadBooks()
}

async function removeRow(row) {
  try {
    await ElMessageBox.confirm(`把「${row.bookName}」移出待执行？`, "移出")
  } catch {
    return
  }
  const res = await request({ url: `/admin-api/novel/auto/books/${row.id}/remove`, method: "POST" })
  if (res.code !== 0) {
    ElMessage.error(res.msg || "移出失败")
    return
  }
  await loadBooks()
}

async function retryBook(row) {
  const res = await request({ url: `/admin-api/novel/auto/books/${row.id}/retry`, method: "POST" })
  if (res.code !== 0) {
    ElMessage.error(res.msg || "重试失败")
    return
  }
  await loadBooks()
}

function openRecord(row) {
  router.push({ path: "/novel/ocean-launch", query: { tab: "records", task: String(row.launchTaskId) } })
}

function copyToken() {
  copyText(agentToken.value)
}

watch(source, () => {
  loadBooks()
  if (pullVisible.value && file.value) parseFile()
})

onMounted(async () => {
  await Promise.all([loadOptions(), loadBooks()])
  timer = window.setInterval(() => loadBooks(true), 5000)
})

onUnmounted(() => {
  if (timer) window.clearInterval(timer)
})
</script>

<style scoped>
.name-tag {
  margin-left: 8px;
  vertical-align: middle;
}
.progress-cell {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 4px 0;
}
.progress-cell span {
  font-size: 12px;
  color: var(--el-text-color-secondary);
  line-height: 1.2;
}
.empty-box {
  padding: 28px 0;
  color: var(--el-text-color-secondary);
}
.empty-box p {
  margin: 0 0 6px;
  color: var(--el-text-color-regular);
}
.pull-bar {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 12px;
}
.file-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--el-text-color-regular);
}
.parse-note {
  margin: 0 0 12px;
  color: var(--el-text-color-secondary);
  font-size: 13px;
}
.dialog-empty {
  padding: 36px 0 12px;
  text-align: center;
}
</style>
