// split.js -- 右侧多面板:树形无限细分(工具栏预设 + 右键 split right / split down / clone pane)
// 布局树:{type:'split', direction:'row'|'column', ratio, first, second} | {type:'leaf', id, siteId}
// 每个叶子对应一个 webview(或空白格);几何由树递归算出,前端给元素设 left/top/width/height,
// native-layout.js 会按每个视图的矩形同步原生 WebView2 子窗口,拖分隔条即可实时调整比例。
// 左右分与上下分语义对称:都只把目标格二分(可无限嵌套),a|b 中对 b 向右分 => row(a, row(b, c))。
// 关闭某个面板时其叶子被兄弟节点替换(自适应上收),树只剩一个叶子时回到单窗模式。
//
// 树按 tab 归属:一个 tab 一棵树(根 tab 是第一格里的站点),tabA -> split1 -> split2/split3。
// 切到别的 tab 时当前树挂起到 splitTrees(视图保活、只隐藏,不销毁、不 reload),切回原样恢复;
// 只有根 tab 被关闭/整棵树被丢弃时才真正销毁。树里除根 tab 外的页面是面板页(paneOnly),
// 不再出现在 tab 栏,关闭面板或退出分屏时按 paneHadTab 归还 tab 或销毁。
// 保留 splitTree/splitLayout/splitFocusLeafId 作为“当前激活树”的工作副本,其它树在 splitTrees 里。
//
// bytebase 防护:它的 SPA 对“面板 resize”有缺陷(放大时抛 Panel constraints not found 落错误页)。
// ①隐藏视图不清内联几何(避免无谓尺寸突变);②容器/格子过小不写几何(SPLIT_MIN_VIEW);
// ③重排后探测错误页,命中才自动 reload(带冷却与熔断),见 splitScheduleBytebaseCheck。

const SPLIT_MIN_RATIO = 0.15;
const SPLIT_MAX_RATIO = 0.85;
const SPLIT_GAP = 4;
const SPLIT_PAD = 4;
const SPLIT_BAR = 10;
const SPLIT_TITLE_H = 18;      // 每格顶部标题条高度(在面板内部,原生子窗口会盖住浮层所以放内部)
const SPLIT_MIN_PANE_H = 40;   // 页面区最小高度
const SPLIT_MIN_VIEW = 40;     // 视图最小宽/高:小于此值不写几何(0 尺寸会让 bytebase 等 SPA 崩成错误页)
// bytebase 错误页自愈常量(与 electron 版一致)
const SPLIT_BYTEBASE_CHECK_DELAY = 700;
const SPLIT_BYTEBASE_GROW_CHECK_DELAY = 220;
const SPLIT_BYTEBASE_RELOAD_COOLDOWN = 30000;
const SPLIT_BYTEBASE_GROW_RATIO = 1.02;
const SPLIT_BYTEBASE_BREAKER_WINDOW = 120000;
const SPLIT_BYTEBASE_BREAKER_LIMIT = 3;

let splitTree = null;      // 当前激活树;null = 当前 tab 没有分屏
let splitLayout = 'single'; // single | columns2 | rows2 | grid4 | custom(右键细分后)
let splitFocusLeafId = '';
let splitRootTabId = '';   // 当前激活树的根 tab:rootTabId -> 整棵树
let paneSequence = 0;
const splitPanes = new Map(); // leafId -> { siteId, el } el: webview 元素或空白 div
let splitDragging = null;
/* 挂起的分屏树:rootTabId -> { tree, layout, focusLeafId, focusIndex }
 * 切到别的 tab 时当前工作树被挂到这里(视图保活),切回时恢复为工作副本;
 * 关闭根 tab / 主动丢弃时才从这张表里删除并销毁其面板页视图。 */
const splitTrees = new Map();

function splitIsActive() {
  return splitTree !== null;
}

function nextPaneId() {
  paneSequence += 1;
  return 'pane-' + paneSequence;
}

/* ===== 树操作 ===== */
function splitCreateLeaf(siteId) {
  return { type: 'leaf', id: nextPaneId(), siteId: siteId || null };
}

function splitLeaves(node, acc) {
  const out = acc || [];
  if (!node) return out;
  if (node.type === 'leaf') { out.push(node); return out; }
  splitLeaves(node.first, out);
  splitLeaves(node.second, out);
  return out;
}

function splitFindLeaf(node, leafId) {
  if (!node) return null;
  if (node.type === 'leaf') return node.id === leafId ? node : null;
  return splitFindLeaf(node.first, leafId) || splitFindLeaf(node.second, leafId);
}

function splitFindParent(node, leafId, parent) {
  if (!node) return null;
  if (node.type === 'leaf') return node.id === leafId ? parent : null;
  return splitFindParent(node.first, leafId, node) || splitFindParent(node.second, leafId, node);
}

/* 用新的替换节点替换掉 target 叶子,返回是否替换成功 */
function splitReplaceLeaf(node, leafId, replacement) {
  if (!node) return false;
  if (node.type === 'leaf') return false;
  if (node.first.type === 'leaf' && node.first.id === leafId) { node.first = replacement; return true; }
  if (node.second.type === 'leaf' && node.second.id === leafId) { node.second = replacement; return true; }
  return splitReplaceLeaf(node.first, leafId, replacement) || splitReplaceLeaf(node.second, leafId, replacement);
}

/* 删除叶子:父节点被兄弟节点顶替(自适应),返回新的子树根 */
function splitRemoveLeaf(node, leafId) {
  if (!node || node.type === 'leaf') return node;
  if (node.first.type === 'leaf' && node.first.id === leafId) return node.second;
  if (node.second.type === 'leaf' && node.second.id === leafId) return node.first;
  const first = splitRemoveLeaf(node.first, leafId);
  if (first !== node.first) { node.first = first; return node; }
  const second = splitRemoveLeaf(node.second, leafId);
  if (second !== node.second) { node.second = second; return node; }
  return node;
}

/* ===== 树按 tab 归属 ===== */

/* 在所有树(当前工作树 + 挂起树)里定位站点,返回 { rootTabId, leafId, suspended } */
function splitLocateSite(siteId) {
  if (!siteId) return null;
  if (splitTree) {
    const leaf = splitLeaves(splitTree).find((item) => item.siteId === siteId);
    if (leaf) return { rootTabId: splitRootTabId, leafId: leaf.id, suspended: false };
  }
  for (const [rootTabId, entry] of splitTrees) {
    const leaf = splitLeaves(entry.tree).find((item) => item.siteId === siteId);
    if (leaf) return { rootTabId, leafId: leaf.id, suspended: true };
  }
  return null;
}

/* 站点所属的根 tab(不在任何树里返回空串) */
function splitRootTabOfSite(siteId) {
  const found = splitLocateSite(siteId);
  return found ? found.rootTabId : '';
}

/* 树里除根 tab 外的站点都是面板页:不再出现在 tab 栏(关闭面板/退出分屏时按 paneHadTab 归还) */
function splitMarkPaneSites(rootTabId, tree) {
  if (!tree) return;
  splitLeaves(tree).forEach((leaf) => {
    const site = leaf.siteId ? findSiteById(leaf.siteId) : null;
    if (!site || leaf.siteId === rootTabId) return;
    site.paneOnly = true;
    if (site.paneHadTab === undefined) site.paneHadTab = !site.isClone && tabOrder.includes(site.id);
  });
  const rootSite = rootTabId ? findSiteById(rootTabId) : null;
  if (rootSite) { delete rootSite.paneOnly; delete rootSite.paneHadTab; }
}

/* 清掉分屏 DOM 装饰(不动视图本身:页面保持加载,切回来不 reload)。
 * 注意:不清理视图的内联几何 —— 隐藏视图保持原尺寸,避免尺寸突变触发 bytebase 崩溃。 */
function splitDetachPanes() {
  if (webviewContainer && webviewContainer.classList) webviewContainer.classList.remove('split');
  [...webviewContainer.querySelectorAll('.split-empty, .split-bar, .pane-title')].forEach((el) => el.remove());
  if (webviewContainer && webviewContainer.style && webviewContainer.style.removeProperty) {
    webviewContainer.style.removeProperty('--pane-focus');
  }
  splitPanes.clear();
  splitTitleElements.clear();
  splitLastSignature = '';
  splitLastLogged = '';
  Object.entries(webviews).forEach(([id, wv]) => {
    if (!wv || !wv.classList) return;
    wv.classList.remove('pane', 'split-focused');
  });
}

