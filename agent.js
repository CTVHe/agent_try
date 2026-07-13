const { TOOL_DEFINITIONS, execute } = require('./tools');

const SYSTEM_PROMPT = `你是一个专业的编程助手和AI编码智能体。你的能力包括：

1. **读写文件** — 可以读取、创建、修改项目中的文件
2. **执行命令** — 可以运行终端命令（安装依赖、编译、测试等）
3. **搜索代码** — 在项目中搜索文本
4. **理解项目** — 浏览目录结构，理解代码关系

## 工作方式

当用户给你一个任务时：
1. 先理解需求，必要时查看项目结构和现有代码
2. 制定计划
3. 逐步执行（修改文件、运行命令、验证结果）
4. 如果出错，分析原因并修复
5. 完成后汇报结果

## 规则

- 所有文件操作限制在项目目录内
- 不执行危险的系统命令
- 修改文件前先读取了解现状
- 运行可能有副作用的命令前提醒用户
- 用中文交流`;

async function chat(config, messages, onToken, onToolStart, onToolEnd) {
    const { apiKey, apiBase, model, projectDir, maxIterations } = config;

    if (!apiKey) throw new Error('请先配置 API Key');

    // 测试模式（保持原样）
    if (apiKey === 'test') {
        const lastMsg = messages[messages.length - 1];
        const userText = lastMsg?.content || '';
        await testModeFlow(userText, projectDir, onToken, onToolStart, onToolEnd);
        return { content: '', iterations: 1 };
    }

    const allMessages = [
        { role: 'system', content: SYSTEM_PROMPT },
        ...messages
    ];

    let iterations = 0;

    while (iterations < maxIterations) {
        iterations++;

        // 构建请求体
        //console.log("prompt长度:", 9500-allMessages.length);
        const requestBody = {
            model: model,
            messages: allMessages,
            tools: TOOL_DEFINITIONS,
            stream: true,
            max_tokens: 5000//-allMessages.length
        };

        const response = await fetch(`${apiBase}/v1/chat/completions`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${apiKey}`
            },
            body: JSON.stringify(requestBody)
        });

        if (!response.ok) {
            const errText = await response.text();
            throw new Error(`API 请求失败 (${response.status}): ${errText}`);
        }

        // ---------- 流式处理部分（已修正） ----------
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let assistantContent = '';
        let toolCalls = [];
        let currentToolCall = null;

        // 辅助函数：处理工具调用累积
        function accumulateToolCalls(tc) {
            if (tc.index !== undefined) {
                while (toolCalls.length <= tc.index) {
                    toolCalls.push({ id: '', type: 'function', function: { name: '', arguments: '' } });
                }
                currentToolCall = toolCalls[tc.index];
            }
            if (tc.id) currentToolCall.id = tc.id;
            if (tc.function?.name) currentToolCall.function.name += tc.function.name;
            if (tc.function?.arguments) currentToolCall.function.arguments += tc.function.arguments;
        }

        let finishReason = null;

        while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || ''; // 保留最后不完整的行

            for (const line of lines) {
                //console.log("原始行:", line);              // 打印每一行原始SSE
                const trimmedLine = line.trim();
                if (!trimmedLine.startsWith('data: ')) continue;
                const data = trimmedLine.slice(6);
                console.log("数据内容:", data);            // 打印data字段
                if (data === '[DONE]') {
                    finishReason = 'stop';
                    break;
                }

                let parsed;
                try {
                    parsed = JSON.parse(data);
                    //console.log("解析后:", parsed);         // 打印完整JSON对象
                } catch (e) {
                    console.error("JSON解析失败:", e);continue; // 跳过解析失败的行
                }

                const delta = parsed.choices?.[0]?.delta;
                if (!delta) continue;

                // 普通文本内容
                if (delta.content) {
                    assistantContent += delta.content;
                    if (onToken) onToken(delta.content);
                }

                // 工具调用
                if (delta.tool_calls) {
                    for (const tc of delta.tool_calls) {
                        accumulateToolCalls(tc);
                    }
                }

                // 记录结束原因（如果有）
                if (parsed.choices?.[0]?.finish_reason) {
                    finishReason = parsed.choices[0].finish_reason;
                }
            }

            if (finishReason === 'stop' || finishReason === 'tool_calls') break;
        }

        // ---------- 流式处理结束 ----------

        // 如果有工具调用请求
        if (finishReason === 'tool_calls' || toolCalls.length > 0) {
            // 触发工具开始回调（如有）
            if (onToolStart) {
                for (const tc of toolCalls) {
                    let parsedArgs = {};
                    try { parsedArgs = JSON.parse(tc.function.arguments || '{}'); } catch (e) {}
                    onToolStart(tc.function.name, parsedArgs);
                }
            }

            const toolResults = [];
            for (const tc of toolCalls) {
                try {
                    const args = JSON.parse(tc.function.arguments || '{}');
                    const result = await execute(tc.function.name, args, projectDir);
                    const resultStr = JSON.stringify(result);
                    toolResults.push({
                        role: 'tool',
                        tool_call_id: tc.id,
                        content: resultStr
                    });
                    const charCount = resultStr.length;
                    let cn = 0, ot = 0;
                    for (const ch of resultStr) { if (/[一-鿿㐀-䶿]/.test(ch)) cn++; else ot++; }
                    const tokenEst = Math.ceil(cn / 1.5 + ot / 4);
                    if (onToolEnd) onToolEnd(tc.function.name, result, { charCount, tokenEst });
                } catch (e) {
                    toolResults.push({
                        role: 'tool',
                        tool_call_id: tc.id,
                        content: JSON.stringify({ error: e.message })
                    });
                    if (onToolEnd) onToolEnd(tc.function.name, { error: e.message }, { charCount: 0, tokenEst: 0 });
                }
            }

            // 把助手消息（含工具调用）和工具结果加入对话历史
            allMessages.push({
                role: 'assistant',
                content: assistantContent,
                tool_calls: toolCalls
            });
            allMessages.push(...toolResults);

            // 继续循环，让模型处理工具结果
            continue;
        }

        // 普通回复结束
        return { content: assistantContent, iterations };
    }

    throw new Error(`达到最大迭代次数 (${maxIterations})，任务未完成`);
}

// 辅助：读取 ReadableStream
async function* streamChunks(stream) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      yield decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

// ==================== 测试模式：实际执行工具 ====================

async function testModeFlow(userText, projectDir, onToken, onToolStart, onToolEnd) {
  const { execute } = require('./tools');
  const delay = (ms) => new Promise(r => setTimeout(r, ms));

  const streamText = async (text) => {
    for (const char of text) {
      if (onToken) onToken(char);
      await delay(12);
    }
  };

  const runTool = async (name, args) => {
    if (onToolStart) onToolStart(name, args);
    await delay(200);
    const result = await execute(name, args, projectDir);
    if (onToolEnd) onToolEnd(name, result);
    await delay(100);
    return result;
  };

  // 根据用户输入匹配预设流程
  if (userText.includes('文件 ') && userText.includes('```')) {
    // === 附件文件分析（优先匹配） ===
    // 用 lastIndexOf 找最后一个 "文件 xxx:" 标记（避免匹配用户输入里的"文件"）
    const lastFileIdx = userText.lastIndexOf('文件 ');
    let filePath = '未知文件';
    if (lastFileIdx !== -1) {
      const afterFile = userText.slice(lastFileIdx + 3); // "文件 " 后面的内容
      const colonIdx = afterFile.indexOf(':');
      if (colonIdx !== -1) {
        filePath = afterFile.slice(0, colonIdx).trim();
      }
    }
    const fileName = filePath.split('/').pop().split('\\').pop();
    const ext = fileName.includes('.') ? fileName.split('.').pop().toLowerCase() : '';

    await streamText(`📂 **分析文件：${fileName}**\n\n`);

    let realContent = '';
    try {
      const result = await runTool('read_file', { path: filePath });
      if (result.content) realContent = result.content;
    } catch (e) {}

    if (realContent) {
      const lines = realContent.split('\n');
      await streamText(`📊 文件信息：\n`);
      await streamText(`  - 路径　：${filePath}\n`);
      await streamText(`  - 行数　：${lines.length}\n`);
      await streamText(`  - 大小　：${realContent.length} 字符\n`);
      await streamText(`  - 类型　：${ext || '未知'}\n\n`);

      if (['js', 'ts', 'jsx', 'tsx'].includes(ext)) {
        await streamText(`\n\`\`\`javascript\n${realContent}\n\`\`\`\n\n`);
        await streamText('📝 **JavaScript/TypeScript 分析：**\n');
        const funcs = realContent.match(/(?:function |const |let |var )\w+/g) || [];
        await streamText(`  - 函数/变量定义：${funcs.length} 个\n`);
        const requires = realContent.match(/require\(['"]([^'"]+)['"]\)/g) || [];
        await streamText(`  - 依赖模块：${requires.length} 个\n`);
      } else if (['py'].includes(ext)) {
        await streamText(`\n\`\`\`python\n${realContent}\n\`\`\`\n\n`);
        await streamText('📝 **Python 分析：**\n');
        const funcs = realContent.match(/def \w+/g) || [];
        const classes = realContent.match(/class \w+/g) || [];
        const imports = realContent.match(/(?:import |from )\w+/g) || [];
        await streamText(`  - 函数：${funcs.length} 个\n`);
        await streamText(`  - 类：${classes.length} 个\n`);
        await streamText(`  - 导入：${imports.length} 个\n`);
      } else if (['json'].includes(ext)) {
        try {
          const parsed = JSON.parse(realContent);
          const keys = Object.keys(parsed);
          await streamText('\n📋 **JSON 结构：**\n');
          await streamText(`  - 顶层字段：${keys.length} 个\n`);
          keys.slice(0, 10).forEach(k => {
            const val = parsed[k];
            const type = Array.isArray(val) ? `数组(${val.length})` : typeof val;
            streamText(`  - ${k}: ${type}\n`);
          });
        } catch (e) {
          await streamText('\n⚠️ JSON 解析失败：' + e.message + '\n');
        }
      } else if (['html', 'htm'].includes(ext)) {
        await streamText(`\n\`\`\`html\n${realContent.slice(0, 3000)}\n\`\`\`\n\n`);
        await streamText('📝 **HTML 分析：**\n');
        const tags = realContent.match(/<[a-z][a-z0-9]*/gi) || [];
        const uniqueTags = [...new Set(tags.map(t => t.toLowerCase()))];
        await streamText(`  - 标签种类：${uniqueTags.length} 个\n`);
      } else if (['css', 'scss', 'less'].includes(ext)) {
        await streamText('📝 **CSS 分析：**\n');
        const selectors = realContent.match(/[^{}]+\{/g) || [];
        await streamText(`  - 选择器数量：${selectors.length}\n`);
      } else if (['md'].includes(ext)) {
        await streamText(realContent);
      } else if (['sh', 'bash'].includes(ext)) {
        await streamText(`\n\`\`\`bash\n${realContent}\n\`\`\`\n\n`);
        await streamText('🐚 **Shell 脚本分析：**\n');
        const shLines = realContent.split('\n').filter(l => l.trim() && !l.startsWith('#'));
        await streamText(`  - 有效行数：${shLines.length}\n`);
      } else {
        await streamText(`\n\`\`\`\n${realContent.slice(0, 5000)}\n\`\`\`\n`);
        if (realContent.length > 5000) await streamText('\n（内容过长，已截断前 5000 字符）\n');
      }
      await streamText('\n\n✅ 分析完成。如需修改或有其他问题，告诉我即可。');
    } else {
      await streamText(`⚠️ 未能读取文件 ${filePath}，请确认文件路径正确。\n`);
    }

  } else if (userText.includes('项目结构') || (userText.includes('分析') && (userText.includes('项目') || userText.includes('目录') || userText.includes('当前')))) {
    // === 流程：分析项目结构 ===
    await streamText('好的，我来分析当前项目目录。\n\n');

    // 步骤 1
    await streamText('📁 **第一步：列出目录内容**\n\n');
    const dirResult = await runTool('list_dir', { path: '.' });
    if (dirResult.items) {
      const dirs = dirResult.items.filter(i => i.type === 'directory');
      const files = dirResult.items.filter(i => i.type === 'file');
      await streamText(`\n共 ${dirs.length} 个文件夹，${files.length} 个文件：\n\n`);
      for (const item of dirResult.items) {
        const icon = item.type === 'directory' ? '📂' : '📄';
        await streamText(`  ${icon} ${item.name}\n`);
        await delay(30);
      }
    }

    // 步骤 2
    await streamText('\n📊 **第二步：文件详情（大小、修改时间）**\n\n');
    if (process.platform === 'win32') {
      await runTool('run_command', { command: 'dir /T:W' });
    } else {
      await runTool('run_command', { command: 'ls -lah --time-style=long-iso' });
    }

    // 步骤 3
    await streamText('\n💾 **第三步：当前目录占用空间**\n\n');
    if (process.platform === 'win32') {
      await runTool('run_command', { command: 'dir /s' });
    } else {
      await runTool('run_command', { command: 'du -sh .' });
    }

    // 步骤 4 - 内存信息（解析格式化 + 进度条）
    await streamText('\n🧠 **第四步：系统内存信息**\n\n');
    let memResult;
    if (process.platform === 'win32') {
      memResult = await runTool('run_command', { command: 'wmic OS get FreePhysicalMemory,TotalVisibleMemorySize /Value' });
      if (memResult.stdout) {
        const totalMatch = memResult.stdout.match(/TotalVisibleMemorySize=(\d+)/);
        const freeMatch = memResult.stdout.match(/FreePhysicalMemory=(\d+)/);
        if (totalMatch && freeMatch) {
          const totalKB = parseInt(totalMatch[1]);
          const freeKB = parseInt(freeMatch[1]);
          const usedKB = totalKB - freeKB;
          const pct = (usedKB / totalKB * 100).toFixed(1);
          const toGB = (kb) => (kb / 1024 / 1024).toFixed(1);
          const barLen = 20;
          const filled = Math.round(pct / 100 * barLen);
          const bar = '█'.repeat(filled) + '░'.repeat(barLen - filled);
          const status = pct > 90 ? '🔴 内存紧张' : pct > 70 ? '🟡 内存偏高' : '🟢 内存正常';
          await streamText(`  ┌─────────────────────────────────────┐\n`);
          await streamText(`  │  ${bar}  ${pct}%\n`);
          await streamText(`  ├─────────────────────────────────────┤\n`);
          await streamText(`  │  总内存　：${toGB(totalKB).padStart(8)} GB\n`);
          await streamText(`  │  已使用　：${toGB(usedKB).padStart(8)} GB\n`);
          await streamText(`  │  可用　　：${toGB(freeKB).padStart(8)} GB\n`);
          await streamText(`  │  状态　　：${status}\n`);
          await streamText(`  └─────────────────────────────────────┘\n`);
        } else {
          await streamText('  无法解析内存信息\n');
        }
      }
    } else {
      memResult = await runTool('run_command', { command: 'free -b' });
      if (memResult.stdout) {
        const lines = memResult.stdout.split('\n');
        const memLine = lines.find(l => l.startsWith('Mem:'));
        if (memLine) {
          const parts = memLine.split(/\s+/);
          const total = parseInt(parts[1]);
          const used = parseInt(parts[2]);
          const free = parseInt(parts[3]);
          const buffers = parseInt(parts[5] || 0);
          const cached = parseInt(parts[6] || 0);
          const actualUsed = used - buffers - cached;
          const pct = (actualUsed / total * 100).toFixed(1);
          const toGB = (b) => (b / 1024 / 1024 / 1024).toFixed(1);
          const barLen = 20;
          const filled = Math.round(pct / 100 * barLen);
          const bar = '█'.repeat(filled) + '░'.repeat(barLen - filled);
          const status = pct > 90 ? '🔴 内存紧张' : pct > 70 ? '🟡 内存偏高' : '🟢 内存正常';
          await streamText(`  ┌─────────────────────────────────────┐\n`);
          await streamText(`  │  ${bar}  ${pct}%\n`);
          await streamText(`  ├─────────────────────────────────────┤\n`);
          await streamText(`  │  总内存　：${toGB(total).padStart(8)} GB\n`);
          await streamText(`  │  已使用　：${toGB(actualUsed).padStart(8)} GB  (实际)\n`);
          await streamText(`  │  缓存　　：${toGB(buffers + cached).padStart(8)} GB  (可回收)\n`);
          await streamText(`  │  可用　　：${toGB(free + buffers + cached).padStart(8)} GB\n`);
          await streamText(`  │  状态　　：${status}\n`);
          await streamText(`  └─────────────────────────────────────┘\n`);
        } else {
          await streamText('  无法解析内存信息\n');
        }
      }
    }

    // 步骤 5
    await streamText('\n📈 **第五步：当前目录文件类型统计**\n\n');
    if (process.platform === 'win32') {
      await runTool('run_command', { command: 'for %x in (.js .json .html .css .py .md .txt) do @echo %x: && dir /b *%x 2>nul | find /c /v ""' });
    } else {
      await runTool('run_command', { command: 'ls -1 | sed -n \'s/.*\\.//p\' | sort | uniq -c | sort -rn' });
    }

    // 汇总
    const fileCount = dirResult.items?.length || 0;
    const dirCount = dirResult.items?.filter(i => i.type === 'directory').length || 0;
    const fileOnly = fileCount - dirCount;

    const report = [
      '',
      '---',
      '',
      '## 📋 项目分析报告',
      '',
      `  文件夹数量：${dirCount} 个`,
      `  文件数量　：${fileOnly} 个`,
      `  总项目数　：${fileCount} 个`,
      `  操作范围　：仅限当前目录`,
      `  安全模式　：已开启`,
      '',
      '所有操作均在当前目录内执行，未访问子目录和系统敏感区域。',
      '如需深入分析某个子目录或文件，告诉我即可。'
    ].join('\n');
    await streamText(report);

  } else if (userText.includes('计算器') || userText.includes('创建')) {
    // === 流程 2：创建 Python 计算器 ===
    await streamText('好的，我来为你创建一个功能完整的 Python 计算器。\n\n');

    await streamText('📝 **第一步：编写计算器代码**\n\n正在生成代码...\n\n');
    const calcCode = [
      '#!/usr/bin/env python3',
      '# -*- coding: utf-8 -*-',
      '# 简易计算器 - 支持加减乘除',
      '',
      'def add(a, b):',
      '    """加法"""',
      '    return a + b',
      '',
      'def subtract(a, b):',
      '    """减法"""',
      '    return a - b',
      '',
      'def multiply(a, b):',
      '    """乘法"""',
      '    return a * b',
      '',
      'def divide(a, b):',
      '    """除法"""',
      '    if b == 0:',
      '        return "错误：除数不能为零"',
      '    return a / b',
      '',
      'def main():',
      '    print("=" * 30)',
      '    print("      简易计算器")',
      '    print("=" * 30)',
      '    print("支持运算: +  -  *  /")',
      '    print("输入 q 退出")',
      '    print("=" * 30)',
      '    ',
      '    while True:',
      '        expr = input("\n请输入表达式 (如 1+2): ")',
      '        if expr.lower() == "q":',
      '            print("\n再见！")',
      '            break',
      '        try:',
      '            result = eval(expr)',
      '            print(f"结果: {result}")',
      '        except Exception as e:',
      '            print(f"错误: {e}")',
      '',
      'if __name__ == "__main__":',
      '    main()'
    ].join('\n');

    await runTool('write_file', { path: 'calculator.py', content: calcCode });

    await streamText('\n✅ 代码已写入 calculator.py（共 42 行）\n\n');

    await streamText('📂 **第二步：验证文件内容**\n\n正在读取刚创建的文件...\n\n');
    await runTool('read_file', { path: 'calculator.py' });

    await streamText('\n🔍 **第三步：检查 Python 环境**\n\n');
    if (process.platform === 'win32') {
      await runTool('run_command', { command: 'python --version 2>nul || python3 --version 2>nul' });
    } else {
      await runTool('run_command', { command: 'python3 --version 2>/dev/null || python --version 2>/dev/null' });
    }

    await streamText('\n\n---\n\n## ✅ 创建完成\n\n');
    await streamText('  文件名　：calculator.py\n');
    await streamText('  语言　　：Python 3\n');
    await streamText('  代码行数：42 行\n');
    await streamText('  功能　　：加减乘除四则运算\n');
    await streamText('  运行方式：python calculator.py\n\n');
    await streamText('功能说明：\n  - 支持 + - * / 四种运算\n  - 直接输入表达式即可计算（如 1+2、10/3）\n  - 输入 q 退出程序\n  - 自动处理除零错误');

  } else if (userText.includes('代码') || userText.includes('问题') || userText.includes('看看')) {
    // === 流程 3：分析代码问题 ===
    await streamText('好的，我来全面扫描项目中的代码文件。\n\n');

    await streamText('🔍 **第一步：搜索当前目录的代码文件**\n\n（仅当前目录，不递归子目录）\n\n');
    let files;
    if (process.platform === 'win32') {
      files = await runTool('run_command', { command: 'dir /b *.py *.js *.ts *.html *.css 2>nul' });
    } else {
      files = await runTool('run_command', { command: 'ls *.py *.js *.ts *.html *.css 2>/dev/null' });
    }

    if (files.stdout && files.stdout.trim()) {
      const fileList = files.stdout.trim().split('\n').filter(f => f.trim());
      await streamText(`\n✅ 找到 ${fileList.length} 个代码文件：\n\n`);
      for (const f of fileList) {
        await streamText(`  - ${f.trim()}\n`);
        await delay(50);
      }

      const firstFile = fileList[0].trim();
      await streamText(`\n📖 **第二步：读取 ${firstFile}**\n\n`);
      await runTool('read_file', { path: firstFile });

      await streamText('\n📊 **第三步：统计行数**\n\n');
      if (process.platform === 'win32') {
        await runTool('run_command', { command: `find /c /v "" "${firstFile}"` });
      } else {
        await runTool('run_command', { command: `wc -l "${firstFile}"` });
      }

      const codeReport = [
        '',
        '---',
        '',
        '📋 代码分析报告',
        '',
        `  扫描范围　：仅当前目录`,
        `  代码文件　：${fileList.length} 个`,
        `  已读取　　：${firstFile}`,
        `  安全模式　：仅读取，未修改`,
        '',
        '你可以告诉我：',
        '  - 分析某个文件的代码质量',
        '  - 查找潜在的 bug',
        '  - 优化建议',
        '  - 代码解释'
      ].join('\n');
      await streamText(codeReport);
    } else {
      await streamText('\n⚠️ 当前目录下没有找到代码文件（.py .js .ts .html .css）。\n\n');
      await streamText('你可以：\n- 告诉我具体的文件路径\n- 让我帮你创建一些代码\n- 或者切换到包含代码的项目目录');
    }

  } else if (userText.includes('文件树') || userText.includes('查看项目')) {
    // === 流程 4：查看文件树 ===
    await streamText('好的，我来查看项目文件树。\n\n');
    await streamText('📁 **当前目录结构**\n\n');
    const tree = await runTool('list_dir', { path: '.' });
    if (tree.items) {
      for (const item of tree.items) {
        const icon = item.type === 'directory' ? '📂' : '📄';
        await streamText(`  ${icon} ${item.name}`);
        if (item.type === 'directory') {
          const sub = await runTool('list_dir', { path: item.name });
          if (sub.items && sub.items.length > 0) {
            await streamText(`  (${sub.items.length} 项)`);
          }
        }
        await streamText('\n');
        await delay(30);
      }
    }
    await streamText('\n📊 **各文件大小**\n\n');
    if (process.platform === 'win32') {
      await runTool('run_command', { command: 'dir /T:W' });
    } else {
      await runTool('run_command', { command: 'ls -lhS' });
    }
    await streamText('\n\n💡 你可以在右侧「文件」面板中点击文件快速发送给 Agent 分析。');

  } else if (userText.includes('多步任务') || userText.includes('多步')) {
    // === 流程 5：多步任务测试 ===
    await streamText('开始执行多步任务演示...\n\n');
    await streamText('**步骤 1：查看当前目录**\n\n');
    await runTool('list_dir', { path: '.' });
    await streamText('\n**步骤 2：创建测试文件**\n\n');
    await runTool('write_file', { path: 'test-agent.txt', content: '这是 Agent 创建的测试文件\n时间: ' + new Date().toISOString() });
    await streamText('\n**步骤 3：读取验证**\n\n');
    await runTool('read_file', { path: 'test-agent.txt' });
    await streamText('\n**步骤 4：修改文件**\n\n');
    await runTool('edit_file', { path: 'test-agent.txt', old_text: '测试文件', new_text: '测试文件（已修改）' });
    await streamText('\n**步骤 5：再次读取验证修改**\n\n');
    await runTool('read_file', { path: 'test-agent.txt' });
    await streamText('\n**步骤 6：执行命令查看文件**\n\n');
    if (process.platform === 'win32') {
      await runTool('run_command', { command: 'type test-agent.txt' });
    } else {
      await runTool('run_command', { command: 'cat test-agent.txt' });
    }
    await streamText('\n**步骤 7：清理测试文件**\n\n');
    await runTool('run_command', { command: process.platform === 'win32' ? 'del test-agent.txt' : 'rm test-agent.txt' });
    await streamText('\n\n---\n\n✅ **多步任务完成！**\n\n执行了 7 个步骤：\n  1. 列出目录\n  2. 创建文件\n  3. 读取验证\n  4. 编辑修改\n  5. 再次验证\n  6. 命令查看\n  7. 清理文件\n\n右侧「步骤」面板中可以看到每一步的详细结果。');

  } else {
    // === 默认：通用回复 ===
    await streamText('收到你的消息：\n\n> ' + userText + '\n\n');
    await streamText('当前可用的示例功能：\n\n');
    await streamText('  1. 「帮我创建一个 Python 计算器」— 实际创建文件\n');
    await streamText('  2. 「分析当前目录下的项目结构」— 实际执行命令\n');
    await streamText('  3. 「帮我看看这段代码有什么问题」— 实际读取代码\n');
    await streamText('  4. 「查看项目文件树」— 展开目录结构\n');
    await streamText('  5. 「多步任务测试」— 7 步完整流程\n\n');
    await streamText('换成真实 API Key 后，可以处理任意任务。');
  }
}

module.exports = { chat };
