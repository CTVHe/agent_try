const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const config = require('./config');
const { chat } = require('./agent');

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));

app.use(express.static(path.join(__dirname, 'public')));

const CHATS_DIR = path.join(__dirname, 'chats');
if (!fs.existsSync(CHATS_DIR)) fs.mkdirSync(CHATS_DIR, { recursive: true });

// 路径安全检查（跨平台，用 path.relative 代替字符串比较）
function safePath(projectDir, filePath) {
  const base = path.resolve(projectDir);
  const full = path.resolve(base, filePath);
  const rel = path.relative(base, full);
  // rel 以 .. 开头说明在 base 外面
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return full;
}

// ==================== 配置 API ====================

app.get('/api/config', (req, res) => {
  const c = config.get();
  res.json({ hasKey: !!c.apiKey, apiBase: c.apiBase, model: c.model, projectDir: c.projectDir });
});

app.post('/api/config', (req, res) => {
  config.update(req.body);
  res.json({ success: true });
});

// ==================== 聊天 API（SSE 流式） ====================

app.post('/api/chat', async (req, res) => {
  const { messages } = req.body;
  const cfg = config.get();
  if (!cfg.apiKey) return res.status(400).json({ error: '请先在设置中配置 API Key' });

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive'
  });

  const send = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  try {
    const result = await chat(
      cfg, messages,
      (token) => send('token', { content: token }),
      (name, args) => send('tool_start', { name, args }),
      (name, result, tokenInfo) => send('tool_end', { name, result, tokens: tokenInfo })
    );
    send('done', { content: result.content, iterations: result.iterations });
  } catch (err) {
    send('error', { message: err.message });
  }
  res.end();
});

// ==================== 文件树 API（递归 + 懒加载） ====================

