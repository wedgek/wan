<template>
  <div class="page-container novel-page has-toolbar novel-auto-intake">
    <div class="page-filter-box filter-bar">
      <div class="page-filter-left filters-wrap">
        <el-radio-group v-model="source">
          <el-radio-button value="dianzhong">点众</el-radio-button>
          <el-radio-button value="fanqie">番茄</el-radio-button>
        </el-radio-group>
        <el-select v-model="strategyId" placeholder="策略配置" class="filter-select">
          <el-option v-for="item in strategies" :key="item.id" :label="item.name" :value="item.id" />
        </el-select>
      </div>
    </div>

    <div class="intake-card">
      <p class="lead">把 Cursor 刚拉好的投放素材表导进来。只处理「新书」，已在投的会记在这批任务里并跳过。</p>
      <p class="muted">{{ strategyHint }}</p>
      <el-upload
        drag
        :auto-upload="false"
        :show-file-list="false"
        accept=".xlsx"
        :on-change="onFile"
      >
        <el-icon class="upload-icon"><UploadFilled /></el-icon>
        <div class="el-upload__text">把 xlsx 拖到这里，或<em>点击选择</em></div>
      </el-upload>
      <el-button type="primary" class="submit-btn" :loading="uploading" :disabled="!file" @click="submit">
        提交这批表
      </el-button>
      <p v-if="fileName" class="file-name">已选 {{ fileName }}</p>
    </div>
  </div>
</template>

<script setup name="novelAutoIntake">
import { computed, onMounted, ref } from "vue"
import { ElMessage } from "element-plus"
import { UploadFilled } from "@element-plus/icons-vue"
import { useRouter } from "vue-router"
import request from "@/request"

const router = useRouter()
const source = ref("dianzhong")
const strategyId = ref(0)
const strategies = ref([])
const file = ref(null)
const fileName = ref("")
const uploading = ref(false)

const currentStrategy = computed(() => strategies.value.find((item) => item.id === strategyId.value) || null)
const strategyHint = computed(() => {
  const item = currentStrategy.value
  if (!item) return "还没有策略配置，先到策略配置页保存一条。"
  return item.enabled ? "这条策略已开启，导入后会开始打链接。" : "这条策略还没开启，导入后会停在待开启，打开开关后再往下走。"
})

async function loadOptions() {
  const res = await request({ url: "/admin-api/novel/auto/options" })
  if (res.code !== 0) {
    ElMessage.error(res.msg || "读取失败")
    return
  }
  strategies.value = res.data.strategies || []
  if (!strategyId.value && strategies.value[0]) strategyId.value = strategies.value[0].id
}

function onFile(uploadFile) {
  const raw = uploadFile && uploadFile.raw
  if (!raw) return
  file.value = raw
  fileName.value = raw.name || ""
}

async function submit() {
  if (!file.value) {
    ElMessage.error("请先选择表格")
    return
  }
  if (!strategyId.value) {
    ElMessage.error("请选择策略")
    return
  }
  uploading.value = true
  try {
    const data = new FormData()
    data.append("file", file.value)
    data.append("source", source.value)
    data.append("strategyId", String(strategyId.value))
    const res = await request({ url: "/admin-api/novel/auto/intake", method: "POST", data, timeout: 60000 })
    if (res.code !== 0) {
      ElMessage.error(res.msg || "导入失败")
      return
    }
    ElMessage.success(res.data.message || "已导入")
    file.value = null
    fileName.value = ""
    router.push("/novel/auto-tasks")
  } finally {
    uploading.value = false
  }
}

onMounted(loadOptions)
</script>

<style scoped>
.intake-card {
  max-width: 640px;
  background: #fff;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 10px;
  padding: 24px;
}
.lead {
  margin: 0 0 8px;
  line-height: 1.6;
}
.muted {
  margin: 0 0 16px;
  color: var(--el-text-color-secondary);
  font-size: 13px;
}
.upload-icon {
  font-size: 40px;
  color: var(--el-color-primary);
  margin-bottom: 8px;
}
.submit-btn {
  margin-top: 16px;
}
.file-name {
  margin: 8px 0 0;
  color: var(--el-text-color-regular);
}
.filter-select {
  width: 220px;
}
</style>
