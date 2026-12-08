<template>
  <el-dialog
    :model-value="modelValue"
    title="批量打链接"
    width="520px"
    destroy-on-close
    append-to-body
    @update:model-value="$emit('update:modelValue', $event)"
  >
    <el-form ref="formRef" :model="form" :rules="rules" label-width="96px">
      <el-form-item :label="isChangdu ? '应用' : '投放账号'" prop="channelId">
        <el-select v-model="form.channelId" :placeholder="isChangdu ? '请选择应用' : '请选择投放账号'" style="width: 100%" @change="loadTemplates">
          <el-option v-for="c in channels" :key="c.id" :label="c.label" :value="c.id" />
        </el-select>
      </el-form-item>
      <el-form-item label="书籍ID" prop="bookIds">
        <el-input
          v-model="form.bookIds"
          type="textarea"
          :rows="5"
          placeholder="一个或多个书籍 ID，换行或逗号分隔&#10;11010566526&#10;11010558571"
        />
      </el-form-item>
    </el-form>
    <p class="hint">{{ hintText }}</p>
    <p class="preview">{{ previewText }}</p>
    <p v-if="queueText" class="preview">{{ queueText }}</p>
    <template #footer>
      <el-button @click="$emit('update:modelValue', false)">取消</el-button>
      <el-button type="primary" :loading="saving" :disabled="!canSubmit" @click="submit">创建</el-button>
    </template>
  </el-dialog>
</template>

<script setup>
import request from "@/request"

const props = defineProps({
  modelValue: { type: Boolean, default: false },
  source: { type: String, default: "dianzhong" },
})

const emit = defineEmits(["update:modelValue", "created"])

const formRef = ref(null)
const saving = ref(false)
const queueText = ref("")
const channels = ref([])
const templates = ref([])
let queueTicket = 0
const form = reactive({
  channelId: "",
  bookIds: "",
})

const isChangdu = computed(() => props.source === "changdu")
const channelsUrl = computed(() =>
  isChangdu.value ? "/admin-api/novel/promo-links/changdu/channels" : "/admin-api/novel/promo-links/dianzhong/channels",
)
const createUrl = computed(() =>
  isChangdu.value
    ? "/admin-api/novel/promo-links/changdu/batch-create"
    : "/admin-api/novel/promo-links/dianzhong/batch-create",
)
const selectedAppName = computed(() => {
  const hit = channels.value.find((item) => item.id === form.channelId)
  return (hit && hit.label) || "小程序"
})
const hintText = computed(() =>
  isChangdu.value
    ? `起始章节默认第 1 章，回传走公共配置。链接名称：番茄-${selectedAppName.value}-公共配置-档位名。`
    : "起始章节默认第 1 集，回传走公共配置。链接名称：点众-倾心书馆-公共配置-档位名。超过每分钟 30 条会排队，打完再同步推广链接列表。",
)
const missingTplText = computed(() =>
  isChangdu.value
    ? "该应用没有投入使用的付费面板，请先到充值模板页从常读拉取并打开开关"
    : "该账号没有投入使用的充值模板，请先到充值模板页拉取并打开开关",
)

const rules = {
  channelId: [
    {
      required: true,
      trigger: "change",
      validator: (_rule, value, cb) => {
        if (value) return cb()
        cb(new Error(isChangdu.value ? "请选择应用" : "请选择投放账号"))
      },
    },
  ],
  bookIds: [{ required: true, message: "请填写书籍ID", trigger: "blur" }],
}

