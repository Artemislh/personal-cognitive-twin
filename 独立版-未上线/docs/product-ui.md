# Product UI acceptance

This is a private, functional Chinese-language knowledge workbench. Default to a search field and real recent records, not a hero, fictional data or a feature tour. Keep one active workspace and a clearly marked route. Keep format examples read-only and apart from real input.

For visual changes, run the locally installed UI/UX Pro Max skill before choosing refinements. Reviewed paths for this release: its local compact dashboard design query, heading hierarchy and filter-chip reflow. Reconcile the results with the user's brief: adopt denser modules and accessible text/focus, not its suggested promotional hero, default blue palette or external fonts. Keep current warm neutrals; use an 8/12/16 px spacing rhythm, consistent form controls and meaningful active states. Mobile filter controls wrap and maintain approximately 44 px tap targets. [Siteinspire's browsing index](https://www.siteinspire.com/websites) suggests a useful pattern: meaningful filters alongside the collection. Apply it to saved data, not a gallery of large decorative cards.

## Graph acceptance

- Graph default shows topics detected in indexed user-authored text on checked current branches of saved chats. A connection means a literal mention, not an approved claim. Topic filters show actual matching chat counts. A keyword lookup uses the same policy.
- Clicking a dialogue node opens the original saved record with the match highlighted on its source line; it must not move into the approved-relation view.
- Approved/manual relationships remain a separate view. Topics make no writes, do not activate any model or add beliefs to the portrait.
- Disclose what was scanned and whether it was limited. Do not claim coverage of other export files, unknown/alternate branches, assistant text, or unimported attachments.
- Validate the user's real paths (find material, follow graph evidence, import) on desktop and narrow viewport using isolated test data before release.

### 聊天主题图谱：索引、关联对话、原话证据

按 UI/UX Pro Max 的键盘焦点、触控目标和响应式网格建议，桌面把三个层级放在一个紧凑的工作区；窄屏折叠主题索引，原话插在当前对话下方，不横拉图谱。选中状态除了底色，也使用边线和 `aria-pressed`。默认只呈现命中的原话；完整档案及原有资料操作留在独立折叠项。保留既有资料 ID、筛选、页码、词语高亮和「已确认关系」；只改变展示，不创建任何关系。

验收：桌面切换主题、翻页、键盘打开原话并返回；窄屏展开主题、打开原话并检查不溢出；关键词透传、无结果、恢复主题和已确认关系都使用原路径。

### V3.1 私有站试用前端

沿用设计稿的雾灰纸面、墨灰正文、深栗棕主操作与浅杏引用；键盘焦点使用浅间隔加深色描边。默认进入对话。只有打开一条来源才显示核对栏，关闭回到触发按钮；不生成示例、不提交草稿，也不启用外部模型。资料库的分类仅筛选当前 API 返回项，不能视为完整档案计数。桌面采用范围/结果/原文，窄屏按阅读顺序呈现。聊天主题图谱保持原来的只读投影；已确认图谱在手机默认展示可点击关系列表。记忆核对在「记忆与复习」展示当前与候选，沿用服务端核实、冲突和显式确认流程；独立版与站点共享前端。保留原有哈希入口、备份、OCR/导入和治理工具。登录和站点访问由托管层处理，本次不修改登录权限、后端、模型或数据库。
已确认关系默认以已加载资料中的一个焦点显示相邻一层。整图与自定义邻居/路径可以显式切换，站点原有的展示上限仍有效。已导入的索引聊天按原索引显示说话人、时间和分支标识，原始存储格式折叠但仍可核对；不改聊天内容和行号。

### 白底与两页去嵌套

资料库从固定三栏改为单列结果＋按需原文；分类放在搜索下方，空结果保留直接返回全部资料的动作。原有关键词搜索、行号和底层资料编号仍在，技术标识折叠。聊天提及是平直列表（不是关系图），主题选择与关键词同一行；仅已确认关系使用带关系名称的画布。应用空白底色统一白色，淡选中与浅杏证据仍保留；标题程序性焦点不画粗框，链接、按钮与字段继续保留键盘焦点提示。

### v104 interaction pass

- Main workbench keeps a white canvas. Dialogue has visually distinct turns, a single send action, a keyboard shortcut, and an expandable tools area. Per-turn model and data permissions stay next to the composer; navigation is not consent.
- Library search keeps independent evidence, a useful clear/empty action, and Escape to clear an active query. Graph keeps chat mentions separate from confirmed links; closing evidence returns focus to the selected result. Import routes are independent and allow Back without resetting the existing form.
- Memory presents review, confirmed history and practice separately, with related tools filtered by the active task. Wiki preserves list context when inspecting or editing a page and previews selected original lines before confirming.
- Settings uses one visible section at a time and a separate exit to the workbench. Routine preferences save once; model permission still requires review, and the page distinguishes unconfigured cloud from active evidence mode. No sharing, provider, persistence schema or data access changes.
- Reference patterns: [Linear settings categories](https://linear.app/changelog/2024-12-18-personalized-sidebar), [Readwise reading panes](https://docs.readwise.io/reader/docs/faqs/appearance), and [NotebookLM source citations](https://support.google.com/gemininotebook/answer/16179559).

### Main navigation parity

Selecting a workspace destination always opens at the top with the app header visible and moves keyboard focus to that destination's title. Search is the explicit exception: it opens the same Library destination but focuses the search field. A source/detail link may still scroll to its exact location. Search filters, queries and dialogue drafts survive in-session switches; an open evidence reader no longer reappears on the main destination. Browser Back and direct links retain normal route behavior.
