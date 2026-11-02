export interface ChangelogEntry {
  version: string
  date: string
  highlights: {
    en: string[]
    zh: string[]
  }
}

const TWO_POINT_TWO_TWENTY_CHANGELOG: ChangelogEntry = {
  version: "2.2.20",
  date: "2026-11-03",
  highlights: {
    en: [
      "Hardened the deep-writing pipeline: a channel health probe now runs before generation (auto-retries up to 3 times), and empty responses trigger automatic retry with output-budget downgrade, so a flaky endpoint no longer wastes a whole run.",
      "Added final-length validation and a revision-length guard: when the revision output is much shorter than the draft the draft is kept, and a final chapter below the soft minimum is flagged instead of silently saved.",
      "Added a thinking switch for Zhipu GLM and fixed zero-visible-output cases on thinking models (some endpoints ignore the disabled flag and burn the whole output budget on reasoning).",
      "Split the 'creative basis' note from the prose: it now renders as a collapsible reference block and is stripped when saving to the chapter library.",
      "Empty-content save guard: saving is refused with a clear prompt when the generated content is empty or only a chapter title.",
    ],
    zh: [
      "深度写作链路容错加固：生成前进行写作通道健康探测（失败自动重试至多 3 次），空响应自动重试并降档输出预算，通道抖动不再导致整章白等。",
      "新增终稿字数校验与返修长度守卫：返修输出明显短于初稿时回退采用初稿，终稿低于软下限时明确提示，不再静默保存偏短章节。",
      "补齐智谱 GLM 的思考开关，并修复思考型模型在部分端点思考无法关闭、耗尽输出预算导致正文 0 字的问题。",
      "「创作依据说明」与正文视觉区分：渲染为可折叠的参考块，保存到章节库时自动剥离，不写入章节正文。",
      "空内容保存守卫：生成内容为空或只有章节标题时拒绝保存并给出可操作指引。",
      "深度写作「＋章纲写作」入口改为跳转写作对话，复用完整写作链路（写作任务模型 + 深度生成）。",
      "修复审稿/写作独立模型配置未生效与错误提示问题，模型测试与运行时行为保持一致。",
    ],
  },
}

const TWO_POINT_TWO_NINETEEN_CHANGELOG: ChangelogEntry = {
  version: "2.2.19",
  date: "2026-10-18",
  highlights: {
    en: ["Restored the Git backend baseline, fixed streaming/edit safety, and enabled Human Writing across prose generation and revision."],
    zh: [
      "从 Git 恢复缺失的桌面端后端源码，保留现有前端及未提交改动。",
      "内置 Human Writing，默认应用于正文写作、续写、改稿、润色与审稿修改。",
      "保留作者文风、角色声线、事实、标题和字数要求，避免机械删词与固定比例压缩。",
      "修复并发流式请求共享 UTF-8 解码器导致的中文乱码与内容丢失。",
      "修复已取消请求仍发送的问题，完成后清理超时资源。",
      "修复深度改稿取消后仍接受结果，以及重试丢失输出额度的问题。",
      "修复多章重写错误套用同一正文，无法唯一识别章节时停止写回。",
      "不再仅凭文字长度将解释与修改建议误认为重写正文。",
      "AI修改章节与选区修改继续保留用户确认和原文定位保护。",
      "项目自定义写作规则保留，JSON结构与 SEARCH 原文不做文风改写。",
      "便携打包保留旧输出备份，EXE替换失败明确报错，不伪报成功。",
      "增加流式生命周期、改稿安全和正文技能覆盖回归测试。",
    ],
  },
}

