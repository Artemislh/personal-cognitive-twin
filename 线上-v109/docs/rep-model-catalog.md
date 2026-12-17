# 按用途管理模型

模型设置页新增模型目录。支持对话、Embedding、ReRank、视觉和语音五类首选项；不同登录用户各自保存设置。目录由部署者提供，页面不接收密钥或服务 URL。首选项是持久化配置，不会自动接管现有对话、知识库检索或媒体流程。云端状态只反映部署凭据是否存在，不拨测、不处理真实资料。接入任意外部生产提供方前须单独完成授权、适配和验收。

由部署者设置 `TWIN_MODEL_CATALOG` JSON 数组，例如：

```json
[
  {"id":"local-chat","type":"dialogue","provider":"ollama","model":"local-installed-model"},
  {"id":"local-embed","type":"embedding","provider":"ollama","model":"local-installed-embed"},
  {"id":"speech-primary","type":"speech","provider":"hosted","model":"deployment-model","secretBinding":"TWIN_PROVIDER_SPEECH_KEY"}
]
```

独立 Node 版额外显式启用 `TWIN_ENABLE_OLLAMA=1` 后才允许本机探测。Ollama 必须已安装、模型已下载并绑定 127.0.0.1:11434。仅本机的对话和向量模型可探测；不下载模型、不走代理、不支持远程 Ollama。探测只发送固定合成文字，不读取资料，不保存模型输出。对话或向量探测通过不代表接入业务推理。