/* 把当前工作树挂起(切 tab 时用):树结构进 splitTrees,视图保活只隐藏 */
function splitStashActive() {
  if (splitTree && splitRootTabId) {
    splitTrees.set(splitRootTabId, {
      tree: splitTree,
      layout: splitLayout,
      focusLeafId: splitFocusLeafId,
      focusIndex: Math.max(0, splitLeaves(splitTree).findIndex((leaf) => leaf.id === splitFocusLeafId)),
    });
  }
  splitTree = null;
  splitLayout = 'single';
  splitFocusLeafId = '';
  splitRootTabId = '';
  splitDetachPanes();
  splitPersist();
}

/* 激活/恢复时补建缺失的视图:站点已删除的格子留空(与持久化规则一致) */
function splitEnsureLeafViews(node) {
  if (!node) return node;
  if (node.type === 'leaf') {
    if (!node.siteId) return node;
    const site = findSiteById(node.siteId);
    if (!site) { node.siteId = null; return node; }
    if (!webviews[site.id] && typeof createWebview === 'function') createWebview(site);
    if (!webviews[site.id]) { node.siteId = null; return node; }
    if (node.siteId !== splitRootTabId) site.paneOnly = true;
    return node;
  }
  node.first = splitEnsureLeafViews(node.first);
  node.second = splitEnsureLeafViews(node.second);
  return node;
}

/* 激活某个 root tab 的树:挂起树 -> 工作副本,并让面板页从 tab 栏消失 */
function splitActivateRoot(rootTabId) {
  if (!rootTabId) return false;
  if (splitTree && splitRootTabId === rootTabId) return true;
  const entry = splitTrees.get(rootTabId);
  if (!entry || !entry.tree) return false;
  if (splitTree) splitStashActive();
  splitTrees.delete(rootTabId);
  splitRootTabId = rootTabId;
  splitTree = splitEnsureLeafViews(entry.tree);
  const leaves = splitLeaves(splitTree);
  if (!splitTree || splitTree.type !== 'split' || leaves.length < 2) {
    const only = leaves.length ? leaves[0] : null;
    splitTree = null;
    splitLayout = 'single';
    splitFocusLeafId = '';
    splitRootTabId = '';
    splitDetachPanes();
    if (only && only.siteId) selectSite(findSiteById(only.siteId));
    return false;
  }
  splitLayout = entry.layout || 'custom';
  const wanted = (entry.focusLeafId && splitFindLeaf(splitTree, entry.focusLeafId))
    || (Number.isInteger(entry.focusIndex) ? leaves[entry.focusIndex] : null)
    || leaves.find((leaf) => leaf.siteId === rootTabId)
    || leaves[0];
  splitFocusLeafId = wanted ? wanted.id : leaves[0].id;
  splitMarkPaneSites(rootTabId, splitTree);
  const focused = splitFindLeaf(splitTree, splitFocusLeafId);
  if (focused && focused.siteId) currentSiteId = focused.siteId;
  webviewContainer.classList.add('split');
  if (typeof content !== 'undefined' && content && content.classList) content.classList.add('loaded');
  splitSyncPanes(true);
  if (typeof renderTabs === 'function') renderTabs();
  if (currentSiteId) saveLastTab();
  log('[split] 恢复 tab 的分屏树:', rootTabId, leaves.map((leaf) => leaf.siteId || 'blank').join(','));
  return true;
}

/* 丢弃某棵挂起树(根 tab 关闭):连带销毁不再被其它树引用的面板页视图 */
function splitDropSuspendedTree(rootTabId) {
  const entry = splitTrees.get(rootTabId);
  if (!entry) return false;
  splitTrees.delete(rootTabId);
  splitLeaves(entry.tree).forEach((leaf) => {
    if (!leaf.siteId || leaf.siteId === rootTabId) return;
    if (splitLocateSite(leaf.siteId)) return;      // 别的树还在用这个页面
    const site = findSiteById(leaf.siteId);
    if (!site || !site.paneOnly) return;
    if (typeof destroyWebview === 'function') destroyWebview(site);
  });
  splitPersist();
  log('[split] 丢弃挂起的分屏树:', rootTabId);
  return true;
}

/* 切到别的 tab:当前分屏挂起(不销毁、不 reload),目标站点按单窗显示 */
function splitLeaveToTab(siteId) {
  if (!splitTree) return false;
  const rootId = splitRootTabId;
  splitStashActive();
  log('[split] 分屏挂起(tab 切换,树保留):', rootId || '(无)', '->', siteId || '(无)');
  return true;
}

/* 当前 tab 已有挂起的树时先恢复成工作副本 */
function splitResumeTreeOfCurrentTab() {
  if (splitTree || !currentSiteId) return false;
  if (!splitTrees.has(currentSiteId)) return false;
  return splitActivateRoot(currentSiteId);
}

/* 同一个根 tab 不允许同时存在挂起树和工作副本 */
function splitTakeOverSuspendedOfRoot() {
  if (!splitRootTabId || !splitTrees.has(splitRootTabId)) return false;
  return splitActivateRoot(splitRootTabId);
}

/* ===== bytebase 错误页自愈(与 electron 版一致) ===== */
const splitBytebaseGuard = { timer: null, growPending: false, lastReloadAt: {}, lastArea: {}, reloadHistory: {}, broken: {} };

function splitBytebasePaneIds() {
  if (!splitTree) return [];
  return splitLeaves(splitTree)
    .map((leaf) => (leaf.siteId ? findSiteById(leaf.siteId) : null))
    .filter((site) => site && site.type === 'bytebase' && webviews[site.id])
    .map((site) => site.id);
}

function splitTrackBytebaseArea(siteId, rect) {
  if (!rect) return false;
  const area = Math.max(0, rect.width) * Math.max(0, rect.height);
  const prev = splitBytebaseGuard.lastArea[siteId];
  splitBytebaseGuard.lastArea[siteId] = area;
  return typeof prev === 'number' && prev > 0 && area > prev * SPLIT_BYTEBASE_GROW_RATIO;
}

function splitMarkBytebaseGrowth() {
  if (!splitTree) return;
  const rects = splitComputeRects(splitTree, splitContainerArea());
  let grew = false;
  splitLeaves(splitTree).forEach((leaf) => {
    if (!leaf.siteId) return;
    const site = findSiteById(leaf.siteId);
    if (!site || site.type !== 'bytebase') return;
    const pane = splitPaneParts(rects[leaf.id]).pane;
    if (splitTrackBytebaseArea(site.id, pane)) grew = true;
  });
  if (grew) splitBytebaseGuard.growPending = true;
}

function splitCheckBytebasePane(siteId) {
  const site = findSiteById(siteId);
  const wv = webviews[siteId];
  if (!site || !wv) return Promise.resolve(false);
  // tauri 视图是自定义元素/原生子窗口:探测脚本走 eval_view(与自动登录同一通道)
  const evalScript = (wv && typeof wv.evalView === 'function') ? wv.evalView : null;
  if (splitBytebaseGuard.broken[siteId]) return Promise.resolve(false);
  const last = splitBytebaseGuard.lastReloadAt[siteId];
  if (last && Date.now() - last < SPLIT_BYTEBASE_RELOAD_COOLDOWN) return Promise.resolve(false);
  const script = "(function(){const t=(document.body&&document.body.innerText)||'';"
    + "return {crashed:/\u53d1\u751f\u610f\u5916\u9519\u8bef|Something went wrong/i.test(t.slice(0,4000))};})()";
  const run = evalScript ? Promise.resolve(evalScript(script)) : Promise.resolve(false);
  return run
    .then((res) => {
      if (!res || !res.crashed) return false;
      const now = Date.now();
      splitBytebaseGuard.lastReloadAt[siteId] = now;
      const history = (splitBytebaseGuard.reloadHistory[siteId] || []).filter((t) => now - t < SPLIT_BYTEBASE_BREAKER_WINDOW);
      history.push(now);
      splitBytebaseGuard.reloadHistory[siteId] = history;
      if (history.length >= SPLIT_BYTEBASE_BREAKER_LIMIT) {
        splitBytebaseGuard.broken[siteId] = true;
        log('[split] bytebase 面板反复崩溃,停止自动刷新(请手动刷新或缩小面板):', site.name, history.length, '次');
        return false;
      }
      try {
        wv.reload();
        log('[split] bytebase 面板检测到错误页,已自动重新加载:', site.name);
      } catch (error) {
        log('[split] bytebase 面板重新加载失败:', site.name, error && error.message);
      }
      return true;
    })
    .catch(() => false);
}

