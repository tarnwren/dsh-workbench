// dsh-workbench · client 半边
//
// 工作台长在侧边栏里，跟「记忆系统」并排：
//   - sidebar.panellist 的一行：图标 + 名字（list 型槽位，id 要和 main 里的面板对上）
//   - main 里同 id 的面板：把 /workbench/ 用 iframe 嵌进来
// 这样不用另开标签页，也就不撞 DSH 的启动 token。
window.__ModuleLoader__.load({
  id: 'dsh-workbench',
  factory: (require) => {
    const React = require('react')
    const inject = ['slots']

    const PANEL_ID = 'workbench'
    // 用页面自己的 base 解析（桌面壳 dsh-app: / 反代子路径下，开头的 / 会跑到前缀外 → 404）
    const roomUrl = () => {
      try { return new URL('workbench/', document.baseURI).href } catch { return '/workbench/' }
    }

    /* 图标：一间小屋 */
    function BenchIcon({ size = 16 } = {}) {
      return React.createElement(
        'svg',
        {
          width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
          stroke: 'currentColor', strokeWidth: 1.6, strokeLinejoin: 'round', strokeLinecap: 'round',
          'aria-hidden': 'true',
        },
        React.createElement('path', { d: 'M4 10.5 12 4l8 6.5' }),
        React.createElement('path', { d: 'M6 10.5V19h12v-8.5' }),
        React.createElement('path', { d: 'M10 19v-4.5h4V19' }),
      )
    }

    /* 面板：把工作台嵌进来 */
    function BenchPanel(props) {
      // 面板只负责显示；发送能力由聊天区的「桥」提供（见下面 SenderBridge）
      // 页面发来的「要发消息」请求：转给聊天区的桥
      if (!window.__WB_LISTEN__) {
        window.__WB_LISTEN__ = true
        window.addEventListener('message', (ev) => {
          const d = ev.data
          if (!d || d.type !== 'wb-send' || typeof d.text !== 'string') return
          const send = window.__WB_SEND__
          if (typeof send === 'function') {
            send(d.text)
            window.__WB_LAST__ = d.text
            try { ev.source && ev.source.postMessage({ type: 'wb-sent', ok: true }, '*') } catch { /* 忽略 */ }
          } else {
            try { ev.source && ev.source.postMessage({ type: 'wb-sent', ok: false, reason: '桥没就绪' }, '*') } catch { /* 忽略 */ }
          }
        })
      }
      return React.createElement('iframe', {
        src: roomUrl(),
        title: '工作台',
        style: {
          width: '100%',
          height: '100%',
          border: '0',
          display: 'block',
          background: '#0c0c0e',
        },
      })
    }

    // 看不见的桥：挂在聊天区，手里有 useChat，能把话发进当前会话
    function SenderBridge(props) {
      try {
        const chat = props.useChat((x) => x)
        const send = chat && (chat.send || chat.submit || chat.sendMessage)
        if (typeof send === 'function') {
          window.__WB_SEND__ = (text) => send(text)
        }
      } catch { /* 桥不可用就算了 */ }
      return null
    }

    function apply(ctx) {
      // 侧边栏那一行：order 32 排在「记忆系统」(30) 与技能面板(31) 之后
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
        {
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 33,
          label: '工作台',
        },
        BenchIcon,
      ))

      // 同 id 的主面板：点那一行就切到这里
      // 聊天区挂一个隐形桥（高度 0，不占位）
      ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register(
        { name: 'conversation.chat.turnTail', id: 'workbench-bridge', order: 99 },
        SenderBridge,
      ))

      ctx.slots.inject('main', () => ctx.slots.register(
        {
          name: 'main',
          key: PANEL_ID,
          inject: () => ({}),
        },
        BenchPanel,
      ))
    }

    return { apply, inject }
  },
})