const TWO_POINT_TWO_FIFTEEN_CHANGELOG: ChangelogEntry = {
  version: "2.2.15",
  date: "2026-08-04",
  highlights: {
    en: [
      "Added a confirmation dialog before AI Edit-Chapter writes back: chapter number, plus added/removed line counts, and collapsible original/modified previews. Cancel keeps the original chapter untouched.",
      "AI Edit-Chapter prompt now asks the model to keep unchanged parts as-is instead of rewriting the whole chapter.",
      "Manual chapter editing no longer jumps the cursor to the end: first-load focus runs only once, and unsaved local edits are never overwritten by external content updates even when the textarea is blurred.",
      "AI Edit-Chapter unique-anchor rewrite now expands the needle up to 32 chars to find a unique match, with a 16-char minimum for conservative rejection on short repeats.",
      "AI Review thinking panel now refreshes in real time via onReasoningToken; stage output falls back to reasoning content so it no longer sticks on \"正在分析...\".",
      "AI Review shows a completed status banner with error/warning/info counts and keeps the thinking block collapsed but expandable after review ends.",
      "AI Review history entries are now named \"第X章 AI 审核\" (six-dimension: \"第X章 六维审查\") instead of a generic label.",
    ],
    zh: [
      "AI修改章节写回前必须用户确认：弹窗显示章节号、新增/删除行数差，以及原文/修改稿折叠预览，取消则原章节保持不变，杜绝未经同意直接覆盖正式章节。",
      "AI修改章节提示词改为要求模型只改指令范围内内容、未改动部分原样保留，避免整章重写。",
      "修复正文编辑时输入或删除后光标跳到别处的问题：首次聚焦只执行一次，且在 manualSave 模式下只要本地存在未保存改动，一律忽略外部 content 更新，即便失焦也不会覆盖。",
      "AI修改章节唯一锚定定位失败时改为扩展上下文（前后32字符）寻找唯一匹配，最短16字符起启用，对短重复句仍保守拒绝。",
      "AI审核思考过程实时刷新，阶段产物在 content 为空时回退使用 reasoning，不再卡在“正在分析…”占位。",
      "AI审核完成后展示状态横幅并统计错误/警告/信息计数，思考面板可折叠/展开保留。",
      "AI审核历史记录改名为“第X章 AI 审核”，六维审查为“第X章 六维审查”，区分明确。",
      "API key 输入框增加小眼睛切换显示/隐藏，provider/embedding/rerank 错误归一化，重排可连通性容错。",
      "新增术语守卫模块与章纲写作对话框，章纲写作注入上下文包并按章节级相关性筛选。",
      "写作工作区新增双标签页布局，章纲写作任务标签明确，思考过程和引用资料默认折叠。",
      "批量导入大纲自动分类，仓库安全骨架就绪（.gitignore 屏蔽本地文档/AI 工具配置）。",
      "隐私声明与三层密钥保护补充，链接指向 duanlanqunshan/QMAI。",
    ],
  },
}

const TWO_POINT_TWO_TEN_CHANGELOG: ChangelogEntry = {
  version: "2.2.10",
  date: "2026-06-09",
  highlights: {
    en: [
      "Restored the LLM provider model fetch control so fetched models can be selected from a dropdown and the model test uses the selected model.",
    ],
    zh: [
      "恢复大语言/LLM 模型中的拉取模型入口：拉取后可从下拉框选择模型，点击测试模型时会测试当前选中的模型。",
    ],
  },
}

const TWO_POINT_TWO_TWELVE_CHANGELOG: ChangelogEntry = {
  version: "2.2.12",
  date: "2026-06-11",
  highlights: {
    en: [
      "Fixed continue-next-chapter regenerating chapter 1: incidental 开篇/第一章 wording inside prompts no longer hijacks the target chapter.",
      "Continue-next-chapter now remembers the chapter just generated in this conversation, so an empty chapter library no longer resets the target back to chapter 1.",
      "Fixed AI chapter editing failing with \"missing frontmatter, write-back stopped\": the original chapter frontmatter is reattached automatically, and fenced output or missing headings are tolerated.",
      "Added a per-chapter target character setting: chapter drafting, expansion thresholds, and the continue-next-chapter prompt all follow the configured target.",
      "Fixed the review stage being unstoppable when the stop signal fired before the review started.",
      "Fixed contradictory outline refinement checks by uniformly testing whether the target directory already contains .md files.",
      "Fixed stage-4 AI review interruptions: timeout extended from 2 to 5 minutes with automatic retries.",
      "Fixed stale thinking content showing up when creating or switching conversations.",
      "Redesigned the AI chat footer: deep thinking and normal mode are mutually exclusive, and normal mode supports plain conversation plus chapter editing.",
    ],
    zh: [
      "修复“继续生成下一章”会重复生成第一章的问题：提示词中顺带出现的“开篇/第一章”字样不再把目标章节劫持为第1章。",
      "继续生成下一章会记住本会话刚生成、尚未保存的章节号，章节库为空时也能正确推进到下一章。",
      "修复 AI 修改章节时“返回内容缺少 frontmatter，已停止写回”的问题：自动沿用原章节 frontmatter，并容错代码围栏与缺失标题。",
      "新增“单章目标字数”设置：章节生成、扩写阈值和“继续生成下一章”提示词都按设置目标执行。",
      "修复点击停止后审稿阶段可能无法停止的问题：停止信号在审稿开始前已生效时也会立即中止。",
      "修复大纲细化生成逻辑矛盾，统一按目录是否已有 .md 文件判断。",
      "修复 AI 审稿阶段4易中断问题：超时从 2 分钟延长到 5 分钟，并增加失败自动重试。",
      "修复新建/切换会话时显示旧思考内容的问题。",
      "AI 会话界面重做：深度思考与普通模式互斥切换，普通模式支持正常对话与编辑章节。",
    ],
  },
}

