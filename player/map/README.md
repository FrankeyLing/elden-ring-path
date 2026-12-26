# 玩家地图

页面在具有可用宽度和高度的容器内调用 `createMap`，并加载同目录的 `map.css`。底图、透明路线画布和地点按钮分层绘制。首页打开时就能查询已载入的目录。查询或翻页会复用同一图层正在下载的底图。切换图层会取消先前的请求，解码中的旧图也会在显示前检查取消信号。页面负责将目录中的点投到当前图层的逻辑坐标上。地图接收的点一律为 `[x, y]`，原点在图层左上角。

```js
import {createMap} from './index.js';

const map = createMap(host, {onSelect, onGroup, onHover, onCamera});
const bytes = await edition.resource(resourceName, signal);
if (await map.setPlane({id, width, height, bytes})) {
  map.setPins(pins);
  map.setLines(lines);
  map.fit(points, {padding: 60, maxZoom: 3});
}
```

`width` 和 `height` 使用攻略索引中的逻辑宽高。运行底图会经过缩放，若直接用解码后的图像尺寸换算，标记就会错位。资源读取由版本模块负责。调用方应在收到字节后核对请求仍然有效，再交给 `setPlane`。如果两次解码同时进行，较早的调用会返回 `false`。解码失败时保留原底图。新图层生效时会清除旧标记和折线。

## 路线与标记

`setLines` 接收由 `{points, kind}` 组成的数组。每个对象表示一段连续的路。数据中若有断口，就要在断口两边分别提供独立的点列。绘制时每段都单独起笔。普通路线使用 `walk`，预览使用 `preview`。只有主动引导中的当前路段才用 `active` 显示方向。回程可以使用 `return`，与去程坐标完全逆序的折线会合并成双向箭头。调用方也可以把已核实的重合部分直接标为 `both`。

`setPins` 接收由 `{id, point, label, kind, count}` 组成的数组。编号在该层必须唯一。`count` 表示同地点的来源组数，默认值为 1。标记支持赐福 `grace`、起点 `start`、岔口 `fork`、换层 `level`、折返 `return`、终点 `end`、危险处 `danger`、地标 `landmark` 和物品 `item`。

缩小时，相邻标记会合并。放大后，标记会摊开并用引线指回真实位置。仍然重叠的地点会通过 `onGroup(ids)` 交给地点列表。没有传入此回调时，地图会显示内置列表。玩家选择地点时会触发 `onSelect(id)`。悬停和键盘聚焦会触发 `onHover(id)`，移开时传入 `null`。列表可用 `highlight(id)` 同步高亮。

## 视野与操作

The map recalculates the automatic route overview when the usable area changes. A manual view retains its center and scale. On an eligible candidate row, press Right Arrow to focus its map pin. Escape closes an open group first, then returns to the row.

可用区域改变时，地图会重新调整路线总览的比例。如果玩家已手动调整视野，转屏后会保留原来的中心和比例。在当前图层上已有对应标记的候选行中，按右方向键可将焦点移到地图标记。退出键会先收起已展开的地点列表，再按一次就会回到原来的候选行。

- `setInsets({left, right, top, bottom})` 接收遮挡地图的面板边距，单位为屏幕像素。页面应先设置边距，再调用 `fit(points, options)`。省略点列可显示全图。
- `camera()` 返回图层 `plane`、逻辑中心 `center`、缩放倍率 `zoom` 和手动操作标记 `manual`。转屏和面板变动会保留逻辑中心。关闭临时查询后可以用 `restore(camera)` 恢复同一图层的视野。
- `focus(point, zoom)` 定位到指定点，省略倍率就沿用当前倍率。`zoom(factor)` 可按比例缩放。更新标记或折线时，地图会保留玩家手动调整过的视野。
- 玩家可以拖动、滚轮缩放或双指缩放。键盘聚焦地图后，方向键可平移，加减键可缩放，Home 键可查看全图。若页面自带工具栏，可在创建地图时传入 `controls: false`。
- `onCamera(camera)` 提供最新视野。页面离开时应调用 `destroy()`，释放底图地址和尺寸观察器。

## 独立复验

浏览器测试以实际发布读取器载入内部底图，叠加人工构造的折线和标记。六种视口分别核对标记中心、触控区域和点击位置。测试还检查滚轮锚点、双指缩放、键盘选择、列表焦点、控件避让、断口透明像素以及换层时迟到的解码结果。测试叠加的折线仅用于显示核对。
