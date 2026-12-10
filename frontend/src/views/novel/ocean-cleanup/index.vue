<template>
  <div class="page-container novel-page has-toolbar ocean-cleanup">
    <div class="page-table-header">
      <div class="page-table-header-left">
        <el-button type="primary" :icon="$icons.Plus" @click="openCreate">新建清理策略</el-button>
        <el-button :icon="$icons.Refresh" :loading="loading" @click="reload">刷新</el-button>
      </div>
      <span class="hint">按策略扫描在用账户里的智擎项目。消耗按整个统计窗口累计，窗口里有消耗就保留。确认名单后才删除。</span>
    </div>

    <div class="page-table-box strategy-box">
      <el-table :data="strategies" v-loading="loading" border height="100%">
        <el-table-column prop="name" label="策略" min-width="140" show-overflow-tooltip />
        <el-table-column prop="summary" label="规则" min-width="420" show-overflow-tooltip />
        <el-table-column prop="updatedAt" label="更新时间" width="170" align="center" />
        <el-table-column label="操作" width="220" align="center" fixed="right">
          <template #default="{ row }">
            <div class="ops">
              <el-button type="primary" link :disabled="busy" @click="runStrategy(row)">扫描</el-button>
              <el-button type="primary" link @click="openEdit(row)">编辑</el-button>
              <el-button type="danger" link @click="removeStrategy(row)">删除</el-button>
            </div>
          </template>
        </el-table-column>
        <template #empty>
          <div class="empty-box">
            <p>还没有清理策略</p>
            <el-button type="primary" @click="openCreate">先建一套</el-button>
          </div>
        </template>
      </el-table>
    </div>

    <div class="section-title">扫描任务</div>
    <div class="page-table-box task-box">
      <el-table :data="tasks" v-loading="loading" border height="100%">
        <el-table-column prop="strategyName" label="策略" min-width="120" show-overflow-tooltip />
        <el-table-column label="状态" width="100" align="center">
          <template #default="{ row }">
            <span>{{ row.statusLabel }}</span>
          </template>
        </el-table-column>
        <el-table-column label="进度" min-width="180" show-overflow-tooltip>
          <template #default="{ row }">
            <span v-if="row.status === 'running'">{{ row.accountDone }}/{{ row.accountTotal }} {{ row.accountName }}</span>
            <span v-else>{{ row.message || row.windowText }}</span>
          </template>
        </el-table-column>
        <el-table-column prop="scanned" label="已扫" width="80" align="right" />
        <el-table-column prop="matched" label="候选" width="80" align="right" />
        <el-table-column prop="kept" label="保留" width="80" align="right" />
        <el-table-column prop="pending" label="未删" width="80" align="right" />
        <el-table-column prop="deleted" label="已删" width="80" align="right" />
        <el-table-column prop="createdAt" label="开始时间" width="170" align="center" />
        <el-table-column label="操作" width="140" align="center" fixed="right">
          <template #default="{ row }">
            <div class="ops">
              <el-button type="primary" link @click="openTask(row)">查看</el-button>
              <el-button v-if="row.status === 'running' || row.status === 'deleting'" type="danger" link @click="stopTask(row)">停止</el-button>
            </div>
          </template>
        </el-table-column>
        <template #empty>
          <div class="empty-box">
            <p>还没有扫描任务</p>
          </div>
        </template>
      </el-table>
    </div>

    <el-dialog v-model="editorVisible" :title="form.id ? '编辑清理策略' : '新建清理策略'" width="640px">
      <p class="hint rule">{{ ruleText }}</p>
      <el-form label-width="128px">
        <el-form-item label="名称">
          <el-input v-model="form.name" maxlength="40" placeholder="例如 三个月无消耗" />
        </el-form-item>
        <el-form-item label="统计天数">
          <el-input-number v-model="form.spendDays" :min="7" :max="180" :step="1" />
          <span class="field-hint">消耗和 ROI 都按这段时间累计，默认 90 天。</span>
        </el-form-item>
        <el-form-item label="最近几天不动">
          <el-input-number v-model="form.minAgeDays" :min="0" :max="179" :step="1" />
          <span class="field-hint">按巨量项目的创建时间。填 14 就是最近 14 天创建的不进名单，指定了下面的日期也一样。</span>
        </el-form-item>
        <el-form-item label="创建时间">
          <div class="date-range">
            <el-date-picker v-model="form.createStart" type="date" value-format="YYYY-MM-DD" format="YYYY-MM-DD" placeholder="开始日期" clearable />
            <span>到</span>
            <el-date-picker v-model="form.createEnd" type="date" value-format="YYYY-MM-DD" format="YYYY-MM-DD" placeholder="结束日期" clearable />
          </div>
          <span class="field-hint">只扫这段创建时间里的项目。不选就按统计天数往前推。消耗仍按统计天数累计，不是只算这几天。</span>
        </el-form-item>
        <el-form-item label="名字日期">
          <el-input v-model="form.nameDate" maxlength="8" placeholder="11.22，可空" />
          <span class="field-hint">填写后只扫这个批次，消耗仍按统计天数累计。</span>
        </el-form-item>
        <el-form-item label="版权方">
          <el-checkbox-group v-model="form.copyrights">
            <el-checkbox value="番茄">番茄</el-checkbox>
            <el-checkbox value="点众">点众</el-checkbox>
          </el-checkbox-group>
          <span class="field-hint">都不选就是全部在用账户。</span>
        </el-form-item>
        <el-form-item label="档位">
          <el-select v-model="form.tiers" multiple filterable allow-create default-first-option placeholder="不选就是全部档位" style="width: 100%">
            <el-option v-for="tier in tierOptions" :key="tier" :label="tier" :value="tier" />
          </el-select>
        </el-form-item>
        <el-form-item label="消耗上限">
          <el-input-number v-model="form.maxCost" :min="0" :max="999999" :step="1" :precision="2" />
          <span class="field-hint">窗口消耗不超过这个数才进入候选。0 表示有消耗就保留。</span>
        </el-form-item>
        <el-form-item label="同时看 ROI">
          <el-switch v-model="form.roiEnabled" />
        </el-form-item>
        <template v-if="form.roiEnabled">
          <el-form-item label="ROI 上限">
            <el-input-number v-model="form.maxRoi" :min="0" :max="100" :step="0.1" :precision="2" />
            <span class="field-hint">计费当日付费 ROI，和巨量项目列表同一口径，按整个窗口汇总。</span>
          </el-form-item>
          <el-form-item label="ROI 消耗上限">
            <el-input-number v-model="form.roiMaxCost" :min="0" :max="999999" :step="1" :precision="2" />
            <span class="field-hint">只对消耗不超过这个数的项目看 ROI。</span>
          </el-form-item>
        </template>
      </el-form>
      <template #footer>
        <el-button @click="editorVisible = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="saveStrategy">保存</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="taskVisible" :title="taskTitle" width="1080px" top="6vh" @closed="closeTask">
      <div v-if="current" class="task-head">
        <p class="hint">{{ current.summary }}。{{ current.windowText }}</p>
        <p class="hint">
          已扫 {{ current.scanned }}，候选 {{ current.matched }}，有消耗或其他条件保留 {{ current.kept }}，没拉到数据 {{ current.unknown }}。
          未删 {{ current.pending }}，已删 {{ current.deleted }}，删除失败 {{ current.deleteFailed }}。
        </p>
        <p v-if="current.message" class="hint">{{ current.message }}</p>
        <p class="hint">窗口消耗和计费当日付费 ROI 已按统计天数抓下。当前筛选里未删 {{ itemSummary.pending }} 个，其中无消耗 {{ itemSummary.zeroCost }} 个，有消耗 {{ itemSummary.positiveCost }} 个，消耗合计 {{ moneyText(itemSummary.costSum) }} 元。</p>
        <div v-if="nameDates.length" class="date-chips">
          <button
            v-for="item in nameDates"
            :key="item.nameDate"
            type="button"
            class="date-chip"
            :class="{ on: itemFilters.nameDate === item.nameDate }"
            @click="toggleNameDate(item.nameDate)"
          >
            {{ item.nameDate }} · {{ item.count }}
          </button>
        </div>
        <div class="task-actions">
          <el-input v-model="itemFilters.keyword" clearable placeholder="账户、项目或 ID" style="width: 180px" @change="loadItems(1)" @clear="loadItems(1)" />
          <el-select v-model="itemFilters.copyright" clearable placeholder="版权" style="width: 110px" @change="loadItems(1)">
            <el-option label="番茄" value="番茄" />
            <el-option label="点众" value="点众" />
          </el-select>
          <el-select v-model="itemFilters.tier" clearable placeholder="档位" style="width: 110px" @change="loadItems(1)">
            <el-option v-for="tier in tierOptions" :key="tier" :label="tier" :value="tier" />
          </el-select>
          <el-date-picker v-model="itemFilters.createStart" type="date" value-format="YYYY-MM-DD" format="YYYY-MM-DD" placeholder="创建起" clearable style="width: 140px" @change="loadItems(1)" />
          <el-date-picker v-model="itemFilters.createEnd" type="date" value-format="YYYY-MM-DD" format="YYYY-MM-DD" placeholder="创建止" clearable style="width: 140px" @change="loadItems(1)" />
          <el-select v-model="itemFilters.costMode" style="width: 120px" @change="loadItems(1)">
            <el-option label="全部消耗" value="" />
            <el-option label="无消耗" value="zero" />
            <el-option label="有消耗" value="positive" />
          </el-select>
          <el-select v-model="itemStatus" style="width: 120px" @change="loadItems(1)">
            <el-option label="未删除" value="pending" />
            <el-option label="全部候选" value="" />
            <el-option label="已删除" value="deleted" />
            <el-option label="删除失败" value="failed" />
          </el-select>
          <el-button :loading="itemLoading" @click="loadItems(itemPage)">刷新名单</el-button>
          <el-button v-if="current.status === 'running' || current.status === 'deleting'" type="danger" @click="stopTask(current)">停止</el-button>
          <el-button type="danger" :disabled="!selected.length || busyTask" @click="removeSelected">删除勾选</el-button>
          <el-button type="danger" plain :disabled="!itemSummary.pending || busyTask" @click="removeFiltered">
            删除筛选出的 {{ itemSummary.pending }} 个
          </el-button>
          <el-button type="danger" plain :disabled="!current.pending || busyTask" @click="removeAll">删除全部未删</el-button>
        </div>
      </div>
      <el-table ref="itemTable" :data="items" v-loading="itemLoading" border height="460" row-key="id" @selection-change="onSelect">
        <el-table-column type="selection" width="42" :selectable="canSelect" />
        <el-table-column prop="accountName" label="账户" min-width="120" show-overflow-tooltip />
        <el-table-column prop="projectName" label="项目" min-width="240" show-overflow-tooltip />
        <el-table-column prop="tier" label="档位" width="70" align="center" />
        <el-table-column prop="copyright" label="版权" width="70" align="center" />
        <el-table-column prop="nameDate" label="名字日期" width="90" align="center" />
        <el-table-column prop="createTime" label="创建时间" width="160" align="center" />
        <el-table-column label="窗口消耗" width="100" align="right">
          <template #default="{ row }">{{ moneyText(row.cost) }}</template>
        </el-table-column>
        <el-table-column label="窗口 ROI" width="90" align="right">
          <template #default="{ row }">{{ moneyText(row.roi) }}</template>
        </el-table-column>
        <el-table-column prop="reason" label="原因" min-width="180" show-overflow-tooltip />
        <el-table-column label="删除" width="120" show-overflow-tooltip>
          <template #default="{ row }">{{ deleteText(row) }}</template>
        </el-table-column>
      </el-table>
      <div class="page-pagination-box">
        <el-pagination
          background
          layout="total, prev, pager, next"
          :total="itemTotal"
          :page-size="itemPageSize"
          :current-page="itemPage"
          @current-change="loadItems"
        />
      </div>
    </el-dialog>
  </div>
