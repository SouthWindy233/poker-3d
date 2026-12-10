# ♠ 3D 德州扑克 · 轻量联机版（纯 Node.js，免登录免编译）

零复杂依赖，直接兼容 Windows + Node.js 18~26！

## 第 1 步：启动游戏服务（只需 10 秒）

在当前文件夹地址栏输入 `cmd` 回车打开黑框，依次输入：
```bash
npm install
npm start
```
看到终端打印出 `http://localhost:3000` 和 `http://192.168.x.x:3000` 就启动成功了！
- **同一 Wi-Fi 下的朋友**：手机直接打开终端显示的 `http://192.168.x.x:3000` 就能立刻开房联机。

## 第 2 步：拉异地好友联机（免费生成公网链接，无需注册账号）

保持上面的黑框别关，**再新开一个终端窗口**，运行：
```bash
winget install --id Cloudflare.cloudflared -e
```
装完后运行（以后每次开玩只需这一行）：
```bash
cloudflared tunnel --url http://localhost:3000
```
终端会立刻输出一个 `https://xxxx.trycloudflare.com` 公网网址，发给微信好友点开就能跨网联机！

## 进阶：永久免费托管到云端（可选）

把本文件夹上传到 GitHub 后，在 [Render.com](https://render.com/) 新建一个免费 **Web Service**（Build Command 填 `npm install`，Start Command 填 `npm start`），即可获得永久公网链接，关电脑也能玩。
