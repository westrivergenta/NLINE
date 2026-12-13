/* おうちトーク Service Worker v1.6
 * アプリを閉じていても届く通知（Web Push）を受け取って表示する。
 * 通知の中身は家族の合言葉で暗号化されているので、端末に保存した鍵で開く。
 *
 * 1.6 の変更点
 *   - 「アプリを見ている最中か」の判定を visibilityState から focused に変更。
 *     iPhoneなどで、閉じたはずのアプリが「表示中」と報告され、
 *     届いた通知をすぐ消してしまうことがあったため。
 *   - どこで失敗しても、通知だけは必ず出す（出さないと iPhone は登録を取り消す）。
 *   - 宛先が自動で更新されたとき、新しい宛先を端末内にも保存し、古い宛先を中継から外す。
 */
const APP = "ouchi-talk-v1";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));

/* ---- 端末内の保存場所（ページと共有） ---- */
function idb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open("ouchi-talk");
    r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains("kv")) r.result.createObjectStore("kv"); };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function idbGet(k) {
  const db = await idb();
  return new Promise((res, rej) => {
    const q = db.transaction("kv").objectStore("kv").get(k);
    q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error);
  });
}
async function idbSet(k, v) {
  const db = await idb();
  return new Promise((res, rej) => {
    const t = db.transaction("kv", "readwrite");
    t.objectStore("kv").put(v, k);
    t.oncomplete = () => res(); t.onerror = () => rej(t.error);
  });
}

async function openSealed(key, s) {
  const u = Uint8Array.from(atob(s), c => c.charCodeAt(0));
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: u.subarray(0, 12) }, key, u.subarray(12));
  return JSON.parse(new TextDecoder().decode(pt));
}

/* ---- 通知を受け取ったとき ---- */
self.addEventListener("push", e => e.waitUntil(onPush(e)));

async function onPush(e) {
  let title = "おうちトーク", body = "新しいメッセージがあります";
  try {
    const outer = e.data ? e.data.json() : null;
    const conf = await idbGet("push");
    if (outer && outer.p && conf && conf.key) {
      const m = await openSealed(conf.key, outer.p);
      if (m && m.app === APP) {
        title = String(m.n || "家族").slice(0, 16);
        body = m.t === "img" ? "写真が届きました"
             : m.t === "stamp" ? String(m.b || "スタンプ")
             : String(m.b || "").slice(0, 100);
      }
    }
  } catch { /* 開けなくても「新着あり」だけは知らせる */ }

  // アプリを本当に見ている最中か（focused が確実。visibilityState は iPhone で誤ることがある）
  let watching = false;
  try {
    const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    watching = wins.some(c => c.focused === true);
  } catch {}

  try {
    await self.registration.showNotification(title, {
      body,
      tag: "ouchi-talk",
      renotify: !watching,
      silent: watching,
      icon: "icon-192.png",
      badge: "icon-192.png",
      data: { url: self.registration.scope }
    });
  } catch {
    // オプションが原因で失敗したときの最後の手段
    await self.registration.showNotification(title, { body });
  }

  if (watching) {
    try {
      const ns = await self.registration.getNotifications({ tag: "ouchi-talk" });
      ns.forEach(n => n.close());
    } catch {}
  }
  try { if (!watching && self.navigator.setAppBadge) await self.navigator.setAppBadge(); } catch {}
}

/* ---- 通知をタップしたとき ---- */
self.addEventListener("notificationclick", e => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || self.registration.scope;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of wins) {
      if (c.url.startsWith(self.registration.scope) && "focus" in c) return c.focus();
    }
    return self.clients.openWindow(url);
  })());
});

/* ---- 通知の宛先が自動で更新されたとき ----
 * Chrome や iPhone ではこの合図がほとんど来ないので、
 * 本命はアプリ起動時の確認（index.html の ensurePush）。これは補助。 */
self.addEventListener("pushsubscriptionchange", e => {
  e.waitUntil((async () => {
    const conf = await idbGet("push");
    if (!conf || !conf.url || !conf.vapid || !conf.room || !conf.dev) return;
    const sub = e.newSubscription || await self.registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: conf.vapid
    });
    await fetch(conf.url + "/subscribe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ room: conf.room, dev: conf.dev, sub: sub.toJSON() })
    });
    const old = e.oldSubscription && e.oldSubscription.endpoint;
    if (old && old !== sub.endpoint) {
      fetch(conf.url + "/unsubscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ room: conf.room, endpoint: old })
      }).catch(() => {});
    }
    await idbSet("push", { ...conf, endpoint: sub.endpoint });
  })());
});