function buildTree(dirPath, projectDir, depth = 0, maxDepth = 1) {
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    return entries
      .filter(e => !e.name.startsWith('.'))
      .map(e => {
        const fullPath = path.join(dirPath, e.name);
        const relPath = path.relative(projectDir, fullPath).replace(/\\/g, '/');
        const isDir = e.isDirectory();
        const item = { name: e.name, type: isDir ? 'directory' : 'file', path: relPath };
        if (!isDir) {
          try {
            const stat = fs.statSync(fullPath);
            item.size = stat.size;
            item.mtime = stat.mtime.toISOString();
          } catch (e) {}
        }
        if (isDir && depth < maxDepth) {
          item.children = buildTree(fullPath, projectDir, depth + 1, maxDepth);
          item.loaded = true;
        } else if (isDir) {
          item.children = [];
          item.loaded = false;
        }
        return item;
      })
      .sort((a, b) => {
        if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
  } catch (e) {
    return [];
  }
}

app.get('/api/files', (req, res) => {
  const cfg = config.get();
  const subPath = req.query.path || '';
  const targetDir = subPath ? safePath(cfg.projectDir, subPath) : path.resolve(cfg.projectDir);
  if (!targetDir) return res.status(403).json({ error: '禁止访问' });
  if (!fs.existsSync(targetDir)) return res.status(404).json({ error: '目录不存在' });

  const items = buildTree(targetDir, cfg.projectDir, 0, 0);
  res.json({ path: subPath || '.', items });
});

// 获取单个目录的子项（懒加载）
app.get('/api/files/children', (req, res) => {
  const cfg = config.get();
  const subPath = req.query.path;
  if (!subPath) return res.status(400).json({ error: '缺少 path' });

  const targetDir = safePath(cfg.projectDir, subPath);
  if (!targetDir) return res.status(403).json({ error: '禁止访问' });
  if (!fs.existsSync(targetDir)) return res.status(404).json({ error: '目录不存在' });

  const items = buildTree(targetDir, cfg.projectDir, 0, 0);
  res.json({ path: subPath, items });
});

// 文件内容预览
app.get('/api/files/preview', (req, res) => {
  const cfg = config.get();
  const filePath = req.query.path;
  if (!filePath) return res.status(400).json({ error: '缺少 path' });

  const fullPath = safePath(cfg.projectDir, filePath);
  if (!fullPath) {
    console.error('[preview] 禁止访问:', { filePath, projectDir: cfg.projectDir });
    return res.status(403).json({ error: '禁止访问', path: filePath });
  }
  console.log('[preview]', { filePath, projectDir: cfg.projectDir, fullPath });
  if (!fs.existsSync(fullPath)) {
    console.error('[preview] 不存在:', fullPath);
    return res.status(404).json({ error: '文件不存在: ' + filePath });
  }

  const stat = fs.statSync(fullPath);
  if (stat.isDirectory()) return res.status(400).json({ error: '是目录不是文件' });
  if (stat.size > 2 * 1024 * 1024) return res.status(400).json({ error: '文件过大（>2MB），请用命令查看' });

  try {
    const content = fs.readFileSync(fullPath, 'utf-8');
    const ext = path.extname(filePath).slice(1).toLowerCase();
    res.json({ path: filePath, content, size: stat.size, mtime: stat.mtime.toISOString(), ext, lines: content.split('\n').length });
  } catch (e) {
    res.json({ path: filePath, content: '[二进制文件，无法预览]', size: stat.size, mtime: stat.mtime.toISOString(), binary: true });
  }
});

// 下载单个文件
app.get('/api/files/download', (req, res) => {
  const cfg = config.get();
  const filePath = req.query.path;
  if (!filePath) return res.status(400).json({ error: '缺少 path' });

  const fullPath = safePath(cfg.projectDir, filePath);
  if (!fullPath) return res.status(403).json({ error: '禁止访问' });
  if (!fs.existsSync(fullPath)) return res.status(404).json({ error: '文件不存在' });

  res.download(fullPath);
});

// 下载目录（zip）
app.get('/api/files/download-dir', (req, res) => {
  const cfg = config.get();
  const dirPath = req.query.path || '.';
  const fullPath = safePath(cfg.projectDir, dirPath);
  if (!fullPath) return res.status(403).json({ error: '禁止访问' });
  if (!fs.existsSync(fullPath)) return res.status(404).json({ error: '目录不存在' });

  const dirName = path.basename(fullPath) || 'project';

  try {
    const AdmZip = require('adm-zip');
    const zip = new AdmZip();
    zip.addLocalFolder(fullPath, dirName);
    const zipBuffer = zip.toBuffer();
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${dirName}.zip"`);
    res.setHeader('Content-Length', zipBuffer.length);
    res.send(zipBuffer);
  } catch (e) {
    res.status(500).json({ error: '打包失败: ' + e.message });
  }
});

// 文件上传
app.post('/api/files/upload', (req, res) => {
  const cfg = config.get();
  const { path: filePath, content } = req.body;
  if (!filePath || content === undefined) return res.status(400).json({ error: '缺少 path 或 content' });

  const fullPath = safePath(cfg.projectDir, filePath);
  if (!fullPath) return res.status(403).json({ error: '禁止访问' });

  try {
    const dir = path.dirname(fullPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    // content 是 base64 编码的
    const buffer = Buffer.from(content, 'base64');
    fs.writeFileSync(fullPath, buffer);
    res.json({ success: true, path: filePath, size: buffer.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==================== 对话存储 API ====================

app.get('/api/chats', (req, res) => {
  const chats = {};
  try {
    const files = fs.readdirSync(CHATS_DIR).filter(f => f.endsWith('.json'));
    for (const file of files) {
      const data = JSON.parse(fs.readFileSync(path.join(CHATS_DIR, file), 'utf-8'));
      chats[data.id] = data;
    }
  } catch (e) {}
  res.json(chats);
});

app.post('/api/chats/:id', (req, res) => {
  const id = req.params.id;
  if (!/^[a-z0-9_-]+$/i.test(id)) return res.status(400).json({ error: '无效 ID' });
  fs.writeFileSync(path.join(CHATS_DIR, id + '.json'), JSON.stringify(req.body, null, 2));
  res.json({ success: true });
});

// 重命名对话
app.patch('/api/chats/:id/rename', (req, res) => {
  const id = req.params.id;
  if (!/^[a-z0-9_-]+$/i.test(id)) return res.status(400).json({ error: '无效 ID' });
  const file = path.join(CHATS_DIR, id + '.json');
  if (!fs.existsSync(file)) return res.status(404).json({ error: '对话不存在' });
  const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
  data.title = req.body.title || data.title;
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
  res.json({ success: true, title: data.title });
});

app.delete('/api/chats/:id', (req, res) => {
  const id = req.params.id;
  if (!/^[a-z0-9_-]+$/i.test(id)) return res.status(400).json({ error: '无效 ID' });
  const file = path.join(CHATS_DIR, id + '.json');
  if (fs.existsSync(file)) fs.unlinkSync(file);
  res.json({ success: true });
});

// ==================== 启动 ====================

const PORT = process.env.PORT || 3800;
app.listen(PORT, () => {
  console.log(`\n🚀 Agent IDE 已启动`);
  console.log(`   地址: http://localhost:${PORT}`);
  console.log(`   项目目录: ${config.get().projectDir}\n`);
});
