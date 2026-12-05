// Device-farm console (ARCH §10). No build step; talks to /api and /stub-mdm/api.
const farm = document.getElementById("farm");
const detail = document.getElementById("detail");
const statusEl = document.getElementById("status");
let selected = new Set();
let detailUdid = null;

async function api(path, opts) {
  const res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}
const post = (path, body) => api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
function setStatus(msg) { statusEl.textContent = msg; }

function iconColor(id) {
  let h = 0; for (const c of id) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `hsl(${h} 60% 45%)`;
}
function renderScreen(screen) {
  if (screen.kind === "off") return `<div class="phone off"></div>`;
  if (screen.kind === "setup") return `<div class="phone lock"><div>こんにちは</div><div>リモート管理を設定中…</div></div>`;
  if (screen.kind === "lock" || screen.kind === "passcode") {
    return `<div class="phone lock"><div class="clock">${new Date().toTimeString().slice(0, 5)}</div>
      <div>${screen.lostMode ? "紛失モード" : "ロック中"}</div>
      ${screen.message ? `<div class="banner">${escapeHtml(screen.message)}</div>` : ""}
      ${screen.phoneNumber ? `<div>${escapeHtml(screen.phoneNumber)}</div>` : ""}</div>`;
  }
  const apps = screen.apps.map((a) => `<div class="app"><div class="icon" style="background:${iconColor(a.identifier)}">${escapeHtml((a.name || "?")[0])}</div>${escapeHtml(a.name)}${a.managed ? " ⬢" : ""}</div>`).join("");
  const banners = (screen.banners || []).map((b) => `<div class="banner">${escapeHtml(b)}</div>`).join("");
  return `<div class="phone"><div>${new Date().toTimeString().slice(0, 5)}</div><div class="apps">${apps}</div>${banners}</div>`;
}
function escapeHtml(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }

async function refresh() {
  const { devices } = await api("/api/devices");
  farm.innerHTML = devices.map((d) => `
    <article class="device ${d.udid === detailUdid ? "selected-card" : ""}" data-udid="${d.udid}">
      <label><input type="checkbox" data-select="${d.udid}" ${selected.has(d.udid) ? "checked" : ""}> 選択</label>
      <span class="badge ${d.enrolled ? "enrolled" : ""}">${d.state}</span>
      ${d.ddmEnabled ? `<span class="badge">DDM</span>` : ""}
      <h3>${escapeHtml(d.deviceName)}</h3>
      <p class="meta">${escapeHtml(d.productName)} / iOS ${escapeHtml(d.osVersion)} / ${escapeHtml(d.serialNumber)}</p>
      <p class="meta">${d.udid}</p>
      ${renderScreen(d.screen)}
      <div class="actions">
        <button data-act="detail" data-udid="${d.udid}">詳細</button>
        <button data-act="enroll" data-udid="${d.udid}">スタブ登録</button>
        <button data-act="wake" data-udid="${d.udid}">接続</button>
        <button data-act="ddm" data-udid="${d.udid}">DDM同期</button>
        <button data-act="locktoggle" data-udid="${d.udid}">${d.lockState === "unlocked" ? "ロック" : "アンロック"}</button>
        <button data-act="unenroll" data-udid="${d.udid}">登録解除</button>
      </div>
    </article>`).join("") || `<p class="hint">デバイスがありません。「デバイス生成」またはデモボタンを押してください。</p>`;
  if (detailUdid) showDetail(detailUdid).catch(() => {});
}

async function showDetail(udid) {
  detailUdid = udid;
  const [{ device }, profiles, events, commands, ddmStatus] = await Promise.all([
    api(`/api/devices/${udid}`), api(`/api/devices/${udid}/profiles`),
    api(`/api/devices/${udid}/events?limit=30`), api(`/stub-mdm/api/commands?udid=${udid}`),
    api(`/stub-mdm/api/status?udid=${udid}`),
  ]);
  detail.innerHTML = `<h2>${escapeHtml(device.os.deviceName)}</h2>
    <p class="meta">${udid}<br>状態: ${device.state} / ロック: ${device.lockState} / 電源: ${device.power}<br>
    サーバー: ${escapeHtml(device.enrollment?.serverUrl ?? "—")}</p>
    <h3>配布設定（プロファイル/DDM宣言）</h3><pre>${escapeHtml(JSON.stringify(profiles, null, 2))}</pre>
    <h3>DDMステータス（スタブ受信）</h3><pre>${escapeHtml(JSON.stringify(ddmStatus.status, null, 2))}</pre>
    <h3>スタブのコマンドキュー</h3><pre>${escapeHtml(JSON.stringify(commands.commands.slice(0, 10), null, 2))}</pre>
    <h3>イベント</h3><pre>${events.events.map((e) => `${e.ts} ${e.kind} ${JSON.stringify(e.detail)}`).join("\n")}</pre>`;
}

