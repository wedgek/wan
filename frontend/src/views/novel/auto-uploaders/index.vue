<template>
  <div class="page-container novel-page has-toolbar novel-auto-uploaders">
    <div class="page-table-header">
      <div class="page-table-header-left">
        <el-button type="primary" :icon="$icons.Plus" @click="openUploader(null)">添加设备</el-button>
        <el-button class="uploader-refresh" @click="loadList">
          <el-icon class="refresh-icon" :class="{ spinning: loading }"><component :is="$icons.Refresh" /></el-icon>
          <span>刷新</span>
        </el-button>
      </div>
    </div>
    <div class="page-table-box table-wrap">
      <el-table :data="rows" v-loading="loading" border height="100%" :header-cell-style="{ 'text-align': 'center' }">
        <el-table-column label="开启/关闭" width="110" align="center">
          <template #default="{ row }">
            <el-switch :model-value="row.enabled" @change="(on) => toggle(row, on)" />
          </template>
        </el-table-column>
        <el-table-column prop="name" label="设备名称" min-width="140" align="center" show-overflow-tooltip />
        <el-table-column label="在线" width="100" align="center">
          <template #default="{ row }">
            <el-tag :type="row.online ? 'success' : 'info'" size="small">{{ presence(row) }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="版权" width="90" align="center">
          <template #default="{ row }">{{ row.copyright || "不限" }}</template>
        </el-table-column>
        <el-table-column label="同时上传" width="100" align="center">
          <template #default="{ row }">{{ row.capacity || 1 }} 本</template>
        </el-table-column>
        <el-table-column label="已分" width="90" align="center">
          <template #default="{ row }">{{ row.assigned || 0 }} 本</template>
        </el-table-column>
        <el-table-column label="在执行" width="90" align="center">
          <template #default="{ row }">{{ row.running || 0 }} 个</template>
        </el-table-column>
        <el-table-column label="设备编号" min-width="170" align="center">
          <template #default="{ row }">
            <div class="center-cell">
              <span class="mono">{{ row.deviceId }}</span>
              <el-button link type="primary" @click="copyText(row.deviceId)">复制</el-button>
            </div>
          </template>
        </el-table-column>
        <el-table-column label="密钥" min-width="420" align="center">
          <template #default="{ row }">
            <div class="center-cell">
              <span class="mono secret">{{ row.secret }}</span>
              <el-button link type="primary" @click="copyText(row.secret)">复制</el-button>
            </div>
          </template>
        </el-table-column>
        <el-table-column label="操作" width="180" align="center">
          <template #default="{ row }">
            <el-button type="primary" link @click="openUploader(row)">编辑</el-button>
            <el-button type="primary" link @click="resetSecret(row)">重置密钥</el-button>
            <el-button type="danger" link @click="removeUploader(row)">删除</el-button>
          </template>
        </el-table-column>
        <template #empty>
          <div class="empty-box">
            <p>还没有设备</p>
            <el-button type="primary" @click="openUploader(null)">添加设备</el-button>
          </div>
        </template>
      </el-table>
    </div>

    <el-dialog v-model="visible" :title="form.id ? '编辑设备' : '添加设备'" width="520px" destroy-on-close>
      <el-form label-width="96px">
        <el-form-item label="设备名称">
          <el-input v-model="form.name" maxlength="40" placeholder="例如：办公室这台" />
        </el-form-item>
        <el-form-item label="开启">
          <el-switch v-model="form.enabled" />
          <span class="field-hint">关掉后不再给这台新书</span>
        </el-form-item>
        <el-form-item label="版权">
          <el-radio-group v-model="form.source">
            <el-radio value="all">不限</el-radio>
            <el-radio value="dianzhong">点众</el-radio>
            <el-radio value="fanqie">番茄</el-radio>
          </el-radio-group>
        </el-form-item>
        <el-form-item label="同时上传">
          <el-input-number v-model="form.capacity" :min="1" :max="3" />
          <span class="field-hint">本，传完再补</span>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="visible = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="save">保存</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup name="novelAutoUploaders">
import { onMounted, onUnmounted, reactive, ref } from "vue"
import { ElMessage, ElMessageBox } from "element-plus"
import request from "@/request"
import { copyText } from "../shared"

const rows = ref([])
const visible = ref(false)
const saving = ref(false)
const loading = ref(false)
const form = reactive(emptyForm())
let timer = 0

function emptyForm() {
  return {
    id: 0,
    name: "",
    enabled: true,
    capacity: 1,
    source: "all",
  }
}

function presence(row) {
  if (row.online) return "在线"
  if (row.lastSeenAt) return "离线"
  return "未连接"
}

async function loadList(quiet) {
  const started = Date.now()
  if (!quiet) loading.value = true
  try {
    const res = await request({ url: "/admin-api/novel/auto/uploaders" })
    if (res.code !== 0) {
      if (!quiet) ElMessage.error(res.msg || "读取失败")
      return
    }
    rows.value = res.data || []
  } finally {
    if (!quiet) {
      const wait = 450 - (Date.now() - started)
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
      loading.value = false
    }
  }
}

function openUploader(item) {
  Object.assign(form, emptyForm(), item ? {
    id: item.id,
    name: item.name,
    enabled: item.enabled,
    capacity: item.capacity || 1,
    source: item.source || "all",
  } : {})
  if (!item) form.id = 0
  visible.value = true
}

async function save() {
  if (!String(form.name || "").trim()) {
    ElMessage.error("请填写名称")
    return
  }
  saving.value = true
  try {
    const url = form.id ? `/admin-api/novel/auto/uploaders/${form.id}` : "/admin-api/novel/auto/uploaders"
    const payload = { ...form, source: form.source === "all" ? "" : form.source }
    const res = await request({ url, method: "POST", data: payload })
    if (res.code !== 0) {
      ElMessage.error(res.msg || "保存失败")
      return
    }
    visible.value = false
    ElMessage.success(form.id ? "已保存" : "已添加，编号和密钥在列表里")
    await loadList()
  } finally {
    saving.value = false
  }
}

async function toggle(row, enabled) {
  const res = await request({
    url: `/admin-api/novel/auto/uploaders/${row.id}`,
    method: "POST",
    data: { ...row, enabled },
  })
  if (res.code !== 0) {
    ElMessage.error(res.msg || "保存失败")
    return
  }
  await loadList(true)
}

async function resetSecret(row) {
  try {
    await ElMessageBox.confirm(`重置「${row.name}」的密钥？旧密钥马上失效，本机程序要换成新的。`, "重置密钥")
  } catch {
    return
  }
  const res = await request({ url: `/admin-api/novel/auto/uploaders/${row.id}/reset-secret`, method: "POST" })
  if (res.code !== 0) {
    ElMessage.error(res.msg || "重置失败")
    return
  }
  ElMessage.success("已重置，请复制新密钥")
  await loadList()
}

async function removeUploader(row) {
  try {
    await ElMessageBox.confirm(`删除「${row.name}」？还没开始的书会改派，正在传的书按掉线收回。`, "删除上传器")
  } catch {
    return
  }
  const res = await request({ url: `/admin-api/novel/auto/uploaders/${row.id}/delete`, method: "POST" })
  if (res.code !== 0) {
    ElMessage.error(res.msg || "删除失败")
    return
  }
  if (form.id === row.id) visible.value = false
  await loadList()
}

onMounted(() => {
  loadList()
  timer = window.setInterval(() => loadList(true), 5000)
})

onUnmounted(() => {
  if (timer) window.clearInterval(timer)
})
</script>

<style scoped>
.mono {
  font-variant-numeric: tabular-nums;
  margin-right: 4px;
}
.secret {
  word-break: break-all;
}
.center-cell {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
}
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
.uploader-refresh .refresh-icon {
  margin-right: 4px;
}
.uploader-refresh .refresh-icon.spinning {
  animation: uploader-spin 0.7s linear infinite;
}
@keyframes uploader-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
