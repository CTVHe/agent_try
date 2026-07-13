# Agent IDE 🤖

本地 AI 编程智能体，只需配置 API Key 即可使用。

## 启动

```bash
cd agent-ide
npm install   # 首次需要安装依赖
npm start     # 启动服务
```

然后打开浏览器访问：**http://localhost:3800**

## 配置

首次使用需要配置：

1. 点击左下角 **⚙️ 设置**
2. 填入：
   - **API Key** — 你的 DeepSeek API Key
   - **API 地址** — 默认 `https://api.deepseek.com`
   - **模型** — 默认 `deepseek-chat`
   - **项目目录** — Agent 操作的文件夹路径
3. 保存

## 功能

- 💬 对话式交互，流式输出
- 📁 自动读写文件
- ⚡ 执行终端命令
- 🔍 搜索代码
- 🔒 安全限制（限定目录 + 命令黑名单）
- 💾 对话历史本地保存

## 安全机制

- 文件操作限定在项目目录内
- 危险命令自动拒绝（sudo、rm -rf / 等）
- 禁止访问系统敏感文件（~/.ssh、/etc 等）
