# 私人 Wiki 集成

这是同一个私有站点中的任务页，沿用登录和所有者隔离。导航可加 `<a href="/wiki">Wiki</a>`，不要给它绑定现有哈希页签的 data 属性。Wiki 页提供返回资料库的链接。不需要数据库迁移或新增配置，不调用模型或第三方。

- 创建时显式选择已有资料的某个版本与行号，每页 1–8 段、每段最多 8 行、1800 字。中途不改原文。
- 草稿只在本人的 Wiki 列表可见，明确确认才变成已确认页面。可以关联同一所有者既有的已确认页面。写入时原子检查版本、管事人策略与原文。
- 页面存证据定位及内容指纹，阅读按原始版本实时取回。新资料版本不替换旧引用；删掉引用源后，页面提示不可用，不再显示摘录。明显凭据和隐藏控制字符禁止用于摘录；这不是通用隐私识别。
- 搜索 Wiki 标题（暂不全文检索）。撤下页面后不再列出，原文及备份中的历史页版本保留。
- Wiki 不主动写进知识图谱、记忆、画像，不隐式加入模型上下文。
- 已有知识库备份保存 Wiki 历史与保留来源。配套新版校验器支持这类备份；旧版校验器会拒绝未知保留记录。备份校验允许引用被用户删除的来源；恢复后仍显示不可用。
- 离线恢复回填前须使用新版构建产物；没有新建站点或测试真实资料。

集成为 `worker/wiki.mjs`、`web/wiki-format.mjs` 和三份 `web/wiki.{html,css,mjs}`。已有文件中仅构建脚本、主 worker 分发和备份格式校验有 glue。合并后 `npm run build && node --test worker/wiki.test.mjs`。

## Evidence attribution, v106

For an intact conversation turn with an explicit backward marker (for example, “以上是另一个 AI 给的整改总结。” on its own line), the evidence view can identify the prior quote, separately introduced personal requirements and explicit undecided applicability. Labels are computed on reading exact pinned source lines, not stored as copied text; confirmation of the Wiki document does not validate external claims or create a graph edge or a memory. This rule is deliberately limited: it does not infer authorship of arbitrary pasted material or stitch quoted text across archive shards. Existing backup validation is not reinterpreted. Cloud model setup and existing stored decisions are unchanged.

### Find an imported conversation by title from the dialogue

Use “查历史聊天《完整标题》” in the dialogue. In-site evidence mode also accepts a bare exact title when the punctuation is ordinary, or the archive title copied from the library. This locates current imported ChatGPT/Dot entries, groups their chunks by stable conversation identity, and links one screened, complete, attributable user line. It is not semantic full-conversation summarization. Same-title conversations are offered separately by date if there are two to four; their raw text is not returned before explicit selection. “Not found” differs from “found without a quotable original.” There is no graph prerequisite, provider call, graph/portrait write, or new library button in this path.

### Archive answers to location questions

Site evidence mode recognises bounded subject + location questions for capitals, provincial seats, headquarters and places of birth. It requires a direct, affirmative sentence from an intact selected historical assistant reply; ignores the earlier question and later unrelated quiz prompt; shows it as historical, not independently verified, with the matching source line. Missing, incomplete and conflicting evidence remain explicit rather than guessed. There is no place-name answer table, provider call for this branch, graph prerequisite, or update to the profile.
