/**
 * 工作台前端 hook 的生命周期协调器。
 *
 * 后端清单是唯一事实来源：只有 enabled=true 才进入 desired 集合。每次对账先清理
 * 消失、停用或 URL 已变化的 install，再安装新 hook；install/default 返回的函数即 cleanup。
 *
 * 模块 URL 只由「稳定 hook 地址 + manifest.version + 该插件的状态变更代次」组成。
 * 普通 refresh 不推进代次，因此不会像 Date.now() 那样每次刷新都制造新模块实例；热重载
 * 即使 manifest 版本没变，也会由成功的状态变更推进代次，强制重新 import。
 */

const hookKey = (pluginId, hookName) => JSON.stringify([pluginId, hookName]);
const errorText = (cause) => cause && cause.message ? cause.message : String(cause);

export function createFrontendHooks({
  api,
  deps,
  fetchImpl = globalThis.fetch,
  importHook = (url) => import(/* @vite-ignore */ url),
  warn = (message) => console.warn(message),
  log = (message) => console.log(message),
} = {}) {
  const installed = new Map();
  const generations = new Map();
  let disposed = false;
  let tail = Promise.resolve();
  let refreshPromise = null;
  let disposePromise = null;

  function enqueue(fn) {
    const running = tail.then(fn, fn);
    tail = running.catch(() => {});
    return running;
  }

  function generationFor(pluginId) {
    return generations.get(pluginId) || 0;
  }

  function moduleUrl(base, version, generation) {
    return `${base}?v=${encodeURIComponent(version || "0")}&g=${generation}`;
  }

  async function cleanupRecord(record) {
    if (typeof record.cleanup !== "function") return;
    try {
      await record.cleanup();
    } catch (cause) {
      warn(`[hook] ${record.pluginId} → ${record.hookName} cleanup 失败: ${errorText(cause)}`);
    }
  }

  async function cleanupAll(pluginId = null) {
    for (const [key, record] of [...installed]) {
      if (pluginId !== null && record.pluginId !== pluginId) continue;
      // 先除账再执行：即使 cleanup 抛错，下次对账也不会把它当成仍已安装。
      installed.delete(key);
      await cleanupRecord(record);
    }
  }

  function candidatesFor(pluginId, manifest, hookName) {
    const base = (api.base || "").replace(/\/api\/?$/, "");
    const panelPath = manifest.panel_path || null;
    if (panelPath) {
      return [`${base}/api/v1/ext/plugins/${pluginId}/panel/${panelPath}/hooks/${hookName}.js`];
    }
    return [
      `${base}/api/v1/ext/plugins/${pluginId}/panel/hooks/${hookName}.js`,
      `${base}/api/v1/ext/plugins/${pluginId}/hooks/${hookName}.js`,
    ];
  }

  async function resolveUrl(pluginId, hookName, candidates, version, generation) {
    const current = installed.get(hookKey(pluginId, hookName));
    // 版本与代次都没变时复用已解析地址，普通 refresh 不重复探测网络。
    if (current && current.version === version && current.generation === generation && candidates.includes(current.baseUrl)) {
      return current.baseUrl;
    }
    for (const baseUrl of candidates) {
      const url = moduleUrl(baseUrl, version, generation);
      try {
        const response = await fetchImpl(url);
        if (response && response.ok) return baseUrl;
      } catch { /* 面板路径失败后继续尝试插件根目录 */ }
    }
    return null;
  }

  async function installHook(pluginId, hookName, desired) {
    const url = moduleUrl(desired.baseUrl, desired.version, desired.generation);
    const mod = await importHook(url);
    let cleanup;
    if (typeof mod.install === "function") {
      cleanup = await mod.install(deps);
    } else if (typeof mod.default === "function") {
      cleanup = await mod.default(deps);
    } else {
      warn(`[hook] ${hookName}.js 没有 install() 或 default 导出`);
      return;
    }
    installed.set(hookKey(pluginId, hookName), {
      pluginId,
      hookName,
      baseUrl: desired.baseUrl,
      version: desired.version,
      generation: desired.generation,
      cleanup: typeof cleanup === "function" ? cleanup : null,
    });
    log(`[hook] ✓ ${pluginId} → ${hookName} 已安装`);
  }

  async function reconcile() {
    if (disposed || !api || typeof api.registryPlugins !== "function") return;
    let list;
    try {
      // 宿主清单只有加载态；登记启用位只在 RMC58 注册表 /api/plugins 里。
      const response = await api.registryPlugins();
      list = Array.isArray(response)
        ? response
        : Array.isArray(response?.plugins)
          ? response.plugins
          : Array.isArray(response?.data)
            ? response.data
            : [];
    } catch (cause) {
      warn(`[hook] 插件列表拉取失败: ${errorText(cause)}`);
      return;
    }
    if (disposed) return;

    const desired = new Map();
    const uncertain = new Set();
    for (const plugin of list.filter((entry) => entry && entry.enabled === true)) {
      const pluginId = plugin.plugin_id;
      if (!pluginId) continue;
      try {
        const detail = await api.pluginDetail(pluginId);
        if (disposed) return;
        const manifest = detail && detail.manifest ? detail.manifest : plugin.manifest || {};
        const hookNames = Array.isArray(manifest.frontend_hooks) ? manifest.frontend_hooks : [];
        const version = String(manifest.version || "0");
        const generation = generationFor(pluginId);
        for (const hookName of hookNames) {
          if (typeof hookName !== "string" || !hookName) continue;
          const baseUrl = await resolveUrl(pluginId, hookName, candidatesFor(pluginId, manifest, hookName), version, generation);
          if (disposed) return;
          if (!baseUrl) {
            warn(`[hook] ${pluginId} → ${hookName}.js 未找到，跳过`);
            continue;
          }
          desired.set(hookKey(pluginId, hookName), { pluginId, hookName, baseUrl, version, generation });
        }
      } catch (cause) {
        // 详情临时失败不能把上一份可用 hook 误删；下一次成功对账再裁决。
        uncertain.add(pluginId);
        warn(`[hook] ${pluginId} 加载失败: ${errorText(cause)}`);
      }
    }

    for (const [key, record] of [...installed]) {
      const next = desired.get(key);
      const unchanged = next
        && record.baseUrl === next.baseUrl
        && record.version === next.version
        && record.generation === next.generation;
      if (!unchanged && !uncertain.has(record.pluginId)) {
        installed.delete(key);
        await cleanupRecord(record);
      }
    }
    if (disposed) return;

    for (const [key, hook] of desired) {
      if (disposed) return;
      if (installed.has(key)) continue;
      try {
        await installHook(hook.pluginId, hook.hookName, hook);
      } catch (cause) {
        warn(`[hook] ${hook.pluginId} → ${hook.hookName} 安装失败: ${errorText(cause)}`);
      }
    }
  }

  function requestRefresh(force = false) {
    if (disposed) return Promise.resolve();
    if (refreshPromise) {
      // 普通 refresh 可合并；状态变更必须排到当前对账（含期间入队的 cleanup）之后。
      if (force) return enqueue(reconcile);
      return refreshPromise;
    }
    refreshPromise = enqueue(reconcile).finally(() => { refreshPromise = null; });
    return refreshPromise;
  }

  return {
    refresh: () => requestRefresh(false),
    async changed(change = {}) {
      if (disposed) return;
      if (change.action === "unmount") {
        await enqueue(cleanupAll);
        return;
      }
      if (change.action !== "mount" && change.pluginId) {
        generations.set(change.pluginId, generationFor(change.pluginId) + 1);
        // 成功的停用/卸载/重载通知本身就是状态事实；随后列表拉取失败也不能留下旧 patch。
        await enqueue(() => cleanupAll(change.pluginId));
      }
      await requestRefresh(true);
    },
    dispose() {
      if (disposePromise) return disposePromise;
      disposed = true;
      disposePromise = enqueue(cleanupAll);
      return disposePromise;
    },
  };
}
