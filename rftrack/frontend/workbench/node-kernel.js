const DEFAULTS = {
  node_mode: "selected",
  node_id: null,
  refresh_ms: 1000,
  write_access: false,
  mode: "monitor",
};
const MODES = new Set(["monitor", "timer", "power", "flashing"]);

function normalize(config = {}) {
  const nodeMode = config.node_mode === "fixed" ? "fixed" : "selected";
  const mode = MODES.has(config.mode) ? config.mode : "monitor";
  const refresh = Number(config.refresh_ms ?? DEFAULTS.refresh_ms);
  return {
    node_mode: nodeMode,
    node_id: config.node_id === null || config.node_id === undefined ? null : Number(config.node_id),
    refresh_ms: Number.isFinite(refresh) ? Math.min(600000, Math.max(200, refresh)) : DEFAULTS.refresh_ms,
    write_access: config.write_access === true,
    mode,
  };
}

function failure(reason) {
  const error = new Error(reason);
  error.reason = reason;
  return error;
}

export function createNodeKernel({ api, context, live, timers = globalThis, now = () => Date.now() }) {
  const instances = new Map();
  let timer = null;

  function resolve(instanceId) {
    const config = instances.get(instanceId);
    if (!config) return { state: "node_missing", reason: "instance_not_configured" };
    if (!context.state.siteId) return { state: "no_site", reason: "no_site" };
    const id = config.node_mode === "fixed" ? config.node_id : context.state.nodeId;
    if (id === null || id === undefined) return { state: "no_node", reason: "no_node" };
    const node = context.state.nodes.find((row) => row.node_id === Number(id)) || null;
    if (!node) return { state: "node_missing", reason: "node_missing" };
    if (Number(node.site_id) !== Number(context.state.siteId)) {
      return { state: "node_site_mismatch", reason: "node_site_mismatch" };
    }
    const row = live.node(node.node_id);
    const telemetry = live.telemetryOf(node.node_id);
    let data = "empty";
    if (row || telemetry) {
      data = live.telemetryStale(row || telemetry) ? "stale" : "fresh";
    } else if (live.status().status !== "open") {
      data = "offline";
    }
    return {
      state: "ready",
      node,
      live: row,
      telemetry,
      kernel: config.kernel || null,
      data,
      reason: null,
      config,
    };
  }

  async function refresh(instanceId) {
    const resolved = resolve(instanceId);
    const config = instances.get(instanceId);
    if (!config) return resolved;
    if (resolved.state !== "ready") {
      config.kernel = null;
      return resolved;
    }
    try {
      config.kernel = await api.nodeKernel(resolved.node.node_id, context.state.siteId);
      config.error = null;
    } catch (error) {
      config.error = error;
    }
    return resolve(instanceId);
  }

  function configure(instanceId, config) {
    const previous = instances.get(instanceId);
    if (previous && previous.leaseId) {
      api.releaseNodeLease(previous.leaseNodeId, previous.leaseSiteId, previous.leaseId).catch(() => {});
    }
    instances.set(instanceId, {
      ...normalize(config),
      kernel: null,
      leaseId: null,
      leaseNodeId: null,
      leaseSiteId: null,
      error: null,
    });
  }

  async function remove(instanceId) {
    const config = instances.get(instanceId);
    if (!config) return;
    if (config.leaseId) {
      await api.releaseNodeLease(config.leaseNodeId, config.leaseSiteId, config.leaseId);
    }
    instances.delete(instanceId);
  }

  function requireCapability(instanceId, name) {
    const resolved = resolve(instanceId);
    if (resolved.state !== "ready") throw failure(resolved.reason);
    const declared = resolved.node.capabilities && resolved.node.capabilities[name];
    if (!declared || declared.supported !== true) {
      const error = failure(declared && declared.reason ? declared.reason : "undeclared");
      error.message = `${name} unsupported`;
      throw error;
    }
    return declared;
  }

  async function acquire(instanceId) {
    const resolved = resolve(instanceId);
    if (resolved.state !== "ready") throw failure(resolved.reason);
    const config = resolved.config;
    if (config.leaseId && config.leaseNodeId === resolved.node.node_id && config.leaseSiteId === context.state.siteId) {
      return config.kernel;
    }
    if (config.leaseId) await release(instanceId);
    config.kernel = await api.acquireNodeLease(resolved.node.node_id, context.state.siteId, {
      mode: config.mode,
      owner: instanceId,
      ttl_s: 30,
      write_access: config.write_access || config.mode !== "monitor",
    });
    config.leaseId = config.kernel.id;
    config.leaseNodeId = resolved.node.node_id;
    config.leaseSiteId = context.state.siteId;
    return config.kernel;
  }

  async function release(instanceId) {
    const config = instances.get(instanceId);
    if (!config || !config.leaseId) return null;
    const result = await api.releaseNodeLease(config.leaseNodeId, config.leaseSiteId, config.leaseId);
    config.leaseId = null;
    config.leaseNodeId = null;
    config.leaseSiteId = null;
    config.kernel = result;
    return result;
  }

  async function command(instanceId, command, { write = false } = {}) {
    const resolved = resolve(instanceId);
    if (resolved.state !== "ready") throw failure(resolved.reason);
    if (write && resolved.config.leaseId
      && (resolved.config.leaseNodeId !== resolved.node.node_id || resolved.config.leaseSiteId !== context.state.siteId)) {
      throw failure("lease_node_mismatch");
    }
    return api.nodeCommand(resolved.node.node_id, command, {
      write,
      lease_id: write ? resolved.config.leaseId : null,
      site: context.state.siteId,
    });
  }

  function selected() {
    return resolve("__statusbar__");
  }

  function start() {
    if (timer !== null) return;
    const config = instances.get("__statusbar__");
    timer = timers.setInterval(() => {
      refresh("__statusbar__").catch(() => {});
    }, config ? config.refresh_ms : DEFAULTS.refresh_ms);
  }

  function stop() {
    if (timer !== null) timers.clearInterval(timer);
    timer = null;
  }

  function statusParts() {
    const resolved = selected();
    if (resolved.state !== "ready") {
      return [{ label: "节点内核", value: resolved.reason, tone: "warn" }];
    }
    const kernel = resolved.kernel;
    const mode = kernel ? kernel.mode : resolved.config.mode;
    const writable = kernel && kernel.leases && kernel.leases.some((row) => row.write_access);
    const data = resolved.data === "fresh" ? "遥测新鲜" : resolved.data === "stale" ? "遥测过期" : "遥测无数据";
    return [{
      label: "节点内核",
      value: `${resolved.node.display_name} · ${mode} · ${writable ? "可写" : "只读"} · ${data}`,
      tone: resolved.data === "fresh" ? "ok" : resolved.data === "stale" ? "warn" : "muted",
    }];
  }

  configure("__statusbar__", DEFAULTS);
  return {
    configure,
    remove,
    resolve,
    refresh,
    refreshSelected: () => refresh("__statusbar__"),
    requireCapability,
    command,
    acquire,
    release,
    selected,
    start,
    stop,
    statusParts,
  };
}
