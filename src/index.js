import { DurableObject } from "cloudflare:workers";

// ⚠️ 1. API 地址（别带斜杠）
const CLOUD_MAIL_API = "https://mail.yuhang.dpdns.org/api/login";
// ⚠️ 2. 注册跳转地址
const CLOUD_MAIL_REGISTER_URL = "https://mail.yuhang.dpdns.org";
// ⚠️ 3. 强制要求的邮箱后缀
const ALLOWED_DOMAIN = "@yuhang.dpdns.org";
// ⚠️ 4. Cloud Mail 基础地址
const CLOUD_MAIL_BASE = "https://mail.yuhang.dpdns.org";

// ⚠️ 5. 允许上传的文件类型
const ALLOWED_MIME_TYPES = {
  "image/webp": "webp",
  "application/pdf": "pdf",
  "image/png": "png",
  "image/jpeg": "jpg",
};

// ⚠️ 6. 单文件大小上限（字节），10MB
const MAX_FILE_SIZE = 100 * 1024 * 1024;

// ⚠️ 7. D1 分片大小：900KB（D1 单值上限 2MB，留余量）
const CHUNK_SIZE = 900 * 1024;

// ⚠️ 8. 所有人离线后的清理宽限时间（毫秒）
const CLEAN_DELAY_MS = 10 * 1000;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function extractToken(obj) {
  if (!obj || typeof obj !== "object") return null;
  const candidates = [
    obj.token,
    obj.access_token,
    obj.data?.token,
    obj.data?.access_token,
    obj.result?.token,
  ];
  for (const t of candidates) {
    if (typeof t === "string" && t.length >= 10) return t;
  }
  return null;
}

async function verifyCloudMailToken(token) {
  try {
    const res = await fetch(`${CLOUD_MAIL_BASE}/api/account/list`, {
      headers: { Authorization: token },
    });
    if (!res.ok) return false;
    let body;
    try {
      body = await res.json();
    } catch {
      return false;
    }
    return body && body.code === 200;
  } catch {
    return false;
  }
}

// ========== D1 文件存取 ==========

