<template>
  <div class="page-container novel-page has-toolbar has-copyright-tabs novel-auto-tasks">
    <el-tabs v-model="source" class="copyright-tabs">
      <el-tab-pane name="dianzhong" label="点众" />
      <el-tab-pane name="fanqie" label="番茄" />
    </el-tabs>

    <div class="page-table-header">
      <div class="page-table-header-left">
        <el-button type="primary" :icon="$icons.Upload" @click="openPull">拉书</el-button>
        <el-radio-group v-model="scope" @change="changeScope">
          <el-radio-button value="all">全部</el-radio-button>
          <el-radio-button value="active">进行中</el-radio-button>
          <el-radio-button value="closed">已停止</el-radio-button>
          <el-radio-button value="done">已完成</el-radio-button>
        </el-radio-group>
      </div>
      <div class="page-table-header-actions">
        <el-select
          :model-value="activeId || undefined"
          class="filter-select"
          placeholder="选择执行策略"
          @change="saveActive"
        >
          <el-option v-for="item in sideStrategies" :key="item.id" :label="item.name" :value="item.id" />
        </el-select>
        <el-button :icon="$icons.Refresh" :loading="loading" @click="refreshPage">刷新</el-button>
      </div>
    </div>
    <div class="batch-bar">
      <div class="batch-group">
        <span class="batch-label">勾选</span>
        <el-button plain :disabled="!canStopSelected" :loading="stopping" @click="stopSelected">停止选中</el-button>
        <el-button plain :disabled="!canRetrySelected" :loading="retrying" @click="retrySelected">重试选中</el-button>
        <el-button plain :disabled="!canDeleteSelected" :loading="deleting" @click="deleteSelected">删除选中</el-button>
        <span class="picked-note">{{ selected.length ? `已选 ${selected.length} 本` : "未选择" }}</span>
      </div>
      <el-button type="danger" plain :disabled="!counts.doing" :loading="stopping" @click="stopAll">全部停止</el-button>
    </div>

    <div class="page-table-box table-wrap">
      <el-table
        ref="bookTable"
        :data="books"
        v-loading="loading"
        row-key="id"
        border
        height="100%"
        :header-cell-style="{ 'text-align': 'center' }"
        :default-sort="{ prop: 'createTime', order: 'descending' }"
        @selection-change="onSelect"
        @sort-change="onSort"
      >
        <el-table-column type="selection" width="48" align="center" />
        <el-table-column label="书名" min-width="220">
          <template #default="{ row }">
            <div class="book-cell">
              <div class="book-title">
                <span>{{ row.bookName }}</span>
                <el-tag v-if="row.isNew" class="name-tag" size="small" type="success" effect="plain">新书</el-tag>
              </div>
              <span v-if="bookMeta(row)" class="book-meta">{{ bookMeta(row) }}</span>
            </div>
          </template>
        </el-table-column>
        <el-table-column
          label="创建时间"
          width="168"
          align="center"
          prop="createTime"
          sortable="custom"
          :sort-orders="['descending', 'ascending']"
        >
          <template #default="{ row }">{{ row.createTime || "" }}</template>
        </el-table-column>
        <el-table-column label="书籍 ID" width="140" align="center" show-overflow-tooltip>
          <template #default="{ row }">{{ row.externalBookId || "—" }}</template>
        </el-table-column>
        <el-table-column label="版权" width="88" align="center">
          <template #default>
            <span class="source-tag" :class="source === 'fanqie' ? 'is-fanqie' : 'is-dianzhong'">{{ sourceLabel }}</span>
          </template>
        </el-table-column>
        <el-table-column label="策略" min-width="140" align="center" show-overflow-tooltip>
          <template #default="{ row }">{{ strategyText(row) }}</template>
        </el-table-column>
        <el-table-column label="进度" min-width="260">
          <template #default="{ row }">
            <div class="progress-cell">
              <div class="step-bar">
                <div v-for="seg in stepSegments(row)" :key="seg.key" class="step-seg" :class="seg.state">
                  <div class="step-track">
                    <div v-if="seg.motion === 'flow'" class="step-flow"></div>
                    <div v-else class="step-fill" :style="{ width: seg.fill + '%' }"></div>
                  </div>
                  <span>{{ seg.label }}</span>
                </div>
              </div>
              <span v-if="stepHint(row)" class="progress-note">{{ stepHint(row) }}</span>
              <span v-if="deviceOf(row)" class="progress-device" :title="deviceTitle(row)">
                <span class="device-name">{{ deviceOf(row).name }}</span>
                <span v-if="deviceOf(row).code" class="device-code">{{ deviceOf(row).code }}</span>
              </span>
            </div>
          </template>
        </el-table-column>
        <el-table-column label="状态" width="100" align="center">
          <template #default="{ row }">
            <el-tag :type="phaseTag(row.phase)" size="small" effect="plain">{{ phaseLabel(row.phase) }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="结果" width="120" align="center">
          <template #default="{ row }">
            <button v-if="hasLaunchResult(row)" type="button" class="result-link" @click="openLaunch(row)">
              <span>成功 {{ row.launchOk || 0 }}</span>
              <span :class="{ 'is-fail': row.launchFail > 0 }">失败 {{ row.launchFail || 0 }}</span>
            </button>
            <span v-else class="book-meta">—</span>
          </template>
        </el-table-column>
        <el-table-column label="操作" width="168" align="center">
          <template #default="{ row }">
            <el-button v-if="row.phase === 'pending'" link type="primary" @click="startRow(row)">开始</el-button>
            <el-button v-if="row.phase === 'queued' || row.phase === 'doing'" link type="danger" @click="stopRow(row)">停止</el-button>
            <el-button v-if="row.launchTaskId" link type="primary" @click="openLaunch(row)">详情</el-button>
            <el-button v-if="row.phase === 'failed' || row.phase === 'stopped'" link type="primary" @click="retryBook(row)">重试</el-button>
            <el-button v-if="canDelete(row)" link type="danger" @click="deleteRow(row)">删除</el-button>
          </template>
        </el-table-column>
        <template #empty>
          <div class="empty-box">
            <p>还没有书</p>
          </div>
        </template>
      </el-table>
    </div>
    <div v-if="total" class="page-pagination-box">
      <CzPagination
        :total="total"
        v-model:page-no="pageNo"
        v-model:page-size="pageSize"
        :page-sizes="[20, 50, 100]"
        @change="loadBooks(true)"
      />
    </div>

    <el-dialog v-model="pullVisible" :title="`拉书 · ${sourceLabel}`" width="1180px" align-center destroy-on-close @closed="resetPull">
      <div class="pull-bar">
        <el-upload
          :auto-upload="false"
          :show-file-list="false"
          accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          :on-change="onFile"
        >
          <el-button :icon="$icons.Upload" :loading="parsing">选择表格</el-button>
        </el-upload>
        <span v-if="fileName" class="file-name">{{ fileName }}</span>
      </div>
      <p v-if="parseNote" class="parse-note">{{ parseNote }}</p>
      <el-table
        v-if="sheetHeaders.length"
        ref="pickTable"
        :data="sheetRows"
        v-loading="parsing"
        row-key="key"
        border
        max-height="460"
        :header-cell-style="{ 'text-align': 'center' }"
        @selection-change="onPick"
      >
        <el-table-column type="selection" width="48" align="center" :selectable="canPickSheet" />
        <el-table-column label="标记" width="110" align="center" show-overflow-tooltip>
          <template #default="{ row }">
            <el-tag v-if="row.book && row.book.isNew && !row.book.blocked" size="small" type="success">新书</el-tag>
            <span v-else class="book-meta">{{ sheetMark(row) }}</span>
          </template>
        </el-table-column>
        <el-table-column
          v-for="(header, index) in sheetHeaders"
          :key="`${header}-${index}`"
          :label="header"
          :min-width="sheetColWidth(header)"
          show-overflow-tooltip
        >
          <template #default="{ row }">{{ row.cells[index] }}</template>
        </el-table-column>
      </el-table>
      <div v-else class="empty-box dialog-empty">
        <p>选择一份投放素材表</p>
        <span>表里的列会原样显示在这里，新书默认勾上</span>
      </div>
      <template #footer>
        <el-button @click="pullVisible = false">取消</el-button>
        <el-button type="primary" :loading="adding" :disabled="!picked.length" @click="addPicked">
          加入待执行{{ picked.length ? `（${picked.length}）` : "" }}
        </el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="detailVisible" :title="detailTitle" width="1080px" align-center append-to-body class="detail-dialog" @closed="closeLaunch">
      <div v-if="failGroups.length" class="fail-summary">
        <p v-for="(item, index) in failGroups" :key="index">
          <strong>{{ item.count }} 条</strong>
          <span>{{ item.text }}</span>
        </p>
      </div>
      <div class="detail-toolbar">
        <div class="chip-row">
          <button type="button" class="chip" :class="{ on: detailFilter === 'all' }" @click="detailFilter = 'all'">全部 {{ detailItems.length }}</button>
          <button type="button" class="chip" :class="{ on: detailFilter === 'added' }" @click="detailFilter = 'added'">成功 {{ detailAdded }}</button>
          <button type="button" class="chip" :class="{ on: detailFilter === 'fail' }" @click="detailFilter = 'fail'">失败 {{ detailFailed }}</button>
          <button type="button" class="chip" :class="{ on: detailFilter === 'rate_limit' }" @click="detailFilter = 'rate_limit'">限频 {{ kindCount('rate_limit') }}</button>
          <button type="button" class="chip" :class="{ on: detailFilter === 'rejected' }" @click="detailFilter = 'rejected'">官方拒绝 {{ kindCount('rejected') }}</button>
        </div>
        <div class="pick-row">
          <el-button type="primary" plain :disabled="!detailSelected.length || detailRetrying" @click="retryLaunch(false)">
            重试选中 {{ detailSelected.length || "" }}
          </el-button>
          <el-button type="primary" :disabled="!detailFailed || detailRetrying" @click="retryLaunch(true)">重试全部失败</el-button>
        </div>
      </div>
      <el-table
        v-loading="detailLoading"
        :data="visibleDetailItems"
        border
        size="small"
        :max-height="detailTableMaxHeight"
        row-key="id"
        @selection-change="onDetailSelect"
      >
        <el-table-column type="selection" width="46" :selectable="canRetryRow" />
        <el-table-column prop="accountName" label="户" min-width="140" show-overflow-tooltip />
        <el-table-column prop="bookName" label="书名" min-width="130" show-overflow-tooltip />
        <el-table-column prop="productName" label="商品" min-width="140" show-overflow-tooltip />
        <el-table-column label="状态" width="88" align="center">
          <template #default="{ row }">
            <el-tag :type="itemStatusType(row.status)" size="small" effect="plain">{{ itemStatusLabel(row.status) }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="类型" width="108" align="center">
          <template #default="{ row }">
            <el-tag v-if="row.errorKindLabel" :type="kindType(row.errorKind)" size="small" effect="plain">{{ row.errorKindLabel }}</el-tag>
            <span v-else>—</span>
          </template>
        </el-table-column>
        <el-table-column prop="projectId" label="项目 ID" width="170" align="center" show-overflow-tooltip />
        <el-table-column label="原因" min-width="280" show-overflow-tooltip>
          <template #default="{ row }">{{ row.status === "pending" ? (row.message || "排队中") : (row.reason || row.message || "没有返回原因") }}</template>
        </el-table-column>
      </el-table>
    </el-dialog>
  </div>
</template>

<script setup name="novelAutoTasks">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue"
import { ElMessage, ElMessageBox } from "element-plus"
import { useRoute } from "vue-router"
import request from "@/request"
import CzPagination from "@/components/cz-pagination/index.vue"

const route = useRoute()
const source = ref(route.query.source === "fanqie" ? "fanqie" : "dianzhong")
const sourceLabel = computed(() => (source.value === "fanqie" ? "番茄" : "点众"))
const strategies = ref([])
const activeMap = ref({ dianzhong: 0, fanqie: 0 })
const sideStrategies = computed(() =>
  strategies.value.filter((item) => item.enabled && (!item.source || item.source === source.value)),
)
const activeId = computed(() => Number(activeMap.value[source.value]) || 0)
const books = ref([])
const counts = ref({ all: 0, pending: 0, doing: 0, failed: 0, done: 0, stopped: 0 })
const scope = ref("all")
const timeOrder = ref("desc")
const pageNo = ref(1)
const pageSize = ref(20)
const total = ref(0)
const loading = ref(false)
const stopping = ref(false)
const retrying = ref(false)
const deleting = ref(false)
const selected = ref([])
const bookTable = ref(null)
const canStopSelected = computed(() => selected.value.some((row) => row.phase === "queued" || row.phase === "doing"))
const canRetrySelected = computed(() => selected.value.some((row) => row.phase === "failed" || row.phase === "stopped"))
const canDeleteSelected = computed(() => selected.value.some((row) => canDelete(row)))
const pullVisible = ref(false)
const file = ref(null)
const fileName = ref("")
const parsing = ref(false)
const adding = ref(false)
const sheetHeaders = ref([])
const sheetRows = ref([])
const picked = ref([])
const parseNote = ref("")
const pickTable = ref(null)
const viewportHeight = ref(window.innerHeight)
const detailVisible = ref(false)
const detailLoading = ref(false)
const detailItems = ref([])
const detailTitle = ref("搭建详情")
const detailFilter = ref("all")
const detailSelected = ref([])
const detailTaskId = ref(0)
const detailStatus = ref("")
const detailRetrying = ref(false)
let timer = 0
let detailTimer = 0
let sheetSeq = 0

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
  const who = row.uploaderName || row.workerName
  if (row.status === "waiting" || row.phase === "queued") {
    if (who) return { percent, text: `已分给 ${who}` }
    return { percent, text: total ? `等待上传器 · ${total} 条` : "等待上传器" }
  }
  const name = who ? `${who} ` : ""
  const fail = row.uploadFail ? `，失败 ${row.uploadFail}` : ""
  return { percent, text: `${name}上传 ${done}/${total || "?"}${fail}` }
}
function stepPercent(step) {
  const index = STEP_ORDER.indexOf(step)
  if (index < 0) return 0
  return Math.round(((index + 1) / STEP_ORDER.length) * 100)
}
function hasLaunchResult(row) {
  return Number(row.launchTaskId) > 0
}
function canDelete(row) {
  return ["pending", "failed", "done", "stopped"].includes(row.phase)
}
const PIPELINE = [
  { key: "links", label: "推广链接", steps: ["import", "links", "refresh"] },
  { key: "material", label: "素材上传", steps: ["upload", "videos"] },
  { key: "launch", label: "计划搭建", steps: ["launch"] },
]
function stepSegments(row) {
  const finished = row.phase === "done" || row.step === "done"
  const index = finished ? PIPELINE.length : PIPELINE.findIndex((item) => item.steps.includes(row.step))
  const current = finished || row.phase === "pending" || index < 0 ? -1 : index
  return PIPELINE.map((item, i) => {
    let state = "wait"
    if (finished || (index >= 0 && i < index)) state = "done"
    else if (i === current) state = row.phase === "failed" ? "fail" : row.phase === "stopped" ? "stop" : "active"
    let fill = state === "done" ? 100 : 0
    let motion = ""
    if ((state === "stop" || state === "fail") && item.key === "material" && row.step === "upload") {
      const total = row.uploadTotal || row.materialCount || 0
      const passed = (row.uploadOk || 0) + (row.uploadFail || 0)
      if (total > 0 && passed > 0) fill = Math.min(100, Math.round((passed / total) * 100))
    }
    if (state === "active" && item.key === "material" && row.step === "upload") {
      const total = row.uploadTotal || row.materialCount || 0
      const passed = (row.uploadOk || 0) + (row.uploadFail || 0)
      if (total > 0 && passed > 0) {
        fill = Math.min(100, Math.round((passed / total) * 100))
        motion = "determinate"
      } else motion = "flow"
    } else if (state === "active") motion = "flow"
    return { ...item, state, fill, motion }
  })
}
function deviceOf(row) {
  if (row.step !== "upload" || !Number(row.uploaderId)) return null
  const name = String(row.uploaderName || row.workerName || "").trim()
  const code = String(row.uploaderDeviceId || "").trim()
  if (!name && !code) return null
  return { name: name || "未命名设备", code }
}
function deviceTitle(row) {
  const device = deviceOf(row)
  if (!device) return ""
  return device.code ? `${device.name} ${device.code}` : device.name
}
function stepHint(row) {
  const note = taskNote(row)
  if (row.phase === "stopped") return note || "已停止"
  const device = deviceOf(row)
  if (device && note && /^已分给\s/.test(note)) return "等待领取"
  if (note) return note
  if (row.step === "refresh") return "等链接齐"
  if (row.step === "videos") return "等线上素材"
  return ""
}
function bookMeta(row) {
  const parts = []
  if (row.dramaName && row.dramaName !== row.bookName) parts.push(row.dramaName)
  if (row.materialCount) parts.push(`${row.materialCount} 条素材`)
  return parts.join(" · ")
}
function strategyText(row) {
  return String(row.strategyName || "").trim() || "—"
}
function taskNote(row) {
  const message = String(row.message || "").trim()
  if (!message || message === phaseLabel(row.phase) || message === "已停止" || message === "已手动停止") return ""
  if (row.stepLabel && message === row.stepLabel) return ""
  return message
}
function progressStatus(row) {
  if (row.phase === "failed") return "exception"
  if (row.phase === "done") return "success"
  return undefined
}

async function loadOptions() {
  const res = await request({ url: "/admin-api/novel/auto/options" })
  if (res.code !== 0) return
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
      params: {
        status: scope.value,
        pageNo: pageNo.value,
        pageSize: pageSize.value,
        source: source.value,
        order: timeOrder.value,
      },
    })
    if (res.code !== 0) {
      if (!quiet) ElMessage.error(res.msg || "读取失败")
      return
    }
    books.value = (res.data && res.data.list) || []
    counts.value = (res.data && res.data.counts) || counts.value
    total.value = Number(res.data && res.data.total) || 0
    const maxPage = Math.max(1, Math.ceil(total.value / pageSize.value) || 1)
    if (pageNo.value > maxPage) {
      pageNo.value = maxPage
      return loadBooks(quiet)
    }
    if (!quiet) {
      selected.value = []
      bookTable.value?.clearSelection()
    }
  } finally {
    if (!quiet) loading.value = false
  }
}