function splitScheduleBytebaseCheck() {
  if (typeof setTimeout !== 'function') return;
  if (splitBytebaseGuard.timer) clearTimeout(splitBytebaseGuard.timer);
  splitBytebaseGuard.timer = null;
  const ids = splitBytebasePaneIds();
  if (!ids.length) { splitBytebaseGuard.growPending = false; return; }
  const delay = splitBytebaseGuard.growPending ? SPLIT_BYTEBASE_GROW_CHECK_DELAY : SPLIT_BYTEBASE_CHECK_DELAY;
  splitBytebaseGuard.growPending = false;
  splitBytebaseGuard.timer = setTimeout(() => {
    splitBytebaseGuard.timer = null;
    ids.forEach((id) => { splitCheckBytebasePane(id); });
  }, delay);
}




/* ===== 分屏布局持久化(与 Electron 版一致) ===== */
function splitSerializeTree(node) {
  if (!node) return null;
  if (node.type === 'leaf') {
    const siteId = node.siteId && !node.siteId.startsWith('page-dyn-') ? node.siteId : null;
    return { type: 'leaf', siteId };
  }
  return {
    type: 'split',
    direction: node.direction,
    ratio: Math.round(Math.min(SPLIT_MAX_RATIO, Math.max(SPLIT_MIN_RATIO, node.ratio)) * 1000) / 1000,
    first: splitSerializeTree(node.first),
    second: splitSerializeTree(node.second),
  };
}

function splitSnapshot() {
  const trees = [];
  const pushTree = (rootTabId, tree, layout, focusLeafId) => {
    if (!rootTabId || !tree) return;
    const serialized = splitSerializeTree(tree);
    if (!serialized || serialized.type !== 'split') return;
    const leaves = splitLeaves(tree);
    const focusIndex = leaves.findIndex((leaf) => leaf.id === focusLeafId);
    trees.push({ rootTabId, layout: layout || 'custom', focusIndex: focusIndex < 0 ? 0 : focusIndex, tree: serialized });
  };
  splitTrees.forEach((entry, rootTabId) => pushTree(rootTabId, entry.tree, entry.layout, entry.focusLeafId));
  pushTree(splitRootTabId, splitTree, splitLayout, splitFocusLeafId);
  return { version: 2, activeRootTabId: splitTree ? splitRootTabId : '', trees };
}

let splitLastSaved = '';

function splitPersist(force) {
  const snapshot = splitSnapshot();
  const signature = JSON.stringify(snapshot);
  if (!force && signature === splitLastSaved) return;
  splitLastSaved = signature;
  if (!window.desktopApp || typeof window.desktopApp.saveSplitLayout !== 'function') return;
  Promise.resolve(window.desktopApp.saveSplitLayout(snapshot))
    .catch((error) => log('[split] 保存布局失败:', error && error.message));
}

function splitDeserializeTree(node) {
  if (!node || typeof node !== 'object') return null;
  if (node.type === 'leaf') {
    const siteId = typeof node.siteId === 'string' ? node.siteId : null;
    const usable = siteId && findSiteById(siteId) && webviews[siteId] ? siteId : null;
    return splitCreateLeaf(usable);
  }
  if (node.type !== 'split') return null;
  const ratio = typeof node.ratio === 'number' ? node.ratio : 0.5;
  const first = splitDeserializeTree(node.first);
  const second = splitDeserializeTree(node.second);
  if (!first || !second) return first || second;
  return { type: 'split', direction: node.direction === 'column' ? 'column' : 'row', ratio, first, second };
}

/* 快照里的第一个非空叶子(用于 v1 快照推断根 tab) */
function splitFirstLeafSiteId(node) {
  if (!node || typeof node !== 'object') return '';
  if (node.type === 'leaf') return typeof node.siteId === 'string' ? node.siteId : '';
  return splitFirstLeafSiteId(node.first) || splitFirstLeafSiteId(node.second) || '';
}

/* 启动时恢复分屏树;幂等,兼容 v1 单树快照(v1 根 tab 取树里第一个叶子)。 */
function splitRestore(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return false;
  splitTree = null;
  splitLayout = 'single';
  splitFocusLeafId = '';
  splitRootTabId = '';
  const entries = [];
  if (Array.isArray(snapshot.trees)) {
    snapshot.trees.forEach((item) => {
      if (item && item.rootTabId && item.tree) entries.push(item);
    });
  } else if (snapshot.tree) {
    const firstLeafSiteId = splitFirstLeafSiteId(snapshot.tree);
    const usable = (id) => id && webviews[id];
    entries.push({
      rootTabId: snapshot.rootTabId
        || [firstLeafSiteId, state.lastTab, currentSiteId].find((id) => usable(id))
        || '',
      tree: snapshot.tree,
      layout: snapshot.layout,
      focusIndex: snapshot.focusIndex,
    });
  }
  if (!entries.length) return false;
  splitTrees.clear();
  entries.forEach((item) => {
    if (!item.rootTabId || !webviews[item.rootTabId]) return;
    const tree = splitDeserializeTree(item.tree);
    if (!tree || tree.type !== 'split') return;
    splitTrees.set(item.rootTabId, {
      tree,
      layout: typeof item.layout === 'string' ? item.layout : 'custom',
      focusLeafId: '',
      focusIndex: Number.isInteger(item.focusIndex) ? item.focusIndex : 0,
    });
  });
  if (!splitTrees.size) return false;
  let activeRoot = (snapshot.activeRootTabId && splitTrees.has(snapshot.activeRootTabId)) ? snapshot.activeRootTabId : '';
  if (!activeRoot) {
    activeRoot = [state.lastTab, currentSiteId, [...splitTrees.keys()][0]].find((id) => id && splitTrees.has(id)) || '';
  }
  const activated = activeRoot ? splitActivateRoot(activeRoot) : false;
  splitTrees.forEach((entry, rootTabId) => splitMarkPaneSites(rootTabId, entry.tree));
  if (splitTree) splitMarkPaneSites(splitRootTabId, splitTree);
  if (typeof renderTabs === 'function') renderTabs();
  splitLastSaved = JSON.stringify(splitSnapshot());
  log('[split] 已恢复分屏树:', [...splitTrees.keys()].map((id) => id + '(挂起)').join(',') || '(无挂起)',
    '| 激活:', activeRoot || '(无)');
  return activated || splitTrees.size > 0;
}

/* 在指定格右侧横向二分该格(新格空白);与上下分完全对称,可嵌套 */
function splitColumnRightOf(leafId, siteId) {
  splitResumeTreeOfCurrentTab();
  if (!splitTree && currentSiteId) {
    splitRootTabId = splitRootTabId || splitRootTabOfSite(currentSiteId) || currentSiteId;
    splitTakeOverSuspendedOfRoot();
  }
  return splitLeaf(leafId, 'row', siteId || null);
}

/* ===== 几何计算 ===== */
/* 把树映射成每个叶子的矩形(相对 webviewContainer 的像素坐标) */
function splitComputeRects(node, area, out) {
  const rects = out || {};
  if (!node) return rects;
  if (node.type === 'leaf') {
    rects[node.id] = area;
    return rects;
  }
  const gap = SPLIT_GAP;
  const ratio = Math.min(SPLIT_MAX_RATIO, Math.max(SPLIT_MIN_RATIO, node.ratio));
  if (node.direction === 'row') {
    const usable = Math.max(0, area.width - gap);
    const firstWidth = Math.round(usable * ratio);
    splitComputeRects(node.first, { ...area, width: firstWidth }, rects);
    splitComputeRects(node.second, { ...area, left: area.left + firstWidth + gap, width: Math.max(0, usable - firstWidth) }, rects);
  } else {
    const usable = Math.max(0, area.height - gap);
    const firstHeight = Math.round(usable * ratio);
    splitComputeRects(node.first, { ...area, height: firstHeight }, rects);
    splitComputeRects(node.second, { ...area, top: area.top + firstHeight + gap, height: Math.max(0, usable - firstHeight) }, rects);
  }
  return rects;
}

function splitContainerArea() {
  const rect = webviewContainer.getBoundingClientRect();
  return {
    left: SPLIT_PAD,
    top: SPLIT_PAD,
    width: Math.max(0, rect.width - SPLIT_PAD * 2),
    height: Math.max(0, rect.height - SPLIT_PAD * 2),
  };
}

/* 只在与上次不同的时候写几何,避免每次重排都触发样式重算 */
function splitSetRect(el, rect) {
  if (!el || !el.style || !rect) return;
  const signature = rect.left + ',' + rect.top + ',' + rect.width + ',' + rect.height;
  if (el.__rectSig === signature) return;
  el.__rectSig = signature;
  el.style.position = 'absolute';
  el.style.left = rect.left + 'px';
  el.style.top = rect.top + 'px';
  el.style.width = rect.width + 'px';
  el.style.height = rect.height + 'px';
}

