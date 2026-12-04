<template>
  <div class="page-container novel-page has-toolbar novel-auto-strategies">
    <div class="page-table-header">
      <div class="page-table-header-left">
        <el-button type="primary" :icon="$icons.Plus" @click="openStrategy(null)">新建策略</el-button>
        <el-button :icon="$icons.Refresh" :loading="loading" @click="loadOptions">刷新</el-button>
      </div>
      <div class="page-table-header-actions">
        <span class="today-badge">打开后自动监测。关掉会停掉正在搭建的计划，排队中的书暂停，再打开从排队继续。</span>
      </div>
    </div>
    <div class="page-table-box table-wrap">
      <el-table :data="strategies" v-loading="loading" border height="100%" :header-cell-style="{ 'text-align': 'center' }">
        <el-table-column prop="name" label="策略" min-width="140" show-overflow-tooltip />
        <el-table-column label="版权" width="90" align="center">
          <template #default="{ row }">
            <el-tag v-if="row.copyright" size="small">{{ row.copyright }}</el-tag>
            <span v-else>未分版权</span>
          </template>
        </el-table-column>
        <el-table-column label="监测" width="90" align="center">
          <template #default="{ row }">
            <el-switch :model-value="row.enabled" @change="(on) => toggle(row, on)" />
          </template>
        </el-table-column>
        <el-table-column label="打链接" width="110" align="center">
          <template #default="{ row }">{{ row.linkPerMinute }} 条/分钟</template>
        </el-table-column>
        <el-table-column label="同时执行" width="100" align="center">
          <template #default="{ row }">{{ row.bookConcurrency || 1 }} 本</template>
        </el-table-column>
        <el-table-column label="上传" width="110" align="center">
          <template #default="{ row }">{{ row.convertMd5 ? "转 MD5" : "原文件" }}</template>
        </el-table-column>
        <el-table-column label="商品库" min-width="160" show-overflow-tooltip>
          <template #default="{ row }">{{ libraryText(row) }}</template>
        </el-table-column>
        <el-table-column label="搭建" min-width="160" show-overflow-tooltip>
          <template #default="{ row }">{{ launchName(row.source === "fanqie" ? row.fanqieLaunchStrategyId : row.dianzhongLaunchStrategyId) }}</template>
        </el-table-column>
        <el-table-column label="最近一次" min-width="180" show-overflow-tooltip>
          <template #default="{ row }">{{ row.lastMessage || "还没有导入记录" }}</template>
        </el-table-column>
        <el-table-column label="操作" width="120" align="center" fixed="right">
          <template #default="{ row }">
            <el-button type="primary" link @click="openStrategy(row)">编辑</el-button>
            <el-button type="danger" link @click="removeStrategy(row)">删除</el-button>
          </template>
        </el-table-column>
        <template #empty>
          <div class="empty-box">
            <p>还没有策略</p>
            <el-button type="primary" @click="openStrategy(null)">新建一条</el-button>
          </div>
        </template>
      </el-table>
    </div>

    <el-dialog v-model="visible" :title="form.id ? '编辑策略' : '新建策略'" width="640px" destroy-on-close>
      <el-form label-width="132px">
        <el-form-item label="名称">
          <el-input v-model="form.name" maxlength="40" placeholder="例如：点众晚间" />
        </el-form-item>
        <el-form-item label="版权">
          <el-radio-group v-model="form.source">
            <el-radio value="dianzhong">点众</el-radio>
            <el-radio value="fanqie">番茄</el-radio>
          </el-radio-group>
        </el-form-item>
        <el-form-item label="开启">
          <el-switch v-model="form.enabled" />
          <span class="field-hint">打开后自动接这个版权的新书</span>
        </el-form-item>
        <el-form-item :label="form.source === 'fanqie' ? '番茄应用' : '点众账号'">
          <el-select v-model="activeChannelId" clearable placeholder="不选则用第一个" style="width: 100%">
            <el-option v-for="item in activeChannels" :key="item.id" :label="item.label || item.id" :value="item.id" />
          </el-select>
        </el-form-item>
        <el-form-item label="搭建策略">
          <el-select v-model="activeLaunchId" clearable placeholder="选择批量基建策略" style="width: 100%">
            <el-option v-for="item in launchOptions(form.source === 'fanqie' ? '番茄' : '点众')" :key="item.id" :label="strategyOption(item)" :value="item.id" />
          </el-select>
        </el-form-item>
        <el-form-item label="打链接限速">
          <el-input-number v-model="form.linkPerMinute" :min="1" :max="120" />
          <span class="field-hint">条/分钟</span>
        </el-form-item>
        <el-form-item label="同时执行">
          <el-input-number v-model="form.bookConcurrency" :min="1" :max="5" />
          <span class="field-hint">本。书再多也按这个数排队，不会一次全打出去</span>
        </el-form-item>
        <el-form-item label="上传转 MD5">
          <el-switch v-model="form.convertMd5" />
          <span class="field-hint">关闭时按原文件上传</span>
        </el-form-item>
        <el-form-item label="商品库">
          <el-radio-group v-model="form.productLibraryMode">
            <el-radio value="random">随机自动搭建库</el-radio>
            <el-radio value="fixed">指定一个库</el-radio>
          </el-radio-group>
        </el-form-item>
        <el-form-item v-if="form.productLibraryMode === 'fixed'" label="指定商品库">
          <el-select v-model="form.productPlatformId" placeholder="选择商品库" style="width: 100%">
            <el-option v-for="item in libraries" :key="item.id" :label="item.name" :value="item.id" />
          </el-select>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="visible = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="save">保存</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup name="novelAutoStrategies">
