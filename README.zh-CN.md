# Multilingual Translation Proxy

[English](README.md) | **简体中文**

一个轻量、高性能的开源 **LLM 多语言反代翻译引擎**。无需修改原网站代码，只需配置好目标域名与任意 OpenAI 兼容的翻译接口，即可把**任意网站**变成支持 25+ 种语言、SEO 友好的多语言版本（如 `zh.yourdomain.com`、`ja.yourdomain.com`、`en.yourdomain.com`）。

> 完整功能说明、HTML 跳过翻译标记、多站点别名、SEO、缓存机制与 FAQ 请见：[功能详细文档（docs/FEATURES.zh-CN.md）](docs/FEATURES.zh-CN.md)。

## 核心特性

- **零侵入多语言化**：通过子域名反向代理，实时解析并翻译 HTML 页面内容，静态资源与非 HTML 请求自动透传。
- **任意网站 & 多站点支持**：一个实例即可同时托管一个或多个站点，支持任意源语言（英译中、中译英、日/法/阿等）、HTTP / HTTPS 回源、自定义回源请求头与按站点子域名别名（如 `cn=zh`、`tw=zt`）。
- **任意 OpenAI 兼容翻译后端**：原生兼容任何提供 `/v1/chat/completions` 接口的自建或云端大模型服务（如 vLLM、Ollama、OpenAI 兼容 API 等），无任何默认模型绑定。
- **SEO 友好**：自动注入/更新 `<html lang>`、`canonical`、`og:url` 以及全语种 `hreflang` 标签（含 `x-default`），自动透传源站 HTTP 状态码（如 `404`）。
- **高性能翻译缓存**：
  - 同页重复文本自动合并去重（同一短语只推理 1 次）
  - 内存短语缓存 + 按语言脏标记定时持久化，避免重复调用翻译 API
  - 启动前自动运行 `clean_cache.js` 清理无效或损坏缓存
- **完整反代兼容**：支持重写站内链接（`href` / `src` / `action` / `srcset`）、301/302 重定向、表单与 `POST`/`PUT`/`DELETE` 请求、Cookie 域重写，自动处理上游 gzip 压缩响应。
- **人工术语纠错**：通过 `translation_corrections.json` 对品牌名、专有名词进行精准覆盖。
- **内置轻量管理后台**：独立管理端口（默认 `4000`）+ 密码登录，支持实时日志流（SSE）、带国旗图标的语种多选、站点与翻译服务热更新、一键连通性测试、人工纠错管理与内存缓存单条查改删。
- **配套 WordPress / Joomla 语言切换插件**：内置国旗图标，可直接上传安装。

---

## 快速开始（推荐使用 `deploy.sh` 一键部署）

### 1. 克隆并一键启动

```bash
git clone https://github.com/lausmph-investing/Multilingual-Translation-Proxy.git
cd Multilingual-Translation-Proxy
./deploy.sh
```

`deploy.sh` 会自动完成：
- 检查 Docker / Docker Compose 环境
- 初始化 `config.json`、`translation_corrections.json`、`cache/`、`logs/`（**绝不覆盖已有配置和缓存**）
- 交互式引导配置容器名（默认 `Multilingual-Translation-Proxy`）、端口（默认代理 `8080` / 后台 `4000`）、内存上限、外部 Docker 网络（如 `web-common`）与后台登录密码（回车自动生成强密码）
- 构建或拉取 GHCR 预构建多架构镜像（`ghcr.io/lausmph-investing/multilingual-translation-proxy:latest`，拉取失败自动回退本地构建）并启动容器，自动轮询 `/_proxy_health` 直到缓存加载完成并就绪

默认模板中**不包含任何预设网站或预设翻译模型**。启动后直接打开管理后台 `http://127.0.0.1:4000` 登录，即可在界面里添加站点和翻译模型并热生效。

### 2. 日常运维与升级命令

```bash
./deploy.sh status          # 查看容器状态、内存占用与健康检查
./deploy.sh logs            # 实时跟踪容器日志（可传行数如 ./deploy.sh logs 200）
./deploy.sh update          # 拉取最新 GHCR 预构建镜像（并同步 git 代码）重启容器
./deploy.sh update --build  # 强制从本地 Dockerfile 重新构建并重启容器
./deploy.sh reconfigure     # 重新交互配置端口、内存或外部 Docker 网络
./deploy.sh restart         # 重启容器并等待缓存加载就绪
./deploy.sh stop            # 停止并移除容器
./deploy.sh clean-cache     # 手动执行缓存脏数据清理
```

