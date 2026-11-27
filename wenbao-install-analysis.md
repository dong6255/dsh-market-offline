# wenbao 桌面端安装异常分析（2026-11-25）

> 现象：第一次点安装后跳首页；第二次安装显示成功但无法使用；关闭 DSH 桌面端重启后才正常。
> 结论：**三个现象是三个独立原因，安装本身最终是成功的。** 依据是 desktop profile 的持久日志
> `C:\Users\chunh\.dsh\profiles\desktop\.dsh-market\log.ndjson`（下文时间均为本地时间 UTC+8）。

---

## 一、结论速览

| 现象 | 原因 | 性质 |
|---|---|---|
| 点安装后跳首页 | 桌面宿主在 profile 变更后重放插件组合（replay），页面被整体重载，落回首页；当时正处在「卸载旧 wenbao → 装新 wenbao」的中间 | 宿主热重载的副作用，不是安装成功后的跳转 |
| 中间几次安装失败（日志里是 4 次） | 目录记录 `package_name=dsh-wenbao` 与 tgz 内真实包名 `@local/wenbao` 不符，下载校验拒绝；该错误路径**不写持久日志**，只留下 `MUTATION_FAILED` | 目录数据问题 + 可诊断性缺口 |
| 显示成功但无法使用 | 安装确实成功且服务端已热加载（hot=true），但 wenbao 是「面板即开关」插件：右栏面板是客户端 bundle，运行中的页面必须**刷新**才会加载它；面板没加载 → `wenbao_*` 工具不存在。市场顶部有「1 项变更，刷新后生效」横幅，但 ✓ 成功记录让人以为已经可用 | 客户端 bundle 需要页面刷新 + 插件自身的面板门控设计 |
| 重启后正常 | 磁盘状态完全正确（依赖、bundles、无禁用行），重启从头组合一切 | 正常行为 |

---

## 二、证据时间线（log.ndjson 原文摘录）

背景：14:30 之前 wenbao 已在运行（toggle 日志 `fiber=true`），但市场日志里**没有它的首次安装记录**——
第一份应该是手工 `pnpm add` 或官方「设置→插件」页装的，不走市场。这次是为了验证市场安装流程，先卸载再装。

```
14:30:22  toggle   @local/wenbao -> off: fiber=true          ← 关掉开关（fiber 没停，见 §5）
14:30:22  toggle   dsh.profile.bundles removed … (#696)
14:30:22  patch    disabled row wenbao in cordis.patch.yml
14:30:28  uninstall-start  @local/wenbao (profile desktop)   ← 开始卸载
          ……（约 58 秒，宿主 removeBundle + pnpm remove）……
14:31:26  toggle   @local/wenbao: no loader entry matched    ← 宿主已把条目摘掉
14:31:26  （cordis.patch.yml 被重写，清理禁用行 —— 文件 mtime 佐证）
14:31:33  toggle   @local/wenbao: no loader entry matched
          ★ 卸载没有收尾日志（uninstall exit=…）——宿主 replay 在此刻重载了市场/页面
14:31:44  drain    install …/intranet/dsh-wenbao: failed (MUTATION_FAILED)
14:33:44  drain    同上
14:34:50  drain    同上
14:35:10  drain    同上                                     ← 共 4 次，全部静默失败
14:37:28  install  dsh-notify … exit=0 hot=true              ← 同为内网插件，装成功（说明目录服务正常）
14:38:04  update-in-place  file:…87b50cd3….tgz: not updated in place … using remove and install
14:38:12  install  @local/wenbao: the host's own replay activated it; adopted … (#814, #827)
14:38:12  install  file:…87b50cd3….tgz exit=0 hot=true       ← 安装成功，服务端热加载
14:38:12  drain    install …/intranet/@local/wenbao: succeeded
14:38:13  toggle   @local/wenbao -> off: fiber=true          ← 最后一次操作，没有收尾；随后进程退出
```

注意两个关键变化：

1. 失败的 4 次目录 URL 是 `intranet/dsh-wenbao`，成功那次是 `intranet/@local/wenbao`
   —— 中间改过 MySQL `market_plugins` 的 `package_name`（改成与 tgz 一致）。
2. 成功的 tgz（`87b50cd3….tgz`，29.7 MB）14:38:04 才落盘；失败的 4 次没有留下任何 tgz
   —— 与「下载后校验失败、rename 未发生」完全吻合（`intranet.ts` 里校验全过才 rename）。

磁盘终态（全部正确，所以重启即好）：

