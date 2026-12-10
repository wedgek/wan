/* ================== 动态路由映射 ================== */
export const routeComponents = {
  // 系统权限
  managePermissionMenu: () => import("@/views/manage/permission/menu/index.vue"),
  managePermissionRole: () => import("@/views/manage/permission/role/index.vue"),
  managePermissionMember: () => import("@/views/manage/permission/member/index.vue"),
  // AI
  aiPromptManage: () => import("@/views/ai/prompts/index.vue"),
  aiVideoCanvas: () => import("@/views/ai/canvas/index.vue"),
  aiVideoStudio: () => import("@/views/ai/studio/index.vue"),
  aiVideoChat: () => import("@/views/ai/video-chat/index.vue"),
  aiTextChat: () => import("@/views/ai/text-chat/index.vue"),
  aiVideoModelManage: () => import("@/views/ai/video-models/index.vue"),
  aiModelCatalog: () => import("@/views/ai/model-catalog/index.vue"),
  aiVideoManage: () => import("@/views/ai/video-manage/index.vue"),
  aiProductLibrary: () => import("@/views/ai/product-library/index.vue"),
  // 工具箱
  toolsDouyinParse: () => import("@/views/tools/douyin-parse/index.vue"),
  // 小说投流
  novelDouyinParse: () => import("@/views/tools/douyin-parse/index.vue"),
  novelBooks: () => import("@/views/novel/books/index.vue"),
  novelOceanProducts: () => import("@/views/novel/ocean-products/index.vue"),
  novelOceanUpload: () => import("@/views/novel/ocean-upload/index.vue"),
  novelOceanSettings: () => import("@/views/novel/ocean-settings/index.vue"),
  novelOceanEvents: () => import("@/views/novel/ocean-events/index.vue"),
  novelOceanMiniApps: () => import("@/views/novel/ocean-mini-apps/index.vue"),
  novelOceanSites: () => import("@/views/novel/ocean-sites/index.vue"),
  novelOceanTitles: () => import("@/views/novel/ocean-titles/index.vue"),
  novelOceanBids: () => import("@/views/novel/ocean-bids/index.vue"),
  novelProductImages: () => import("@/views/novel/product-images/index.vue"),
  novelMaterials: () => import("@/views/novel/materials/index.vue"),
  novelPromoLinks: () => import("@/views/novel/promo-links/index.vue"),
  novelOceanAccounts: () => import("@/views/novel/ocean-accounts/index.vue"),
  novelOceanLaunch: () => import("@/views/novel/ocean-launch/index.vue"),
  novelOceanCleanup: () => import("@/views/novel/ocean-cleanup/index.vue"),
  novelOceanStrategies: () => import("@/views/novel/ocean-strategies/index.vue"),
  novelPromoTemplates: () => import("@/views/novel/promo-templates/index.vue"),
  novelRechargeTemplates: () => import("@/views/novel/recharge-templates/index.vue"),
  novelSync: () => import("@/views/novel/sync/index.vue"),
  novelAutoTasks: () => import("@/views/novel/auto-tasks/index.vue"),
  novelAutoIntake: () => import("@/views/novel/auto-tasks/index.vue"),
  novelAutoStrategies: () => import("@/views/novel/auto-strategies/index.vue"),
  novelAutoUploaders: () => import("@/views/novel/auto-uploaders/index.vue"),
}


