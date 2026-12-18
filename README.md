# Hydrogen Music

Hydrogen Music **0.8.8** 是由 [xleave](https://github.com/xleave) 维护的本地桌面音乐播放器。界面使用 Vue 3，Tauri 2 和 Rust 负责扫描音乐库、读取标签和原生播放。无需登录，音乐文件、封面、歌词和播放记录均留在本机。

## 安装

正式版见 [Releases](https://github.com/xleave/Hydrogen-Music/releases)。试用分支改动时，登录 GitHub，在 [Hydrogen Music CI](https://github.com/xleave/Hydrogen-Music/actions/workflows/rust-local-player.yml) 选择对应提交的成功构建，从 **Artifacts** 下载并解压测试包。

| 平台 | 构建产物 | 安装方法 |
| --- | --- | --- |
| Fedora 43 x86_64 | `hydrogen-music-fedora-rpm` | 在解压目录执行 `sudo dnf install "./Hydrogen Music-0.8.8-1.x86_64.rpm"` |
| Windows x64 | `hydrogen-music-windows-nsis` | 运行 `Hydrogen Music_0.8.8_x64-setup.exe` |

测试包与正式版共用应用标识和本地数据。替换同版本程序前请先从托盘退出。若已安装相同版本和发行号的 RPM，将上述命令中的 `install` 改为 `reinstall`。

## 使用

在「设置」的「本地目录」中添加音乐文件夹，返回音乐库后等待递归扫描完成。可按文件夹、专辑或歌手浏览，双击歌曲开始播放。支持收藏、自建歌单、顺序播放、列表循环、单曲循环和随机播放。退出后保留队列、播放位置、音量和播放模式。

- **歌词** 优先读取音频内嵌歌词，再查找同目录下同名的 UTF-8 歌词文件，例如 `Example.flac` 和 `Example.lrc`。缺少歌词时不会联网搜索。
- **格式** 扫描器识别 `mp3`、`flac`、`wav`、`aac`、`m4a`、`ogg`、`opus`、`wma`、`ape`、`alac`、`aiff`、`mp2`、`mpc`、`wv` 和 `speex`。无法读取标签时按文件名入库。实际播放取决于 Rodio 和 Symphonia 对文件容器及编码的支持。
- **媒体控制** Linux 通过 MPRIS 接入系统播放器控件，Windows 使用系统媒体控件。

## 开发与打包

安装 Node.js 24、Rust stable 和对应平台的 [Tauri 2 开发依赖](https://v2.tauri.app/start/prerequisites/)。Windows 需要 MSVC C++ 构建工具和 WebView2。Fedora 43 可用以下命令安装系统依赖。

```bash
sudo dnf install nodejs npm gcc gcc-c++ make curl wget file \
  webkit2gtk4.1-devel openssl-devel alsa-lib-devel \
  libappindicator-gtk3-devel librsvg2-devel libxdo-devel rpm-build patchelf
```

在仓库根目录运行开发版。

```bash
npm ci
npm run start
```

关闭开发版后，可在同一目录运行测试和构建检查。

```bash
npm test
npm run build
cargo check --manifest-path src-tauri/Cargo.toml
cargo test --manifest-path src-tauri/Cargo.toml
```

| 本机平台 | 打包命令 | 输出目录 |
| --- | --- | --- |
| Fedora | `npm run tauri -- build --bundles rpm` | `src-tauri/target/release/bundle/rpm/` |
| Windows | `npm run tauri -- build --bundles nsis` | `src-tauri/target/release/bundle/nsis/` |

[CI 工作流](.github/workflows/rust-local-player.yml) 在创建、重新打开或更新 PR、手动运行以及推送 `v*` 标签时触发。验证通过后并行构建两个平台的安装包。只有标签构建会发布 GitHub Release。

## 桌面端验收

1. 用带内嵌歌词、带同名 LRC 和无歌词的歌曲连续切歌，核对声音、封面、歌词高亮和系统媒体控件。
2. 加载中暂停、继续播放，在曲尾拖回前段。切到损坏文件时，确认旧音源停止且出现提示。
3. 随机播放时插队、删除歌曲，从托盘退出再启动，核对当前曲目、下一首和断点。
4. 移除音乐目录并重新打开设置，确认目录更改已保存，旧扫描结果不会重新出现。

排查异常时，可查看应用日志目录中的 `frontend-errors.log` 和 `crash.log`。播放器模块与索引设计见[架构说明](docs/performance-architecture.md)。

## 致谢与许可

感谢 [xleave/myune_music_material](https://github.com/xleave/myune_music_material) 提供本地音乐格式、元数据和歌词读取策略参考。项目采用 [MIT License](LICENSE)。