- `package.json`：`"@local/wenbao": "file:.dsh-market-packages/87b50cd3….tgz"`，且在 `dsh.profile.bundles` 里；
- `.dsh-market/state.json`：`disabled: []`；
- `cordis.patch.yml`：无 wenbao 禁用行；
- 依赖（pdfjs-dist、docx、@embedpdf 等）已按 hoisted 布局装入 profile `node_modules`。

---

## 三、现象 1：为什么点安装后跳首页

桌面宿主拥有整个插件组合。profile 的 manifest 一变，宿主就重放组合，**市场本身也会被卸载重建**，
页面随之整体重载，落回桌面端默认页（首页）。代码里多处明确预期这件事：

- `src/routes.ts:9026` 附近（#987）：「this process can be unloaded in between (the official Desktop
  replays its plugin set after a profile change)」；
- `src/official-desktop.ts` dispose 注释（#1151）：「The host reloads the market while an operation
  the market started is still inside the manager」——操作还在宿主里跑，发起它的市场实例已经没了；
- `src/client/market-install.ts:523` 附近：「operation holding the lock reloads the page and takes the row」。

本次的时间耦合：卸载 14:30:28 开始，宿主在 14:31:26 前后写 manifest 并 replay；
第一次安装点击是 14:31:44 —— 正好落在 replay 窗口里。页面重载回首页，安装请求随旧实例中断。
用户感知到的「点安装 → 跳首页」，实际是**卸载触发的宿主 replay 恰好砸在安装点击上**。

> 页面重载后落在哪个路由由桌面宿主决定（不在本仓库）；市场自己的刷新流程会用
> `sessionStorage['dshm-tab']` 恢复标签页，但宿主触发的重载不带这个标记。

---

## 四、现象 2：中间 4 次失败为什么「看不到原因」

安装路由对内网包先下载校验（`src/intranet.ts:128-199` `downloadIntranetPackage`）：
sha256 → 解包读 `package/package.json` → **`manifest.name !== entry.npm || manifest.version !== entry.version`
就拒绝**（`intranet.ts:189`）。tgz 的真实名字是 `@local/wenbao`（v2.2.0），而当时目录行写的是
`dsh-wenbao` → 每次都抛 `IntranetInstallError`「包名或版本与目录不符」。

问题在于这个错误的落日志路径（`src/routes.ts:9961-9964`）：

```ts
if (error instanceof IntranetInstallError || (isIntranetMarket() && error instanceof CatalogLoadError)) {
  sendJson(response, 502, { error: error.message })
  return        // ← 没有 logEvent，持久日志里一个字都没有
}
```

drain 协调器只记下 HTTP 结果的通用码（`src/drain.ts:268-275` `failureCode` → `MUTATION_FAILED`）。
于是日志里只有 4 行 `failed (MUTATION_FAILED)`，原因只在操作面板的失败详情里
（`drain.ts:1091-1092` 会带上 server 的 error 文案），不点开就看不到。

**这是可诊断性缺口**：内网安装特有的失败（校验不符、文件服务拒绝、超 64MB……）全都不写持久日志，
而它们恰恰是离线市场最需要事后追查的失败。

---

## 五、现象 3：为什么「显示成功」却用不了，重启才行

### 5.1 安装确实成功了，服务端也热加载了

14:38:12 的日志：`exit=0 hot=true`，且「the host's own replay activated it; adopted」——
宿主自己的 replay 把服务端挂载好了，市场按 #814/#827 的规则**收养**（adopt）而不是二次挂载。
`hot=true` 对服务端是诚实的。

### 5.2 但 wenbao 的可用性取决于客户端面板，而面板需要刷新页面

wenbao 自己的 `cordis.patch.yml`（装好的包内原文）：

```yaml
# 文宝（WenBao）：one host plugin plus its right-sidebar panel.
# The panel is the plugin's switch — while it is closed no wenbao_* tool exists.
- insert:
    - id: wenbao
      name: "@local/wenbao"
      config:
        enabled: true
        requirePanel: true
```

`package.json` 声明 `dsh.client.inject: ["@deepseek-ai/dsh-client-ui-sidebar-right"]`。
也就是说：**右栏面板没加载 → 面板关着 → `wenbao_*` 工具根本不存在。**

客户端 bundle 注入发生在页面组合时。安装时运行中的页面不会自动组合新 bundle，
必须刷新。市场对此有明确提示——安装返回 `hot` 后进 `hotNames`
（`src/client/market-install.ts:415-420`），与 toggle 的 `refreshNames` 合并成
`pendingRefreshNames`（`src/client/market-render.tsx:1022-1025`），渲染成顶部横幅
（`src/client/MarketHead.tsx:382-395`）：

> **1** 项变更，刷新后生效 〔刷新〕