const TWO_POINT_TWO_ELEVEN_CHANGELOG: ChangelogEntry = {
  version: "2.2.11",
  date: "2026-06-10",
  highlights: {
    en: [
      "Fixed the AI Chat save-to-chapter-library flow so the first blank chapter keeps the full right-side chapter toolbar after saving.",
      "Restored frontmatter-dependent chapter actions after AI Chat saving, including Save as Final Chapter and View Memory.",
      "Synced preview-body updates when AI Chat appends to or overwrites the currently open chapter, preventing the same toolbar-state regression from reappearing.",
      "Removed the hard 2,200-3,200 character limit from later deep chapter stages, so review, revision, and final de-AI passes no longer stop or rewrite solely because of that range.",
      "Removed the old full-text hard cutoff warning from AI Chat streaming, so long chapters no longer stop at a fixed limit while duplicate-output detection stays in place.",
      "Refined the novel de-AI rules to preserve plot movement, character voice, rough dialogue edges, narrative rhythm, and subtext.",
      "Fixed local Claude Code CLI and Codex CLI mode so subprocesses explicitly inherit local PATH, HOME, USERPROFILE, APPDATA, and HTTP/HTTPS/ALL/NO_PROXY proxy variables.",
      "Fixed local CLI mode being overridden by preset default models; when no model is entered manually, QMAI now reads the current default model from ~/.claude/settings.json and ~/.codex/config.toml and runs with the local CLI configuration first.",
      "Added regression coverage for local CLI config reading, empty-model fallback, and CLI spawn arguments so local environment and proxy mode do not regress again.",
    ],
    zh: [
      "修复 AI 会话“保存到章节库”后，首章空白章节的右侧章节工具栏变成不完整工具栏的问题。",
      "修复保存后缺少“保存为正式章节”“查看记忆”等依赖章节 frontmatter 的按钮问题。",
      "补齐 AI 会话将内容追加/覆盖到当前已打开章节时的预览正文同步，避免出现同类工具栏状态错乱回归。",
      "删除 AI 会话深度章节生成后续阶段的 2200-3200 字硬性限制，审稿、返修和最终去 AI 味阶段不再因为字数区间强制重写或中止。",
      "移除 AI 会话流式输出的旧全文硬截断提示，避免长正文因固定上限直接停止；重复输出检测仍然保留。",
      "优化小说去AI味规则，强调保留剧情、角色声线、对白毛边、叙事节奏和潜台词。",
      "修复本地 Claude Code CLI / Codex CLI 无法正确继承本机环境的问题，启动时会显式带上本机 PATH、HOME、USERPROFILE、APPDATA 以及 HTTP/HTTPS/ALL/NO_PROXY 代理变量。",
      "修复本地 CLI 模式会被软件预设默认模型覆盖的问题；当未手动填写模型时，软件会读取本机 ~/.claude/settings.json 与 ~/.codex/config.toml 中的当前默认模型，并优先按本地 CLI 配置运行。",
      "补充本地 CLI 配置读取、空模型回退、以及 CLI 启动参数的回归测试，避免后续再次出现“本地环境读不到”或“走不到本地代理模式”的回退。",
    ],
  },
}

