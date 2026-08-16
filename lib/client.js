// lib/client.js — Browser half of dsh-workbench
//
// Hand-written in DSH's __ModuleLoader__ format (no bundler needed): React
// arrives via require("react") against the boot-graph module table, and the
// factory's return value is adopted by the browser kernel as a cordis plugin.
//
// Design notes (why the code looks the way it does):
//   1. callHost() — same-origin fetch POST /workbench/rpc (index.js serves it);
//      keeps a single plain-JSON protocol between the halves.
//   2. CSS — ONE idempotent <style data-workbench-css> tag, textContent always
//      synced (see the comment at the injection site for the HMR pitfall).
//   3. Timers — persistent plugin code is plain browser code, so every timer
//      call site uses the self-contained disposer helpers below (later/every)
//      instead of framework timer verbs.
//
// Features: sidebar workspace browser (会话/文件 tabs + 目录树/变更文件 — the
// 变更文件 pane mirrors the native chat "产物" deliverables projection via the
// dock slot's useSession hook, no host RPC involved), multi-tab file preview
// (md/html/code/image, drag-resize, line quoting), composer file chips
// (adaptive width, × delete, self-drawn caret) and the @ 文件 reference source.
window.__ModuleLoader__.load({
	id: "@ai-thinkshare/dsh-workbench",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

		const React = require("react");

		const plugin = {
  inject: [],
  apply(ctx) {
    // Kill switch for A/B against the native UI — checked before ANY side effect
    // (CSS tag, slots, listeners). Three signals, any one disables:
    //   URL:      http://127.0.0.1:3080/?workbench=off        (one-shot comparison)
    //   storage:  localStorage.setItem('workbench-disabled','1')  (sticky across reloads)
    //             localStorage.removeItem('workbench-disabled')   (re-enable)
    //   run flag: the module table exposes __WORKBENCH_DISABLED__ for debugging.
    try {
      const loc = (typeof location !== 'undefined') ? location : undefined
      const storage = (typeof localStorage !== 'undefined') ? localStorage : undefined
      const qsOff = !!(loc && loc.search && /[?&]workbench=off\b/.test(loc.search))
      const storedOff = !!(storage && storage.getItem('workbench-disabled') === '1')
      if (qsOff || storedOff) {
        try { if (storage) storage.setItem('workbench-was-disabled', '1') } catch (e) {}
        return
      }
    } catch (e) { /* kill-switch probe itself must never break the plugin */ }

    const slots = ctx.get('slots')
    if (slots === undefined) return
    const workspacesSvc = ctx.get('workspaces')
    const sessionsSvc = ctx.get('sessions')
    const themeSvc = ctx.get('theme')
    const h = React.createElement
    const Fr = React.Fragment

    // Adaptive chip width (user-chosen design B): the pill hugs the filename — short names show
    // compactly with no right-side blank, long names render fully (any length).
    // Mechanism: the product sizes the chip from the U+FFFC glyph advance (64px) via
    // ::before{content:"￼"}. We pull that glyph out of flow (position:absolute) and return the
    // label to normal flow, so the label's own width + padding define the chip
    // (inline-block + width:fit-content).
    // Caret: the textarea still lays its (invisible) text at 64px per chip, so the native caret
    // drifts left of the visual text once several chips are inserted. setupCustomCaret() hides
    // the native caret and draws one positioned from the BACKDROP layout (the visual truth):
    // the textarea selection index is mapped onto the backdrop's text/chip atoms and a collapsed
    // Range yields the exact x/y. It also keeps the grow box tall enough when the visually
    // wrapped backdrop needs more lines than the glyph-based mirror measured.
    // Package CSS as ONE idempotent <style> tag: the dynamic-plugin `styles` global does not
    // exist for persistent plugins. The data attribute keeps a module re-evaluation (HMR)
    // from stacking duplicate tags; stopping the plugin leaves the tag, which is harmless.
    try {
      const wbCss = '[data-decoration=chip]{display:inline-block!important;width:fit-content!important;max-width:min(60%,480px)!important;vertical-align:middle!important;padding:3px 8px!important;box-sizing:border-box!important}'
      + '\n' + '[data-decoration=chip]::before{position:absolute!important;content:""!important;width:0!important;height:0!important}'
      + '\n' + '[data-decoration=chip]>span{position:static!important;left:auto!important;right:auto!important;top:auto!important;bottom:auto!important;width:auto!important;max-width:100%!important;transform:none!important;font-size:12.5px!important;font-weight:500!important;line-height:1.2!important;justify-content:flex-start!important;white-space:nowrap!important;overflow:hidden!important;text-overflow:ellipsis!important;display:inline-flex!important;padding:0!important}'
      + '\n' + '@keyframes wb-caret-blink{0%,45%{opacity:1}50%,100%{opacity:0}}'
      // Stepped "chase" copied verbatim from the native StateDot ongoing keyframes
      // (_dsh-state-dot-chase_10orb): each cell drops 1 -> .6 -> .35 -> .15 in
      // discrete 12.5% holds; combined with the (i-8)*125ms negative delays that
      // reads as one bright head sweeping the ring, not a gentle pulse.
      + '\n' + '@keyframes wb-dot-run{0%,12.4%{opacity:1}12.5%,24.9%{opacity:.6}25%,37.4%{opacity:.35}37.5%,100%{opacity:.15}}'
      if ((typeof document !== 'undefined')) {
        let wbStyleTag = document.querySelector('style[data-workbench-css]')
        if (wbStyleTag === null) {
          wbStyleTag = document.createElement('style')
          wbStyleTag.setAttribute('data-workbench-css', '1')
          document.head.appendChild(wbStyleTag)
        }
        // Always sync the text: a module re-evaluation (HMR, no page reload) must
        // refresh an existing tag too — the old skip-if-present guard left stale
        // CSS (missing new keyframes) behind, silently killing animations.
        wbStyleTag.textContent = wbCss
      }
    } catch (e) {}

    const store = {
      workspaces: [], archived: new Set(), activeWorkspaceId: null, wsMenuOpen: false, wsBusy: false,
      pinned: new Set(), userHistory: [], histNav: null,
      tab: 'sessions', fileMode: 'tree', tree: {},
      currentSessionId: null, changed: [],
      previewOpen: false, previewWidth: 430, previewTabs: [], previewActive: null, previewCollapsed: false, selQuote: null,
      hoverSessionId: null, menuSessionId: null, renameTarget: null, renameBusy: false, renameError: null,
      input: null, inputActions: null, sessionCtx: null, hoverFilePath: null,
      listeners: new Set(),
    }
    const notify = () => { store.listeners.forEach((fn) => fn()) }
    const subscribe = (fn) => { store.listeners.add(fn); return () => { store.listeners.delete(fn) } }
    function useStore() {
      const tick = React.useState(0)
      React.useEffect(() => subscribe(() => tick[1](v => v + 1)), [])
      return store
    }

    // 会话置顶 persistence: localStorage['workbench-pinned'] = JSON array of session
    // ids (same storage pattern as the workbench-disabled kill switch — survives page
    // reloads and dsh restarts; the session API itself only offers rename, no
    // per-session metadata, so client-side storage is the whole state).
    try {
      if (typeof localStorage !== 'undefined') {
        const arr = JSON.parse(localStorage.getItem('workbench-pinned') || '[]')
        if (Array.isArray(arr)) { for (const id of arr) store.pinned.add(String(id)) }
      }
    } catch (e) { /* corrupt payload -> start with no pins */ }
    function persistPinned() {
      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem('workbench-pinned', JSON.stringify(Array.from(store.pinned)))
        }
      } catch (e) {}
    }
    function togglePin(sid) {
      store.menuSessionId = null
      if (store.pinned.has(sid)) store.pinned.delete(sid)
      else store.pinned.add(sid)
      persistPinned()
      notify()
    }

    // Persistent-plugin transport: same-origin POST to the Host route /workbench/rpc
    // (the dynamic sandbox's private RPC bridge is gone; the webServer route replaces it).
    // Disposer-form timer helpers: the framework timer verbs are gated
    // behind inject:['timer'] for dynamic packages; persistent
    // plugin code runs as plain browser code, so native timers are safe here.
    // Both helpers return a cancel function (the disposers feed ctx.effect
    // cleanups and React effect cleanups unchanged).
    function later(fn, ms) {
      const id = setTimeout(fn, ms)
      return () => clearTimeout(id)
    }
    function every(fn, ms) {
      const id = setInterval(fn, ms)
      return () => clearInterval(id)
    }

    async function callHost(method, args) {
      try {
        const res = await fetch('/workbench/rpc', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ method: method, args: args || {} }),
        })
        if (!res.ok) return { error: 'HTTP ' + String(res.status) }
        return await res.json()
      } catch (e) { return { error: String((e && e.message) || e) } }
    }

    // Preview loads must never hang or freeze the page: huge md/html synced through mdToHtml or
    // a giant srcDoc can block the main thread for tens of seconds (md/html had NO size cap —
    // the freeze the users hit). withTimeout resolves {error} after ms so the tab degrades to an
    // error state instead of spinning "loading" forever.
    function withTimeout(promise, ms, label) {
      return new Promise((resolve) => {
        let settled = false
        const done = (v) => { if (!settled) { settled = true; resolve(v) } }
        later(() => done({ error: label || '\u8d85\u65f6' }), ms)
        promise.then(done, (e) => done({ error: String((e && e.message) || e) }))
      })
    }
    const previewInflight = new Set()

    function isDark() {
      try { const t = themeSvc && themeSvc.getTheme(); return /dark/i.test(String((t && (t.id || t.mode || t.name)) || '')) } catch (e) { return false }
    }
    function colors() {
      return isDark()
        ? { bg: '#1a1d23', bgSub: '#21252d', border: '#2e3440', text: '#e6e8eb', sub: '#8a919d', accent: '#7d94ff', hover: '#252b38', chip: '#2a3140' }
        : { bg: '#ffffff', bgSub: '#f6f7f9', border: '#e4e7ec', text: '#1f2328', sub: '#8b949e', accent: '#4d6bfe', hover: '#f0f3ff', chip: '#edf0f4' }
    }

    function makeIcon(viewBox, pathDefs) {
      return function Icon(_ref) {
        const size = (_ref && _ref.size != null) ? _ref.size : 16
        const style = (_ref && _ref.style) || undefined
        return h('svg', { width: size, height: size, viewBox: viewBox, fill: 'none', xmlns: 'http://www.w3.org/2000/svg', style: style, 'aria-hidden': true },
          pathDefs.map(function (p, i) {
            const props = { key: String(i), d: p.d, fill: 'currentColor' }
            if (p.fillRule !== undefined) props.fillRule = p.fillRule
            if (p.clipRule !== undefined) props.clipRule = p.clipRule
            if (p.opacity !== undefined) props.opacity = p.opacity
            if (p.transform !== undefined) props.transform = p.transform
            return h('path', props)
          }))
      }
    }

    const IcEllipsis = makeIcon('0 0 16 16', [
      { d: 'M4.55146 8.00001C4.55146 8.63513 4.03659 9.15001 3.40146 9.15001C2.76634 9.15001 2.25146 8.63513 2.25146 8.00001C2.25146 7.36488 2.76634 6.85001 3.40146 6.85001C4.03659 6.85001 4.55146 7.36488 4.55146 8.00001Z' },
      { d: 'M9.1476 8.00001C9.1476 8.63513 8.63273 9.15001 7.9976 9.15001C7.36248 9.15001 6.8476 8.63513 6.8476 8.00001C6.8476 7.36488 7.36248 6.85001 7.9976 6.85001C8.63273 6.85001 9.1476 7.36488 9.1476 8.00001Z' },
      { d: 'M13.7486 8.00001C13.7486 8.63513 13.2338 9.15001 12.5986 9.15001C11.9635 9.15001 11.4486 8.63513 11.4486 8.00001C11.4486 7.36488 11.9635 6.85001 12.5986 6.85001C13.2338 6.85001 13.7486 7.36488 13.7486 8.00001Z' },
    ])

    const IcEdit = makeIcon('0 0 16 16', [
      { d: 'M9.94076 1.34942C10.7047 0.90231 11.6503 0.902415 12.4143 1.34942C12.7061 1.52015 12.9688 1.79118 13.3104 2.13284C13.6521 2.47448 13.9231 2.73721 14.0939 3.02894C14.5408 3.79294 14.5409 4.73856 14.0939 5.50251C13.9231 5.79415 13.652 6.05704 13.3104 6.39861L6.65932 13.0497C6.28068 13.4284 6.00695 13.7108 5.66543 13.9097C5.32391 14.1085 4.94315 14.2074 4.42705 14.3498L3.24394 14.6761C2.77527 14.8054 2.34538 14.9262 2.00131 14.9684C1.65196 15.0112 1.17964 15.0013 0.810764 14.6325C0.441921 14.2637 0.432107 13.7913 0.47486 13.442C0.517035 13.0979 0.6379 12.668 0.767181 12.1993L1.09352 11.0162C1.23588 10.5001 1.33481 10.1193 1.5336 9.77784C1.7325 9.43632 2.0149 9.1626 2.39355 8.78395L9.04466 2.13284C9.38625 1.79126 9.64911 1.52016 9.94076 1.34942ZM15.5427 14.8398H7.55223L8.96707 13.425H15.5427V14.8398ZM3.39382 9.78422C2.965 10.213 2.84244 10.3436 2.75709 10.49C2.67183 10.6366 2.61862 10.8079 2.45733 11.3925L2.13099 12.5756C2.00183 13.0439 1.92194 13.3419 1.88863 13.5536C2.10041 13.5204 2.39872 13.4416 2.86764 13.3123L4.05075 12.9859C4.63544 12.8246 4.80669 12.7715 4.95323 12.6862C5.09968 12.6008 5.23022 12.4783 5.65905 12.0494L10.721 6.98644L8.45577 4.72121L3.39382 9.78422ZM11.7 2.57079C11.3774 2.38198 10.9777 2.38198 10.6551 2.57079C10.5602 2.62647 10.4487 2.72931 10.0449 3.13311L9.45604 3.72094L11.7213 5.98617L12.3102 5.39833C12.7139 4.99457 12.8168 4.88307 12.8725 4.78818C13.0613 4.46561 13.0612 4.06585 12.8725 3.74326C12.8169 3.64827 12.7146 3.53752 12.3102 3.13311C11.9057 2.72863 11.795 2.6264 11.7 2.57079Z' },
    ])

    const IcBranch = makeIcon('0 0 16 16', [
      { fillRule: 'evenodd', clipRule: 'evenodd', d: 'M13.0762 1.37207C14.0846 1.37228 14.9021 2.19077 14.9023 3.19922C14.9022 4.20772 14.0847 5.02518 13.0762 5.02539C12.2967 5.02539 11.6325 4.53691 11.3701 3.84961H4.35547C4.79397 4.26458 5.15861 4.7644 5.41699 5.33496L7.10645 9.06738C7.88526 10.7875 9.55104 11.9228 11.4189 12.0371C11.7085 11.4109 12.3411 10.9756 13.0762 10.9756C14.0843 10.9759 14.9023 11.7936 14.9023 12.8018C14.9023 13.81 14.0843 14.6277 13.0762 14.6279C12.2534 14.6279 11.5574 14.0832 11.3291 13.335C8.9868 13.1879 6.89981 11.7612 5.92285 9.60352L4.23242 5.87109C3.67503 4.64033 2.44878 3.84961 1.09766 3.84961V2.54883C1.10665 2.54883 1.11601 2.54975 1.125 2.5498L11.3701 2.54883C11.6326 1.86151 12.2969 1.37207 13.0762 1.37207ZM13.0762 12.2764C12.7858 12.2764 12.5508 12.5114 12.5508 12.8018C12.5508 13.0921 12.7858 13.3281 13.0762 13.3281C13.3664 13.3279 13.6025 13.092 13.6025 12.8018C13.6025 12.5115 13.3664 12.2766 13.0762 12.2764ZM13.0762 2.67285C12.7855 2.67285 12.55 2.90861 12.5498 3.19922C12.5499 3.48987 12.7855 3.72559 13.0762 3.72559C13.3667 3.72538 13.6024 3.48975 13.6025 3.19922C13.6023 2.90874 13.3666 2.67306 13.0762 2.67285Z' },
    ])

    const IcArchive = makeIcon('0 0 20 20', [
      { fillRule: 'evenodd', clipRule: 'evenodd', d: 'M15.8659 2.05975C17.2603 2.05995 18.3913 3.19096 18.3914 4.58527V5.4874C18.3914 6.02747 18.2192 6.52672 17.9303 6.93735C17.9336 6.96524 17.9388 6.99318 17.9388 7.02195V12.8884C17.9388 13.6345 17.9395 14.2379 17.8996 14.7254C17.8642 15.1593 17.7936 15.5499 17.6373 15.9141L17.5654 16.0685C17.278 16.6328 16.8405 17.1046 16.3038 17.434L16.0679 17.5661C15.66 17.7739 15.2196 17.8598 14.7237 17.9003C14.2362 17.9401 13.6327 17.9405 12.8867 17.9405H7.11122C6.36511 17.9405 5.76171 17.9401 5.27418 17.9003C4.84051 17.8649 4.44949 17.7952 4.08545 17.6391L3.93104 17.5661C3.36673 17.2785 2.89392 16.8414 2.56465 16.3044L2.43245 16.0685C2.22473 15.6608 2.13878 15.2211 2.09825 14.7254C2.05841 14.2379 2.05912 13.6345 2.05912 12.8884V7.02195C2.05912 6.99284 2.06422 6.96449 2.06758 6.93629C1.77931 6.52592 1.60858 6.02687 1.60858 5.4874V4.58527C1.60876 3.19084 2.73962 2.05975 4.1341 2.05975H15.8659ZM16.4984 7.92936C16.296 7.98169 16.0847 8.01288 15.8659 8.01291H4.1341C3.91478 8.01291 3.70246 7.98194 3.49955 7.92936V12.8884C3.49955 13.6582 3.50053 14.1927 3.53445 14.608C3.56769 15.0146 3.62923 15.244 3.71635 15.415L3.7925 15.5514C3.98339 15.8627 4.25749 16.1165 4.58464 16.2833L4.72529 16.3435C4.88095 16.3993 5.08638 16.4402 5.39158 16.4651C5.80685 16.4991 6.34138 16.5001 7.11122 16.5001H12.8867C13.6564 16.5001 14.1911 16.499 14.6063 16.4651C15.0128 16.432 15.2423 16.3703 15.4133 16.2833L15.5508 16.2061C15.8618 16.0152 16.116 15.7419 16.2827 15.415L16.3429 15.2732C16.3985 15.1177 16.4396 14.9128 16.4645 14.608C16.4985 14.1927 16.4984 13.6583 16.4984 12.8884V7.92936ZM4.1341 3.50019C3.53511 3.50019 3.0492 3.98631 3.04902 4.58527V5.4874C3.04902 6.08649 3.535 6.57248 4.1341 6.57248H15.8659C16.4648 6.57228 16.951 6.08638 16.951 5.4874V4.58527C16.9509 3.98644 16.4647 3.50038 15.8659 3.50019H4.1341Z' },
      { d: 'M12.7962 12.5661V11.0832H7.20548V12.5661L12.7962 12.5661Z' },
    ])

    const IcFolderClose = makeIcon('0 0 16 16', [
      { transform: 'translate(1.5 2.429)', d: 'M5.05582 0.518756L4.50669 0.86654L5.05582 0.518756ZM13 9.4837L13.65 9.4837L13.65 3.53962L13 3.53962L12.35 3.53962L12.35 9.4837L13 9.4837ZM11.3264 1.86603L11.3264 1.21603L6.52313 1.21603L6.52313 1.86603L6.52313 2.51603L11.3264 2.51603L11.3264 1.86603ZM5.58054 1.34727L6.12968 0.999489L5.60495 0.170972L5.05582 0.518756L4.50669 0.86654L5.03141 1.69506L5.58054 1.34727ZM4.11323 1.23058e-13L4.11323 -0.65L1.67359 -0.65L1.67359 5.00699e-14L1.67359 0.65L4.11323 0.65L4.11323 1.23058e-13ZM0 1.67359L-0.65 1.67359L-0.65 9.4837L0 9.4837L0.65 9.4837L0.65 1.67359L0 1.67359ZM11.3264 11.1573L11.3264 10.5073L1.67359 10.5073L1.67359 11.1573L1.67359 11.8073L11.3264 11.8073L11.3264 11.1573ZM0 9.4837L-0.65 9.4837C-0.65 10.767 0.390308 11.8073 1.67359 11.8073L1.67359 11.1573L1.67359 10.5073C1.10828 10.5073 0.65 10.049 0.65 9.4837L0 9.4837ZM1.67359 5.00699e-14L1.67359 -0.65C0.390307 -0.65 -0.65 0.390309 -0.65 1.67359L0 1.67359L0.65 1.67359C0.65 1.10828 1.10828 0.65 1.67359 0.65L1.67359 5.00699e-14ZM5.05582 0.518756L5.60495 0.170972C5.28121 -0.340193 4.71829 -0.65 4.11323 -0.65L4.11323 1.23058e-13L4.11323 0.65C4.27282 0.65 4.4213 0.731715 4.50669 0.86654L5.05582 0.518756ZM6.52313 1.86603L6.52313 1.21603C6.36354 1.21603 6.21507 1.13431 6.12968 0.999489L5.58054 1.34727L5.03141 1.69506C5.35515 2.20622 5.91808 2.51603 6.52313 2.51603L6.52313 1.86603ZM13 3.53962L13.65 3.53962C13.65 2.25634 12.6097 1.21603 11.3264 1.21603L11.3264 1.86603L11.3264 2.51603C11.8917 2.51603 12.35 2.97431 12.35 3.53962L13 3.53962ZM13 9.4837L12.35 9.4837C12.35 10.049 11.8917 10.5073 11.3264 10.5073L11.3264 11.1573L11.3264 11.8073C12.6097 11.8073 13.65 10.767 13.65 9.4837L13 9.4837Z' },
    ])

    const IcFolderOpen = makeIcon('0 0 16 16', [
      { d: 'M5.19629 1.57104C5.81144 1.5711 6.38623 1.8786 6.72754 2.39038L7.19922 3.09839C7.28454 3.22635 7.42824 3.30344 7.58203 3.30347H12.1699C13.5039 3.30348 14.5859 4.38548 14.5859 5.71948V6.62671C15.2694 7.02689 15.6605 7.85012 15.4385 8.68726L14.3848 12.658C14.1037 13.7164 13.1449 14.4527 12.0498 14.4529H2.91699C1.51651 14.4529 0.451662 13.2814 0.501954 11.9519V3.98706C0.501954 2.65305 1.58396 1.57104 2.91797 1.57104H5.19629ZM3.7793 7.75562C3.30994 7.75562 2.89883 8.07153 2.77832 8.52515L1.91602 11.7722C1.74167 12.4291 2.23734 13.073 2.91699 13.073H12.0498C12.5191 13.0728 12.9304 12.757 13.0508 12.3035L14.1045 8.33374C14.1819 8.04202 13.9619 7.756 13.6602 7.75562H3.7793ZM2.91797 2.9519C2.34625 2.9519 1.88281 3.41534 1.88281 3.98706V7.2937C2.33068 6.7269 3.02249 6.37476 3.7793 6.37476H13.2051V5.71948C13.2051 5.14777 12.7416 4.68434 12.1699 4.68433H7.58203C6.96675 4.6843 6.39209 4.37595 6.05078 3.86401L5.5791 3.15601C5.49379 3.02821 5.34995 2.95196 5.19629 2.9519H2.91797Z' },
      { opacity: '0.2', d: 'M13.6602 7.75525C13.9618 7.7556 14.1815 8.04179 14.1045 8.33337L13.0508 12.3031C12.9304 12.7567 12.5191 13.0725 12.0498 13.0726H2.91701C2.23744 13.0725 1.7417 12.4287 1.91603 11.7719L2.77834 8.52478C2.89898 8.07146 3.31018 7.75532 3.77931 7.75525H13.6602ZM5.1963 2.95154C5.34985 2.95159 5.49377 3.02803 5.57912 3.15564L6.0508 3.86365C6.39205 4.37553 6.96685 4.68385 7.58205 4.68396H12.1699C12.7416 4.68396 13.2049 5.14754 13.2051 5.71912V6.37439H3.77931C3.02267 6.37444 2.33067 6.72671 1.88283 7.29333V3.98669C1.88299 3.4152 2.34649 2.95168 2.91798 2.95154H5.1963Z' },
    ])

    const IcPlus = makeIcon('0 0 16 16', [
      { d: 'M8.64453 1.5V7.34961H14.5V8.65039H8.64453V14.5H7.34473V8.65039H1.5V7.34961H7.34473V1.5H8.64453Z' },
    ])

    const IcChevronRight = makeIcon('0 0 12 12', [
      { d: 'M3.53 1.47L2.47 2.53L5.94 6L2.47 9.47L3.53 10.53L8.06 6Z' },
    ])

    const IcChevronDown = makeIcon('0 0 12 12', [
      { d: 'M1.47 3.53L2.53 2.47L6 5.94L9.47 2.47L10.53 3.53L6 8.06Z' },
    ])

    const IcDoubleRight = makeIcon('0 0 12 12', [
      { d: 'M2.03 1.47L0.97 2.53L4.44 6L0.97 9.47L2.03 10.53L6.56 6Z' },
      { d: 'M6.53 1.47L5.47 2.53L8.94 6L5.47 9.47L6.53 10.53L11.06 6Z' },
    ])

    const IcDoubleLeft = makeIcon('0 0 12 12', [
      { d: 'M9.97 1.47L11.03 2.53L7.56 6L11.03 9.47L9.97 10.53L5.44 6Z' },
      { d: 'M5.47 1.47L6.53 2.53L3.06 6L6.53 9.47L5.47 10.53L0.94 6Z' },
    ])

    const IcClose = makeIcon('0 0 12 12', [
      { d: 'M2.47 1.41L1.41 2.47L4.94 6L1.41 9.53L2.47 10.59L6 7.06L9.53 10.59L10.59 9.53L7.06 6L10.59 2.47L9.53 1.41L6 4.94Z' },
    ])

    const IcPin = makeIcon('0 0 24 24', [
      { d: 'M16 9V4h1c.55 0 1-.45 1-1s-.45-1-1-1H7c-.55 0-1 .45-1 1s.45 1 1 1h1v5c0 1.66-1.34 3-3 3v2h5.97v7l1 1 1-1v-7H19v-2c-1.66 0-3-1.34-3-3z' },
    ])

    // 运行中 status marker — a faithful re-draw of the native StateDot "ongoing":
    // eight 2px cells on a 10px ring, each running the wb-dot-run stepped chase
    // (copied from the native keyframes) with a (i-8)*125ms negative delay —
    // the exact stagger the native _dsh-state-dot-chase uses.
    const RUN_MATRIX = [[0, 0], [4, 0], [8, 0], [8, 4], [8, 8], [4, 8], [0, 8], [0, 4]]
    function RunDot(_ref) {
      const size = (_ref && _ref.size != null) ? _ref.size : 10
      const color = (_ref && _ref.color) || 'var(--dsw-alias-state-business-primary,#4d6bfe)'
      return h('svg', { width: size, height: size, viewBox: '0 0 10 10', 'aria-hidden': true },
        RUN_MATRIX.map(function (p, i) {
          return h('rect', {
            key: String(i), x: p[0], y: p[1], width: 2, height: 2, fill: color,
            style: { animation: 'wb-dot-run 1s infinite', animationDelay: ((i - RUN_MATRIX.length) * 125) + 'ms' },
          })
        }))
    }
    // 会话 live status, same priority ladder as the native sessionStatuses():
    // pendingInteraction (waiting on the user) > running. Returns
    // { kind: 'pending'|'running', title } or null for an idle session.
    function liveStatus(s) {
      const pi = s && s.pendingInteraction
      if (pi === 'approval') return { kind: 'pending', title: '\u7b49\u5f85\u5ba1\u6279' }
      if (pi === 'plan-review') return { kind: 'pending', title: '\u7b49\u5f85\u8ba1\u5212\u786e\u8ba4' }
      if (pi === 'question') return { kind: 'pending', title: '\u7b49\u5f85\u56de\u7b54' }
      if (s && s.running) return { kind: 'running', title: '\u8fd0\u884c\u4e2d' }
      return null
    }

    const normPath = (p) => (p ? String(p).replace(/\/*$/, '') : '')
    const baseName = (p) => { const a = String(p).split('/'); return a[a.length - 1] || String(p) }
    const extOf = (n) => { const i = n.lastIndexOf('.'); return i >= 0 ? n.slice(i + 1).toLowerCase() : '' }
    function kindOf(ext) {
      if (ext === 'md' || ext === 'markdown' || ext === 'mdx') return 'md'
      if (ext === 'html' || ext === 'htm' || ext === 'xhtml') return 'html'
      if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico', 'bmp'].indexOf(ext) >= 0) return 'image'
      return 'code'
    }
    function relUnder(path, wsPath) { const p = normPath(path); const w = normPath(wsPath); if (w && p.indexOf(w + '/') === 0) return p.slice(w.length + 1); return String(path) }
    function fmtTime(ts) {
      if (!ts || ts < 100000000000) return ''
      try {
        const d = new Date(ts); const n = new Date(); const pad = (x) => String(x).padStart(2, '0')
        if (d.toDateString() === n.toDateString()) return pad(d.getHours()) + ':' + pad(d.getMinutes())
        return (d.getMonth() + 1) + '\u6708' + d.getDate() + '\u65e5'
      } catch (e) { return '' }
    }

    function wsSnapshot() {
      try { return (workspacesSvc && workspacesSvc.list && workspacesSvc.list.getSnapshot()) || null } catch (e) { return null }
    }
    function sessSnapshot() {
      try { return (sessionsSvc && sessionsSvc.list && sessionsSvc.list.getSnapshot()) || null } catch (e) { return null }
    }

    function syncModel() {
      const ws = wsSnapshot()
      const ss = sessSnapshot()
      const items = (ws && ws.items) || []
      store.workspaces = items.map((w) => ({
        id: String(w.workspaceId != null ? w.workspaceId : w.id),
        title: String(w.title || ''),
        path: String(w.path || ''),
        sessionIds: ((w.sessionIds || []).map(String)),
      }))
      store.archived = new Set(((ws && ws.archivedSessionIds) || []).map(String))
      const cur = (ss && ss.current != null) ? String(ss.current) : null
      store.currentSessionId = cur
      let owner = null
      if (cur) {
        for (const w of store.workspaces) {
          if (w.sessionIds.indexOf(cur) >= 0) { owner = w.id; break }
        }
      }
      if (owner) store.activeWorkspaceId = owner
      else if (!store.activeWorkspaceId && store.workspaces.length) store.activeWorkspaceId = store.workspaces[0].id
      notify()
    }

    function memberOf(s, cur) {
      if (!s) return false
      const sid = String(s.id != null ? s.id : '')
      return String(s.origin) !== 'subagent' && !store.archived.has(sid) && (!s.blank || sid === cur)
    }
    function sessionModel() {
      const ss = sessSnapshot()
      const byId = (ss && ss.byId) || {}
      const cur = store.currentSessionId
      const groups = {}
      for (const w of store.workspaces) {
        const list = []
        for (const sid of w.sessionIds) {
          const s = byId[sid]
          if (memberOf(s, cur)) list.push(s)
        }
        groups[w.id] = list
      }
      const inWs = new Set()
      for (const w of store.workspaces) { for (const sid of w.sessionIds) inWs.add(sid) }
      const other = []
      const ids = (ss && ss.ids) || []
      for (const id of ids) {
        const sid = String(id)
        if (inWs.has(sid)) continue
        const s = byId[id]
        if (memberOf(s, cur)) other.push(s)
      }
      return { groups: groups, other: other }
    }

    function warn(label, e) { try { console.warn(label, e) } catch (err) {} }

    function registerWithRetry(label, registerFn) {
      let disp = null
      let timerDisp = null
      let done = false
      const attempt = () => {
        if (done) return
        try {
          disp = registerFn()
          done = true
        } catch (e) {
          // name held by a still-live plugin from another session: yield now, take over once it releases
        }
      }
      attempt()
      if (!done) {
        timerDisp = every(() => {
          attempt()
          if (done && timerDisp) { try { timerDisp() } catch (e) {} timerDisp = null }
        }, 2000)
      }
      return () => {
        if (timerDisp) { try { timerDisp() } catch (e) {} timerDisp = null }
        if (disp) { try { disp() } catch (e) {} disp = null }
      }
    }

    function makeRef(path) {
      const p = String(path)
      return { source: '\u6587\u4ef6', ref: p, label: baseName(p), clipboardText: '@' + baseName(p) }
    }

    const nameToPath = new Map()

    function collectTreeFiles() {
      const active = store.workspaces.filter((w) => w.id === store.activeWorkspaceId)[0]
      const out = []
      const keys = Object.keys(store.tree)
      for (let k = 0; k < keys.length; k++) {
        const node = store.tree[keys[k]]
        if (!node || node.status !== 'ready' || !node.entries) continue
        for (let j = 0; j < node.entries.length; j++) {
          const en = node.entries[j]
          if (!en || en.dir) continue
          const full = String(en.path || (keys[k].replace(/\/*$/, '') + '/' + en.name))
          out.push({ name: String(en.name), full: full, rel: active ? relUnder(full, active.path) : full })
        }
      }
      return out
    }

    function addFileRef(path) {
      const attempt = () => {
        const st = store.input
        const actx = store.sessionCtx
        if (!st || !actx || (st.phase !== 'plain' && st.phase !== 'claimed')) return false
        const ref = makeRef(path)
        let res
        try {
          res = actx.bail(actx, 'slash/input-insert-reference', { reference: ref, span: { start: String(st.draft || '').length, end: String(st.draft || '').length, draftRev: st.draftRev } })
        } catch (e) { return false }
        return res === true
      }
      if (!attempt()) {
        later(() => { attempt() }, 150)
      }
    }

    function addLineRef(path, start, end) {
      const attempt = () => {
        const st = store.input
        const actx = store.sessionCtx
        if (!st || !actx || (st.phase !== 'plain' && st.phase !== 'claimed')) return false
        const nm = baseName(path)
        const ref = { source: '\u6587\u4ef6', ref: String(path) + '#L' + start + '-L' + end, label: nm + ':' + start + '-' + end, clipboardText: '@' + nm + ':' + start + '-' + end }
        let res
        try {
          res = actx.bail(actx, 'slash/input-insert-reference', { reference: ref, span: { start: String(st.draft || '').length, end: String(st.draft || '').length, draftRev: st.draftRev } })
        } catch (e) { return false }
        return res === true
      }
      if (!attempt()) {
        later(() => { attempt() }, 150)
      }
    }

    function removeChipAt(occurrenceId) {
      const st = store.input
      const acts = store.inputActions
      if (!st || !acts || typeof acts.setDraft !== 'function') return
      const occs = (st.occurrences || [])
      let occ = null
      for (let i = 0; i < occs.length; i++) {
        if (String((occs[i] || {}).occurrenceId) === String(occurrenceId)) { occ = occs[i]; break }
      }
      if (!occ) return
      const d = String(st.draft || '')
      const at = Number(occ.offset)
      if (!(at >= 0) || d[at] !== '\uFFFC') return
      let end = at + 1
      if (d[end] === ' ') end += 1
      try { acts.setDraft(d.slice(0, at) + d.slice(end)) } catch (e) { warn('setDraft failed', e) }
    }

    function setupChipX() {
      try {
        const doc = (typeof document !== 'undefined') ? document : null
        if (!doc || !doc.createElement || !doc.querySelectorAll) return undefined
        let card = null
        try {
          const tas = doc.querySelectorAll('textarea')
          for (let i = 0; i < tas.length; i++) {
            const el = tas[i].closest ? tas[i].closest('[data-composer-card]') : null
            if (el) { card = el; break }
          }
        } catch (e) {}
        if (!card) return undefined
        const xBtn = doc.createElement('button')
        xBtn.type = 'button'
        xBtn.setAttribute('aria-label', '\u79fb\u9664\u5f15\u7528')
        xBtn.textContent = '\u00d7'
        const bs = xBtn.style
        bs.position = 'absolute'
        bs.width = '16px'
        bs.height = '16px'
        bs.borderRadius = '50%'
        bs.border = '1px solid rgba(0,0,0,.15)'
        bs.background = 'var(--dsw-alias-specific-input-major,#fff)'
        bs.color = '#666'
        bs.cursor = 'pointer'
        bs.display = 'none'
        bs.alignItems = 'center'
        bs.justifyContent = 'center'
        bs.fontSize = '10px'
        bs.lineHeight = '1'
        bs.padding = '0'
        bs.zIndex = '30'
        bs.pointerEvents = 'auto'
        bs.boxShadow = '0 1px 3px rgba(0,0,0,.25)'
        card.appendChild(xBtn)
        const ac = new AbortController()
        const sigCap = { capture: true, signal: ac.signal }
        const sigPlain = { signal: ac.signal }
        const onMove = (e) => {
          try {
            const x = e.clientX
            const y = e.clientY
            const chips = card.querySelectorAll('[data-decoration="chip"][data-occurrence]')
            let hit = null
            for (let i = 0; i < chips.length; i++) {
              const r = chips[i].getBoundingClientRect()
              if (x >= r.left && x <= r.right && y >= r.top - 2 && y <= r.bottom + 2) { hit = chips[i]; break }
            }
            if (hit) {
              const r = hit.getBoundingClientRect()
              const cr = card.getBoundingClientRect()
              xBtn.style.display = 'flex'
              xBtn.style.left = (r.right - 8 - cr.left) + 'px'
              xBtn.style.top = (r.top - 8 - cr.top) + 'px'
              xBtn.dataset.occ = hit.getAttribute('data-occurrence')
              return
            }
            if (xBtn.style.display !== 'none') {
              const br = xBtn.getBoundingClientRect()
              const keep = x >= br.left - 2 && x <= br.right + 2 && y >= br.top - 2 && y <= br.bottom + 2
              if (!keep) { xBtn.style.display = 'none'; delete xBtn.dataset.occ }
            }
          } catch (err) {}
        }
        const onLeave = () => { try { xBtn.style.display = 'none'; delete xBtn.dataset.occ } catch (e) {} }
        const onDown = (e) => { e.preventDefault() }
        const onClick = (e) => {
          e.preventDefault()
          e.stopPropagation()
          const occ = xBtn.dataset.occ
          if (occ != null && occ !== '') removeChipAt(occ)
          xBtn.style.display = 'none'
          delete xBtn.dataset.occ
        }
        card.addEventListener('mousemove', onMove, sigCap)
        card.addEventListener('mouseleave', onLeave, sigPlain)
        xBtn.addEventListener('mousedown', onDown, sigPlain)
        xBtn.addEventListener('click', onClick, sigPlain)
        return () => {
          try { ac.abort() } catch (e) {}
          try { xBtn.remove() } catch (e) {}
        }
      } catch (e) {
        return undefined
      }
    }

    // Self-drawn caret, positioned from the backdrop's visual layout. The native caret lives in
    // the transparent textarea, whose per-chip width is the fixed 64px glyph advance — after a
    // few adaptive chips it sits far left of the visual text. We hide it (scoped to this card,
    // only after the first successful positioning) and render a 2px caret whose x/y comes from
    // a collapsed Range at the selection index mapped through the backdrop's atoms:
    // text nodes contribute their length, chip elements contribute exactly 1 char (U+FFFC),
    // the trailing hint decoration is not part of the draft and is skipped.
    function setupCustomCaret() {
      try {
        const doc = (typeof document !== 'undefined') ? document : null
        if (!doc || !doc.createElement || !doc.createRange || !doc.querySelectorAll) return undefined
        let ta = null
        try {
          const tas = doc.querySelectorAll('textarea')
          for (let i = 0; i < tas.length; i++) {
            const el = tas[i].closest ? tas[i].closest('[data-composer-card]') : null
            if (el) { ta = tas[i]; break }
          }
        } catch (e) {}
        if (!ta) return undefined
        const card = ta.closest('[data-composer-card]')
        const grow = ta.parentElement
        if (!card || !grow) return undefined
        let backdrop = null
        for (let i = 0; i < grow.children.length; i++) {
          const ch = grow.children[i]
          if (ch === ta || ch.tagName !== 'DIV') continue
          let hidden = false
          try { hidden = getComputedStyle(ch).visibility === 'hidden' } catch (e) {}
          if (!hidden) { backdrop = ch; break }
        }
        if (!backdrop) return undefined
        const caret = doc.createElement('div')
        const cst = caret.style
        cst.position = 'absolute'
        cst.width = '2px'
        cst.borderRadius = '1px'
        cst.background = 'var(--dsw-alias-state-business-primary,#4d6bfe)'
        cst.display = 'none'
        cst.pointerEvents = 'none'
        cst.zIndex = '6'
        grow.appendChild(caret)
        let styleTag = null
        const hideNativeCaret = () => {
          if (styleTag || !card) return
          try {
            card.setAttribute('data-wb-caret', '1')
            styleTag = doc.createElement('style')
            styleTag.textContent = '[data-wb-caret] textarea{caret-color:transparent!important}'
            doc.head.appendChild(styleTag)
          } catch (e) {}
        }
        const pointFor = (index) => {
          const stops = []
          const walk = (el) => {
            for (let i = 0; i < el.childNodes.length; i++) {
              const ch = el.childNodes[i]
              if (ch.nodeType === 3) stops.push({ kind: 0, node: ch })
              else if (ch.nodeType === 1) {
                const deco = ch.getAttribute ? ch.getAttribute('data-decoration') : null
                if (deco === 'chip') stops.push({ kind: 1, el: ch })
                else if (deco === 'hint') continue
                else walk(ch)
              }
            }
          }
          walk(backdrop)
          if (!stops.length) {
            const r = backdrop.getBoundingClientRect()
            let pl = 0, pt = 0
            try { const s = getComputedStyle(backdrop); pl = parseFloat(s.paddingLeft) || 0; pt = parseFloat(s.paddingTop) || 0 } catch (e) {}
            return { x: r.left + pl, y: r.top + pt, h: 22 }
          }
          let pos = 0
          for (let si = 0; si < stops.length; si++) {
            const st = stops[si]
            const len = st.kind === 1 ? 1 : st.node.nodeValue.length
            const last = si === stops.length - 1
            if (index < pos + len || (last && index === pos + len)) {
              if (st.kind === 1) {
                const r = st.el.getBoundingClientRect()
                if (index === pos) return { x: r.left, y: r.top, h: r.height }
                if (last && index === pos + 1) return { x: r.right, y: r.top, h: r.height }
              } else {
                const off = Math.max(0, Math.min(st.node.nodeValue.length, index - pos))
                try {
                  const range = doc.createRange()
                  range.setStart(st.node, off)
                  range.setEnd(st.node, off)
                  const rects = range.getClientRects()
                  if (rects.length) { const r = rects[0]; return { x: r.left, y: r.top, h: r.height || 22 } }
                  if (off > 0) {
                    range.setStart(st.node, off - 1)
                    range.setEnd(st.node, off)
                    const rs = range.getClientRects()
                    if (rs.length) { const r = rs[rs.length - 1]; return { x: r.right, y: r.top, h: r.height || 22 } }
                  }
                } catch (e) {}
              }
              break
            }
            pos += len
          }
          const st = stops[stops.length - 1]
          try {
            if (st.kind === 1) { const r = st.el.getBoundingClientRect(); return { x: r.right, y: r.top, h: r.height } }
            const range = doc.createRange()
            range.setStart(st.node, st.node.nodeValue.length)
            range.setEnd(st.node, st.node.nodeValue.length)
            const rects = range.getClientRects()
            if (rects.length) { const r = rects[0]; return { x: r.left, y: r.top, h: r.height || 22 } }
            range.setStart(st.node, Math.max(0, st.node.nodeValue.length - 1))
            range.setEnd(st.node, st.node.nodeValue.length)
            const rs = range.getClientRects()
            if (rs.length) { const r = rs[rs.length - 1]; return { x: r.right, y: r.top, h: r.height || 22 } }
          } catch (e) {}
          return null
        }
        const update = () => {
          try {
            const focused = doc.activeElement === ta
            const a = ta.selectionStart
            const b = ta.selectionEnd
            if (!focused || a == null || a !== b) { caret.style.display = 'none'; return }
            const p = pointFor(a)
            if (!p) { caret.style.display = 'none'; return }
            const gr = grow.getBoundingClientRect()
            caret.style.left = (p.x - gr.left) + 'px'
            caret.style.top = (p.y - gr.top) + 'px'
            caret.style.height = Math.max(16, Math.min(34, p.h || 22)) + 'px'
            caret.style.display = 'block'
            caret.style.animation = 'none'
            void caret.offsetWidth
            caret.style.animation = 'wb-caret-blink 1.06s steps(1,end) infinite'
            hideNativeCaret()
            try {
              const need = backdrop.scrollHeight
              if (need > grow.clientHeight) grow.style.minHeight = need + 'px'
              else grow.style.minHeight = ''
            } catch (e) {}
          } catch (e) {}
        }
        const ac = new AbortController()
        const sig = { signal: ac.signal }
        doc.addEventListener('selectionchange', update, sig)
        ta.addEventListener('input', update, sig)
        ta.addEventListener('focus', update, sig)
        ta.addEventListener('blur', () => { caret.style.display = 'none' }, sig)
        let mo = null
        try {
          mo = new MutationObserver(() => update())
          mo.observe(backdrop, { childList: true, subtree: true, characterData: true })
        } catch (e) {}
        update()
        return () => {
          try { ac.abort() } catch (e) {}
          try { if (mo) mo.disconnect() } catch (e) {}
          try { caret.remove() } catch (e) {}
          try { if (styleTag) styleTag.remove() } catch (e) {}
          try { card.removeAttribute('data-wb-caret') } catch (e) {}
          try { grow.style.minHeight = '' } catch (e) {}
        }
      } catch (e) {
        return undefined
      }
    }

    // 输入历史 ↑/↓ recall, terminal-style, over the composer textarea:
    //   Up   (draft effectively empty — no text, no chips) -> recall newest entry
    //   Up/Down while recalling                            -> step older / newer
    //   Down past the newest                                -> restore original draft
    //   any other key (typing, Enter, Escape...)            -> leave recall mode, keep text
    // Never hijacks IME composition (isComposing / keyCode 229), never hijacks Up
    // inside a non-empty draft (caret must still move), and never enters recall
    // while file chips exist (setDraft is a plain-string replace and would drop
    // their occurrence metadata).
    function setupInputHistory() {
      try {
        const doc = (typeof document !== 'undefined') ? document : null
        if (!doc || !doc.querySelectorAll) return undefined
        let ta = null
        try {
          const tas = doc.querySelectorAll('textarea')
          for (let i = 0; i < tas.length; i++) {
            if (tas[i].closest && tas[i].closest('[data-composer-card]')) { ta = tas[i]; break }
          }
        } catch (e) {}
        if (!ta) return undefined
        const applyDraft = (text) => {
          const acts = store.inputActions
          if (!acts || typeof acts.setDraft !== 'function') return false
          try { acts.setDraft(text) } catch (e) { return false }
          later(() => { try { const len = ta.value.length; ta.setSelectionRange(len, len) } catch (e) {} }, 0)
          return true
        }
        const onKeyDown = (e) => {
          if (e.isComposing || e.keyCode === 229) return
          const key = e.key
          if (key === 'ArrowUp' || key === 'ArrowDown') {
            const st = store.input
            const hist = store.userHistory || []
            if (!st || !hist.length) return
            if (st.phase !== 'plain' && st.phase !== 'claimed') return
            const draft = String(st.draft || '')
            if (key === 'ArrowUp') {
              const nav = store.histNav
              if (!nav) {
                if (st.occurrences && st.occurrences.length) return
                if (draft.replace(/\uFFFC/g, '').trim()) return
                if (!applyDraft(hist[0])) return
                store.histNav = { index: 0, original: draft }
              } else if (nav.index < hist.length - 1) {
                nav.index += 1
                if (!applyDraft(hist[nav.index])) return
              }
              e.preventDefault()
            } else {
              const nav = store.histNav
              if (!nav) return
              if (nav.index > 0) { nav.index -= 1; applyDraft(hist[nav.index]) }
              else { store.histNav = null; applyDraft(nav.original) }
              e.preventDefault()
            }
          } else if (store.histNav && key !== 'Shift' && key !== 'Control' && key !== 'Alt' && key !== 'Meta' && key !== 'CapsLock') {
            store.histNav = null
          }
        }
        const ac = new AbortController()
        ta.addEventListener('keydown', onKeyDown, { capture: true, signal: ac.signal })
        return () => { try { ac.abort() } catch (e) {} }
      } catch (e) {
        return undefined
      }
    }

    function startRename(s) {
      const sid = String(s.id != null ? s.id : '')
      const label = s.displayTitle || s.title || ('\u4f1a\u8bdd ' + sid.slice(0, 8))
      store.menuSessionId = null
      store.renameTarget = { id: sid, draft: label }
      store.renameError = null
      notify()
    }
    function cancelRename() {
      store.renameTarget = null
      store.renameError = null
      store.renameBusy = false
      notify()
    }
    async function confirmRename() {
      const t = store.renameTarget
      if (!t || store.renameBusy) return
      const name = String(t.draft || '').trim()
      if (!name) return
      const b = (sessionsSvc && sessionsSvc.binding) ? sessionsSvc.binding(t.id) : undefined
      const s = b && b.session
      if (!s) { store.renameError = '\u4f1a\u8bdd\u672a\u6302\u8f7d\uff0c\u65e0\u6cd5\u91cd\u547d\u540d'; notify(); return }
      store.renameBusy = true
      store.renameError = null
      notify()
      try {
        const r = await s.rename(name)
        if (!r || !r.ok) {
          store.renameError = String((r && r.error && r.error.message) || '\u91cd\u547d\u540d\u5931\u8d25')
          store.renameBusy = false
          notify()
          return
        }
        store.renameTarget = null
        store.renameError = null
        store.renameBusy = false
        notify()
      } catch (e) {
        store.renameError = String((e && e.message) || e)
        store.renameBusy = false
        notify()
      }
    }
    function doFork(sid) {
      store.menuSessionId = null
      notify()
      if (!sessionsSvc || !sessionsSvc.fork) return
      sessionsSvc.fork({ sessionId: sid, increaseTitle: true })
        .then((childId) => { if (childId) { try { sessionsSvc.open(childId) } catch (e) { warn('open failed', e) } } })
        .catch((e) => warn('fork failed', e))
    }
    function doArchive(sid) {
      store.menuSessionId = null
      notify()
      if (!workspacesSvc || !workspacesSvc.archiveSession) return
      try {
        const p = workspacesSvc.archiveSession(sid)
        if (p && typeof p.catch === 'function') p.catch((e) => warn('archive failed', e))
      } catch (e) { warn('archive failed', e) }
    }

    async function loadDir(path, expand) {
      const prev = store.tree[path] || {}
      store.tree = Object.assign({}, store.tree)
      store.tree[path] = { status: 'loading', entries: prev.entries || [], expanded: expand ? true : !!prev.expanded, error: null }
      notify()
      const r = await callHost('wb/list-dir', { path: path })
      store.tree = Object.assign({}, store.tree)
      store.tree[path] = { status: (r && r.error) ? 'error' : 'ready', entries: (r && r.entries) || [], expanded: expand ? true : !!prev.expanded, error: (r && r.error) || null }
      notify()
    }
    function toggleDir(path) {
      const node = store.tree[path]
      if (!node || node.status !== 'ready' || !node.entries.length) { loadDir(path, true); return }
      node.expanded = !node.expanded
      notify()
    }
    // 会话产物 aggregation — the SAME source the native chat view renders as its
    // "产物" chips: the client conversation projection's per-turn `deliverables`
    // Location data (published by @deepseek-ai/dsh-client-ui-deliverables). A
    // path qualifies only when its tool call rendered a diff/edit card AND the
    // tool/result succeeded — render intent no host-side log folding can
    // replicate (failed edits, deletes and reads correctly contribute nothing).
    // One flat list for the whole session: walk every turn, keep the latest
    // seq per path, newest first.
    function deliverablesFromTimeline(timeline) {
      const out = []
      if (!timeline || !timeline.turns) return out
      const byPath = new Map()
      const order = timeline.turnOrder || []
      for (let i = 0; i < order.length; i++) {
        const turn = timeline.turns.get(order[i])
        if (!turn || !turn.data || typeof turn.data.get !== 'function') continue
        // turn.data.get returns the published Location-data VALUE itself:
        // { produced: [{ seq, path }] } (see MutableLocationDataStore.get).
        const produced = turn.data.get('deliverables')
        if (!produced || !Array.isArray(produced.produced)) continue
        const items = produced.produced
        const ts = (turn.end && Number(turn.end.time) > 0) ? Number(turn.end.time) : 0
        for (let j = 0; j < items.length; j++) {
          const item = items[j]
          const p = (item && typeof item.path === 'string') ? item.path : ''
          if (!p) continue
          byPath.set(p, { path: p, ts: ts, seq: Number(item.seq) || 0 })
        }
      }
      for (const entry of byPath.values()) out.push(entry)
      out.sort((a, b) => (b.seq || 0) - (a.seq || 0))
      if (out.length > 200) out.length = 200
      return out
    }
    // 输入历史 recall source — the SAME conversation projection the chat view
    // renders: snap.chat.nodes keyed by snap.chat.order. Nodes of kind 'user'
    // (and 'steering', messages the user sent mid-run) carry data.content, an
    // array of blocks; text blocks are the typed prompt. Newest first, plain
    // text only (file chips are dropped — the draft string has no occurrence
    // metadata to rebuild them), consecutive duplicates collapsed, cap 100.
    function userHistoryFromSnap(snap) {
      const out = []
      try {
        const chat = snap && snap.chat
        if (!chat || !chat.nodes) return out
        const order = chat.order || []
        for (let i = 0; i < order.length; i++) {
          const n = chat.nodes.get(order[i])
          if (!n || (n.kind !== 'user' && n.kind !== 'steering')) continue
          const content = n.data && n.data.content
          if (!Array.isArray(content)) continue
          let text = ''
          for (let j = 0; j < content.length; j++) {
            const b = content[j]
            if (b && b.type === 'text' && typeof b.text === 'string' && b.text) text += (text ? '\n' : '') + b.text
          }
          text = text.trim()
          if (!text) continue
          if (out.length && out[out.length - 1] === text) continue
          out.push(text)
        }
      } catch (e) { /* history is best-effort; never break the composer */ }
      if (out.length > 100) out = out.slice(-100)
      out.reverse()
      return out
    }
    function switchWorkspace(id) {
      store.activeWorkspaceId = id
      store.wsMenuOpen = false
      store.tree = {}
      notify()
      if (workspacesSvc && id && id !== '__other__') {
        try { workspacesSvc.startSession(id) } catch (e) {}
      }
    }
    function openSession(id) {
      store.currentSessionId = id
      notify()
      try { if (sessionsSvc) sessionsSvc.open(id) } catch (e) {}
    }
    async function addWorkspace() {
      if (!workspacesSvc || store.wsBusy) return
      store.wsBusy = true; notify()
      try {
        const dir = await workspacesSvc.pickDirectory()
        if (dir) {
          // create() resolves { workspaceId } — switch to the new workspace right
          // away (native pick flow does onPick(workspace.workspaceId) the same way);
          // the old code created but never switched, so the sidebar stayed put.
          const created = await workspacesSvc.create({ path: dir })
          const newId = created && (created.workspaceId != null ? created.workspaceId : created.id)
          if (newId) switchWorkspace(String(newId))
        }
      } catch (e) {}
      store.wsBusy = false; notify()
    }
    async function removeWorkspace(id) {
      if (!workspacesSvc || !id || id === '__other__') return
      const active = store.workspaces.filter((w) => w.id === id)[0]
      const label = active ? (active.title || baseName(active.path)) : '该工作区'
      if (typeof window === 'undefined' || !window.confirm('移除工作区「' + label + '」？\n（仅从列表移除分组，不删除磁盘文件；其中的会话会回到「其他 / 未分组」）')) return
      try {
        await workspacesSvc.delete(id)
      } catch (e) { warn('remove workspace failed', e) }
      // deleting the active workspace: fall back to the first remaining one
      if (store.activeWorkspaceId === id) {
        store.activeWorkspaceId = null
        store.tree = {}
        syncModel()
      }
      store.wsMenuOpen = false
      notify()
    }
    function findTabIndex(path) {
      for (let i = 0; i < store.previewTabs.length; i++) { if (store.previewTabs[i].path === path) return i }
      return -1
    }
    function activateTab(path) {
      store.previewActive = path
      store.previewOpen = true
      store.previewCollapsed = false
      notify()
    }
    function collapsePreview() {
      store.previewCollapsed = true
      notify()
    }
    function expandPreview() {
      store.previewCollapsed = false
      notify()
    }
    async function openPreview(path) {
      const p = String(path)
      const name = baseName(p)
      const kind = kindOf(extOf(name))
      let idx = findTabIndex(p)
      if (idx < 0) {
        store.previewTabs.push({ path: p, name: name, kind: kind, status: 'loading', loaded: false })
        idx = store.previewTabs.length - 1
      }
      store.previewActive = p
      store.previewOpen = true
      store.previewCollapsed = false
      notify()
      const tab = store.previewTabs[idx]
      if (tab.loaded || previewInflight.has(p)) return
      previewInflight.add(p)
      try {
        if (kind === 'image') {
          const r = await withTimeout(callHost('wb/read-asset', { path: p }), 20000, '\u56fe\u7247\u8bfb\u53d6\u8d85\u65f6')
          const t = store.previewTabs[findTabIndex(p)]
          if (!t || t.loaded) return
          if (r && r.b64) { t.status = 'image'; t.url = 'data:' + (extOf(name) === 'svg' ? 'image/svg+xml' : 'image/' + (extOf(name) === 'jpg' ? 'jpeg' : extOf(name))) + ';base64,' + r.b64; t.loaded = true }
          else { t.status = 'error'; t.message = '\u65e0\u6cd5\u8bfb\u53d6\u56fe\u7247\uff1a' + ((r && r.error) || '\u4e0d\u652f\u6301') }
          notify(); return
        }
        const r = await withTimeout(callHost('wb/read-file', { path: p }), 20000, '\u8bfb\u53d6\u8d85\u65f6\uff08\u6587\u4ef6\u53ef\u80fd\u8fc7\u5927\uff09')
        const t = store.previewTabs[findTabIndex(p)]
        if (!t || t.loaded) return
        if (!r || r.error) { t.status = 'error'; t.message = (r && r.error) || '\u8bfb\u53d6\u5931\u8d25'; notify(); return }
        t.status = 'ready'
        if (kind === 'md') {
          // Render caps: a 512KB md is tens of thousands of lines; mdToHtml is synchronous and a
          // giant srcDoc freezes the whole page. Cap lines/chars and surface a note instead.
          let src = String(r.content)
          let limited = false
          if (src.length > 200000) { src = src.slice(0, 200000); limited = true }
          let lines = src.split('\n')
          if (lines.length > 4000) { lines = lines.slice(0, 4000); limited = true }
          t.doc = await inlineAssets(wrapDoc(mdToHtml(lines.join('\n')), isDark()), p)
          t.noteText = limited ? ('\u6587\u4ef6\u8f83\u5927\uff0c\u4ec5\u6e32\u67d3\u524d ' + lines.length + ' \u884c\uff1b\u5b8c\u6574\u5185\u5bb9\u53ef\u8ba9\u667a\u80fd\u4f53\u8bfb\u53d6\u6307\u5b9a\u884c\u8303\u56f4') : null
        } else if (kind === 'html') {
          let src = String(r.content)
          let limited = false
          if (src.length > 200000) { src = src.slice(0, 200000); limited = true }
          t.doc = await inlineAssets(src, p)
          t.noteText = limited ? '\u6587\u4ef6\u8f83\u5927\uff0c\u4ec5\u9884\u89c8\u524d 200KB \u5185\u5bb9' : null
        } else {
          const all = String(r.content).split('\n')
          t.lines = all.slice(0, 3000)
          t.totalLines = all.length
        }
        t.truncated = !!r.truncated
        t.loaded = true
        notify()
      } finally {
        previewInflight.delete(p)
      }
    }
    function closeTab(path) {
      const idx = findTabIndex(path)
      if (idx < 0) return
      store.previewTabs.splice(idx, 1)
      if (store.previewActive === path) {
        const next = store.previewTabs[idx] || store.previewTabs[idx - 1] || null
        store.previewActive = next ? next.path : null
      }
      if (!store.previewTabs.length) { store.previewOpen = false; store.previewCollapsed = false }
      notify()
    }
    function closePreview() {
      store.previewTabs = []
      store.previewActive = null
      store.previewOpen = false
      store.previewCollapsed = false
      notify()
    }

    function escHtml(s) {
      return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    }
    // Relative images in a previewed md/html cannot load: the srcdoc document has no base URL,
    // file:// is blocked from http pages, and the sandboxed host half cannot register a static
    // route (webServer is not exposed to dynamic plugins). Fetch each relative image through the
    // wb/read-asset RPC (base64) and inline it as a data: URI. Caps: 2MB/image, 12MB total, 90 imgs.
    async function inlineAssets(docHtml, filePath) {
      try {
        const dir = String(filePath).replace(/[^/]*$/, '')
        const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', ico: 'image/x-icon', bmp: 'image/bmp', avif: 'image/avif' }
        const re = /<img\b[^>]*\bsrc\s*=\s*("([^"]*)"|'([^']*)')/gi
        const seen = new Map()
        let totalB64 = 0
        let m
        while ((m = re.exec(docHtml)) !== null) {
          const raw = m[2] !== undefined ? m[2] : m[3]
          if (!raw || seen.has(raw)) continue
          if (/^(data:|https?:|file:|\/\/|#)/i.test(raw)) continue
          if (raw.length > 400) { seen.set(raw, null); continue }
          const parts = (raw.charAt(0) === '/' ? raw : dir + raw).split('/')
          const stack = []
          for (const seg of parts) {
            if (seg === '' || seg === '.') continue
            if (seg === '..') { stack.pop(); continue }
            stack.push(seg)
          }
          const abs = '/' + stack.join('/')
          if (seen.has(abs)) { seen.set(raw, seen.get(abs)); continue }
          seen.set(raw, null)
          seen.set(abs, null)
          if (seen.size > 90) continue
          if (totalB64 > 12 * 1024 * 1024) continue
          const r = await withTimeout(callHost('wb/read-asset', { path: abs }), 15000, null)
          if (r && r.b64 && r.size > 0 && r.size <= 2 * 1024 * 1024) {
            const dot = abs.lastIndexOf('.')
            const ext = (dot >= 0 ? abs.slice(dot + 1) : '').toLowerCase()
            const dataUri = 'data:' + (MIME[ext] || 'application/octet-stream') + ';base64,' + r.b64
            seen.set(raw, dataUri)
            seen.set(abs, dataUri)
            totalB64 += r.b64.length
          }
        }
        let out = docHtml
        for (const [k, v] of seen) {
          if (typeof v !== 'string') continue
          const esc = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
          out = out.replace(new RegExp('(src\\s*=\\s*)(["\'])' + esc + '(["\'])', 'gi'), '$1$2' + v + '$3')
        }
        return out
      } catch (e) { return docHtml }
    }
    function inlineMd(s) {
      let x = escHtml(s)
      x = x.replace(/`([^`]+)`/g, '<code>$1</code>')
      x = x.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      x = x.replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>')
      x = x.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>')
      return x
    }
    function mdToHtml(src) {
      const lines = String(src).split('\n')
      const out = []
      let i = 0
      // Loop guard: every branch must advance i. A construct that matches isBlockStart but is
      // handled by no branch (an INDENTED ``` fence under the old column-0-only fence regex)
      // used to leave i stuck and spin the main thread at 100% CPU — and withTimeout cannot
      // fire while the event loop is blocked, so this always-advance rule is the real fix.
      const isBlockStart = (s) => /^\s*(```|#{1,6}\s|>|\s*([-*+]|\d+[.)])\s|\s*(-{3,}|\*{3,})\s*$)/.test(s)
      while (i < lines.length) {
        const line = lines[i]
        // Code fence, indented (list-nested) or flush. Fence content dedents up to 3 spaces.
        if (/^\s*```/.test(line)) {
          const buf = []; i++
          while (i < lines.length && !/^\s*```/.test(lines[i])) { buf.push(lines[i].replace(/^\s{0,3}/, '')); i++ }
          i++
          out.push('<pre class="code"><code>' + escHtml(buf.join('\n')) + '</code></pre>')
          continue
        }
        // GFM table: a |row| line followed by a |---|---| separator line.
        if (line.indexOf('|') >= 0 && lines[i + 1] !== undefined && lines[i + 1].indexOf('-') >= 0 && /^\s*\|?[\s:|-][-|\s:]*\|?\s*$/.test(lines[i + 1])) {
          const cells = (r) => r.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((c) => c.trim())
          const head = cells(line)
          const body = []
          i += 2
          while (i < lines.length && lines[i].trim() && lines[i].indexOf('|') >= 0) { body.push(cells(lines[i])); i++ }
          let t = '<table class="mdt"><thead><tr>' + head.map((c) => '<th>' + inlineMd(c) + '</th>').join('') + '</tr></thead><tbody>'
          for (let r = 0; r < body.length; r++) t += '<tr>' + body[r].map((c) => '<td>' + inlineMd(c) + '</td>').join('') + '</tr>'
          out.push(t + '</tbody></table>')
          continue
        }
        const hd = /^(#{1,6})\s+(.*)$/.exec(line)
        if (hd) { const lv = hd[1].length; out.push('<h' + lv + '>' + inlineMd(hd[2]) + '</h' + lv + '>'); i++; continue }
        if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) { out.push('<hr/>'); i++; continue }
        const bq = /^>\s?/
        if (bq.test(line)) {
          const buf = []
          while (i < lines.length && bq.test(lines[i])) { buf.push(lines[i].replace(bq, '')); i++ }
          out.push('<blockquote>' + inlineMd(buf.join(' ')) + '</blockquote>')
          continue
        }
        const ul = /^\s*[-*+]\s+(.*)$/
        const ol = /^\s*\d+[.)]\s+(.*)$/
        if (ul.test(line) || ol.test(line)) {
          const ordered = ol.test(line)
          const buf = []
          while (i < lines.length) {
            const m = ordered ? ol.exec(lines[i]) : ul.exec(lines[i])
            if (!m) break
            buf.push('<li>' + inlineMd(m[1]) + '</li>'); i++
          }
          out.push(ordered ? '<ol>' + buf.join('') + '</ol>' : '<ul>' + buf.join('') + '</ul>')
          continue
        }
        if (!line.trim()) { i++; continue }
        const buf = []
        while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) { buf.push(lines[i]); i++ }
        // Safety net: isBlockStart matched but no branch consumed it (indented headings etc.) —
        // emit as a plain paragraph line and ALWAYS advance at least one line.
        if (!buf.length) { out.push('<p>' + inlineMd(line.trim()) + '</p>'); i++; continue }
        out.push('<p>' + inlineMd(buf.join(' ')) + '</p>')
      }
      return out.join('\n')
    }
    function wrapDoc(body, dark) {
      const bg = dark ? '#16191f' : '#ffffff'
      const fg = dark ? '#d7dae0' : '#24292f'
      const sub = dark ? '#8a919d' : '#57606a'
      const border = dark ? '#2e3440' : '#e4e7ec'
      const accent = dark ? '#7d94ff' : '#4d6bfe'
      const codeBg = dark ? '#10131a' : '#f6f8fa'
      return '<!doctype html><html><head><meta charset="utf-8"><style>' +
        'body{margin:0;padding:18px 22px;background:' + bg + ';color:' + fg + ';font:14px/1.75 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;word-break:break-word;overflow-wrap:anywhere}' +
        'a{color:' + accent + ';text-decoration:none}a:hover{text-decoration:underline}' +
        'h1,h2,h3,h4,h5,h6{line-height:1.35;margin:1.1em 0 .5em}h1,h2{border-bottom:1px solid ' + border + ';padding-bottom:.25em}' +
        'code{font:12.5px/1.6 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:' + codeBg + ';padding:2px 5px;border-radius:4px}' +
        'pre{background:' + codeBg + ';border:1px solid ' + border + ';border-radius:8px;padding:12px 14px;overflow:auto}' +
        'pre.code code{background:none;padding:0}' +
        'blockquote{margin:.8em 0;padding:.2em 1em;border-left:3px solid ' + border + ';color:' + sub + '}' +
        'hr{border:none;border-top:1px solid ' + border + ';margin:1.4em 0}' +
        'ul,ol{padding-left:1.5em}li{margin:.25em 0}' +
        'table.mdt{border-collapse:collapse;margin:1em 0;width:100%;font-size:13px}' +
        'table.mdt th,table.mdt td{border:1px solid ' + border + ';padding:6px 10px;text-align:left;vertical-align:top}' +
        'table.mdt th{background:' + codeBg + '}' +
        'img{max-width:100%}' +
        '</style></head><body>' + body + '</body></html>'
    }
    function codeDoc(content, name, dark) {
      const bg = dark ? '#16191f' : '#ffffff'
      const fg = dark ? '#d7dae0' : '#24292f'
      const num = dark ? '#4b5563' : '#b8c0cc'
      const border = dark ? '#2e3440' : '#e9edf2'
      const bar = dark ? '#1b1f27' : '#f6f8fa'
      const MAX = 8000
      const all = String(content).split('\n')
      const truncated = all.length > MAX
      const lines = all.slice(0, MAX)
      let rows = ''
      for (let i = 0; i < lines.length; i++) {
        rows += '<tr><td class="n">' + (i + 1) + '</td><td class="c">' + (lines[i] ? escHtml(lines[i]) : '&nbsp;') + '</td></tr>'
      }
      return '<!doctype html><html><head><meta charset="utf-8"><style>' +
        'body{margin:0;background:' + bg + ';color:' + fg + ';font:12.5px/1.6 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}' +
        '.bar{position:sticky;top:0;padding:7px 14px;background:' + bar + ';border-bottom:1px solid ' + border + ';font-size:11.5px;color:' + num + ';white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
        'table{border-collapse:collapse;width:100%}' +
        'td{padding:0 8px 0 0;vertical-align:top;white-space:pre}' +
        'td.n{text-align:right;color:' + num + ';user-select:none;width:1%;min-width:44px;padding-left:14px}' +
        'td.c{padding-right:14px}' +
        '.more{padding:8px 14px;color:' + num + ';border-top:1px solid ' + border + '}' +
        '</style></head><body><div class="bar">' + escHtml(name) + (truncated ? '\uff08\u4ec5\u663e\u793a\u524d ' + MAX + ' \u884c\uff09' : '') + '</div>' +
        '<table>' + rows + '</table>' + (truncated ? '<div class="more">\u2026 \u6587\u4ef6\u5171 ' + all.length + ' \u884c</div>' : '') + '</body></html>'
    }

    function WorkspaceSwitcher() {
      const st = useStore()
      const c = colors()
      const model = sessionModel()
      const active = st.workspaces.filter((w) => w.id === st.activeWorkspaceId)[0]
      const title = active ? (active.title || baseName(active.path)) : (st.activeWorkspaceId === '__other__' ? '\u5176\u4ed6\u4f1a\u8bdd' : '\u9009\u62e9\u5de5\u4f5c\u533a')
      return h('div', { style: { position: 'relative', padding: '10px 8px 8px' } },
        st.wsMenuOpen ? h('div', { style: { position: 'fixed', inset: 0, zIndex: 25 }, onClick: () => { store.wsMenuOpen = false; notify() } }) : null,
        // Section label above the switcher — same minor-header style as the
        // 会话 · N row below, so a bare dropdown never puzzles new users.
        // Font scale aligned to the native sidebar (meta text = 12px).
        h('div', { style: { display: 'flex', alignItems: 'center', padding: '0 10px 4px', color: c.sub, fontSize: 13, fontWeight: 500 } },
          h('span', { style: { flex: 1 } }, '\u5de5\u4f5c\u533a'),
        ),
        h('button', {
          onClick: () => { store.wsMenuOpen = !store.wsMenuOpen; notify() },
          title: '\u70b9\u51fb\u5207\u6362\u5de5\u4f5c\u533a',
          style: { width: '100%', display: 'flex', alignItems: 'center', gap: 8, padding: '8px 10px', background: c.bgSub, border: '1px solid ' + c.border, borderRadius: 9, cursor: 'pointer', color: c.text, fontSize: 14, textAlign: 'left' },
        },
          h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 600 } }, title),
          h('span', { style: { color: c.sub, fontSize: 11 } }, '\u25be'),
        ),
        st.wsMenuOpen ? h('div', { style: { position: 'absolute', top: '100%', left: 8, right: 8, maxHeight: 320, overflowY: 'auto', background: c.bg, border: '1px solid ' + c.border, borderRadius: 10, boxShadow: '0 8px 28px rgba(0,0,0,.18)', zIndex: 30 } },
          st.workspaces.map((w) =>
            h('div', {
              key: w.id,
              onClick: () => { switchWorkspace(w.id) },
              style: { display: 'flex', alignItems: 'center', gap: 8, padding: '7px 10px', cursor: 'pointer', background: st.activeWorkspaceId === w.id ? c.hover : 'transparent', borderRadius: 7 },
            },
              h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 13.5 } }, w.title || baseName(w.path)),
              h('span', { style: { fontSize: 12, color: c.sub } }, String((model.groups[w.id] || []).length)),
              h('button', {
                onClick: (e) => { e.stopPropagation(); removeWorkspace(w.id) },
                onMouseEnter: (e) => { e.currentTarget.style.color = '#e5534b' },
                onMouseLeave: (e) => { e.currentTarget.style.color = c.sub },
                title: '\u79fb\u9664\u5de5\u4f5c\u533a',
                style: { width: 18, height: 18, display: 'flex', alignItems: 'center', justifyContent: 'center', border: 'none', background: 'transparent', color: c.sub, cursor: 'pointer', borderRadius: 4, padding: 0, flex: '0 0 auto', fontSize: 13, lineHeight: 1 },
              }, '\u00d7'),
            )),
          model.other.length ? h('div', {
            onClick: () => { switchWorkspace('__other__') },
            style: { display: 'flex', alignItems: 'center', gap: 8, padding: '7px 10px', cursor: 'pointer', background: st.activeWorkspaceId === '__other__' ? c.hover : 'transparent', borderRadius: 7 },
          },
            h('span', { style: { flex: 1, fontSize: 13.5 } }, '\u5176\u4ed6 / \u672a\u5206\u7ec4'),
            h('span', { style: { fontSize: 12, color: c.sub } }, String(model.other.length)),
          ) : null,
          h('div', { style: { borderTop: '1px solid ' + c.border, padding: 6, display: 'flex', gap: 6 } },
            h('button', {
              onClick: () => { addWorkspace() },
              style: { flex: 1, fontSize: 12.5, padding: '5px 0', border: '1px solid ' + c.border, background: 'transparent', color: c.sub, borderRadius: 6, cursor: 'pointer' },
            }, store.wsBusy ? '\u2026' : '\uff0b \u6dfb\u52a0\u5de5\u4f5c\u533a'),
          ),
        ) : null,
        active ? h('div', { style: { padding: '4px 10px 0', fontSize: 11.5, color: c.sub, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, active.path) : null,
      )
    }

    function MenuEscOverlay() {
      const ref = React.useRef(null)
      React.useEffect(() => { if (ref.current) { try { ref.current.focus() } catch (e) {} } }, [])
      return h('div', {
        ref: ref,
        tabIndex: -1,
        style: { position: 'fixed', inset: 0, zIndex: 29 },
        onClick: () => { store.menuSessionId = null; notify() },
        onKeyDown: (e) => { if (e.key === 'Escape') { store.menuSessionId = null; notify() } },
      })
    }

    function menuItem(label, iconEl, onClick, c) {
      return h('div', {
        onClick: (e) => { e.stopPropagation(); onClick() },
        style: { display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px', cursor: 'pointer', borderRadius: 6, fontSize: 12.5, color: c.text },
        onMouseEnter: (e) => { e.currentTarget.style.background = c.hover },
        onMouseLeave: (e) => { e.currentTarget.style.background = 'transparent' },
      },
        h('span', { style: { flex: '0 0 auto', width: 18, height: 18, display: 'flex', alignItems: 'center', justifyContent: 'center' } }, iconEl),
        h('span', { style: { minWidth: 0 } }, label),
      )
    }

    function RenameEditor() {
      const st = useStore()
      const t = st.renameTarget
      const c = colors()
      const ref = React.useRef(null)
      React.useEffect(() => { if (ref.current) { try { ref.current.focus(); ref.current.select() } catch (e) {} } }, [])
      if (!t) return null
      const val = String(t.draft || '')
      const trimmed = val.trim()
      const disabled = !trimmed || st.renameBusy
      return h('div', { style: { margin: '2px 4px 8px', padding: '7px 8px', background: c.bgSub, border: '1px solid ' + c.border, borderRadius: 8 } },
        h('input', {
          ref: ref,
          value: val,
          disabled: st.renameBusy,
          onChange: (e) => { store.renameTarget = { id: t.id, draft: e.target.value }; notify() },
          onKeyDown: (e) => {
            if (e.key === 'Enter') { e.preventDefault(); confirmRename() }
            else if (e.key === 'Escape') { e.preventDefault(); cancelRename() }
          },
          onBlur: () => { if (store.renameTarget) cancelRename() },
          style: { width: '100%', fontSize: 14, padding: '4px 8px', border: '1px solid ' + c.border, borderRadius: 6, background: c.bg, color: c.text, outline: 'none', boxSizing: 'border-box' },
        }),
        st.renameError ? h('div', { style: { fontSize: 11, color: '#e5534b', padding: '3px 2px 0' } }, st.renameError) : null,
        h('div', { style: { display: 'flex', gap: 6, marginTop: 6, justifyContent: 'flex-end' } },
          h('button', {
            onMouseDown: (e) => { e.preventDefault() },
            onClick: () => { cancelRename() },
            style: { fontSize: 11.5, padding: '3px 10px', border: '1px solid ' + c.border, background: 'transparent', color: c.sub, borderRadius: 6, cursor: 'pointer' },
          }, '\u53d6\u6d88'),
          h('button', {
            onMouseDown: (e) => { e.preventDefault() },
            onClick: () => { confirmRename() },
            disabled: disabled,
            style: { fontSize: 11.5, padding: '3px 10px', border: 'none', background: disabled ? c.border : c.accent, color: disabled ? c.sub : '#ffffff', borderRadius: 6, cursor: disabled ? 'default' : 'pointer' },
          }, st.renameBusy ? '\u2026' : '\u786e\u8ba4'),
        ),
      )
    }

    function SessionPane() {
      const st = useStore()
      const c = colors()
      const model = sessionModel()
      const active = st.workspaces.filter((w) => w.id === st.activeWorkspaceId)[0]
      let list
      if (st.activeWorkspaceId === '__other__') list = model.other
      else if (active) list = model.groups[active.id] || []
      else list = []
      // 置顶 sessions float to the top; within each group newest first.
      list = list.slice().sort((a, b) => {
        const pa = st.pinned.has(String(a.id != null ? a.id : '')) ? 0 : 1
        const pb = st.pinned.has(String(b.id != null ? b.id : '')) ? 0 : 1
        if (pa !== pb) return pa - pb
        return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0)
      })
      const shown = list.slice(0, 120)
      return h('div', { style: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' } },
        st.menuSessionId ? h(MenuEscOverlay) : null,
        h('div', { style: { display: 'flex', alignItems: 'center', padding: '4px 12px', color: c.sub, fontSize: 13, fontWeight: 500 } },
          h('span', { style: { flex: 1 } }, '\u4f1a\u8bdd \u00b7 ' + list.length),
        ),
        h('div', { style: { flex: 1, overflowY: 'auto', padding: '0 6px 10px' } },
          !shown.length ? h('div', { style: { padding: '18px 10px', color: c.sub, fontSize: 13, textAlign: 'center' } }, '\u6b64\u5de5\u4f5c\u533a\u6682\u65e0\u4f1a\u8bdd') : null,
          shown.map((s) => {
            const sid = String(s.id != null ? s.id : '')
            const on = sid === st.currentSessionId
            const pinned = st.pinned.has(sid)
            const live = liveStatus(s)
            const label = s.blank ? '\u65b0\u4f1a\u8bdd' : (s.displayTitle || s.title || ('\u4f1a\u8bdd ' + sid.slice(0, 8)))
            const menuOpen = st.menuSessionId === sid
            const renaming = !!(st.renameTarget && st.renameTarget.id === sid)
            return h(Fr, { key: sid },
              h('div', {
                onMouseEnter: () => { store.hoverSessionId = sid; notify() },
                onMouseLeave: () => { if (store.hoverSessionId === sid) { store.hoverSessionId = null; notify() } },
                onClick: () => { openSession(sid) },
                style: { display: 'flex', alignItems: 'center', gap: 8, padding: '6px 9px', borderRadius: 8, cursor: 'pointer', background: on ? c.hover : 'transparent', marginBottom: 2 },
              },
                live && live.kind === 'pending'
                  ? h('span', { title: live.title, style: { flex: '0 0 auto', width: 14, height: 20, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' } },
                      h('span', { style: { width: 8, height: 8, borderRadius: 4, background: 'var(--dsw-alias-state-warn-primary,#e2a03f)' } }))
                  : live && live.kind === 'running'
                    ? h('span', { title: live.title, style: { flex: '0 0 auto', width: 14, height: 20, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' } },
                        h(RunDot, { size: 11 }))
                    : h('span', { style: { width: 6, height: 6, borderRadius: 3, background: on ? c.accent : c.border, flex: '0 0 auto' } }),
                h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 14, lineHeight: '20px', color: c.text } }, label),
                // 置顶 badge lives at the row TAIL (before the time): the leading slot
                // stays purely the live-status dot (pending > running > selected > idle,
                // same ladder as native), so pin + running coexist instead of overriding.
                pinned ? h('span', { title: '\u5df2\u7f6e\u9876', style: { flex: '0 0 auto', width: 14, height: 20, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', color: c.accent } }, h(IcPin, { size: 12 })) : null,
                h('span', { style: { fontSize: 12, lineHeight: '20px', color: c.sub, flex: '0 0 auto' } }, fmtTime(s.updatedAt)),
                !s.blank ? h('span', { style: { position: 'relative', flex: '0 0 auto' } },
                  h('button', {
                    onClick: (e) => { e.stopPropagation(); store.menuSessionId = menuOpen ? null : sid; notify() },
                    onMouseEnter: (e) => { e.currentTarget.style.color = c.accent },
                    onMouseLeave: (e) => { e.currentTarget.style.color = menuOpen ? c.accent : c.sub },
                    title: '\u4f1a\u8bdd\u64cd\u4f5c',
                    style: { width: 20, height: 20, display: 'flex', alignItems: 'center', justifyContent: 'center', border: 'none', background: 'transparent', color: menuOpen ? c.accent : c.sub, cursor: 'pointer', borderRadius: 5, padding: 0, opacity: (st.hoverSessionId === sid || menuOpen) ? 1 : 0 },
                  }, h(IcEllipsis, { size: 15 })),
                  menuOpen ? h('div', { style: { position: 'absolute', top: '100%', right: 0, marginTop: 3, minWidth: 132, background: c.bg, border: '1px solid ' + c.border, borderRadius: 9, boxShadow: '0 8px 28px rgba(0,0,0,.18)', zIndex: 30, padding: 4 } },
                    menuItem(pinned ? '\u53d6\u6d88\u7f6e\u9876' : '\u7f6e\u9876', h(IcPin, { size: 15 }), () => { togglePin(sid) }, c),
                    menuItem('\u91cd\u547d\u540d', h(IcEdit, { size: 16 }), () => { startRename(s) }, c),
                    menuItem('\u5206\u53c9', h(IcBranch, { size: 16 }), () => { doFork(sid) }, c),
                    menuItem('\u5f52\u6863\u4f1a\u8bdd', h(IcArchive, { size: 16 }), () => { doArchive(sid) }, c),
                  ) : null,
                ) : null,
              ),
              renaming ? h(RenameEditor) : null,
            )
          }),
        ),
      )
    }

    function rowStyle(depth, c) {
      return { display: 'flex', alignItems: 'center', gap: 6, height: 28, paddingLeft: 6 + depth * 13, paddingRight: 6, borderRadius: 7, cursor: 'pointer', fontSize: 13.5, color: c.text }
    }
    function TreeRows(path, depth, c) {
      const node = store.tree[path]
      if (!node || !node.expanded) return null
      if (node.status === 'loading' && !node.entries.length) {
        return h('div', { style: Object.assign(rowStyle(depth, c), { color: c.sub, cursor: 'default' }) }, '\u52a0\u8f7d\u4e2d\u2026')
      }
      if (node.status === 'error' && !node.entries.length) {
        return h('div', { style: Object.assign(rowStyle(depth, c), { color: c.sub, cursor: 'default' }) }, '\u52a0\u8f7d\u5931\u8d25')
      }
      const out = []
      for (const e of node.entries) {
        if (e.name === '.git') continue
        if (e.dir) {
          const open = !!(store.tree[e.path] && store.tree[e.path].expanded)
          out.push(h('div', { key: e.path, onClick: () => { toggleDir(e.path) }, style: rowStyle(depth, c) },
            h('span', { style: { width: 14, flex: '0 0 auto', display: 'flex', alignItems: 'center', justifyContent: 'center' } }, open ? h(IcChevronDown, { size: 12, style: { color: c.sub } }) : h(IcChevronRight, { size: 12, style: { color: c.sub } })),
            h('span', { style: { flex: '0 0 auto', display: 'flex', alignItems: 'center' } }, open ? h(IcFolderOpen, { size: 15, style: { color: c.sub } }) : h(IcFolderClose, { size: 15, style: { color: c.sub } })),
            h('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, e.name),
          ))
          out.push(h(Fr, { key: e.path + '/' }, TreeRows(e.path, depth + 1, c)))
        } else {
          const hovered = store.hoverFilePath === e.path
          out.push(h('div', {
            key: e.path,
            onMouseEnter: () => { store.hoverFilePath = e.path; notify() },
            onMouseLeave: () => { if (store.hoverFilePath === e.path) { store.hoverFilePath = null; notify() } },
            onClick: () => { openPreview(e.path) },
            style: rowStyle(depth, c),
          },
            h('span', { style: { width: 10, flex: '0 0 auto' } }),
            h('span', { style: { width: 15, flex: '0 0 auto' } }),
            h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, e.name),
            h('button', {
              onClick: (ev) => { ev.stopPropagation(); addFileRef(e.path) },
              onMouseEnter: (ev) => { ev.currentTarget.style.color = c.accent },
              onMouseLeave: (ev) => { ev.currentTarget.style.color = c.sub },
              title: '\u6dfb\u52a0\u5230\u5bf9\u8bdd',
              style: { width: 20, height: 20, display: 'flex', alignItems: 'center', justifyContent: 'center', border: 'none', background: 'transparent', color: c.sub, cursor: 'pointer', borderRadius: 5, padding: 0, flex: '0 0 auto', opacity: hovered ? 1 : 0 },
            }, h(IcPlus, { size: 14 })),
          ))
        }
      }
      return out
    }
    function TreePane() {
      const st = useStore()
      const c = colors()
      const active = st.workspaces.filter((w) => w.id === st.activeWorkspaceId)[0]
      const rootPath = active ? active.path : ''
      React.useEffect(() => { if (rootPath && !store.tree[rootPath]) loadDir(rootPath, true) }, [rootPath])
      return h('div', { style: { flex: 1, minHeight: 0, overflowY: 'auto', padding: '4px 6px 10px' } },
        !rootPath
          ? h('div', { style: { padding: '18px 10px', color: c.sub, fontSize: 13, textAlign: 'center' } }, '\u8bf7\u5148\u9009\u62e9\u5de5\u4f5c\u533a')
          : h(Fr, null, TreeRows(rootPath, 0, c)),
      )
    }

    function ChangedPane() {
      const st = useStore()
      const c = colors()
      const sid = st.currentSessionId
      const active = st.workspaces.filter((w) => w.id === st.activeWorkspaceId)[0]
      return h('div', { style: { flex: 1, minHeight: 0, overflowY: 'auto', padding: '4px 6px 10px' } },
        !sid ? h('div', { style: { padding: '18px 12px', color: c.sub, fontSize: 13, textAlign: 'center', lineHeight: 1.8 } },
          '\u5f53\u524d\u6ca1\u6709\u6d3b\u52a8\u4f1a\u8bdd', h('br'), '\u8fd9\u91cc\u5c06\u81ea\u52a8\u8ddf\u968f\u5f53\u524d\u4f1a\u8bdd\u7684\u6587\u4ef6\u53d8\u66f4') : null,
        sid && !st.changed.length ? h('div', { style: { padding: '18px 10px', color: c.sub, fontSize: 13, textAlign: 'center' } }, '\u8be5\u4f1a\u8bdd\u6682\u65e0\u6587\u4ef6\u53d8\u66f4') : null,
        st.changed.map((f) => h('div', {
          key: f.path,
          onClick: () => { openPreview(f.path) },
          style: { display: 'flex', alignItems: 'center', gap: 8, padding: '6px 9px', borderRadius: 8, cursor: 'pointer', marginBottom: 2 },
        },
          h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 13, color: c.text } }, active ? relUnder(f.path, active.path) : f.path),
          h('span', { style: { fontSize: 11.5, color: c.sub, flex: '0 0 auto' } }, fmtTime(f.ts)),
        )),
      )
    }

    function FilePane() {
      const st = useStore()
      const c = colors()
      const sub = (id, label) => h('button', {
        key: id,
        onClick: () => { store.fileMode = id; notify() },
        style: { flex: 1, fontSize: 12.5, padding: '4px 0', border: 'none', borderRadius: 6, cursor: 'pointer', background: st.fileMode === id ? c.chip : 'transparent', color: st.fileMode === id ? c.text : c.sub },
      }, label)
      return h('div', { style: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' } },
        h('div', { style: { display: 'flex', gap: 3, margin: '4px 8px 6px', padding: 2, background: c.bgSub, borderRadius: 8 } },
          sub('tree', '\u76ee\u5f55\u6811'), sub('changed', '\u53d8\u66f4\u6587\u4ef6'),
        ),
        st.fileMode === 'tree' ? h(TreePane) : h(ChangedPane),
      )
    }

    function Sidebar() {
      const st = useStore()
      const c = colors()
      const tab = (id, label) => h('button', {
        key: id,
        onClick: () => { store.tab = id; notify() },
        style: { flex: 1, fontSize: 13, fontWeight: st.tab === id ? 600 : 400, padding: '7px 0', border: 'none', borderBottom: '2px solid ' + (st.tab === id ? c.accent : 'transparent'), background: 'transparent', color: st.tab === id ? c.text : c.sub, cursor: 'pointer' },
      }, label)
      return h('div', { style: { height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0, background: c.bg, fontSize: 13.5, color: c.text } },
        h(WorkspaceSwitcher),
        h('div', { style: { display: 'flex', margin: '2px 8px 0', borderBottom: '1px solid ' + c.border } },
          tab('sessions', '\u4f1a\u8bdd'), tab('files', '\u6587\u4ef6'),
        ),
        st.tab === 'sessions' ? h(SessionPane) : h(FilePane),
        h('div', { style: { flex: '0 0 auto', padding: '4px 10px 6px', fontSize: 10.5, color: c.sub, borderTop: '1px solid ' + c.border } },
          'chip \u81ea\u9002\u5e94\u5bbd\u5ea6 \u00b7 \u5149\u6807\u89c6\u89c9\u5bf9\u9f50'),
      )
    }

    function MirrorInner(props) {
      const useInput = props.useInput
      const s = useInput(function (v) { return v })
      // Native deliverables feed: the dock slot's standard session kit exposes
      // useSession; its chat.timeline carries every turn's `deliverables`
      // Location data — exactly what the chat view renders as its "产物" chips.
      // Mirror that into the sidebar store so 会话产物 stays identical to the
      // native artifacts (same recognition rules, same history replay).
      const useSessionHook = props.useSession
      const timeline = (typeof useSessionHook === 'function')
        ? useSessionHook(function (snap) { return (snap && snap.chat) ? snap.chat.timeline : null })
        : null
      // Second subscription: the full snapshot feeds the ↑/↓ input history
      // (user/steering nodes carry the typed prompts — see userHistoryFromSnap).
      const historySnap = (typeof useSessionHook === 'function')
        ? useSessionHook(function (snap) { return snap })
        : null
      React.useEffect(() => {
        store.changed = deliverablesFromTimeline(timeline)
        notify()
      }, [timeline])
      React.useEffect(() => {
        store.userHistory = userHistoryFromSnap(historySnap)
      }, [historySnap])
      React.useEffect(() => { store.histNav = null }, [historySnap && historySnap.sessionId])
      React.useEffect(() => {
        store.input = s || null
        const d1 = setupChipX()
        const d2 = setupCustomCaret()
        const d3 = setupInputHistory()
        return () => { if (d1) { try { d1() } catch (e) {} } if (d2) { try { d2() } catch (e) {} } if (d3) { try { d3() } catch (e) {} } }
      }, [s && s.draftRev, s && s.phase, s && s.draft, s && s.occurrences])
      React.useEffect(() => { store.inputActions = props.inputActions || null }, [props.inputActions])
      React.useEffect(() => { store.sessionCtx = props.workbenchScope || null }, [props.workbenchScope])
      return null
    }
    function InputMirror(props) {
      const useInput = props && props.useInput
      if (typeof useInput !== 'function') return null
      return h(MirrorInner, props)
    }

    function CodeView(props) {
      const st = useStore()
      const tab = props.tab
      const c = colors()
      const boxRef = React.useRef(null)
      React.useEffect(() => {
        const onSel = () => {
          try {
            const cont = boxRef.current
            if (!cont) return
            const sel = document.getSelection()
            if (!sel || sel.isCollapsed || !sel.rangeCount) { if (store.selQuote) { store.selQuote = null; notify() } return }
            const ae = (sel.anchorNode && sel.anchorNode.parentElement) ? sel.anchorNode.parentElement.closest('[data-line]') : null
            const fe = (sel.focusNode && sel.focusNode.parentElement) ? sel.focusNode.parentElement.closest('[data-line]') : null
            if (!ae || !fe || !cont.contains(ae) || !cont.contains(fe)) { if (store.selQuote) { store.selQuote = null; notify() } return }
            const l1 = Number(ae.getAttribute('data-line'))
            const l2 = Number(fe.getAttribute('data-line'))
            const s1 = Math.min(l1, l2), s2 = Math.max(l1, l2)
            const r = sel.getRangeAt(0).getBoundingClientRect()
            store.selQuote = { path: tab.path, start: s1, end: s2, x: Math.round(r.left + r.width / 2), y: Math.round(r.bottom + 8) }
            notify()
          } catch (err) {}
        }
        document.addEventListener('selectionchange', onSel)
        return () => {
          document.removeEventListener('selectionchange', onSel)
          if (store.selQuote) { store.selQuote = null }
        }
      }, [tab.path])
      const lines = tab.lines || []
      const q = (st.selQuote && st.selQuote.path === tab.path) ? st.selQuote : null
      const vw = (typeof window !== 'undefined' && window.innerWidth) || 1400
      const capped = (tab.totalLines || 0) > lines.length
      return h(Fr, null,
        capped ? h('div', { style: { flex: '0 0 auto', padding: '4px 12px', fontSize: 10.5, color: '#d19a66', background: isDark() ? '#1b1f27' : '#f6f8fa', borderBottom: '1px solid ' + (isDark() ? '#2e3440' : '#e9edf2') } },
          '\u4ec5\u663e\u793a\u524d ' + lines.length + ' \u884c\uff08\u6587\u4ef6\u5171 ' + tab.totalLines + ' \u884c\uff09\uff0c\u53ef\u9009\u4e2d\u884c\u5f15\u7528\u5230\u5bf9\u8bdd\u8ba9\u667a\u80fd\u4f53\u8bfb\u5168\u90e8') : null,
        h('div', { ref: boxRef, style: { flex: 1, minHeight: 0, overflow: 'auto', background: isDark() ? '#10131a' : '#ffffff', color: isDark() ? '#d7dae0' : '#24292f', font: '12.5px/1.6 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace' } },
          lines.map(function (ln, i) {
            return h('div', { key: String(i), 'data-line': String(i + 1), style: { display: 'flex', minHeight: '20px' } },
              h('span', { style: { flex: '0 0 auto', width: 46, textAlign: 'right', paddingRight: 12, color: isDark() ? '#4b5563' : '#b8c0cc', userSelect: 'none' } }, String(i + 1)),
              h('span', { style: { whiteSpace: 'pre', paddingRight: 14 } }, ln.length ? ln : ' '),
            )
          }),
        ),
        q ? h('button', {
          onMouseDown: (e) => { e.preventDefault() },
          onClick: () => {
            addLineRef(tab.path, q.start, q.end)
            try { document.getSelection().removeAllRanges() } catch (err) {}
            store.selQuote = null
            notify()
          },
          style: { position: 'fixed', left: Math.min(Math.max(q.x, 140), vw - 140) + 'px', top: Math.max(q.y, 60) + 'px', transform: 'translateX(-50%)', zIndex: 70, display: 'flex', alignItems: 'center', gap: 6, padding: '5px 12px', border: '1px solid ' + c.border, background: c.bg, color: c.accent, fontSize: 12, borderRadius: 7, cursor: 'pointer', boxShadow: '0 4px 14px rgba(0,0,0,.18)' },
        }, '\u5f15\u7528 ' + q.start + '-' + q.end + ' \u884c') : null,
      )
    }

    function PreviewOverlay() {
      const st = useStore()
      const dragRef = React.useRef(false)
      if (!st.previewOpen || !st.previewTabs.length) return null
      let p = null
      for (let i = 0; i < st.previewTabs.length; i++) { if (st.previewTabs[i].path === st.previewActive) { p = store.previewTabs[i]; break } }
      if (!p) p = st.previewTabs[st.previewTabs.length - 1]
      const c = colors()
      if (st.previewCollapsed) {
        return h('div', { style: { position: 'fixed', inset: 0, pointerEvents: 'none', zIndex: 60 } },
          h('div', { style: { position: 'absolute', top: 0, right: 0, bottom: 0, width: 28, pointerEvents: 'auto', background: c.bg, borderLeft: '1px solid ' + c.border, boxShadow: '-8px 0 20px rgba(0,0,0,.10)', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8, padding: '8px 0' } },
            h('button', {
              onClick: () => { expandPreview() },
              title: '\u5c55\u5f00\u9884\u89c8\u9762\u677f',
              onMouseEnter: (e) => { e.currentTarget.style.color = c.accent },
              onMouseLeave: (e) => { e.currentTarget.style.color = c.sub },
              style: { width: 22, height: 22, display: 'flex', alignItems: 'center', justifyContent: 'center', border: '1px solid ' + c.border, background: c.bgSub, color: c.sub, cursor: 'pointer', borderRadius: 6, padding: 0, flex: '0 0 auto' },
            }, h(IcDoubleLeft, { size: 12 })),
            h('div', { title: p ? p.path : '', style: { flex: 1, minWidth: 0, overflow: 'hidden', writingMode: 'vertical-rl', fontSize: 10.5, color: c.sub, letterSpacing: '.5px', maxHeight: 'calc(100% - 90px)' } },
              (p ? p.name : '') + ' \u00b7 ' + String(st.previewTabs.length)),
          ),
        )
      }
      const onDown = (e) => { dragRef.current = true; try { e.currentTarget.setPointerCapture(e.pointerId) } catch (err) {} }
      const onMove = (e) => {
        if (!dragRef.current) return
        const vw = (typeof window !== 'undefined' && window.innerWidth) || 1400
        store.previewWidth = Math.max(280, Math.min(760, vw - e.clientX))
        notify()
      }
      const onUp = (e) => { dragRef.current = false; try { e.currentTarget.releasePointerCapture(e.pointerId) } catch (err) {} }
      return h('div', { style: { position: 'fixed', inset: 0, pointerEvents: 'none', zIndex: 60 } },
        h('div', { style: { position: 'absolute', top: 0, right: 0, bottom: 0, width: st.previewWidth, pointerEvents: 'auto', background: c.bg, borderLeft: '1px solid ' + c.border, boxShadow: '-12px 0 32px rgba(0,0,0,.16)', display: 'flex', flexDirection: 'column' } },
          h('div', { onPointerDown: onDown, onPointerMove: onMove, onPointerUp: onUp, style: { position: 'absolute', left: -3, top: 0, bottom: 0, width: 7, cursor: 'col-resize', zIndex: 2 } }),
          h('div', { style: { display: 'flex', alignItems: 'stretch', overflowX: 'auto', overflowY: 'hidden', borderBottom: '1px solid ' + c.border, flex: '0 0 auto', scrollbarWidth: 'thin' } },
            st.previewTabs.map((t) => {
              const on = t.path === st.previewActive
              return h('div', {
                key: t.path,
                onClick: () => { activateTab(t.path) },
                onAuxClick: (e) => { if (e.button === 1) { e.preventDefault(); closeTab(t.path) } },
                title: t.path,
                style: { display: 'flex', alignItems: 'center', gap: 5, padding: '6px 6px 6px 12px', fontSize: 12, cursor: 'pointer', color: on ? c.text : c.sub, background: on ? c.chip : 'transparent', borderRight: '1px solid ' + c.border, flex: '0 0 auto', maxWidth: 190 },
              },
                h('span', { style: { minWidth: 0, maxWidth: 130, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, t.name),
                h('button', {
                  onClick: (e) => { e.stopPropagation(); closeTab(t.path) },
                  title: '\u5173\u95ed\u6807\u7b7e\u9875',
                  onMouseEnter: (e) => { e.currentTarget.style.color = c.accent },
                  onMouseLeave: (e) => { e.currentTarget.style.color = c.sub },
                  style: { width: 16, height: 16, display: 'flex', alignItems: 'center', justifyContent: 'center', border: 'none', background: 'transparent', color: c.sub, cursor: 'pointer', borderRadius: 4, padding: 0, flex: '0 0 auto' },
                }, h(IcClose, { size: 10 })),
              )
            }),
          ),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px', borderBottom: '1px solid ' + c.border, flex: '0 0 auto' } },
            h('div', { style: { flex: 1, minWidth: 0 } },
              h('div', { style: { fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: c.text } }, p.name),
              h('div', { style: { fontSize: 10.5, color: c.sub, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, p.path),
            ),
            h('button', {
              onClick: () => { collapsePreview() },
              title: '\u6536\u8d77\u9884\u89c8\u9762\u677f\uff08\u4fdd\u7559\u6807\u7b7e\u9875\uff09',
              onMouseEnter: (e) => { e.currentTarget.style.color = c.accent },
              onMouseLeave: (e) => { e.currentTarget.style.color = c.sub },
              style: { width: 24, height: 24, display: 'flex', alignItems: 'center', justifyContent: 'center', border: '1px solid ' + c.border, background: 'transparent', color: c.sub, cursor: 'pointer', borderRadius: 6, padding: 0, flex: '0 0 auto' },
            }, h(IcDoubleRight, { size: 12 })),
            h('button', {
              onClick: () => { closePreview() },
              title: '\u5173\u95ed\u5168\u90e8\u6807\u7b7e',
              onMouseEnter: (e) => { e.currentTarget.style.color = c.accent },
              onMouseLeave: (e) => { e.currentTarget.style.color = c.sub },
              style: { width: 24, height: 24, display: 'flex', alignItems: 'center', justifyContent: 'center', border: '1px solid ' + c.border, background: 'transparent', color: c.sub, cursor: 'pointer', borderRadius: 6, padding: 0, flex: '0 0 auto' },
            }, h(IcClose, { size: 12 })),
          ),
          (p.truncated || p.noteText) ? h('div', { style: { padding: '4px 12px', fontSize: 10.5, color: '#d19a66', background: c.bgSub, flex: '0 0 auto' } }, p.noteText || '\u6587\u4ef6\u8f83\u5927\uff0c\u4ec5\u52a0\u8f7d\u524d 512 KB') : null,
          h('div', { style: { flex: 1, minHeight: 0, display: 'flex' } },
            p.status === 'loading' ? h('div', { style: { margin: 'auto', color: c.sub, fontSize: 12.5 } }, '\u52a0\u8f7d\u4e2d\u2026')
              : p.status === 'error' ? h('div', { style: { margin: 'auto', color: c.sub, fontSize: 12.5, padding: '0 20px', textAlign: 'center', lineHeight: 1.8 } }, p.message || '\u65e0\u6cd5\u9884\u89c8')
              : p.status === 'image' ? h('div', { style: { flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 12, background: c.bgSub, minHeight: 0 } },
                  h('img', { src: p.url, style: { maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' } }))
              : p.kind === 'code' ? h(CodeView, { tab: p })
              : h('iframe', { srcDoc: p.doc, sandbox: p.kind === 'html' ? 'allow-scripts allow-popups' : '', style: { flex: 1, border: 'none', width: '100%', height: '100%' } }),
          ),
        ),
      )
    }

    const triggers = ctx.get('inputTriggers')
    if (triggers !== undefined && typeof triggers.registerSource === 'function') {
      ctx.effect(() => registerWithRetry('workbench-file @ source', () => triggers.registerSource({
        trigger: '@',
        name: '\u6587\u4ef6',
        order: 10,
        candidates: async (session, req) => {
          const q = (req && req.query != null) ? String(req.query).toLowerCase() : ''
          const files = collectTreeFiles()
          const out = []
          nameToPath.clear()
          for (let i = 0; i < files.length; i++) {
            const f = files[i]
            if (q && f.name.toLowerCase().indexOf(q) < 0 && f.rel.toLowerCase().indexOf(q) < 0 && f.full.toLowerCase().indexOf(q) < 0) continue
            out.push({ name: f.name, description: f.rel })
            nameToPath.set(f.name, f.full)
            if (out.length >= 8) break
          }
          return out
        },
        onPick: (pick) => {
          const nm = pick && pick.candidate && pick.candidate.name
          const full = (nm != null) ? nameToPath.get(nm) : undefined
          if (full === undefined) return undefined
          return { insert: makeRef(full) }
        },
        codec: {
          clipboardText: (ref) => '@' + baseName(ref),
          serialize: async (ref) => '\u3010\u6587\u4ef6:' + ref + '\u3011',
        },
      })), 'workbench-file @ source')
    }

    if (sessionsSvc !== undefined && typeof sessionsSvc.provide === 'function') {
      ctx.effect(() => registerWithRetry('workbench-file scope bridge', () => sessionsSvc.provide({
        props: ['workbenchScope'],
        resolve: (binding) => ({ props: { workbenchScope: binding && binding.ctx } }),
      })), 'workbench-file scope bridge')
    }

    if (workspacesSvc !== undefined && sessionsSvc !== undefined && workspacesSvc.list && sessionsSvc.list) {
      const d1 = workspacesSvc.list.subscribe(syncModel)
      const d2 = sessionsSvc.list.subscribe(syncModel)
      syncModel()
      ctx.effect(() => () => { try { d1() } catch (e) {} try { d2() } catch (e) {} })
    }

    slots.inject('sidebar.workspaces', () => slots.register(
      { name: 'sidebar.workspaces', id: 'workbench-browser', priority: -1 },
      () => h(Sidebar),
    ))
    slots.inject('conversation.input.dock', () => slots.register(
      { name: 'conversation.input.dock', id: 'workbench-input-mirror', order: 50, priority: -1 },
      (props) => h(InputMirror, props),
    ))
    slots.inject('shell.overlay', () => slots.register(
      { name: 'shell.overlay', id: 'workbench-preview', order: 40, priority: -1, label: '\u6587\u4ef6\u9884\u89c8' },
      () => h(PreviewOverlay),
    ))
  },
};

		module.exports = plugin;
		return module.exports;
	}
});