但操作记录本身是 ✓ done（`needsRefresh: body.hot !== true` → hot 安装不带「需重启/刷新」标记），
用户看到 ✓ 就认为装好可用了，没有点横幅里的「刷新」。结果：没有面板、没有工具 → 「无法使用」。

### 5.3 最后的开关尝试与重启

14:38:13 用户拨了开关（`-> off: fiber=true`），这是日志最后一行：
后续的状态写入都没发生（state.json / patch / package.json 的 mtime 都停在 14:38:12），
随后进程退出——与「关掉桌面端重启」的叙述吻合。重启后从磁盘干净组合，面板出现，工具可用。

---

## 六、附带发现（与本次现象相关但独立）

1. **wenbao 的 fiber 关不掉**：14:30:22 与 14:38:13 两次 disable 都是 `off: fiber=true`
   （`src/themes.ts:314-315`，update 已落地但 fiber 仍在）。持久层写对了所以重启能生效，
   但「开关关不掉运行中的插件」本身值得查——可能是 teardown 挂起或 bundle 行不受 disabled 驱动。
2. **卸载没有收尾日志**：14:30:28 的 uninstall 没有 `exit=` 行，与宿主 replay 中途卸载市场实例一致；
   操作在宿主里继续完成，但 UI 永远收不到答复（#1151 描述的场景）。
3. **首次安装不在市场日志里**：14:30 前 wenbao 已在运行，说明第一份不走市场（手工/官方插件页）。
   排查时不要误以为市场日志丢了记录。

---

## 七、修复选项（供选择，未实施）

| # | 方案 | 解决什么 | 代价/风险 |
|---|---|---|---|
| A | `routes.ts:9961` 的 502 分支补 `logEvent('error','install', …)`（内网校验失败全族） | 失败可追查，日志不再只有 MUTATION_FAILED | 极小，纯增日志 |
| B | 卡片/操作面板把 drain 失败原因直接显示在行内（现在要点开详情） | 用户当场看到「包名与目录不符」，不用猜 | 小，UI 文案布局 |
| C | 带 client 部分的插件 hot 安装后，像主题一样自动 `location.reload()` 回「已安装」页并带 toast | 彻底消灭「装好了但用不了」的窗口 | 打断用户当前页面；需判断 `packageHasClientPart`；与现有横幅二选一 |
| D | 保留横幅但升级呈现：hot 安装的 ✓ 记录上加「刷新后可用」角标，横幅常驻直到刷新 | 不打断用户，但把「下一步」说清楚 | 小，符合 AGENTS.md「说完现象说下一步」 |
| E | 宿主 replay 重载页面时恢复原路由（桌面宿主侧，或市场写 sessionStorage 导航标记） | 不再「跳首页」 | 涉及宿主行为，本仓库只能做一半 |
| F | 查 wenbao disable 不停 fiber 的问题（插件侧或 loader 侧） | 开关语义恢复可信 | 独立问题，需单独复现 |

建议组合：**A + B 先做**（低风险、直接补齐本次暴露的诊断缺口），**C 或 D 二选一**解决核心体验问题，
E/F 作为后续项。

### 实施状态（2026-11-25）

**D 已实施**（用户选定）：保留顶部横幅，✓ 操作记录本身标「刷新后可用」。

- `src/verify.ts`：`ActivationResult` 增加 `client?: true`，仅在 live 判定且包声明了 `dsh.client` 时置位。
- `src/drain.ts`：`DrainOutcome` 增加 `refreshToUse`（install + hot + 激活表里有 client）。
  扫描整张激活表而非按操作名取——操作名是目录显示名，激活表按包名键控，两者可以不同（本次事故正是如此）。
- `src/client/operations.ts`：`OperationRecord.refreshToUse`，与 `needsRefresh` 同样「写入存储、刷新后丢弃」。
- `src/client/market-install.ts`（内联路径）、`market-sync.ts`（drain 投影 + 日志收尾）置位。
- `src/client/OperationsPanel.tsx`：done 行优先显示 `opDoneRefreshToUse`，行内带「刷新」按钮。
- `src/client/locales.ts`：zh「已安装 · 刷新后可用」/ en「Installed · refresh the page to use it」/ ja 对应文案。
- 纯服务端热安装（无客户端部分）不提示刷新，避免制造新的「常态噪音」。

验证：`npm run typecheck` 通过；operations/verify/drain 161 例、market-section 组件 575 例全过（含新增 7 例）。
完整 `npm test` 有 87 个**预先存在**的失败（changelog/flows/install/registry/telemetry/update-notifications-routes），
已用 stash 基线对照确认与本次改动无关（主因是工作区未提交的内网改动使测试读到了真实内网目录，及 win32 junction 行为）。

A/B/C/E/F 未实施。