</template>

<script setup name="novelOceanCleanup">
import request from "@/request"

const tierOptions = ["1.9", "2.9", "3.9", "9.9", "29.9", "39.9"]

const emptyForm = () => ({
  id: 0,
  name: "",
  spendDays: 90,
  minAgeDays: 14,
  nameDate: "",
  createStart: "",
  createEnd: "",
  copyrights: [],
  tiers: [],
  maxCost: 0,
  roiEnabled: false,
  maxRoi: 0.8,
  roiMaxCost: 50,
})

const strategies = ref([])
const tasks = ref([])
const loading = ref(false)
const saving = ref(false)
const editorVisible = ref(false)
const form = ref(emptyForm())
const taskVisible = ref(false)
const current = ref(null)
const items = ref([])
const itemTotal = ref(0)
const itemPage = ref(1)
const itemPageSize = 50
const itemStatus = ref("pending")
const itemLoading = ref(false)
const selected = ref([])
const itemSummary = ref({ pending: 0, zeroCost: 0, positiveCost: 0, costSum: 0 })
const nameDates = ref([])
const emptyItemFilters = () => ({ keyword: "", copyright: "", tier: "", nameDate: "", createStart: "", createEnd: "", costMode: "" })
const itemFilters = ref(emptyItemFilters())
let timer = 0

