import { createRouter, createWebHistory } from "vue-router"
import { useAuthStore } from "@/stores/auth"
import { useMenuStore } from "@/stores/menu"
import { staticRoutes, routeComponents, notFoundRoute, staticMenuRoutePaths } from "./routes"
import { setupNProgress } from "@/utils/nprogress"
import { delay, markTransient, notifyBackendUnreachable, withTransientRetry } from "@/utils/requestError"

const NProgress = setupNProgress()

/** 与 routes.js 中 notFoundRoute.name 一致，勿写成 NotFound（否则会重复注册多个 catch-all，首点动态页无法匹配） */
const NOT_FOUND_NAME = notFoundRoute.name

const router = createRouter({
  history: createWebHistory(),
  routes: staticRoutes,
})

// 已添加的动态路由名称（用于移除）
let addedRouteNames = []
/**
 * 这批菜单是否已经注册过。
 * 不能用 addedRouteNames.length 判断：菜单若全部落在静态路由上，一个动态路由都不会加，
 * 长度一直是 0，守卫就会每次 next(replace) ，页面无限重进。
 */
let dynamicRoutesReady = false

function collectMenuComponentNames(menus, out = new Set()) {
  if (!menus?.length) return out
  for (const m of menus) {
    const key = m.componentName
    if (key && typeof routeComponents[key] === "function") out.add(key)
    if (m.children?.length) collectMenuComponentNames(m.children, out)
  }
  return out
}

/** 登录后后台预拉取菜单页 chunk，避免首点侧栏才请求模块时出现长时间进度条/跳转失败感 */
export function prefetchMenuRouteChunks(menus) {
  const names = collectMenuComponentNames(menus)
  for (const key of names) {
    routeComponents[key]().catch(() => {})
  }
}

// 注册动态路由
export const addDynamicRoutes = (menus, { force = false } = {}) => {
  if (dynamicRoutesReady && !force) return

  if (force) {
    addedRouteNames.forEach(name => router.removeRoute(name))
    addedRouteNames = []
    dynamicRoutesReady = false
  }

  if (!menus?.length) return

  if (router.hasRoute(NOT_FOUND_NAME)) {
    router.removeRoute(NOT_FOUND_NAME)
  }

  const processMenu = (menu, parentPath = "") => {
    if (!menu.path) return

    const fullPath = (menu.path.startsWith("/") ? menu.path : `${parentPath}/${menu.path}`)
      .replace(/\/+/g, "/").replace(/\/$/, "") || "/"
    const routeName = fullPath.replace(/\//g, "-").replace(/^-+|-+$/g, "") || `menu-${menu.id}`
    const hasPermission = Number(menu.status) === 0
    const load = menu.componentName ? routeComponents[menu.componentName] : null

    if (!load && menu.children?.length) {
      menu.children.forEach((child) => processMenu(child, fullPath))
      return
    }

    if (staticMenuRoutePaths.has(fullPath)) {
      if (menu.componentName && !load) {
        console.warn(`[router] 菜单「${menu.name}」componentName 未映射:`, menu.componentName, fullPath)
      }
      menu.children?.forEach((child) => processMenu(child, fullPath))
      return
    }

    router.addRoute({
      path: fullPath,
      name: routeName,
      component: hasPermission && load ? load : null,
      redirect: hasPermission ? undefined : '/404',
      meta: {
        requiresAuth: true,
        showNavbar: hasPermission,
        showSidebar: hasPermission,
        noPermission: !hasPermission,
        title: menu.name,
        icon: menu.icon,
        keepAlive: menu.keepAlive || false,
        visible: menu.visible,
        status: menu.status,
        /** 视频生成 / 对话创作：宽屏 meta；无外层 content padding */
        wideContent: hasPermission && (menu.componentName === "aiVideoChat" || menu.componentName === "aiTextChat"),
        noPadding: hasPermission && (menu.componentName === "aiVideoChat" || menu.componentName === "aiTextChat"),
      },
    })
    addedRouteNames.push(routeName)

    menu.children?.forEach(child => processMenu(child, fullPath))
  }

  menus.forEach(menu => processMenu(menu))

  router.addRoute(notFoundRoute)
  dynamicRoutesReady = true
  prefetchMenuRouteChunks(menus)
}

// 重置动态路由（退出登录时调用）
export const resetDynamicRoutes = () => {
  addedRouteNames.forEach(name => router.removeRoute(name))
  addedRouteNames = []
  dynamicRoutesReady = false
  if (router.hasRoute(NOT_FOUND_NAME)) {
    router.removeRoute(NOT_FOUND_NAME)
  }
}

// 路由守卫
router.beforeEach(async (to, from, next) => {
  NProgress.start()

  const authStore = useAuthStore()
  const menuStore = useMenuStore()

  // 不需要登录的路由直接放行（requiresAuth 明确为 false）
  if (to.meta?.requiresAuth === false) {
    // 已登录访问登录页，跳转首页
    if (authStore.isLoggedIn && to.path === "/login") {
      NProgress.done()
      return next("/home")
    }
    return next()
  }

  // 未登录访问需要认证的路由（包括未匹配的路由），跳转登录
  if (!authStore.isLoggedIn) {
    NProgress.done()
    return next("/login")
  }

  // 工作台这类已经注册的页面直接进。权限接口在后台拉，不挡登录
  if (!authStore.user || !menuStore.menus?.length) {
    const routeReady = to.matched.some((record) => record.name && record.name !== NOT_FOUND_NAME)
    if (routeReady) {
      import("@/router/permission").then((m) => m.refreshSessionPermission({ notify: true }))
    } else {
      try {
        await Promise.race([
          withTransientRetry(() => authStore.getUserInfo(), { retries: 0 }),
          delay(5000).then(() => {
            throw markTransient(new Error("获取用户信息超时"))
          }),
        ])
      } catch (error) {
        console.error("获取用户信息失败:", error)
        if (!authStore.isLoggedIn) {
          NProgress.done()
          return next("/login")
        }
        notifyBackendUnreachable()
      }
    }
  }

  // 注册动态路由（仅首次）。注册完成后即使没有新增路由也不能再 replace，否则会无限重进
  if (menuStore.menus?.length && !dynamicRoutesReady) {
    addDynamicRoutes(menuStore.menus)
    return next({ ...to, replace: true })
  }

  // 无权限路由
  if (to.meta?.noPermission) {
    NProgress.done()
    return next('/404')
  }

  next()
})

router.afterEach(() => {
  NProgress.done()
})
router.onError((err) => {
  console.error("路由错误:", err)
  NProgress.done()
})

export default router
