const params = new URLSearchParams(location.search);
if (params.has('review')) {
  const {review} = await import('./review.js?route148_1');
  review(params.size === 1 ? params.get('review') : null);
} else {
  // Start one shared worker while the browser loads the map controls.
  // 浏览器加载地图控件时，所有请求共用的后台线程就可以开始读取地图。
  const player = import('./main.js?detail148_1_2');
  try {
    const [ui, map] = await Promise.all([player, import('./platform/client.js?well148_1_1').then(client => client.openMap())]);
    await ui.start(map);
  } catch (error) {
    (await player).showStartupError(error);
  }
}