const TWO_POINT_TWO_THIRTEEN_CHANGELOG: ChangelogEntry = {
  version: "2.2.13",
  date: "2026-06-11",
  highlights: {
    en: [
      "Added De-AI Skill customization system in Soul to Project Soul with editable rules, reset button, and global application.",
      "Upgraded de-AI rules by integrating Stop Slop, AI Flavor Remover, and Writing Humanizer best practices with 50+ banned words, 5 core methods, and 10-item checklist.",
      "Added Stage 0: Previous Context Analysis that reads full text of previous 3 chapters and performs deep AI analysis before deep-thinking generation.",
      "Added Alibaba Cloud DashScope vector model support (tongyi-embedding-vision-plus/flash-2026-03-06).",
      "Fixed outline refinement showing no available outline despite outline files being listed.",
      "Fixed chapter list sorting (now correctly displays Chapter 1, 2, ..., 10, 20).",
      "Fixed Stage 4: AI Review timeout issues by extending timeout from 2 to 5 minutes, adding auto-retry (max 2 times), and enabling streaming output.",
      "Fixed Cannot read properties of undefined error in review stage with exception protection.",
      "Fixed new/switched AI chat displaying previous chat thinking content by clearing streaming state on each switch.",
      "Optimized context memory: previous chapter ending now extracts body content correctly (removes frontmatter) and increases from 10 to 30 lines (max 1200 chars); recent chapter summaries increased from 500 to 800 chars.",
      "Renamed Deep Chapter Generation to Deep Thinking and Edit Mode to Normal Mode and Edit Chapter for clearer functionality.",
      "Deep Thinking and Normal Mode now mutually exclusive; Normal Mode allows regular chat without deep-thinking flow.",
    ],
    zh: [
      "新增去AI味Skill自定义系统，在灵魂到项目灵魂中可编辑规则、重置为默认、全局应用到所有去AI味功能。",
      "升级去AI味规则，整合Stop Slop、AI Flavor Remover、Writing Humanizer最佳实践，新增50+个禁用词汇、5大核心方法、10项检查清单。",
      "新增阶段0前情分析，深度思考生成章节前强制读取前3章完整正文并进行AI深度分析。",
      "新增阿里百炼DashScope向量模型支持（tongyi-embedding-vision-plus/flash-2026-03-06）。",
      "修复大纲细化生成提示当前项目还没有可用大纲，但界面却显示大纲文件列表的矛盾问题。",
      "修复大纲列表章节排序问题，现在按数字顺序正确排列（第1章到第2章到第10章到第20章）。",
      "修复AI会话深度思考阶段4AI审稿容易中断或长时间卡住的问题，超时从2分钟延长到5分钟，新增自动重试（最多2次），实时流式输出。",
      "修复审稿失败时可能出现的Cannot read properties of undefined报错，增加异常保护。",
      "修复新建或切换AI会话时，新会话会显示上一个会话思考内容的问题，现在每次切换都会清空流式输出状态。",
      "优化上下文记忆：上一章结尾正确提取正文内容（去除frontmatter）并从10行增加到30行（最多1200字符）；近期章节摘要从500字符增加到800字符。",
      "功能命名优化：深度章节生成改名为深度思考，修改模式改名为普通模式和编辑章节，功能更清晰。",
      "深度思考和普通模式互斥切换，普通模式下可以正常对话不走深度思考流程。",
    ],
  },
}

const TWO_POINT_TWO_NINE_CHANGELOG: ChangelogEntry = {
  version: "2.2.9",
  date: "2026-06-09",
  highlights: {
    en: [
      "Fixed AI Outline deep-thinking generation so missing outline context or conversation fields no longer crash the panel with undefined length/trim errors.",
    ],
    zh: [
      "修复 AI 大纲深度思考生成报错：当大纲上下文或对话字段缺失时，不会再因为 undefined 的 length / trim 报错而直接生成失败。",
    ],
  },
}