const busy = computed(() => tasks.value.some((item) => item.status === "running" || item.status === "deleting"))

const ruleText = computed(() => {
  const row = form.value
  const bits = [`消耗和 ROI 按最近 ${row.spendDays} 天累计`]
  if (row.createStart && row.createEnd) bits.push(`只扫创建于 ${row.createStart} 到 ${row.createEnd} 的项目`)
  else if (row.nameDate) bits.push(`只扫名字日期 ${row.nameDate}`)
  else bits.push(`最近 ${row.minAgeDays} 天创建的不动，只扫更早、并且创建日还在这 ${row.spendDays} 天里的项目`)
  if (row.createStart || row.nameDate) bits.push(`最近 ${row.minAgeDays} 天创建的仍然不动`)
  bits.push(Number(row.maxCost) <= 0 ? "这段时间有消耗就保留，没有消耗的进入候选" : `这段时间消耗不超过 ${row.maxCost} 元的进入候选`)
  if (row.roiEnabled) bits.push(`消耗不超过 ${row.roiMaxCost} 元且计费当日付费 ROI 不超过 ${row.maxRoi} 的也进入候选`)
  return `${bits.join("。")}。`
})

const taskTitle = computed(() => (current.value ? `候选项目 · ${current.value.strategyName}` : "候选项目"))
const busyTask = computed(() => current.value && (current.value.status === "running" || current.value.status === "deleting"))

