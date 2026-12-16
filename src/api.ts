// 接口前缀：一律按「页面自己的目录」算，不用开头带 / 的绝对路径。
//
// 2026-11-30 查到的坑：DSH 可能把 GUI 挂在反向代理子路径下，或用自定义 scheme（dsh-app:）。
// 这时 `/workbench/...` 会被钉到 origin 根、跑到前缀外面 → 404 / iframe 白屏 / WS 1006。
// 页面自己就住在 /workbench/ 下，所以 base = document.baseURI 的目录部分，正好是这个前缀。
const BASE = (() => {
  try {
    // new URL('./', 'http://h/workbench/') === 'http://h/workbench/'
    return new URL('./', document.baseURI).href.replace(/\/$/, '')
  } catch {
    return '/workbench'
  }
})()

export const API_BASE = BASE

export const api = (path: string) => `${BASE}${path}`

/** 接口路径 → WebSocket 地址（同一前缀、同一 host，协议按页面协议换） */
export const wsUrl = (path: string) => {
  try {
    const u = new URL(`${BASE}${path}`, document.baseURI)
    u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:'
    return u.href
  } catch {
    return `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/workbench${path}`
  }
}
