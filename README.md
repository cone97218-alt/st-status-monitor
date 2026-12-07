# 酒馆状态监测（st-status-monitor）

一个轻量的 SillyTavern / 酒馆助手（Tavern Helper / JS-Slash-Runner）状态监测脚本，**按需检测、零后台定时轮询**，支持远程热更新与 IndexedDB 抗爆仓缓存。

## 主要功能

- **按需检测（零后台性能开销）**：仅在进入酒馆启动时检测一次，以及打开面板或点击「刷新」按钮时手动检测一次。
- **localStorage 占用与爆满提醒**：
  - 按浏览器 UTF-16 编码估算 5 MB 配额，达到 **75%** 黄色提醒、**90%** 红色告急，直接提示最大占用项。
  - 明细列表支持搜索、按大小/名称排序、展开预览内容、复制值、**一键导出 JSON 备份**、安全二次确认删除。
  - 自动标记疑似核心配置（`核心配置`）与 ≥ 200 KB 的大体积项（`大体积`）。
  - 脚本自身与热更新缓存**完全不写 `localStorage`**，即使 `localStorage` 已 100% 爆满也能正常打开清理。
- **运行与配额概览**：
  - 查看站点总存储配额（`navigator.storage.estimate`，含 IndexedDB）、IndexedDB 数据库列表、`sessionStorage` 占用。
  - 查看当前角色/群聊、消息总数与已渲染楼层数、页面 DOM 节点数（> 15,000 标黄提示）、JS 堆内存。
- **远程热更新**：
  - 使用 GitHub Commits SHA + 多节点 jsDelivr/raw 竞速拉取，避免边缘旧缓存。
  - 点击面板右上角「刷新」按钮时同步刷新状态并静默检查远端版本，有新版自动原地热更新并恢复当前页面状态。

## 安装方式

1. 打开 [`loader/st-status-monitor-loader.js`](./loader/st-status-monitor-loader.js) 复制全部代码。
2. 在 SillyTavern 中打开 **酒馆助手（JS-Slash-Runner）** → 新建一个**全局脚本** → 粘贴代码并启用。
3. 在聊天输入框旁的 **扩展菜单（魔棒图标）** 中点击 **「酒馆状态监测」** 即可打开面板。

## 本地构建

```bash
node scripts/build.js
```

构建脚本会生成 `dist/bundle.js` 与 `dist/version.json`，并自动执行语法与规范校验。
