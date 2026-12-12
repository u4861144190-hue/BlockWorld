const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const clients = new Map();
const players = new Map();
let nextId = 1;

function encodeFrame(text) {
  const payload = Buffer.from(text, "utf8");
  const len = payload.length;
  let header;

  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x81; // FIN + text frame
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  return Buffer.concat([header, payload]);
}

function decodeFrames(buffer) {
  const frames = [];
  let offset = 0;

  while (offset + 2 <= buffer.length) {
    const b0 = buffer[offset];
    const b1 = buffer[offset + 1];
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let payloadLen = b1 & 0x7f;
    let pos = offset + 2;

    if (payloadLen === 126) {
      if (pos + 2 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(pos);
      pos += 2;
    } else if (payloadLen === 127) {
      if (pos + 8 > buffer.length) break;
      payloadLen = Number(buffer.readBigUInt64BE(pos));
      pos += 8;
    }

    const maskLen = masked ? 4 : 0;
    if (pos + maskLen + payloadLen > buffer.length) break;

    let mask = null;
    if (masked) {
      mask = buffer.subarray(pos, pos + 4);
      pos += 4;
    }

    const rawData = Buffer.from(buffer.subarray(pos, pos + payloadLen));
    if (masked && mask) {
      for (let i = 0; i < rawData.length; i++) {
        rawData[i] ^= mask[i % 4];
      }
    }

    frames.push({ opcode, data: rawData });
    offset = pos + payloadLen;
  }

  return { frames, rest: buffer.subarray(offset) };
}

function sendTo(id, obj) {
  const socket = clients.get(id);
  if (socket && !socket.destroyed) {
    socket.write(encodeFrame(JSON.stringify(obj)));
  }
}

function broadcast(obj, excludeId = null) {
  const encoded = encodeFrame(JSON.stringify(obj));
  for (const [id, socket] of clients.entries()) {
    if (id !== excludeId && !socket.destroyed) {
      socket.write(encoded);
    }
  }
}

const server = http.createServer((req, res) => {
  const cleanUrl = (req.url || "/").split("?")[0];
  const filePath = path.join(
    __dirname,
    cleanUrl === "/" ? "index.html" : cleanUrl
  );

  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        "<h1>BlockWorld сервер работает!</h1><p>Положи сюда файл <b>index.html</b> с игрой.</p>"
      );
      return;
    }

    const ext = path.extname(filePath);
    const mimeTypes = {
      ".html": "text/html; charset=utf-8",
      ".js": "application/javascript; charset=utf-8",
      ".css": "text/css; charset=utf-8",
    };

    res.writeHead(200, {
      "Content-Type": mimeTypes[ext] || "application/octet-stream",
    });
    res.end(content);
  });
});

server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  if (!key) {
    socket.destroy();
    return;
  }

  const acceptKey = crypto
    .createHash("sha1")
    .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
    .digest("base64");

  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${acceptKey}`,
      "\r\n",
    ].join("\r\n")
  );

  const id = String(nextId++);
  const player = { id, x: 0, y: 0, z: 0, name: `Player_${id}` };
  clients.set(id, socket);
  players.set(id, player);

  sendTo(id, {
    type: "init",
    id,
    players: Array.from(players.values()),
  });
  broadcast({ type: "join", player }, id);

  let buf = Buffer.alloc(0);

  socket.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    const { frames, rest } = decodeFrames(buf);
    buf = rest;

    for (const frame of frames) {
      if (frame.opcode === 0x8) {
        socket.end();
        return;
      }
      if (frame.opcode === 0x9) {
        socket.write(Buffer.from([0x8a, 0x00])); // pong
        continue;
      }
      if (frame.opcode === 0x1) {
        try {
          const msg = JSON.parse(frame.data.toString("utf8"));
          if (msg.type === "move" && players.has(id)) {
            const p = players.get(id);
            if (typeof msg.x === "number") p.x = msg.x;
            if (typeof msg.y === "number") p.y = msg.y;
            if (typeof msg.z === "number") p.z = msg.z;
            if (msg.name) p.name = String(msg.name).slice(0, 20);
            broadcast({ type: "move", player: p }, id);
          }
        } catch (e) {}
      }
    }
  });

  const cleanup = () => {
    if (clients.has(id)) {
      clients.delete(id);
      players.delete(id);
      broadcast({ type: "leave", id });
    }
  };

  socket.on("close", cleanup);
  socket.on("error", cleanup);
});

server.listen(PORT, () => {
  console.log(`BlockWorld запущен на порту ${PORT}`);
  console.log("Для остановки нажми Ctrl + C");
});