import { computed, onMounted, reactive, ref } from "vue"
import { ElMessage, ElMessageBox } from "element-plus"
import request from "@/request"

const strategies = ref([])
const launchStrategies = ref([])
const dianzhongChannels = ref([])
const fanqieChannels = ref([])
const libraries = ref([])
const visible = ref(false)
const saving = ref(false)
const loading = ref(false)
const form = reactive(emptyForm())

function emptyForm() {
  return {
    id: 0,
    name: "",
    enabled: false,
    intervalMinutes: 60,
    dianzhongDir: "E:\\点众小说\\拉书",
    fanqieDir: "E:\\番茄小说\\拉书",
    dianzhongChannelId: "",
    fanqieChannelId: "",
    dianzhongLaunchStrategyId: 0,
    fanqieLaunchStrategyId: 0,
    convertMd5: false,
    source: "dianzhong",
    linkPerMinute: 30,
    bookConcurrency: 1,
    productLibraryMode: "random",
    productPlatformId: "",
  }
}

function strategyOption(item) {
  return item.copyrightOwner ? `${item.name} · ${item.copyrightOwner}` : item.name
}

const activeChannels = computed(() => (form.source === "fanqie" ? fanqieChannels.value : dianzhongChannels.value))
const activeChannelId = computed({
  get: () => (form.source === "fanqie" ? form.fanqieChannelId : form.dianzhongChannelId),
  set: (value) => {
    if (form.source === "fanqie") form.fanqieChannelId = value || ""
    else form.dianzhongChannelId = value || ""
  },
})
const activeLaunchId = computed({
  get: () => (form.source === "fanqie" ? form.fanqieLaunchStrategyId : form.dianzhongLaunchStrategyId),
  set: (value) => {
    if (form.source === "fanqie") form.fanqieLaunchStrategyId = Number(value) || 0
    else form.dianzhongLaunchStrategyId = Number(value) || 0
  },
})

function launchOptions(owner) {
  return launchStrategies.value.filter((item) => !item.copyrightOwner || item.copyrightOwner === owner)
}

function launchName(id) {
  const hit = launchStrategies.value.find((item) => item.id === id)
  return hit ? strategyOption(hit) : "未选择"
}

function libraryText(row) {
  if (row.productLibraryMode !== "fixed") return "随机自动搭建库"
  const hit = libraries.value.find((item) => item.id === row.productPlatformId)
  return hit ? hit.name : "指定库"
}

async function loadOptions() {
  loading.value = true
  try {
    const res = await request({ url: "/admin-api/novel/auto/options" })
    if (res.code !== 0) {
      ElMessage.error(res.msg || "读取失败")
      return
    }
    strategies.value = res.data.strategies || []
    launchStrategies.value = res.data.launchStrategies || []
    dianzhongChannels.value = res.data.dianzhongChannels || []
    fanqieChannels.value = res.data.fanqieChannels || []
    libraries.value = res.data.libraries || []
  } finally {
    loading.value = false
  }
}

function openStrategy(item) {
  Object.assign(form, emptyForm(), item || {})
  if (!item) form.id = 0
  visible.value = true
}

async function save() {
  if (!String(form.name || "").trim()) {
    ElMessage.error("请填写策略名称")
    return
  }
  saving.value = true
  try {
    const url = form.id ? `/admin-api/novel/auto/strategies/${form.id}` : "/admin-api/novel/auto/strategies"
    const res = await request({ url, method: "POST", data: { ...form } })
    if (res.code !== 0) {
      ElMessage.error(res.msg || "保存失败")
      return
    }
    visible.value = false
    ElMessage.success("已保存")
    await loadOptions()
  } finally {
    saving.value = false
  }
}

async function toggle(item, enabled) {
  const res = await request({
    url: `/admin-api/novel/auto/strategies/${item.id}`,
    method: "POST",
    data: { ...item, enabled },
  })
  if (res.code !== 0) {
    ElMessage.error(res.msg || "保存失败")
    return
  }
  await loadOptions()
}

async function removeStrategy(row) {
  await ElMessageBox.confirm(`删除策略「${row.name}」？已有任务记录会留着。`, "删除策略")
  const res = await request({ url: `/admin-api/novel/auto/strategies/${row.id}/delete`, method: "POST" })
  if (res.code !== 0) {
    ElMessage.error(res.msg || "删除失败")
    return
  }
  if (form.id === row.id) visible.value = false
  await loadOptions()
}

onMounted(loadOptions)
</script>

<style scoped>
.field-hint {
  margin-left: 8px;
  color: var(--el-text-color-secondary);
}
.empty-box {
  padding: 28px 0;
  text-align: center;
}
.empty-box p {
  margin: 0 0 12px;
}
</style>