const TWO_POINT_TWO_EIGHT_CHANGELOG: ChangelogEntry = {
  version: "2.2.8",
  date: "2026-06-08",
  highlights: {
    en: [
      "Added local-environment LLM defaults so an unset model can be filled from VITE_QMAI_LLM_API_KEY, VITE_QMAI_LLM_ENDPOINT, and VITE_QMAI_LLM_MODEL.",
      "Fixed review history chapter attribution so selected chapter file names take priority over stale frontmatter chapter numbers.",
      "Improved review streaming updates to reduce UI refresh pressure without reducing the amount of memory material used for review.",
      "Improved graph cache isolation so different projects no longer share retrieval graphs when they have the same data version.",
      "Added a 3,500-character cap to the deep chapter stage 3 draft prompt so models are asked to keep the first draft under control before later review stages.",
      "Raised the deep chapter length-rewrite failure ceiling to 6,000 characters; after four failed compression attempts, usable long chapters continue to review instead of stopping solely because they are above 3,200 characters.",
    ],
    zh: [
      "修复未单独设置模型时的默认模型读取问题，现在会优先回退到本地环境变量中的模型配置。",
      "修复审查历史的章节归属问题，优先使用当前选中的章节文件名而不是旧 frontmatter 章节号。",
      "优化审查流式更新，减少界面频繁刷新带来的压力，同时保留完整审查上下文。",
      "优化图谱缓存隔离，不同项目即使 dataVersion 相同也不会共用检索图谱。",
      "深度章节第 3 阶段新增 3500 字草稿提示上限，先在初稿阶段抑制模型失控扩写。",
      "深度章节长度重写失败上限提升到 6000 字，连续压缩失败时可保留可用长稿继续审查。",
    ],
  },
}

const TWO_POINT_TWO_SEVEN_CHANGELOG: ChangelogEntry = {
  version: "2.2.7",
  date: "2026-06-06",
  highlights: {
    en: [
      "Hidden the Dismantling Library UI for 2.2.7 and disabled dismantling-structure injection in AI Chat so the feature is fully out of the visible writing flow for now.",
      "Removed the 2.2.6 to 2.2.1 release notes from the in-app changelog list, leaving 2.2.7 as the latest visible 2.2.x entry before 2.2.0.",
      "Fixed AI Chat Continue Unfinished so deep chapter recovery now resumes from a saved stage checkpoint instead of asking the model to guess where to continue.",
      "Deep chapter failures now persist the first interrupted chain, the latest recoverable checkpoint, and the original request, so repeated Continue Unfinished clicks stay anchored to the same task even after later retries fail.",
      "Switching models during Continue Unfinished now still reloads the original interrupted request and resume snapshot before continuing the remaining deep chapter stages.",
      "Fixed immersive chapter editing so typing into a newly inserted paragraph no longer collapses back onto the first line while auto-format saving runs in the background.",
    ],
    zh: [
      "修复沉浸式章节编辑时新段落输入会回跳到首行的问题。",
      "暂时隐藏拆书库界面入口，并停用 AI 会话中的拆书结构注入。",
      "移除软件内 2.2.6 到 2.2.1 的更新日志显示，2.2.x 只保留 2.2.7 与 2.2.0。",
      "修复 AI 会话“继续未完成”偏离原始深度章节任务的问题，恢复时优先读取保存的阶段快照。",
      "深度章节失败时会同时保存原始任务链、最近可恢复快照和原始请求，重复继续时不会越跑越偏。",
      "继续未完成时即使切换模型，也会重新加载原始请求和恢复快照后再继续后续阶段。",
    ],
  },
}

const TWO_POINT_TWO_ZERO_CHANGELOG: ChangelogEntry = {
  version: "2.2.0",
  date: "2026-06-05",
  highlights: {
    en: [
      "Consolidated the recent AI Chat, deep chapter generation, memory import, deletion cleanup, and network resilience fixes into the 2.2.0 release.",
      "Fixed Continue Next Chapter so AI Chat resolves a concrete target chapter number for prompts, context retrieval, chapter goals, timeline positioning, and review calls.",
      "Improved Character Soul matching by using chapter goals, outlines, character states, memory, and cognition context in addition to the latest user request.",
      "Reworked deep chapter length control with a 6,000-character stage-3 safety cap, strict stage-4 optimization to 2,200-3,200 characters, and up to four retries when output remains over 4,000 characters.",
      "Improved Continue Unfinished so failed deep chapter runs preserve and reuse the original request, recoverable stage context, and rebuilt novel context pack.",
      "Extended shared LLM request retry windows and replaced raw request-send/network errors with clearer Chinese explanations.",
      "Kept chapter and outline import memory extraction progress visible in the extraction panel, added cancel-import behavior, and improved source-related memory/entity cleanup after deletion.",
      "Fixed AI Chat stop handling so stopping during thinking or streaming finalizes immediately and ignores late callbacks.",
    ],
    zh: [
      "将近期 AI 会话、深度章节、导入记忆、删除清理和网络稳定性修复整合到 2.2.0。",
      "修复“继续生成下一章”时目标章节号解析错误，确保提示词、上下文、章节目标和时间线都使用正确章节号。",
      "优化 Character Soul 绑定，除最后一句请求外，也会综合章节目标、大纲、角色状态、记忆和认知上下文。",
      "重做深度章节长度控制，第 3 阶段安全上限为 6000 字，第 4 阶段严格优化到 2,200-3,200 字，并允许最多四次重试。",
      "优化“继续未完成”恢复逻辑，失败后会保留原始请求、可恢复阶段上下文和重建后的小说上下文包。",
      "延长共享 LLM 请求重试窗口，并将原始 request-send/network errors 替换为更清晰的中文提示。",
      "保留章节和大纲导入后的记忆提取进度显示，新增取消导入，并完善删除后的来源记忆与实体清理。",
      "修复 AI 会话停止生成不及时的问题，思考阶段和流式阶段都能立即收口。",
    ],
  },
}

