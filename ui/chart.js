(() => {
  const app = document.getElementById("app");
  const scriptBase = document.currentScript?.src || location.href;
  const params = new URLSearchParams(location.search);
  const compact = params.get("panel") === "1";
  const fixedAccount = params.get("account") || "";
  if (compact) document.body.classList.add("compact");
  let account = fixedAccount, timer = 0, reading = false;
  const number = (n) => Number(n || 0).toLocaleString(undefined, { maximumFractionDigits:2 });
  const timestamp = (value) => typeof value === "number" ? value : Date.parse(value);
  const text = (tag, cls, value) => { const e = document.createElement(tag); if (cls) e.className = cls; e.textContent = value; return e; };
  const time = (at) => new Date(Number(at)).toLocaleString(undefined, { month:"2-digit", day:"2-digit", hour:"2-digit", minute:"2-digit" });
  const until = (at) => { const days = Math.max(0, (timestamp(at) - Date.now()) / 864e5); return days < 1 ? `按此速度，预计 ${Math.max(1, Math.ceil(days * 24))} 小时后用完` : `按此速度，预计 ${Math.ceil(days)} 天后用完`; };
  const svgNode = (tag, attrs) => { const e = document.createElementNS("http://www.w3.org/2000/svg", tag); for (const [k,v] of Object.entries(attrs)) e.setAttribute(k,v); return e; };
  function appendRecent(recent) {
    const section = text("div", "recent");
    for (const [key, label] of [["day", "近 24 小时"], ["week", "近 7 天"]]) {
      const usage = recent?.[key];
      const row = text("div", "recent-row");
      row.dataset.chartWindow = key;
      row.append(text("span", "", label));
      if (!usage?.measured) row.append(text("span", "muted", "等待窗口内余额变化"));
      else {
        row.append(text("strong", "", `消耗 ${number(usage.spent)} 积分 · 占期初 ${usage.percent === null ? "—" : `${number(usage.percent)}%`}`));
        const detail = `${number(usage.startBalance)} → ${number(usage.endBalance)} 积分`;
        const coverage = !usage.full ? " · 窗口覆盖不完整" : "";
        const accounts = usage.accounts !== usage.totalAccounts ? ` · ${number(usage.accounts)}/${number(usage.totalAccounts)} 个账号有足够读数` : "";
        row.append(text("span", "recent-detail", detail + coverage + accounts));
      }
      section.append(row);
    }
    section.append(text("div", "recent-note", "消耗按各账号余额下降累计；充值、签到及余额修正上涨不计入。"));
    app.append(section);
  }
  function draw(trend) {
    app.replaceChildren();
    const points = trend.points || [];
    const last = points.at(-1);
    const head = text("div", "head");
    head.append(text("span", "label", "积分余额"));
    if (!fixedAccount) {
      const picker = document.createElement("select");
      picker.setAttribute("aria-label", "趋势账号");
      const all = document.createElement("option"); all.value = ""; all.textContent = "全部账号"; picker.append(all);
      for (const name of trend.accountNames || []) { const option = document.createElement("option"); option.value = name; option.textContent = name; picker.append(option); }
      picker.value = account;
      picker.onchange = () => { account = picker.value; load(); };
      head.append(picker);
    }
    head.append(text("strong", "balance", last ? `${number(last.amount)} 积分` : "—"));
    const subhead = text("div", "subhead");
    subhead.append(text("span", "", `${trend.accounts || 0} 个账号 · 近 14 天`));
    subhead.append(text("span", "forecast", trend.runsOut ? until(trend.runsOut) : points.length > 1 ? "余额变化趋势" : "等待更多余额读数"));
    app.append(head, subhead);
    appendRecent(trend.recent);
    if (points.length < 2) { app.append(text("div", "empty", "至少两次余额读取后显示趋势图")); return; }
    const W = 600, H = 96, now = Date.now();
    const x0 = Math.max(now - 14 * 864e5, Number(points[0].at));
    const out = trend.runsOut ? timestamp(trend.runsOut) : 0;
    const x1 = out > now && out - now <= now - x0 ? out : now;
    const top = Math.max(...points.map(p => p.amount), trend.fitStart || 0, 1) * 1.08;
    const X = at => (Number(at) - x0) / Math.max(1, x1 - x0) * W;
    const Y = value => H - Math.max(0, Math.min(top, value)) / top * H;
    const svg = svgNode("svg", { viewBox:`0 0 ${W} ${H}`, preserveAspectRatio:"none", role:"img", "aria-label":"积分余额趋势" });
    for (const fraction of [0,.5,1]) svg.append(svgNode("line", { x1:0, x2:W, y1:H * fraction, y2:H * fraction, class:"grid" }));
    if (trend.fitFrom) {
      const from = timestamp(trend.fitFrom), slope = (trend.fitNow - trend.fitStart) / Math.max(1, now - from);
      svg.append(svgNode("line", { x1:X(from), y1:Y(trend.fitStart), x2:X(x1), y2:Y(trend.fitStart + slope * (x1 - from)), class:"fit" }));
    }
    const d = points.filter(p => Number(p.at) >= x0).map((p,i) => `${i ? "L" : "M"}${X(p.at).toFixed(2)},${Y(p.amount).toFixed(2)}`).join(" ");
    svg.append(svgNode("path", { d, class:"actual" }));
    if (x1 > now) svg.append(svgNode("line", { x1:X(now), x2:X(now), y1:0, y2:H, class:"now" }));
    const axis = text("div", "axis"); axis.append(text("span", "", time(x0)), text("span", "", time(x1)));
    const legend = text("div", "legend");
    const current = text("span", "", ""); current.append(text("i", "dot"), document.createTextNode(`余额 ${number(last.amount)} 积分`)); legend.append(current);
    if (trend.perDay > 0) legend.append(text("span", "", `约每天 ${number(trend.perDay)} 积分`));
    app.append(svg, axis, legend);
  }
  async function load() {
    if (reading) return; reading = true;
    const script = document.createElement("script");
    const query = `?at=${Date.now()}${account ? `&account=${encodeURIComponent(account)}` : ""}`;
    script.src = new URL(`trend.js${query}`, scriptBase).href;
    script.onload = () => {
      try { draw(globalThis.__raccoonTrend || {}); }
      catch (error) { app.replaceChildren(text("div", "empty error", `积分趋势读取失败：${error.message}`)); }
      finally { reading = false; script.remove(); }
    };
    script.onerror = () => {
      reading = false;
      script.remove();
      app.replaceChildren(text("div", "empty error", "积分趋势读取失败：数据脚本加载失败"));
    };
    document.head.append(script);
  }
  const schedule = () => { clearInterval(timer); timer = setInterval(() => { if (globalThis.magpie?.visible !== false) load(); }, 60000); };
  if (globalThis.magpie) magpie.onVisibility(visible => { if (visible) load(); });
  load(); schedule();
})();
