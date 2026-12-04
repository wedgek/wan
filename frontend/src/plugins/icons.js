import { defineComponent, shallowRef } from 'vue'
import { iconfontIcons, loadIconfont } from './iconfont'

const iconPack = shallowRef(null)
let loading = null

const EmptyIcon = defineComponent({
  name: 'EpIconPending',
  render() {
    return null
  },
})

function loadElementIcons(app) {
  if (iconPack.value) return Promise.resolve(iconPack.value)
  if (!loading) {
    loading = import('@element-plus/icons-vue').then((mod) => {
      iconPack.value = mod
      Object.entries(mod).forEach(([key, component]) => {
        if (key !== 'default') app.component(key, component)
      })
      return mod
    })
  }
  return loading
}

export function registerIcons(app) {
  // 模板里的 $icons.Search 会读到这个代理；图标包稍后加载，读 ref 的组件会自动再渲染
  app.config.globalProperties.$icons = new Proxy(
    {},
    {
      get(_, name) {
        if (typeof name !== 'string') return undefined
        const pack = iconPack.value
        if (!pack) {
          loadElementIcons(app)
          return EmptyIcon
        }
        return pack[name] || EmptyIcon
      },
    },
  )

  if (loadIconfont()) {
    app.config.globalProperties.$iconfont = iconfontIcons
  }

  const run = () => loadElementIcons(app)
  if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 2000 })
  else setTimeout(run, 200)
}