async function refreshPage() {
  await Promise.all([loadOptions(), loadBooks()])
}

function openPull() {
  pullVisible.value = true
}

function canPickSheet(row) {
  return !!(row.book && row.book.bookName && row.book.externalBookId && !row.book.blocked)
}

function sheetMark(row) {
  if (!row.book) return ""
  if (row.book.blocked) return row.book.blocked
  return row.book.isNew ? "" : "已在投"
}

function sheetColWidth(header) {
  const text = String(header || "")
  if (/素材|链接|新增|视频|封面/.test(text)) return 260
  if (/名称|漫剧|书名/.test(text)) return 180
  if (/ID|编号/.test(text)) return 140
  return Math.min(200, Math.max(120, text.length * 18 + 36))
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
  sheetHeaders.value = []
  sheetRows.value = []
  picked.value = []
  parseNote.value = ""
  loadSheet()
}

async function loadSheet() {
  if (!file.value) return
  const seq = ++sheetSeq
  parsing.value = true
  try {
    const data = new FormData()
    data.append("file", file.value)
    data.append("source", source.value)
    const res = await request({ url: "/admin-api/novel/auto/preview", method: "POST", data, timeout: 60000 })
    if (seq !== sheetSeq) return
    if (res.code !== 0) {
      ElMessage.error(res.msg || "读取表格失败")
      return
    }
    const payload = res.data || {}
    sheetHeaders.value = payload.headers || []
    sheetRows.value = (payload.rows || []).map((row, index) => ({
      key: index,
      cells: row.cells || [],
      book: row.book || null,
    }))
    const fresh = sheetRows.value.filter((row) => canPickSheet(row) && row.book.isNew).length
    const old = sheetRows.value.filter((row) => row.book && row.book.bookName && !row.book.isNew && !row.book.blocked).length
    const blocked = sheetRows.value.filter((row) => row.book && row.book.blocked).length
    const bookCount = Number(payload.total) || 0
    const bits = [`表格 ${sheetRows.value.length} 行，识别到 ${bookCount} 本`]
    if (fresh) bits.push(`新书 ${fresh} 本已勾上`)
    if (old) bits.push(`已在投 ${old} 本未勾`)
    if (blocked) bits.push(`${blocked} 本不能加入`)
    parseNote.value = bookCount ? bits.join("，") : `表格 ${sheetRows.value.length} 行，没有读到书籍名称和书籍 ID`
    await nextTick()
    const table = pickTable.value
    if (!table) return
    table.clearSelection()
    sheetRows.value.forEach((row) => {
      if (canPickSheet(row) && row.book.isNew) table.toggleRowSelection(row, true)
    })
  } finally {
    if (seq === sheetSeq) parsing.value = false
  }
}

