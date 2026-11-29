# 萬模關 Konduit

**一個端點,接上所有大型語言模型的輕量級個人 AI API 閘道。**

[English](README.md) | 正體中文

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/deregut/konduit)
[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https://github.com/deregut/konduit&env=ADMIN_TOKEN,UPSTASH_REDIS_REST_URL,UPSTASH_REDIS_REST_TOKEN&envDescription=Admin%20password%20and%20Upstash%20Redis%20REST%20credentials&project-name=konduit)
[![Deploy to Netlify](https://www.netlify.com/img/deploy/button.svg)](https://app.netlify.com/start/deploy?repository=https://github.com/deregut/konduit)

萬模關(Konduit)站在你的 Agent/App 與所有 LLM 供應商之間。只要把任何相容 OpenAI 或 Anthropic 的客戶端指向同一個網址、用同一把金鑰,萬模關就會挑選健康的上游、輪替你的 API 金鑰、在供應商故障時自動切換,並記錄每個客戶端的用量。

- **一個端點,兩種協定**:相容 OpenAI 的 `/v1/chat/completions`、`/v1/models`、`/v1/embeddings`,以及相容 Anthropic 的 `/v1/messages`,支援串流、工具/函式呼叫與視覺(圖片)。
- **原生供應商**:OpenAI、Anthropic、Google Gemini、OpenRouter,以及任何相容 OpenAI 的中轉站(自訂 Base URL)。
- **內建雙向轉換**:OpenAI ⇄ Anthropic(訊息、系統提示、工具與 tool_calls、圖片、SSE 串流事件、用量、停止原因),以及 OpenAI ⇄ Gemini。
- **高可用路由**:供應商與模型各有優先級;多金鑰池自動輪替;遇 429/5xx 以指數退避冷卻(遵守 `Retry-After`);跨供應商鏈式故障轉移並防止迴圈(已造訪集合+最大跳數);每個 provider:model 目標各有熔斷器(關閉/開啟/半開);智慧路由綜合優先級、健康度、延遲與權重。
- **模型別名**:一個別名對應一串有順序的 `provider:model` 目標,例如 `smart → anthropic:claude-sonnet-4-5, openrouter:anthropic/claude-sonnet-4.5, openai:gpt-5`。
- **客戶端金鑰**:可為每個 Agent/App 發行獨立金鑰,設定允許的模型(支援萬用字元),以及選用的每分鐘請求數、每日請求數、每月 Token 上限、到期日與啟用/停用。
- **用量監控**:依金鑰/供應商/模型統計請求數、Token、錯誤與延遲,以每小時為單位儲存,並在管理後台以圖表呈現。
- **管理後台**:由閘道本身提供,支援英文/正體中文切換,手機也好用。可管理金鑰池、供應商、模型(可從上游取得模型清單)、別名、客戶端金鑰,查看用量圖表、即時串流測試台、健康與熔斷狀態,設定 Telegram/Slack 告警,一鍵匯出/匯入備份。
- **三種部署方式、同一套 TypeScript 核心**(以 [Hono](https://hono.dev) 建構):Cloudflare Workers + D1(免費,推薦)、Vercel/Netlify + Upstash Redis(免費)、Docker/Node + SQLite(可選 Redis)。
- **不使用任何 AI SDK**:上游呼叫全部以原生 `fetch` 實作,未使用 Vercel AI SDK 或 Vercel AI Gateway。

---

## 目錄

1. [部署](#部署)
   - [Cloudflare Workers + D1(推薦)](#1-cloudflare-workers--d1推薦)
   - [Vercel + Upstash Redis](#2-vercel--upstash-redis)
   - [Netlify + Upstash Redis](#3-netlify--upstash-redis)
   - [Docker/自架](#4-docker自架vpsnas)
2. [首次設定](#首次設定)
3. [環境變數](#環境變數)
4. [連接 Agent 與 App](#連接-agent-與-app)
5. [路由機制](#路由機制)
6. [儲存與用量統計](#儲存與用量統計)
7. [備份與遷移](#備份與遷移)
8. [安全性](#安全性)
9. [架構](#架構)
10. [開發](#開發)
11. [限制與注意事項](#限制與注意事項)

---

## 部署

所有部署方式都需要 **`ADMIN_TOKEN`**,也就是管理後台(`/admin`)的密碼。請用一組夠長的隨機字串,例如 `openssl rand -hex 24`。

### 1. Cloudflare Workers + D1(推薦)

免費方案即可滿足個人使用。D1 是主要儲存,存放設定、上游金鑰、別名、客戶端金鑰與每小時用量。熔斷與冷卻狀態保存在 isolate 記憶體中,因此不會為了追蹤健康狀態而每個請求都寫入儲存;也可以選擇開啟輕量持久化(每分鐘最多寫入一次)。

**一鍵部署**:按上方 **Deploy to Cloudflare**。Cloudflare 會把專案複製到你的 GitHub 帳號、建立 D1 資料庫、執行 migration(`deploy` 指令稿)並完成部署。之後設定密碼:

```bash
npx wrangler secret put ADMIN_TOKEN
```

**手動部署:**

```bash
git clone https://github.com/deregut/konduit && cd konduit
npm install
npx wrangler login

# 1) 建立 D1 資料庫,並把輸出的 database_id 貼到 wrangler.toml
npx wrangler d1 create konduit-db

# 2) 套用資料表結構(migrations/0001_init.sql)
npx wrangler d1 migrations apply DB --remote

# 3) 設定管理員密碼
npx wrangler secret put ADMIN_TOKEN

# 4) 部署
npx wrangler deploy
```

打開 `https://konduit.<你的子網域>.workers.dev/admin`。

**本機開發:**

```bash
cp .dev.vars.example .dev.vars          # 設定 ADMIN_TOKEN
npx wrangler d1 migrations apply DB --local
npx wrangler dev                        # http://localhost:8787/admin
```

補充:
- Worker 在 isolate 啟動時也會執行 `CREATE TABLE IF NOT EXISTS`,所以就算漏跑 migration 也能運作。若你只想依賴 migration,可設 `D1_AUTO_MIGRATE=false`。
- 之後若要調整資料表結構,新增 `migrations/0002_*.sql`,再執行 `npx wrangler d1 migrations apply DB --remote`。
- 使用自訂網域時不需要其他設定,後台與 API 共用同一個來源。

### 2. Vercel + Upstash Redis

萬模關以單一 **Edge Function**(`api/index.ts`)執行。Edge Function 會以串流方式回應,長回覆不會被 Node Function 的逾時切斷。Edge Function 必須在 25 秒內開始回應,之後最多可串流 300 秒。

1. 到 [Upstash](https://console.upstash.com) 建立免費 Redis 資料庫。也可以從 Vercel Marketplace(Storage → Upstash)加入,它會自動注入 `KV_REST_API_URL`/`KV_REST_API_TOKEN`,萬模關兩種命名都接受。
2. 按上方 **Deploy with Vercel**,或在 Vercel 後台匯入專案。
3. 設定環境變數:
   - `ADMIN_TOKEN`
   - `UPSTASH_REDIS_REST_URL`、`UPSTASH_REDIS_REST_TOKEN`(或 `KV_REST_API_*` 那一組)
4. 部署後打開 `https://<專案>.vercel.app/admin`。

`vercel.json` 會把所有路徑改寫到 `/api`,所以 `/v1/*`、`/admin` 等全部由閘道處理。

### 3. Netlify + Upstash Redis

萬模關以 Netlify **Edge Function**(Deno,支援串流)執行,建置時會打包成 `netlify/edge-functions/konduit.js`。

1. 建立 Upstash Redis 資料庫(同上)。
2. 按上方 **Deploy to Netlify**,或匯入專案。`netlify.toml` 已設定建置指令 `npm run build:netlify` 與發佈目錄 `public`。
3. 在 Site configuration → Environment variables 加入 `ADMIN_TOKEN`、`UPSTASH_REDIS_REST_URL`、`UPSTASH_REDIS_REST_TOKEN`。
4. 重新部署後打開 `https://<站點>.netlify.app/admin`。

### 4. Docker/自架(VPS、NAS)

常駐的 Node 程序沒有 Serverless 的時間限制,很適合長時間串流與 Agent 迴圈。預設使用 **SQLite**(透過 Node 內建的 `node:sqlite`,不需要編譯原生模組),資料存在 `/data` volume。

```bash
git clone https://github.com/deregut/konduit && cd konduit
echo "ADMIN_TOKEN=$(openssl rand -hex 24)" > .env
docker compose up -d --build
# → http://<主機>:8787/admin
```

其他儲存選項(設定 `STORAGE`):

| `STORAGE` | 使用的儲存 |
|---|---|
| `sqlite`(預設) | `DATA_DIR/konduit.db`(Docker 中為 `/data`) |
| `file` | 單一 JSON 檔 `DATA_DIR/konduit.json` |
| `redis` | `REDIS_URL`(透過 `ioredis`,映像檔已內建),並取消註解 `docker-compose.yml` 裡的 `redis` 服務 |
| `upstash` | `UPSTASH_REDIS_REST_URL`/`UPSTASH_REDIS_REST_TOKEN` |
| `memory` | 不持久化(僅供測試) |

**不使用 Docker**(Node ≥ 22.13):

```bash
npm install
npm run build:node
ADMIN_TOKEN=... node dist/node/server.mjs      # 預設 PORT 為 8787
```

建議放在反向代理(Caddy、nginx、Traefik)後面以提供 TLS,並對 `/v1/*` 關閉回應緩衝;萬模關已自動送出 `X-Accel-Buffering: no`。

---

## 首次設定

1. 打開 `/admin`,用 `ADMIN_TOKEN` 登入。
2. **供應商 → + 新增供應商**:選擇類型,貼上一或多把 API 金鑰(每行一把),然後儲存。OpenAI、Anthropic、Gemini、OpenRouter 的 Base URL 可以不填;`openai-compatible` 中轉站則必須填寫,例如 `https://my-relay.example.com/v1`。
3. 選 **編輯 → 從上游取得**,載入供應商的模型清單,勾選需要的模型後儲存。若中轉站什麼模型都接,可開啟「接受未列出的模型名稱」。
4. *(選用)* **模型別名**:例如建立 `smart`,依故障轉移順序填入目標:
   ```
   anthropic:claude-sonnet-4-5
   openrouter:anthropic/claude-sonnet-4.5
   openai:gpt-5
   ```
5. **客戶端金鑰 → + 新增客戶端金鑰**:立即複製金鑰,它只會顯示一次。
6. **測試台**:送出測試訊息(可選串流)。狀態列會顯示由哪個供應商與模型回應、嘗試了幾次。

---

## 環境變數

| 變數 | 適用 | 說明 |
|---|---|---|
| `ADMIN_TOKEN` | 全部 | **必填**,管理員密碼。未設定時後台與管理 API 會停用。 |
| `CORS_ORIGINS` | 全部 | 以逗號分隔、允許從瀏覽器呼叫 `/v1/*` 的來源,會覆寫後台設定。預設 `*`。 |
| `CONFIG_CACHE_TTL_MS` | 全部 | 每個執行個體快取設定的時間。預設 10000(Node 為 5000)。 |
| `USAGE_FLUSH_MS` | 全部 | 用量寫入的最小間隔。Serverless 預設 0(每次請求後透過 `waitUntil` upsert 一次),Node 預設 5000。 |
| `D1_AUTO_MIGRATE` | Cloudflare | 設為 `false` 可略過 isolate 啟動時的 `CREATE TABLE IF NOT EXISTS`。 |
| `UPSTASH_REDIS_REST_URL`、`UPSTASH_REDIS_REST_TOKEN` | Vercel、Netlify、Node | Upstash REST 憑證,也接受 `KV_REST_API_URL`/`KV_REST_API_TOKEN`。 |
| `REDIS_PREFIX` | Redis/Upstash | 鍵名前綴(預設 `konduit`)。 |
| `STORAGE` | Node | `sqlite`/`file`/`redis`/`upstash`/`memory`。 |
| `DATA_DIR`、`SQLITE_PATH`、`FILE_PATH` | Node | 資料位置(預設 `./data`,Docker 中為 `/data`)。 |
| `REDIS_URL` | Node | 搭配 `STORAGE=redis` 使用。 |
| `PORT`、`HOST` | Node | 監聽位址(預設 `0.0.0.0:8787`)。 |

路由參數(最大嘗試次數、冷卻、熔斷門檻、逾時、用量保留天數)與告警管道,都在後台 **設定** 頁調整,並與其他設定一起儲存。

---

## 連接 Agent 與 App

萬模關在同一個 Base URL 上同時支援兩種協定:

| 客戶端類型 | Base URL | 金鑰 |
|---|---|---|
| 相容 OpenAI | `https://<閘道>/v1` | `Authorization: Bearer sk-kd-…` |
| 相容 Anthropic | `https://<閘道>`(客戶端會自動加上 `/v1/messages`) | `x-api-key: sk-kd-…` 或 `Authorization: Bearer sk-kd-…` |

`model` 欄位可以填**別名**(`smart`)、任一已啟用供應商列出的模型 ID(`gpt-4o-mini`),或明確指定 **`providerId:model`**(`openrouter:deepseek/deepseek-chat`)。`GET /v1/models` 會列出這把金鑰可用的別名與模型。

**curl**

```bash
curl https://<閘道>/v1/chat/completions \
  -H "Authorization: Bearer $KONDUIT_KEY" -H "Content-Type: application/json" \
  -d '{"model":"smart","stream":true,"messages":[{"role":"user","content":"你好"}]}'
```

**OpenAI SDK(Python/JS)**

```python
from openai import OpenAI
client = OpenAI(base_url="https://<閘道>/v1", api_key="sk-kd-...")
client.chat.completions.create(model="smart", messages=[{"role": "user", "content": "嗨"}])
```

```js
import OpenAI from 'openai';
const client = new OpenAI({ baseURL: 'https://<閘道>/v1', apiKey: 'sk-kd-...' });
```

**Anthropic SDK**

```python
import anthropic
client = anthropic.Anthropic(base_url="https://<閘道>", api_key="sk-kd-...")
client.messages.create(model="smart", max_tokens=1024, messages=[{"role": "user", "content": "嗨"}])
```

**Claude Code**

```bash
export ANTHROPIC_BASE_URL=https://<閘道>
export ANTHROPIC_AUTH_TOKEN=sk-kd-...          # 或 ANTHROPIC_API_KEY
export ANTHROPIC_MODEL=smart                   # 你設定的任一別名或模型
export ANTHROPIC_DEFAULT_HAIKU_MODEL=fast      # 選用:小型/背景模型
claude
```

Claude Code 會請求它自己的模型名稱(例如 `claude-sonnet-4-5-20250929`)。你可以設定上面的 `ANTHROPIC_*MODEL` 變數,或建立同名的別名。路由到 Anthropic 供應商的請求會原生直通,保留 prompt caching、thinking 區塊與伺服器端工具;路由到其他供應商的請求則會自動轉換。`/v1/messages/count_tokens` 回傳的是估算值。

**Cherry Studio/LobeChat/Open WebUI/Chatbox/Continue/Cline**

新增一個「OpenAI」或「OpenAI 相容」供應商:
- API 位址/Base URL:`https://<閘道>`(Cherry Studio)或 `https://<閘道>/v1`(多數其他客戶端)
- API 金鑰:你的 `sk-kd-…` 客戶端金鑰
- 模型:按「取得模型」(會呼叫 `/v1/models`),或直接輸入別名

Cherry Studio 等客戶端也有「Anthropic」類型,將其指向 `https://<閘道>` 即可使用 `/v1/messages`。

**Codex CLI 等 OpenAI 風格的 Agent**:設定 `OPENAI_BASE_URL=https://<閘道>/v1` 與 `OPENAI_API_KEY=sk-kd-…`,或在該 Agent 的設定中新增以此為 Base URL 的自訂供應商。

每個回應都帶有 `x-konduit-provider`、`x-konduit-model`、`x-konduit-attempts` 標頭,方便確認請求實際走了哪裡。

---

## 路由機制

1. **解析**:先把請求的模型當作別名比對(別名可以巢狀,迴圈會被截斷),再比對 `providerId:model`,最後比對所有列出該模型(或接受未列出模型)的已啟用供應商。
2. **排序**:候選依優先級分層,數字越小越先。別名預設照你寫的順序(`ordered`),也可以設為 `smart` 在同層內重新排序。*智慧*路由在同一層內依「權重 × 近期成功率 × 延遲係數(EWMA)」抽選;熔斷開啟的目標排到最後。
3. **嘗試**:每個候選先詢問熔斷器是否放行,再依輪替順序走訪金鑰池(權重會讓金鑰重複出現),略過冷卻中的金鑰。
   - **429** → 該金鑰冷卻(有 `Retry-After` 就照它,否則為 `基準 × 2^(n-1)`,有上限),改試下一把金鑰。
   - **401/403/402** → 該金鑰停用一小時並送出告警,改試下一把金鑰。
   - **5xx、逾時、網路錯誤、200 但內容是錯誤** → 金鑰冷卻、熔斷器記一次失敗,改試下一個**供應商**。
   - **404** → 改試下一個供應商。
   - **其他 4xx** → 原樣回傳。錯誤的請求不會被拿去別處重試。
   - 每個 `目標#金鑰` 組合最多只試一次,總嘗試次數受 *最大跳數*(預設 6)限制。
4. **熔斷器**:目標連續失敗 N 次(預設 3)後開啟;開啟期(預設 30 秒,重複失敗會加倍,有上限)結束後轉為半開,只放行一個探測請求,成功則關閉,失敗則再次開啟。
5. **最後手段**:若所有熔斷器都開啟、所有金鑰都在冷卻,會挑冷卻最快結束的那把金鑰試一次,而不是直接失敗。

故障轉移只發生在送出第一個位元組給客戶端之前。串流一旦開始,中途失敗的供應商就無法替換。

---

## 儲存與用量統計

所有部署方式共用同一個 `Storage` 介面(`src/core/storage.ts`):

| 介面卡 | 使用於 | 說明 |
|---|---|---|
| `D1Storage` | Cloudflare | SQL 資料表 `config_items`、`usage_hourly`、`kv_state`(`migrations/0001_init.sql`) |
| `SqliteStorage` | Node/Docker | 與 D1 相同的 SQL,透過 `node:sqlite` |
| `RedisStorage` | Vercel、Netlify、Node | Upstash REST pipeline 或 `ioredis`;每類設定一個 hash,用量以每小時 hash + `HINCRBY` 並設 TTL |
| `FileStorage`/`MemoryStorage` | Node/測試 | JSON 檔(原子性改名寫入)/記憶體 |

**用量是彙總寫入,不是逐筆記錄。** 每個請求會累加到記憶體中、以 *(UTC 小時、客戶端金鑰、供應商、模型)* 為鍵的計數器;寫入時每個有變動的分桶只做一次 **upsert**(`INSERT … ON CONFLICT DO UPDATE SET requests = requests + excluded.requests …`)。Serverless 在每次回應(或串流結束)後透過 `waitUntil` 寫入,Node 則每隔幾秒批次寫入。因此資料列數量隨「小時數 × 金鑰數 × 模型數」成長,與流量無關。舊分桶會在保留期(預設 90 天)後清除。

健康狀態(冷卻、熔斷、延遲)保存在各 isolate/程序的記憶體中,不會每個請求都寫入。開啟 *設定 → 將熔斷/冷卻狀態寫入儲存* 後,每分鐘最多存一次快照,冷啟動時還原。

---

## 備份與遷移

**設定 → 備份與遷移 → 匯出 JSON** 會下載所有內容:含完整上游金鑰的供應商、別名、客戶端金鑰(雜湊值,原本的客戶端金鑰可繼續使用)與設定。到新的部署選 **匯入 JSON…**:*取代* 會覆寫設定,*合併* 則逐項 upsert。*匯出(不含密鑰)* 會清空上游金鑰與告警權杖,方便分享設定。

也可以透過管理 API 操作:

```bash
curl -H "Authorization: Bearer $ADMIN_TOKEN" https://舊站/admin/api/export > backup.json
curl -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
     --data-binary @backup.json https://新站/admin/api/import            # 加 ?mode=merge 為合併
```

---

## 安全性

- 上游金鑰**絕不會完整回傳**給後台或管理 API(只顯示遮罩,如 `sk-pro••••abcd`),唯一例外是明確執行的備份匯出。
- 客戶端金鑰以 **SHA-256 雜湊**儲存,只在建立時顯示一次。
- 管理 API 需要 `ADMIN_TOKEN`。登入時會換成以 HMAC 簽章、效期 7 天的工作階段權杖,瀏覽器不會保存原始密碼;同一 IP 多次登入失敗會被節流。
- `/v1/*` 的 CORS 可以設定;管理 API 不送 CORS 標頭,只有後台自己的來源能使用。
- Telegram/Slack 告警密鑰讀回時會遮罩。
- 上游金鑰以明文存放在*你自己的*資料庫(D1/Redis/SQLite)中,與一般自架閘道相同,請保護好該帳號。

---

## 架構

```
          OpenAI 客戶端                 Anthropic 客戶端(Claude Code…)
                 │  /v1/chat/completions        │  /v1/messages
                 ▼                              ▼
     ┌──────────────────────── 萬模關 Konduit(Hono)────────────────┐
     │  驗證客戶端金鑰 → 限制(模型/rpm/配額)                       │
     │  解析模型(別名 → provider:model → 任一供應商)               │
     │  排序(優先級分層 · 健康度 · 延遲 · 權重)                     │
     │  故障轉移迴圈 ── 熔斷器 ── 金鑰池輪替/冷卻                     │
     │  介面卡:openai · openrouter · compatible · anthropic · gemini  │
     │  轉換器:OpenAI ⇄ Anthropic ⇄ Gemini(請求/回應/SSE)          │
     │  用量彙總(每小時 upsert)· 告警 · 管理 API + 後台 SPA          │
     └───────────────┬──────────────────────────────┬─────────────────┘
                     │ Storage 介面                  │ fetch()
     D1 · SQLite · Upstash/Redis · 檔案      OpenAI · Anthropic · Gemini · OpenRouter · 中轉站
```

目錄結構與各檔案用途請見[英文版 README 的 Architecture 一節](README.md#architecture)。

---

## 開發

```bash
npm install
npm test               # vitest:轉換、路由/故障轉移/熔斷、金鑰輪替、儲存介面卡、HTTP 端點
npm run typecheck      # tsc --noEmit
npm run build:all      # Node 打包 + wrangler dry-run + Netlify 打包 + Vercel Edge 打包檢查
npm run dev            # 建置並在 :8787 啟動 Node 伺服器
```

後台是一個沒有外部依賴的 HTML 檔 `src/ui/index.html`。`npm run embed-ui` 會重新產生 `src/ui/generated.ts`,所有指令稿都會自動執行它。

---

## 限制與注意事項

- **故障轉移只在串流開始前發生**:供應商若在串流中途失敗,該次串流就會結束。
- **健康與速率限制狀態以執行個體為單位**:在 Workers/Vercel/Netlify 上,每個 isolate 各自維護熔斷、冷卻與 rpm 計數。個人使用沒有問題,但跨 isolate 時是近似值。
- **配額是近似值**:配額檢查讀取每小時分桶(30 秒快取)加上本機計數,短時間爆量可能稍微超出。
- **Netlify Edge** 每個請求有 50 ms 的 CPU 限制,轉送綽綽有餘,但非常大的非串流轉換可能接近上限。
- **轉換涵蓋常用功能**:文字、圖片、工具、串流、用量與停止原因。對方沒有對應功能的供應商專屬欄位,在轉換時會被捨棄(原生直通時則完整保留),例如 Anthropic 伺服器端工具、引用(citations)、OpenAI `logprobs`。
- `/v1/messages/count_tokens` 為估算值(約 4 個字元算 1 個 Token)。

## 授權

[MIT](LICENSE)
