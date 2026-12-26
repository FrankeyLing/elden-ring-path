# 阅读位置与请求有效期

玩家从托莉娜剑攻略打开石剑钥匙的临时查询时，页面先调用 `remember` 保存正在阅读的位置，再调用 `push` 打开查询。按浏览器后退键时，`onRestore` 会收到原目标、出发点、面板和地图视野。前进键可以再回到钥匙查询。每条阅读记录都保存了本次访问内可以返回的层数。从其他站点直接打开攻略时，页面上的返回键会打开探索页。

临时查询上方保留原物品名、步数和正在阅读的动作。即使从搜索结果进入其他物品，玩家也可以点这条记录回到原行程。首页的继续入口会回到上次确认的位置，玩家可以核对地标后再继续引导。

```js
import {createSession} from './index.js';

const session = createSession({
  initial: {location: {page: 'explore'}},
  validateTarget: canOpen,
  onRestore: render,
});
render(session.current, 'initial');
```

`canOpen(location)` 应调用当前版本的目录和地点选择器。只有返回 `true` 时，页面才会采用该目标。旧链接存在歧义或取法已经撤下时，页面可从 `session.rejected.requested` 取出原始编号，请玩家重新选择。重复参数等格式问题会记为 `invalid-link`。

## 浏览记录

`session.current` 包含公开位置 `location` 和仅供当前浏览记录恢复的 `view`。模块保留应用的部署子目录。

| 字段 | 写入地址的内容 |
| --- | --- |
| `page` | 探索 `explore`、攻略 `guide`、行程 `journey` 或周目 `cycle` |
| `itemId`、`sourceId`、`siteId`、`claimId` | 物品、来源、地点和领取组的公开编号 |
| `routeId`、`origin` | 路线和起点的公开编号 |
| `mode`、`section` | 当地攻略 `local`、步行 `walk` 或传送 `travel`，以及从零开始的段落序号 |

`view` 可以包含地图返回的 `camera`、面板高度档位 `panel`、滚动位置 `scrollTop`、焦点元素 `focusId`、搜索词 `query`、预览地点 `previewId` 和阅读步骤 `step`。面板可取 `closed`、`summary` 或 `reading`。阅读步骤只用于还原画面，确认到达的地标保存在周目进度里。

- `push(location, view)` 新增浏览记录。`replace(location, view)` 更新当前记录。页面可在手势结束后和打开临时查询前调用 `remember(viewPatch)`，只更新发生变化的字段。
- `back()` 和 `forward()` 调用浏览器历史记录。页面在完成布局后恢复地图、焦点和滚动位置。首次加载或刷新时读取 `current`，浏览器前进后退和页面缓存恢复会触发 `onRestore`。
- 页面销毁时调用 `destroy()`，解除事件监听并中止未结束的请求。

## 加载与重试

`session.load(key, signal => edition.resource(name, signal))` 按当前导航复用相同键的读取。每份资源要使用独立的键，例如底图、索引和当前路线。失败后再调用同一入口就会重取失败的资源。只更新阅读位置会保留已经载入的内容。

切换地点或返回上一页时，模块会中止先前的请求。数据版本、角色、周目进度或偏好变化时，页面也应主动调用 `invalidate()`。即使底层读取忽略中止信号，旧请求仍会以 `AbortError` 结束。行程返回后，调用方须通过公共行程模块核对查询和段落引用。

## 历史入口

两个旧研究地址共用一份[退役提示](../retired.html)。点击“打开玩家地图”后，浏览器会把唯一的目标和起点参数带回当前站点。重复的目标会让链接回到地图首页，其他旧参数不会传入玩家页面。

遇到 `guide`、`demo` 或 `to` 旧参数时，页面先向查询线程核对迁移登记和地点归属，再将对应领取点写入浏览记录。刷新后按物品、来源和地点编号恢复。同一物品对应多个地点时，页面保留起点并列出候选地点。旧目标已经撤回时，搜索栏会保留原名。链接混用了多个目标时，页面会返回探索页。

## 复验

从程序仓根目录运行 `node tests/session/browser.mjs`。测试默认使用 Microsoft Edge，可以通过 `PLAYWRIGHT_MODULE` 和 `BROWSER_EXE` 指定已安装的浏览器驱动和浏览器。独立测试页会在浏览器内拦截请求，核对历史记录、刷新、非法链接、过时结果和失败重试。
