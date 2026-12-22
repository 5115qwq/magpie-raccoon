(() => {
  const app = document.getElementById("app");
  const currentScript = document.currentScript?.src || "";
  const scriptBase = currentScript.startsWith("data:") ? location.href : currentScript || location.href;
  const params = new URLSearchParams(location.search);
  const fixedAccount = params.get("account") || "";
  let account = fixedAccount, reading = false, readingSince = 0;
  const DAY = 864e5;
  const number = (value) => Number(value || 0).toLocaleString("zh-CN", { maximumFractionDigits: 2 });
  const compact = (value) => {
    const n = Number(value || 0);
    if (Math.abs(n) >= 10000) return `${(n / 10000).toFixed(Math.abs(n) % 10000 === 0 ? 0 : 1)}万`;
    return number(n);
  };
  const stamp = (value) => typeof value === "number" ? value : Date.parse(value);
  const niceTop = (value) => {
    const v = Math.max(1, Number(value) || 1);
    const exp = Math.pow(10, Math.floor(Math.log10(v)));
    const steps = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
    const step = steps.find((s) => v / exp <= s + 1e-9) || 10;
    return step * exp;
  };
  const text = (tag, cls, value) => { const e = document.createElement(tag); if (cls) e.className = cls; if (value !== undefined) e.textContent = value; return e; };
  const svgNode = (tag, attrs) => { const e = document.createElementNS("http://www.w3.org/2000/svg", tag); for (const [key, value] of Object.entries(attrs)) e.setAttribute(key, value); return e; };
  const shortDate = (value) => new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit" }).format(new Date(stamp(value)));
  const time = (value) => stamp(value) ? new Date(stamp(value)).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }) : "暂无记录";
  let reportHeight = () => {};
  const requested = new Map();
  let requestNote = "";
  let fastTimer = 0;
  // 交互后快速轮询：options.set → 宿主重启插件 → 插件应用变更 → trend.js 才变；
  // 等 15s 的常规轮询太慢，这里先密一点拉几次（load 有 reading 防重入）。
  function refreshSoon(ms = 600, times = 20) {
    if (fastTimer) clearTimeout(fastTimer);
    let n = 0;
    const tick = () => {
      n += 1;
      load();
      if (n < times) fastTimer = setTimeout(tick, ms);
    };
    fastTimer = setTimeout(tick, ms);
  }
  async function requestCheckin(uid, button) {
    const bridge = globalThis.magpie;
    if (!bridge?.options?.get || !bridge?.options?.set) {
      requestNote = "当前宿主不支持从面板发起签到";
      draw(globalThis.__raccoonTrend || {});
      return;
    }
    button.disabled = true;
    button.textContent = "请求中…";
    try {
      const current = await bridge.options.get();
      const base = current && typeof current === "object" && !Array.isArray(current) ? current : {};
      const item = { uid, at: Date.now(), id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}` };
      // 单槽 checkinRequest 会被下一次点击覆盖（连点三个只成功第一个的根因）→ 追加进 checkinRequests 队列。
      const queue = (Array.isArray(base.checkinRequests) ? base.checkinRequests : []).filter((x) => x && x.id !== item.id);
      const payload = { ...base, checkinRequests: [...queue, item].slice(-50) };
      delete payload.checkinRequest;
      await bridge.options.set(payload);
      requested.set(uid, Date.now());
      requestNote = "";
      button.textContent = "签到中…";
      refreshSoon();
    } catch (error) {
      button.disabled = false;
      button.textContent = "立即签到";
      requestNote = `发起签到失败：${error?.message || error}`;
    }
  }
  async function requestAutoCheckin(row, on, button) {
    const bridge = globalThis.magpie;
    if (!bridge?.options?.get || !bridge?.options?.set) {
      requestNote = "当前宿主不支持从面板修改自动签到";
      draw(globalThis.__raccoonTrend || {});
      return;
    }
    button.disabled = true;
    try {
      const current = await bridge.options.get();
      const base = current && typeof current === "object" && !Array.isArray(current) ? current : {};
      await bridge.options.set({ ...base, checkinToggle: { key: row.key || row.id, on: !on, at: Date.now(), id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}` } });
      // 乐观更新：立刻把开关拨到新状态（稍后 refreshSoon 拉到的真值会覆盖）。
      const next = !on;
      button.classList.toggle("on", next);
      button.classList.toggle("off", !next);
      button.setAttribute("aria-checked", next ? "true" : "false");
      const label = button.querySelector(".switch-text");
      if (label) label.textContent = next ? "已开启" : "未开启";
      requestNote = next ? `已请求开启「${row.name}」的自动签到` : `已请求关闭「${row.name}」的自动签到`;
      refreshSoon();
    } catch (error) {
      button.disabled = false;
      requestNote = `自动签到切换失败：${error?.message || error}`;
      draw(globalThis.__raccoonTrend || {});
    }
  }
  const heightObserver = new ResizeObserver(() => reportHeight());
  heightObserver.observe(document.documentElement);

  function metric(label, value, detail = "", cls = "") {
    const box = text("div", `metric ${cls}`.trim());
    box.append(text("span", "metric-label", label), text("strong", "metric-value", value));
    if (detail) box.append(text("span", "metric-detail", detail));
    return box;
  }

  const PLUGIN_ICON = "data:image/png;base64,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"
  function brandIcon() {
    const img = document.createElement("img");
    img.className = "brand-svg";
    img.alt = "";
    img.src = PLUGIN_ICON;
    return img;
  }

  function smoothLine(pts) {
    if (!pts.length) return "";
    let d = `M${pts[0].x.toFixed(2)},${pts[0].y.toFixed(2)}`;
    for (let i = 0; i < pts.length - 1; i += 1) {
      const p0 = pts[i - 1] || pts[i], p1 = pts[i], p2 = pts[i + 1], p3 = pts[i + 2] || p2;
      const c1x = p1.x + (p2.x - p0.x) / 6, c1y = p1.y + (p2.y - p0.y) / 6;
      const c2x = p2.x - (p3.x - p1.x) / 6, c2y = p2.y - (p3.y - p1.y) / 6;
      d += ` C${c1x.toFixed(2)},${c1y.toFixed(2)} ${c2x.toFixed(2)},${c2y.toFixed(2)} ${p2.x.toFixed(2)},${p2.y.toFixed(2)}`;
    }
    return d;
  }

  function drawHeader(trend) {
    const head = text("section", "dashboard-head");
    const title = text("div", "title-block");
    const badge = text("div", "brand");
    badge.append(brandIcon());
    const lines = text("div", "title-lines");
    lines.append(text("h1", "", "小浣熊 · 积分与签到"), text("p", "muted", `最后更新 ${time(trend.now)} · 每日按北京时间统计`));
    title.append(badge, lines);
    const actions = text("div", "head-actions");
    const refresh = text("button", "refresh-btn", "刷新");
    refresh.type = "button";
    refresh.setAttribute("aria-label", "刷新数据");
    refresh.addEventListener("click", () => load(true));
    const picker = document.createElement("select");
    picker.setAttribute("aria-label", "账号筛选");
    const all = document.createElement("option"); all.value = ""; all.textContent = "全部账号"; picker.append(all);
    for (const name of trend.accountNames || []) { const option = document.createElement("option"); option.value = name; option.textContent = name; picker.append(option); }
    picker.value = account;
    picker.onchange = () => { account = picker.value; load(); };
    actions.append(refresh, picker);
    head.append(title, actions);
    app.append(head);
  }

  function drawSummary(trend) {
    const points = Array.isArray(trend.points) ? trend.points : [];
    const last = points.at(-1);
    const checkin = trend.checkin || {};
    const daily = trend.dailyBills?.days || [];
    const today = daily.at(-1);
    const weekSpent = daily.slice(-7).reduce((sum, row) => sum + Number(row.spent || 0), 0);
    const weekGranted = daily.slice(-7).reduce((sum, row) => sum + Number(row.granted || 0), 0);
    const todayGranted = (checkin.accounts || []).reduce((sum, row) => sum + Number(row.credit || 0), 0);
    const grid = text("section", "metrics");
    grid.append(metric("积分余额", last ? `${number(last.amount)} 积分` : "—", `${trend.accounts || 0} 个账号有余额记录`, "primary"));
    const claimed = Number(checkin.claimed || 0), total = Number(checkin.total || 0);
    const checkinCard = metric("今日签到", `${checkin.claimed || 0} / ${checkin.total || 0}`, checkin.globalEnabled ? `自动签到已开启 · ${checkin.enabledAccounts || 0} 个账号参与` : "自动签到未开启 · 可在下方逐个开启", `checkin${total > 0 && claimed === total ? " ok" : ""}`);
    const meter = text("div", "meter");
    const fill = text("i", "");
    fill.style.width = `${total > 0 ? Math.round(claimed / total * 100) : 0}%`;
    meter.append(fill);
    checkinCard.append(meter);
    grid.append(checkinCard);
    grid.append(metric("今日签到积分", todayGranted > 0 ? `+${number(todayGranted)} 积分` : "0 积分", todayGranted > 0 ? `已到账 · 近 7 天签到 +${number(weekGranted)}` : `今日暂无到账 · 近 7 天签到 +${number(weekGranted)}`, todayGranted > 0 ? "ok" : ""));
    grid.append(metric("今日真实消耗", today ? `${number(today.spent)} 积分` : "—", today?.complete ? "账单已覆盖当天起点" : "已采集账单 · 可能不完整"));
    grid.append(metric("近 7 天消耗", `${number(weekSpent)} 积分`, `按天账单累计 · 平均 ${number(weekSpent / 7)}/天`));
    app.append(grid);
    if (checkin.failed || checkin.pending) app.append(text("p", "notice", `签到状态：${checkin.claimed || 0} 已到账，${checkin.failed || 0} 失败，${checkin.pending || 0} 待更新${checkin.other ? `，${checkin.other} 暂无发放` : ""}。此页面只读取状态，不会触发批量领取。`));
  }

  function drawBalance(trend) {
    const section = text("section", "card");
    const head = text("div", "section-head");
    head.append(text("h2", "", "余额趋势"), text("span", "muted", trend.runsOut ? `预计 ${new Date(stamp(trend.runsOut)).toLocaleDateString("zh-CN")} 用完` : trend.perDay > 0 ? `约 ${number(trend.perDay)} 积分/天` : ""));
    section.append(head);
    const points = (trend.points || []).filter((point) => stamp(point.at) >= Date.now() - 30 * DAY);
    if (points.length < 2) { section.append(text("div", "empty", "余额读取两次后显示曲线；已有历史会保留。")); app.append(section); return; }
    const W = 1000, H = 260, padL = 54, padR = 20, padT = 18, padB = 26;
    const x0 = Math.min(stamp(points[0].at), Date.now() - 7 * DAY), x1 = Date.now();
    const maxAmount = Math.max(...points.map((point) => Number(point.amount)), 1);
    const top = niceTop(maxAmount * 1.08);
    const X = (at) => padL + (stamp(at) - x0) / Math.max(1, x1 - x0) * (W - padL - padR);
    const Y = (value) => H - padB - Math.max(0, Math.min(top, Number(value))) / top * (H - padT - padB);
    const svg = svgNode("svg", { viewBox: `0 0 ${W} ${H}`, class: "balance-chart", role: "img", "aria-label": "积分余额趋势" });
    const defs = svgNode("defs", {});
    const grad = svgNode("linearGradient", { id: "rc-area-grad", x1: "0", y1: "0", x2: "0", y2: "1" });
    grad.append(svgNode("stop", { offset: "0%", "stop-color": "#8b8cf9", "stop-opacity": "0.42" }));
    grad.append(svgNode("stop", { offset: "100%", "stop-color": "#8b8cf9", "stop-opacity": "0" }));
    defs.append(grad);
    svg.append(defs);
    for (const fraction of [0, 0.25, 0.5, 0.75, 1]) {
      const y = padT + fraction * (H - padT - padB);
      svg.append(svgNode("line", { x1: padL, x2: W - padR, y1: y, y2: y, class: "grid" }));
      const label = svgNode("text", { x: 6, y: y + 3.5, class: "axis-label" });
      label.textContent = compact(top * (1 - fraction));
      svg.append(label);
    }
    const pts = points.map((point) => ({ x: X(point.at), y: Y(point.amount) }));
    const d = smoothLine(pts);
    svg.append(svgNode("path", { d: `${d} L${pts.at(-1).x.toFixed(2)},${(H - padB).toFixed(2)} L${pts[0].x.toFixed(2)},${(H - padB).toFixed(2)} Z`, class: "area", fill: "url(#rc-area-grad)" }));
    if (trend.fitFrom && trend.perDay > 0) {
      const start = stamp(trend.fitFrom);
      const from = Math.max(x0, start);
      svg.append(svgNode("line", { x1: X(from), y1: Y(trend.fitStart - trend.perDay * (from - start) / DAY), x2: W - padR, y2: Y(trend.fitStart - trend.perDay * (x1 - start) / DAY), class: "fit" }));
    }
    svg.append(svgNode("path", { d, class: "actual" }));
    for (let index = 0; index < points.length; index += 1) {
      const point = points[index];
      const dot = svgNode("circle", { cx: pts[index].x.toFixed(2), cy: pts[index].y.toFixed(2), r: points.length > 60 ? 2 : 3, class: "point" });
      const tip = svgNode("title", {}); tip.textContent = `${shortDate(point.at)} ${time(point.at)}：${number(point.amount)} 积分`; dot.append(tip); svg.append(dot);
    }
    section.append(svg);
    const axis = text("div", "axis"); axis.append(text("span", "", shortDate(x0)), text("span", "", `今天 ${number(points.at(-1).amount)} 积分`)); section.append(axis);
    app.append(section);
  }

  function drawDaily(trend) {
    const section = text("section", "card");
    const head = text("div", "section-head");
    head.append(text("h2", "", "每日消耗与签到积分"), text("span", "muted", "近 30 天 · 柱为真实消耗 · 圆点为每日签到"));
    section.append(head);
    const days = trend.dailyBills?.days || [];
    const total = days.reduce((sum, row) => sum + Number(row.spent || 0), 0);
    if (!days.length || !days.some((day) => Number(day.bills) > 0)) {
      section.append(text("div", "empty", "正在积累脱敏账单快照。正常使用并刷新额度后，这里会按天显示真实消耗；余额变化估算见下方。"));
    } else {
      const W = 1000, H = 250, bottom = 200, top = niceTop(Math.max(...days.map((day) => Number(day.spent) || 0), 1) * 1.12);
      const svg = svgNode("svg", { viewBox: `0 0 ${W} ${H}`, class: "daily-chart", role: "img", "aria-label": "每日积分消耗" });
      const defs = svgNode("defs", {});
      const grad = svgNode("linearGradient", { id: "rc-bar-grad", x1: "0", y1: "0", x2: "0", y2: "1" });
      grad.append(svgNode("stop", { offset: "0%", "stop-color": "#8b8cf9" }));
      grad.append(svgNode("stop", { offset: "100%", "stop-color": "#5f7cff", "stop-opacity": "0.55" }));
      defs.append(grad);
      svg.append(defs);
      const slot = W / Math.max(1, days.length), width = Math.max(4, slot * 0.56);
      for (const fraction of [0, 0.5, 1]) {
        const y = bottom - fraction * (bottom - 24);
        svg.append(svgNode("line", { x1: 0, x2: W, y1: y, y2: y, class: "grid" }));
        const label = svgNode("text", { x: 4, y: y - 4, class: "axis-label" }); label.textContent = compact(top * fraction); svg.append(label);
      }
      days.forEach((day, index) => {
        const height = Math.max(day.spent > 0 ? 2 : 0, Number(day.spent || 0) / top * (bottom - 24));
        const bar = svgNode("rect", { x: (index * slot + (slot - width) / 2).toFixed(2), y: (bottom - height).toFixed(2), width: width.toFixed(2), height: Math.max(0, height).toFixed(2), rx: Math.min(4, width / 2), class: `spend-bar${day.complete ? "" : " partial"}`, fill: "url(#rc-bar-grad)" });
        const title = svgNode("title", {}); title.textContent = `${day.date}：消耗 ${number(day.spent)}，签到 ${number(day.granted)}${day.complete ? "" : "（账单可能不完整）"}`; bar.append(title); svg.append(bar);
        if (day.granted > 0) {
          const dot = svgNode("circle", { cx: (index * slot + slot / 2).toFixed(2), cy: bottom + 12, r: 3.2, class: "grant-dot" });
          const label = svgNode("title", {}); label.textContent = `签到 +${number(day.granted)} 积分`; dot.append(label); svg.append(dot);
        }
        if (index % 5 === 0 || index === days.length - 1) {
          const label = svgNode("text", { x: index * slot + slot / 2, y: H - 3, class: "day-label", "text-anchor": "middle" }); label.textContent = shortDate(`${day.date}T12:00:00+08:00`); svg.append(label);
        }
      });
      section.append(svg);
      section.append(text("p", "small muted", `近 30 天已采集消耗 ${number(total)} 积分；浅色柱表示账单未覆盖整天，不虚构缺失部分。`));
    }
    const recent = text("div", "balance-estimates");
    for (const [key, label] of [["day", "余额变化 · 近 24 小时"], ["week", "余额变化 · 近 7 天"]]) {
      const usage = trend.recent?.[key];
      const detail = usage?.measured
        ? `${number(usage.spent)} 积分 · 占期初 ${usage.percent === null ? "—" : `${number(usage.percent)}%`} · ${number(usage.accounts)}/${number(usage.totalAccounts)} 个账号`
        : "等待足够余额读数";
      recent.append(text("span", "estimate", `${label}：${detail}`));
    }
    section.append(recent);
    app.append(section);
  }

  function drawCheckins(trend) {
    const section = text("section", "card");
    const checkin = trend.checkin || {};
    for (const [uid, at] of [...requested]) if (Date.now() - at > 60_000) requested.delete(uid);
    const head = text("div", "section-head");
    const todayGranted = (checkin.accounts || []).reduce((sum, row) => sum + Number(row.credit || 0), 0);
    head.append(text("h2", "", "账号签到明细"), text("span", "muted", `${checkin.total || 0} 个账号 · 今日已到账 ${number(todayGranted)} 积分`));
    section.append(head);
    if (!checkin.accounts?.length) { section.append(text("div", "empty", "暂无账号签到记录")); app.append(section); return; }
    const table = document.createElement("table"); table.className = "checkins";
    const thead = document.createElement("thead"), tr = document.createElement("tr");
    for (const label of ["账号", "今日状态", "今日签到积分", "自动签到"]) tr.append(text("th", "", label)); thead.append(tr); table.append(thead);
    const tbody = document.createElement("tbody");
    for (const row of checkin.accounts) {
      const line = document.createElement("tr");
      const nameCell = text("td", "account-name");
      const digits = String(row.name || "").replace(/\D/g, "");
      nameCell.append(text("span", "avatar", digits.slice(-4) || "··"), text("span", "account-label", row.name));
      line.append(nameCell);
      const statusCell = text("td", `status ${row.status}`);
      if (row.status === "claimed") {
        requested.delete(row.id);
        statusCell.append(text("span", "pill claimed", "已签到"));
      } else {
        const button = text("button", "checkin-btn", requested.has(row.id) ? "签到中…" : "立即签到");
        button.type = "button";
        button.disabled = requested.has(row.id);
        button.setAttribute("aria-label", `立即签到 ${row.name}`);
        button.addEventListener("click", () => requestCheckin(row.id, button));
        statusCell.append(button);
      }
      line.append(statusCell);
      const credit = Number(row.credit || 0);
      const creditCell = text("td", "credit-cell");
      if (credit > 0) creditCell.append(text("span", "credit-plus", `+${number(credit)}`), text("span", "credit-unit", "积分"));
      else creditCell.append(text("span", "credit-none", "—"));
      line.append(creditCell);
      const on = row.enabled && checkin.globalEnabled && trend.autoClaim;
      const toggle = text("button", `auto-checkin-btn ${on ? "on" : "off"}`);
      toggle.type = "button";
      toggle.setAttribute("role", "switch");
      toggle.setAttribute("aria-checked", on ? "true" : "false");
      toggle.setAttribute("aria-label", `自动签到 ${row.name}：${on ? "已开启" : "未开启"}，点击${on ? "关闭" : "开启"}`);
      const track = text("span", "switch-track");
      track.append(text("span", "switch-knob"));
      toggle.append(track, text("span", "switch-text", on ? "已开启" : "未开启"));
      toggle.addEventListener("click", () => requestAutoCheckin(row, on, toggle));
      const toggleCell = text("td", "auto-cell");
      toggleCell.append(toggle);
      line.append(toggleCell);
      tbody.append(line);
    }
    table.append(tbody);
    const scroll = text("div", "checkin-scroll"); scroll.append(table); section.append(scroll); app.append(section);
    if (requested.size) app.append(text("p", "small muted checkin-note", "已请求签到：插件正在为该账号签到，到账后这里会自动显示「已签到」。"));
    else if (requestNote) app.append(text("p", "small muted checkin-note", requestNote));
  }

  function draw(trend) {
    app.replaceChildren();
    drawHeader(trend);
    drawSummary(trend);
    drawBalance(trend);
    drawDaily(trend);
    drawCheckins(trend);
  }

  async function load(manual = false) {
    if (reading && Date.now() - readingSince < 8_000) return;
    reading = true; readingSince = Date.now();
    const button = app.querySelector(".refresh-btn");
    if (manual && button) { button.classList.add("busy"); button.disabled = true; }
    const script = document.createElement("script");
    const query = `?at=${Date.now()}${account ? `&account=${encodeURIComponent(account)}` : ""}`;
    script.src = new URL(`trend.js${query}`, scriptBase).href;
    const finish = () => { reading = false; script.remove(); };
    script.onload = () => {
      try { draw(globalThis.__raccoonTrend || {}); }
      catch (error) { app.replaceChildren(text("div", "empty error", `积分统计读取失败：${error.message}`)); }
      finally { finish(); }
    };
    script.onerror = () => {
      finish();
      // 宿主重启插件的那一两秒里本地服务可能短暂不可用：已有数据就保留旧内容，等下一次轮询恢复。
      if (!globalThis.__raccoonTrend) app.replaceChildren(text("div", "empty error", "积分统计读取失败：数据脚本加载失败"));
    };
    document.head.append(script);
  }
  if (window.parent !== window) {
    reportHeight = () => {
      const height = Math.ceil(Math.max(document.body.scrollHeight, document.documentElement.scrollHeight));
      window.parent.postMessage({ type: "raccoon-points-height", height }, "*");
    };
  }
  load();
  setInterval(() => { if (globalThis.magpie?.visible !== false && !document.hidden) load(); }, 5_000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) load(); });
  window.addEventListener("focus", () => load());
})();