/* ================== 静态路由 ================== */
export const staticRoutes = [
  {
    path: "/",
    redirect: "/home",
  },
  {
    path: "/home",
    name: "Home",
    component: () => import("@/views/home/index.vue"),
    meta: {
      requiresAuth: true,
      showNavbar: true,
      showSidebar: true,
      title: "工作台",
      /** 主内容区横向更贴边，工作台占满侧栏右侧区域 */
      wideContent: true,
    },
  },
  {
    path: "/profile",
    name: "Profile",
    component: () => import("@/views/profile/index.vue"),
    meta: {
      requiresAuth: true,
      showNavbar: true,
      showSidebar: true,
      title: "个人中心",
    },
  },
  {
    path: "/login",
    name: "Login",
    component: () => import("@/views/login.vue"),
    meta: {
      requiresAuth: false,
      showNavbar: false,
      showSidebar: false,
      noPadding: true,
    },
  },
  {
    path: "/ai/canvas",
    redirect: "/ai/studio",
    meta: { requiresAuth: true },
  },
  {
    path: "/ai/video",
    redirect: "/ai/studio",
    meta: { requiresAuth: true },
  },
  /** 与后台默认菜单 path 一致；静态注册避免动态路由偶发未挂上时侧栏点击无页面 */
  {
    path: "/ai/prompts",
    name: "menuAiPrompts",
    component: () => import("@/views/ai/prompts/index.vue"),
    meta: {
      requiresAuth: true,
      showNavbar: true,
      showSidebar: true,
      title: "提示词管理",
    },
  },
  {
    path: "/ai/video-chat",
    name: "menuAiVideoChat",
    component: () => import("@/views/ai/video-chat/index.vue"),
    meta: {
      requiresAuth: true,
      showNavbar: true,
      showSidebar: true,
      title: "视频生成",
      wideContent: true,
      noPadding: true,
    },
  },
  {
    path: "/ai/text-chat",
    name: "menuAiTextChat",
    component: () => import("@/views/ai/text-chat/index.vue"),
    meta: {
      requiresAuth: true,
      showNavbar: true,
      showSidebar: true,
      title: "对话创作",
      wideContent: true,
      noPadding: true,
    },
  },
  {
    path: "/ai/studio",
    name: "menuAiStudio",
    component: () => import("@/views/ai/studio/index.vue"),
    meta: {
      requiresAuth: true,
      showNavbar: true,
      showSidebar: true,
      title: "工作流",
    },
  },
  {
    path: "/ai/model-catalog",
    name: "menuAiModelCatalog",
    component: () => import("@/views/ai/model-catalog/index.vue"),
    meta: {
      requiresAuth: true,
      showNavbar: true,
      showSidebar: true,
      title: "模型目录",
    },
  },
  {
    path: "/ai/video-models",
    name: "menuAiVideoModels",
    component: () => import("@/views/ai/video-models/index.vue"),
    meta: {
      requiresAuth: true,
      showNavbar: true,
      showSidebar: true,
      title: "模型商店",
    },
  },
  {
    path: "/ai/product-library",
    name: "menuAiProductLibrary",
    component: () => import("@/views/ai/product-library/index.vue"),
    meta: {
      requiresAuth: true,
      showNavbar: true,
      showSidebar: true,
      title: "产品库",
    },
  },
  {
    path: "/ai/video-manage",
    name: "menuAiVideoManage",
    component: () => import("@/views/ai/video-manage/index.vue"),
    meta: {
      requiresAuth: true,
      showNavbar: true,
      showSidebar: true,
      title: "创作日志",
    },
  },
  {
    path: "/tools/douyin-parse",
    name: "menuToolsDouyinParse",
    component: () => import("@/views/tools/douyin-parse/index.vue"),
    meta: {
      requiresAuth: true,
      showNavbar: true,
      showSidebar: true,
      title: "抖音素材提取",
      bizType: "ecommerce",
    },
  },
  {
    path: "/novel/douyin-parse",
    name: "menuNovelDouyinParse",
    component: () => import("@/views/tools/douyin-parse/index.vue"),
    meta: {
      requiresAuth: true,
      showNavbar: true,
      showSidebar: true,
      title: "抖音提取",
      bizType: "novel",
    },
  },
  {
    path: "/novel/books",
    name: "menuNovelBooks",
    component: () => import("@/views/novel/books/index.vue"),
    meta: {
      requiresAuth: true,
      showNavbar: true,
      showSidebar: true,
      title: "书籍",
    },
  },
  {
    path: "/novel/materials",
    name: "menuNovelMaterials",
    component: () => import("@/views/novel/materials/index.vue"),
    meta: {
      requiresAuth: true,
      showNavbar: true,
      showSidebar: true,
      title: "素材库",
    },
  },
  {
    path: "/novel/product-images",
    name: "menuNovelProductImages",
    component: () => import("@/views/novel/product-images/index.vue"),
    meta: {
      requiresAuth: true,
      showNavbar: true,
      showSidebar: true,
      title: "产品图",
    },
  },
  {
    path: "/novel/ocean-events",
    name: "menuNovelOceanEvents",
    component: () => import("@/views/novel/ocean-events/index.vue"),
    meta: {
      requiresAuth: true,
      showNavbar: true,
      showSidebar: true,
      title: "事件管理",
    },
  },
  {
    path: "/novel/ocean-sites",
    name: "menuNovelOceanSites",
    component: () => import("@/views/novel/ocean-sites/index.vue"),
    meta: {
      requiresAuth: true,
      showNavbar: true,
      showSidebar: true,
      title: "落地页",
    },
  },
  {
    path: "/novel/ocean-titles",
    name: "menuNovelOceanTitles",
    component: () => import("@/views/novel/ocean-titles/index.vue"),
    meta: {
      requiresAuth: true,
      showNavbar: true,
      showSidebar: true,
      title: "标题库",
    },
  },
  {
    path: "/novel/ocean-bids",
    name: "menuNovelOceanBids",
    component: () => import("@/views/novel/ocean-bids/index.vue"),
    meta: {
      requiresAuth: true,
      showNavbar: true,
      showSidebar: true,
      title: "出价策略",
    },
  },
  {
    path: "/novel/ocean-settings",
    name: "menuNovelOceanSettings",
    component: () => import("@/views/novel/ocean-settings/index.vue"),
    meta: {
      requiresAuth: true,
      showNavbar: true,
      showSidebar: true,
      title: "授权",
    },
  },
  {
    path: "/novel/ocean-products",
    name: "menuNovelOceanProducts",
    component: () => import("@/views/novel/ocean-products/index.vue"),
    meta: {
      requiresAuth: true,
      showNavbar: true,
      showSidebar: true,
      title: "商品库",
    },
  },
  {
    path: "/novel/ocean-launch",
    name: "menuNovelOceanLaunch",
    component: () => import("@/views/novel/ocean-launch/index.vue"),
    meta: {
      requiresAuth: true,
      showNavbar: true,
      showSidebar: true,
      title: "批量基建",
      tightContent: true,
    },
  },
  {
    path: "/novel/ocean-cleanup",
    name: "menuNovelOceanCleanup",
    component: () => import("@/views/novel/ocean-cleanup/index.vue"),
    meta: {
      requiresAuth: true,
      showNavbar: true,
      showSidebar: true,
      title: "项目清理",
    },
  },
  {
    path: "/novel/ocean-strategies",
    name: "menuNovelOceanStrategies",
    component: () => import("@/views/novel/ocean-strategies/index.vue"),
    meta: {
      requiresAuth: true,
      showNavbar: true,
      showSidebar: true,
      title: "策略模板",
    },
  },
  {
    path: "/novel/ocean-upload",
    name: "menuNovelOceanUpload",
    component: () => import("@/views/novel/ocean-upload/index.vue"),
    meta: {
      requiresAuth: true,
      showNavbar: true,
      showSidebar: true,
      title: "素材上传",
    },
  },
  {
    path: "/novel/recharge-templates",
    name: "menuNovelRechargeTemplates",
    component: () => import("@/views/novel/recharge-templates/index.vue"),
    meta: {
      requiresAuth: true,
      showNavbar: true,
      showSidebar: true,
      title: "充值模板",
    },
  },
  {
    path: "/novel/promo-links",
    name: "menuNovelPromoLinks",
    component: () => import("@/views/novel/promo-links/index.vue"),
    meta: {
      requiresAuth: true,
      showNavbar: true,
      showSidebar: true,
      title: "推广链接",
    },
  },
  {
    path: "/novel/ocean-accounts",
    name: "menuNovelOceanAccounts",
    component: () => import("@/views/novel/ocean-accounts/index.vue"),
    meta: {
      requiresAuth: true,
      showNavbar: true,
      showSidebar: true,
      title: "投放账户",
    },
  },
  {
    path: "/novel/promo-templates",
    name: "menuNovelPromoTemplates",
    component: () => import("@/views/novel/promo-templates/index.vue"),
    meta: {
      requiresAuth: true,
      showNavbar: true,
      showSidebar: true,
      title: "推广模板",
    },
  },
  {
    path: "/novel/auto-intake",
    redirect: "/novel/auto-tasks",
  },
  {
    path: "/novel/auto-strategies",
    name: "menuNovelAutoStrategies",
    component: () => import("@/views/novel/auto-strategies/index.vue"),
    meta: {
      requiresAuth: true,
      showNavbar: true,
      showSidebar: true,
      title: "策略",
    },
  },
  {
    path: "/novel/auto-uploaders",
    name: "menuNovelAutoUploaders",
    component: () => import("@/views/novel/auto-uploaders/index.vue"),
    meta: {
      requiresAuth: true,
      showNavbar: true,
      showSidebar: true,
      title: "上传器",
    },
  },
  {
    path: "/novel/auto-tasks",
    name: "menuNovelAutoTasks",
    component: () => import("@/views/novel/auto-tasks/index.vue"),
    meta: {
      requiresAuth: true,
      showNavbar: true,
      showSidebar: true,
      title: "任务",
    },
  },
  {
    path: "/novel/sync",
    name: "menuNovelSync",
    component: () => import("@/views/novel/sync/index.vue"),
    meta: {
      requiresAuth: true,
      showNavbar: true,
      showSidebar: true,
      title: "同步记录",
    },
  },
]