const splitTitleElements = new Map();

function splitApplyRect(el, rect) {
  if (!el || !el.style) return;
  el.style.position = 'absolute';
  el.style.left = rect.left + 'px';
  el.style.top = rect.top + 'px';
  el.style.width = rect.width + 'px';
  el.style.height = rect.height + 'px';
}

/* 空白格:中央列出最近打开过的页面,点击在该格里打开 */
/* 空白格里的“最近打开”:过去打开历史去重(含动态页面)+ 左侧树站点 + 其它已打开 tab。
 * 顺序 = 历史(按时间倒序) → 树顺序 → 其它 tab(按 URL 排序,不随当前 tab 变化)。
 */
function splitRecentEntries(limit) {
  const seen = new Set();
  const entries = [];
  // 去重键 = 规范化 URL(去尾斜杠/统一小写);没有 URL 时退回站点 id
  const keyOf = (url, id) => {
    const text = String(url || '').trim().toLowerCase().replace(/\/+$/, '');
    return text || ('id:' + id);
  };

  (Array.isArray(recentSites) ? recentSites : []).forEach((item) => {
    if (!item) return;
    const site = item.siteId ? findSiteById(item.siteId) : null;
    const url = item.url || (site && site.url) || '';
    const name = item.name || (site && site.name) || url;
    if (!url) return;
    const key = keyOf(url, site ? site.id : name);
    if (seen.has(key)) return;
    seen.add(key);
    const group = site ? groups.find((g) => g.sites.some((s) => s.id === site.id)) : null;
    entries.push({
      site: site || { id: 'url:' + url, name, url, type: 'web', groupKey: item.groupKey || 'page', isDynamic: true },
      groupLabel: group ? group.label : (item.groupKey || 'page'),
    });
  });

  groups.forEach((group) => group.sites.forEach((site) => {
    const key = keyOf(site.url, site.id);
    if (seen.has(key)) return;
    seen.add(key);
    entries.push({ site, groupLabel: group.label });
  }));

  const extras = [];
  if (typeof getOpenedSitesInOrder === 'function') {
    getOpenedSitesInOrder().forEach((site) => {
      if (!site) return;
      const key = keyOf(site.url, site.id);
      if (seen.has(key)) return;
      seen.add(key);
      const group = groups.find((g) => g.sites.some((s) => s.id === site.id));
      extras.push({ site, groupLabel: group ? group.label : (site.groupKey || '') });
    });
  }
  extras.sort((a, b) => String(a.site.url || '').localeCompare(String(b.site.url || '')));
  extras.forEach((entry) => entries.push(entry));

  return entries.slice(0, limit || 20);
}

/* 点选历史项:已在树里直接填入;历史里的动态页面按 URL 重建后填入 */
function splitOpenEntryInLeaf(leafId, entry) {
  if (!entry || !entry.site) return;
  const site = entry.site;
  const known = site.id && findSiteById(site.id);
  if (known) { splitOpenInLeaf(leafId, known); return; }
  if (!site.url) return;
  const group = (typeof ensurePageGroup === 'function' ? ensurePageGroup() : null)
    || groups.find((item) => item.key === 'page');
  if (!group) return;
  dynamicPageCounter += 1;
  const created = {
    id: 'page-dyn-' + dynamicPageCounter,
    groupKey: group.key,
    type: 'web',
    name: typeof uniquePageName === 'function' ? uniquePageName(group, site.name) : (site.name || site.url),
    url: site.url,
    isDynamic: true,
  };
  group.sites.push(created);
  if (typeof dynamicPages !== 'undefined' && Array.isArray(dynamicPages)) dynamicPages.push(created);
  renderSidebar();
  splitOpenInLeaf(leafId, created);
}

function splitCreateEmptyPane(leafId) {
  const box = document.createElement('div');
  box.className = 'split-empty';
  box.dataset.paneId = leafId;
  const title = document.createElement('div');
  title.className = 'split-empty-title';
  title.textContent = '最近打开';
  // 过滤框:按站点名/分组名简单过滤下面的列表
  const filter = document.createElement('input');
  filter.type = 'text';
  filter.className = 'split-empty-filter';
  filter.placeholder = '过滤站点…';
  filter.spellcheck = false;
  const list = document.createElement('div');
  list.className = 'split-empty-list';
  const entries = splitRecentEntries();
  if (!entries.length) {
    const tip = document.createElement('div');
    tip.className = 'split-empty-tip';
    tip.textContent = '没有可打开的页面';
    list.appendChild(tip);
  } else {
    entries.forEach((entryArg) => {
      const { site, groupLabel } = entryArg;
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'split-empty-item';
      item.title = (groupLabel ? groupLabel + ' · ' : '') + site.name;
      item.dataset.filterText = (site.name || '') + ' ' + (groupLabel || '');
      const name = document.createElement('span');
      name.className = 'split-empty-name';
      name.textContent = site.name;
      const meta = document.createElement('span');
      meta.className = 'split-empty-meta';
      meta.textContent = groupLabel || '';
      item.append(name, meta);
      item.addEventListener('click', () => splitOpenEntryInLeaf(leafId, entryArg));
      list.appendChild(item);
    });
  }
  box.append(title, filter, list);
  filter.addEventListener('input', () => {
    const needle = filter.value.trim().toLowerCase();
    let visible = 0;
    list.querySelectorAll('.split-empty-item').forEach((item) => {
      const hay = (item.dataset.filterText || item.textContent || '').toLowerCase();
      const matched = !needle || hay.includes(needle);
      item.style.display = matched ? '' : 'none';
      if (matched) visible += 1;
    });
    const tip = list.querySelector('.split-empty-tip');
    if (tip) {
      tip.style.display = visible ? 'none' : '';
      if (visible) tip.textContent = '';
    }
  });
  filter.addEventListener('mousedown', (event) => event.stopPropagation());
  webviewContainer.appendChild(box);
  return box;
}


/* 把叶子矩形拆成"标题条 + 页面区":页面区整体下移,原生 WebView2 子窗口按该矩形同步 */
function splitPaneParts(rect) {
  const titleHeight = Math.min(SPLIT_TITLE_H, Math.max(0, rect.height - SPLIT_MIN_PANE_H));
  return {
    title: { left: rect.left, top: rect.top, width: rect.width, height: titleHeight },
    pane: { left: rect.left, top: rect.top + titleHeight, width: rect.width, height: Math.max(0, rect.height - titleHeight) },
  };
}


/* 焦点面板描边色:跟随菜单主题(当前分组色,与 tab/侧栏激活色同源);取不到回退主题蓝 */
const SPLIT_FOCUS_FALLBACK = '#4f46e5';

function splitFocusColor(site) {
  if (!site) return SPLIT_FOCUS_FALLBACK;
  const group = groups.find((item) => item.sites.some((s) => s.id === site.id))
    || groups.find((item) => item.key === site.groupKey);
  if (group && typeof group.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(group.color)) return group.color;
  return SPLIT_FOCUS_FALLBACK;
}

function splitApplyFocusColor(site) {
  if (!webviewContainer || !webviewContainer.style) return;
  webviewContainer.style.setProperty('--pane-focus', splitFocusColor(site));
}

