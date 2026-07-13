const fs = require('fs');
const path = require('path');
const { execSync, spawn } = require('child_process');

// ==================== 安全限制 ====================

const BLOCKED_COMMANDS = [
  'rm -rf /', 'rm -rf ~', 'mkfs', 'dd if=', 'shred',
  'chmod 777', 'chmod -R 777', 'chown', 'passwd', 'useradd', 'usermod',
  'visudo', 'sudo', 'su ', 'systemctl', 'service',
  'crontab', 'mount', 'umount', 'fdisk', 'parted',
  'iptables', 'firewall', 'netsh',
  'shutdown', 'reboot', 'halt', 'poweroff',
  'kill -9 1', 'killall', 'pkill',
];

const BLOCKED_PATHS = [
  '/etc', '/boot', '/sbin', '/usr/bin', '/usr/sbin',
  '/root', '/var/log', '/proc', '/sys', '/dev',
  '.ssh', '.aws', '.kube', '.docker', '.gnupg',
  'id_rsa', 'id_ed25519', '.env', 'credentials',
];

function isPathSafe(filePath, projectDir) {
  const base = path.resolve(projectDir);
  const resolved = path.resolve(base, filePath);
  const rel = path.relative(base, resolved);
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isPathBlocked(filePath) {
  const lower = filePath.toLowerCase();
  return BLOCKED_PATHS.some(bp => lower.includes(bp.toLowerCase()));
}

function isCommandSafe(command) {
  const lower = command.toLowerCase().trim();
  return !BLOCKED_COMMANDS.some(bc => lower.includes(bc.toLowerCase()));
}

// ==================== 工具定义 ====================

const TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: '读取文件内容。可以指定行范围。返回文件内容。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件路径（相对于项目目录）' },
          offset: { type: 'number', description: '起始行号（从1开始），可选' },
          limit: { type: 'number', description: '读取行数，可选，默认读取全部' }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: '写入文件内容。如果文件不存在会创建（包括父目录）。如果文件已存在会覆盖。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件路径（相对于项目目录）' },
          content: { type: 'string', description: '要写入的内容' }
        },
        required: ['path', 'content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: '编辑文件：将文件中的指定文本替换为新文本。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件路径（相对于项目目录）' },
          old_text: { type: 'string', description: '要替换的原文本' },
          new_text: { type: 'string', description: '替换后的新文本' }
        },
        required: ['path', 'old_text', 'new_text']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_dir',
      description: '列出目录下的文件和子目录。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '目录路径（相对于项目目录），默认为项目根目录' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: '执行终端命令。返回 stdout 和 stderr。有些危险命令会被拒绝。',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: '要执行的命令' },
          timeout: { type: 'number', description: '超时时间（秒），默认30' }
        },
        required: ['command']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_files',
      description: '在项目目录中搜索包含指定文本的文件。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '要搜索的文本' },
          file_pattern: { type: 'string', description: '文件名匹配模式（如 *.js），可选' }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_current_time',
      description: '获取当前日期和时间。返回本地时间和 UTC 时间。',
      parameters: {
        type: 'object',
        properties: {
          timezone: { type: 'string', description: '时区，如 Asia/Shanghai、UTC，可选' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'calculate',
      description: '数学计算。支持加减乘除、乘方、三角函数、对数等。返回计算结果。',
      parameters: {
        type: 'object',
        properties: {
          expression: { type: 'string', description: '数学表达式，如 "2+3*4"、"sqrt(144)"、"sin(3.14/2)"' }
        },
        required: ['expression']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'fetch_url',
      description: '获取 URL 的内容。返回响应文本。可用于查看 API 响应、下载数据等。',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '要获取的 URL 地址' },
          max_length: { type: 'number', description: '返回内容最大长度（字符），默认 5000' }
        },
        required: ['url']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_file_info',
      description: '获取文件或目录的详细信息：大小、修改时间、权限、类型等。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件或目录路径（相对于项目目录）' }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'find_files',
      description: '按文件名模式查找文件。支持通配符，如 *.js、test_*、*.json。',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: '文件名匹配模式，如 "*.js"、"*.json"' },
          directory: { type: 'string', description: '搜索的起始目录（相对于项目目录），默认为项目根目录' }
        },
        required: ['pattern']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'count_lines',
      description: '统计文件的行数。可同时统计多个文件。',
      parameters: {
        type: 'object',
        properties: {
          paths: {
            type: 'array',
            items: { type: 'string' },
            description: '文件路径列表（相对于项目目录）'
          }
        },
        required: ['paths']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'diff_files',
      description: '比较两个文件的差异。返回差异行。',
      parameters: {
        type: 'object',
        properties: {
          file1: { type: 'string', description: '第一个文件路径（相对于项目目录）' },
          file2: { type: 'string', description: '第二个文件路径（相对于项目目录）' }
        },
        required: ['file1', 'file2']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'system_info',
      description: '获取系统信息：操作系统、CPU、内存、磁盘使用情况。',
      parameters: {
        type: 'object',
        properties: {}
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_processes',
      description: '列出当前运行的进程。可按进程名过滤。',
      parameters: {
        type: 'object',
        properties: {
          filter: { type: 'string', description: '按进程名过滤关键词，可选' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'check_port',
      description: '检查指定端口是否被占用，返回占用该端口的进程信息。',
      parameters: {
        type: 'object',
        properties: {
          port: { type: 'number', description: '端口号' }
        },
        required: ['port']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'regex_search',
      description: '在文件中使用正则表达式搜索。返回匹配的行和位置。',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: '正则表达式' },
          path: { type: 'string', description: '文件路径（相对于项目目录）' },
          max_results: { type: 'number', description: '最大返回结果数，默认 30' }
        },
        required: ['pattern', 'path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'json_format',
      description: '格式化或压缩 JSON 字符串。也可验证 JSON 是否合法。',
      parameters: {
        type: 'object',
        properties: {
          content: { type: 'string', description: 'JSON 字符串' },
          indent: { type: 'number', description: '缩进空格数，默认 2。设为 0 则压缩。' }
        },
        required: ['content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'base64_encode',
      description: '将文本编码为 Base64 格式。',
      parameters: {
        type: 'object',
        properties: {
          content: { type: 'string', description: '要编码的文本' }
        },
        required: ['content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'base64_decode',
      description: '将 Base64 编码解码为文本。',
      parameters: {
        type: 'object',
        properties: {
          content: { type: 'string', description: 'Base64 编码的字符串' }
        },
        required: ['content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'hash_text',
      description: '计算文本的哈希值。支持 md5 和 sha256。',
      parameters: {
        type: 'object',
        properties: {
          content: { type: 'string', description: '要计算哈希的文本' },
          algorithm: { type: 'string', description: '哈希算法：md5 或 sha256，默认 sha256' }
        },
        required: ['content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'url_encode',
      description: 'URL 编码或解码。',
      parameters: {
        type: 'object',
        properties: {
          content: { type: 'string', description: '要编码或解码的文本' },
          mode: { type: 'string', description: 'encode 或 decode，默认 encode' }
        },
        required: ['content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_json',
      description: '读取 JSON 文件并返回解析后的对象。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'JSON 文件路径（相对于项目目录）' }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_functions',
      description: '列出代码文件中的函数/类定义。支持 JavaScript、Python、TypeScript。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '代码文件路径（相对于项目目录）' }
        },
        required: ['path']
      }
    }
  }
];

// ==================== 工具执行 ====================

async function execute(toolName, args, projectDir) {
  try {
    switch (toolName) {
      case 'read_file': return execReadFile(args, projectDir);
      case 'write_file': return execWriteFile(args, projectDir);
      case 'edit_file': return execEditFile(args, projectDir);
      case 'list_dir': return execListDir(args, projectDir);
      case 'run_command': return await execRunCommand(args, projectDir);
      case 'search_files': return execSearchFiles(args, projectDir);
      case 'get_current_time': return execGetCurrentTime(args);
      case 'calculate': return execCalculate(args);
      case 'fetch_url': return await execFetchUrl(args);
      case 'get_file_info': return execGetFileInfo(args, projectDir);
      case 'find_files': return execFindFiles(args, projectDir);
      case 'count_lines': return execCountLines(args, projectDir);
      case 'diff_files': return execDiffFiles(args, projectDir);
      case 'system_info': return execSystemInfo();
      case 'list_processes': return execListProcesses(args);
      case 'check_port': return execCheckPort(args);
      case 'regex_search': return execRegexSearch(args, projectDir);
      case 'json_format': return execJsonFormat(args);
      case 'base64_encode': return execBase64Encode(args);
      case 'base64_decode': return execBase64Decode(args);
      case 'hash_text': return execHashText(args);
      case 'url_encode': return execUrlEncode(args);
      case 'read_json': return execReadJson(args, projectDir);
      case 'list_functions': return execListFunctions(args, projectDir);
      default: return { error: `未知工具: ${toolName}` };
    }
  } catch (err) {
    return { error: err.message };
  }
}

function execReadFile(args, projectDir) {
  const filePath = args.path || '.';
  if (!isPathSafe(filePath, projectDir)) return { error: '禁止访问项目目录以外的文件' };
  if (isPathBlocked(filePath)) return { error: '禁止访问系统敏感文件' };

  const fullPath = path.resolve(projectDir, filePath);
  if (!fs.existsSync(fullPath)) return { error: `文件不存在: ${filePath}` };

  const stat = fs.statSync(fullPath);
  if (stat.isDirectory()) return execListDir({ path: filePath }, projectDir);

  let content = fs.readFileSync(fullPath, 'utf-8');
  const lines = content.split('\n');
  const totalChars = content.length;

  const offset = args.offset || 1;
  const limit = args.limit || lines.length;
  const selected = lines.slice(offset - 1, offset - 1 + limit);
  const selectedContent = selected.join('\n');
  const selectedChars = selectedContent.length;

  const result = {
    content: selectedContent,
    total_lines: lines.length,
    total_chars: totalChars,
    showing: `行 ${offset}-${Math.min(offset + limit - 1, lines.length)}`
  };

  if (selected.length < lines.length) {
    const omitted = totalChars - selectedChars;
    result.omitted_chars = omitted;
    result.omitted_lines = lines.length - selected.length;
    result.showing += `（省略 ${result.omitted_lines} 行，约 ${omitted} 字符）`;
  }

  return result;
}

function execWriteFile(args, projectDir) {
  const filePath = args.path;
  if (!filePath) return { error: '缺少 path 参数' };
  if (!isPathSafe(filePath, projectDir)) return { error: '禁止写入项目目录以外' };
  if (isPathBlocked(filePath)) return { error: '禁止写入系统敏感文件' };

  const fullPath = path.resolve(projectDir, filePath);
  const dir = path.dirname(fullPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  fs.writeFileSync(fullPath, args.content || '', 'utf-8');
  return { success: true, message: `已写入 ${filePath}（${(args.content || '').length} 字符）` };
}

function execEditFile(args, projectDir) {
  const filePath = args.path;
  if (!filePath) return { error: '缺少 path 参数' };
  if (!isPathSafe(filePath, projectDir)) return { error: '禁止编辑项目目录以外的文件' };

  const fullPath = path.resolve(projectDir, filePath);
  if (!fs.existsSync(fullPath)) return { error: `文件不存在: ${filePath}` };

  let content = fs.readFileSync(fullPath, 'utf-8');
  if (!content.includes(args.old_text)) return { error: '未找到要替换的文本' };

  content = content.replace(args.old_text, args.new_text);
  fs.writeFileSync(fullPath, content, 'utf-8');
  return { success: true, message: `已编辑 ${filePath}` };
}

function execListDir(args, projectDir) {
  const dirPath = args.path || '.';
  if (!isPathSafe(dirPath, projectDir)) return { error: '禁止访问项目目录以外' };

  const fullPath = path.resolve(projectDir, dirPath);
  if (!fs.existsSync(fullPath)) return { error: `目录不存在: ${dirPath}` };

  const entries = fs.readdirSync(fullPath, { withFileTypes: true });
  const items = entries.map(e => ({
    name: e.name,
    type: e.isDirectory() ? 'directory' : 'file'
  }));

  return { path: dirPath, items };
}

async function execRunCommand(args, projectDir) {
  const command = args.command;
  if (!command) return { error: '缺少 command 参数' };
  if (!isCommandSafe(command)) return { error: `命令被拒绝（安全限制）: ${command}` };

  const timeout = (args.timeout || 30) * 1000;
  const isWin = process.platform === 'win32';
  const shell = isWin ? 'cmd' : 'bash';
  const shellArgs = isWin ? ['/c', 'chcp 65001 >nul && ' + command] : ['-c', command];

  return new Promise((resolve) => {
    const proc = spawn(shell, shellArgs, {
      cwd: projectDir,
      timeout,
      env: { ...process.env, PATH: process.env.PATH }
    });

    let stdout = '';
    let stderr = '';

    proc.stdout.on('data', d => stdout += d.toString());
    proc.stderr.on('data', d => stderr += d.toString());

    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      resolve({ stdout, stderr, exit_code: -1, message: '命令超时' });
    }, timeout);

    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, exit_code: code });
    });
  });
}

function execSearchFiles(args, projectDir) {
  const query = args.query;
  if (!query) return { error: '缺少 query 参数' };

  const isWin = process.platform === 'win32';

  try {
    let cmd;
    if (isWin) {
      cmd = `findstr /s /n "${query.replace(/"/g, '\\"')}" *`;
      if (args.file_pattern) {
        cmd = `findstr /s /n /c:"${query.replace(/"/g, '\\"')}" ${args.file_pattern}`;
      }
    } else {
      cmd = `grep -rn "${query.replace(/"/g, '\\"')}" .`;
      if (args.file_pattern) {
        cmd = `grep -rn --include="${args.file_pattern}" "${query.replace(/"/g, '\\"')}" .`;
      }
    }
    const result = execSync(cmd, { cwd: projectDir, encoding: 'utf-8', timeout: 10000 });
    return { results: result.trim().split('\n').slice(0, 50) };
  } catch (e) {
    return { results: [], message: '未找到匹配内容' };
  }
}

// ==================== 新增工具 ====================

const crypto = require('crypto');

function execGetCurrentTime(args) {
  const now = new Date();
  const tz = args.timezone || 'Asia/Shanghai';
  try {
    const local = now.toLocaleString('zh-CN', { timeZone: tz });
    const utc = now.toISOString();
    const weekday = ['日','一','二','三','四','五','六'][now.getDay()];
    return {
      local,
      utc,
      weekday: '星期' + weekday,
      timestamp: now.getTime(),
      timezone: tz
    };
  } catch (e) {
    return { error: `无效时区: ${tz}` };
  }
}

function execCalculate(args) {
  const expr = args.expression;
  if (!expr) return { error: '缺少 expression 参数' };
  // 安全检查：只允许数学字符
  const sanitized = expr.replace(/\b(sqrt|sin|cos|tan|log|ln|abs|ceil|floor|round|pow|PI|E|pi|e)\b/g, '')
    .replace(/[0-9+\-*/.() ,%^]/g, '');
  if (sanitized.length > 0) return { error: `表达式包含不允许的字符: ${sanitized}` };
  try {
    const safeExpr = expr
      .replace(/\bsqrt\b/g, 'Math.sqrt')
      .replace(/\bsin\b/g, 'Math.sin')
      .replace(/\bcos\b/g, 'Math.cos')
      .replace(/\btan\b/g, 'Math.tan')
      .replace(/\blog\b/g, 'Math.log10')
      .replace(/\bln\b/g, 'Math.log')
      .replace(/\babs\b/g, 'Math.abs')
      .replace(/\bceil\b/g, 'Math.ceil')
      .replace(/\bfloor\b/g, 'Math.floor')
      .replace(/\bround\b/g, 'Math.round')
      .replace(/\bpow\b/g, 'Math.pow')
      .replace(/\bPI\b|\bpi\b/g, 'Math.PI')
      .replace(/\bE\b(?!\w)/g, 'Math.E')
      .replace(/\^/g, '**');
    const result = new Function('return ' + safeExpr)();
    return { expression: expr, result };
  } catch (e) {
    return { error: `计算失败: ${e.message}` };
  }
}

async function execFetchUrl(args) {
  const url = args.url;
  if (!url) return { error: '缺少 url 参数' };
  if (!url.startsWith('http://') && !url.startsWith('https://')) return { error: '只支持 http/https 协议' };
  const maxLen = args.max_length || 5000;
  try {
    const resp = await fetch(url, { signal: AbortSignal.timeout(10000) });
    const text = await resp.text();
    return {
      status: resp.status,
      content_type: resp.headers.get('content-type'),
      content: text.slice(0, maxLen),
      truncated: text.length > maxLen,
      original_length: text.length
    };
  } catch (e) {
    return { error: `请求失败: ${e.message}` };
  }
}

function execGetFileInfo(args, projectDir) {
  const filePath = args.path;
  if (!filePath) return { error: '缺少 path 参数' };
  if (!isPathSafe(filePath, projectDir)) return { error: '禁止访问项目目录以外' };
  const fullPath = path.resolve(projectDir, filePath);
  if (!fs.existsSync(fullPath)) return { error: `路径不存在: ${filePath}` };
  const stat = fs.statSync(fullPath);
  return {
    path: filePath,
    type: stat.isDirectory() ? 'directory' : 'file',
    size: stat.size,
    size_human: formatBytes(stat.size),
    created: stat.birthtime.toISOString(),
    modified: stat.mtime.toISOString(),
    accessed: stat.atime.toISOString(),
    permissions: '0' + (stat.mode & parseInt('777', 8)).toString(8)
  };
}

function formatBytes(bytes) {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return (bytes / Math.pow(k, i)).toFixed(1) + ' ' + sizes[i];
}

function execFindFiles(args, projectDir) {
  const pattern = args.pattern;
  if (!pattern) return { error: '缺少 pattern 参数' };
  const dir = args.directory || '.';
  if (!isPathSafe(dir, projectDir)) return { error: '禁止访问项目目录以外' };
  const fullDir = path.resolve(projectDir, dir);
  if (!fs.existsSync(fullDir)) return { error: `目录不存在: ${dir}` };
  try {
    const isWin = process.platform === 'win32';
    const cmd = isWin
      ? `dir /s /b "${fullDir}\\${pattern}" 2>nul`
      : `find "${fullDir}" -name "${pattern}" -not -path '*/node_modules/*' 2>/dev/null | head -100`;
    const result = execSync(cmd, { encoding: 'utf-8', timeout: 10000 });
    const files = result.trim().split('\n').filter(Boolean).map(f => path.relative(projectDir, f));
    return { pattern, directory: dir, count: files.length, files };
  } catch (e) {
    return { pattern, directory: dir, count: 0, files: [], message: '未找到匹配文件' };
  }
}

function execCountLines(args, projectDir) {
  const paths = args.paths;
  if (!paths || !Array.isArray(paths)) return { error: '缺少 paths 参数' };
  const results = [];
  for (const p of paths) {
    if (!isPathSafe(p, projectDir)) { results.push({ path: p, error: '路径不安全' }); continue; }
    const fullPath = path.resolve(projectDir, p);
    if (!fs.existsSync(fullPath)) { results.push({ path: p, error: '文件不存在' }); continue; }
    try {
      const content = fs.readFileSync(fullPath, 'utf-8');
      results.push({ path: p, lines: content.split('\n').length, size: content.length });
    } catch (e) {
      results.push({ path: p, error: e.message });
    }
  }
  const total = results.reduce((s, r) => s + (r.lines || 0), 0);
  return { files: results, total_lines: total };
}

function execDiffFiles(args, projectDir) {
  const { file1, file2 } = args;
  if (!file1 || !file2) return { error: '缺少 file1 或 file2 参数' };
  if (!isPathSafe(file1, projectDir) || !isPathSafe(file2, projectDir)) return { error: '禁止访问项目目录以外' };
  const p1 = path.resolve(projectDir, file1);
  const p2 = path.resolve(projectDir, file2);
  if (!fs.existsSync(p1)) return { error: `文件不存在: ${file1}` };
  if (!fs.existsSync(p2)) return { error: `文件不存在: ${file2}` };
  const lines1 = fs.readFileSync(p1, 'utf-8').split('\n');
  const lines2 = fs.readFileSync(p2, 'utf-8').split('\n');
  const diffs = [];
  const maxLen = Math.max(lines1.length, lines2.length);
  for (let i = 0; i < maxLen; i++) {
    const a = lines1[i];
    const b = lines2[i];
    if (a !== b) {
      diffs.push({ line: i + 1, file1: a || '(无此行)', file2: b || '(无此行)' });
    }
    if (diffs.length >= 50) break;
  }
  return {
    file1, file2,
    lines_file1: lines1.length,
    lines_file2: lines2.length,
    differences: diffs.length,
    diffs
  };
}

function execSystemInfo() {
  const os = require('os');
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = totalMem - freeMem;
  return {
    platform: os.platform(),
    arch: os.arch(),
    hostname: os.hostname(),
    cpu_model: os.cpus()[0]?.model || '未知',
    cpu_cores: os.cpus().length,
    total_memory: formatBytes(totalMem),
    used_memory: formatBytes(usedMem),
    free_memory: formatBytes(freeMem),
    memory_usage: (usedMem / totalMem * 100).toFixed(1) + '%',
    uptime: Math.floor(os.uptime() / 3600) + 'h ' + Math.floor((os.uptime() % 3600) / 60) + 'm',
    node_version: process.version
  };
}

function execListProcesses(args) {
  const filter = args.filter || '';
  try {
    const isWin = process.platform === 'win32';
    const cmd = isWin
      ? `tasklist /fo csv /nh${filter ? ` | findstr /i "${filter}"` : ''}`
      : `ps aux${filter ? ` | grep -i "${filter}" | grep -v grep` : ''} | head -30`;
    const result = execSync(cmd, { encoding: 'utf-8', timeout: 10000 });
    return { filter, processes: result.trim().split('\n').slice(0, 30) };
  } catch (e) {
    return { filter, processes: [], message: '未找到匹配进程' };
  }
}

function execCheckPort(args) {
  const port = args.port;
  if (!port) return { error: '缺少 port 参数' };
  try {
    const isWin = process.platform === 'win32';
    const cmd = isWin
      ? `netstat -ano | findstr :${port}`
      : `lsof -i :${port} -P -n 2>/dev/null || ss -tlnp | grep :${port}`;
    const result = execSync(cmd, { encoding: 'utf-8', timeout: 10000 });
    const lines = result.trim().split('\n').filter(Boolean);
    return {
      port,
      in_use: lines.length > 0,
      details: lines.slice(0, 10)
    };
  } catch (e) {
    return { port, in_use: false, details: [] };
  }
}

function execRegexSearch(args, projectDir) {
  const { pattern, path: filePath, max_results } = args;
  if (!pattern || !filePath) return { error: '缺少 pattern 或 path 参数' };
  if (!isPathSafe(filePath, projectDir)) return { error: '禁止访问项目目录以外' };
  const fullPath = path.resolve(projectDir, filePath);
  if (!fs.existsSync(fullPath)) return { error: `文件不存在: ${filePath}` };
  try {
    const content = fs.readFileSync(fullPath, 'utf-8');
    const regex = new RegExp(pattern, 'g');
    const lines = content.split('\n');
    const matches = [];
    for (let i = 0; i < lines.length; i++) {
      const lineMatches = [...lines[i].matchAll(regex)];
      for (const m of lineMatches) {
        matches.push({ line: i + 1, match: m[0], index: m.index, context: lines[i].trim() });
        if (matches.length >= (max_results || 30)) break;
      }
      if (matches.length >= (max_results || 30)) break;
    }
    return { pattern, file: filePath, total_matches: matches.length, matches };
  } catch (e) {
    return { error: `正则搜索失败: ${e.message}` };
  }
}

function execJsonFormat(args) {
  const { content, indent } = args;
  if (!content) return { error: '缺少 content 参数' };
  try {
    const parsed = JSON.parse(content);
    const formatted = JSON.stringify(parsed, null, indent === 0 ? undefined : (indent || 2));
    return { valid: true, formatted, keys: typeof parsed === 'object' ? Object.keys(parsed).length : 0 };
  } catch (e) {
    return { valid: false, error: `JSON 解析失败: ${e.message}` };
  }
}

function execBase64Encode(args) {
  if (!args.content) return { error: '缺少 content 参数' };
  return { encoded: Buffer.from(args.content, 'utf-8').toString('base64') };
}

function execBase64Decode(args) {
  if (!args.content) return { error: '缺少 content 参数' };
  try {
    return { decoded: Buffer.from(args.content, 'base64').toString('utf-8') };
  } catch (e) {
    return { error: `解码失败: ${e.message}` };
  }
}

function execHashText(args) {
  if (!args.content) return { error: '缺少 content 参数' };
  const algo = args.algorithm || 'sha256';
  if (!['md5', 'sha256'].includes(algo)) return { error: '仅支持 md5 和 sha256' };
  const hash = crypto.createHash(algo).update(args.content).digest('hex');
  return { algorithm: algo, hash, length: hash.length };
}

function execUrlEncode(args) {
  if (!args.content) return { error: '缺少 content 参数' };
  const mode = args.mode || 'encode';
  if (mode === 'decode') {
    try { return { decoded: decodeURIComponent(args.content) }; } catch (e) { return { error: `解码失败: ${e.message}` }; }
  }
  return { encoded: encodeURIComponent(args.content) };
}

function execReadJson(args, projectDir) {
  const filePath = args.path;
  if (!filePath) return { error: '缺少 path 参数' };
  if (!isPathSafe(filePath, projectDir)) return { error: '禁止访问项目目录以外' };
  const fullPath = path.resolve(projectDir, filePath);
  if (!fs.existsSync(fullPath)) return { error: `文件不存在: ${filePath}` };
  try {
    const content = fs.readFileSync(fullPath, 'utf-8');
    const data = JSON.parse(content);
    return { path: filePath, data, keys: typeof data === 'object' && !Array.isArray(data) ? Object.keys(data).length : undefined };
  } catch (e) {
    return { error: `JSON 解析失败: ${e.message}` };
  }
}

function execListFunctions(args, projectDir) {
  const filePath = args.path;
  if (!filePath) return { error: '缺少 path 参数' };
  if (!isPathSafe(filePath, projectDir)) return { error: '禁止访问项目目录以外' };
  const fullPath = path.resolve(projectDir, filePath);
  if (!fs.existsSync(fullPath)) return { error: `文件不存在: ${filePath}` };
  const content = fs.readFileSync(fullPath, 'utf-8');
  const ext = path.extname(filePath).toLowerCase();
  const funcs = [];
  const classes = [];
  if (['.js', '.ts', '.jsx', '.tsx'].includes(ext)) {
    const fnRe = /(?:export\s+)?(?:async\s+)?function\s+(\w+)|(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s+)?(?:\(|function)/g;
    const clsRe = /(?:export\s+)?class\s+(\w+)/g;
    let m;
    while ((m = fnRe.exec(content))) funcs.push(m[1] || m[2]);
    while ((m = clsRe.exec(content))) classes.push(m[1]);
  } else if (ext === '.py') {
    const fnRe = /def\s+(\w+)\s*\(/g;
    const clsRe = /class\s+(\w+)/g;
    let m;
    while ((m = fnRe.exec(content))) funcs.push(m[1]);
    while ((m = clsRe.exec(content))) classes.push(m[1]);
  }
  return { path: filePath, type: ext, functions: funcs, classes, total: funcs.length + classes.length };
}

module.exports = { TOOL_DEFINITIONS, execute };