function moneyText(value) {
  if (value == null || value === "") return "—"
  const n = Number(value)
  return Number.isFinite(n) ? n.toFixed(2) : "—"
}

function deleteText(row) {
  if (row.deleteStatus === "deleted") return "已删除"
  if (row.deleteStatus === "failed") return row.deleteMessage || "失败"
  return "未删除"
}

function canSelect(row) {
  return row.deleteStatus !== "deleted"
}

function onSelect(rows) {
  selected.value = rows
}

function openCreate() {
  form.value = emptyForm()
  editorVisible.value = true
}

function openEdit(row) {
  const config = row.config || {}
  form.value = {
    id: row.id,
    name: row.name,
    spendDays: config.spendDays,
    minAgeDays: config.minAgeDays,
    nameDate: config.nameDate || "",
    createStart: config.createStart || "",
    createEnd: config.createEnd || "",
    copyrights: [...(config.copyrights || [])],
    tiers: [...(config.tiers || [])],
    maxCost: config.maxCost,
    roiEnabled: !!config.roiEnabled,
    maxRoi: config.maxRoi,
    roiMaxCost: config.roiMaxCost,
  }
  editorVisible.value = true
}

async function loadStrategies() {
  const res = await request({ url: "/admin-api/oceanengine/cleanup/strategies" })
  if (res.code !== 0) {
    ElMessage.error(res.msg || "读取清理策略失败")
    return
  }
  strategies.value = res.data || []
}

async function loadTasks(quiet = false) {
  const res = await request({ url: "/admin-api/oceanengine/cleanup/tasks" })
  if (res.code !== 0) {
    if (!quiet) ElMessage.error(res.msg || "读取清理任务失败")
    return
  }
  tasks.value = res.data || []
  if (current.value) {
    const fresh = tasks.value.find((item) => item.id === current.value.id)
    if (fresh) current.value = fresh
  }
}