/** 已由 staticRoutes 注册的路径，addDynamicRoutes 中不再 addRoute，防止重复记录 */
export const staticMenuRoutePaths = new Set([
  "/ai/prompts",
  "/ai/video-chat",
  "/ai/text-chat",
  "/ai/studio",
  "/ai/model-catalog",
  "/ai/video-models",
  "/ai/product-library",
  "/ai/video-manage",
  "/tools/douyin-parse",
  "/novel/douyin-parse",
  "/novel/books",
  "/novel/materials",
  "/novel/product-images",
  "/novel/ocean-settings",
  "/novel/ocean-events",
  "/novel/ocean-sites",
  "/novel/ocean-titles",
  "/novel/ocean-bids",
  "/novel/ocean-products",
  "/novel/ocean-launch",
  "/novel/ocean-cleanup",
  "/novel/ocean-strategies",
  "/novel/ocean-upload",
  "/novel/promo-links",
  "/novel/ocean-accounts",
  "/novel/promo-templates",
  "/novel/recharge-templates",
  "/novel/sync",
  "/novel/auto-tasks",
  "/novel/auto-intake",
  "/novel/auto-strategies",
  "/novel/auto-uploaders",
])


/* ================== 404 路由 ================== */
export const notFoundRoute = {
  path: "/:pathMatch(.*)*",
  name: "404",
  component: () => import("@/views/404.vue"),
  meta: {
    requiresAuth: true,
    showNavbar: false,
    showSidebar: false,
    noPadding: true,
  },
}


/* ================== 参数说明 ================== */
// requiresAuth 权限
// showNavbar 展示导航
// showSidebar 展示侧边
// noPadding 默认主边距