const TWO_POINT_ONE_ZERO_CHANGELOG: ChangelogEntry = {
  version: "2.1.0",
  date: "2026-06-05",
  highlights: {
    en: [
      "Added independent Golden Three Chapters constraints for opening, first chapter, and first-three-chapter requests.",
      "Applied Golden Three Chapters rules to both deep chapter generation and ordinary chapter generation.",
      "Optimized Golden Three Chapters output: opening requests generate the first chapter plus directions for chapters two and three, while explicit chapter two or three requests generate only that chapter.",
      "Improved AI Chat dock controls so only one target switch is shown at a time.",
      "Added vertical resizing for AI Chat and AI Outline input boxes.",
      "Fixed AI Chat input resizing limits so the input can expand up to half of the real panel height.",
      "Added chapter file and folder import with automatic chapter-number sorting.",
      "Improved chapter folder import with a pre-scan and memory extraction confirmation.",
      "Added optional chapter memory extraction progress with cancellation during import.",
      "Improved chapter filename wildcard matching for volume and chapter formats.",
      "Lazy-loaded deep chapter generation only when deep mode is enabled.",
      "Cleaned up stale mock assertions so the mocked test suite passes again.",
      "Removed Source Watch and Scheduled Import entries from Settings.",
      "Fixed proxy startup behavior so disabled proxy settings clear inherited proxy environment variables.",
      "Fixed update checks in environments with stale lowercase proxy variables or ALL_PROXY values, and replaced the raw updater error with a clearer Chinese message.",
      "Clarified the deep chapter length limit message for the 4500-character chapter limit.",
      "Fixed deep writing so internal request cancellation after a chapter length cutoff no longer appears as a generation failure.",
      "Fixed AI Review rewrite application so original fragments can still be located when line breaks or spacing differ.",
    ],
    zh: [
      "新增独立的黄金三章开篇约束，覆盖开篇、第一章和前三章请求。",
      "黄金三章规则同时接入深度章节生成和普通章节生成流程。",
      "优化黄金三章输出策略：开篇请求生成第一章正文并附带第二、第三章方向。",
      "明确请求第二章或第三章时，只生成目标章节内容。",
      "优化 AI 会话停靠切换按钮，同一时刻只显示一个停靠目标。",
      "AI 会话与 AI 大纲输入框支持竖向拖拽调整高度。",
      "修复输入框高度上限，最高可扩展到面板实际高度的一半。",
      "新增章节文件与文件夹导入，并自动按章节号排序。",
      "优化章节文件夹导入，导入前先预扫描可导入章节数量。",
      "新增导入时的记忆提取确认流程，可选择是否提取记忆。",
      "新增导入记忆进度显示，并支持在导入过程中取消。",
      "增强章节文件名匹配，兼容卷、章等更复杂命名格式。",
      "深度章节模块改为按需加载，仅在开启深度模式后初始化。",
      "清理过期 mock 断言，恢复 mock 测试套件可通过状态。",
      "设置页移除 Source Watch 与 Scheduled Import 入口。",
      "修复代理启动行为，禁用代理时会清理继承的代理环境变量。",
      "修复更新检查在异常代理环境下的报错，并改成更清晰的中文提示。",
      "补强 AI 审查改写落地逻辑，换行或空格变化后仍能定位原文片段。",
    ],
  },
}