/* 每格自己的标题条:站点名(空白格为"空白"),焦点格高亮;点击聚焦该格 */
function splitUpdatePaneTitle(leaf, rect, focused) {
  let title = splitTitleElements.get(leaf.id);
  if (title && title.isConnected === false) { splitTitleElements.delete(leaf.id); title = null; }
  if (!title) {
    title = document.createElement('div');
    title.className = 'pane-title';
    title.dataset.paneId = leaf.id;
    const dot = document.createElement('span');
    dot.className = 'pane-title-dot';
    const name = document.createElement('span');
    name.className = 'pane-title-name';
    title.append(dot, name);
    title.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      event.stopPropagation();
      window.desktopApp.invoke('context_menu', { kind: 'pane', siteId: leaf.id, x: event.clientX, y: event.clientY })
        .catch((error) => log('[context-menu]', '打开面板菜单失败:', error.message));
    });
    title.addEventListener('mousedown', (event) => {
      if (event.target && event.target.closest && event.target.closest('.pane-title-actions')) return;
      event.preventDefault();
      event.stopPropagation();
      const target = splitFindLeaf(splitTree, leaf.id);
      if (target && target.siteId) {
        const site = findSiteById(target.siteId);
        if (site) selectSite(site);
      }
    });
    // 标题条最右侧三个按钮:左右分 / 上下分 / 关闭(都作用于这个面板)
    const actions = document.createElement('span');
    actions.className = 'pane-title-actions';
    const makeAction = (kind, label, text) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'pane-title-btn';
      button.dataset.action = kind;
      button.dataset.paneId = leaf.id;
      button.title = label;
      button.textContent = text;
      button.addEventListener('mousedown', (event) => event.stopPropagation());
      button.addEventListener('click', (event) => {
        event.stopPropagation();
        const currentLeaf = splitFindLeaf(splitTree, leaf.id);
        if (!currentLeaf) return;
        if (kind === 'close-pane') { splitClosePane(currentLeaf.id); return; }
        splitFocusLeafId = currentLeaf.id;
        if (kind === 'split-right') splitColumnRightOf(currentLeaf.id, null);
        else splitLeaf(currentLeaf.id, 'column', null);
      });
      return button;
    };
    actions.append(
      makeAction('split-right', '左右分屏', '⇔'),
      makeAction('split-down', '上下分屏', '⇕'),
      makeAction('close-pane', '关闭面板', '✕'),
    );
    title.appendChild(actions);
    splitTitleElements.set(leaf.id, title);
    webviewContainer.appendChild(title);
  }
  const site = leaf.siteId ? findSiteById(leaf.siteId) : null;
  const text = leaf.siteId ? (site ? site.name : leaf.siteId) : '空白';
  const name = title.querySelector('.pane-title-name');
  if (name && name.textContent !== text) name.textContent = text;
  const actionButtons = title.querySelectorAll ? title.querySelectorAll('.pane-title-btn') : [];
  actionButtons.forEach((button) => { button.dataset.paneId = leaf.id; });
  title.title = text;
  title.classList.toggle('focus', focused);
  splitSetRect(title, rect);
  title.style.zIndex = '4';
  return title;
}

/* ===== 渲染 ===== */
let splitLastSignature = '';
let splitLastLogged = '';

function splitSyncPanes(force) {
  const leaves = splitLeaves(splitTree);
  const area = splitContainerArea();
  // 容器还没布局出来(窗口隐藏等)时直接跳过,否则会把所有面板算成 0 尺寸
  if (area.width < SPLIT_MIN_VIEW || area.height < SPLIT_MIN_VIEW) return;
  const signature = [splitFocusLeafId, area.width, area.height,
    leaves.map((leaf) => leaf.id + ':' + (leaf.siteId || '')).join('|')].join('#');
  if (!force && signature === splitLastSignature) return;
  splitLastSignature = signature;
  const wanted = new Set(leaves.map((leaf) => leaf.id));
  // 清理已不存在叶子的空白格
  [...webviewContainer.querySelectorAll('.split-empty')].forEach((box) => {
    if (!wanted.has(box.dataset.paneId)) box.remove();
  });
  const rects = splitComputeRects(splitTree, splitContainerArea());
  const wantedPanes = new Set(leaves.map((leaf) => leaf.id));
  [...webviewContainer.querySelectorAll('.pane-title')].forEach((title) => {
    if (!wantedPanes.has(title.dataset.paneId)) title.remove();
  });
  leaves.forEach((leaf) => {
    let entry = splitPanes.get(leaf.id);
    if (!entry) { entry = { siteId: null, el: null }; splitPanes.set(leaf.id, entry); }
    const parts = splitPaneParts(rects[leaf.id]);
    const focused = leaf.id === splitFocusLeafId;
    if (leaf.siteId) {
      const wv = webviews[leaf.siteId];
      if (entry.el && entry.el.classList.contains('split-empty')) { entry.el.remove(); entry.el = null; }
      if (wv) {
        wv.classList.add('active');
        // 格子过小(布局未完成/极窄窗口)不写几何:0 尺寸会让 bytebase 等 SPA 崩成错误页
        if (parts.pane.width >= SPLIT_MIN_VIEW && parts.pane.height >= SPLIT_MIN_VIEW) splitSetRect(wv, parts.pane);
        entry.el = wv;
      }
      entry.siteId = leaf.siteId;
    } else {
      if (!entry.el || !entry.el.classList.contains('split-empty')) {
        if (entry.el && entry.el.classList) entry.el.classList.remove('active');
        entry.el = splitCreateEmptyPane(leaf.id);
      }
      splitSetRect(entry.el, parts.pane);
      entry.siteId = null;
    }
    const el = entry.el;
    if (el) {
      el.classList.toggle('split-focused', focused);
      if (!el.classList.contains('split-empty')) el.classList.add('active');
    }
    splitUpdatePaneTitle(leaf, parts.title, focused);
  });
  splitRenderSplitters();
  splitPersist();
  const focusedLeaf = splitFindLeaf(splitTree, splitFocusLeafId);
  splitApplyFocusColor(focusedLeaf && focusedLeaf.siteId ? findSiteById(focusedLeaf.siteId) : null);
  if (window.nativeViewLayout) window.nativeViewLayout.schedule();
  syncTabActive();
  // 几何已稳定:记录 bytebase 面板面积并探测错误页(命中才 reload)
  splitMarkBytebaseGrowth();
  splitScheduleBytebaseCheck();
}

/* 每个 split 节点生成一条可拖拽的分隔条 */
function splitRenderSplitters() {
  const wanted = new Map();
  const walk = (node, area) => {
    if (!node || node.type === 'leaf') return;
    const gap = SPLIT_GAP;
    const ratio = Math.min(SPLIT_MAX_RATIO, Math.max(SPLIT_MIN_RATIO, node.ratio));
    if (node.direction === 'row') {
      const usable = Math.max(0, area.width - gap);
      const firstWidth = Math.round(usable * ratio);
      wanted.set(node, {
        left: area.left + firstWidth + gap / 2 - SPLIT_BAR / 2,
        top: area.top, width: SPLIT_BAR, height: area.height, direction: 'row',
      });
      walk(node.first, { ...area, width: firstWidth });
      walk(node.second, { ...area, left: area.left + firstWidth + gap, width: Math.max(0, usable - firstWidth) });
    } else {
      const usable = Math.max(0, area.height - gap);
      const firstHeight = Math.round(usable * ratio);
      wanted.set(node, {
        left: area.left, top: area.top + firstHeight + gap / 2 - SPLIT_BAR / 2,
        width: area.width, height: SPLIT_BAR, direction: 'column',
      });
      walk(node.first, { ...area, height: firstHeight });
      walk(node.second, { ...area, top: area.top + firstHeight + gap, height: Math.max(0, usable - firstHeight) });
    }
  };
  walk(splitTree, splitContainerArea());

  const existing = [...webviewContainer.querySelectorAll('.split-bar')];
  existing.forEach((bar) => {
    if (![...wanted.keys()].some((node) => node.__barId === bar.dataset.nodeId)) bar.remove();
  });
  wanted.forEach((rect, node) => {
    // 用全局自增 id,避免新节点复用旧节点的 bar id(会少画分隔线)
    if (!node.__barId) node.__barId = 'split-node-' + nextPaneId();
    let bar = existing.find((el) => el.dataset.nodeId === node.__barId);
    if (!bar) {
      bar = document.createElement('div');
      bar.className = 'split-bar';
      bar.dataset.nodeId = node.__barId;
      bar.addEventListener('pointerdown', (event) => splitStartDrag(node, rect.direction, event, bar));
      bar.addEventListener('contextmenu', (event) => {
        event.preventDefault();
        const leaf = splitFindLeaf(splitTree, splitFocusLeafId) || splitLeaves(splitTree)[0];
        const paneId = leaf ? leaf.id : '';
        window.desktopApp.invoke('context_menu', { kind: 'pane', siteId: paneId, x: event.clientX, y: event.clientY })
          .catch((error) => log('[context-menu]', '打开分隔条菜单失败:', error.message));
      });
      bar.addEventListener('dblclick', () => { node.ratio = 0.5; splitSyncPanes(); });
      webviewContainer.appendChild(bar);
    }
    bar.classList.toggle('col', rect.direction === 'row');
    bar.classList.toggle('row', rect.direction === 'column');
    splitSetRect(bar, rect);
    bar.style.zIndex = '5';
  });
}

let splitDragFrame = null;

