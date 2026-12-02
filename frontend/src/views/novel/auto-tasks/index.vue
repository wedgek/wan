<template>
  <div class="page-container novel-page has-toolbar novel-auto-tasks">
    <div class="page-filter-box filter-bar">
      <div class="page-filter-left filters-wrap">
        <span class="token-label">上传器令牌</span>
        <el-input :model-value="agentToken" readonly class="token-input" />
        <el-button @click="copyToken">复制</el-button>
      </div>
      <div class="page-filter-right">
        <el-button link type="primary" @click="loadRuns">刷新</el-button>
      </div>
    </div>

    <div class="page-table-box table-wrap">
      <el-table :data="runs" v-loading="runsLoading" @row-click="openDetail">
        <el-table-column prop="id" label="编号" width="72" />
        <el-table-column prop="copyright" label="版权" width="80" />
        <el-table-column prop="newCount" label="新书" width="72" />
        <el-table-column prop="skippedCount" label="跳过" width="72" />
        <el-table-column label="状态" width="100">
          <template #default="{ row }">
            <el-tag :type="runTag(row.status)" size="small">{{ runLabel(row.status) }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column prop="message" label="进度" min-width="220" show-overflow-tooltip />
        <el-table-column prop="filename" label="表格" min-width="220" show-overflow-tooltip />
        <el-table-column prop="createTime" label="创建时间" width="170" />
        <el-table-column label="操作" width="90" fixed="right">
          <template #default="{ row }">
            <el-button v-if="canStop(row.status)" link type="danger" @click.stop="stopRun(row)">停止</el-button>
          </template>
        </el-table-column>
      </el-table>
    </div>

    <el-drawer v-model="detailVisible" :title="detailTitle" size="760px">
      <el-table :data="detailBooks" size="small">
        <el-table-column prop="bookName" label="书名" min-width="160" show-overflow-tooltip />
        <el-table-column prop="externalBookId" label="书籍 ID" width="130" />
        <el-table-column prop="stepLabel" label="步骤" width="90" />
        <el-table-column label="状态" width="90">
          <template #default="{ row }">{{ bookLabel(row.status) }}</template>
        </el-table-column>
        <el-table-column prop="workerName" label="下载器" width="120" show-overflow-tooltip />
        <el-table-column prop="message" label="说明" min-width="180" show-overflow-tooltip />
        <el-table-column label="" width="70">
          <template #default="{ row }">
            <el-button v-if="row.status === 'failed'" link type="primary" @click="retryBook(row)">重试</el-button>
          </template>
        </el-table-column>
      </el-table>
    </el-drawer>
  </div>
</template>

<script setup name="novelAutoTasks">
import { computed, onMounted, onUnmounted, ref } from "vue"
import { ElMessage } from "element-plus"
import request from "@/request"
import { copyText } from "../shared"

const agentToken = ref("")
const runs = ref([])
const runsLoading = ref(false)
const detailVisible = ref(false)
const detail = ref(null)
let timer = 0

const detailBooks = computed(() => (detail.value && detail.value.books) || [])
const detailTitle = computed(() => (detail.value ? `任务 #${detail.value.id}` : "任务"))

function runLabel(status) {
  return { queued: "排队", running: "执行中", held: "待开启", done: "完成", failed: "失败", stopped: "已停止" }[status] || status
}
function runTag(status) {
  return { running: "warning", done: "success", failed: "danger", stopped: "info", queued: "", held: "info" }[status] || "info"
}
function bookLabel(status) {
  return { pending: "待处理", running: "进行中", waiting: "等待上传", done: "完成", failed: "失败", skipped: "跳过" }[status] || status
}
function canStop(status) {
  return status === "running" || status === "queued" || status === "held"
}

async function loadOptions() {
  const res = await request({ url: "/admin-api/novel/auto/options" })
  if (res.code !== 0) {
    ElMessage.error(res.msg || "读取失败")
    return
  }
  agentToken.value = res.data.agentToken || ""
}

async function loadRuns() {
  runsLoading.value = !runs.value.length
  try {
    const res = await request({ url: "/admin-api/novel/auto/runs", params: { pageNo: 1, pageSize: 20 } })
    if (res.code !== 0) return
    runs.value = (res.data && res.data.list) || []
  } finally {
    runsLoading.value = false
  }
}

async function loadDetail(id) {
  const res = await request({ url: `/admin-api/novel/auto/runs/${id}` })
  if (res.code === 0) detail.value = res.data
}

async function openDetail(row) {
  await loadDetail(row.id)
  detailVisible.value = true
}

async function stopRun(row) {
  const res = await request({ url: `/admin-api/novel/auto/runs/${row.id}/stop`, method: "POST" })
  if (res.code !== 0) {
    ElMessage.error(res.msg || "停止失败")
    return
  }
  await loadRuns()
}

async function retryBook(row) {
  const res = await request({ url: `/admin-api/novel/auto/books/${row.id}/retry`, method: "POST" })
  if (res.code !== 0) {
    ElMessage.error(res.msg || "重试失败")
    return
  }
  await loadDetail(row.runId)
  await loadRuns()
}

function copyToken() {
  copyText(agentToken.value)
}

async function refreshLive() {
  await loadRuns()
  if (detailVisible.value && detail.value) await loadDetail(detail.value.id)
}

onMounted(async () => {
  await Promise.all([loadOptions(), loadRuns()])
  timer = window.setInterval(refreshLive, 5000)
})

onUnmounted(() => {
  if (timer) window.clearInterval(timer)
})
</script>

<style scoped>
.filter-bar {
  display: flex;
  align-items: center;
  gap: 8px;
}
.token-label {
  color: var(--el-text-color-secondary);
  white-space: nowrap;
}
.token-input {
  width: 360px;
}
.page-filter-right {
  margin-left: auto;
}
</style>