const TWO_POINT_ZERO_CHANGELOG: ChangelogEntry = {
  version: "2.0.0",
  date: "2026-06-04",
  highlights: {
    en: [
      "Major release: upgraded QMAI from a basic AI writing assistant into a staged novel-writing workflow with planning, generation, review, rewrite, and traceable revision loops.",
      "AI Chat now supports deep chapter generation with context analysis, task brief, draft writing, AI review, revision, final lightweight review, and de-AI polish.",
      "AI Outline now uses staged thinking generation with live progress, outline task briefs, draft generation, self-checking, cleaner saving, and quick generation tools for chapter outlines, characters, factions, abilities, foreshadowing, and locations.",
      "Review Center was rebuilt around staged deep review and six independent professional review workflows.",
      "AI Rewrite now provides multi-change previews, editable generated content, regenerate support, confirm-to-replace behavior, View Change highlighting, Ignore, and Restore Original.",
      "Thinking and model compatibility were improved across OpenAI-compatible endpoints, Responses API, Qwen3 thinking models, custom model diagnostics, Chinese endpoint hints, and model list handling.",
      "Memory and chapter workflows were strengthened with re-extract memory actions, persistent progress after page switching, Memory Center edit/delete controls, and clearer memory-risk warnings.",
      "Interface improvements include AI Chat / AI Outline bottom-right docking, fixed double-scrollbar issues, responsive chapter toolbar actions, clearer thinking panels, and localized review/model-setting text.",
      "Feedback submission now includes a fallback path for networks where the desktop HTTP client fails.",
    ],
    zh: [
      "2.0.0 是一次大的能力升级，QMAI 从基础 AI 写作助手升级为分阶段小说创作工作流。",
      "AI 会话新增深度章节生成流程，覆盖上下文分析、任务书、正文草稿、AI 审查、修订与去 AI 润色。",
      "AI 大纲升级为分阶段思考生成，并支持实时进度、任务书、草稿、自检与更干净的保存。",
      "审查中心围绕多阶段深度审查重建，并加入多种独立的专业审查工作流。",
      "AI Rewrite 提供多处改动预览、可编辑生成内容、重新生成、确认替换、查看变化与恢复原文。",
      "加强 thinking 与模型兼容能力，覆盖 OpenAI 兼容接口、Responses API、Qwen3 thinking 等模型。",
      "强化记忆与章节流程，支持重新提取记忆、跨页面保留进度、记忆中心编辑删除与更清晰的风险提示。",
      "界面体验同步优化，包括 AI 会话和 AI 大纲停靠、滚动条问题、章节工具栏与中文化提示。",
      "反馈提交流程增加兜底通道，桌面端 HTTP 客户端异常时仍可尝试提交。",
    ],
  },
}

function isMergedOnePointRelease(version: string): boolean {
  const match = /^1\.0\.(\d+)$/.exec(version)
  if (!match) return false
  const patch = Number(match[1])
  return patch >= 8 && patch <= 32
}

export const CHANGELOG: ChangelogEntry[] = [
  {
    version: "1.0.7",
    date: "2026-06-02",
    highlights: {
      en: [
        "Improved local LLM model handling and startup stability for daily writing sessions.",
        "Refined chapter, memory, and review interactions for a more consistent writing workflow.",
      ],
      zh: [
        "优化本地 LLM 模型处理与启动稳定性，提升日常写作可用性。",
        "继续打磨章节、记忆和审查之间的协同流程。",
      ],
    },
  },
  {
    version: "1.0.0",
    date: "2026-06-01",
    highlights: {
      en: [
        "Fixed stale-memory usage after outline, graph, or snapshot updates.",
        "Snapshot sync now records revision metadata and separates current memory from history.",
      ],
      zh: [
        "修复大纲、图谱或快照更新后仍可能误用旧记忆的问题。",
        "快照同步开始记录修订元数据，并更清楚地区分当前记忆与历史。",
      ],
    },
  },
  {
    version: "0.4.20",
    date: "2026-06-01",
    highlights: {
      en: [
        "AI Chat removed the old final-save/discard draft buttons and kept saving to the chapter library as the draft path.",
        "AI Outline generation added copy and regenerate actions with clearer source references.",
      ],
      zh: [
        "AI 会话移除旧的最终保存与丢弃草稿按钮，保留保存到章节库作为草稿路径。",
        "AI 大纲生成新增复制与重新生成动作，并更清楚地显示引用来源。",
      ],
    },
  },
  {
    version: "0.4.10",
    date: "2026-05-20",
    highlights: {
      en: [
        "Refocused the app as a novel-writing assistant around chapters, outlines, character state, foreshadowing, timelines, and graph views.",
        "Strengthened long-form writing support such as context continuity, chapter memory, and review checks to reduce forgotten details and setting conflicts.",
      ],
      zh: [
        "将产品重新聚焦为小说写作助手，围绕章节、大纲、角色状态、伏笔、时间线和图谱展开。",
        "加强长篇写作支持，提升上下文连续性、章节记忆和审查能力，减少遗忘与设定冲突。",
      ],
    },
  },
]