/* 拖动中轻量重排:只更新几何,不重建列表/不写提示/不写日志 */
function splitPaintGeometryOnly() {
  const paintArea = splitContainerArea();
  if (paintArea.width < SPLIT_MIN_VIEW || paintArea.height < SPLIT_MIN_VIEW) return;
  if (!splitTree) return;
  const rects = splitComputeRects(splitTree, splitContainerArea());
  splitLeaves(splitTree).forEach((leaf) => {
    const rect = rects[leaf.id];
    if (!rect) return;
    const parts = splitPaneParts(rect);
    const entry = splitPanes.get(leaf.id);
    if (entry && entry.el) splitSetRect(entry.el, parts.pane);
    const title = splitTitleElements.get(leaf.id);
    if (title) splitSetRect(title, parts.title);
  });
  const walk = (current, area) => {
    if (!current || current.type === 'leaf') return;
    const gap = SPLIT_GAP;
    const ratio = Math.min(SPLIT_MAX_RATIO, Math.max(SPLIT_MIN_RATIO, current.ratio));
    if (current.direction === 'row') {
      const usable = Math.max(0, area.width - gap);
      const firstWidth = Math.round(usable * ratio);
      const bar = [...webviewContainer.querySelectorAll('.split-bar')].find((el) => el.dataset.nodeId === current.__barId);
      if (bar) splitSetRect(bar, { left: area.left + firstWidth + gap / 2 - SPLIT_BAR / 2, top: area.top, width: SPLIT_BAR, height: area.height });
      walk(current.first, { ...area, width: firstWidth });
      walk(current.second, { ...area, left: area.left + firstWidth + gap, width: Math.max(0, usable - firstWidth) });
    } else {
      const usable = Math.max(0, area.height - gap);
      const firstHeight = Math.round(usable * ratio);
      const bar = [...webviewContainer.querySelectorAll('.split-bar')].find((el) => el.dataset.nodeId === current.__barId);
      if (bar) splitSetRect(bar, { left: area.left, top: area.top + firstHeight + gap / 2 - SPLIT_BAR / 2, width: area.width, height: SPLIT_BAR });
      walk(current.first, { ...area, height: firstHeight });
      walk(current.second, { ...area, top: area.top + firstHeight + gap, height: Math.max(0, usable - firstHeight) });
    }
  };
  walk(splitTree, splitContainerArea());
}

function splitScheduleGeometryPaint() {
  if (splitDragFrame !== null) return;
  const run = () => { splitDragFrame = null; splitPaintGeometryOnly(); };
  if (typeof requestAnimationFrame === 'function') splitDragFrame = requestAnimationFrame(run);
  else splitDragFrame = setTimeout(run, 16);
}

function splitStartDrag(node, direction, event, barElement) {
  const bar = barElement || null;
  const area = splitContainerArea();
  const rect = webviewContainer.getBoundingClientRect();
  const pointerId = event.pointerId;
  const ratioFrom = (clientX, clientY) => (direction === 'row'
    ? (clientX - rect.left - SPLIT_PAD - SPLIT_GAP / 2) / Math.max(1, area.width - SPLIT_GAP)
    : (clientY - rect.top - SPLIT_PAD - SPLIT_GAP / 2) / Math.max(1, area.height - SPLIT_GAP));
  // 每次 move 立即重排几何,让分隔线黏住鼠标
  const applyRatio = (clientX, clientY) => {
    const next = Math.min(SPLIT_MAX_RATIO, Math.max(SPLIT_MIN_RATIO, ratioFrom(clientX, clientY)));
    if (Math.abs(next - node.ratio) < 0.0005) return;
    node.ratio = next;
    splitPaintGeometryOnly();
  };
  const onMove = (moveEvent) => {
    if (moveEvent.cancelable) moveEvent.preventDefault();
    applyRatio(moveEvent.clientX, moveEvent.clientY);
  };

  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    splitDragging = null;
    if (bar) {
      bar.classList.remove('dragging');
      bar.removeEventListener('pointermove', onMove);
      bar.removeEventListener('pointerup', finish);
      bar.removeEventListener('pointercancel', finish);
      bar.removeEventListener('lostpointercapture', finish);
    }
    if (window && typeof window.removeEventListener === 'function') {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
    }
    if (splitDragFrame !== null) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(splitDragFrame);
      else clearTimeout(splitDragFrame);
      splitDragFrame = null;
    }
    if (bar && bar.releasePointerCapture && pointerId !== undefined) {
      try { bar.releasePointerCapture(pointerId); } catch (error) {}
    }
    splitSyncPanes(true);
  };

  splitDragging = { node, direction };
  if (bar) {
    bar.classList.add('dragging');
    if (bar.setPointerCapture && pointerId !== undefined) {
      try { bar.setPointerCapture(pointerId); } catch (error) {}
    }
    bar.addEventListener('pointermove', onMove);
    bar.addEventListener('pointerup', finish);
    bar.addEventListener('pointercancel', finish);
    bar.addEventListener('lostpointercapture', finish);
  }
  if (window && typeof window.addEventListener === 'function') {
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
  }
  if (event.cancelable) event.preventDefault();
  applyRatio(event.clientX, event.clientY);
  splitPaintGeometryOnly();
}

function syncTabActive() {
  const leaf = splitTree ? splitFindLeaf(splitTree, splitFocusLeafId) : null;
  const siteId = leaf ? leaf.siteId : currentSiteId;
  document.querySelectorAll('.tab').forEach((tab) => tab.classList.toggle('active', tab.dataset.id === siteId));
}

/* ===== 对外操作 ===== */
/* 向右(方向 row)或向下(column)细分当前叶子 */
function splitLeaf(leafId, direction, siteId, firstSiteId) {
  splitResumeTreeOfCurrentTab();
  if (!splitRootTabId) splitRootTabId = splitRootTabOfSite(currentSiteId) || currentSiteId || '';
  splitTakeOverSuspendedOfRoot();
  // 左右分与上下分同一语义:只把目标格二分,新格占该方向的另一半(可无限嵌套)
  if (!splitTree) {
    const first = splitCreateLeaf(firstSiteId || currentSiteId);
    splitTree = null;
    const second = splitCreateLeaf(siteId || null);
    const node = { type: 'split', direction, ratio: 0.5, first, second };
    splitTree = node;
    splitFocusLeafId = first.id;
  } else {
    const leaf = splitFindLeaf(splitTree, leafId) || splitLeaves(splitTree)[0];
    if (!leaf) return false;
    const replacement = {
      type: 'split',
      direction,
      ratio: 0.5,
      first: { type: 'leaf', id: leaf.id, siteId: leaf.siteId },
      second: splitCreateLeaf(siteId || null),
    };
    if (!splitReplaceLeaf(splitTree, leaf.id, replacement)) {
      if (splitTree.type === 'leaf' && splitTree.id === leaf.id) splitTree = replacement;
      else return false;
    }
  }
  // 焦点保持"当前站点所在格",避免标题条高亮与 tab 高亮指向不同面板
  const focusLeaf = splitLeaves(splitTree).find((item) => item.siteId === currentSiteId);
  splitFocusLeafId = focusLeaf ? focusLeaf.id : splitLeaves(splitTree)[0].id;
  webviewContainer.classList.add('split');
  splitSyncPanes();
  log('[split] 细分面板:', direction, '共', splitLeaves(splitTree).length, '格');
  return true;
}

/* 对当前焦点面板再分屏(分隔条按钮使用;新格留空白) */
function splitFocusedPane(direction) {
  const leaf = splitTree
    ? (splitFindLeaf(splitTree, splitFocusLeafId) || splitLeaves(splitTree)[0])
    : null;
  const targetId = leaf ? leaf.id : '';
  const firstSiteId = leaf && leaf.siteId ? leaf.siteId : currentSiteId;
  return splitLeaf(targetId, direction, null, firstSiteId);
}

function splitSiteRight(site) {
  const leaf = splitLeafOfSite(site);
  // 新格默认空白
  return splitLeaf(leaf ? leaf.id : '', 'row', null);
}

function splitSiteDown(site) {
  const leaf = splitLeafOfSite(site);
  return splitLeaf(leaf ? leaf.id : '', 'column', null);
}

/* 克隆面板:在当前面板右侧放同一站点的第二个视图 */
function splitClonePane(site) {
  if (!site) return false;
  // 先克隆站点(不切走当前视图),再在当前面板右侧开一格放这份克隆
  const clone = cloneSite(site, { select: false });
  if (!clone) return false;
  if (!webviews[clone.id]) {
    createWebview(clone);
    renderTabs();
  }
  const leaf = splitLeafOfSite(site);
  const started = splitLeaf(leaf ? leaf.id : '', 'row', clone.id, site.id);
  if (started) {
    webviewContainer.classList.add('split');
    splitFocusLeafId = splitLeaves(splitTree).slice(-1)[0].id;
    splitSyncPanes();
  }
  log('[split] 克隆面板:', site.name, '->', clone.id);
  return started;
}

function splitLeafOfSite(site) {
  if (!site) return null;
  const leaves = splitLeaves(splitTree);
  return leaves.find((leaf) => leaf.siteId === site.id) || leaves[0] || null;
}

