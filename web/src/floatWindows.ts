// 浮动窗口插件：把 .card section 改成可拖动 + 可缩放 + 持久化位置。
// GPL-3.0-or-later.

const STORAGE_KEY = "widscan-float-windows-v1";
const ENABLE_KEY = "widscan-float-enabled";

interface Rect { x: number; y: number; w: number; h: number; z: number; }

/** 给 body 加 .float-mode 即启用浮动，移除则回到 grid。*/
export function installFloatMode() {
  // 1) header 里加 toggle 按钮
  const header = document.querySelector("header.top");
  const toggle = document.createElement("button");
  toggle.className = "float-toggle";
  toggle.textContent = "⋮ 浮动窗口";
  toggle.title = "切换浮动窗口模式（拖动标题栏移动，右下角缩放）";
  header?.querySelector(".actions")?.prepend(toggle);

  const setEnabled = (on: boolean) => {
    document.body.classList.toggle("float-mode", on);
    localStorage.setItem(ENABLE_KEY, on ? "1" : "0");
    toggle.classList.toggle("on", on);
    if (on) applyFloatLayout();
    else resetFloatLayout();
  };
  toggle.onclick = () => setEnabled(!document.body.classList.contains("float-mode"));

  // 2) 恢复上次开关状态
  const enabled = localStorage.getItem(ENABLE_KEY) === "1";
  if (enabled) setEnabled(true);

  // 3) MutationObserver：grid 变化时（planKey 改了 view 重建）重新绑定
  const mo = new MutationObserver((muts) => {
    if (!document.body.classList.contains("float-mode")) return;
    for (const m of muts) {
      for (const node of m.addedNodes) {
        if (node instanceof HTMLElement && node.classList?.contains("card")) bindCard(node);
      }
    }
  });
  mo.observe(document.body, { childList: true, subtree: true });
}

function loadRects(): Record<string, Rect> {
  try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}"); }
  catch { return {}; }
}
function saveRects(rects: Record<string, Rect>) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(rects));
}

function applyFloatLayout() {
  const rects = loadRects();
  const cards = document.querySelectorAll<HTMLElement>(".card");
  cards.forEach((card, i) => {
    bindCard(card);
    const key = card.dataset.floatKey || card.querySelector("h2")?.textContent || `card-${i}`;
    card.dataset.floatKey = key;
    const saved = rects[key];
    if (saved) {
      Object.assign(card.style, {
        left: saved.x + "px",
        top: saved.y + "px",
        width: saved.w + "px",
        height: saved.h + "px",
        zIndex: String(saved.z ?? 10 + i),
      });
    } else {
      // 默认位置：每行 2 个，错开 30px
      const col = i % 2;
      const row = Math.floor(i / 2);
      Object.assign(card.style, {
        left: `${8 + col * 320 + (i % 2) * 30}px`,
        top: `${60 + row * 220 + (i % 3) * 20}px`,
        width: "312px",
        height: "200px",
        zIndex: String(10 + i),
      });
    }
  });
}

function resetFloatLayout() {
  document.querySelectorAll<HTMLElement>(".card").forEach((c) => {
    // 清掉 inline 样式（让 grid 接管）
    c.style.removeProperty("left");
    c.style.removeProperty("top");
    c.style.removeProperty("width");
    c.style.removeProperty("height");
    c.style.removeProperty("z-index");
  });
}

function bindCard(card: HTMLElement) {
  if (card.dataset.floatBound) return;
  card.dataset.floatBound = "1";

  // 让 card 可以被 absolute 定位
  card.classList.add("float-card");

  // 标题栏：拿已有的 h2 改成可拖动
  const h2 = card.querySelector("h2");
  if (h2) {
    h2.classList.add("float-header");
    h2.style.cursor = "grab";
    h2.onmousedown = (ev) => startDrag(ev, card);
    h2.addEventListener("touchstart", (ev) => startDrag(ev as any, card), { passive: false });
  }

  // 右下角缩放手柄
  const resize = document.createElement("div");
  resize.className = "float-resize";
  resize.title = "拖动缩放";
  card.append(resize);
  resize.onmousedown = (ev) => startResize(ev, card);
  resize.addEventListener("touchstart", (ev) => startResize(ev as any, card), { passive: false });

  // 点击置顶
  card.onmousedown = () => bringToFront(card);
}

function bringToFront(card: HTMLElement) {
  const z = (parseInt(card.style.zIndex || "10", 10) || 10) + 1;
  card.style.zIndex = String(z);
  persist(card);
}

function persist(card: HTMLElement) {
  const key = card.dataset.floatKey || "";
  if (!key) return;
  const rects = loadRects();
  rects[key] = {
    x: parseInt(card.style.left || "0", 10),
    y: parseInt(card.style.top || "0", 10),
    w: parseInt(card.style.width || "0", 10),
    h: parseInt(card.style.height || "0", 10),
    z: parseInt(card.style.zIndex || "10", 10),
  };
  saveRects(rects);
}

function startDrag(ev: MouseEvent | TouchEvent, card: HTMLElement) {
  ev.preventDefault();
  bringToFront(card);
  const p = point(ev);
  const offX = p.x - parseInt(card.style.left || "0", 10);
  const offY = p.y - parseInt(card.style.top || "0", 10);
  document.body.style.userSelect = "none";

  const onMove = (e: MouseEvent | TouchEvent) => {
    const pp = point(e);
    card.style.left = Math.max(0, pp.x - offX) + "px";
    card.style.top = Math.max(0, pp.y - offY) + "px";
  };
  const onUp = () => {
    document.removeEventListener("mousemove", onMove);
    document.removeEventListener("mouseup", onUp);
    document.removeEventListener("touchmove", onMove);
    document.removeEventListener("touchend", onUp);
    document.body.style.userSelect = "";
    persist(card);
  };
  document.addEventListener("mousemove", onMove);
  document.addEventListener("mouseup", onUp);
  document.addEventListener("touchmove", onMove, { passive: false });
  document.addEventListener("touchend", onUp);
}

function startResize(ev: MouseEvent | TouchEvent, card: HTMLElement) {
  ev.preventDefault();
  bringToFront(card);
  const p = point(ev);
  const startW = parseInt(card.style.width || "320", 10);
  const startH = parseInt(card.style.height || "200", 10);
  const minW = 200, minH = 120;

  const onMove = (e: MouseEvent | TouchEvent) => {
    const pp = point(e);
    card.style.width = Math.max(minW, startW + pp.x - p.x) + "px";
    card.style.height = Math.max(minH, startH + pp.y - p.y) + "px";
  };
  const onUp = () => {
    document.removeEventListener("mousemove", onMove);
    document.removeEventListener("mouseup", onUp);
    document.removeEventListener("touchmove", onMove);
    document.removeEventListener("touchend", onUp);
    persist(card);
  };
  document.addEventListener("mousemove", onMove);
  document.addEventListener("mouseup", onUp);
  document.addEventListener("touchmove", onMove);
  document.addEventListener("touchend", onUp);
}

function point(ev: MouseEvent | TouchEvent): { x: number; y: number } {
  if ("touches" in ev && ev.touches.length) {
    return { x: ev.touches[0].clientX, y: ev.touches[0].clientY };
  }
  const m = ev as MouseEvent;
  return { x: m.clientX, y: m.clientY };
}