export function currentVersionChangelog(version: string): ChangelogEntry[] {
  if (version === TWO_POINT_TWO_TWENTY_CHANGELOG.version) return [TWO_POINT_TWO_TWENTY_CHANGELOG]
  if (version === TWO_POINT_TWO_NINETEEN_CHANGELOG.version) return [TWO_POINT_TWO_NINETEEN_CHANGELOG]
  if (version === TWO_POINT_TWO_FIFTEEN_CHANGELOG.version) return [TWO_POINT_TWO_FIFTEEN_CHANGELOG]
  if (version === TWO_POINT_TWO_THIRTEEN_CHANGELOG.version) return [TWO_POINT_TWO_THIRTEEN_CHANGELOG]
  if (version === TWO_POINT_TWO_TWELVE_CHANGELOG.version) return [TWO_POINT_TWO_TWELVE_CHANGELOG]
  if (version === TWO_POINT_TWO_ELEVEN_CHANGELOG.version) return [TWO_POINT_TWO_ELEVEN_CHANGELOG]
  if (version === TWO_POINT_TWO_TEN_CHANGELOG.version) return [TWO_POINT_TWO_TEN_CHANGELOG]
  if (version === TWO_POINT_TWO_NINE_CHANGELOG.version) return [TWO_POINT_TWO_NINE_CHANGELOG]
  if (version === TWO_POINT_TWO_EIGHT_CHANGELOG.version) return [TWO_POINT_TWO_EIGHT_CHANGELOG]
  if (version === TWO_POINT_TWO_SEVEN_CHANGELOG.version) return [TWO_POINT_TWO_SEVEN_CHANGELOG]
  if (version === TWO_POINT_TWO_ZERO_CHANGELOG.version) return [TWO_POINT_TWO_ZERO_CHANGELOG]
  if (version === TWO_POINT_ONE_ZERO_CHANGELOG.version) return [TWO_POINT_ONE_ZERO_CHANGELOG]
  if (version === TWO_POINT_ZERO_CHANGELOG.version) return [TWO_POINT_ZERO_CHANGELOG]
  if (/^2\.2\.[1-6]$/.test(version)) return []
  if (/^2\.1\.(?:[1-9]|10)$/.test(version)) return []
  if (/^2\.0\.(?:[1-9]|1[0-2])$/.test(version)) return []
  if (isMergedOnePointRelease(version)) return []
  return CHANGELOG.filter((entry) => entry.version === version)
}

export function allChangelog(): ChangelogEntry[] {
  return [
    TWO_POINT_TWO_TWENTY_CHANGELOG,
    TWO_POINT_TWO_NINETEEN_CHANGELOG,
    TWO_POINT_TWO_FIFTEEN_CHANGELOG,
    TWO_POINT_TWO_THIRTEEN_CHANGELOG,
    TWO_POINT_TWO_TWELVE_CHANGELOG,
    TWO_POINT_TWO_ELEVEN_CHANGELOG,
    TWO_POINT_TWO_TEN_CHANGELOG,
    TWO_POINT_TWO_NINE_CHANGELOG,
    TWO_POINT_TWO_EIGHT_CHANGELOG,
    TWO_POINT_TWO_SEVEN_CHANGELOG,
    TWO_POINT_TWO_ZERO_CHANGELOG,
    TWO_POINT_ONE_ZERO_CHANGELOG,
    TWO_POINT_ZERO_CHANGELOG,
    ...CHANGELOG.filter((entry) => !isMergedOnePointRelease(entry.version)),
  ]
}