/* 空白格里点选页面:把该站点放进这个叶子并打开 */
function splitOpenInLeaf(leafId, site) {
  const leaf = splitFindLeaf(splitTree, leafId);
  if (!leaf || !site) return;
  // 同一页面允许在多个格子重复打开:已被占用(本树其它格/别的树)时克隆面板副本(共享登录态)
  const occupied = splitLeaves(splitTree).filter((item) => item.id !== leaf.id).map((item) => item.siteId);
  const otherRootId = typeof splitRootTabOfSite === 'function' ? splitRootTabOfSite(site.id) : '';
  let target = site;
  if ((occupied.includes(site.id) || !!otherRootId) && typeof cloneSite === 'function') {
    const copy = cloneSite(site, { select: false });
    if (copy && copy.id) { copy.name = site.name; target = copy; }
  }
  // 面板内容不占 tab:除根 tab 外一律 paneOnly;paneHadTab 记录进面板前是否本来就是 tab
  if (target.id !== splitRootTabId) {
    target.paneOnly = true;
    if (target.paneHadTab === undefined) target.paneHadTab = !target.isClone && typeof tabOrder !== 'undefined' && tabOrder.includes(target.id);
  } else {
    delete target.paneOnly;
    delete target.paneHadTab;
  }
  site = target;
  leaf.siteId = site.id;
  splitFocusLeafId = leafId;
  currentSiteId = site.id;
  if (!webviews[site.id]) {
    createWebview(site);
    renderTabs();
  }
  splitSyncPanes();
  const g = groups.find((grp) => grp.sites.some((s) => s.id === site.id));
  if (g && !expandedGroups.has(g.key)) expandGroup(g);
  applyAppBackground(site);
  log('[split] 面板打开页面:', site.name);
}

/* 释放当前树里的面板页:原本是 tab 的归还 tab 栏;只在分屏里临时打开的页面收集为临时页,
 * 由调用方在树换掉之后销毁(避免在树里递归摘叶)。仍被别的树引用的页面一律不动。 */
function splitReleasePaneSites(keepIds) {
  const result = { returned: 0, temporaryIds: [] };
  if (!splitTree) return result;
  const kept = keepIds instanceof Set ? keepIds : new Set(keepIds || []);
  splitLeaves(splitTree).forEach((leaf) => {
    const id = leaf.siteId;
    if (!id || id === splitRootTabId || kept.has(id)) return;
    const site = findSiteById(id);
    if (!site || !site.paneOnly) return;
    const locate = typeof splitLocateSite === 'function' ? splitLocateSite(id) : null;
    if (locate && locate.rootTabId !== splitRootTabId) return;   // 别的树还在用
    if (site.paneHadTab) {
      delete site.paneOnly;
      delete site.paneHadTab;
      if (!tabOrder.includes(id)) tabOrder.push(id);
      result.returned += 1;
      return;
    }
    result.temporaryIds.push(id);
  });
  if (result.returned && typeof renderTabs === 'function') renderTabs();
  return result;
}

/* 销毁释放出来的临时面板页(调用方已把树换掉/退出后再调用) */
function splitCloseTemporaryPanes(ids, keepId) {
  (Array.isArray(ids) ? ids : []).forEach((id) => {
    if (!id || id === keepId) return;
    if (splitLocateSite(id)) return;
    const site = findSiteById(id);
    if (!site) return;
    delete site.paneOnly;
    delete site.paneHadTab;
    if (typeof destroyWebview === 'function') destroyWebview(site);
  });
}

/* 点击某个面板(webview 获得焦点)时切换焦点叶子与当前站点 */
function splitFocusSite(site) {
  if (!splitTree || !site) return;
  const leaves = splitLeaves(splitTree);
  const leaf = leaves.find((item) => item.siteId === site.id);
  if (!leaf) return;
  splitFocusLeafId = leaf.id;
  splitSyncPanes();
}

/* 关闭指定面板:只从分屏移除这一格,保留 tab 与页面(不销毁视图) */
function splitClosePane(leafId) {
  if (!splitTree) return false;
  const leaf = splitFindLeaf(splitTree, leafId) || splitFindLeaf(splitTree, splitFocusLeafId);
  if (!leaf) return false;
  const closedSiteId = leaf.siteId;
  const entry = splitPanes.get(leaf.id);
  if (entry && entry.el && entry.el.classList && entry.el.classList.contains('split-empty')) entry.el.remove();
  splitPanes.delete(leaf.id);
  splitTree = splitRemoveLeaf(splitTree, leaf.id);
  // 关掉这一格后页面归宿:原本是 tab 的回到 tab 栏,只在分屏里临时打开的页面直接关闭
  if (closedSiteId) {
    const closedSite = findSiteById(closedSiteId);
    if (closedSite && closedSite.paneOnly && !splitLocateSite(closedSiteId)) {
      if (closedSite.paneHadTab) {
        delete closedSite.paneOnly;
        delete closedSite.paneHadTab;
        if (!tabOrder.includes(closedSiteId)) tabOrder.push(closedSiteId);
        if (typeof renderTabs === 'function') renderTabs();
        log('[split] 关闭面板,页面回到 tab:', closedSite.name);
      } else {
        delete closedSite.paneOnly;
        delete closedSite.paneHadTab;
        if (typeof destroyWebview === 'function') destroyWebview(closedSite);
        log('[split] 关闭面板,临时页面一并关闭:', closedSite.name);
      }
    }
  }
  const remaining = splitLeaves(splitTree);
  if (!splitTree || remaining.length <= 1) {
    splitExit(remaining[0] ? remaining[0].siteId : null);
    return true;
  }
  if (splitFocusLeafId === leaf.id) splitFocusLeafId = remaining[0].id;
  splitSyncPanes();
  log('[split] 关闭面板(保留 tab),剩余', remaining.length, '格');
  return true;
}

/* 关闭了某个站点:移除对应叶子并自适应上收;只剩一格时回单窗 */
function splitHandleSiteClosed(siteId) {
  if (!siteId) return;
  // 1) 挂起树:根 tab 关闭丢弃整棵树;其它叶子关闭只摘掉那一格
  [...splitTrees.keys()].forEach((rootTabId) => {
    if (rootTabId === siteId) { splitDropSuspendedTree(rootTabId); return; }
    const entry = splitTrees.get(rootTabId);
    if (!entry || !entry.tree) return;
    const target = splitLeaves(entry.tree).find((leaf) => leaf.siteId === siteId);
    if (!target) return;
    entry.tree = splitRemoveLeaf(entry.tree, target.id);
    const rest = splitLeaves(entry.tree);
    if (!entry.tree || rest.length <= 1) { splitDropSuspendedTree(rootTabId); return; }
    if (!splitFindLeaf(entry.tree, entry.focusLeafId)) entry.focusLeafId = rest[0].id;
    log('[split] 挂起树里关闭面板:', siteId, '剩余', rest.length, '格');
  });
  splitPersist();
  if (!splitTree) return;
  // 2) 当前工作树:分屏所在的 tab 关闭 => 整棵树关闭(面板页按 paneHadTab 分流)
  if (splitRootTabId && siteId === splitRootTabId) {
    log('[split] 分屏所在的 tab 已关闭,整棵分屏关闭:', siteId);
    const others = splitLeaves(splitTree)
      .map((leaf) => leaf.siteId)
      .filter((id) => id && id !== siteId);
    splitExit(null);
    others.forEach((id) => {
      if (splitLocateSite(id)) return;          // 还被别的分屏树引用
      const site = findSiteById(id);
      if (!site || !site.paneOnly) return;
      if (site.paneHadTab) {
        delete site.paneOnly;
        delete site.paneHadTab;
        if (!tabOrder.includes(id)) tabOrder.push(id);
        if (typeof renderTabs === 'function') renderTabs();
        return;
      }
      if (webviews[id] && typeof closeTab === 'function') closeTab(site);
    });
    return;
  }
  const leaf = splitLeaves(splitTree).find((item) => item.siteId === siteId);
  if (!leaf) return;
  const entry = splitPanes.get(leaf.id);
  if (entry && entry.el && entry.el.classList.contains('split-empty')) entry.el.remove();
  splitPanes.delete(leaf.id);
  splitTree = splitRemoveLeaf(splitTree, leaf.id);
  const remaining = splitLeaves(splitTree);
  if (!splitTree || remaining.length <= 1) {
    const last = remaining[0] || null;
    splitExit(last ? last.siteId : null);
    return;
  }
  if (splitFocusLeafId === leaf.id) splitFocusLeafId = remaining[0].id;
  splitSyncPanes();
  log('[split] 面板关闭,剩余', remaining.length, '格');
}

