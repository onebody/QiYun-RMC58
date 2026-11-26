/**
 * 插件市场面板。跨三个宿主共用同一套后端 REST 端点：
 *     GET    /api/v1/ext/plugins                  列表
 *     GET    /api/v1/ext/plugins/{id}               详情（manifest + 文件树 + stats + panel_preview_url）
 *     GET    /api/v1/ext/plugins/{id}/files         懒加载文件树
 *     GET    /api/v1/ext/plugins/{id}/stats         实时 stats
 *     POST   /api/v1/ext/plugins/install            安装（source_path / zip / multipart）
 *     DELETE /api/v1/ext/plugins/{id}               卸载
 *     POST   /api/v1/ext/plugins/{id}/enable        启用
 *     POST   /api/v1/ext/plugins/{id}/disable       停用
 *     POST   /api/v1/ext/plugins/{id}/reload        热重载
 *
 * 面板是"右侧面板"的一个 tab（与 propsPanel 里的"属性 / 布局默认"同级），
 * render 里靠 list.value / filter 三个 ref / signal.tick 驱动重渲染。
 *
 * 搜索与过滤（三层串联 pipeline，见 filteredList）：
 *   1. 关键词：plugin_id / description / author 模糊匹配（大小写不敏感）
 *   2. 状态：installed / loaded / enabled / disabled / broken 单选
 *   3. Capability：rule / data-source / action / transformer / web-panel / event-handler 多选
 *
 * 详情抽屉（detailId 驱动）：
 *   - 点击卡片"详情"按钮 → 拉完整 entry（含 files / stats / panel_preview_url）
 *   - rule 插件 enabled 时 stats 每 3s 刷新一次
 *   - web-panel 插件显示大型 iframe 预览
 */

const STATUS_BADGE = {
  installed: ["badge", "badge--muted", "未加载"],
  loaded:    ["badge", "badge--path-live", "已加载"],
  enabled:   ["badge", "badge--path-live", "运行中"],
  disabled:  ["badge", "badge--muted", "已停用"],
  broken:    ["badge", "badge--bad", "损坏"],
};

const CAP_LABEL = {
  rule: "规则",
  "data-source": "数据源",
  action: "动作",
  transformer: "转换器",
  "web-panel": "前端面板",
  "event-handler": "事件观察",
};

/** 状态过滤按钮的顺序 —— 从上到下依次展开（顶部默认"全部"）。 */
const STATUS_ORDER = ["enabled", "disabled", "broken", "loaded", "installed"];

/** Capability 枚举常量（多选过滤用）。 */
const ALL_CAPS = Object.keys(CAP_LABEL);