async function reload() {
  loading.value = true
  try {
    await Promise.all([loadStrategies(), loadTasks()])
  } finally {
    loading.value = false
  }
}

async function saveStrategy() {
  const row = form.value
  saving.value = true
  try {
    const res = await request({
      url: row.id ? `/admin-api/oceanengine/cleanup/strategies/${row.id}` : "/admin-api/oceanengine/cleanup/strategies",
      method: row.id ? "PUT" : "POST",
      data: { ...row },
    })
    if (res.code !== 0) {
      ElMessage.error(res.msg || "保存失败")
      return
    }
    ElMessage.success("策略已保存")
    editorVisible.value = false
    await loadStrategies()
  } finally {
    saving.value = false
  }
}

async function confirmBox(message, title, options) {
  try {
    await ElMessageBox.confirm(message, title, options)
    return true
  } catch {
    return false
  }
}

async function removeStrategy(row) {
  const confirmed = await confirmBox(`删除清理策略「${row.name}」？已经扫出来的任务还在。`, "删除策略", { type: "warning" })
  if (!confirmed) return
  const res = await request({ url: `/admin-api/oceanengine/cleanup/strategies/${row.id}`, method: "DELETE" })
  if (res.code !== 0) {
    ElMessage.error(res.msg || "删除失败")
    return
  }
  ElMessage.success("策略已删除")
  await loadStrategies()
}

async function runStrategy(row) {
  const confirmed = await confirmBox(`用「${row.name}」扫描在用账户。这一步只出候选名单，不会删除项目。`, "开始扫描")
  if (!confirmed) return
  const res = await request({ url: `/admin-api/oceanengine/cleanup/strategies/${row.id}/run`, method: "POST" })
  if (res.code !== 0) {
    ElMessage.error(res.msg || "开始扫描失败")
    return
  }
  ElMessage.success("已开始扫描")
  await loadTasks()
  if (res.data) openTask(res.data)
}

async function stopTask(row) {
  const res = await request({ url: `/admin-api/oceanengine/cleanup/tasks/${row.id}/stop`, method: "POST" })
  if (res.code !== 0) {
    ElMessage.error(res.msg || "停止失败")
    return
  }
  ElMessage.success("正在停止")
  await loadTasks()
}

function itemParams(page) {
  return {
    page,
    pageSize: itemPageSize,
    deleteStatus: itemStatus.value,
    ...itemFilters.value,
  }
}

function toggleNameDate(nameDate) {
  itemFilters.value.nameDate = itemFilters.value.nameDate === nameDate ? "" : nameDate
  loadItems(1)
}

async function openTask(row) {
  current.value = row
  taskVisible.value = true
  itemStatus.value = "pending"
  itemFilters.value = emptyItemFilters()
  selected.value = []
  await loadItems(1)
}

function closeTask() {
  current.value = null
  items.value = []
  selected.value = []
}

async function loadItems(page, quiet = false) {
  if (!current.value) return
  itemPage.value = page
  if (!quiet) itemLoading.value = true
  try {
    const res = await request({
      url: `/admin-api/oceanengine/cleanup/tasks/${current.value.id}/items`,
      params: itemParams(page),
    })
    if (res.code !== 0) {
      if (!quiet) ElMessage.error(res.msg || "读取候选失败")
      return
    }
    items.value = (res.data && res.data.list) || []
    itemTotal.value = (res.data && res.data.total) || 0
    itemSummary.value = (res.data && res.data.summary) || { pending: 0, zeroCost: 0, positiveCost: 0, costSum: 0 }
    nameDates.value = (res.data && res.data.nameDates) || []
    if (!quiet) selected.value = []
  } finally {
    itemLoading.value = false
  }
}

async function removeSelected() {
  if (!current.value || !selected.value.length) return
  const confirmed = await confirmBox(
    `删除勾选的 ${selected.value.length} 个巨量项目。删的是巨量上的项目，不能恢复。`,
    "删除巨量项目",
    { type: "warning", confirmButtonText: "删除" },
  )
  if (!confirmed) return
  const res = await request({
    url: `/admin-api/oceanengine/cleanup/tasks/${current.value.id}/delete`,
    method: "POST",
    data: { itemIds: selected.value.map((item) => item.id) },
  })
  if (res.code !== 0) {
    ElMessage.error(res.msg || "删除失败")
    return
  }
  ElMessage.success(`开始删除 ${res.data.count} 个`)
  await loadTasks()
}