const bookIdList = computed(() => {
  const seen = new Set()
  const out = []
  for (const part of String(form.bookIds || "").split(/[\s,，;；]+/)) {
    const id = part.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
})

const previewText = computed(() => {
  const books = bookIdList.value.length
  const tpls = templates.value.length
  if (!books && !tpls) return isChangdu.value ? "请选择应用并填写书籍 ID" : "请选择投放账号并填写书籍 ID"
  if (!tpls) return missingTplText.value
  return `${books} 本书 × ${tpls} 个档位 = ${books * tpls} 条`
})

const canSubmit = computed(() => bookIdList.value.length > 0 && templates.value.length > 0)

async function loadChannels() {
  const res = await request({ url: channelsUrl.value })
  if (res.code === 0 && Array.isArray(res.data)) {
    channels.value = res.data
    if (!form.channelId && res.data[0]) form.channelId = res.data[0].id
  } else {
    channels.value = []
    ElMessage.error(res.msg || (isChangdu.value ? "未配置常读应用" : "未配置投放账号"))
  }
  await loadTemplates()
}

async function loadTemplates() {
  if (!form.channelId) {
    templates.value = []
    return
  }
  const res = await request({
    url: "/admin-api/novel/recharge-templates",
    params: { enabled: 1, source: props.source },
  })
  const list = res.code === 0 && Array.isArray(res.data) ? res.data : []
  const channelId = String(form.channelId)
  templates.value = list.filter((r) => !r.channelId || String(r.channelId) === channelId)
}

watch(
  () => props.modelValue,
  (open) => {
    if (!open) {
      queueTicket += 1
      queueText.value = ""
      return
    }
    form.channelId = channels.value[0]?.id || ""
    form.bookIds = ""
    queueText.value = ""
    loadChannels()
  },
)

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitDianzhongJob(jobId, planned, mine) {
  const count = Number(planned) || 30
  const cap = Math.min(2 * 60 * 60 * 1000, Math.ceil(count / 30) * 60000 + count * 1500 + 3 * 60000)
  const started = Date.now()
  let misses = 0
  while (Date.now() - started < cap) {
    if (mine !== queueTicket) return
    let res
    try {
      res = await request({
        url: `/admin-api/novel/promo-links/dianzhong/batch-jobs/${jobId}`,
        timeout: 15000,
      })
    } catch {
      misses += 1
      if (misses >= 5) {
        ElMessage.error("排队状态中断，请稍后刷新列表")
        return
      }
      await sleep(2000)
      continue
    }
    if (mine !== queueTicket) return
    misses = 0
    if (res.code !== 0) {
      ElMessage.error(res.msg || "创建失败")
      return
    }
    const job = res.data || {}
    if (job.status === "running") {
      queueText.value =
        job.phase === "sync"
          ? "链接已打完，正在同步推广链接列表"
          : `已打 ${job.createdCount || 0}/${job.planned || planned || 0}，超出每分钟 30 条的在排队`
      await sleep(2000)
      continue
    }
    queueText.value = ""
    if (job.status === "failed") {
      if (job.createdCount) {
        ElMessage.warning(job.warning || job.message || `已创建 ${job.createdCount} 条，其余失败`)
        emit("update:modelValue", false)
        emit("created", job)
        return
      }
      ElMessage.error(job.message || job.warning || "创建失败")
      return
    }
    const n = job.createdCount || 0
    ElMessage.success(n ? `已创建 ${n} 条` : "已提交创建")
    if (job.warning) ElMessage.warning(job.warning)
    emit("update:modelValue", false)
    emit("created", job)
    return
  }
  if (mine !== queueTicket) return
  queueText.value = ""
  ElMessage.warning("这批还在排队打，稍后刷新列表即可")
  emit("update:modelValue", false)
  emit("created")
}

async function submit() {
  const ok = await formRef.value?.validate().catch(() => false)
  if (!ok || !canSubmit.value) return
  saving.value = true
  const mine = queueTicket
  try {
    const res = await request({
      url: createUrl.value,
      method: "POST",
      timeout: isChangdu.value ? 180000 : 30000,
      data: {
        channelId: form.channelId,
        bookIds: form.bookIds,
      },
    })
    if (res.code !== 0) {
      ElMessage.error(res.msg || "创建失败")
      return
    }
    if (res.data?.jobId) {
      await waitDianzhongJob(res.data.jobId, res.data.planned, mine)
      return
    }
    const n = res.data?.createdCount || 0
    ElMessage.success(n ? `已创建 ${n} 条` : "已提交创建")
    if (res.data?.warning) ElMessage.warning(res.data.warning)
    emit("update:modelValue", false)
    emit("created", res.data)
  } catch {
    ElMessage.error("创建失败，请稍后重试")
  } finally {
    saving.value = false
  }
}
</script>

<style scoped>
.hint,
.preview {
  margin: 0 0 8px;
  font-size: 13px;
  color: var(--el-text-color-secondary);
  line-height: 1.5;
}
.preview {
  color: var(--el-color-primary);
}
</style>