async function queueStub(udids, command) {
  return post("/stub-mdm/api/commands", { udids, command });
}
async function enrollStub(udids) {
  for (const udid of udids) await post(`/api/devices/${udid}/enroll`, { stub: true });
}

farm.addEventListener("click", async (e) => {
  const sel = e.target.closest("[data-select]");
  if (sel) { sel.checked ? selected.add(sel.dataset.select) : selected.delete(sel.dataset.select); return; }
  const btn = e.target.closest("[data-act]");
  if (!btn) return;
  const udid = btn.dataset.udid;
  setStatus("実行中…");
  try {
    if (btn.dataset.act === "detail") await showDetail(udid);
    else if (btn.dataset.act === "enroll") await enrollStub([udid]);
    else if (btn.dataset.act === "wake") await post("/api/actions", { udids: [udid], action: { type: "wake" } });
    else if (btn.dataset.act === "ddm") await queueStub([udid], { requestType: "DeclarativeManagement", Data: "__TOKENS__" });
    else if (btn.dataset.act === "locktoggle") {
      const { device } = await api(`/api/devices/${udid}`);
      await post("/api/actions", { udids: [udid], action: { type: device.lockState === "unlocked" ? "lock" : "unlock" } });
    }
    else if (btn.dataset.act === "unenroll") await post("/api/actions", { udids: [udid], action: { type: "unenroll" } });
    setStatus("完了");
  } catch (err) { setStatus(`エラー: ${err.message}`); }
  refresh().catch(() => {});
});

document.getElementById("createBtn").onclick = async () => {
  await post("/api/devices", { count: Number(document.getElementById("createCount").value || 1) });
  refresh();
};
document.getElementById("refreshBtn").onclick = () => refresh();
document.getElementById("demoBtn").onclick = async () => {
  setStatus("デモ実行中…");
  try {
    const { devices } = await post("/api/devices", { count: Number(document.getElementById("createCount").value || 3) });
    const udids = devices.map((d) => d.udid);
    await enrollStub(udids);
    await queueStub(udids, { requestType: "DeviceInformation", Queries: ["UDID", "DeviceName", "OSVersion", "SerialNumber", "IsSupervised"] });
    await queueStub(udids, { requestType: "DeclarativeManagement", Data: "__TOKENS__" });
    setStatus("デモ完了（疑似APNs起床→Connect→DDM同期）");
  } catch (err) { setStatus(`エラー: ${err.message}`); }
  setTimeout(refresh, 800);
};
document.getElementById("selectAll").onchange = async (e) => {
  selected = e.target.checked ? new Set((await api("/api/devices")).devices.map((d) => d.udid)) : new Set();
  refresh();
};
document.querySelectorAll("[data-bulk]").forEach((btn) => btn.addEventListener("click", async () => {
  const udids = [...selected];
  if (!udids.length) { setStatus("デバイスを選択してください"); return; }
  setStatus("一括実行中…");
  try {
    switch (btn.dataset.bulk) {
      case "enroll-stub": await enrollStub(udids); break;
      case "wake": await post("/__sim/wake", { udids }); break;
      case "device-information": await queueStub(udids, { requestType: "DeviceInformation", Queries: ["UDID", "DeviceName", "OSVersion", "SerialNumber"] }); break;
      case "device-lock": await queueStub(udids, { requestType: "DeviceLock", Message: "Locked by console demo" }); break;
      case "ddm": await queueStub(udids, { requestType: "DeclarativeManagement", Data: "__TOKENS__" }); break;
      case "lock": await post("/api/actions", { udids, action: { type: "lock" } }); break;
      case "unlock": await post("/api/actions", { udids, action: { type: "unlock" } }); break;
      case "delete": await post("/api/devices/delete", { udids }); selected.clear(); break;
    }
    setStatus("一括完了");
  } catch (err) { setStatus(`エラー: ${err.message}`); }
  setTimeout(refresh, 600);
}));

refresh().catch((e) => setStatus(`初期化エラー: ${e.message}`));
const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/stream`);
ws.onmessage = () => refresh().catch(() => {});
setInterval(() => refresh().catch(() => {}), 15000);
