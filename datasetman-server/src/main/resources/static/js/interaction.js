/* =====================================================================
 * interaction.js — v12 视觉层的轻量脚本（配合 interaction.css）
 * ---------------------------------------------------------------------
 * 职责只有两件，都刻意做"轻"，避免上一版 1491 节点 + 全局 attributes
 * observer + FLIP 造成的卡顿：
 *  1) 树图标"一对一"替换：把各类型的 emoji 换成 v12 精细彩色 SVG
 *     关系型根=数据库 / 文件根=文件夹 / 半结构化=代码 / 键值=闪电 /
 *     时序=图表 / 普通文件夹=层叠 / 叶子表=表格 / 叶子存储=服务器。
 *     不同类型 → 不同图标；只观察树容器 childList，增量处理、加标记。
 *  2) 拖拽分割条时给 body 加 shell-resizing（暂停宽度过渡，跟手）。
 * 折叠/展开、树展开收缩一律交给 CSS transition，JS 不做逐帧动画。
 * 不改 DOM 结构、不改点击逻辑、不改 SQL 区、不改后端。
 * ===================================================================== */
(function () {
  'use strict';

  /* v12 精细彩色图标（16×16 viewBox），一对一映射，风格统一、语义各异 */
  var ICONS = {
    db:      '<ellipse cx="8" cy="3.6" rx="5.3" ry="2.1" fill="#94bdf0" stroke="#3971b6" stroke-width=".7"/><path d="M2.7 3.6v8.6c0 1.2 2.4 2.1 5.3 2.1s5.3-.9 5.3-2.1V3.6" fill="#5f9cdd" stroke="#3971b6" stroke-width=".7"/><ellipse cx="8" cy="8.1" rx="5.3" ry="2.1" fill="#82b0e8" stroke="#3971b6" stroke-width=".7"/>',
    folder:  '<path d="M1.6 3.4h4.8l1.4 1.7h6.6v8.5H1.6z" fill="#e8ad35" stroke="#a97416" stroke-width=".7"/><path d="M1.6 5.9h12.8v6.7H1.6z" fill="#ffd874" stroke="#a97416" stroke-width=".7"/>',
    code:    '<path d="M5.6 4.2 2 8l3.6 3.8M10.4 4.2 14 8l-3.6 3.8" fill="none" stroke="#e08b2b" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/><path d="M9.2 2.8 6.8 13.2" stroke="#f0b95c" stroke-width="1.5" stroke-linecap="round"/>',
    bolt:    '<path d="M9.2 1.6 4 8.6h3.4L6.6 14.4l5.6-7.6H8.6z" fill="#ffc93c" stroke="#d19013" stroke-width=".8" stroke-linejoin="round"/>',
    chart:   '<rect x="2.2" y="8.6" width="2.7" height="5" fill="#5a9ee8"/><rect x="6.5" y="5.4" width="2.7" height="8.2" fill="#f3b944"/><rect x="10.8" y="2.6" width="2.7" height="11" fill="#4fbf8f"/><path d="M2 13.6h12" stroke="#9fb0c7" stroke-width=".8"/>',
    layers:  '<path d="M8 1.8 14 5 8 8.2 2 5z" fill="#ffd874" stroke="#a97416" stroke-width=".7"/><path d="m2 7.4 6 3.2 6-3.2" fill="none" stroke="#a97416" stroke-width="1.1"/><path d="m2 10.2 6 3.2 6-3.2" fill="none" stroke="#c08a1e" stroke-width="1.1"/>',
    table:   '<rect x="1.8" y="2.6" width="12.4" height="10.8" rx=".8" fill="#fff" stroke="#6f89ac" stroke-width=".8"/><path d="M1.8 5.8h12.4" stroke="#6f89ac" stroke-width=".8"/><path d="M6.2 5.8v7.6M10.4 5.8v7.6M1.8 9h12.4" stroke="#c4d2e4" stroke-width=".7"/><rect x="1.9" y="2.7" width="12.2" height="3" fill="#6b9fe0"/>',
    server:  '<rect x="2.4" y="2.4" width="11.2" height="4" rx=".6" fill="#8fa9cc" stroke="#45659a" stroke-width=".7"/><rect x="2.4" y="9.6" width="11.2" height="4" rx=".6" fill="#8fa9cc" stroke="#45659a" stroke-width=".7"/><circle cx="4.3" cy="4.4" r=".7" fill="#5be09a"/><circle cx="4.3" cy="11.6" r=".7" fill="#5be09a"/><path d="M6.6 4.4h5M6.6 11.6h5" stroke="#e9f0fa" stroke-width=".8"/>'
  };

  /* emoji → 图标 key。folder-icon（根层）与同名叶子用不同 key，保证根/叶各异。 */
  function pickIcon(span) {
    var ch = (span.textContent || '').trim();
    var isRootFolder = span.classList && span.classList.contains('folder-icon');
    if (isRootFolder) {
      if (ch === '🗄️' || ch === '🗄') return 'db';       // 关系型根
      if (ch === '📁') return 'folder';                   // 文件系统根
      if (ch === '🍃') return 'code';                     // 半结构化根
      if (ch === '⚡') return 'bolt';                     // 键值根
      if (ch === '📈') return 'chart';                    // 时序根
      return null;
    }
    if (ch === '📂') return 'layers';   // 普通文件夹
    if (ch === '🔘') return 'table';    // 叶子：数据行
    if (ch === '📈') return 'chart';    // 叶子：时序/指标
    if (ch === '💾') return 'server';   // 叶子：存储
    return null;
  }

  function svgMarkup(key) {
    return '<svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">' + ICONS[key] + '</svg>';
  }

  function decorate(root) {
    var spans = root.querySelectorAll('.tree-icon:not([data-v12])');
    for (var i = 0; i < spans.length; i++) {
      var s = spans[i];
      var key = pickIcon(s);
      if (!key) { s.setAttribute('data-v12', 'skip'); continue; }
      s.innerHTML = svgMarkup(key);
      s.setAttribute('data-v12', key);
      s.style.fontSize = '0';   // 仅隐藏被替换掉的 emoji 字符本身（图标已换成 SVG）
    }
  }

  function initTreeIcons() {
    var tree = document.getElementById('dataSourceTree');
    if (!tree) return;
    decorate(tree);
    // 只监听树容器的子节点增删（分批"显示更多"会追加节点），不做全局 attributes 监听
    var pending = false;
    var mo = new MutationObserver(function (muts) {
      if (pending) return;
      var changed = false;
      for (var i = 0; i < muts.length; i++) {
        if (muts[i].type === 'childList' && muts[i].addedNodes.length) { changed = true; break; }
      }
      if (!changed) return;
      pending = true;
      requestAnimationFrame(function () { decorate(tree); pending = false; });
    });
    mo.observe(tree, { childList: true, subtree: true });
  }

  function initResizeGuard() {
    document.addEventListener('mousedown', function (e) {
      var t = e.target;
      if (t && t.classList && t.classList.contains('resizer')) {
        document.body.classList.add('shell-resizing');
      }
    }, true);
    document.addEventListener('mouseup', function () {
      document.body.classList.remove('shell-resizing');
    }, true);
  }

  function init() {
    initResizeGuard();
    initTreeIcons();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
