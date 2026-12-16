(async () => {
  const byId = (id) => document.getElementById(id);
  const status = byId("status");
  const saveButton = byId("proxy-save");
  const saveStatus = byId("save-status");
  const fields = {
    mode: byId("proxy-mode"),
    host: byId("proxy-host"),
    port: byId("proxy-port"),
    username: byId("proxy-username"),
    password: byId("proxy-password"),
    region: byId("proxy-region"),
    stickyMinutes: byId("proxy-minutes"),
  };
  let options = {};
  let savedProxy = {};

  function showSaveStatus(message, kind = "") {
    saveStatus.textContent = message;
    saveStatus.className = kind;
  }

  function makeSessionSeed() {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
  }

  function renderProxy() {
    for (const [key, input] of Object.entries(fields)) {
      if (key === "password") continue;
      const fallback = { mode: "off", host: "us.cliproxy.io", port: 3010, username: "", region: "Rand", stickyMinutes: 120 }[key];
      input.value = savedProxy[key] ?? fallback;
    }
    fields.password.value = "";
    fields.password.placeholder = savedProxy.password ? "已保存；留空则不修改" : "Cliproxy 密码";
    const enabled = savedProxy.mode === "http" || savedProxy.mode === "socks5";
    byId("proxy-settings").open = enabled;
    byId("proxy-summary").textContent = enabled
      ? `${savedProxy.mode === "http" ? "HTTP(S)" : "SOCKS5"} · 每账号独立粘性会话`
      : "关闭 · 每账号独立粘性会话";
    const configurable = Boolean(globalThis.magpie?.options);
    for (const input of Object.values(fields)) input.disabled = !configurable;
    saveButton.disabled = !configurable;
  }

  function readProxy(latest) {
    const previous = latest?.proxy && typeof latest.proxy === "object" ? latest.proxy : savedProxy;
    const mode = fields.mode.value;
    if (!["off", "http", "socks5"].includes(mode)) throw new Error("请选择有效的代理模式");
    const host = fields.host.value.trim();
    const port = Number(fields.port.value);
    const username = fields.username.value.trim();
    const password = fields.password.value || String(previous.password || "");
    const region = fields.region.value.trim();
    const stickyMinutes = Number(fields.stickyMinutes.value);
    if (!/^[a-z0-9.-]+$/i.test(host) || host.length > 253 || host.includes("..")) throw new Error("主机只填写域名或 IP，不要带协议、用户名或端口");
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("端口必须是 1–65535 的整数");
    if (!/^[a-z0-9_-]+$/i.test(region)) throw new Error("地区只支持字母、数字、下划线和连字符，多国示例：US_DE_SG_BR");
    if (!Number.isInteger(stickyMinutes) || stickyMinutes < 1 || stickyMinutes > 120) throw new Error("粘性时长必须是 1–120 分钟的整数");
    if (mode !== "off" && !username) throw new Error("启用 Cliproxy 前请填写基础用户名");
    if (mode !== "off" && !password) throw new Error("启用 Cliproxy 前请填写密码");
    const oldSeed = typeof previous.sessionSeed === "string" ? previous.sessionSeed : "";
    return {
      mode,
      host,
      port,
      username,
      password,
      region,
      stickyMinutes,
      sessionSeed: /^[a-f0-9]{32}$/i.test(oldSeed) ? oldSeed : makeSessionSeed(),
    };
  }

  saveButton.addEventListener("click", async (event) => {
    event.preventDefault();
    if (!globalThis.magpie?.options) {
      showSaveStatus("当前宿主不支持保存插件选项", "error");
      return;
    }
    saveButton.disabled = true;
    showSaveStatus("正在保存…");
    try {
      const latest = await magpie.options.get();
      const proxy = readProxy(latest);
      options = { ...latest, proxy };
      const saved = await magpie.options.set(options);
      if (saved && typeof saved === "object") options = { ...options, ...saved };
      savedProxy = options?.proxy && typeof options.proxy === "object" ? options.proxy : proxy;
      renderProxy();
      showSaveStatus(savedProxy.mode === "off" ? "已保存，账号出口代理已关闭" : "已保存；各账号将沿用各自的稳定粘性会话", "ok");
    } catch (error) {
      showSaveStatus(error?.message || String(error), "error");
    } finally {
      saveButton.disabled = !globalThis.magpie?.options;
    }
  });

  try {
    if (globalThis.magpie) await magpie.ready;
    options = globalThis.magpie?.options ? await magpie.options.get().catch(() => ({})) : {};
    savedProxy = options?.proxy && typeof options.proxy === "object" ? options.proxy : {};
    renderProxy();
    if (!globalThis.magpie?.options) showSaveStatus("当前宿主为只读预览，不能保存设置");

    const params = new URLSearchParams(location.search);
    const port = params.get("port") || options?.port || "34783";
    const service = globalThis.magpie?.service || `http://127.0.0.1:${port}/`;
    const target = new URL(service, location.href);
    target.pathname = target.pathname.replace(/\/?$/, "/");
    target.search = "";
    if (params.get("account")) target.searchParams.set("account", params.get("account"));
    const trend = byId("trend");
    trend.src = target.href;
    byId("trend-wrap").hidden = false;
    status.hidden = true;
  } catch (error) {
    status.hidden = false;
    status.className = "error";
    status.textContent = `积分趋势服务未就绪：${error?.message || error}`;
  }
})();
