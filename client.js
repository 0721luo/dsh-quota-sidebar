/**
 * Client half of the quota sidebar: one tab type in the right sidebar.
 *
 * It registers the page type (`kind: 'quota'`) that `openTab` names, the body
 * that renders under that kind's implementation id, and one guide card so the
 * page is reachable from the sidebar's start page. The numbers come from the
 * Host half over a document-relative route; the page never sees a credential.
 *
 * Dual runtime: in `dsh web` the page is served from the Host, so a plain fetch
 * of the document-relative route is same-origin. In DSH Desktop the page is a
 * static document (e.g. `dsh-app://app/`) whose shell forwards document-relative
 * requests to its owned Host, authenticated by the shell. The official
 * `dsh-deepseek-chat-import` client resolves routes the same way
 * (`new URL(route, document.baseURI)` + native fetch); older shells that expose
 * `__DSH_TRANSPORT__.fetch` are honoured when present.
 *
 * Refresh beats: the body loads when it mounts, then once a minute — but only
 * while the page is on screen (document visible and the tab actually painted),
 * so a background tab costs nothing. The manual control bypasses both the beat
 * and the Host's own cache.
 */
window.__ModuleLoader__.load({
  id: 'dsh-quota-sidebar',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Package identity; also the tab implementation id and the slot key. */
    const PKG = 'dsh-quota-sidebar'
    /** Locale namespace owned by this package. */
    const NS = 'quotaSidebar'
    /** Page type opened for the quota tab. */
    const KIND = 'quota'
    /**
     * The Host route this page reads, relative on purpose: the Host serves the
     * route at `/dsh-quota/snapshot`, while the browser resolves it against the
     * document base so a sub-path mount and the Desktop static page both work.
     */
    const SNAPSHOT_ROUTE = 'dsh-quota/snapshot'
    /** agy window render order: the 5-hour cap above the weekly cap. */
    const WINDOW_ORDER = { '5h': 0, weekly: 1 }
    /** The automatic refresh beat. */
    const BEAT_MS = 60_000
    /** Two loads closer together than this are the same load. */
    const MIN_GAP_MS = 5_000

    /** Simplified Chinese dictionary (key-set source of truth). */
    const zh = {
      'tab.title': '额度',
      'guide.title': '额度',
      'guide.description': 'DeepSeek / OpenCode Go / Codex / Antigravity 的剩余额度与到期时间',
      'panel.aria': '额度概览',
      'refresh': '刷新',
      'refreshing': '正在刷新…',
      'updated': '更新于 {time}',
      'stale': '上次成功 {time}',
      'loading': '正在读取额度…',
      'empty': '各家额度都还没读到。',
      'foot': '数据直接来自各家官方接口或命令行工具；面板显示期间每 60 秒自动刷新。',
      'source.deepseek': 'DeepSeek API',
      'source.opencode': 'OpenCode Go',
      'source.codex': 'Codex',
      'source.agy': 'Antigravity（agy）',
      'window.weekly': '每周',
      'window.5h': '5 小时',
      'agy.fetchedAt': '读取于 {time}',
      'agy.cacheHint': '约每 5 分钟更新',
      'stale.note': '本次刷新失败（{error}），显示的是 {time} 的成功值。',
      'error.timeout': '请求超时（60 秒）',
      'tag.agy': 'Antigravity CLI',
      'tag.prepaid': '预付费',
      'tag.subscription': '订阅',
      'tag.plan': '计划 {plan}',
      'label.balance': '可用余额',
      'label.granted': '赠送余额',
      'label.toppedUp': '充值余额',
      'label.expiry': '到期时间',
      'label.credits': '额外额度',
      'label.used': '已用 {percent}%',
      'label.reset': '重置 {time}',
      'label.resetIn': '约 {value}后重置',
      'expiry.none': '无到期日（按量扣费）',
      'expiry.cycle': '本周期结束',
      'expiry.weekly': '每周窗口重置',
      'expiry.resetCredits': '重置券 {count} 张',
      'credits.none': '无额外额度',
      'credits.balance': '额外额度 {value}',
      'window.limited': '已触顶',
      'error.title': '读取失败',
      'error.http': '额度服务未就绪（HTTP {status}）',
      'error.shape': '服务返回的数据格式异常',
      'error.retry': '重试',
      'hint.NO_KEY': '在 DSH 凭据里配置对应的 API Key。',
      'hint.AUTH': '确认这枚 Key 仍然有效、且账号有该服务的使用权。',
      'hint.AUTH_EXPIRED': '打开 Codex 应用完成一次请求以刷新登录，然后点刷新。',
      'hint.FORBIDDEN': '可能是风控或登录态问题，稍后再试。',
      'hint.RATE_LIMITED': '已自动退避，稍后自动重试。',
      'hint.NO_AUTH': '打开 Codex 完成登录后再刷新。',
      'hint.HTTP': '检查网络与代理设置。',
      'hint.NETWORK': '检查网络与代理设置。',
      'hint.NO_CLI': '安装 Antigravity CLI（v1.5.22+）并确认 agy 在 PATH 中，或设置环境变量 DSH_QUOTA_AGY_BIN 指向 agy.exe。',
      'hint.AGY_TIMEOUT': '稍后重试；若持续超时，先在终端执行 agy usage 看是否卡在登录或网络。',
      'hint.AGY_EXIT': '在终端执行 agy usage --json 检查登录状态与 CLI 版本（需 v1.5.22+）。',
      'hint.AGY_STATUS': '在终端执行 agy usage --json 检查登录状态与 CLI 版本（需 v1.5.22+）。',
      'hint.BAD_OUTPUT': '确认 Antigravity CLI 版本（需 v1.5.22+ 支持 agy usage --json）。',
      'hint.default': '稍后重试；若持续失败，确认插件仍处于启用状态。',
      'relative.soon': '即将',
      'relative.minutes': '{n} 分钟',
      'relative.hours': '{n} 小时',
      'relative.days': '{n} 天',
      'relative.after': '约 {value}后',
      'relative.before': '已过 {value}',
    }

    /** English dictionary, complete against the Chinese key set. */
    const en = {
      'tab.title': 'Quota',
      'guide.title': 'Quota',
      'guide.description': 'Remaining quota and expiry for DeepSeek, OpenCode Go, Codex and Antigravity',
      'panel.aria': 'Quota overview',
      'refresh': 'Refresh',
      'refreshing': 'Refreshing…',
      'updated': 'Updated {time}',
      'stale': 'Last good {time}',
      'loading': 'Reading quota…',
      'empty': 'No provider reading yet.',
      'foot': 'Read directly from each official API or CLI; refreshes every 60 s while this panel is shown.',
      'source.deepseek': 'DeepSeek API',
      'source.opencode': 'OpenCode Go',
      'source.codex': 'Codex',
      'source.agy': 'Antigravity (agy)',
      'window.weekly': 'Weekly',
      'window.5h': '5-hour',
      'agy.fetchedAt': 'Read at {time}',
      'agy.cacheHint': 'refreshed about every 5 min',
      'stale.note': 'Refresh failed ({error}); showing the {time} reading.',
      'error.timeout': 'Request timed out (60 s)',
      'tag.agy': 'Antigravity CLI',
      'tag.prepaid': 'Prepaid',
      'tag.subscription': 'Subscription',
      'tag.plan': '{plan} plan',
      'label.balance': 'Available balance',
      'label.granted': 'Granted',
      'label.toppedUp': 'Topped up',
      'label.expiry': 'Expiry',
      'label.credits': 'Extra credit',
      'label.used': '{percent}% used',
      'label.reset': 'Resets {time}',
      'label.resetIn': 'Resets in {value}',
      'expiry.none': 'No expiry (pay as you go)',
      'expiry.cycle': 'End of this period',
      'expiry.weekly': 'Weekly window reset',
      'expiry.resetCredits': 'Reset credits: {count}',
      'credits.none': 'No extra credit',
      'credits.balance': 'Extra credit {value}',
      'window.limited': 'At limit',
      'error.title': 'Reading failed',
      'error.http': 'Quota service not ready (HTTP {status})',
      'error.shape': 'The service returned an unexpected shape',
      'error.retry': 'Retry',
      'hint.NO_KEY': 'Configure the matching API key in DSH credentials.',
      'hint.AUTH': 'Check that the key is valid and the account may use this service.',
      'hint.AUTH_EXPIRED': 'Open the Codex app and make one request to refresh the login, then retry.',
      'hint.FORBIDDEN': 'Possibly risk control or a stale login; retry later.',
      'hint.RATE_LIMITED': 'Backed off automatically; retries later.',
      'hint.NO_AUTH': 'Sign in to Codex, then refresh.',
      'hint.HTTP': 'Check the network and proxy settings.',
      'hint.NETWORK': 'Check the network and proxy settings.',
      'hint.NO_CLI': 'Install the Antigravity CLI (v1.5.22+) so agy is on PATH, or set DSH_QUOTA_AGY_BIN to agy.exe.',
      'hint.AGY_TIMEOUT': 'Retry later; if it keeps timing out, run agy usage in a terminal to check login and network.',
      'hint.AGY_EXIT': 'Run agy usage --json in a terminal to check login state and CLI version (v1.5.22+).',
      'hint.AGY_STATUS': 'Run agy usage --json in a terminal to check login state and CLI version (v1.5.22+).',
      'hint.BAD_OUTPUT': 'Check the Antigravity CLI version (needs v1.5.22+ for agy usage --json).',
      'hint.default': 'Retry later; if it keeps failing, confirm the plugin is still enabled.',
      'relative.soon': 'moments',
      'relative.minutes': '{n} min',
      'relative.hours': '{n} h',
      'relative.days': '{n} d',
      'relative.after': 'in {value}',
      'relative.before': '{value} ago',
    }

    /** The quota glyph, shared by the guide card and the panel header. */
    function QuotaGlyph(props) {
      const size = props && typeof props.size === 'number' ? props.size : 22
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 36 36',
        fill: 'none',
        className: props && props.className,
        'aria-hidden': true,
        focusable: 'false',
      },
      h('path', { d: 'M7 27.5h22', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', opacity: 0.5 }),
      h('rect', { x: 8, y: 17, width: 5, height: 8, rx: 1.6, stroke: 'currentColor', strokeWidth: 2 }),
      h('rect', { x: 15.5, y: 12, width: 5, height: 13, rx: 1.6, stroke: 'currentColor', strokeWidth: 2 }),
      h('rect', { x: 23, y: 7, width: 5, height: 18, rx: 1.6, stroke: 'currentColor', strokeWidth: 2 }))
    }

    /** The refresh control's glyph; it spins while a load is in flight. */
    function RefreshGlyph() {
      return h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true, focusable: 'false' },
        h('path', {
          d: 'M13 8a5 5 0 1 1-1.5-3.6M13 2.5V6H9.5',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }))
    }

    /** One dated value: absolute local time plus how far away it is. */
    function formatWhen(ms, t, now) {
      if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—'
      let absolute
      try {
        absolute = new Intl.DateTimeFormat(undefined, {
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        }).format(new Date(ms))
      } catch {
        absolute = new Date(ms).toISOString()
      }
      const diff = ms - now
      const unit = (value, key) => t(key, { n: String(Math.max(1, Math.round(value))) })
      const abs = Math.abs(diff)
      const relative = abs < 60_000
        ? t('relative.soon')
        : abs < 3_600_000
          ? unit(abs / 60_000, 'relative.minutes')
          : abs < 86_400_000
            ? unit(abs / 3_600_000, 'relative.hours')
            : unit(abs / 86_400_000, 'relative.days')
      return diff >= 0
        ? `${absolute}（${t('relative.after', { value: relative })}）`
        : `${absolute}（${t('relative.before', { value: relative })}）`
    }

    /** Wall-clock time only, for the "updated at" line. */
    function formatClock(ms) {
      if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—'
      try {
        return new Intl.DateTimeFormat(undefined, {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hour12: false,
        }).format(new Date(ms))
      } catch {
        return new Date(ms).toISOString()
      }
    }

    /** Money in the provider's own currency. */
    function formatMoney(value, currency) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
      try {
        return new Intl.NumberFormat(undefined, {
          style: 'currency',
          currency: typeof currency === 'string' && currency !== '' ? currency : 'CNY',
          currencyDisplay: 'narrowSymbol',
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        }).format(value)
      } catch {
        return `${value.toFixed(2)} ${currency ?? ''}`.trim()
      }
    }

    /** Tone of one usage percentage, for the bar and its label. */
    function percentTone(percent) {
      if (typeof percent !== 'number') return 'idle'
      if (percent >= 90) return 'error'
      if (percent >= 70) return 'warn'
      return 'ok'
    }

    /** One labelled row inside a card. */
    function Row({ label, value, tone }) {
      return h('div', { className: 'dqs-row' },
        h('span', { className: 'dqs-row-label' }, label),
        h('span', { className: 'dqs-row-value', 'data-tone': tone }, value))
    }

    /** Segment count of the usage meter. */
    const METER_SEGMENTS = 24

    /** A usage bar plus its two lines of copy. */
    function Window({ window: entry, t, now }) {
      // Newer sources send a language-neutral kind; older ones carry a Chinese label.
      const label = typeof entry.kind === 'string' && entry.kind !== '' ? t(`window.${entry.kind}`) : entry.label
      const percent = typeof entry.percent === 'number' ? entry.percent : null
      const used = percent === null ? 0 : Math.min(100, Math.max(0, percent))
      const tone = percentTone(percent)
      // Segmented meter painted with `currentColor`: the text colour is always
      // visible, so the fill cannot disappear the way a colour-token background
      // can, and it follows the theme without hard-coded colours.
      const filled = Math.round((used / 100) * METER_SEGMENTS)
      const segments = []
      for (let index = 0; index < METER_SEGMENTS; index += 1) {
        segments.push(h('span', {
          key: `segment-${index}`,
          className: 'dqs-segment',
          'data-on': index < filled ? '' : undefined,
        }))
      }
      return h('div', { className: 'dqs-window', 'data-tone': tone },
        h('div', { className: 'dqs-window-head' },
          h('span', { className: 'dqs-window-name' }, label),
          h('span', { className: 'dqs-window-used' },
            percent === null ? t('label.used', { percent: '—' }) : t('label.used', { percent: String(Math.round(percent)) }),
            entry.limited === true ? h('span', { className: 'dqs-window-flag' }, t('window.limited')) : null)),
        h('div', {
          className: 'dqs-meter',
          role: 'progressbar',
          'aria-valuemin': 0,
          'aria-valuemax': 100,
          'aria-valuenow': Math.round(used),
          'aria-label': `${label} ${Math.round(used)}%`,
        }, segments),
        h('div', { className: 'dqs-window-foot' }, formatWhen(entry.resetsAt, t, now)))
    }

    /** The card frame every provider shares. */
    function Card({ title, tag, tone, children }) {
      return h('section', { className: 'dqs-card', 'data-tone': tone ?? 'idle' },
        h('header', { className: 'dqs-card-head' },
          h('span', { className: 'dqs-dot', 'aria-hidden': true }),
          h('span', { className: 'dqs-card-title' }, title),
          tag === null || tag === undefined ? null : h('span', { className: 'dqs-card-tag' }, tag)),
        children)
    }

    /** A card that could not read its provider. */
    function FailedCard({ name, provider, t }) {
      const hintKey = `hint.${provider.code ?? 'default'}`
      const hint = t(hintKey) === hintKey ? t('hint.default') : t(hintKey)
      return h(Card, { title: name, tone: 'error' },
        h('p', { className: 'dqs-error-text' }, provider.error ?? t('error.title')),
        h('p', { className: 'dqs-error-hint' }, hint))
    }

    /** DeepSeek: prepaid balance, no expiry date by nature. */
    function DeepSeekCard({ provider, t }) {
      if (provider.ok !== true) return h(FailedCard, { name: t('source.deepseek'), provider, t })
      const primary = provider.primary
      return h(Card, { title: t('source.deepseek'), tag: t('tag.prepaid'), tone: 'ok' },
        h('div', { className: 'dqs-metric' },
          h('span', { className: 'dqs-metric-value' }, primary === null ? '—' : formatMoney(primary.total, primary.currency)),
          h('span', { className: 'dqs-metric-label' }, t('label.balance'))),
        h('div', { className: 'dqs-rows' },
          h(Row, { label: t('label.granted'), value: primary === null ? '—' : formatMoney(primary.granted, primary.currency) }),
          h(Row, { label: t('label.toppedUp'), value: primary === null ? '—' : formatMoney(primary.toppedUp, primary.currency) }),
          h(Row, { label: t('label.expiry'), value: t('expiry.none'), tone: 'muted' })),
        provider.available === false
          ? h('p', { className: 'dqs-note', 'data-tone': 'error' }, provider.code ?? t('error.title'))
          : null)
    }

    /** OpenCode Go: shared allowance seen through its three windows. */
    function OpenCodeCard({ provider, t, now }) {
      if (provider.ok !== true) return h(FailedCard, { name: t('source.opencode'), provider, t })
      if (provider.subscription !== true) {
        return h(Card, { title: t('source.opencode'), tone: 'idle' },
          h('p', { className: 'dqs-note' }, t('error.shape')))
      }
      return h(Card, { title: t('source.opencode'), tag: t('tag.subscription'), tone: 'ok' },
        provider.windows.map(window => h(Window, { key: window.key, window, t, now })),
        h('div', { className: 'dqs-rows' },
          h(Row, {
            label: t('label.expiry'),
            value: provider.expiresAt === null
              ? '—'
              : `${formatWhen(provider.expiresAt, t, now)} · ${t('expiry.cycle')}`,
          })))
    }

    /** Codex: the ChatGPT plan's 5-hour and weekly windows. */
    function CodexCard({ provider, t, now }) {
      if (provider.ok !== true) return h(FailedCard, { name: t('source.codex'), provider, t })
      const credits = provider.credits ?? null
      return h(Card, {
        title: t('source.codex'),
        tag: provider.planType === null ? t('tag.subscription') : t('tag.plan', { plan: provider.planType }),
        tone: 'ok',
      },
      provider.windows.map(window => h(Window, { key: window.key, window, t, now })),
      h('div', { className: 'dqs-rows' },
        h(Row, {
          label: t('label.expiry'),
          value: provider.expiresAt === null
            ? '—'
            : `${formatWhen(provider.expiresAt, t, now)} · ${t('expiry.weekly')}`,
        }),
        h(Row, {
          label: t('label.credits'),
          value: credits === null || credits.hasCredits !== true
            ? t('credits.none')
            : t('credits.balance', { value: credits.balance ?? '—' }),
          tone: 'muted',
        })))
    }

    /** Antigravity CLI (agy): per model group, 5-hour cap above the weekly cap. */
    function AgyCard({ provider, t, now }) {
      if (provider.ok !== true) return h(FailedCard, { name: t('source.agy'), provider, t })
      const groups = Array.isArray(provider.groups) ? provider.groups : []
      const blocks = []
      groups.forEach((group, index) => {
        blocks.push(h('div', { className: 'dqs-group-name', key: `group-${index}` }, group.name))
        // Display concern only: the Host sends buckets in whatever order the CLI
        // reports them; the card always shows 5h first, then weekly.
        const windows = (Array.isArray(group.windows) ? group.windows : [])
          .slice()
          .sort((left, right) => (WINDOW_ORDER[left.kind] ?? 2) - (WINDOW_ORDER[right.kind] ?? 2))
        for (const entry of windows) {
          blocks.push(h(Window, { key: `window-${index}-${entry.key}`, window: entry, t, now }))
        }
        blocks.push(h('div', { className: 'dqs-rows', key: `expiry-${index}` },
          h(Row, {
            label: t('label.expiry'),
            value: typeof group.weeklyResetsAt === 'number' && Number.isFinite(group.weeklyResetsAt)
              ? `${formatWhen(group.weeklyResetsAt, t, now)} · ${t('expiry.weekly')}`
              : '—',
          })))
      })
      return h(Card, { title: t('source.agy'), tag: t('tag.agy'), tone: 'ok' },
        blocks,
        h('p', { className: 'dqs-note dqs-small' },
          `${t('agy.fetchedAt', { time: formatClock(provider.fetchedAt) })} · ${t('agy.cacheHint')}`))
    }

    const CARDS = {
      deepseek: DeepSeekCard,
      opencode: OpenCodeCard,
      codex: CodexCard,
      agy: AgyCard,
    }

    /** The tab body. */
    function QuotaPanel(props) {
      const t = props.t
      const rootRef = React.useRef(null)
      const busyRef = React.useRef(false)
      const paintedRef = React.useRef(true)
      const lastLoadRef = React.useRef(0)
      const [state, setState] = React.useState({ status: 'loading', payload: null, error: null })

      const load = React.useCallback(async (force) => {
        if (busyRef.current) return
        if (!force && Date.now() - lastLoadRef.current < MIN_GAP_MS) return
        busyRef.current = true
        lastLoadRef.current = Date.now()
        setState(previous => ({ ...previous, status: previous.payload === null ? 'loading' : 'refreshing', error: null }))
        try {
          const controller = new AbortController()
          const timer = setTimeout(() => controller.abort(), 60_000)
          let response
          let payload
          try {
            // Resolve against the served document: same-origin in dsh web, the
            // static page's own scheme in DSH Desktop (its shell forwards it).
            const url = new URL(`${SNAPSHOT_ROUTE}${force ? '?force=1' : ''}`, document.baseURI).href
            const carrier = globalThis.__DSH_TRANSPORT__?.fetch
            const send = typeof carrier === 'function'
              ? (input, init) => carrier.call(globalThis.__DSH_TRANSPORT__, input, init)
              : (input, init) => fetch(input, init)
            response = await send(url, {
              headers: { accept: 'application/json' },
              signal: controller.signal,
            })
            if (!response.ok) throw new Error(t('error.http', { status: String(response.status) }))
            payload = await response.json()
          } catch (error) {
            if (error instanceof Error && error.name === 'AbortError') throw new Error(t('error.timeout'))
            throw error
          } finally {
            clearTimeout(timer)
          }
          if (payload === null || typeof payload !== 'object' || !Array.isArray(payload.providers)) {
            throw new Error(t('error.shape'))
          }
          setState({ status: 'ready', payload, error: null })
        } catch (error) {
          setState(previous => ({
            ...previous,
            status: 'error',
            error: error instanceof Error ? error.message : String(error),
          }))
        } finally {
          busyRef.current = false
        }
      }, [t])

      React.useEffect(() => {
        // First read goes through the Host cache: do not force a slow CLI spawn.
        load(false)
        const beat = setInterval(() => {
          if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
          if (!paintedRef.current) return
          load(false)
        }, BEAT_MS)
        const onVisibility = () => {
          if (typeof document !== 'undefined' && document.visibilityState === 'visible' && paintedRef.current) load(false)
        }
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
        let observer
        if (typeof IntersectionObserver === 'function' && rootRef.current !== null) {
          observer = new IntersectionObserver((entries) => {
            const entry = entries[entries.length - 1]
            paintedRef.current = entry === undefined ? true : entry.isIntersecting
            if (paintedRef.current && (typeof document === 'undefined' || document.visibilityState === 'visible')) load(false)
          }, { threshold: 0 })
          observer.observe(rootRef.current)
        }
        return () => {
          clearInterval(beat)
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
          if (observer !== undefined) observer.disconnect()
        }
      }, [load])

      const payload = state.payload
      const generatedAt = payload !== null && typeof payload.generatedAt === 'number' ? payload.generatedAt : null
      const now = generatedAt ?? Date.now()
      const providers = payload === null ? [] : payload.providers

      return h('div', {
        className: 'dqs-root',
        ref: rootRef,
        role: 'region',
        'aria-label': t('panel.aria'),
        'data-quota-sidebar': '',
      },
      h('header', { className: 'dqs-head' },
        h('div', { className: 'dqs-head-copy' },
          h('span', { className: 'dqs-head-title' }, t('panel.aria')),
          h('span', { className: 'dqs-head-sub' },
            state.status === 'loading'
              ? t('loading')
              : state.status === 'refreshing'
                ? t('refreshing')
                : generatedAt === null
                  ? ''
                  : t('updated', { time: formatClock(generatedAt) }))),
        h('button', {
          type: 'button',
          className: 'dqs-refresh',
          'aria-label': t('refresh'),
          title: t('refresh'),
          disabled: state.status === 'loading' || state.status === 'refreshing',
          onClick: () => { load(true) },
        }, h(RefreshGlyph))),

      h('div', { className: 'dqs-scroll' },
        state.error !== null
          ? h('div', { className: 'dqs-strip', 'data-tone': 'error', role: 'alert' },
            h('span', { className: 'dqs-strip-text' }, state.error),
            h('button', { type: 'button', className: 'dqs-link', onClick: () => { load(true) } }, t('error.retry')))
          : null,

        state.status === 'loading' && payload === null
          ? h('p', { className: 'dqs-notice', role: 'status' }, t('loading'))
          : providers.length === 0
            ? h('p', { className: 'dqs-notice', role: 'status' }, t('empty'))
            : providers.map((provider) => {
              const render = CARDS[provider.id]
              if (render === undefined) return null
              return h(React.Fragment, { key: provider.id },
                h(render, { provider, t, now }),
                provider.stale === true
                  ? h('p', { className: 'dqs-stale', role: 'status' },
                    t('stale.note', {
                      error: typeof provider.staleReason === 'string' ? provider.staleReason : t('error.title'),
                      time: formatClock(provider.fetchedAt),
                    }))
                  : null)
            }),

        h('p', { className: 'dqs-foot' }, t('foot'))))
    }

    /** The guide card that opens the quota tab. */
    function GuideCard(props) {
      const t = props.t
      const title = typeof props.title === 'string' && props.title !== '' ? props.title : t('guide.title')
      const description = typeof props.description === 'string' && props.description !== ''
        ? props.description
        : t('guide.description')
      return h('button', {
        type: 'button',
        className: 'dqs-guide-entry',
        'data-sidebar-right-guide-entry': KIND,
        'aria-label': `${title}。${description}`,
        onClick: () => { props.open() },
      },
      h('span', { className: 'dqs-guide-icon', 'aria-hidden': true }, h(QuotaGlyph, { size: 26 })),
      h('span', { className: 'dqs-guide-text' },
        h('span', { className: 'dqs-guide-title' }, title),
        h('span', { className: 'dqs-guide-desc' }, description)))
    }

    /** Host theme tokens only, each with a literal fallback for renamed tokens. */
    const CSS = `
.dqs-root{display:flex;flex-direction:column;box-sizing:border-box;width:100%;height:100%;min-width:0;min-height:0;color:var(--dsw-alias-label-primary);font:inherit}
.dqs-head{display:flex;flex:none;align-items:flex-start;gap:8px;padding:10px 12px 8px}
.dqs-head-copy{display:flex;flex:1 1 auto;flex-direction:column;gap:2px;min-width:0}
.dqs-head-title{font-size:13px;line-height:1.45}
.dqs-head-sub{overflow:hidden;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:1.4;white-space:nowrap;text-overflow:ellipsis}
.dqs-refresh{display:inline-flex;flex:none;align-items:center;justify-content:center;width:26px;height:26px;padding:0;color:var(--dsw-alias-label-secondary);background:transparent;border:none;border-radius:var(--dsw-radius-sm,6px);cursor:pointer}
.dqs-refresh:hover:not(:disabled){color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2)}
.dqs-refresh:disabled{opacity:.5;cursor:default}
.dqs-refresh:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}
.dqs-scroll{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;padding:0 8px 12px}
.dqs-card{display:flex;flex-direction:column;gap:10px;box-sizing:border-box;margin:0 4px 10px;padding:12px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg,12px)}
.dqs-card[data-tone='error']{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent)}
.dqs-card-head{display:flex;align-items:center;gap:6px;min-width:0}
.dqs-dot{flex:none;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-idle-primary)}
.dqs-card[data-tone='ok'] .dqs-dot{background:var(--dsw-alias-state-success-primary)}
.dqs-card[data-tone='warn'] .dqs-dot{background:var(--dsw-alias-state-warn-primary)}
.dqs-card[data-tone='error'] .dqs-dot{background:var(--dsw-alias-state-error-primary)}
.dqs-card-title{flex:1 1 auto;overflow:hidden;font-size:13px;line-height:1.4;white-space:nowrap;text-overflow:ellipsis}
.dqs-card-tag{flex:none;padding:0 6px;color:var(--dsw-alias-label-secondary);font-size:10px;line-height:16px;border:1px solid var(--dsw-alias-border-l1);border-radius:4px}
.dqs-metric{display:flex;align-items:baseline;gap:6px}
.dqs-metric-value{font-size:22px;line-height:1.2;font-variant-numeric:tabular-nums}
.dqs-metric-label{color:var(--dsw-alias-label-secondary);font-size:11px}
.dqs-rows{display:flex;flex-direction:column;gap:4px}
.dqs-row{display:flex;align-items:baseline;justify-content:space-between;gap:10px;font-size:12px;line-height:1.5}
.dqs-row-label{flex:none;color:var(--dsw-alias-label-secondary)}
.dqs-row-value{flex:1 1 auto;text-align:right;font-variant-numeric:tabular-nums}
.dqs-row-value[data-tone='muted']{color:var(--dsw-alias-label-secondary)}
.dqs-window{display:flex;flex-direction:column;gap:5px}
.dqs-window-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;font-size:12px;line-height:1.45}
.dqs-window-name{color:var(--dsw-alias-label-secondary)}
.dqs-window-used{font-variant-numeric:tabular-nums}
.dqs-window[data-tone='warn'] .dqs-window-used{color:var(--dsw-alias-state-warn-primary)}
.dqs-window[data-tone='error'] .dqs-window-used{color:var(--dsw-alias-state-error-primary)}
.dqs-window-flag{margin-left:6px;padding:0 4px;font-size:10px;border:1px solid currentColor;border-radius:4px}
.dqs-meter{display:flex;align-items:flex-start;gap:2px;width:100%;height:6px}
.dqs-segment{flex:1 1 0;min-width:0;height:0;border-top:4px solid var(--dsw-alias-border-l2,#6b7280);border-radius:2px;opacity:.35}
.dqs-segment[data-on]{border-top-color:var(--dsw-alias-label-primary,#e8eaed);opacity:1}
.dqs-window-foot{color:var(--dsw-alias-label-secondary);font-size:11px;line-height:1.4}
.dqs-group-name{margin-top:2px;margin-bottom:-4px;font-size:12px;line-height:1.4;font-weight:600}
.dqs-small{font-size:10px}
.dqs-stale{margin:-4px 12px 12px;color:var(--dsw-alias-state-warn-primary);font-size:11px;line-height:1.45}
.dqs-error-text{margin:0;color:var(--dsw-alias-state-error-primary);font-size:12px;line-height:1.5}
.dqs-error-hint{margin:0;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:1.45}
.dqs-note{margin:0;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:1.45}
.dqs-note[data-tone='error']{color:var(--dsw-alias-state-error-primary)}
.dqs-notice{margin:0;padding:14px 12px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.5}
.dqs-strip{display:flex;flex:none;align-items:flex-start;gap:8px;margin:0 4px 8px;padding:8px 10px;color:var(--dsw-alias-state-error-primary);font-size:12px;line-height:1.45;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md,8px)}
.dqs-strip-text{flex:1 1 auto;min-width:0}
.dqs-link{flex:none;padding:0;color:var(--dsw-alias-brand-primary);font:inherit;font-size:12px;background:transparent;border:none;cursor:pointer}
.dqs-link:hover{text-decoration:underline}
.dqs-foot{margin:0;padding:4px 8px 0;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:1.5}
.dqs-guide-entry{display:flex;flex:none;gap:14px;align-items:center;box-sizing:border-box;width:380px;max-width:100%;min-height:56px;padding:14px 20px;color:var(--dsw-alias-label-primary);font:inherit;text-align:left;background:var(--dsw-alias-bg-layer-1);border:.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-xl,20px);cursor:pointer}
.dqs-guide-entry:hover{background:var(--dsw-alias-bg-layer-2)}
.dqs-guide-entry:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}
.dqs-guide-icon{display:flex;flex:none;align-items:center;justify-content:center;width:26px;height:26px;color:var(--dsw-alias-label-secondary)}
.dqs-guide-text{display:flex;flex:1 1 auto;flex-direction:column;gap:3px;min-width:0}
.dqs-guide-title{overflow:hidden;font-size:14px;line-height:1.4;white-space:nowrap;text-overflow:ellipsis}
.dqs-guide-desc{overflow:hidden;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:1.4;white-space:nowrap;text-overflow:ellipsis}
`

    return {
      /** Browser services this page needs: copy, the slot registry, and the right sidebar's faces. */
      inject: ['locale', 'slots', 'sidebarRight', 'sidebarRightTabs'],

      /**
       * Register the quota page: copy, stylesheet, tab type, body, and the guide card.
       * @param ctx - client root context.
       */
      apply(ctx) {
        const t = ctx.locale.bind(NS)
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'quota-sidebar: dictionaries')
        ctx.effect(() => {
          if (typeof document === 'undefined') return () => {}
          const tag = document.createElement('style')
          tag.dataset.plugin = PKG
          tag.dataset.pluginCss = `${PKG}/client.css`
          tag.textContent = CSS
          document.head.appendChild(tag)
          return () => { tag.remove() }
        }, 'quota-sidebar: stylesheet')

        /** Open the quota tab, or reveal it when it is already in the column. */
        const open = () => {
          const sessionId = ctx.sidebarRight.mounted.getSnapshot()
          if (sessionId === undefined) return
          const existing = ctx.sidebarRight.tabsIn(sessionId).find(tab => tab.kind === KIND)
          if (existing !== undefined) {
            ctx.sidebarRight.focus(existing.id)
            return
          }
          ctx.sidebarRight.openTab(KIND)
        }

        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: PKG,
          kind: KIND,
          priority: 'extension',
          title: () => t('tab.title'),
          guide: [{
            id: 'open',
            order: 25,
            title: () => t('guide.title'),
            description: () => t('guide.description'),
            icon: QuotaGlyph,
          }],
        }), 'quota-sidebar: tab type')

        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: PKG,
          locale: NS,
          inject: () => ({}),
        }, QuotaPanel)), 'quota-sidebar: panel body')

        ctx.effect(() => ctx.slots.inject('sidebar.right.tab.guide.entry', () => ctx.slots.register({
          name: 'sidebar.right.tab.guide.entry',
          key: PKG,
          locale: NS,
          inject: () => ({ open }),
        }, GuideCard)), 'quota-sidebar: guide card')
      },
    }
  },
})