async function putFile(db, fileId, arrayBuffer, fileName, contentType) {
  const totalSize = arrayBuffer.byteLength;
  const chunkCount = Math.max(1, Math.ceil(totalSize / CHUNK_SIZE));
  const now = Date.now();

  await db
    .prepare(
      "INSERT INTO files (id, file_name, content_type, size, chunk_count, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    )
    .bind(fileId, fileName, contentType, totalSize, chunkCount, now)
    .run();

  for (let i = 0; i < chunkCount; i++) {
    const start = i * CHUNK_SIZE;
    const end = Math.min(start + CHUNK_SIZE, totalSize);
    const bytes = new Uint8Array(arrayBuffer.slice(start, end));

    await db
      .prepare(
        "INSERT INTO file_chunks (file_id, chunk_index, data) VALUES (?, ?, ?)"
      )
      .bind(fileId, i, bytes)
      .run();
  }

  return { fileId, fileName, contentType, size: totalSize, chunkCount };
}

async function getFile(db, fileId) {
  const meta = await db
    .prepare(
      "SELECT id, file_name, content_type, size, chunk_count FROM files WHERE id = ?"
    )
    .bind(fileId)
    .first();

  if (!meta) return null;

  const chunks = await db
    .prepare(
      "SELECT chunk_index, data FROM file_chunks WHERE file_id = ? ORDER BY chunk_index ASC"
    )
    .bind(fileId)
    .all();

  if (!chunks.results || chunks.results.length === 0) return null;

  const buffers = chunks.results.map((row) => {
    const d = row.data;
    if (d instanceof ArrayBuffer) return new Uint8Array(d);
    if (d instanceof Uint8Array) return d;
    if (Array.isArray(d)) return new Uint8Array(d);
    if (typeof d === "string") {
      const bin = atob(d);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      return arr;
    }
    return new Uint8Array(0);
  });

  const totalLen = buffers.reduce((sum, b) => sum + b.byteLength, 0);
  const merged = new Uint8Array(totalLen);
  let offset = 0;
  for (const b of buffers) {
    merged.set(b, offset);
    offset += b.byteLength;
  }

  return { meta, bytes: merged };
}

export class ChatRoom extends DurableObject {
  async fetch(request) {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected WebSocket", { status: 426 });
    }

    const email = request.headers.get("x-user-email");
    if (!email) return new Response("Unauthorized", { status: 401 });

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ email, lastMsgTime: 0 });

    // 有人上线，取消待执行的清理
    await this.ctx.storage.deleteAlarm();

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    const session = ws.deserializeAttachment();
    if (!session) return;

    const now = Date.now();
    if (now - session.lastMsgTime < 500) return;
    session.lastMsgTime = now;
    ws.serializeAttachment(session);

    if (typeof message !== "string") return;

    let parsed;
    try {
      parsed = JSON.parse(message);
    } catch {
      parsed = null;
    }

    let payload;

    if (parsed && parsed.type === "file") {
      payload = JSON.stringify({
        type: "file",
        name: session.email.split("@")[0],
        email: session.email,
        fileId: parsed.fileId,
        fileName: parsed.fileName,
        fileType: parsed.fileType,
        fileSize: parsed.fileSize,
        ts: now,
      });
    } else {
      const text = message.slice(0, 500);
      if (!text.trim()) return;
      payload = JSON.stringify({
        type: "text",
        name: session.email.split("@")[0],
        email: session.email,
        text,
        ts: now,
      });
    }

    const allSockets = this.ctx.getWebSockets();
    for (const conn of allSockets) {
      if (conn.readyState === 1) {
        try {
          conn.send(payload);
        } catch {}
      }
    }
  }

  async webSocketClose(ws, code, reason, wasClean) {
    await this.checkAndScheduleCleanup();
  }

  async webSocketError(ws) {
    await this.checkAndScheduleCleanup();
  }

  async checkAndScheduleCleanup() {
    const sockets = this.ctx.getWebSockets().filter((s) => s.readyState === 1);
    if (sockets.length === 0) {
      await this.ctx.storage.setAlarm(Date.now() + CLEAN_DELAY_MS);
    } else {
      await this.ctx.storage.deleteAlarm();
    }
  }

  async alarm() {
    const sockets = this.ctx.getWebSockets().filter((s) => s.readyState === 1);
    if (sockets.length > 0) return;

    const db = this.env.FILES_DB;
    if (!db) return;

    try {
      await db.prepare("DELETE FROM file_chunks").run();
      await db.prepare("DELETE FROM files").run();
      console.log("房间无人，已清理所有文件");
    } catch (err) {
      console.log("清理失败：", err.message);
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // ========== 登录验证 ==========
    if (url.pathname === "/api/verify" && request.method === "POST") {
      try {
        const body = await request.json();
        const email = body.email;
        const password = body.password;

        if (
          !email ||
          !password ||
          !email.toLowerCase().endsWith(ALLOWED_DOMAIN.toLowerCase())
        ) {
          return json(
            { success: false, msg: `请使用 ${ALLOWED_DOMAIN} 结尾的邮箱登录` },
            400
          );
        }

        const mailRes = await fetch(CLOUD_MAIL_API, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email, password }),
        });

        const rawText = await mailRes.text();
        let mailData = {};
        try {
          mailData = JSON.parse(rawText);
        } catch {
          mailData = {};
        }

        const token = extractToken(mailData);
        const bizOk = mailData?.code === 200;

        if (mailRes.ok && token && bizOk) {
          return json({ success: true, token, email: email.toLowerCase() });
        } else {
          const bizMsg = mailData?.message || mailData?.msg || "账号或密码错误";
          return json({ success: false, msg: bizMsg }, 401);
        }
      } catch {
        return json({ success: false, msg: "验证服务器异常" }, 500);
      }
    }

    // ========== token 探测 ==========
    if (url.pathname === "/api/check-token" && request.method === "POST") {
      try {
        const body = await request.json();
        const token = body.token;
        if (!token || typeof token !== "string") {
          return json({ valid: false }, 401);
        }
        const ok = await verifyCloudMailToken(token);
        return ok ? json({ valid: true }) : json({ valid: false }, 401);
      } catch {
        return json({ valid: false }, 400);
      }
    }

    // ========== 文件上传（D1） ==========
    if (url.pathname === "/api/upload" && request.method === "POST") {
      try {
        const token = request.headers.get("x-auth-token");
        const email = request.headers.get("x-user-email");

        if (!token || !email) {
          return json({ success: false, msg: "缺少认证信息" }, 401);
        }

        if (!email.toLowerCase().endsWith(ALLOWED_DOMAIN.toLowerCase())) {
          return json(
            { success: false, msg: `仅支持 ${ALLOWED_DOMAIN} 结尾的邮箱` },
            400
          );
        }

        const isValid = await verifyCloudMailToken(token);
        if (!isValid) {
          return json({ success: false, msg: "登录已过期，请重新登录" }, 401);
        }

        if (!env.FILES_DB) {
          return json(
            { success: false, msg: "未绑定 D1 数据库（binding: FILES_DB）" },
            500
          );
        }

        const formData = await request.formData();
        const file = formData.get("file");

        if (!file || !(file instanceof File)) {
          return json({ success: false, msg: "未找到上传文件" }, 400);
        }

        if (file.size > MAX_FILE_SIZE) {
          return json(
            {
              success: false,
              msg: `文件超过 ${MAX_FILE_SIZE / 1024 / 1024}MB 限制`,
            },
            413
          );
        }

        const ext = ALLOWED_MIME_TYPES[file.type];
        if (!ext) {
          return json(
            { success: false, msg: "仅支持 WebP、PDF、PNG、JPG 文件" },
            400
          );
        }

        const fileId = crypto.randomUUID() + "." + ext;
        const arrayBuffer = await file.arrayBuffer();

        await putFile(
          env.FILES_DB,
          fileId,
          arrayBuffer,
          file.name || `file.${ext}`,
          file.type
        );

        return json({
          success: true,
          fileId,
          fileName: file.name || `file.${ext}`,
          fileType: file.type,
          fileSize: file.size,
        });
      } catch (err) {
        return json({ success: false, msg: "上传失败：" + err.message }, 500);
      }
    }

    // ========== 文件下载/预览（D1） ==========
    if (url.pathname.startsWith("/api/file/") && request.method === "GET") {
      try {
        if (!env.FILES_DB) {
          return new Response("未绑定 D1 数据库（binding: FILES_DB）", {
            status: 500,
          });
        }

        const fileId = decodeURIComponent(
          url.pathname.slice("/api/file/".length)
        );
        if (!fileId || fileId.includes("/") || fileId.includes("..")) {
          return new Response("非法文件 ID", { status: 400 });
        }

        const result = await getFile(env.FILES_DB, fileId);
        if (!result) return new Response("文件不存在", { status: 404 });

        const { meta, bytes } = result;
        const headers = new Headers();
        headers.set(
          "Content-Type",
          meta.content_type || "application/octet-stream"
        );
        headers.set("Cache-Control", "public, max-age=31536000, immutable");
        headers.set("Content-Disposition", "inline");
        headers.set("X-Content-Type-Options", "nosniff");

        return new Response(bytes, { headers });
      } catch (err) {
        return new Response("下载失败：" + err.message, { status: 500 });
      }
    }

    // ========== WebSocket 鉴权 ==========
    if (request.headers.get("Upgrade") === "websocket") {
      const token = url.searchParams.get("token");
      const email = url.searchParams.get("email");

      if (!token || !email) {
        return new Response("缺少认证信息", { status: 401 });
      }

      if (!email.toLowerCase().endsWith(ALLOWED_DOMAIN.toLowerCase())) {
        return new Response(`仅支持 ${ALLOWED_DOMAIN} 结尾的邮箱`, {
          status: 400,
        });
      }

      const isValid = await verifyCloudMailToken(token);
      if (!isValid) {
        return new Response("登录已过期，请重新登录", { status: 401 });
      }

      const newHeaders = new Headers(request.headers);
      newHeaders.set("x-user-email", email);

      const newRequest = new Request(request.url, {
        method: request.method,
        headers: newHeaders,
      });

      const stub = env.CHAT_ROOM.getByName("global-room");
      return stub.fetch(newRequest);
    }

    // ========== 前端页面 ==========
    if (request.method === "GET" && !url.pathname.startsWith("/api/")) {
      const html = `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>聊天室</title>
          <style>
            body { font-family: sans-serif; background: #121212; color: #fff; display: flex; flex-direction: column; height: 100vh; margin: 0; }
            #login-box { padding: 20px; max-width: 300px; margin: 50px auto; background: #1e1e1e; border-radius: 8px; }
            input { width: 100%; box-sizing: border-box; padding: 10px; margin-bottom: 10px; border: none; border-radius: 4px; background: #2a2a2a; color: #fff; }
            button { width: 100%; padding: 10px; background: #3b82f6; color: white; border: none; border-radius: 4px; cursor: pointer; }
            #error-msg { color: #ef4444; font-size: 14px; margin-bottom: 10px; display: none; word-break: break-all; }
            #chat-container { display: none; flex-direction: column; height: 100vh; }
            #messages { flex: 1; overflow-y: auto; padding: 10px; }
            .msg { margin-bottom: 8px; padding: 8px; background: #1e1e1e; border-radius: 6px; }
            .msg .name { color: #3b82f6; font-weight: bold; margin-right: 6px; }
            .msg img { max-width: 240px; max-height: 240px; border-radius: 6px; display: block; margin-top: 4px; cursor: zoom-in; }
            .msg .file-link { color: #3b82f6; text-decoration: underline; word-break: break-all; }
            .msg .pdf-preview { width: 100%; max-width: 480px; height: 260px; border: 1px solid #333; border-radius: 6px; margin-top: 4px; background: #fff; }
            #input-area { display: flex; padding: 10px; border-top: 1px solid #333; align-items: center; }
            #chat-input { flex: 1; margin-bottom: 0; }
            #send-btn { width: auto; margin-left: 10px; padding: 10px 15px; }
            #file-btn { width: auto; margin-left: 10px; padding: 10px 12px; background: #6366f1; }
            #file-input { display: none; }
            #conn-status { font-size: 12px; }
            #upload-status { font-size: 12px; color: #f59e0b; margin-left: 8px; }

            #preview-overlay { display: none; position: fixed; inset: 0; background: rgba(0,0,0,0.92); z-index: 9999; align-items: center; justify-content: center; padding: 20px; box-sizing: border-box; }
            #preview-overlay.show { display: flex; }
            #preview-content { max-width: 100%; max-height: 100%; display: flex; align-items: center; justify-content: center; }
            #preview-content img { max-width: 100%; max-height: 100%; object-fit: contain; border-radius: 6px; background: #000; }
            #preview-content iframe { width: 90vw; height: 90vh; border: none; border-radius: 6px; background: #fff; }
            #preview-close { position: fixed; top: 16px; right: 20px; background: rgba(255,255,255,0.15); color: #fff; border: none; border-radius: 50%; width: 40px; height: 40px; font-size: 22px; line-height: 40px; cursor: pointer; z-index: 10000; padding: 0; }
            #preview-close:hover { background: rgba(255,255,255,0.3); }
            #preview-toolbar { position: fixed; bottom: 16px; left: 50%; transform: translateX(-50%); display: flex; gap: 10px; z-index: 10000; }
            #preview-toolbar a, #preview-toolbar button { background: rgba(255,255,255,0.15); color: #fff; border: none; border-radius: 6px; padding: 8px 16px; font-size: 14px; cursor: pointer; text-decoration: none; }
            #preview-toolbar a:hover, #preview-toolbar button:hover { background: rgba(255,255,255,0.3); }
          </style>
        </head>
        <body>
          <div id="login-box">
            <h3 style="margin-top:0;">登录聊天室</h3>
            <div id="error-msg"></div>
            <input type="email" id="email" placeholder="Cloud Mail 邮箱" autocomplete="off">
            <input type="password" id="password" placeholder="密码">
            <button onclick="verifyLogin()">验证并进入</button>
            <div style="text-align: center; margin-top: 15px; font-size: 13px; color: #9ca3af;">
              第一次使用？<a href="${CLOUD_MAIL_REGISTER_URL}" target="_blank" style="color: #3b82f6; text-decoration: none;">注册</a>
            </div>
          </div>

          <div id="chat-container">
            <div style="display: flex; justify-content: space-between; align-items: center; padding: 10px; background: #1e1e1e; border-bottom: 1px solid #333;">
              <div style="display:flex; align-items:center; gap:10px;">
                <span style="font-weight: bold; color: #3b82f6;">在线聊天室</span>
                <span id="conn-status" style="color:#9ca3af;">已连接</span>
                <span id="upload-status"></span>
              </div>
              <button onclick="logout()" style="width: auto; padding: 5px 10px; background: #ef4444; font-size: 13px;">退出登录</button>
            </div>
            <div id="messages"></div>
            <div id="input-area">
              <input id="chat-input" placeholder="输入消息..." autocomplete="off">
              <button id="file-btn" onclick="document.getElementById('file-input').click()">📎</button>
              <input type="file" id="file-input" accept="image/webp,application/pdf,image/png,image/jpeg" onchange="handleFileSelect(event)">
              <button id="send-btn" onclick="sendMsg()">发送</button>
            </div>
          </div>

          <div id="preview-overlay">
            <button id="preview-close" onclick="closePreview()">✕</button>
            <div id="preview-content"></div>
            <div id="preview-toolbar">
              <a id="preview-download" href="#" download>下载原文件</a>
              <a id="preview-open" href="#" target="_blank">新窗口打开</a>
            </div>
          </div>

          <script>
            let ws = null;
            let reconnectAttempts = 0;
            let reconnectTimer = null;
            let manualClose = false;
            const MAX_RECONNECT_DELAY = 30000;

            window.onload = () => {
              const savedToken = localStorage.getItem('chat_token');
              const savedEmail = localStorage.getItem('chat_email');
              if (savedToken && savedEmail) goToChat(savedEmail, savedToken);
            };

            function logout() {
              manualClose = true;
              if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
              if (ws) { try { ws.close(1000, "logout"); } catch {} }
              localStorage.removeItem('chat_token');
              localStorage.removeItem('chat_email');
              location.reload();
            }

            function setStatus(text, color) {
              const el = document.getElementById('conn-status');
              if (!el) return;
              el.textContent = text;
              el.style.color = color || '#9ca3af';
            }

            function setUploadStatus(text) {
              const el = document.getElementById('upload-status');
              if (el) el.textContent = text;
            }

            async function verifyLogin() {
              const email = document.getElementById('email').value;
              const password = document.getElementById('password').value;
              const errorMsg = document.getElementById('error-msg');
              const btn = document.querySelector('#login-box button');

              if (!email || !password) {
                errorMsg.textContent = "请输入账号密码";
                errorMsg.style.display = 'block';
                return;
              }

              errorMsg.style.display = 'none';
              btn.textContent = '验证中...';

              try {
                const res = await fetch('/api/verify', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ email, password })
                });
                const data = await res.json();

                if (data.success) {
                  localStorage.setItem('chat_token', data.token);
                  localStorage.setItem('chat_email', data.email);
                  goToChat(data.email, data.token);
                } else {
                  errorMsg.textContent = data.msg || "验证失败";
                  errorMsg.style.display = 'block';
                  btn.textContent = '验证并进入';
                }
              } catch {
                errorMsg.textContent = "网络错误，请重试";
                errorMsg.style.display = 'block';
                btn.textContent = '验证并进入';
              }
            }

            function goToChat(email, token) {
              document.getElementById('login-box').style.display = 'none';
              document.getElementById('chat-container').style.display = 'flex';
              window.myEmail = email;
              window.myToken = token;
              manualClose = false;
              reconnectAttempts = 0;
              connect();
            }

            function connect() {
              if (manualClose) return;
              if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }

              const wsUrl = (location.protocol === 'https:' ? 'wss://' : 'ws://')
                + location.host
                + '?token=' + encodeURIComponent(window.myToken)
                + '&email=' + encodeURIComponent(window.myEmail);

              ws = new WebSocket(wsUrl);
              const messages = document.getElementById('messages');

              ws.onopen = () => {
                reconnectAttempts = 0;
                setStatus("已连接", "#22c55e");
              };

              ws.onmessage = (e) => {
                let data;
                try { data = JSON.parse(e.data); } catch { data = { type: "text", text: e.data, name: '' }; }

                const d = document.createElement('div');
                d.className = 'msg';

                if (data.name) {
                  const n = document.createElement('span');
                  n.className = 'name';
                  n.textContent = data.name + ':';
                  d.appendChild(n);
                }

                if (data.type === "file") {
                  const isImage = data.fileType && data.fileType.startsWith("image/");
                  const isPdf = data.fileType === "application/pdf";
                  const fileUrl = '/api/file/' + encodeURIComponent(data.fileId);

                  if (isImage) {
                    const img = document.createElement('img');
                    img.src = fileUrl;
                    img.alt = data.fileName || '图片';
                    img.loading = 'lazy';
                    img.onclick = () => openPreview('image', fileUrl, data.fileName);
                    d.appendChild(img);
                  } else if (isPdf) {
                    const iframe = document.createElement('iframe');
                    iframe.className = 'pdf-preview';
                    iframe.src = fileUrl;
                    iframe.title = data.fileName || 'PDF';
                    d.appendChild(iframe);
                    const a = document.createElement('a');
                    a.className = 'file-link';
                    a.href = '#';
                    a.textContent = '🔍 全屏预览 / 下载';
                    a.onclick = (ev) => { ev.preventDefault(); openPreview('pdf', fileUrl, data.fileName); };
                    d.appendChild(a);
                  } else {
                    const a = document.createElement('a');
                    a.className = 'file-link';
                    a.href = fileUrl;
                    a.target = '_blank';
                    a.textContent = '📄 ' + (data.fileName || '文件');
                    d.appendChild(a);
                  }
                } else {
                  const t = document.createElement('span');
                  t.textContent = data.text;
                  d.appendChild(t);
                }

                messages.appendChild(d);
                messages.scrollTop = messages.scrollHeight;
              };

              ws.onclose = async (e) => {
                if (manualClose) return;
                if (e.code === 1000) return;

                setStatus("连接断开，检查登录状态...", "#f59e0b");
                const stillValid = await probeToken(window.myToken);
                if (!stillValid) {
                  alert("登录已过期，请重新登录");
                  logout();
                  return;
                }
                scheduleReconnect();
              };

              ws.onerror = () => {};
            }

            function scheduleReconnect() {
              if (manualClose) return;
              reconnectAttempts++;
              const delay = Math.min(1000 * Math.pow(2, reconnectAttempts - 1), MAX_RECONNECT_DELAY);
              setStatus(\`连接断开，\${Math.round(delay / 1000)} 秒后重连（第 \${reconnectAttempts} 次）\`, "#f59e0b");
              reconnectTimer = setTimeout(() => {
                if (!manualClose) connect();
              }, delay);
            }

            async function probeToken(token) {
              try {
                const res = await fetch('/api/check-token', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ token }),
                });
                const data = await res.json();
                return res.ok && data.valid === true;
              } catch {
                return true;
              }
            }

            function sendMsg() {
              const input = document.getElementById('chat-input');
              if (input.value.trim() && ws && ws.readyState === WebSocket.OPEN) {
                ws.send(input.value);
                input.value = '';
              }
            }

            async function handleFileSelect(e) {
              const file = e.target.files[0];
              e.target.value = '';
              if (!file) return;

              setUploadStatus("上传中...");

              const formData = new FormData();
              formData.append("file", file);

              try {
                const res = await fetch('/api/upload', {
                  method: 'POST',
                  headers: {
                    'x-auth-token': window.myToken,
                    'x-user-email': window.myEmail,
                  },
                  body: formData,
                });
                const data = await res.json();

                if (!data.success) {
                  setUploadStatus("");
                  alert(data.msg || "上传失败");
                  return;
                }

                setUploadStatus("");

                if (ws && ws.readyState === WebSocket.OPEN) {
                  ws.send(JSON.stringify({
                    type: "file",
                    fileId: data.fileId,
                    fileName: data.fileName,
                    fileType: data.fileType,
                    fileSize: data.fileSize,
                  }));
                } else {
                  alert("连接已断开，无法发送文件");
                }
              } catch {
                setUploadStatus("");
                alert("上传失败：网络错误");
              }
            }

            function openPreview(kind, url, fileName) {
              const overlay = document.getElementById('preview-overlay');
              const content = document.getElementById('preview-content');
              content.innerHTML = '';

              if (kind === 'image') {
                const img = document.createElement('img');
                img.src = url;
                img.alt = fileName || '图片';
                content.appendChild(img);
              } else if (kind === 'pdf') {
                const iframe = document.createElement('iframe');
                iframe.src = url;
                iframe.title = fileName || 'PDF';
                content.appendChild(iframe);
              }

              document.getElementById('preview-download').href = url;
              document.getElementById('preview-download').setAttribute('download', fileName || '');
              document.getElementById('preview-open').href = url;

              overlay.classList.add('show');
            }

            function closePreview() {
              const overlay = document.getElementById('preview-overlay');
              overlay.classList.remove('show');
              document.getElementById('preview-content').innerHTML = '';
            }

            document.addEventListener('keydown', (e) => {
              if (e.key === 'Escape') closePreview();
            });

            document.getElementById('preview-overlay').addEventListener('click', (e) => {
              if (e.target.id === 'preview-overlay') closePreview();
            });

            document.getElementById('chat-input').addEventListener("keypress", (e) => {
              if (e.key === "Enter") sendMsg();
            });
          </script>
        </body>
        </html>
      `;
      return new Response(html, {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    return new Response("Not Found", { status: 404 });
  },
};