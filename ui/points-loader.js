(async () => {
  const status = document.getElementById("status");
  try {
    if (globalThis.magpie) await magpie.ready;
    const params = new URLSearchParams(location.search);
    const options = globalThis.magpie?.options ? await magpie.options.get().catch(() => ({})) : {};
    const port = params.get("port") || options?.port || "34783";
    const service = globalThis.magpie?.service || `http://127.0.0.1:${port}/`;
    const target = new URL(service, location.href);
    target.pathname = target.pathname.replace(/\/?$/, "/");
    target.search = params.get("account") ? `?account=${encodeURIComponent(params.get("account"))}` : "";
    location.replace(target.href);
  } catch (error) {
    status.textContent = `积分趋势服务未就绪：${error.message}`;
  }
})();
