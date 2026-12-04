import { useAuthStore } from "@/stores/auth"
import { useMenuStore } from "@/stores/menu"
import { addDynamicRoutes } from "@/router"
import { notifyBackendUnreachable, withTransientRetry } from "@/utils/requestError"

let refreshPromise = null

/** 后台拉一次权限；并发调用复用同一请求，避免启动和路由守卫打两次 */
export function refreshSessionPermission({ notify = false } = {}) {
  if (refreshPromise) return refreshPromise
  const authStore = useAuthStore()
  const menuStore = useMenuStore()
  refreshPromise = (async () => {
    try {
      await withTransientRetry(() => authStore.getUserInfo(), { retries: 0 })
      if (menuStore.menus?.length) addDynamicRoutes(menuStore.menus)
    } catch (error) {
      console.error("权限刷新失败:", error)
      if (!authStore.isLoggedIn) return
      if (notify) notifyBackendUnreachable()
    }
  })().finally(() => {
    refreshPromise = null
  })
  return refreshPromise
}

// 初始化权限（force: true 时强制等接口并刷新路由）
export async function initPermission({ force = false } = {}) {
  const authStore = useAuthStore()
  const menuStore = useMenuStore()

  if (!force) {
    authStore.initAuth()
    if (!authStore.isLoggedIn) return
    // 先用本地菜单挂路由，立刻让页面 mount；权限接口放到后台，Pending 时不再挡住转圈
    if (menuStore.menus?.length) addDynamicRoutes(menuStore.menus)
    void refreshSessionPermission({ notify: true })
    return
  }

  try {
    await withTransientRetry(() => authStore.getUserInfo())
  } catch (error) {
    console.error("权限初始化失败:", error)
    if (!authStore.isLoggedIn) return
    const { ElMessage } = await import("element-plus/es/components/message/index.mjs")
    ElMessage.error("刷新权限失败：" + (error?.message || "请稍后重试"))
  }

  if (menuStore.menus?.length) {
    addDynamicRoutes(menuStore.menus, { force: true })
  }
}
