# Assay 文档

Assay 是一个跑在终端里的编码 agent：内核很小，十二个工具，transcript 可以直接
用文本编辑器打开。这里只放安装和接入模型需要的内容。

| 文档 | 回答什么问题 |
| --- | --- |
| [快速开始](getting-started.md) | 安装、首次运行、provider、模式、会话 |
| [模型提供商](providers.md) | 32 个内置提供商、协议适配器、兼容性怪癖 |

项目 [README](https://github.com/Dh-atomheart/assay/blob/main/README.zh-CN.md)
里有设计概览、权限模式、工具和评测套件。更深的设计笔记不随仓库公开。

## 站点

`docs/index.html`（英文）和 `docs/zh/index.html`（中文）都是从 Markdown 生成的
**自包含单页**，页面右上角可以切换语言。重新生成：

```bash
npm run docs
```

直接用浏览器打开即可；页面不请求网络、不加载外部字体。
