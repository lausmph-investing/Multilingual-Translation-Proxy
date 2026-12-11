# 功能详细文档（Features & Reference）

[English](FEATURES.md) | **简体中文**

本文档详细介绍 **Multilingual Translation Proxy** 的所有核心功能、HTML 翻译与跳过规则、多站点路由、SEO 优化、缓存与纠错机制、管理后台以及常见问题排查。

---

## 目录

1. [HTML 翻译范围与跳过标记](#1-html-翻译范围与跳过标记)
2. [多站点路由与子域名别名](#2-多站点路由与子域名别名)
3. [链接重写、表单、Cookie 与回源头](#3-链接重写表单cookie-与回源头)
4. [SEO 与 RTL 自动适配](#4-seo-与-rtl-自动适配)
5. [翻译模型后端与 Prompt 定制](#5-翻译模型后端与-prompt-定制)
6. [翻译缓存与人工纠错机制](#6-翻译缓存与人工纠错机制)
7. [管理后台与实时日志](#7-管理后台与实时日志)
8. [WordPress / Joomla 语言切换模块](#8-wordpress--joomla-语言切换模块)
9. [健康检查、运维命令与 FAQ](#9-健康检查运维命令与-faq)

---

## 1. HTML 翻译范围与跳过标记

### 1.1 哪些 HTML 内容会被自动翻译

当请求命中某个站点的目标翻译语种（且响应 `Content-Type` 包含 `text/html`、请求方法非 `HEAD`、路径未命中 `ignorePaths`）时，代理会提取并翻译以下位置：

| 位置 | 说明 |
| --- | --- |
| `<title>` | 网页标题 |
| SEO / 社交 `<meta>` | `meta[name="description"]`、`meta[name="keywords"]`、`meta[property="og:title"]`、`meta[property="og:description"]`、`meta[name="twitter:title"]`、`meta[name="twitter:description"]` 的 `content` 属性 |
| 交互提示属性 | 所有元素的 `alt`、`title`、`placeholder` 属性 |
| 表单按钮文字 | `input[type="submit"][value]`、`input[type="button"][value]` 的 `value` 属性（不会动文本框输入值） |
| 正文文本节点 | `<body>` 内所有非跳过标签的纯文本节点（自动保留原文首尾空格与换行） |

### 1.2 如何跳过指定 HTML 元素的翻译

在源站 HTML 中给任意元素加上 **`class="notranslate"`** 或 **`data-no-translate`** 属性，代理会自动跳过**该元素自身及其所有子节点**：

- **跳过文本翻译**（含 `<title>`、`<meta>`、属性及子文本节点）
- **同时跳过链接/资源重写**（`href` / `src` / `action` / `srcset` 保持原样，不会被改写成当前语言子域名）

#### 写法示例

```html
<!-- 1. 品牌名 / 专有名词 / 型号不翻译 -->
<p>Welcome to <span class="notranslate">Acme Pro X200</span>!</p>
<p>Contact <strong data-no-translate>John Doe</strong></p>

<!-- 2. 语言切换菜单（必须加 notranslate，防止语种名被翻译且防止链接被重写回当前域名） -->
<nav class="notranslate" data-no-translate="1">
  <a href="https://www.yourdomain.com">English</a>
  <a href="https://zh.yourdomain.com">简体中文</a>
  <a href="https://ja.yourdomain.com">日本語</a>
</nav>

<!-- 3. 特定输入框或按钮不翻译 -->
<input type="text" placeholder="SKU-10086" data-no-translate />

<!-- 4. 整块代码或表格数据不翻译 -->
<div class="notranslate">
  <pre><code>curl -H "Host: zh.yourdomain.com" http://127.0.0.1:8080/</code></pre>
</div>
```

> **提示**：`.notranslate` 同样兼容 Google 翻译与主流浏览器的原生防翻译标准，添加后不会产生任何额外副作用。

### 1.3 按 HTML 标签跳过（`skipTags`）

在站点的 `skipTags` 配置中列出的标签，其内部文本节点不会被提取翻译：

- **默认跳过标签**：`["script", "style", "noscript", "textarea", "template"]`
- **技术文档/博客推荐配置**：`["script", "style", "noscript", "textarea", "template", "code", "pre", "svg"]`

### 1.4 按 URL 路径跳过（`ignorePaths`）

如果某些路径前缀不需要翻译（且不需要注入 SEO `hreflang` 标签），可配置到站点的 `ignorePaths`：

```json
"ignorePaths": ["/admin", "/wp-admin", "/administrator", "/api"]
```

命中上述前缀的页面会原样透传（仅执行必要的站内链接重写）。

### 1.5 内置智能跳过规则（无需配置）

即使没有加 `.notranslate`，代理也会自动跳过明显不需要翻译的片段，节省 Token 并避免破坏数据：

1. **纯数字与常规符号**：如 `2026-12-10`、`100%`、`12 × 24`、`+86-20-12345678`、`(1/3)`
2. **1~2 位纯英文字母**：如 `ID`、`OK`、`US`、`No`（**注意**：1~2 位中文如「首页」「关于」不会被跳过，可正常翻译）
3. **16 位以上连续十六进制哈希**（不含空格）：如 MD5 / SHA / 随机追踪 ID
4. **邮箱地址与完整 URL**：如 `support@yourdomain.com`、`https://yourdomain.com/docs`

### 1.6 脏译文自动拦截

模型偶尔异常返回以下内容时，代理会自动拦截、回退为原文，且**绝不写入缓存**：
- 含 `[object Object]` 或孤立的 `undefined`
- 极短原文异常膨胀（非中日韩短词：原文 `< 3` 且译文 `> 12` 字符；中日韩 1~2 字词：译文 `> 50` 字符，避免误伤「分类 → Classification」等正常中译英短词）
- 单个标点（如 `,`、`)`）被篡改

---

## 2. 多站点路由与子域名别名

### 2.1 单容器托管多个网站

代理通过请求头中的 `Host` 自动匹配站点，一个 `Multilingual-Translation-Proxy` 容器可以同时代理多个完全独立的网站：

- 支持精确匹配根域名 `baseDomain` 及任意子域名 `*.<baseDomain>`。
- 若同时配置了 `shop.example.com` 和 `example.com`，系统会自动按根域名长度**最长优先匹配**。
- 可通过 `allowedHosts` 补充额外域名或通配符（如 `["*.preview.local"]`）。
- 未匹配任何已配置站点的 `Host` 请求会直接返回 `403 Forbidden`。

### 2.2 任意源语言与启用语种限制

- `sourceLang` 可设为任意语言代码（例如英文站填 `en`，中文站填 `zh`，日文站填 `ja`）。
- 访问与 `sourceLang` 相同的域名（或 `www.` 主站）时直接透传原站内容，不调用翻译 API。
- 通过 `enabledLanguages`（后台为带国旗图标的多选框）控制该站点允许哪些语种生效：
  - **留空 / `null`**：启用语言表中的全部 25+ 种语种。
  - **指定语种**（如 `["zh", "ja", "ko"]`）：仅开放勾选语种，同时 SEO `hreflang` 也仅输出这些语种。

### 2.3 按站点自定义子域名别名（`subdomainAliases`）

如果某个站点的历史子域名不是默认代码（例如用 `cn.site.com` 代替 `zh.site.com`，或 `jp.site.com` 代替 `ja.site.com`），可在该站点单独配置 `subdomainAliases`：

- **后台填写格式**：`cn=zh, tw=zt, jp=ja`（也支持 `cn=zh-cn`，支持 `=`、`:`、`->` 与中英文逗号/换行分隔）。
- **JSON 格式**：
  ```json
  "subdomainAliases": {
    "cn": "zh-cn",
    "tw": "zt",
    "jp": "ja"
  }
  ```
- **生效机制**：
  1. **仅影响当前站点**：不会污染其他站点的路由和 SEO `hreflang`。
  2. **自动替换默认子域名**：例如配置 `cn=zh` 后，该站点 SEO 输出 `href="https://cn.site.com/..."`，不再重复输出 `zh.site.com`，避免 Google Search Console 报 `hreflang` 冲突。
  3. **自动共享翻译缓存与纠错字典**：`cn=zh` 和 `cn=zh-cn` 底层 `lt_code` 均为 `zh`，直接复用 `cache/zh.json` 和 `zh` 人工纠错词典。

---

## 3. 链接重写、表单、Cookie 与回源头

### 3.1 HTML 链接与资源重写

代理会自动把指向源站的内部地址改写为当前语言子域名（`//<current-host>/...`），确保用户点击站内链接后停留在已翻译版本：

- **重写属性**：`[href]`、`[src]`、`form[action]`、`[srcset]`（支持响应式图片多尺寸列表）。
- **默认自动包含的源站域名**：`baseDomain`、`primaryHost`、`sourceUrl` 的主机名，加上手动填写的 `rewriteDomains`。
- **不会误改的地址**：
  - 外部域名与**其他语言子域名**（如 `https://ja.yourdomain.com/`）
  - 外部协议相对 CDN 地址（如 `//cdn.jsdelivr.net/...`）
  - 特殊协议：`mailto:`、`tel:`、`javascript:`、`data:`、`blob:`、`#anchor`
  - 位于 `.notranslate` 或 `[data-no-translate]` 内部的元素

### 3.2 重定向、非 GET 请求与状态码透传

- **301 / 302 / 303 / 307 / 308 重定向**：若 `Location` 指向源站域名，自动改写到当前语言子域名并保留查询参数与锚点；外链跳转保持原样。
- **表单与接口转发**：当 `allowProxyMethods: true`（默认）时，完整透传 `POST`、`PUT`、`PATCH`、`DELETE`、`OPTIONS` 请求体与 `Content-Type`（最大体积由 `server.maxBodySize` 控制，默认 `20mb`）。
- **HTTP 状态码透传**：源站返回 `404`、`403`、`410` 等状态码时原样返回对应状态码（若错误页是 HTML 同样会被翻译），不再强行变成 `500`。
- **上游压缩响应处理**：自动解码源站返回的 `gzip`/`br`/`deflate`，并剥离 hop-by-hop 及不匹配的 `Content-Encoding` / `Content-Length` 头，避免浏览器报 `ERR_CONTENT_DECODING_FAILED`。

### 3.3 Cookie 透传与域名改写

开启 `forwardCookies: true`（默认）时：
- 自动将浏览器请求中的 `Cookie` 转发给源站。
- 将源站响应中的 `Set-Cookie`（若 `Domain` 指向源站域名）自动改写为 `Domain=.<baseDomain>`，保证登录态、购物车与表单会话在翻译子域名下正常工作。
- 纯静态展示型站点可关闭 `forwardCookies: false` 以简化会话处理。

### 3.4 自定义回源请求头（`sourceHeaders`）

当源站部署在内网容器或反向代理后、校验特定 `Host` 或鉴权头时，可通过 `sourceHeaders` 附加/覆盖回源请求头：

```json
"sourceHeaders": {
  "Host": "www.yourdomain.com"
}
```

> **典型实战案例（Apache 2.4.25+ 返回 400 Bad Request）**：  
> 若 `sourceUrl` 是带下划线的 Docker 容器名（如 `http://my_site_web`），Apache 2.4.25+ 的严格 RFC 7230 校验会拒绝含下划线的 `Host: my_site_web` 并返回 `400`。在 `sourceHeaders` 中填入 `{"Host": "www.yourdomain.com"}` 即可立即解决。

---

## 4. SEO 与 RTL 自动适配

当站点开启 `seo: true`（默认）且路径不在 `ignorePaths` 中时，代理会自动执行以下 SEO 优化：

1. **语言声明**：更新 `<html lang="...">` 为当前语种标准 `hreflang`（如 `zh-Hans`、`zh-CN`、`ja`、`he`）。
2. **Canonical 与 OpenGraph**：自动将 `<link rel="canonical">`（若无则追加）与 `<meta property="og:url">` 指向当前语言子域名的完整 URL。
3. **全语种 `hreflang` 矩阵**：清理源站旧的 `alternate/hreflang` 标签，并重新生成：
   - 源语言主站链接（`hreflang="<sourceLang>"`）指向 `primaryHost`
   - 兜底默认链接（`hreflang="x-default"`）指向 `primaryHost`
   - 该站点所有已启用目标语言的子域名链接（自动跳过源语言自身，避免重复）
4. **协议控制（`publicProtocol`）**：
   - `"https"`（推荐）：固定输出 `https://`
   - `"http"`：固定输出 `http://`
   - `"auto"`：自动跟随前置反代传入的 `X-Forwarded-Proto`
5. **RTL 从右到左排版（`autoRtl`）**：开启 `autoRtl: true` 后，访问阿拉伯语（`ar`）或希伯来语（`iw`）时会自动在 `<html>` 上添加 `dir="rtl"`（默认关闭，防止未适配 RTL 的老站样式错位）。

---

## 5. 翻译模型后端与 Prompt 定制

代理兼容**任意 OpenAI Chat Completions 接口**（`/v1/chat/completions`），包括自建 vLLM、Ollama、LM Studio 以及各类云端模型服务：

- **无鉴权本地服务**：`apiKey` 留空 `""` 时不会发送 `Authorization` 头。
- **动态 `max_tokens`**：根据输入文本长度与 `contextWindow` 自动计算单次请求的 `max_tokens`，防止超出上下文长度报错。
- **受控并发与分块**：通过 `concurrency`（单页并发块数）、`maxCharChunk`、`maxItemsChunk` 平衡翻译速度与后端显存/限流压力。
- **Prompt 模板变量**：
  - `{{targetLanguage}}`：目标语言名称（如 `简体中文`、`日本語`、`English`）
  - `{{sourceLanguage}}`：源站语言名称
  - `{{text}}`：待翻译文本段
- **系统提示词与扩展头**：可选配置 `systemPrompt`（适合通用大模型约束术语风格）和 `extraHeaders`。
- **环境变量优先级**：`TRANSLATION_API_URL`、`TRANSLATION_API_KEY`（或 `TRANSLATION_API_TOKEN`）、`TRANSLATION_MODEL` 优先于 `config.json`。

---

## 6. 翻译缓存与人工纠错机制

### 6.1 解析优先级与同页去重

页面内每个待翻译文本会先去除首尾空白并按小写归一化为缓存 Key，按以下顺序处理：

1. **人工纠错字典**（`translation_corrections.json`）：先查当前目标语种，再查 `_global` 全局表；命中立即返回，优先级最高。
2. **内存短语缓存**（`cache/<lang>.json`）：命中直接返回并累加命中次数 `c`，零 API 调用。
3. **同页去重合并**：同一页面内重复出现的相同文本（例如导航栏、重复按钮、页脚）会合并成 **1 条**推理请求，返回后一次性回填所有节点。
4. **调用翻译 API**：翻译成功且通过脏数据校验后写入内存缓存（原文长度超过 `maxPhraseLength` 默认 3000 字符的不落盘缓存），并将该语种标记为脏（`dirtyLangs`）。

### 6.2 持久化、容错与清理

- **启动顺序保障**：服务启动时先完整加载纠错字典与所有语言缓存，**加载完毕后才对外监听端口**，避免重启瞬间大缓存未就绪导致流量穿透打爆翻译 API。
- **单文件隔离容错**：若某个缓存文件意外损坏，仅跳过该文件并报错，不影响其他语种正常加载。
- **原子增量落盘**：按 `saveIntervalMs`（默认 1 小时）仅把有变更的语种先写入 `<lang>.json.tmp` 再 `rename` 原子替换 `<lang>.json`，防止写盘中途掉电或 OOM 损坏原缓存。
- **容量自动淘汰**：单语种词条数超过 `cleanupThreshold`（默认 600,000）时，按命中次数 `c` 自动淘汰最低频的 20%。
- **启动清理脚本（`clean_cache.js`）**：每次容器启动前自动扫描 `cache/*.json`，剔除空译文、原文等于译文或含 `[object Object]` 的脏条目（同样采用 `.tmp` 原子替换）。

### 6.3 人工纠错字典格式

```json
{
  "zh": {
    "acme corp": "艾克米公司"
  },
  "ja": {
    "acme corp": "アクメ株式会社"
  },
  "global brand": "GlobalBrand"
}
```
> 顶层字符串键值会自动归入 `_global` 全局生效；语言对象内仅对对应目标语种生效。

---

## 7. 管理后台与实时日志

管理后台运行在独立端口（默认 `4000`），与翻译代理端口（默认 `8080`）完全隔离：

- **安全默认**：未设置 `admin.password`（且未传 `ADMIN_PASSWORD` 环境变量）时自动跳过启动后台。
- **认证保护**：`crypto.timingSafeEqual` 常量时间密码比对、单 IP 15 分钟最多 10 次失败限流、`HttpOnly; SameSite=Lax` 会话 Cookie、API Key 全程脱敏展示（留空保存不覆盖原密钥）。
- **六大功能模块**：
  1. **状态总览**：运行时长、请求总数、短语缓存命中率、进程内存（RSS/Heap）、各语种缓存条数与未落盘状态、快捷按钮（立即落盘缓存 / 重载纠错字典 / 切换调试日志）。
  2. **实时日志**：基于 SSE（`/api/logs/stream`）的深色终端日志流，保留最近 500 条历史缓冲，支持级别筛选、关键词过滤、暂停/继续与自动滚动。
     - **`debug: false`（默认）**：容器日志和后台实时日志**只打印 HTML 翻译请求**及 `SYS` / `ADMIN` / `CACHE` / `API` / `WARN` / `ERROR`，不会被静态图片/CSS/JS 刷屏。若高流量下希望进一步降低磁盘写入，可设 `ACCESS_LOG=false`（或 `server.accessLog: false`），容器 stdout 将不再写入正常 `[PROXY] INFO` 访问记录，但后台「实时日志」依然完整实时可见。
     - **`debug: true`**：开启后同步输出 `[asset]` 静态资源、`[pass]` 透传与 `30x` 重定向明细，方便排查。
  3. **站点管理**：可视化增删改站点，内置带国旗图标的语种多选框与子域名别名配置，保存后写入 `config.json` 并**热生效（无需重启）**。
  4. **翻译服务**：在线调整推理节点、模型、并发、超时与 Prompt 模板，内置**一键测试翻译连通性**并显示实际译文与耗时。
  5. **人工纠错**：表格与原始 JSON 双模式编辑 `translation_corrections.json`，保存即热生效。
  6. **缓存管理**：按语种与关键词检索内存缓存（分页限流防卡顿），支持单条修改、删除并按需落盘。

---

## 8. WordPress / Joomla 语言切换模块

在 `plugins/dist/` 下提供 3 个开箱即用的安装包（已内置 `16px / 24px / 32px` 全套国旗图标）：

| 安装包 | 适用平台 | 放置方式 |
| --- | --- | --- |
| `plugins/dist/mtp-language-switcher-wordpress.zip` | WordPress 5.0+ (PHP 7.4+) | 全局悬浮按钮 / 短代码 `[mtp_language_switcher]` / 小工具 |
| `plugins/dist/mod_mtp_language_switcher-joomla.zip` | Joomla 3 / 4 / 5 | 模块管理发布到模板位置（支持悬浮/下拉/国旗行） |
| `plugins/dist/mod_mtp_language_switcher-joomla15.zip` | Joomla 1.5 | 老版本 Joomla 兼容模块 |

- 外层自带 `class="notranslate" data-no-translate="1"`，防止被代理翻译或重写链接。
- 前端轻量脚本根据浏览器真实 `window.location.hostname` 自动高亮当前语种（解决反向代理后 PHP 只能看到源站 `Host` 的问题）。
- 支持与代理一致的 `subdomain_aliases`（如 `cn=zh`）与当前页面路径/查询参数保留。

---

## 9. 健康检查、运维命令与 FAQ

### 9.1 健康检查接口

- 地址：`GET http://<代理地址>:8080/_proxy_health`（可通过 `server.healthCheckPath` 自定义或设为 `false` 关闭）
- 返回示例：
  ```json
  {
    "status": "ok",
    "sites": [{ "name": "My Site", "baseDomain": "yourdomain.com", "sourceLang": "en" }],
    "cachedLanguages": 23
  }
  ```

### 9.2 `deploy.sh` 运维命令速查

```bash
./deploy.sh                  # 首次安装引导或启动容器
./deploy.sh --yes            # 非交互静默启动（配合环境变量）
./deploy.sh update           # git pull 并本地重建更新容器
./deploy.sh update --pull    # 拉取 GHCR 预构建镜像更新容器
./deploy.sh reconfigure      # 重新配置端口/绑定地址/内存/外部 Docker 网络
./deploy.sh status           # 查看容器状态、内存占用与健康检查
./deploy.sh logs [行数]      # 实时查看容器日志
./deploy.sh restart          # 重启容器并等待缓存就绪
./deploy.sh stop             # 停止并移除容器
./deploy.sh clean-cache      # 手动运行缓存清理脚本
```

### 9.3 常见问题排查（FAQ）

1. **访问翻译子域名时源站报 `400 Bad Request`（Apache 2.4.25+）**
   - 原因：`sourceUrl` 使用了带下划线的内网容器名（如 `http://my_web`），Apache 拒绝带下划线的 `Host` 头。
   - 解决：在后台站点管理的 `sourceHeaders` 中填写 `{"Host": "www.yourdomain.com"}` 并保存热生效。

2. **后台「实时日志」卡住或延迟很久才吐出一大段**
   - 原因：前置 Nginx / NPM 开启了响应缓冲，把 SSE 事件流攒在一起发送。
   - 解决：在管理后台对应的 Nginx `location /` 中添加：
     ```nginx
     proxy_buffering off;
     proxy_cache off;
     proxy_read_timeout 3600s;
     ```

3. **大缓存（1GB 以上）启动或落盘时进程 OOM**
   - 解决：运行 `./deploy.sh reconfigure` 将 `MAX_OLD_SPACE_SIZE` 调大到 `8192`（8GB），为缓存加载与 JSON 序列化留足 GC 余量。

4. **高流量站点如何降低代理负载**
   - 建议在前置 Nginx 或 Cloudflare 为常见静态后缀（`.css`、`.js`、`.png`、`.jpg`、`.gif`、`.webp`、`.woff2` 等）配置缓存或直接回源分流，只将 HTML 页面和动态请求转发至 `Multilingual-Translation-Proxy:8080`。
