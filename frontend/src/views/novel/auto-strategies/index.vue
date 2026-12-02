<template>
  <div class="page-container novel-page has-toolbar novel-auto-strategies">
    <div class="strategy-list">
      <div v-for="item in strategies" :key="item.id" class="strategy-card">
        <div class="strategy-head">
          <strong>{{ item.name }}</strong>
          <el-tag :type="item.enabled ? 'success' : 'info'" size="small">{{ item.enabled ? "已开启" : "未开启" }}</el-tag>
        </div>
        <p>打链接每分钟 {{ item.linkPerMinute }} 条。上传{{ item.convertMd5 ? "会转 MD5" : "不转 MD5" }}。商品库{{ item.productLibraryMode === "fixed" ? "指定" : "随机自动搭建库" }}。</p>
        <p class="muted">{{ item.lastMessage || "还没有交过表" }}</p>
        <div class="strategy-actions">
          <el-button size="small" @click="openStrategy(item)">编辑</el-button>
          <el-switch :model-value="item.enabled" @change="(on) => toggle(item, on)" />
        </div>
      </div>
      <button type="button" class="strategy-card add" @click="openStrategy(null)">新建策略</button>
    </div>

    <el-dialog v-model="visible" :title="form.id ? '编辑策略' : '新建策略'" width="640px" destroy-on-close>
      <el-form label-width="132px">
        <el-form-item label="名称">
          <el-input v-model="form.name" maxlength="40" />
        </el-form-item>
        <el-form-item label="开启">
          <el-switch v-model="form.enabled" />
          <span class="field-hint">关掉后新交的表停在待开启</span>
        </el-form-item>
        <el-form-item label="点众账号">
          <el-select v-model="form.dianzhongChannelId" clearable placeholder="默认用第一个" style="width: 100%">
            <el-option v-for="item in dianzhongChannels" :key="item.id" :label="item.label || item.id" :value="item.id" />
          </el-select>
        </el-form-item>
        <el-form-item label="番茄应用">
          <el-select v-model="form.fanqieChannelId" clearable placeholder="默认用第一个" style="width: 100%">
            <el-option v-for="item in fanqieChannels" :key="item.id" :label="item.label || item.id" :value="item.id" />
          </el-select>
        </el-form-item>
        <el-form-item label="点众搭建策略">
          <el-select v-model="form.dianzhongLaunchStrategyId" clearable placeholder="选择批量基建策略" style="width: 100%">
            <el-option v-for="item in launchOptions('点众')" :key="item.id" :label="strategyOption(item)" :value="item.id" />
          </el-select>
        </el-form-item>
        <el-form-item label="番茄搭建策略">
          <el-select v-model="form.fanqieLaunchStrategyId" clearable placeholder="选择批量基建策略" style="width: 100%">
            <el-option v-for="item in launchOptions('番茄')" :key="item.id" :label="strategyOption(item)" :value="item.id" />
          </el-select>
        </el-form-item>
        <el-form-item label="打链接限速">
          <el-input-number v-model="form.linkPerMinute" :min="1" :max="120" />
          <span class="field-hint">条/分钟</span>
        </el-form-item>
        <el-form-item label="上传转 MD5">
          <el-switch v-model="form.convertMd5" />
          <span class="field-hint">默认关闭，爆款直接上传</span>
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
        <el-button v-if="form.id" type="danger" plain @click="removeStrategy">删除</el-button>
        <el-button @click="visible = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="save">保存</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup name="novelAutoStrategies">
import { onMounted, reactive, ref } from "vue"
import { ElMessage, ElMessageBox } from "element-plus"
import request from "@/request"

const strategies = ref([])
const launchStrategies = ref([])
const dianzhongChannels = ref([])
const fanqieChannels = ref([])
const libraries = ref([])
const visible = ref(false)
const saving = ref(false)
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
    linkPerMinute: 30,
    productLibraryMode: "random",
    productPlatformId: "",
  }
}

function strategyOption(item) {
  return item.copyrightOwner ? `${item.name} · ${item.copyrightOwner}` : item.name
}

function launchOptions(owner) {
  return launchStrategies.value.filter((item) => !item.copyrightOwner || item.copyrightOwner === owner)
}

async function loadOptions() {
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
}

function openStrategy(item) {
  Object.assign(form, emptyForm(), item || {})
  if (!item) form.id = 0
  visible.value = true
}

async function save() {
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

async function removeStrategy() {
  await ElMessageBox.confirm("删除这条策略？已有任务记录会留着。", "删除策略")
  const res = await request({ url: `/admin-api/novel/auto/strategies/${form.id}/delete`, method: "POST" })
  if (res.code !== 0) {
    ElMessage.error(res.msg || "删除失败")
    return
  }
  visible.value = false
  await loadOptions()
}

onMounted(loadOptions)
</script>

<style scoped>
.strategy-list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: 12px;
}
.strategy-card {
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 10px;
  background: #fff;
  padding: 14px 16px;
  text-align: left;
}
.strategy-card.add {
  border-style: dashed;
  color: var(--el-color-primary);
  cursor: pointer;
  min-height: 140px;
}
.strategy-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 8px;
}
.strategy-card p {
  margin: 0 0 6px;
  line-height: 1.5;
  color: var(--el-text-color-regular);
}
.muted {
  color: var(--el-text-color-secondary) !important;
  font-size: 13px;
}
.strategy-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
}
.field-hint {
  margin-left: 8px;
  color: var(--el-text-color-secondary);
}
</style>