async function removeFiltered() {
  if (!current.value || !itemSummary.value.pending) return
  const confirmed = await confirmBox(
    `删除当前筛选出的 ${itemSummary.value.pending} 个还没删的巨量项目。删的是巨量上的项目，不能恢复。`,
    "删除筛选出的项目",
    { type: "warning", confirmButtonText: "删除" },
  )
  if (!confirmed) return
  const res = await request({
    url: `/admin-api/oceanengine/cleanup/tasks/${current.value.id}/delete`,
    method: "POST",
    data: { filtered: true, filters: { ...itemFilters.value } },
  })
  if (res.code !== 0) {
    ElMessage.error(res.msg || "删除失败")
    return
  }
  ElMessage.success(`开始删除 ${res.data.count} 个`)
  await loadTasks()
}

async function removeAll() {
  if (!current.value) return
  const confirmed = await confirmBox(
    `删除这份名单里还没删掉的 ${current.value.pending} 个巨量项目。删的是巨量上的项目，不能恢复。`,
    "删除全部未删项目",
    { type: "warning", confirmButtonText: "删除" },
  )
  if (!confirmed) return
  const res = await request({
    url: `/admin-api/oceanengine/cleanup/tasks/${current.value.id}/delete`,
    method: "POST",
    data: { all: true },
  })
  if (res.code !== 0) {
    ElMessage.error(res.msg || "删除失败")
    return
  }
  ElMessage.success(`开始删除 ${res.data.count} 个`)
  await loadTasks()
}

function tick() {
  const live = tasks.value.some((item) => item.status === "running" || item.status === "deleting")
  const dialogLive = current.value && (current.value.status === "running" || current.value.status === "deleting")
  if (!live && !dialogLive) return
  loadTasks(true).catch(() => {})
  if (dialogLive) loadItems(itemPage.value, true).catch(() => {})
}

onMounted(async () => {
  await reload()
  timer = window.setInterval(tick, 2000)
})

onUnmounted(() => {
  if (timer) window.clearInterval(timer)
})
</script>

<style scoped lang="scss">
@use "../novel-page.scss";

.ocean-cleanup.page-container {
  overflow: hidden;

  .strategy-box {
    flex: none;
    height: 220px;
  }

  .task-box {
    flex: 1;
    min-height: 180px;
  }

  .section-title {
    flex-shrink: 0;
    margin: 14px 0 8px;
    font-size: 14px;
    font-weight: 650;
  }
}

.page-table-header {
  align-items: center;
}

.page-table-header-left {
  display: flex;
  align-items: center;
  gap: 12px;
}

.hint {
  color: var(--el-text-color-secondary);
  font-size: 13px;
  line-height: 1.5;
}

.empty-box {
  padding: 28px 0;
  color: var(--el-text-color-secondary);
}

.empty-box p {
  margin: 0 0 12px;
}

.ops {
  display: inline-flex;
  align-items: center;
  gap: 8px;

  :deep(.el-button + .el-button) {
    margin-left: 0;
  }
}

.rule {
  margin: 0 0 16px;
}

.field-hint {
  display: block;
  margin-top: 4px;
  color: var(--el-text-color-secondary);
  font-size: 12px;
  line-height: 1.4;
}

.task-head {
  margin-bottom: 12px;
}

.task-head .hint {
  margin: 0 0 6px;
}

.task-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 8px;
}

.date-range {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
}

.date-range :deep(.el-date-editor) {
  flex: 1;
}

.date-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 8px 0;
}

.date-chip {
  border: 1px solid var(--el-border-color);
  background: var(--el-fill-color-blank);
  color: var(--el-text-color-regular);
  border-radius: 999px;
  padding: 2px 10px;
  font-size: 12px;
  cursor: pointer;
}

.date-chip.on {
  border-color: var(--el-color-primary);
  color: var(--el-color-primary);
  background: var(--el-color-primary-light-9);
}
</style>
