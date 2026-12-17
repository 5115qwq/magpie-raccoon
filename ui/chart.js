(() => {
  const app = document.getElementById("app");
  const currentScript = document.currentScript?.src || "";
  const scriptBase = currentScript.startsWith("data:") ? location.href : currentScript || location.href;
  const params = new URLSearchParams(location.search);
  const fixedAccount = params.get("account") || "";
  let account = fixedAccount, reading = false;
  const DAY = 864e5;
  const number = (value) => Number(value || 0).toLocaleString("zh-CN", { maximumFractionDigits: 2 });
  const stamp = (value) => typeof value === "number" ? value : Date.parse(value);
  const text = (tag, cls, value) => { const e = document.createElement(tag); if (cls) e.className = cls; e.textContent = value; return e; };
  const svgNode = (tag, attrs) => { const e = document.createElementNS("http://www.w3.org/2000/svg", tag); for (const [key, value] of Object.entries(attrs)) e.setAttribute(key, value); return e; };
  const shortDate = (value) => new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit" }).format(new Date(stamp(value)));
  const time = (value) => stamp(value) ? new Date(stamp(value)).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }) : "暂无记录";
  let reportHeight = () => {};
  const heightObserver = new ResizeObserver(() => reportHeight());
  heightObserver.observe(document.documentElement);

  function metric(label, value, detail = "", cls = "") {
    const box = text("div", `metric ${cls}`);
    box.append(text("span", "metric-label", label), text("strong", "metric-value", value));
    if (detail) box.append(text("span", "metric-detail", detail));
    return box;
  }

  function drawHeader(trend) {
    const head = text("section", "dashboard-head");
    const title = text("div", "title-block");
    title.append(text("h1", "", "小浣熊 · 积分与签到"), text("p", "muted", `最后更新 ${time(trend.now)} · 每日按北京时间统计`));
    const picker = document.createElement("select");
    picker.setAttribute("aria-label", "账号筛选");
    const all = document.createElement("option"); all.value = ""; all.textContent = "全部账号"; picker.append(all);
    for (const name of trend.accountNames || []) { const option = document.createElement("option"); option.value = name; option.textContent = name; picker.append(option); }
    picker.value = account;
    picker.onchange = () => { account = picker.value; load(); };
    head.append(title, picker);
    app.append(head);
  }

  function drawSummary(trend) {
    const points = Array.isArray(trend.points) ? trend.points : [];
    const last = points.at(-1);
    const checkin = trend.checkin || {};
    const daily = trend.dailyBills?.days || [];
    const today = daily.at(-1);
    const weekSpent = daily.slice(-7).reduce((sum, row) => sum + Number(row.spent || 0), 0);
    const grid = text("section", "metrics");
    grid.append(metric("积分余额", last ? `${number(last.amount)} 积分` : "—", `${trend.accounts || 0} 个账号有余额记录`));
    grid.append(metric("今日签到", `${checkin.claimed || 0} / ${checkin.total || 0}`, checkin.globalEnabled ? `自动签到已开启 · ${checkin.enabledAccounts || 0} 个账号参与` : "宿主每日签到开关已关闭", checkin.claimed === checkin.total && checkin.total ? "ok" : ""));
    grid.append(metric("今日真实消耗", today ? `${number(today.spent)} 积分` : "—", today?.complete ? "账单已覆盖当天起点" : "已采集账单 · 可能不完整"));
    grid.append(metric("近 7 天消耗", `${number(weekSpent)} 积分`, `按天账单累计 · 平均 ${number(weekSpent / 7)}/天`));
    app.append(grid);
    if (checkin.failed || checkin.pending) app.append(text("p", "notice", `签到状态：${checkin.claimed || 0} 已到账，${checkin.failed || 0} 失败，${checkin.pending || 0} 待更新${checkin.other ? `，${checkin.other} 暂无每日发放` : ""}。此页面只读取状态，不会触发批量领取。`));
  }

  function drawBalance(trend) {
    const section = text("section", "card");
    const head = text("div", "section-head");
    head.append(text("h2", "", "余额趋势"), text("span", "muted", trend.runsOut ? `预计 ${new Date(stamp(trend.runsOut)).toLocaleDateString("zh-CN")} 用完` : trend.perDay > 0 ? `约 ${number(trend.perDay)} 积分/天` : "余额采样曲线"));
    section.append(head);
    const points = (trend.points || []).filter((point) => stamp(point.at) >= Date.now() - 30 * DAY);
    if (points.length < 2) { section.append(text("div", "empty", "余额读取两次后显示曲线；已有历史会保留。")); app.append(section); return; }
    const W = 960, H = 210, pad = 18;
    const x0 = Math.min(stamp(points[0].at), Date.now() - 7 * DAY), x1 = Date.now();
    const top = Math.max(...points.map((point) => Number(point.amount)), 1) * 1.08;
    const X = (at) => pad + (stamp(at) - x0) / Math.max(1, x1 - x0) * (W - pad * 2);
    const Y = (value) => H - pad - Math.max(0, Math.min(top, Number(value))) / top * (H - pad * 2);
    const svg = svgNode("svg", { viewBox: `0 0 ${W} ${H}`, class: "balance-chart", role: "img", "aria-label": "积分余额趋势" });
    for (const fraction of [0, .5, 1]) {
      const y = pad + fraction * (H - pad * 2);
      svg.append(svgNode("line", { x1: pad, x2: W - pad, y1: y, y2: y, class: "grid" }));
      const label = svgNode("text", { x: pad, y: y - 5, class: "axis-label" }); label.textContent = number(top * (1 - fraction)); svg.append(label);
    }
    const d = points.map((point, index) => `${index ? "L" : "M"}${X(point.at).toFixed(2)},${Y(point.amount).toFixed(2)}`).join(" ");
    svg.append(svgNode("path", { d: `${d} L${X(points.at(-1).at)},${H - pad} L${X(points[0].at)},${H - pad} Z`, class: "area" }));
    svg.append(svgNode("path", { d, class: "actual" }));
    if (trend.fitFrom && trend.perDay > 0) {
      const start = stamp(trend.fitFrom);
      svg.append(svgNode("line", { x1: X(Math.max(x0, start)), y1: Y(trend.fitStart - trend.perDay * (Math.max(x0, start) - start) / DAY), x2: W - pad, y2: Y(trend.fitStart - trend.perDay * (x1 - start) / DAY), class: "fit" }));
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
      const W = 960, H = 230, bottom = 190, top = Math.max(...days.map((day) => Number(day.spent) || 0), 1) * 1.15;
      const svg = svgNode("svg", { viewBox: `0 0 ${W} ${H}`, class: "daily-chart", role: "img", "aria-label": "每日积分消耗" });
      const slot = W / Math.max(1, days.length), width = Math.max(4, slot * .56);
      for (const fraction of [0, .5, 1]) { const y = bottom - fraction * (bottom - 20); svg.append(svgNode("line", { x1: 0, x2: W, y1: y, y2: y, class: "grid" })); }
      days.forEach((day, index) => {
        const height = Math.max(day.spent > 0 ? 2 : 0, Number(day.spent || 0) / top * (bottom - 20));
        const bar = svgNode("rect", { x: index * slot + (slot - width) / 2, y: bottom - height, width, height, rx: Math.min(3, width / 2), class: `spend-bar${day.complete ? "" : " partial"}` });
        const title = svgNode("title", {}); title.textContent = `${day.date}：消耗 ${number(day.spent)}，签到 ${number(day.granted)}${day.complete ? "" : "（账单可能不完整）"}`; bar.append(title); svg.append(bar);
        if (day.granted > 0) {
          const dot = svgNode("circle", { cx: index * slot + slot / 2, cy: bottom + 11, r: 3, class: "grant-dot" });
          const label = svgNode("title", {}); label.textContent = `签到 +${number(day.granted)} 积分`; dot.append(label); svg.append(dot);
        }
        if (index % 5 === 0 || index === days.length - 1) {
          const label = svgNode("text", { x: index * slot + slot / 2, y: H - 2, class: "day-label", "text-anchor": "middle" }); label.textContent = shortDate(`${day.date}T12:00:00+08:00`); svg.append(label);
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
      recent.append(text("span", "", `${label}：${detail}`));
    }
    section.append(recent);
    app.append(section);
  }

  function drawCheckins(trend) {
    const section = text("section", "card");
    const checkin = trend.checkin || {};
    const head = text("div", "section-head");
    head.append(text("h2", "", "账号签到明细"), text("span", "muted", `${checkin.total || 0} 个账号 · ${checkin.disabled || 0} 个单独停用`));
    section.append(head);
    if (!checkin.accounts?.length) { section.append(text("div", "empty", "暂无账号签到记录")); app.append(section); return; }
    const table = document.createElement("table"); table.className = "checkins";
    const thead = document.createElement("thead"), tr = document.createElement("tr");
    for (const label of ["账号", "今日状态", "自动签到", "最近记录", "下次重试"]) tr.append(text("th", "", label)); thead.append(tr); table.append(thead);
    const tbody = document.createElement("tbody");
    for (const row of checkin.accounts) {
      const line = document.createElement("tr");
      line.append(text("td", "account-name", row.name));
      const state = { claimed: "已到账", failed: "失败", pending: "待更新", inactive: "暂无发放" }[row.status] || "待更新";
      line.append(text("td", `status ${row.status}`, state));
      line.append(text("td", "", row.enabled && checkin.globalEnabled && trend.autoClaim ? "开启" : "关闭"));
      line.append(text("td", "", row.current ? time(row.at) : "今日未上报"));
      line.append(text("td", "", row.retryAt ? time(row.retryAt) : "—"));
      tbody.append(line);
    }
    table.append(tbody);
    const scroll = text("div", "checkin-scroll"); scroll.append(table); section.append(scroll); app.append(section);
  }

  function draw(trend) {
    app.replaceChildren();
    drawHeader(trend);
    drawSummary(trend);
    drawBalance(trend);
    drawDaily(trend);
    drawCheckins(trend);
  }

  async function load() {
    if (reading) return; reading = true;
    const script = document.createElement("script");
    const query = `?at=${Date.now()}${account ? `&account=${encodeURIComponent(account)}` : ""}`;
    script.src = new URL(`trend.js${query}`, scriptBase).href;
    script.onload = () => {
      try { draw(globalThis.__raccoonTrend || {}); }
      catch (error) { app.replaceChildren(text("div", "empty error", `积分统计读取失败：${error.message}`)); }
      finally { reading = false; script.remove(); }
    };
    script.onerror = () => { reading = false; script.remove(); app.replaceChildren(text("div", "empty error", "积分统计读取失败：数据脚本加载失败")); };
    document.head.append(script);
  }
  if (window.parent !== window) {
    reportHeight = () => {
      const height = Math.ceil(Math.max(document.body.scrollHeight, document.documentElement.scrollHeight));
      window.parent.postMessage({ type: "raccoon-points-height", height }, "*");
    };
  }
  load();
  setInterval(() => { if (globalThis.magpie?.visible !== false) load(); }, 60_000);
})();