支持非交互一键静默部署（适合脚本/CI）：

```bash
ADMIN_PASSWORD=your-strong-pass MAX_OLD_SPACE_SIZE=8192 DOCKER_NETWORK=web-common ./deploy.sh --yes
```

> 也可以直接用 Node.js 本地运行（需 Node >= 18）：`cp config.example.json config.json && npm install && npm start`。

### Portainer 一键粘贴 Stack（无需提前 SSH 建文件）

如果你直接通过 Portainer Web Editor 部署，无需挂载单文件（避免 `EISDIR` 目录报错），只需挂载一个目录或命名卷并设置 `DATA_DIR=/app/data`，首次启动会自动初始化 `config.json`、`translation_corrections.json` 和 `cache/`：

```yaml
services:
  multilingual-translation-proxy:
    image: ghcr.io/lausmph-investing/multilingual-translation-proxy:latest
    container_name: Multilingual-Translation-Proxy
    ports:
      - "8080:8080"
      - "127.0.0.1:4000:4000"
    volumes:
      - mtp_data:/app/data
    environment:
      - NODE_ENV=production
      - DATA_DIR=/app/data
      - ADMIN_PASSWORD=change-me-strong-password
      - NODE_OPTIONS=--max-old-space-size=4096
    restart: always

volumes:
  mtp_data:
```

### 3. 本地测试验证

```bash
# 健康检查
curl http://localhost:8080/_proxy_health

# 用 Host 头模拟子域名访问
curl -H "Host: zh.yourdomain.com" http://localhost:8080/
```

### 4. 配置 DNS 与 HTTPS 反向代理

1. 为你的域名添加泛解析记录：`*.yourdomain.com` -> 指向你的服务器 IP（或按需添加 `zh.yourdomain.com`、`ja.yourdomain.com` 等）。
2. 在前置反向代理（Nginx / Caddy / Cloudflare / NPM）中将对应语言子域名转发到本服务的 `8080` 端口，并保留原始 `Host` 头：

```nginx
server {
    listen 443 ssl http2;
    server_name ~^(zh|zt|ja|ko|es|fr|de|ru|ar)\.yourdomain\.com$;

    ssl_certificate     /path/to/fullchain.pem;
    ssl_certificate_key /path/to/privkey.pem;

    location / {
        proxy_pass http://Multilingual-Translation-Proxy:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_read_timeout 120s;
    }
}
```

---

## 配置说明 (`config.json`)

### `translation`（翻译服务配置）

| 字段 | 说明 | 默认值 |
| --- | --- | --- |
| `apiUrl` | OpenAI 兼容的 Chat Completions 接口地址 | `""`（需配置） |
| `apiKey` | Bearer Token（本地无鉴权服务可留空 `""`） | `""` |
| `model` | 翻译模型名称（按你接入的后端填写） | `""`（需配置） |
| `timeoutMs` | 单次翻译请求超时（毫秒） | `90000` |
| `concurrency` | 单页并发翻译块数 | `12` |
| `maxCharChunk` | 单块最大字符数 | `1000` |
| `maxItemsChunk` | 单块最多包含的文本条数 | `1` |
| `contextWindow` | 模型上下文长度，用于动态计算 `max_tokens` | `4096` |
| `temperature` | 采样温度 | `0` |
| `systemPrompt` | 可选系统提示词 | `""` |
| `promptTemplate` | 用户提示词模板，支持 `{{targetLanguage}}`、`{{sourceLanguage}}`、`{{text}}` | 见 `config.example.json` |
| `extraHeaders` | 附加到翻译请求的自定义 HTTP 请求头 | `{}` |

### `sites`（站点数组，支持配置多个网站）

