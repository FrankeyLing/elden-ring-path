import {identifier} from './session/index.js';

// Keep the destination relative. The player resolves the old bookmark against its own catalog.
// 只转交旧书签的地点参数，具体目标由玩家地图在本版目录中核对。
const bookmark = new URLSearchParams(location.search);
function sole(key) {
  const value = bookmark.get(key);
  return bookmark.getAll(key).length === 1 && identifier(value) && !/^(?:[a-z][\w+.-]*:|[/\\]{2})/i.test(value.trim()) ?
    value : null;
}
const destination = sole('to');
if (destination) {
  const query = new URLSearchParams({to: destination});
  const origin = sole('from');
  if (origin) query.set('from', origin);
  document.querySelector('a').href = './?' + query;
}