function onPick(list) {
  picked.value = list || []
}

function resetPull() {
  sheetSeq += 1
  file.value = null
  fileName.value = ""
  sheetHeaders.value = []
  sheetRows.value = []
  picked.value = []
  parseNote.value = ""
  parsing.value = false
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
        books: picked.value.map((row) => {
          const book = row.book || {}
          return {
            bookName: book.bookName,
            externalBookId: book.externalBookId,
            dramaName: book.dramaName,
            store: book.store,
            materialCount: book.materialCount,
            materials: book.materials || [],
            isNew: !!book.isNew,
            mark: book.mark,
          }
        }),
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

function onSelect(rows) {
  selected.value = rows
}

function changeScope() {
  pageNo.value = 1
  loadBooks()
}

function onSort({ order }) {
  timeOrder.value = order === "ascending" ? "asc" : "desc"
  pageNo.value = 1
  loadBooks()
}

async function stopSelected() {
  const rows = selected.value.filter((row) => row.phase === "queued" || row.phase === "doing")
  if (!rows.length) return
  try {
    await ElMessageBox.confirm(`停止选中的 ${rows.length} 本？已经在搭建的计划也会停。`, "停止选中")
  } catch {
    return
  }
  stopping.value = true
  try {
    const res = await request({
      url: "/admin-api/novel/auto/books/stop-batch",
      method: "POST",
      data: { ids: rows.map((row) => row.id) },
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

async function retrySelected() {
  const rows = selected.value.filter((row) => row.phase === "failed" || row.phase === "stopped")
  if (!rows.length) return
  retrying.value = true
  try {
    const res = await request({
      url: "/admin-api/novel/auto/books/retry-batch",
      method: "POST",
      data: { ids: rows.map((row) => row.id) },
    })
    if (res.code !== 0) {
      ElMessage.error(res.msg || "重试失败")
      return
    }
    ElMessage.success(`已重试 ${res.data.retried || 0} 本`)
    await loadBooks()
  } finally {
    retrying.value = false
  }
}

async function deleteSelected() {
  const rows = selected.value.filter((row) => canDelete(row))
  if (!rows.length) return
  try {
    await ElMessageBox.confirm(`删除选中的 ${rows.length} 本？只删任务记录，推广链接还在。正在执行的不会删。`, "删除选中")
  } catch {
    return
  }
  deleting.value = true
  try {
    const res = await request({
      url: "/admin-api/novel/auto/books/delete-batch",
      method: "POST",
      data: { ids: rows.map((row) => row.id) },
    })
    if (res.code !== 0) {
      ElMessage.error(res.msg || "删除失败")
      return
    }
    ElMessage.success(`已删除 ${res.data.deleted || 0} 本`)
    await loadBooks()
  } finally {
    deleting.value = false
  }
}

async function deleteRow(row) {
  try {
    await ElMessageBox.confirm(`删除「${row.bookName}」？只删任务记录，推广链接还在。`, "删除")
  } catch {
    return
  }
  const res = await request({
    url: "/admin-api/novel/auto/books/delete-batch",
    method: "POST",
    data: { ids: [row.id] },
  })
  if (res.code !== 0) {
    ElMessage.error(res.msg || "删除失败")
    return
  }
  await loadBooks()
}

async function stopAll() {
  try {
    await ElMessageBox.confirm(`停掉${sourceLabel.value}下所有还在排队和执行的书？已经在搭建的计划也会停。勾选不会限制这次。`, "全部停止")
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

const detailAdded = computed(() => detailItems.value.filter((row) => row.status === "added").length)
const detailFailed = computed(() => detailItems.value.filter((row) => row.status === "fail").length)
const failGroups = computed(() => {
  const counts = new Map()
  for (const row of detailItems.value) {
    if (row.status !== "fail") continue
    const text = row.reason || row.message || "没有返回原因"
    counts.set(text, (counts.get(text) || 0) + 1)
  }
  return [...counts.entries()]
    .map(([text, count]) => ({ text, count }))
    .sort((a, b) => b.count - a.count)
})
const detailTableMaxHeight = computed(() => {
  const reserved = failGroups.value.length ? 360 : 200
  return Math.max(240, viewportHeight.value - reserved)
})
const visibleDetailItems = computed(() => {
  const rows = detailItems.value
  if (detailFilter.value === "added") return rows.filter((row) => row.status === "added")
  if (detailFilter.value === "fail") return rows.filter((row) => row.status === "fail")
  if (detailFilter.value === "rate_limit" || detailFilter.value === "rejected") {
    return rows.filter((row) => row.errorKind === detailFilter.value)
  }
  return rows
})

function taskLabel(status) {
  if (status === "preparing") return "创建商品"
  if (status === "ready") return "等待搭建"
  if (status === "running") return "搭建计划"
  if (status === "queued") return "排队中"
  if (status === "done") return "全部成功"
  if (status === "partial") return "部分成功"
  if (status === "stopped") return "已停止"
  return "失败"
}
function itemStatusType(status) {
  if (status === "added") return "success"
  if (status === "pending") return "warning"
  return "danger"
}
function itemStatusLabel(status) {
  if (status === "added") return "成功"
  if (status === "pending") return "排队"
  return "失败"
}
function kindType(kind) {
  if (kind === "rate_limit" || kind === "network") return "warning"
  if (kind === "account") return "info"
  return "danger"
}
function kindCount(kind) {
  return detailItems.value.filter((row) => row.errorKind === kind).length
}
function canRetryRow(row) {
  return row.status === "fail" && Boolean(row.id)
}
function onDetailSelect(rows) {
  detailSelected.value = (rows || []).filter((row) => row.status === "fail")
}

function stopDetailPoll() {
  if (!detailTimer) return
  window.clearInterval(detailTimer)
  detailTimer = 0
}

function startDetailPoll() {
  stopDetailPoll()
  detailTimer = window.setInterval(() => {
    if (!detailVisible.value) return
    if (!["running", "preparing", "ready", "queued"].includes(detailStatus.value)) return
    loadLaunchDetail(true)
  }, 3000)
}

async function openLaunch(row) {
  if (!row.launchTaskId) return
  detailTaskId.value = row.launchTaskId
  detailTitle.value = row.bookName || "搭建详情"
  detailFilter.value = Number(row.launchFail) > 0 ? "fail" : "all"
  detailItems.value = []
  detailSelected.value = []
  detailStatus.value = ""
  detailVisible.value = true
  await loadLaunchDetail(false)
  startDetailPoll()
}

async function loadLaunchDetail(quiet) {
  if (!detailTaskId.value) return
  if (!quiet) detailLoading.value = true
  try {
    const res = await request({ url: `/admin-api/oceanengine/launch/tasks/${detailTaskId.value}` })
    if (res.code !== 0) {
      if (!quiet) ElMessage.error(res.msg || "读取详情失败")
      return
    }
    const data = res.data || {}
    detailItems.value = data.items || []
    detailStatus.value = data.status || ""
    const name = data.name || detailTitle.value
    detailTitle.value = `${name} · ${taskLabel(data.status)}`
  } finally {
    if (!quiet) detailLoading.value = false
  }
}

function closeLaunch() {
  stopDetailPoll()
  detailTaskId.value = 0
  detailItems.value = []
  detailSelected.value = []
  detailStatus.value = ""
}

async function retryLaunch(allFail) {
  const ids = (allFail ? detailItems.value.filter((row) => row.status === "fail") : detailSelected.value)
    .map((row) => row.id)
    .filter(Boolean)
  if (!ids.length) {
    ElMessage.warning("请先勾选失败记录")
    return
  }
  detailRetrying.value = true
  try {
    const res = await request({
      url: "/admin-api/oceanengine/launch/retry",
      method: "POST",
      data: { taskId: detailTaskId.value, itemIds: ids },
      timeout: 60000,
    })
    if (res.code !== 0) {
      ElMessage.error(res.msg || "重试失败")
      return
    }
    ElMessage.success(`已开始重试 ${ids.length} 条`)
    await loadLaunchDetail(true)
    await loadBooks(true)
  } finally {
    detailRetrying.value = false
  }
}

watch(source, () => {
  pageNo.value = 1
  loadBooks()
  if (pullVisible.value && file.value) loadSheet()
})

function syncViewportHeight() {
  viewportHeight.value = window.innerHeight
}

onMounted(async () => {
  window.addEventListener("resize", syncViewportHeight)
  await Promise.all([loadOptions(), loadBooks()])
  timer = window.setInterval(() => loadBooks(true), 5000)
})

onUnmounted(() => {
  window.removeEventListener("resize", syncViewportHeight)
  if (timer) window.clearInterval(timer)
  stopDetailPoll()
})
</script>

<style scoped lang="scss">
@use "../novel-page.scss";

/* 工具条下面紧挨批量条，底部不封口；和表格的 12px 仍由批量条自己留 */
.novel-auto-tasks .page-table-header {
  border-bottom: none;
  border-radius: 4px 4px 0 0;
}

.novel-auto-tasks.has-toolbar .page-table-box {
  margin-top: 0;
}

.novel-auto-tasks :deep(.copyright-tabs .el-tabs__header) {
  margin: 0 0 12px;
}
.novel-auto-tasks :deep(.copyright-tabs .el-tabs__nav-wrap::after) {
  height: 1px;
}
.novel-auto-tasks :deep(.copyright-tabs .el-tabs__item) {
  height: 40px;
  padding: 0 18px;
  font-size: 14px;
}
.source-tag {
  flex: none;
  padding: 0 6px;
  border-radius: 4px;
  font-size: 12px;
  line-height: 20px;
  font-weight: 600;
}
.source-tag.is-fanqie {
  color: #c2410c;
  background: #ffedd5;
}
.source-tag.is-dianzhong {
  color: #1d4ed8;
  background: #dbeafe;
}
.book-cell {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 4px 0;
}
.book-title {
  display: flex;
  align-items: center;
  min-width: 0;
}
.book-title span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.book-meta {
  color: var(--el-text-color-secondary);
  font-size: 12px;
  line-height: 1.2;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.name-tag {
  margin-left: 8px;
  flex: none;
}
.filter-select {
  width: 168px;
}
.batch-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin: 0 0 12px;
  padding: 8px 12px;
  background: var(--el-fill-color-blank);
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 6px;
}
.batch-group {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.batch-label,
.picked-note {
  color: var(--el-text-color-secondary);
  font-size: 13px;
}
.picked-note {
  margin-left: 4px;
}
.progress-cell {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px 0;
}
.step-bar {
  display: flex;
  gap: 6px;
}
.step-seg {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.step-track {
  height: 6px;
  border-radius: 99px;
  background: var(--el-fill-color);
  overflow: hidden;
}
.step-fill {
  height: 100%;
  border-radius: 99px;
  background: var(--el-color-primary);
}
.step-flow {
  height: 100%;
  width: 35%;
  border-radius: 99px;
  background: var(--el-color-primary);
  animation: step-flow 1.2s ease-in-out infinite;
}
@keyframes step-flow {
  0% { transform: translateX(-140%); }
  100% { transform: translateX(320%); }
}
.step-seg.stop .step-track,
.step-seg.fail .step-track {
  background: var(--el-fill-color);
}
.step-seg.stop .step-fill,
.step-seg.fail .step-fill {
  background: var(--el-text-color-placeholder);
}
.step-seg span {
  font-size: 12px;
  line-height: 1.2;
  text-align: center;
  color: var(--el-text-color-placeholder);
  white-space: nowrap;
}
.step-seg.done span,
.step-seg.active span {
  color: var(--el-color-primary);
}
.step-seg.stop span,
.step-seg.fail span {
  color: var(--el-text-color-regular);
}
.progress-note {
  color: var(--el-text-color-placeholder);
}
.progress-device {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 12px;
  line-height: 1.3;
  color: var(--el-text-color-regular);
}
.device-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.device-code {
  flex: none;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  color: var(--el-text-color-secondary);
}
.result-link {
  display: flex;
  flex-direction: column;
  gap: 2px;
  width: 100%;
  margin: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--el-color-primary);
  font: inherit;
  font-size: 13px;
  line-height: 1.3;
  cursor: pointer;
}
.result-link .is-fail {
  color: var(--el-color-danger);
}
.fail-summary {
  margin: 0 0 12px;
  padding: 8px 12px;
  max-height: 144px;
  overflow: auto;
  overscroll-behavior: contain;
  border-radius: 8px;
  background: var(--el-color-danger-light-9);
  color: var(--el-color-danger);
  font-size: 13px;
  line-height: 1.5;
}
.fail-summary p {
  display: flex;
  gap: 8px;
  margin: 0;
}
.fail-summary p + p {
  margin-top: 6px;
  padding-top: 6px;
  border-top: 1px solid var(--el-color-danger-light-7);
}
.fail-summary strong {
  flex: none;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.fail-summary span {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}
.detail-toolbar {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
}
.chip-row,
.pick-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.chip {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  height: 32px;
  margin: 0;
  padding: 0 12px;
  border: 1px solid var(--el-border-color);
  border-radius: 999px;
  background: var(--el-fill-color-blank);
  color: var(--el-text-color-primary);
  font: inherit;
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
}
.chip.on {
  border-color: var(--el-color-primary);
  background: var(--el-color-primary-light-9);
  color: var(--el-color-primary);
}
.detail-toolbar :deep(.el-button + .el-button) {
  margin-left: 0;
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

<style lang="scss">
.el-dialog.detail-dialog {
  display: flex;
  flex-direction: column;
  max-height: calc(100vh - 48px);
  overflow: hidden;
}

.el-dialog.detail-dialog .el-dialog__header {
  flex: none;
}

.el-dialog.detail-dialog .el-dialog__body {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
}
</style>