| 字段 | 说明 | 默认值 |
| --- | --- | --- |
| `name` | 站点显示名称 | `baseDomain` |
| `baseDomain` | 站点根域名（如 `yourdomain.com`，自动匹配 `*.yourdomain.com`） | **必填** |
| `primaryHost` | 源语言主站域名（用于 SEO `x-default` 和 `hreflang`） | `www.<baseDomain>` |
| `sourceUrl` | 源站回源地址（支持公网 `https://...` 或 Docker 内网 `http://web`） | **必填** |
| `sourceLang` | 源站语言代码（如 `en`、`zh`、`ja` 等） | `"en"` |
| `publicProtocol` | SEO 标签使用的协议（`"https"`、`"http"` 或 `"auto"`） | `"https"` |
| `rewriteDomains` | 需要重写为当前语言子域名的源站域名列表（自动包含 `baseDomain`、`primaryHost` 和 `sourceUrl` 主机名） | `[]` |
| `ignorePaths` | 跳过翻译与 SEO 注入的路径前缀（如 `["/admin", "/api"]`） | `[]` |
| `allowedHosts` | 额外允许的主机名或通配符（如 `["*.test.local"]`） | `[]` |
| `enabledLanguages` | 仅启用的语言子域名数组（如 `["zh", "ja", "es"]`）；`null` 表示启用全部语言 | `null` |
| `subdomainAliases` | 按站点自定义子域名别名映射（如 `{"cn": "zh", "tw": "zt", "jp": "ja"}`），自动替换默认子域名并共享目标语种缓存 | `{}` |
| `seo` | 是否自动注入 `canonical`、`og:url` 和 `hreflang` 标签 | `true` |
| `autoRtl` | 访问阿拉伯语/希伯来语等 RTL 语言时是否自动给 `<html>` 添加 `dir="rtl"` | `false` |
| `forwardCookies` | 是否透传 `Cookie` 并自动重写 `Set-Cookie` 域名 | `true` |
| `allowProxyMethods` | 是否允许转发非 GET/HEAD 请求（如 POST 表单/接口） | `true` |
| `sourceHeaders` | 回源时附加/覆盖的请求头（例如内网 Apache 容器名含下划线时填写 `{"Host": "www.yourdomain.com"}`） | `{}` |
| `skipTags` | 不翻译文本内容的 HTML 标签列表 | `["script", "style", "noscript", "textarea", "template"]` |

### 环境变量覆盖

以下环境变量优先于 `config.json`，适合在 CI / Portainer / Kubernetes 中安全注入密钥：

- `DATA_DIR`：单目录持久化路径（如 `/app/data`），首次启动自动初始化 `config.json`、`translation_corrections.json` 与 `cache/`
- `CONFIG_PATH`：指定配置文件路径（默认 `$DATA_DIR/config.json` 或 `./config.json`）
- `PORT`：覆盖翻译代理监听端口（默认 `8080`）
- `DEBUG`：`true` / `1` 开启详细调试日志
- `ACCESS_LOG`：`false` / `0` 关闭容器 stdout 中的普通 `[PROXY] INFO` 访问日志以降低高流量磁盘 I/O（后台「实时日志」依然完整可见）
- `TRANSLATION_API_URL`：覆盖 `translation.apiUrl`
- `TRANSLATION_API_KEY`（或 `TRANSLATION_API_TOKEN`）：覆盖 `translation.apiKey`
- `TRANSLATION_MODEL`：覆盖 `translation.model`
- `CACHE_DIR`：覆盖缓存目录路径
- `CORRECTIONS_FILE`：覆盖人工纠错字典路径
- `ADMIN_ENABLED`：`true` / `false` 开关管理后台
- `ADMIN_PORT`：覆盖管理后台监听端口（默认 `4000`）
- `ADMIN_HOST`：覆盖管理后台监听地址（默认 `0.0.0.0`）
- `ADMIN_PASSWORD`：覆盖 `admin.password` 登录密码

---

## 管理后台（默认端口 4000）

项目内置了单页管理后台，运行在独立端口（默认 `4000`），与 `8080` 端口的翻译代理完全隔离：

1. 在 `config.json` 中设置 `admin.password`（或通过环境变量 `ADMIN_PASSWORD` 传入）。**未设置密码时默认不启动后台，防止裸奔。**
2. 浏览器访问 `http://127.0.0.1:4000`（或通过 Nginx / NPM 单独绑定管理域名并反代至容器 `4000` 端口）：

```nginx
server {
    listen 443 ssl http2;
    server_name proxy-admin.yourdomain.com;

    ssl_certificate     /path/to/fullchain.pem;
    ssl_certificate_key /path/to/privkey.pem;

    location / {
        proxy_pass http://Multilingual-Translation-Proxy:4000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Real-IP $remote_addr;
        # 确保实时日志（SSE）不被缓冲
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
    }
}
```

