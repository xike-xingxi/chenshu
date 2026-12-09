# 沉书 APP

小说 + 漫画阅读器。包名 `com.xike.yushu`，当前版本 **1.0.32**（versionCode 132，以 AndroidManifest 为准）。

## 目录

```
沉书APP/
├── 沉书-1.0.32.apk              唯一安装包本体（构建后自动归位到这里）
├── 沉书-1.0.32-测试报告.md
├── 沉书-1.0.32-严重缺陷修复提示词.md
├── 沉书-1.0.32-中等缺陷修复提示词.md
└── src/                        源码（完整可编译）
    ├── build.sh                打包脚本
    ├── keystore.jks            签名密钥（口令见 src/.signing，不入库）
    ├── README.md               项目内部说明
    ├── app/
    │   ├── AndroidManifest.xml
    │   ├── assets/web/         全部前端（index.html / app.js / app.css / engine.js …）
    │   ├── java/com/xike/yushu/ MainActivity / Bridge / WebGrabber / AdFilter
    │   └── res/
    ├── ios/web/                Web 层镜像（每次构建后同步）
    ├── tools/                  构建辅助脚本（抓 seed、生成种子数据）
    └── build/                  构建临时产物（可随时删）
```

## 怎么打包

```bash
cd src
bash build.sh
```

产物会**自动归位到项目根目录**：`沉书APP/沉书-<版本>.apk`。

⚠️ 全盘只留这一份。`build.sh` 打完包会把 `src/build/` 里的成品挪上来，
并清掉 `Download/` 里的同前缀包 —— 不会再出现同一份躺在多个地方的情况。

## 改版本号要动五处

1. `src/app/AndroidManifest.xml` → `versionCode` / `versionName`
2. `src/build.sh` → `VERSION_CODE` / `VERSION_NAME`
3. `src/app/assets/web/app.js` → `var APP_VER`
4. `src/app/assets/web/engine.js` → `MD.ua` 里的版本号
5. `src/app/java/com/xike/yushu/MainActivity.java` → `MD_UA` 里的版本号

## 两个 seed 文件是构建产物

`app/assets/web/rank-seed.js` 和 `comic-seed.js` 由 `build.sh` 在打包前用
`tools/fetch-rank-seed.js` / `tools/make-comic-seed.js` 现场抓取生成，
文件头也写着「别手改」。每次打包内容会变，这是正常的。

## 构建环境

纯手工构建：aapt2 → javac → d8 → zip → apksigner，不依赖 Gradle。
需要 `aapt2`、`d8`、`apksigner` 在 PATH 里（或用 Android SDK 的完整路径）。

## 历史

2026-11-19 从 `/storage/emulated/0/app相关/yushu/` 迁到这里，
旧目录的备份、临时探测文件、历次构建产物已全部清理，只保留这一份本体。