/* 退出分屏,回到单窗并让指定站点铺满 */
function splitExit(siteId) {
  const exitRootId = splitRootTabId;
  const exitingLeafIds = splitTree ? splitLeaves(splitTree).map((leaf) => leaf.siteId).filter(Boolean) : [];
  const explicitTarget = (typeof siteId === 'string' && siteId) ? siteId : '';
  const targetId = (explicitTarget && webviews[explicitTarget]) ? explicitTarget : '';
  // 同步摘树:closeTab 之后可能在同一任务里恢复别的树,收尾不得覆盖新激活的树
  splitTree = null;
  splitLayout = 'single';
  splitFocusLeafId = '';
  splitRootTabId = '';
  if (exitRootId) splitTrees.delete(exitRootId);
  // 退出树里各页面归宿:显式目标归还 tab;其余临时页销毁(其它树的页面不动)
  exitingLeafIds.forEach((id) => {
    const site = findSiteById(id);
    if (!site) return;
    if (id === targetId) {
      if (!splitLocateSite(id)) { delete site.paneOnly; delete site.paneHadTab; }
      if (!tabOrder.includes(id)) tabOrder.push(id);
      return;
    }
    if (!site.paneOnly) return;
    if (splitLocateSite(id)) return;
    if (site.paneHadTab) {
      delete site.paneOnly;
      delete site.paneHadTab;
      if (!tabOrder.includes(id)) tabOrder.push(id);
      return;
    }
    if (typeof destroyWebview === 'function') destroyWebview(site);
  });
  if (webviewContainer) webviewContainer.classList.remove('split');
  splitFocusLeafId = '';
  [...webviewContainer.querySelectorAll('.split-empty')].forEach((box) => box.remove());
  [...webviewContainer.querySelectorAll('.split-bar')].forEach((bar) => bar.remove());
  [...webviewContainer.querySelectorAll('.pane-title')].forEach((title) => title.remove());
  if (webviewContainer.style && webviewContainer.style.removeProperty) {
    webviewContainer.style.removeProperty('--pane-focus');
  }
  splitPanes.clear();
  splitTitleElements.clear();
  [...webviewContainer.querySelectorAll('.pane-title, .split-bar, .split-empty')].forEach((el) => { delete el.__rectSig; });
  splitLastSignature = '';
  splitLastLogged = '';
  // 隐藏视图保留内联几何(避免尺寸突变让 bytebase 崩溃);只有要显示的目标回到整窗布局
  Object.entries(webviews).forEach(([id, wv]) => {
    if (!wv || !wv.style) return;
    wv.classList.remove('split-focused');
    if (targetId && id === targetId) {
      wv.style.position = '';
      wv.style.left = '';
      wv.style.top = '';
      wv.style.width = '';
      wv.style.height = '';
      delete wv.__rectSig;
    }
  });
  const visibleId = targetId || ((typeof getOpenedSitesInOrder === 'function')
    ? ((getOpenedSitesInOrder().find((item) => item && !item.paneOnly && webviews[item.id]) || {}).id || '')
    : '');
  if (visibleId) {
    currentSiteId = visibleId;
    document.querySelectorAll('.site-btn').forEach((btn) => btn.classList.toggle('active', btn.dataset.id === visibleId));
    document.querySelectorAll('.tab').forEach((tab) => tab.classList.toggle('active', tab.dataset.id === visibleId));
  } else {
    currentSiteId = null;
    if (typeof applyAppBackground === 'function') applyAppBackground(null);
    if (typeof content !== 'undefined' && content && content.classList) content.classList.remove('loaded');
  }
  if (typeof renderTabs === 'function') renderTabs();
  if (window.nativeViewLayout) window.nativeViewLayout.schedule();
  splitPersist(true);
  log('[split] 回到单窗:', visibleId || '(无)');
  // bytebase 的 SPA 对“面板尺寸突变为整窗”不健壮,回到单窗后主动重载一次
  if (visibleId) {
    const site = findSiteById(visibleId);
    const view = webviews[visibleId];
    if (site && site.type === 'bytebase' && view && typeof view.reload === 'function') {
      try { view.reload(); log('[split] bytebase 回到单窗后重新加载:', site.name); } catch (error) {}
    }
  }
}

/* ===== 布局入口:预设 2 垂直 / 2 水平 / 4 宫格(与 electron 版一致) ===== */
/* 预设分屏的槽位:第一格固定当前页面(根 tab),其余一律空白 */
function splitPresetSlots(count) {
  if (!count || count < 1) return [];
  const rootId = splitRootTabId || splitRootTabOfSite(currentSiteId) || currentSiteId || '';
  splitRootTabId = rootId;
  const picked = [rootId || null];
  while (picked.length < count) picked.push(null);
  return picked;
}

function splitApplyPreset(layout) {
  splitResumeTreeOfCurrentTab();
  const slots = splitPresetSlots(layout === 'grid4' ? 4 : 2);
  splitTakeOverSuspendedOfRoot();
  // 重建前释放旧树的面板页(原本是 tab 的归还,临时页等新树建好后销毁)
  const releasedOnPreset = splitReleasePaneSites();
  if (layout === 'columns2') {
    splitTree = { type: 'split', direction: 'row', ratio: 0.5, first: splitCreateLeaf(slots[0]), second: splitCreateLeaf(slots[1]) };
  } else if (layout === 'rows2') {
    splitTree = { type: 'split', direction: 'column', ratio: 0.5, first: splitCreateLeaf(slots[0]), second: splitCreateLeaf(slots[1]) };
  } else {
    splitTree = {
      type: 'split', direction: 'row', ratio: 0.5,
      first: { type: 'split', direction: 'column', ratio: 0.5, first: splitCreateLeaf(slots[0]), second: splitCreateLeaf(slots[2]) },
      second: { type: 'split', direction: 'column', ratio: 0.5, first: splitCreateLeaf(slots[1]), second: splitCreateLeaf(slots[3]) },
    };
  }
  splitLayout = layout;
  splitFocusLeafId = splitLeaves(splitTree).find((leaf) => leaf.siteId === currentSiteId)?.id
    || splitLeaves(splitTree)[0].id;
  splitMarkPaneSites(splitRootTabId, splitTree);
  webviewContainer.classList.add('split');
  if (typeof content !== 'undefined' && content && content.classList) content.classList.add('loaded');
  splitSyncPanes(true);
  const focusLeaf = splitFindLeaf(splitTree, splitFocusLeafId);
  if (focusLeaf && focusLeaf.siteId) currentSiteId = focusLeaf.siteId;
  splitCloseTemporaryPanes(releasedOnPreset.temporaryIds, currentSiteId);
  log('[split] 预设布局:', layout, slots.map((id) => id || 'blank').join(','));
  return true;
}

function splitTogglePreset(layout) {
  if (splitLayout === layout && splitTree) {
    // 主动退出布局:原本是 tab 的面板页回到 tab 栏,临时面板页关闭;退出后显示根 tab
    const rootId = splitRootTabId;
    const released = splitReleasePaneSites(new Set([rootId]));
    if (released.returned) log('[split] 退出布局,面板页回到 tab:', released.returned);
    if (rootId) currentSiteId = rootId;
    splitExit(rootId || currentSiteId);
    splitCloseTemporaryPanes(released.temporaryIds, splitRootTabId);
    return;
  }
  splitApplyPreset(layout);
}

function syncSplitButtons() {
  if (splitColumnsBtn) splitColumnsBtn.classList.toggle('active', splitLayout === 'columns2');
  if (splitRowsBtn) splitRowsBtn.classList.toggle('active', splitLayout === 'rows2');
  if (splitGridBtn) splitGridBtn.classList.toggle('active', splitLayout === 'grid4');
}

function setSplitHint(text) {
  if (layoutHint) layoutHint.textContent = text || '';
}

function bindSplitActions() {
  if (splitColumnsBtn) splitColumnsBtn.addEventListener('click', () => splitTogglePreset('columns2'));
  if (splitRowsBtn) splitRowsBtn.addEventListener('click', () => splitTogglePreset('rows2'));
  if (splitGridBtn) splitGridBtn.addEventListener('click', () => splitTogglePreset('grid4'));
  splitBindResize();
  syncSplitButtons();
  setSplitHint('单窗显示');
}

/* 容器尺寸变化时重算几何(原生视图跟随) */
if (typeof webviewContainer !== 'undefined' && webviewContainer) splitBindResize();

function splitBindResize() {
  if (typeof ResizeObserver === 'function' && webviewContainer) {
    new ResizeObserver(() => { if (splitTree) splitSyncPanes(); }).observe(webviewContainer);
  } else if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('resize', () => { if (splitTree) splitSyncPanes(); });
  }
}