### 后台功能
- **状态总览**：运行时间、请求统计、缓存命中率、各语种缓存词条数，支持一键手动落盘缓存与重载纠错字典。
- **实时日志**：深色终端日志流（SSE 实时推送），默认仅输出 HTML 翻译请求与系统/异常日志，支持级别筛选、关键词过滤、暂停/继续与自动滚动。
- **站点管理**：可视化增删改 `sites`（支持带国旗图标的语种多选框与按站点子域名别名），保存后写入 `config.json` 并立即热生效，无需重启容器。
- **翻译服务**：在线修改 `apiUrl` / `apiKey`（脱敏显示）/ `model` / 并发参数，支持一键测试模型连通性与翻译效果。
- **人工纠错**：可视化管理 `translation_corrections.json`，保存后即时生效。
- **缓存管理**：按语种与关键词检索内存缓存词条，支持单条修正或删除。

---

## 控制哪些内容不翻译

在源站 HTML 中，给任意元素加上 `.notranslate` 类名或 `data-no-translate` 属性，代理将跳过该元素及其子节点的文本翻译和链接重写（适合语言切换菜单、品牌 Logo、代码块等）：

```html
<div class="notranslate" data-no-translate="1">
  <a href="https://www.yourdomain.com">English</a>
  <a href="https://zh.yourdomain.com">简体中文</a>
  <a href="https://ja.yourdomain.com">日本語</a>
</div>

更多 HTML 跳过规则（`skipTags`、`ignorePaths`、内置数字/哈希/邮箱/网址智能跳过与脏译文拦截）详见 [功能详细文档](docs/FEATURES.zh-CN.md#1-html-翻译范围与跳过标记)。
```

---

## 配套 CMS 语言切换模块（内置国旗图标）

项目提供了可直接上传安装的语言切换插件/模块压缩包（已打包 `16px / 24px / 32px` 全套国旗图标，自带 `notranslate` 与 `data-no-translate` 防误译标记，支持子域名别名与浏览器端自动高亮当前语种；也可在 [GitHub Releases](https://github.com/lausmph-investing/Multilingual-Translation-Proxy/releases/latest) 页面下载）：

- **WordPress 插件**：[点击下载 `mtp-language-switcher-wordpress.zip`](https://github.com/lausmph-investing/Multilingual-Translation-Proxy/raw/main/plugins/dist/mtp-language-switcher-wordpress.zip)
  - 后台 **插件 → 安装插件 → 上传插件** 安装并启用。
  - 在 **设置 → Translation Switcher** 中配置根域名、启用的语种（带图标多选框）、子域名别名与样式。
  - 支持 3 种展示方式：一键开启全局悬浮按钮、短代码 `[mtp_language_switcher]`、以及小工具（外观 → 小工具）。
- **Joomla 3 / 4 / 5 模块**：[点击下载 `mod_mtp_language_switcher-joomla.zip`](https://github.com/lausmph-investing/Multilingual-Translation-Proxy/raw/main/plugins/dist/mod_mtp_language_switcher-joomla.zip)
  - 后台 **扩展 → 管理 → 安装** 上传安装，在模块管理中发布到对应模板位置并勾选启用语种。
- **Joomla 1.5 模块**：[点击下载 `mod_mtp_language_switcher-joomla15.zip`](https://github.com/lausmph-investing/Multilingual-Translation-Proxy/raw/main/plugins/dist/mod_mtp_language_switcher-joomla15.zip)
  - 针对老版本 Joomla 1.5 站点兼容打包，同样内置全部国旗图标与下拉/图标/悬浮样式。

---

## 人工纠错词典 (`translation_corrections.json`)

按目标语言代码配置固定译文（匹配时自动忽略前后空格和大小写），优先级高于模型翻译与缓存：

```json
{
  "zh": {
    "my brand": "我的品牌"
  },
  "ja": {
    "my brand": "マイブランド"
  }
}
```

---

## 缓存与运维

- 缓存按目标语言分文件存储在 `cache/<lang>.json`。
- 服务按 `cache.saveIntervalMs`（默认每小时）仅将有新增词条的语言增量落盘。
- 每次启动前可运行 `node clean_cache.js` 清理空译文、原文等于译文或损坏的缓存条目。

## License

MIT