export function create(rt, deps) {
  const { h, ref } = rt;
  // 根工作台注入：写操作成功后统一 reconcile；市场卸载时通知根清理全部 hook。
  const { api, signal, onPluginsChanged = async () => {} } = deps;

  async function notifyPluginsChanged(change) {
    await onPluginsChanged(change);
  }

  function statusBadge(status) {
    const [cls, tone, label] = STATUS_BADGE[status] || STATUS_BADGE.installed;
    return h("span", { class: [cls, tone] }, label);
  }

  function capLabel(cap) {
    return h("span", { class: ["cap-tag", `cap-tag--${cap}`] }, CAP_LABEL[cap] || cap);
  }

  return {
    name: "PluginMarket",
    setup() {
      // --- 基础状态 -----------------------------------------------------------
      const list = ref([]);
      const loading = ref(true);
      const error = ref(null);
      const refreshingId = ref(null);       // 单个按钮 loading 态
      const pending = ref(null);             // 安装输入框（source_path）
      const adminToken = ref("");
      const selectedPanel = ref(null);       // web-panel plugin_id

      // --- 安装：拖拽 / file input 状态 --------------------------------------
      const installFileName = ref(null);    // 已选 zip 文件名
      const installForce = ref(false);       // 覆盖已存在插件
      const dragActive = ref(false);         // 拖拽中样式

      // --- 卸载二次确认 ------------------------------------------------------
      // 点击"卸载" → 弹出确认条；再点"强制卸载"才真正触发 api.uninstallPlugin(force=true)
      const confirmUninstall = ref(null);    // 当前要卸载的 plugin_id（null=无确认）

      // --- 操作反馈 toast ----------------------------------------------------
      // { level: "ok"|"warn"|"err", title, detail, plugin_id?, autoClose } | null
      const toast = ref(null);

      // --- 搜索 / 过滤状态 ---------------------------------------------------
      const query = ref("");                // 关键词（plugin_id / description / author）
      const filterStatus = ref(null);        // 状态单选：null=全部，或 STATUS_ORDER 里某值
      const filterCaps = ref(new Set());     // Capability 多选：Set of cap strings

      // --- 详情抽屉 ---------------------------------------------------------
      const detailId = ref(null);            // 当前选中的 plugin_id（null=抽屉关）
      const detailLoading = ref(false);
      const detailError = ref(null);
      const detailData = ref(null);          // 完整 entry（含 files / stats / panel_preview_url）
      const detailStats = ref(null);         // /stats 端点单独结果（定时刷新）
      const detailExpandedDirs = ref(new Set());  // 文件树展开的目录相对路径

      let detailStatsTimer = null;           // stats 自动刷新定时器句柄
      let active = true;

      rt.onMounted(async () => {
        await refresh();
        if (active) await notifyPluginsChanged({ action: "mount" });
      });

      async function refresh() {
        if (!active) return;
        loading.value = true;
        error.value = null;
        try {
          const plugins = await api.plugins();
          if (!active) return;
          list.value = plugins;
        } catch (cause) {
          if (!active) return;
          error.value = { reason: cause.reason || "network", message: cause.message };
        } finally {
          if (active) {
            loading.value = false;
            signal.bump();
          }
        }
      }

      // --- 详情抽屉 ---------------------------------------------------------

      async function openDetail(pluginId) {
        detailId.value = pluginId;
        detailLoading.value = true;
        detailError.value = null;
        detailData.value = null;
        detailStats.value = null;
        detailExpandedDirs.value = new Set([""]);
        signal.bump();
        try {
          const data = await api.pluginDetail(pluginId);
          if (!active) return;
          detailData.value = data;
        } catch (cause) {
          if (!active) return;
          detailError.value = { reason: cause.reason || "network", message: cause.message };
        } finally {
          if (active) {
            detailLoading.value = false;
            signal.bump();
            _maybeStartStatsTimer();
          }
        }
      }

      function closeDetail() {
        _stopStatsTimer();
        detailId.value = null;
        detailData.value = null;
        detailError.value = null;
        detailStats.value = null;
        signal.bump();
      }

      function _stopStatsTimer() {
        if (detailStatsTimer) { clearInterval(detailStatsTimer); detailStatsTimer = null; }
      }
      async function _refreshStats() {
        if (!active || !detailId.value) return;
        try {
          const r = await api.pluginStats(detailId.value);
          if (!active) return;
          detailStats.value = r;
          signal.bump();
        } catch { /* 静默 */ }
      }
      function _maybeStartStatsTimer() {
        if (!active) return;
        _stopStatsTimer();
        const d = detailData.value;
        if (!d) return;
        const caps = d.manifest && d.manifest.caps || [];
        const isRule = caps.includes("rule");
        const isEnabled = d.status === "enabled";
        if (isRule && isEnabled) {
          _refreshStats();               // 立刻拉一次
          detailStatsTimer = setInterval(_refreshStats, 3000);
        }
      }

      function toggleDir(path) {
        const next = new Set(detailExpandedDirs.value);
        if (next.has(path)) next.delete(path); else next.add(path);
        detailExpandedDirs.value = next;
        signal.bump();
      }

      /**
       * 三层串联过滤：关键词 → 状态 → Capability。
       * 纯函数、不碰任何 ref，render 里读三个 ref.value 传进来即可。
       */
      function filteredList(source, q, status, caps) {
        const keyword = (q || "").trim().toLowerCase();
        const out = [];
        for (const entry of source) {
          const manifest = entry.manifest || {};
          // 1) 关键词：plugin_id / description / author 任一字段命中即可
          if (keyword) {
            const hay = [
              entry.plugin_id,
              manifest.description || "",
              manifest.author || "",
            ].join(" ").toLowerCase();
            if (!hay.includes(keyword)) continue;
          }
          // 2) 状态
          if (status && entry.status !== status) continue;
          // 3) Capability（多选：插件声明的 caps 与筛选 caps 有交集即算命中）
          if (caps && caps.size) {
            const hasCap = (manifest.caps || []).some((c) => caps.has(c));
            if (!hasCap) continue;
          }
          out.push(entry);
        }
        return out;
      }

      function filterActiveCount() {
        let n = 0;
        if (query.value.trim()) n += 1;
        if (filterStatus.value) n += 1;
        if (filterCaps.value.size) n += 1;
        return n;
      }

      function resetFilters() {
        query.value = "";
        filterStatus.value = null;
        filterCaps.value = new Set();
        signal.bump();
      }

      function toggleCap(cap) {
        const next = new Set(filterCaps.value);
        if (next.has(cap)) next.delete(cap); else next.add(cap);
        filterCaps.value = next;
        signal.bump();
      }

      // --- 动作 -------------------------------------------------------------

      async function act(pluginId, action, fn) {
        refreshingId.value = pluginId;
        signal.bump();
        try {
          await fn(pluginId);
          if (!active) return;
          await notifyPluginsChanged({ action, pluginId });
          await refresh();
        } catch (cause) {
          if (!active) return;
          error.value = { reason: cause.reason || "network", message: cause.message };
          signal.bump();
        } finally {
          if (active) refreshingId.value = null;
        }
      }

      async function install() {
        const path = pending.value && pending.value.trim();
        if (!path) { showToast("err", "需要 source_path", "填一个 host 本机路径，或改用上方 zip 上传"); return; }
        refreshingId.value = "__install__";
        signal.bump();
        try {
          const result = await api.installPlugin(path);
          if (!active) return;
          pending.value = "";
          showToast("ok", "安装成功", path);
          const id = result && result.plugin && result.plugin.plugin_id;
          await notifyPluginsChanged({ action: "install", pluginId: id || null });
          await refresh();
        } catch (cause) {
          if (!active) return;
          showToast("err", "安装失败", cause.message || cause.reason, { plugin_id: path });
        } finally {
          if (active) {
            refreshingId.value = null;
            signal.bump();
          }
        }
      }

      async function uploadZip(file) {
        if (!file) return;
        if (!/\.(zip|whl)$/i.test(file.name)) {
          showToast("err", "文件类型不对", "只接受 .zip / .whl 包");
          return;
        }
        refreshingId.value = "__install__";
        installFileName.value = file.name;
        signal.bump();
        try {
          const result = await api.installZipPlugin(file, { force: installForce.value });
          if (!active) return;
          const id = result && result.plugin && result.plugin.plugin_id;
          showToast("ok", "安装成功", id ? `${id} v${result.plugin.manifest.version}` : "zip 包已解包并导入", { plugin_id: id });
          installFileName.value = null;
          await notifyPluginsChanged({ action: "upload", pluginId: id || null });
          await refresh();
        } catch (cause) {
          if (!active) return;
          if (cause.status === 409) {
            showToast("warn", "已存在同名插件", cause.message || "勾「覆盖已存在插件」再试", { autoClose: false });
          } else {
            showToast("err", "上传安装失败", cause.message || cause.reason);
          }
        } finally {
          if (active) {
            refreshingId.value = null;
            signal.bump();
          }
        }
      }

      function confirmAndUninstall(pluginId) {
        confirmUninstall.value = pluginId;
        // 3 秒不确认就自动关闭，防止用户忘了
        clearTimeout(confirmAndUninstall._t);
        confirmAndUninstall._t = setTimeout(() => {
          if (confirmUninstall.value === pluginId) {
            confirmUninstall.value = null;
            signal.bump();
          }
        }, 8000);
        signal.bump();
      }

      async function doUninstall(pluginId) {
        confirmUninstall.value = null;
        refreshingId.value = pluginId;
        signal.bump();
        try {
          // 先强制停用（force 卸载）
          await api.uninstallPlugin(pluginId, { force: true });
          if (!active) return;
          showToast("ok", "已卸载插件", pluginId);
          await notifyPluginsChanged({ action: "uninstall", pluginId });
          await refresh();
        } catch (cause) {
          if (!active) return;
          // 409 = 还在运行；这里我们已 force=true，409 不应再出现，但防御性兜底
          showToast("err", "卸载失败", cause.message || cause.reason, { plugin_id: pluginId });
        } finally {
          if (active) {
            refreshingId.value = null;
            signal.bump();
          }
        }
      }

      // --- Toast 管理 ---------------------------------------------------------

      let toastTimer = null;
      rt.onUnmounted(() => {
        active = false;
        _stopStatsTimer();
        clearTimeout(confirmAndUninstall._t);
        clearTimeout(toastTimer);
        adminToken.value = "";
        api.setPluginAdminToken("");
        void notifyPluginsChanged({ action: "unmount" });
      });

      function showToast(level, title, detail, opts = {}) {
        if (!active) return;
        toast.value = { level, title, detail, plugin_id: opts.plugin_id || null, autoClose: opts.autoClose !== false };
        signal.bump();
        clearTimeout(toastTimer);
        if (toast.value.autoClose) {
          toastTimer = setTimeout(() => {
            toast.value = null;
            signal.bump();
          }, 4500);
        }
      }
      function dismissToast() {
        toast.value = null;
        clearTimeout(toastTimer);
        signal.bump();
      }

      function actionBtn(label, pluginId, fn, opts = {}) {
        const busy = refreshingId.value === pluginId;
        const disabled = busy || !!opts.disabled;
        return h("button", {
          class: ["btn", opts.primary ? "btn--primary" : null, opts.ghost ? "btn--ghost" : null],
          type: "button",
          disabled,
          title: opts.title || label,
          onClick: () => act(pluginId, opts.action || label, fn),
        }, busy ? "处理中…" : label);
      }

      // --- 卡片 / 输入行渲染 ------------------------------------------------

      function pluginCard(entry) {
        const manifest = entry.manifest || {};
        const caps = manifest.caps || [];
        const isEnabled = entry.status === "enabled";
        const isBroken = entry.status === "broken";
        const hasPanel = caps.includes("web-panel");
        const panelMount = (entry.hooks || []).find((h) => h.startsWith("panel:"));
        const panelPath = panelMount ? panelMount.slice("panel:".length) : null;
        const showPanel = selectedPanel.value === entry.plugin_id && panelPath;

        return h("div", { class: "plugin-card", "data-plugin": entry.plugin_id }, [
          h("div", { class: "plugin-head" }, [
            h("code", { class: "plugin-id" }, entry.plugin_id),
            h("span", { class: "plugin-version" }, `v${manifest.version || "?"}`),
            statusBadge(entry.status),
            h("span", { class: "spacer" }),
            caps.map(capLabel),
          ]),
          h("p", { class: "plugin-desc" }, manifest.description || "（无描述）"),
          manifest.author ? h("p", { class: "plugin-meta" }, `by ${manifest.author}`) : null,
          entry.last_error
            ? h("pre", { class: "plugin-error" }, entry.last_error)
            : null,
          (entry.enabled_at || entry.disabled_at)
            ? h("p", { class: "plugin-time muted" }, [
                entry.enabled_at ? `启用 ${entry.enabled_at}` : null,
                entry.enabled_at && entry.disabled_at ? " · " : null,
                entry.disabled_at ? `停用 ${entry.disabled_at}` : null,
              ].filter(Boolean).join(""))
            : null,
          h("div", { class: "plugin-actions" }, [
            h("button", {
              class: "btn btn--primary",
              type: "button",
              title: "打开详情抽屉（manifest / 文件树 / stats / 面板预览）",
              onClick: () => openDetail(entry.plugin_id),
            }, "详情"),
            isEnabled
              ? actionBtn("停用", entry.plugin_id, api.disablePlugin, { action: "disable" })
              : actionBtn("启用", entry.plugin_id, api.enablePlugin, { action: "enable", primary: false, disabled: isBroken }),
            actionBtn("热重载", entry.plugin_id, api.reloadPlugin, { action: "reload", disabled: isBroken, title: "卸载旧模块 → 重新 import → 启用（不重启进程）" }),
            h("button", {
              class: ["btn", "btn--ghost", "btn--danger"],
              type: "button",
              disabled: refreshingId.value === entry.plugin_id,
              title: "从 plugin_dir 移除整个目录（会先强制停用）",
              onClick: () => confirmAndUninstall(entry.plugin_id),
            }, refreshingId.value === entry.plugin_id ? "卸载中…" : "卸载"),
          ]),
          // 卸载二次确认条 —— 点了"卸载"才出现，8 秒自动关闭
          confirmUninstall.value === entry.plugin_id
            ? h("div", { class: "plugin-confirm-bar" }, [
                h("span", { class: "confirm-text" }, `确定卸载 ${entry.plugin_id}？${isEnabled ? " 正在运行的插件会被强制停用。" : ""}`),
                h("span", { class: "spacer" }),
                h("button", {
                  class: "btn btn--ghost",
                  type: "button",
                  onClick: () => { confirmUninstall.value = null; signal.bump(); },
                }, "取消"),
                h("button", {
                  class: "btn btn--danger",
                  type: "button",
                  disabled: refreshingId.value === entry.plugin_id,
                  onClick: () => doUninstall(entry.plugin_id),
                }, refreshingId.value === entry.plugin_id ? "卸载中…" : "强制卸载"),
              ])
            : null,
          entry.hooks && entry.hooks.length
            ? h("p", { class: "plugin-hooks muted" }, `已挂钩子：${entry.hooks.join("、")}`)
            : null,
          showPanel
            ? h("div", { class: "plugin-panel-frame" }, [
                h("iframe", {
                  src: panelPath,
                  class: "plugin-panel",
                  "data-panel-host": panelPath,
                  ref: (el) => {
                    if (!el) return;
                    el.addEventListener("load", () => {
                      try {
                        el.contentWindow.__plugin__ = { host: api.base, id: entry.plugin_id, manifest, apiBase: api.base };
                      } catch { /* 跨域面板合法 */ }
                    });
                  },
                }),
              ])
            : null,
        ]);
      }

      // --- 详情抽屉渲染 -----------------------------------------------------

      function formatBytes(n) {
        if (n == null || n < 0) return "";
        if (n < 1024) return `${n} B`;
        if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
        return `${(n / (1024 * 1024)).toFixed(2)} MB`;
      }

      function renderFileTree(nodes, depth) {
        if (!nodes || !nodes.length) return null;
        return h("ul", { class: ["pf-tree", depth ? "pf-tree--nested" : null] },
          nodes.map((node) => {
            const isOpen = detailExpandedDirs.value.has(node.path);
            if (node.is_dir) {
              return h("li", null, [
                h("div", {
                  class: "pf-tree-node pf-tree-dir",
                  onClick: () => toggleDir(node.path),
                  title: node.path,
                }, [
                  h("span", { class: "pf-tree-toggle" }, isOpen ? "▼" : "▶"),
                  h("span", { class: "pf-tree-icon" }, "📁"),
                  h("span", null, node.name),
                  node.truncated ? h("span", { class: "muted", style: "margin-left:auto" }, "…deep") : null,
                ]),
                isOpen && node.children && node.children.length
                  ? renderFileTree(node.children, depth + 1)
                  : null,
              ]);
            }
            // 文件
            return h("li", null, [
              h("div", { class: "pf-tree-node pf-tree-file", title: `${node.path} (${formatBytes(node.size)})` }, [
                h("span", { class: "pf-tree-toggle" }, ""),
                h("span", { class: "pf-tree-icon" }, "📄"),
                h("span", { class: "pf-tree-name" }, node.name),
                h("span", { class: "muted", style: "margin-left:auto" }, formatBytes(node.size)),
              ]),
            ]);
          })
        );
      }

      function _kv(label, value) {
        return h("div", { class: "pf-kv" }, [
          h("span", { class: "pf-kv-key muted" }, label),
          h("span", { class: "pf-kv-val" }, value == null || value === "" ? h("em", null, "—") : value),
        ]);
      }

      function _manifestSection(m) {
        return h("div", { class: "pf-section" }, [
          h("h4", "Manifest"),
          _kv("plugin id", h("code", null, m.id)),
          _kv("version", `v${m.version}`),
          _kv("entry (工厂)", h("code", null, m.entry)),
          _kv("sandbox", m.sandbox || "inproc"),
          _kv("min_host", m.min_host || "1.0.0"),
          _kv("caps", (m.caps || []).length ? (m.caps || []).map((c) => capLabel(c)) : h("em", null, "—")),
          _kv("permissions", (m.permissions || []).length ? h("code", null, (m.permissions || []).join(", ")) : h("em", null, "—")),
          m.description ? _kv("description", m.description) : null,
          m.author ? _kv("author", m.author) : null,
          m.homepage ? _kv("homepage", h("a", { href: m.homepage, target: "_blank", rel: "noopener noreferrer" }, m.homepage)) : null,
        ]);
      }

      function _configSchemaSection(m) {
        const cfg = m.config_schema;
        if (!cfg || Object.keys(cfg).length === 0) return null;
        return h("div", { class: "pf-section" }, [
          h("h4", "Config Schema"),
          h("pre", { class: "pf-json" }, JSON.stringify(cfg, null, 2)),
        ]);
      }

      function _statsSection(entry, liveStats) {
        if (!entry) return null;
        const isRule = (entry.manifest.caps || []).includes("rule");
        const isEnabled = entry.status === "enabled";
        if (!isRule) return h("div", { class: "pf-section" }, [
          h("h4", "运行 Stats"),
          h("p", { class: "muted" }, "非 rule 插件无 stats()。"),
        ]);
        if (!isEnabled) return h("div", { class: "pf-section" }, [
          h("h4", "运行 Stats"),
          h("p", { class: "muted" }, "启用插件后自动刷新 stats。"),
        ]);

        const data = liveStats && liveStats.stats != null
          ? liveStats.stats
          : entry.stats;
        const refreshInfo = liveStats && liveStats.enabled === false
          ? h("p", { class: "muted" }, "插件已停用，停止刷新。")
          : h("p", { class: "muted" }, "每 3 秒自动刷新。");
        return h("div", { class: "pf-section" }, [
          h("h4", "运行 Stats"),
          refreshInfo,
          data == null
            ? h("p", { class: "muted" }, "插件未返回 stats()。")
            : h("pre", { class: "pf-json" }, JSON.stringify(data, null, 2)),
        ]);
      }

      function _previewSection(entry) {
        if (!entry) return null;
        const caps = entry.manifest.caps || [];
        if (!caps.includes("web-panel")) return h("div", { class: "pf-section" }, [
          h("h4", "预览面板"),
          h("p", { class: "muted" }, "插件未声明 web-panel 能力。"),
        ]);
        const url = entry.panel_preview_url;
        if (!url) return h("div", { class: "pf-section" }, [
          h("h4", "预览面板"),
          h("p", { class: "muted" }, "未找到 panel 目录或 host 未挂载。"),
        ]);
        return h("div", { class: "pf-section" }, [
          h("h4", "预览面板"),
          h("p", { class: "muted" }, ["打开地址：", h("code", null, url)]),
          h("div", { class: "pf-preview-wrap" }, [
            h("iframe", {
              src: url,
              class: "pf-preview-frame",
              title: `${entry.plugin_id} panel preview`,
              sandbox: "allow-scripts allow-same-origin allow-forms",
            }),
          ]),
        ]);
      }

      function _filesSection(entry) {
        if (!entry) return null;
        const files = entry.files || [];
        return h("div", { class: "pf-section" }, [
          h("h4", "文件树"),
          _kv("plugin_dir", h("code", null, entry.plugin_dir)),
          h("div", { class: "pf-file-tree" }, files.length
            ? renderFileTree(files, 0)
            : h("p", { class: "muted" }, "目录为空或不可读。")),
        ]);
      }

      function _actionsSection(entry) {
        if (!entry) return null;
        const isEnabled = entry.status === "enabled";
        const isBroken = entry.status === "broken";
        return h("div", { class: "pf-section" }, [
          h("h4", "操作"),
          h("div", { class: "plugin-actions" }, [
            isEnabled
              ? actionBtn("停用", entry.plugin_id, api.disablePlugin, { action: "disable" })
              : actionBtn("启用", entry.plugin_id, api.enablePlugin, { action: "enable", primary: true, disabled: isBroken }),
            actionBtn("热重载", entry.plugin_id, api.reloadPlugin, { action: "reload", disabled: isBroken }),
            h("button", {
              class: ["btn", "btn--ghost", "btn--danger"],
              type: "button",
              disabled: refreshingId.value === entry.plugin_id,
              onClick: () => { closeDetail(); confirmAndUninstall(entry.plugin_id); },
            }, refreshingId.value === entry.plugin_id ? "卸载中…" : "卸载"),
          ]),
        ]);
      }

      function detailDrawer() {
        if (!detailId.value) return null;
        if (detailLoading.value) {
          return h("div", { class: "plugin-detail-drawer plugin-detail-drawer--open" }, [
            h("div", { class: "plugin-detail-head" }, [
              h("h3", "加载插件详情…"),
              h("span", { class: "spacer" }),
              h("button", { class: "btn btn--ghost", type: "button", onClick: closeDetail }, "关闭"),
            ]),
          ]);
        }
        if (detailError.value) {
          return h("div", { class: "plugin-detail-drawer plugin-detail-drawer--open" }, [
            h("div", { class: "plugin-detail-head" }, [
              h("h3", "详情加载失败"),
              h("span", { class: "spacer" }),
              h("button", { class: "btn btn--ghost", type: "button", onClick: closeDetail }, "关闭"),
            ]),
            h("div", { class: "plugin-error-inline" }, [
              h("strong", "原因："),
              h("span", detailError.value.message || detailError.value.reason),
            ]),
          ]);
        }
        const d = detailData.value;
        if (!d) return null;
        const m = d.manifest || {};

        // 抽屉要读这些 ref 变化来触发重渲染
        detailStats.value;
        detailExpandedDirs.value.size;

        return h("div", { class: "plugin-detail-drawer plugin-detail-drawer--open" }, [
          h("div", { class: "plugin-detail-head" }, [
            h("div", { class: "plugin-detail-title" }, [
              h("code", { class: "plugin-id" }, d.plugin_id),
              h("span", { class: "plugin-version" }, `v${m.version || "?"}`),
              statusBadge(d.status),
            ]),
            h("span", { class: "spacer" }),
            h("button", { class: "btn btn--ghost", type: "button", onClick: closeDetail, title: "关闭详情" }, "✕"),
          ]),
          d.last_error
            ? h("pre", { class: "plugin-error" }, d.last_error)
            : null,
          _manifestSection(d.manifest || {}),
          _configSchemaSection(d.manifest || {}),
          _filesSection(d),
          d.hooks && d.hooks.length
            ? h("div", { class: "pf-section" }, [
                h("h4", "已挂钩子"),
                h("p", { class: "plugin-hooks muted" }, d.hooks.join("、")),
              ])
            : null,
          _statsSection(d, detailStats.value),
          _previewSection(d),
          _actionsSection(d),
        ]);
      }

      function installRow() {
        const busy = refreshingId.value === "__install__";
        const hasZip = !!installFileName.value;
        return h("div", { class: "plugin-install" }, [
          h("h3", "安装新插件"),
          h("p", { class: "muted" }, "三宿主共享 widscan_plugins/ 目录 — 把目录放那里三宿主自动扫描；也可以拖 zip 上传或填本机路径。"),
          // 拖拽 + file input 三合一区
          h("div", {
            class: ["pf-upload", dragActive.value ? "pf-upload--drag" : null],
            onDragenter: (e) => { e.preventDefault(); dragActive.value = true; signal.bump(); },
            onDragover: (e) => { e.preventDefault(); },
            onDragleave: () => { dragActive.value = false; signal.bump(); },
            onDrop: (e) => {
              e.preventDefault(); dragActive.value = false; signal.bump();
              const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
              if (file) uploadZip(file);
            },
          }, [
            h("input", {
              type: "file",
              accept: ".zip,.whl,application/zip",
              class: "pf-file-input",
              onChange: (e) => {
                const f = e.target.files && e.target.files[0];
                if (f) uploadZip(f);
                e.target.value = "";
              },
            }),
            h("div", { class: "pf-upload-inner" }, [
              h("div", { class: "pf-upload-icon" }, "📦"),
              h("div", null, hasZip
                ? ["已选：", h("code", installFileName.value), busy ? "  安装中…" : '  拖另一个覆盖（或勾下方「覆盖已存在插件」）']
                : ["拖 .zip / .whl 到这里，或", h("span", { class: "pf-upload-link" }, "点选文件"), "上传"]),
              h("label", { class: "pf-force" }, [
                h("input", {
                  type: "checkbox",
                  checked: !!installForce.value,
                  onChange: (e) => { installForce.value = e.target.checked; signal.bump(); },
                }),
                "覆盖已存在插件",
              ]),
            ]),
          ]),
          // 分隔线
          h("div", { class: "pf-divider" }, [h("span", null, "或填 host 本机路径")]),
          h("div", { class: "plugin-install-row" }, [
            h("input", {
              type: "text",
              class: "name-input",
              placeholder: "/path/to/my-plugin",
              value: pending.value || "",
              onInput: (event) => { pending.value = event.target.value; },
            }),
            h("button", {
              class: "btn btn--primary",
              type: "button",
              disabled: busy,
              onClick: install,
            }, busy ? "安装中…" : "从路径安装"),
          ]),
        ]);
      }

      function adminAuthRow() {
        return h("div", { class: "plugin-admin-auth" }, [
          h("label", null, [
            "管理 token",
            h("input", {
              type: "password",
              class: "name-input",
              value: adminToken.value,
              autocomplete: "off",
              spellcheck: false,
              placeholder: "配置了 RFTRACK_PLUGIN_ADMIN_TOKEN 时填写",
              onInput: (event) => {
                adminToken.value = event.target.value;
                api.setPluginAdminToken(adminToken.value);
                signal.bump();
              },
            }),
          ]),
          h("button", {
            class: "btn btn--ghost",
            type: "button",
            disabled: !adminToken.value,
            onClick: () => {
              adminToken.value = "";
              api.setPluginAdminToken("");
              signal.bump();
            },
          }, "清除 token"),
          h("span", { class: "muted" }, "仅保留在本次页面内存，不写入 URL、日志或浏览器存储。"),
        ]);
      }

      // --- Toast 渲染（root render 里会插入）--------------------------------

      function toastView() {
        const t = toast.value;
        if (!t) return null;
        const tone = t.level === "ok" ? "toast--ok" : t.level === "warn" ? "toast--warn" : "toast--err";
        const icon = t.level === "ok" ? "✓" : t.level === "warn" ? "⚠" : "✕";
        return h("div", { class: ["plugin-toast", tone], role: "alert", onClick: dismissToast }, [
          h("span", { class: "toast-icon" }, icon),
          h("div", { class: "toast-body" }, [
            h("strong", null, t.title),
            t.detail ? h("small", null, t.detail) : null,
          ]),
          t.autoClose === false
            ? h("button", { class: "toast-close", type: "button", onClick: dismissToast }, "✕")
            : null,
        ]);
      }

      // --- 搜索 + 过滤栏 -----------------------------------------------------

      function filterBar() {
        const active = filterActiveCount();
        return h("div", { class: "plugin-filters" }, [
          // 关键词搜索框
          h("div", { class: "pf-row pf-row--search" }, [
            h("input", {
              type: "text",
              class: "pf-search",
              placeholder: "🔍 搜索插件 id / 描述 / 作者",
              value: query.value || "",
              onInput: (event) => { query.value = event.target.value; signal.bump(); },
            }),
            query.value
              ? h("button", {
                  class: "pf-clear",
                  type: "button",
                  title: "清除搜索",
                  onClick: () => { query.value = ""; signal.bump(); },
                }, "✕")
              : null,
          ]),

          // 状态单选 + Capability 多选（同一行，小屏换行）
          h("div", { class: "pf-row pf-row--chips" }, [
            // 状态："全部" + 5 个状态 chip（从 STATUS_ORDER）
            h("span", { class: "pf-label" }, "状态"),
            h("div", { class: "pf-chips" }, [
              h("button", {
                class: ["pf-chip", !filterStatus.value ? "pf-chip--on" : null],
                type: "button",
                onClick: () => { filterStatus.value = null; signal.bump(); },
              }, "全部"),
              ...STATUS_ORDER.map((s) => {
                const label = STATUS_BADGE[s] ? STATUS_BADGE[s][2] : s;
                return h("button", {
                  class: ["pf-chip", filterStatus.value === s ? "pf-chip--on" : null, `pf-chip--${s}`],
                  type: "button",
                  onClick: () => { filterStatus.value = filterStatus.value === s ? null : s; signal.bump(); },
                }, label);
              }),
            ]),

            h("span", { class: "pf-label" }, "能力"),
            h("div", { class: "pf-chips" }, ALL_CAPS.map((cap) => {
              const on = filterCaps.value.has(cap);
              return h("button", {
                class: ["pf-chip", `pf-chip--cap-${cap}`, on ? "pf-chip--on" : null],
                type: "button",
                title: `筛 ${CAP_LABEL[cap]} 插件`,
                onClick: () => toggleCap(cap),
              }, CAP_LABEL[cap]);
            })),

            active > 0
              ? h("button", {
                  class: "pf-reset",
                  type: "button",
                  onClick: resetFilters,
                  title: "清除全部筛选",
                }, `清除（${active}）`)
              : null,
          ]),
        ]);
      }

      // --- 根 render --------------------------------------------------------

      return () => {
        // 所有驱动重渲染的 ref.value 都要读一下
        loading.value;
        list.value.length;
        query.value;
        adminToken.value;
        filterStatus.value;
        filterCaps.value.size;
        detailId.value;
        detailLoading.value;

        const filtered = filteredList(list.value, query.value, filterStatus.value, filterCaps.value);
        const total = list.value.length;
        const shown = filtered.length;

        return h("div", { class: "panel panel--plugins" }, [
          h("div", { class: "panel-head" }, [
            h("h2", "插件市场"),
            h("span", { class: "muted" }, total
              ? (shown === total ? `（${shown} 个）` : `（${shown}/${total}）`)
              : "（0）"),
            h("span", { class: "spacer" }),
            h("button", {
              class: "btn",
              type: "button",
              onClick: refresh,
            }, "🔄 刷新"),
          ]),
          adminAuthRow(),
          filterBar(),
          installRow(),
          error.value
            ? h("div", { class: "plugin-error-inline" }, [
                h("strong", "出错了："),
                h("span", error.value.message || error.value.reason),
              ])
            : null,
          loading.value
            ? h("p", { class: "muted" }, "正在向后端拉插件列表……")
            : total === 0
              ? h("p", { class: "muted" }, "没有插件包：把目录放进 widscan_plugins/ 即可被三宿主同时看见。")
              : shown === 0
                ? h("p", { class: "muted" }, `筛不到：${activeSummary()}`)
                : h("div", { class: "plugin-grid" }, filtered.map(pluginCard)),
          // Toast 操作反馈（成功/失败/警告），固定在面板底部上方
          toastView(),
          // 详情抽屉（右侧滑出；detailId 非空时才显示）
          detailDrawer(),
        ]);

        function activeSummary() {
          const parts = [];
          if (query.value.trim()) parts.push(`关键词 "${query.value.trim()}"`);
          if (filterStatus.value) parts.push(`状态 = ${STATUS_BADGE[filterStatus.value][2]}`);
          if (filterCaps.value.size) parts.push(`能力 ∩ ${[...filterCaps.value].map((c) => CAP_LABEL[c]).join("/")}`);
          return parts.join(" · ");
        }
      };
    },
  };
}
