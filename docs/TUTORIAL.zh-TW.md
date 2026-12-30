# Kynro 新手完整教學

[English](TUTORIAL.md) | **繁體中文**

這份教學假設你從未用過 AI 編程工具，會由購買 AI plan 開始，一步步帶你到指揮一隊 AI 同時寫程式。適用版本：`0.1.0-beta.0`。

**趕時間？** 已有帳號和 CLI 的話，直接跳到[第 4 章](#install)。只想學團隊模式，跳到[第 7 章](#team)。

## 目錄

1. [Kynro 是什麼？](#what)
2. [購買 AI plan](#plan)
3. [準備電腦：Node.js、Git 和 AI CLI](#prepare)
4. [安裝 Kynro](#install)
5. [第一次啟動](#first-run)
6. [單人模式：先學會跟一個 AI 合作](#solo)
7. [團隊模式：指揮多個 AI](#team)
8. [如何寫出好指令](#prompts)
9. [更多團隊範例](#examples)
10. [批准與安全](#safety)
11. [額度、設定與費用](#usage)
12. [離開、恢復與背景執行](#sessions)
13. [常見問題](#faq)
14. [指令速查表](#cheatsheet)
15. [更新與移除](#uninstall)

---

<a id="what"></a>
## 1. Kynro 是什麼？

Kynro 是在終端機執行的「AI 團隊指揮台」。它本身**不是 AI，也不包含 AI 額度**，而是指揮你電腦上已登入的官方 AI 工具工作。

```text
你 ──► Kynro ──► Codex（用你的 ChatGPT 帳號）
             ├─► Antigravity（用你的 Google 帳號）
             └─► Claude Code（用你的 Claude 帳號，實驗性）
```

先認識幾個詞：

| 詞語 | 意思 |
| --- | --- |
| 終端機（Terminal） | 用文字輸入指令的視窗。macOS 按 `⌘ + 空白鍵`，搜尋 `Terminal` 即可開啟 |
| CLI | 在終端機使用的程式 |
| Provider | AI 供應方：`codex`、`agy`（Antigravity）、`claude` |
| Master | 跟你對話的主 AI。組隊後，它把你的要求分派給團隊 |
| 成員 ID | 團隊中每個 AI 的名字，如 `codex#1`、`agy#1` |
| Session | 一次工作記錄，可以稍後恢復 |
| Commit | Git 的「存檔點」 |
| Worktree | 專案的獨立副本，讓多個 AI 同時工作而不互相覆蓋 |

---

<a id="plan"></a>
## 2. 購買 AI plan

Kynro 使用你自己的 AI 帳號，所以要**自行向各官方網站註冊或訂閱**。Kynro 不代售 plan，也不需要你提供 API key。

| Provider | 需要的帳號 | 官方方案頁 | 在 Kynro 的用途 |
| --- | --- | --- | --- |
| **Codex** | ChatGPT 帳號 | [chatgpt.com/pricing](https://chatgpt.com/pricing) | 單人及團隊模式 |
| **Antigravity** | Google 帳號 | [antigravity.google/docs/plans](https://www.antigravity.google/docs/plans) | 單人及團隊模式 |
| **Claude Code** | Claude 帳號 | [claude.com/pricing](https://claude.com/pricing) | 實驗性，**目前不能加入團隊，也不能改檔案** |

### 我應該買哪個？

- **只想試試**：先準備 Codex 或 Antigravity 其中一個。
- **想用團隊模式（推薦）**：準備 Codex **和** Antigravity，讓一個寫、另一個審查。
- **只有一個 plan 也能組隊**：可以開兩個 Codex（`codex#1`、`codex#2`），但它們共用同一份額度。
- **不要只為 Kynro 購買 Claude plan**，因為目前功能受限。

### 付款前注意

1. 價格、免費額度、地區限制經常改變，**以官方頁面為準**，並確認方案包含 Codex 或 Antigravity 的使用權。
2. 建議先買最低一級並按月付款，額度不夠才升級。
3. 額度通常分「5 小時」和「每週」兩種限制。團隊模式會同時使用多個 AI，消耗較快。
4. 檢查帳號的「超額付費 / 自動購買 credits」設定。不想多付錢就關掉。
5. ChatGPT 訂閱和 OpenAI API 是分開收費的，使用 Kynro 不用購買 API 額度。

---

<a id="prepare"></a>
## 3. 準備電腦

支援 macOS 和 Linux。Windows 用戶需要 WSL2（實驗性），暫不支援原生 Windows。

> 下面程式碼框內的文字，請逐行複製到終端機，按 `Enter` 執行。

### 3.1 安裝 Node.js 和 Git

- Node.js：到 [nodejs.org](https://nodejs.org/) 安裝 **24.12 或以上**版本。
- Git：到 [git-scm.com](https://git-scm.com/downloads) 安裝 **2.25 或以上**版本。

重開終端機後檢查：

```sh
node -v
git --version
```

看到版本號就成功，例如 `v24.12.0`。

第一次使用 Git，還要設定名字和電郵（用來標示存檔者）：

```sh
git config --global user.name "你的名字"
git config --global user.email "you@example.com"
```

### 3.2 安裝並登入 AI CLI

只需安裝你有帳號的那些。

**Codex**（[官方說明](https://developers.openai.com/codex/cli/)）

```sh
npm install -g @openai/codex
codex login
```

瀏覽器打開後，選擇以 **ChatGPT 帳號**登入，不要選 API key。

**Antigravity**（[官方說明](https://www.antigravity.google/docs/cli/install)）

```sh
curl -fsSL https://antigravity.google/cli/install.sh | bash
agy login
agy login --status
```

**Claude Code**（可選，實驗性，[官方說明](https://code.claude.com/docs/en/setup)）

```sh
curl -fsSL https://claude.ai/install.sh | bash
claude auth login
```

如果出現 `command not found`，先重開終端機再試。

---

<a id="install"></a>
## 4. 安裝 Kynro

目前建議由原始碼安裝：

```sh
git clone https://github.com/LucasY12138/Kynro.git
cd Kynro
npm ci --ignore-scripts
npm run build
npm link
```

檢查：

```sh
kynro help
```

看到指令列表就代表安裝成功。

接著檢查 AI 是否準備好。這一步不會向 AI 發送問題：

```sh
kynro doctor
```

| 顯示 | 意思 | 怎樣做 |
| --- | --- | --- |
| `[OK]` | 可以使用 | 繼續 |
| `[AUTH_REQUIRED]` | 已安裝但未登入 | 執行 `kynro connect codex`（或 `agy`）看登入方法 |
| `[MISSING]` | 找不到 CLI | 回到[第 3.2 節](#prepare)；沒打算用的可以不理 |
| `[EXPERIMENTAL]` | 實驗性，功能受限 | Claude 顯示這個是正常的 |

**至少一個 `codex` 或 `agy` 顯示 `[OK]`，就可以開始。**

---

<a id="first-run"></a>
## 5. 第一次啟動

### 5.1 建立練習專案

先用練習專案，不要一開始就用重要工作。

```sh
mkdir ~/hello-kynro
cd ~/hello-kynro
git init
printf 'node_modules/\n.kynro/\n' > .gitignore
echo "# Hello Kynro" > README.md
git add .
git commit -m "Initial commit"
```

最後的 commit **不可省略**：團隊模式需要至少一個 commit。`.gitignore` 中的 `.kynro/` 可避免把本機記錄存進 Git。

### 5.2 啟動

```sh
kynro
```

預設 Master 是 Codex。如果你只有 Antigravity，改用：

```sh
kynro --provider agy
```

畫面下方是輸入框，輸入框下面會顯示已連接的 AI 和剩餘額度，`*` 代表目前的 Master。

如果目前的 AI 無法使用，按 `Enter` 選擇另一個 AI 或查看設定步驟。在另一個終端機登入後選 **Check again**。切換完成後，草稿仍在輸入框內，按 `Enter` 才會送出。

### 5.3 常用按鍵

| 按鍵 | 作用 |
| --- | --- |
| `Enter` | 送出 |
| `Ctrl+J` | 換行 |
| `/` | 按名稱或用途搜尋指令，`↑` `↓` 選擇，`Enter` 確認，`Tab` 補全 |
| `Esc` | 中斷正在執行的工作 |
| `y` / `n` | 批准 / 拒絕 AI 的請求 |
| 滑鼠滾輪、`PgUp` / `PgDn` | 捲動對話 |
| `Ctrl+C` 兩次，或 `Ctrl+D` | 離開 |

> **分清兩種指令：** `kynro doctor` 在一般終端機輸入；`/doctor` 在 Kynro 裏面輸入。以下以 `/` 開頭的，都要在 Kynro 裏面輸入。

---

<a id="solo"></a>
## 6. 單人模式：先學會跟一個 AI 合作

不加 `/`，直接用中文或英文描述需求就可以。

**第一步：叫它做一件小事**

```text
建立 greet.mjs，匯出 greet(name) 函式，回傳「你好，<name>！」。
再用 node:test 建立 greet.test.mjs，並執行 node --test。
```

完成後會顯示改了哪些檔案（`Applied`）和測試結果（`PASS` / `FAIL`）。

**第二步：繼續追問**

```text
如果 name 是空字串，改為回傳「你好，朋友！」，並補上測試。
```

**第三步：換另一個 AI 檢查**

```text
/model agy
檢查 greet.mjs 有沒有遺漏的邊界情況，只需回報，不要修改。
/model codex
```

逐行送出，等上一個完成才輸入下一個。只輸入 `/model` 會打開選單，讓你選擇 AI 和它目前可用的模型；模型太多時，直接打字就可以篩選。如果 `/model` 切換失敗，原本的 Master 會保持不變。

**第四步：離開 Kynro，檢查並存檔**

```sh
git status
git diff
git add .
git commit -m "Add greet function"
```

`git diff` 不會顯示全新檔案的內容，新檔案請用編輯器打開查看。

**什麼時候用單人模式？** 小修改、問問題、要一邊看一邊改的工作。單人模式會直接修改你的檔案，所以開始前先 commit，隨時可以對照。

---

<a id="team"></a>
## 7. 團隊模式：指揮多個 AI

### 7.1 流程

```text
/dev        組隊
  ↓
說出要求     Master 交給 planner 寫計劃並拆分任務
  ↓
/tasks      你檢查計劃
  ↓
/run        成員在各自的副本工作，並自動執行測試
  ↓
/review     另一個 AI 審查；通過後才寫入你的專案
  ↓
git commit  你檢查並存檔
```

重點：**`/run` 完成後，你的專案還沒有改變。`/review` 通過後檔案才會寫入。**

### 7.2 使用條件

- 專案是 Git repository，並且至少有一個 commit。
- 目標檔案沒有未 commit 的修改。
- 測試可以用 `node --test` 執行，**至少有一個測試，而且全部通過**。只有 `.md`、`.css`、`.svg`、`.html` 的設計任務可以沒有測試。
- 測試在受限環境執行：不能依賴 `node_modules`、寫入檔案、啟動其他程式，也可能不能使用網絡。
- 成員只處理文字檔案。

因此目前團隊模式最適合 JavaScript / TypeScript 的純邏輯程式。Python 或需要安裝套件才能測試的專案，請用單人模式。

### 7.3 完整例子：製作計算機

繼續使用 `hello-kynro`。先確認 `git status` 沒有未存檔修改，然後執行 `kynro`。

你只需要輸入一次 `/dev`，之後每一步 Kynro 都會顯示選單。用 `↑` `↓` 選擇再按 `Enter`，或直接按數字鍵。

#### 步驟 1：組隊

```text
/dev
```

選擇團隊組合：

```text
What are you working on?
❯ 1. General development   Recommended · 3 agents
  2. UI & frontend         4 agents including a designer
  3. Parallel development  4 agents · higher usage
  4. Small changes         2 agents review each other
  5. Custom team           Choose each role yourself
```

新手選第 1 項。每個角色都有自己的工作模式：

| 角色 | 模式 | 做什麼 |
| --- | --- | --- |
| `planner` | 規劃 | 閱讀專案，寫出詳細計劃。只能規劃，不會修改你的檔案 |
| `designer` | 執行 | 先決定版面、顏色、字型和文案，寫成設計檔案，讓 `implementer` 照着做 |
| `implementer` | 執行 | 收到完整計劃和自己任務的規格，按計劃寫程式和測試 |
| `reviewer` | 審查 | 對照計劃檢查修改，不寫程式 |

只有一個 plan 也可以，各個角色會由同一個 AI 的不同成員擔任。

接着選擇模型：

- **Start team**：使用各 AI 的預設模型。新手直接按 `Enter`。
- **Choose for each member**：逐個角色選 AI 和模型。例如 `planner` 用最強的模型，`implementer` 用較快、較省額度的模型，`reviewer` 用另一家的模型。

自訂模型後，在 **Review your team** 核對角色和模型，再選 **Start team**。

之後想更改，輸入 `/team`，選擇成員，再選 **Model** 或 **Role**。`/model` 改變 Master 的模型，不影響團隊成員。

預設在主終端機查看進度。在 macOS 或 tmux 上，使用 `kynro --monitors` 啟動便可為每位成員開啟獨立監看視窗。

#### 步驟 2：告訴 Master 你的要求

組隊後，你只需要跟 **Master** 說話，不用輸入指令。Master 不寫程式，它會：

- 你問問題時，直接回答。
- 你要求做事時，整理需求交給 `planner`，再按角色把任務分派給成員。
- 要求太含糊時，先問你一個問題。

任何任務都要你確認計劃後才會執行。想暫時跳過團隊，直接叫 Master 動手，用 `/solo <要求>`。

貼上以下**一整段**文字再按 `Enter`：

```text
用 JavaScript ES modules 製作計算機，只用 Node 內建模組。分成三個任務：(1) add.mjs 匯出 add(a,b)，測試在 add.test.mjs；(2) multiply.mjs 匯出 multiply(a,b)，測試在 multiply.test.mjs；(3) calculator.mjs 匯出 calculate(op,a,b)，op 是 "add" 或 "multiply"，從 ./add.mjs 和 ./multiply.mjs 匯入函式，其他 op 要拋出 Error，測試在 calculator.test.mjs。任務 1 和 2 互相獨立，由不同成員負責；任務 3 依賴 1 和 2。每個任務的 claimedPaths 要包含自己的程式和測試檔。每個任務的規格要寫清楚檔名、函式簽名和行為。
```

#### 步驟 3：檢查並執行計劃

Master 回覆後，`planner` 會先閱讀專案（已 commit 的檔案，以及團隊已寫入的成果），再寫出計劃，可能需要幾分鐘。完成後會出現：

| 選項 | 作用 |
| --- | --- |
| **Run the plan** | 執行所有可以開始的任務 |
| **View the plan** | 查看完整計劃，包括做法、介面和每個任務的詳細規格 |
| **Change the plan** | 輸入想修改的地方，由 `planner` 修訂原有計劃 |
| **Reassign a task** | 更換負責人 |
| **Discard the plan** | 拒絕計劃 |
| **Not now** | 稍後再決定 |

先選 **View the plan** 仔細看一次，用滑鼠滾輪或 `PgUp` 捲動。沒問題再選 **Run the plan**。`implementer` 會照計劃執行，所以計劃越準確，結果越好。

#### 步驟 4：審查並寫入

測試通過後，會出現審查選單：

| 選項 | 作用 |
| --- | --- |
| **Review and apply all** | 自動安排其他成員審查，通過後寫入專案 |
| **View changes** | 先看改了什麼 |
| **Choose the reviewer** | 自己選審查者 |
| **Ask for changes** | 寫下意見，讓作者重做 |

如果審查者要求修改，選 **Let the author fix it**，Kynro 會把意見交給作者並重新執行。每個任務最多審查兩次，仍未通過就要重新規劃。

#### 步驟 5：繼續，直到完成

`add` 和 `multiply` 通過後，選單會問你是否繼續做 `calculator`。重複執行和審查，直到顯示 `All 3 tasks verified and applied`。

> **關掉了選單？** 輸入 `/tasks` 就會重新打開。畫面最底的 `next:` 也會提示下一步。想直接輸入其他要求，開始打字即可，選單會自動關閉。

#### 步驟 6：親自驗收

離開 Kynro（`/quit`），然後：

```sh
node --test
git status
git add .
git commit -m "Add calculator"
```

恭喜，你已經完成第一次 AI 團隊協作！

#### 進階：用指令代替選單

選單執行的其實就是這些指令，你也可以直接輸入：

```text
/dev codex:planner codex:implementer agy:reviewer
/plan --auto <目標>        跳過 Master，直接交給 planner
/plan --show
/tasks
/run --ready
/review add agy#1
```

格式是 `/dev <AI>:<角色>`，指定模型就寫成 `/dev <AI>/<模型>:<角色>`，主要角色是 `planner`、`designer`、`implementer`、`reviewer`。另外 `frontend`、`backend`、`qa` 是專門的執行者，`lead`、`general` 可以執行和審查。團隊沒有 `planner` 時由 Master 規劃。審查者不能是作者。如果啟動時加了 `--monitors`，想略過這次的監看視窗，就在 `/dev` 後加 `--no-terminal`。使用 `--no-alt-screen` 時沒有選單，Kynro 會改為顯示 `Next:` 和下一個指令。

#### 進階：建立自己的角色

輸入 `/role`，選 **Create a role**，再選工作模式：

| 模式 | 適合 |
| --- | --- |
| `implement` | 接收任務並寫檔案，例如文件撰寫、動畫 |
| `review` | 審查成果，例如資安、無障礙 |
| `plan` | 閱讀專案並寫計劃 |
| `flexible` | 可以執行，也可以審查 |

然後輸入名稱和職責，角色名稱可以用中文：

```text
資安審查: 檢查注入攻擊、洩漏的密鑰和不安全的輸入
```

之後在 `/dev` 的 **Custom team** 逐個選角色組隊，或用 `/team` 把角色交給現有成員。每個成員都會收到你寫的職責說明，Master 和 `planner` 也會按職責分派工作。角色儲存在這個專案，下次打開仍然可用。

### 7.4 跟團隊溝通

| 目的 | 指令範例 |
| --- | --- |
| 告訴一個成員 | `/chat agy#1 錯誤碼統一使用 AUTH_401` |
| 通知所有人 | `/broadcast 所有日期使用 ISO 8601 UTC 字串` |
| 讓團隊討論 | `/discuss 購物車金額應該用整數分還是小數？` |
| 查看成員 | `/agents` |
| 更改成員的模型或角色 | `/team` |

- 訊息只是溝通，**不會直接修改檔案**。成員之後執行 `/run` 時，會收到最近的訊息作為參考。
- 每次溝通都會使用額度。`/discuss` 最多進行兩輪，每輪每個成員都會發言。

### 7.5 其他執行方式

自己建立單一任務，並指定可以修改的檔案：

```text
/plan 在 greet.mjs 新增 farewell(name)，回傳「再見，<name>！」，並補上測試
/run task-1 greet.mjs greet.test.mjs
/review task-1 agy#1
```

不加 `--auto` 就不會由 AI 拆分，整段文字成為一個任務，ID 固定是 `task-1`。

> **小陷阱：** 不要讓第一個字剛好是 `login`。`/plan login` 是內建示範，會產生四個登入功能的示範任務。

### 7.6 團隊模式守則

- **執行到審查之間不要 commit、修改目標檔案或切換 `/model`**，否則結果可能作廢，需要重做。
- **一批任務全部 `VERIFIED` 後才 commit。** 下一批要修改相同檔案時，必須先 commit。
- **任務失敗後要指明 ID 重試**，例如 `/run add`。`/run --ready` 不會重跑失敗任務。
- **做另一個新目標時，建議離開後重新執行 `kynro`**，開一個乾淨的 session，避免新舊任務混在一起。

---

<a id="prompts"></a>
## 8. 如何寫出好指令

套用這個公式：**目標 + 檔案 + 行為 + 限制 + 驗收方法**

| 不好 | 好 |
| --- | --- |
| 做個登入 | 在 `auth.mjs` 匯出 `validateLogin(email, password)`。電郵無效回傳 `EMAIL_INVALID`，密碼少於 8 字元回傳 `PASSWORD_SHORT`，成功回傳 `OK`。測試寫在 `auth.test.mjs` |
| 修好 bug | `total([])` 應回傳 `0`，現在拋出 TypeError。修正 `cart.mjs`，加入重現此問題的測試，不要改其他檔案 |
| 改善程式 | 將 `report.mjs` 的重複格式化邏輯抽成一個函式，輸出不可改變，現有測試要全部通過 |

### 團隊模式要寫得更詳細

`planner` 會閱讀專案中已 commit 的檔案，但 `implementer` **看不到整個專案**，只收到計劃、任務規格、自己負責的檔案和最近訊息。目標寫得越清楚，計劃越準確。盡量寫明：

- 準確的檔案路徑。
- 函式名稱、參數和回傳值。
- 哪些任務可以同時做，哪些有先後次序。
- 每個任務要有自己的測試檔。

不熟悉專案？先用單人模式問：

```text
閱讀這個專案，告訴我新增折扣碼功能需要修改哪些檔案和函式。先不要修改。
然後幫我寫一段可以用於 /plan --auto 的目標，包含檔案、函式簽名、依賴和測試。
```

### 可直接套用的範本

```text
/plan --auto 目標：<一句話>。只用 Node 內建模組。任務 A：在 <檔案> 實作 <函式簽名和行為>，測試在 <測試檔>。任務 B：在 <檔案> 實作 <函式簽名和行為>，測試在 <測試檔>。A 和 B 獨立，由不同成員負責。任務 C：在 <檔案> 整合 A 和 B，測試在 <測試檔>，依賴 A 和 B。每個任務的規格要包含完整檔名、介面和行為，claimedPaths 包含程式及測試檔。
```

---

<a id="examples"></a>
## 9. 更多團隊範例

每個例子都先組隊，然後按 `/tasks` → `/run --ready` → `/review` 的流程進行。

### 範例 A：登入驗證（前後分工）

```text
/dev codex:lead agy:frontend
/plan --auto 製作登入驗證邏輯，只用 Node 內建模組。任務一：validate.mjs 匯出 validateLogin({email,password})，回傳錯誤碼陣列，可能值是 EMAIL_INVALID 和 PASSWORD_SHORT（少於 8 字元），測試在 validate.test.mjs。任務二：messages.mjs 匯出 toMessage(code)，把這兩個錯誤碼轉成中文訊息，未知代碼回傳「未知錯誤」，測試在 messages.test.mjs。兩個任務獨立，由不同成員負責。
```

### 範例 B：替現有程式補測試

把檔名換成你專案中的檔案：

```text
/dev codex:lead agy:qa
/plan --auto 為現有程式補測試，不改變行為。任務一只修改 src/cart.mjs 和 src/cart.test.mjs，測試空購物車、單一商品和多件商品。任務二只修改 src/coupon.mjs 和 src/coupon.test.mjs，測試有效、過期和不存在的折扣碼。claimedPaths 必須同時包含程式和測試檔，讓成員可以看到程式內容。兩個任務由不同成員負責。
```

### 範例 C：動手前先討論

```text
/dev codex:lead agy:reviewer
/discuss 我們要儲存待辦事項，資料少於 1000 筆、只供單人使用。JSON 檔案和 SQLite 應選哪個？請列出理由。
/broadcast 決定採用 JSON 檔案，每筆格式是 {id, title, done}
/plan --auto <按決定寫下具體目標>
```

規劃者不會自動收到之前的討論，所以要把決定再寫進 `/plan --auto`。

### 範例 D：一次性執行

不進入 Kynro 畫面，在一般終端機執行：

```sh
kynro run "用三句話解釋這個專案的用途"
```

---

<a id="safety"></a>
## 10. 批准與安全

單人模式中，AI 想做有風險的事情時會停下來問你：

| 動作 | 處理方式 |
| --- | --- |
| 讀寫專案檔案、執行常見測試 | 自動允許 |
| 安裝套件、`git commit`、`git push` | 需要批准 |
| 刪除資料夾、`git reset --hard` 等 | 需要批准 |
| 讀取 `.env`、SSH key、憑證，或專案以外的檔案 | 拒絕 |

出現批准卡時，看清楚 **Action（要執行什麼）** 和 **Directory（在哪裏執行）**：

- 明白而且同意：按 `y`。
- 不明白或不同意：按 `n`，再問 AI「為什麼需要執行這個指令？」
- 想稍後決定：按 `Esc`，之後用 `/approvals` 選擇要處理的請求，查看完整指令再決定。

每次批准只能用一次，15 分鐘後失效。

**安全習慣**

1. 開始前先 commit。
2. 不要把密碼或 API key 貼進對話。
3. 你的提示和相關程式碼會送到所選的 AI 供應方。處理公司程式碼前，先確認公司政策。
4. AI 審查通過不等於沒有 bug，重要程式要親自看過。

---

<a id="usage"></a>
## 11. 額度、設定與費用

```text
/usage
/settings
```

`—` 或 `Unknown` 代表供應方未提供數據，不代表用完或免費。Claude 要對話一次後才會顯示。

| 設定 | 作用 |
| --- | --- |
| `/settings forbid-extra-cost on` | 預設開啟，避開**已知**可能產生超額費用的供應方。建議保持開啟 |
| `/settings allow-provider claude` | 允許專案使用 Claude |
| `/settings allow-experimental on` | 允許實驗性供應方。重新啟動 session 後要再次設定 |

完成後兩項設定後，可用 `/model claude` 與 Claude 對話，但它不能修改檔案或執行指令，亦不能加入 `/dev` 團隊。

> `forbid-extra-cost` 不是帳單保證。最可靠的方法是在供應方帳號中關閉超額付費。

**節省額度：** 小工作用單人模式、團隊保持兩人、少用 `/discuss`、一開始就把要求寫清楚。

**額度用完會怎樣？** Kynro 會嘗試自動切換到另一個可用的 AI 做 Master；沒有合適的就會暫停。看到切換通知後，先檢查已做的修改，再決定是否重新送出要求。

---

<a id="sessions"></a>
## 12. 離開、恢復與背景執行

離開時，Kynro 會顯示恢復指令。之後可以在**同一專案資料夾**執行：

```sh
kynro sessions
kynro --session sess_xxxxxxxx
```

單獨執行 `kynro` 會開新 session。在全螢幕內輸入 `/resume`，可按首次需求或 AI 名稱搜尋舊對話，按 `Enter` 恢復。

預設情況下，離開會暫停工作。想關閉視窗後繼續執行，要先輸入：

```text
/background 30 --confirm
```

`30` 是分鐘，最長 480。期間仍會消耗額度，需要批准的動作會等你回來。電腦也必須保持開機，不能休眠。

| 指令 | 分別 |
| --- | --- |
| `/quit` | 離開畫面；已開啟背景模式的話會繼續工作 |
| `/stop` | 停止所有工作並離開 |

---

<a id="faq"></a>
## 13. 常見問題

| 問題 | 解決方法 |
| --- | --- |
| `kynro: command not found` | 回到 Kynro 資料夾執行 `npm run build` 和 `npm link`，再重開終端機 |
| `npm link` 出現 `EACCES` | 不要用 `sudo`。可在 Kynro 資料夾改用 `npm run kynro -- --cwd ~/hello-kynro` |
| `[AUTH_REQUIRED]` | 執行 `codex login` 或 `agy login`，再執行 `kynro doctor` |
| 已登入但不能改檔案 | 執行 `kynro doctor`。如果 `highRiskDisabled=true`，代表 CLI 版本未經驗證，請看顯示的支援範圍 |
| 組隊時 Claude 顯示 `[SKIP]` | 正常，目前不能加入團隊，請用 `codex` 和 `agy` |
| `... does not implement tasks` | `planner` 和 `reviewer` 不執行任務。選 `implementer`，或用 `/team` 更改角色 |
| `Git repository has no commits yet` | 執行 `git add .` 和 `git commit -m "Initial commit"`，然後重新 `/dev` |
| `The planner's answer cannot be used...` 或 `requested JSON format` | AI 回覆格式不正確。再執行一次，或把目標寫得更簡單清楚 |
| `Existing user change: ...` | 目標檔案有未存檔修改，先 commit |
| `Tests failed` | 看錯誤內容，用 `/chat` 告訴作者，再執行 `/run <任務ID>` |
| 測試在本機通過，在團隊模式失敗 | 測試可能用了 `node_modules`、網絡、寫檔或子程序，見[使用條件](#team) |
| `No ready tasks` | 用 `/tasks` 檢查。可能有任務等待 `/review`，或失敗後需要指名重試 |
| `Self-review forbidden` | 換一個不是作者的成員審查 |
| `Workspace changed...` 或 `Stale candidate...` | 執行期間專案或 Master 改變了。重新 `/run <任務ID>`，再審查 |
| 不能用滑鼠選取文字 | iTerm2 按住 `Option`、macOS Terminal 按住 `Fn`、Linux 按住 `Shift` 再拖曳 |
| 不想用全螢幕 | 執行 `kynro --no-alt-screen` |

更多資料請看[疑難排解](troubleshooting.md)（英文）。

---

<a id="cheatsheet"></a>
## 14. 指令速查表

### 一般終端機

| 指令 | 作用 |
| --- | --- |
| `kynro` | 在目前資料夾開始新 session |
| `kynro doctor` | 檢查安裝、登入和額度 |
| `kynro connect codex` | 顯示登入方法 |
| `kynro usage` | 顯示額度 |
| `kynro sessions` | 列出過往 session |
| `kynro --session <ID>` | 恢復 session |
| `kynro --provider agy` | 指定開始時的 Master |
| `kynro --cwd <資料夾>` | 指定專案資料夾 |
| `kynro run "<要求>"` | 執行一次後離開 |

### Kynro 裏面

| 指令 | 作用 |
| --- | --- |
| `/help`、`/status`、`/doctor`、`/usage` | 說明、狀態、診斷、額度 |
| `/connect [provider]` | 登入說明 |
| `/model` | 用選單選擇 Master 和模型（也可用 `/model provider/model`） |
| `/dev` | 用選單組隊（也可用 `/dev codex:planner codex:implementer agy:reviewer`） |
| `/agents` | 查看成員 |
| `/team` | 用選單更改成員的模型或角色（也可用 `/team model <成員> <模型>`、`/team role <成員> <角色>`） |
| 直接輸入文字 | 組隊後交給 Master 回答或分派；未組隊時由 Master 自己完成 |
| `/solo <要求>` | 組隊後仍由 Master 自己完成 |
| `/role` | 建立、修改或移除自己的角色 |
| `/plan --auto <目標>` | 跳過 Master，直接寫計劃 |
| `/plan <任務>` | 建立單一任務 |
| `/plan --show` | 顯示完整計劃 |
| `/plan --discard` | 丟棄所有未完成審查的任務 |
| `/tasks` | 查看任務，並打開下一步選單 |
| `/assign <任務> <成員>` | 更換負責人 |
| `/run --ready` | 執行所有就緒任務 |
| `/run <任務> [檔案...]` | 執行或重試一個任務 |
| `/review <任務> <成員>` | 審查，通過後寫入專案 |
| `/chat`、`/broadcast`、`/discuss` | 私訊、廣播、討論 |
| `/approvals` | 查看待批准的請求 |
| `/approve <ID>`、`/deny <ID> [原因]` | 批准、拒絕 |
| `/settings` | 查看或更改設定 |
| `/background <分鐘> --confirm` | 背景執行 |
| `/resume [ID]` | 列出或恢復 session |
| `/quit`、`/stop` | 離開、停止並離開 |

---

<a id="uninstall"></a>
## 15. 更新與移除

更新，在 Kynro 原始碼資料夾執行：

```sh
git pull
npm ci --ignore-scripts
npm run build
```

移除：

```sh
npm unlink -g kynro
```

每個專案的 Kynro 記錄存放在該專案的 `.kynro/`。刪除這個資料夾會**永久移除該專案的 session 記錄**，但不會刪除程式碼。

移除 Kynro 不會取消 AI 訂閱，請到各供應方網站自行取消。
