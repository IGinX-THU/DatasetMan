/**
 * 知识图谱详情组件（在工作区显示，参考模型/算法详情的交互）
 * show({name}) 后一次全量查询，缓存全量 nodes/edges，再按视图模式渲染：
 * - 力导子图（默认）：G6 4.8.22 + force layout，截取连通子图，单击节点展开一跳邻接；
 * - 全图概览：Sigma.js 2.4.0 (WebGL) + graphology，一次性渲染全部节点+边，
 *   平移缩放只改相机矩阵由 GPU 承担，可承载 5万节点/20万边。
 * 两图按「节点屏幕尺寸」自动双向切换，工具栏层级标签提供手动切换兜底（共用同一入口与阈值）。
 * 判据基准是两张图「初始视图」的节点直径（首帧冻结，不再随缩放/重排/切换改变），
 * 切换后目标图一律回到自己的初始节点大小，不继承源图放大或缩小后的尺寸。
 * 两种模式的画布共存（互斥可见），切换时不销毁、不重建，返回子图保持原有布局与展开状态。
 */
class KnowledgeGraphDetail extends HTMLElement {
    constructor() {
        super();
        this.graph = null;
        this.overview = null;
        this.viewMode = 'subgraph';   // 'subgraph' | 'overview'
        this.overviewNodeCount = 0;
        this.overviewEdgeCount = 0;
        this.graphName = null;
        this.loadedNodeCount = 0;
        this.renderedEdgeCount = 0;
        this.totalNodes = 0;
        this.totalEdges = 0;
        this.hasMore = false;
        this.isLoadingMore = false;
        this.labelColorMap = {};
        this._fitZoom = 1;          // 子图最近一次 fitView 的 zoom（仅用于相机，不再当切换基准）
        this._medianDegree = 0;     // 全量图度数中位数（概览构建前估算节点尺寸）
        // 语义缩放的「初始大小」基准：整次图谱会话只冻结一次，之后的缩放/重排/切换都不改
        this._baseSubgraphPx = null;      // 子图首帧节点直径（CSS px）
        this._baseOverviewPx = null;      // 概览 ratio=1 时的节点直径（CSS px）
        this._switchThresholdsCache = null;
        this._manualLockUntil = 0;  // 手动切换后抑制自动切换的截止时间戳
        this._pendingManualLock = false; // 异步切换完成后需要重新起算锁定窗口
        this._locateShapes = null;  // 定位圈定的两个圆环 shape（8 秒或下次定位时移除）
        this.graphs = [];           // 顶部图谱选择器（与右侧图谱栏同步）
        this.queryHistory = this.loadQueryStore('kg_detail_history_v1');
        this.savedQueries = this.loadQueryStore('kg_detail_saved_v1');
        this.attachShadow({ mode: 'open' });
    }

    connectedCallback() {
        this.render();
        this.initEventListeners();
    }

    // 首屏一次全量查询 + 渲染连通子图（对齐Neo4j Browser的渲染上限），单击节点展开一跳邻接
    static get MAX_RENDER_NODES() { return 500; }
    /**
     * 语义缩放不再比较 G6 zoom / Sigma ratio 两套数值，统一用「节点屏幕直径（CSS px）」：
     *   子图 G6   D = NODE_BASE_PX * zoom
     *   概览 Sigma D = 2 * size / √ratio（size 公式见 Overview.nodeSizeOf）
     * 两张图各自的「初始视图节点直径」在首帧冻结为 sub0 / ov0，此后永不改写。
     * 阈值只由这两个冻结值推导：T = √(ov0 × sub0) 为交界基准，
     * toOverview = T/√H（缩小侧）、toSubgraph = T×SWITCH_ZOOM_IN_FACTOR（放大侧）。
     * 两侧刻意不对称：G6 滚轮缩小每档 ×0.9（约 1.11 倍/档），Sigma 放大每档
     * ratio÷1.7 ⇒ 节点 ×√1.7（约 1.30 倍/档）；同样的倍率在概览侧档数明显更少就跨过，
     * 观感就是「还没放大够就切了」，所以放大侧倍率单独调大、给足放大行程。
     * 切换瞬间目标图一律回到自己的初始大小（ov0 / sub0），不继承源图放大或缩小后的尺寸，
     * 基准不随相机历史漂移，每轮切换所需缩放距离恒定。
     */
    static get NODE_BASE_PX() { return 22; }   // G6 defaultNode.size

    /** 全图流式的浏览器渲染上限（达到即主动断流防 OOM；实测 20w 节点 / 100w 边档位可稳定运行） */
    static get FULL_STREAM_MAX_NODES() { return 200000; }
    static get FULL_STREAM_MAX_EDGES() { return 1000000; }
    /** 全图流式的内存加载上限（只约束边；节点超档位后跳过剩余节点行但边必须收全，否则概览没有连线） */
    static get FULL_STREAM_LOAD_EDGES() { return 1000000; }
    /**
     * 固定全局布局的渐进拉远（模拟在一张完整全图上从局部缩小看全貌）：
     * 每个节点按 ID 哈希落在全图固定坐标，初始相机只框住中心 ~OVERVIEW_INIT_NODES 个节点，
     * 流式数据增量灌入，用户缩小相机自然逐步看到更多节点，直到全貌。
     */
    static get OVERVIEW_INIT_NODES() { return 150; }
    /** 全图总节点数 ≤ 该值时走渐进式力导向布局（Neo4j 式聚簇），更大才用固定圆盘规模导航 */
    static get FORCE_LAYOUT_MAX_NODES() { return 20000; }
    /** 固定全局布局点距：按全图节点数推算圆盘半径，节点坐标由其 ID 哈希唯一决定 */
    static get FULL_LAYOUT_SPACING() { return 12; }
    // 缩小侧：以 T 为中心的滞回带（√1.5 ≈ 1.225 倍），保证触发后不会立刻反向回跳
    static get SWITCH_HYSTERESIS() { return 1.5; }
    // 放大侧：相对 T 的倍率。调大 = 概览要放得更大才进子图（3.0 → 约 6 档滚轮、节点 ≈11.5px）
    static get SWITCH_ZOOM_IN_FACTOR() { return 3.0; }
    static get SWITCH_MIN_PX() { return 1.2; }
    static get SWITCH_MAX_PX() { return 48; }
    // 模式切换冷却（毫秒），防止阈值附近反复横跳
    static get SWITCH_COOLDOWN_MS() { return 600; }
    // 手动切换后的「自动切换」抑制窗口：避免刚点完层级标签就被滚轮判定反向切回
    static get MANUAL_LOCK_MS() { return 1500; }
    static get NEIGHBOR_LIMIT() { return 50; }
    static get RENDER_BATCH_SIZE() { return 300; }
    // 渲染节点数超过该值时隐藏标签（缩略下不可读），悬浮/属性面板/搜索仍可查看
    static get LABEL_MAX_NODES() { return 600; }
    static get PALETTE() {
        return ['#5B8FF9', '#61DDAA', '#F6BD16', '#7262FD', '#78D3F8', '#9661BC', '#F6903D', '#008685', '#F08BB4', '#E8684A'];
    }

    render() {
        this.shadowRoot.innerHTML = `
            <style>
                :host {
                    display: none;
                    width: 100%;
                    height: 100%;
                    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
                    color: #2b2f36;
                }

                :host([show]) {
                    display: flex;
                }

                .detail-layout {
                    position: relative;
                    display: flex;
                    flex-direction: column;
                    width: 100%;
                    height: 100%;
                    background: #f5f7fa;
                    /* 详情页整体滚动条：画布超出工作区可视高度时，滚动页面即可看全画布 */
                    overflow-y: auto;
                }

                .detail-header {
                    position: relative;
                    padding: 3px 16px;
                    background: #fff;
                    border-bottom: 1px solid #e2e6ef;
                }

                /* SQL 查询独占一行，输入框拉满整行宽度 */
                .sql-row {
                    display: flex;
                    align-items: center;
                    gap: 6px;
                    padding: 3px 0 5px;
                }

                /* 单行信息+控制栏：名称/搜索/SQL/快捷查询/导出/统计 全在一行 */
                .header-top {
                    position: relative;
                    display: flex;
                    align-items: center;
                    gap: 6px;
                    white-space: nowrap;
                    overflow: hidden;
                    min-width: 0;
                }

                .header-title {
                    font-size: 14px;
                    font-weight: 600;
                    color: #1f2329;
                    flex-shrink: 0;
                }

                .header-desc,
                .header-meta-item {
                    font-size: 11px;
                    color: #9ca3af;
                    overflow: hidden;
                    text-overflow: ellipsis;
                    min-width: 0;
                }

                .header-desc {
                    max-width: 200px;
                }

                .header-meta-item {
                    font-family: 'Consolas', 'Monaco', monospace;
                }

                .header-stats {
                    margin-left: auto;
                    display: flex;
                    gap: 10px;
                    font-size: 12px;
                    color: #5f6b7a;
                    white-space: nowrap;
                    flex-shrink: 0;
                }

                .header-stats strong {
                    color: #1d6feb;
                    font-weight: 600;
                }

                .tool-btn {
                    padding: 3px 10px;
                    border: 1px solid #d1d5db;
                    border-radius: 4px;
                    background: #fff;
                    cursor: pointer;
                    font-size: 12px;
                    color: #4b5563;
                    white-space: nowrap;
                    transition: all 0.2s;
                }

                .tool-btn:hover {
                    border-color: #4c89ff;
                    color: #4c89ff;
                }

                .tool-btn.primary {
                    background: #4c89ff;
                    border-color: #4c89ff;
                    color: #fff;
                }

                .tool-btn.primary:hover {
                    background: #3d7bf7;
                }

                .tool-btn:disabled {
                    opacity: 0.45;
                    cursor: not-allowed;
                }

                .tool-btn[hidden] { display: none; }

                /* IGinX SQL 查询（仿 Neo4j Browser：写查询 → 出图）独占一行 */
                .sql-row textarea {
                    flex: 1;
                    min-width: 0;
                    box-sizing: border-box;
                    resize: none;
                    height: 32px;
                    padding: 6px 8px;
                    border: 1px solid #d1d5db;
                    border-radius: 4px;
                    font-family: Consolas, Monaco, 'Courier New', monospace;
                    font-size: 12px;
                    color: #1f2329;
                    line-height: 18px;
                }

                .sql-row textarea:focus {
                    outline: none;
                    border-color: #4c89ff;
                }

                .query-result-meta {
                    font-size: 11px;
                    color: #6b7280;
                    white-space: nowrap;
                }

                .query-result-meta.error { color: #e8684a; }
                .query-result-meta.ok { color: #16a34a; }

                /* 快捷查询 chips：并入顶栏单行，横向滚动（占满时收缩） */
                .query-quick-chips {
                    display: inline-flex;
                    align-items: center;
                    gap: 4px;
                    min-width: 0;
                    flex: 0 1 auto;
                    max-width: 220px;
                    overflow-x: auto;
                    scrollbar-width: none;
                }
                .query-quick-chips::-webkit-scrollbar { display: none; }
                .query-chip {
                    border: 1px solid #d7e3f8; background: #f4f8ff; color: #2c62c7;
                    border-radius: 4px; padding: 1px 6px; font-size: 11px;
                    cursor: pointer; white-space: nowrap; flex-shrink: 0;
                }
                .query-chip:hover { border-color: #4c89ff; background: #eaf2ff; }
                .query-chip.edge { border-color: #e2e8f0; background: #f8fafc; color: #475569; }
                .query-menu-btn {
                    margin-left: auto; border: none; background: none;
                    font-size: 11px; color: #4c89ff; cursor: pointer; flex-shrink: 0;
                }
                .query-menu-btn:hover { text-decoration: underline; }
                .query-menu-pop {
                    position: absolute; right: 16px; top: 100%; z-index: 60;
                    width: 420px; max-height: 260px; overflow: auto;
                    background: #fff; border: 1px solid #dfe5ee; border-radius: 5px;
                    box-shadow: 0 6px 20px rgba(0,0,0,.12); display: none;
                }
                .query-menu-pop.open { display: block; }
                .query-menu-head {
                    display: flex; align-items: center; justify-content: space-between;
                    padding: 7px 10px; background: #f1f5f9; font-size: 11px;
                    font-weight: 600; color: #475569;
                }
                .query-menu-head-actions { display: flex; align-items: center; gap: 10px; }
                .query-menu-item {
                    display: flex; align-items: center; gap: 8px;
                    padding: 6px 10px; font-size: 11px; cursor: pointer;
                    font-family: Consolas, Monaco, monospace; color: #334155;
                    border-bottom: 1px solid #f1f5f9;
                }
                .query-menu-item:hover { background: #eef4ff; color: #2c62c7; }
                .query-menu-sql { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
                .query-menu-del {
                    flex-shrink: 0; border: none; background: none; padding: 0 4px;
                    font-size: 13px; line-height: 1; color: #9aa4b2; cursor: pointer;
                }
                .query-menu-del:hover { color: #e8684a; }
                .query-menu-empty { padding: 10px; font-size: 11px; color: #9aa4b2; }

                .query-mode-select {
                    height: 28px;
                    border: 1px solid #d1d5db;
                    border-radius: 4px;
                    font-size: 12px;
                    color: #1f2329;
                    background: #fff;
                    padding: 0 4px;
                }

                .query-table-wrap {
                    display: none;
                    position: absolute;
                    inset: 0;
                    background: #fff;
                    border: 1px solid #e2e8f0;
                    overflow: auto;
                    z-index: 30;
                }
                .query-table-wrap.open { display: block; }
                .query-table-wrap table {
                    border-collapse: collapse;
                    font-size: 12px;
                    font-family: Consolas, Monaco, 'Courier New', monospace;
                    width: 100%;
                }
                .query-table-wrap th, .query-table-wrap td {
                    border: 1px solid #e8ecf3;
                    padding: 4px 8px;
                    text-align: left;
                    white-space: nowrap;
                }
                .query-table-wrap th {
                    position: sticky; top: 0;
                    background: #f1f5f9;
                    color: #334155;
                    z-index: 1;
                }
                .query-table-close {
                    position: sticky; top: 0; left: 0;
                    float: right;
                    border: none; background: #f1f5f9;
                    color: #64748b; cursor: pointer;
                    font-size: 14px; line-height: 20px;
                    padding: 0 8px;
                }

                .tool-btn[hidden] { display: none; }

                /* 单行图标按钮：搜索/边标签/导出等，替代文字按钮压缩横向空间 */
                .icon-btn {
                    flex-shrink: 0;
                    width: 26px;
                    height: 26px;
                    display: inline-flex;
                    align-items: center;
                    justify-content: center;
                    padding: 0;
                    border: 1px solid #d1d5db;
                    border-radius: 4px;
                    background: #fff;
                    cursor: pointer;
                    color: #4b5563;
                    transition: all .2s;
                }
                .icon-btn:hover { border-color: #4c89ff; color: #4c89ff; }
                .icon-btn svg { width: 13px; height: 13px; }
                .icon-btn .mini-mark {
                    font-size: 8px;
                    line-height: 1;
                    margin-left: 1px;
                    font-weight: 600;
                }

                /* 画布悬浮操作组：右缘垂直居中，缩放/适配/布局/显隐边（替代顶栏文字按钮） */
                .canvas-actions {
                    position: absolute;
                    right: 12px;
                    top: 50%;
                    transform: translateY(-50%);
                    z-index: 12;
                    display: flex;
                    flex-direction: column;
                    gap: 6px;
                }
                .canvas-act {
                    min-width: 30px;
                    height: 30px;
                    display: inline-flex;
                    align-items: center;
                    justify-content: center;
                    padding: 0 7px;
                    border: 1px solid #d7e3f7;
                    border-radius: 4px;
                    background: rgba(255, 255, 255, .95);
                    box-shadow: 0 2px 8px rgba(15, 23, 42, .08);
                    cursor: pointer;
                    color: #4b5563;
                    font-size: 11px;
                    white-space: nowrap;
                    font-family: inherit;
                    transition: all .2s;
                }
                .canvas-act:hover { border-color: #4c89ff; color: #4c89ff; }
                .canvas-act svg { width: 14px; height: 14px; }
                .canvas-act[hidden] { display: none; }

                .search-input {
                    width: 180px;
                    padding: 3px 8px;
                    border: 1px solid #d1d5db;
                    border-radius: 4px;
                    font-size: 12px;
                    outline: none;
                    transition: border-color 0.2s;
                }

                .search-input:focus {
                    border-color: #4c89ff;
                }

                .main-area {
                    /* 不收缩：画布高度超出工作区时由 .detail-layout 的整体滚动条接管 */
                    flex: 1 0 auto;
                    position: relative;
                    display: flex;
                    overflow: hidden;
                }

                .graph-wrap {
                    flex: 1;
                    position: relative;
                    overflow: hidden;
                }

                /* 两个画布绝对定位重叠；用 visibility 互斥而不是 display，
                   这样切换时两者尺寸始终有效，G6/Sigma 都无需重算尺寸或重建 */
                #graphContainer,
                #overviewContainer {
                    position: absolute;
                    inset: 0;
                    width: 100%;
                    height: 100%;
                }

                #graphContainer { z-index: 0; }

                #overviewContainer {
                    z-index: 1;
                    overflow: hidden;
                    background: #f5f7fa;
                    opacity: 0;
                    transition: opacity .5s ease;
                }
                #overviewContainer.ready { opacity: 1; }

                .stream-progress {
                    position: absolute;
                    left: 50%; top: 50%;
                    transform: translate(-50%, -50%);
                    z-index: 5;
                    display: flex;
                    align-items: center;
                    gap: 8px;
                    padding: 8px 16px;
                    border-radius: 20px;
                    background: rgba(255, 255, 255, .92);
                    box-shadow: 0 4px 16px rgba(15, 23, 42, .1);
                    font-size: 12px;
                    color: #4b5563;
                    pointer-events: none;
                    transition: opacity .45s ease, transform .45s ease;
                }
                .stream-progress.hidden {
                    opacity: 0;
                    transform: translate(-50%, -42%);
                }
                .stream-progress .spinner {
                    width: 14px; height: 14px;
                    border-width: 2px;
                    margin: 0;
                }

                /* Sigma 把鼠标交互（拖拽/滚轮/点击）绑在最上层的 canvas.sigma-mouse 上，
                   必须保留它的 pointer-events；其余绘制层全部透传，事件统一落在该画布 */
                #overviewContainer canvas { pointer-events: none; }
                #overviewContainer canvas.sigma-mouse { pointer-events: auto; }

                .graph-wrap[data-mode="subgraph"] #overviewContainer {
                    visibility: hidden;
                    pointer-events: none;
                }

                .graph-wrap[data-mode="overview"] #graphContainer {
                    visibility: hidden;
                    pointer-events: none;
                }

                .overview-badge {
                    position: absolute;
                    right: 12px;
                    top: 12px;
                    z-index: 12;
                    display: none;
                    padding: 5px 10px;
                    border: 1px solid #d7e3f7;
                    border-radius: 4px;
                    background: rgba(255, 255, 255, 0.94);
                    color: #1d6feb;
                    font-size: 11px;
                    white-space: nowrap;
                    box-shadow: 0 2px 8px rgba(15, 23, 42, 0.06);
                }

                .graph-wrap[data-mode="overview"] .overview-badge { display: block; }

                /* 属性悬浮窗：跟随鼠标，不占用图谱视野 */
                .kg-tooltip {
                    display: none;
                    position: absolute;
                    z-index: 30;
                    max-width: 300px;
                    max-height: 260px;
                    overflow: auto;
                    padding: 8px 10px;
                    background: rgba(255, 255, 255, 0.97);
                    border: 1px solid #e2e6ef;
                    border-radius: 6px;
                    box-shadow: 0 4px 16px rgba(15, 23, 42, 0.15);
                    font-size: 12px;
                    color: #2b2f36;
                    pointer-events: none;
                    word-break: break-all;
                }

                .kg-tooltip.visible {
                    display: block;
                }

                .kg-tooltip .tt-title {
                    font-weight: 600;
                    color: #1f2329;
                    margin-bottom: 4px;
                    padding-bottom: 4px;
                    border-bottom: 1px dashed #e2e6ef;
                }

                .kg-tooltip .tt-row {
                    display: flex;
                    gap: 6px;
                    line-height: 1.6;
                }

                .kg-tooltip .tt-key {
                    color: #8c8c8c;
                    white-space: nowrap;
                    flex-shrink: 0;
                }

                .kg-tooltip .tt-empty {
                    color: #9ca3af;
                }

                /* 左上角小属性面板 */
                .props-panel {
                    position: absolute;
                    left: 12px;
                    top: 12px;
                    z-index: 20;
                    width: 250px;
                    max-height: 220px;
                    display: flex;
                    flex-direction: column;
                    background: rgba(255, 255, 255, 0.97);
                    border: 1px solid #e2e6ef;
                    border-radius: 6px;
                    box-shadow: 0 4px 16px rgba(15, 23, 42, 0.15);
                    font-size: 12px;
                    color: #2b2f36;
                    overflow: hidden;
                }

                .props-panel.collapsed {
                    max-height: none;
                }

                .props-panel-header {
                    display: flex;
                    justify-content: space-between;
                    align-items: center;
                    padding: 5px 10px;
                    font-weight: 600;
                    color: #1f2329;
                    cursor: pointer;
                    background: #f8fafc;
                    border-bottom: 1px solid #eef1f6;
                    user-select: none;
                }

                .props-panel.collapsed .props-panel-header {
                    border-bottom: none;
                }

                .props-toggle-mark {
                    color: #8c8c8c;
                    font-size: 13px;
                    line-height: 1;
                }

                .props-panel-body {
                    overflow: auto;
                    padding: 8px 10px;
                    min-height: 34px;
                }

                .props-panel.collapsed .props-panel-body {
                    display: none;
                }

                .props-placeholder {
                    color: #9ca3af;
                    text-align: center;
                    padding: 8px 4px;
                    line-height: 1.7;
                }

                .props-row {
                    display: flex;
                    gap: 6px;
                    line-height: 1.6;
                    word-break: break-all;
                }

                .props-key {
                    color: #8c8c8c;
                    white-space: nowrap;
                    flex-shrink: 0;
                }

                .props-title {
                    font-weight: 600;
                    color: #1f2329;
                    margin-bottom: 4px;
                    padding-bottom: 4px;
                    border-bottom: 1px dashed #e2e6ef;
                }

                .graph-hint {
                    position: absolute;
                    bottom: 12px;
                    right: 12px;
                    z-index: 10;
                    padding: 6px 12px;
                    background: rgba(255, 255, 255, 0.92);
                    border: 1px solid #e2e6ef;
                    border-radius: 4px;
                    font-size: 12px;
                    color: #5f6b7a;
                    box-shadow: 0 2px 8px rgba(15, 23, 42, 0.06);
                    max-width: 46%;
                }

                .legend {
                    position: absolute;
                    bottom: 12px;
                    left: 12px;
                    z-index: 10;
                    display: none;
                    flex-wrap: wrap;
                    gap: 6px 12px;
                    padding: 8px 12px;
                    background: rgba(255, 255, 255, 0.92);
                    border: 1px solid #e2e6ef;
                    border-radius: 4px;
                    font-size: 12px;
                    color: #5f6b7a;
                    max-width: 60%;
                    max-height: 110px;
                    overflow: auto;
                }

                .legend.visible { display: flex; }

                .legend-item {
                    display: flex;
                    align-items: center;
                    gap: 5px;
                }

                .legend-color {
                    width: 10px;
                    height: 10px;
                    border-radius: 50%;
                    flex-shrink: 0;
                }

                .legend-line {
                    width: 14px;
                    height: 3px;
                    border-radius: 2px;
                    flex-shrink: 0;
                }

                .legend-sep {
                    width: 100%;
                    font-size: 11px;
                    color: #94a3b8;
                    border-top: 1px solid #eef1f6;
                    padding-top: 4px;
                }

                /* 图例可点击过滤（全图概览模式）：hover 高亮、off 态置灰加删除线 */
                .legend-item.clickable {
                    cursor: pointer;
                    border-radius: 3px;
                    padding: 1px 4px;
                    margin: -1px -4px;
                }

                .legend-item.clickable:hover {
                    background: #eef2fa;
                }

                .legend-item.off {
                    opacity: 0.38;
                    text-decoration: line-through;
                }

                .legend-item i {
                    font-style: normal;
                    color: #9aa5b5;
                    font-size: 11px;
                    margin-left: 2px;
                }

                .loading-overlay {
                    position: absolute;
                    inset: 0;
                    background: rgba(245, 247, 250, 0.85);
                    display: flex;
                    flex-direction: column;
                    align-items: center;
                    justify-content: center;
                    gap: 12px;
                    z-index: 100;
                }

                .loading-overlay.hidden { display: none; }

                .spinner {
                    width: 34px;
                    height: 34px;
                    border: 3px solid #dbe4f0;
                    border-top-color: #4c89ff;
                    border-radius: 50%;
                    animation: kg-spin 0.8s linear infinite;
                }

                @keyframes kg-spin {
                    to { transform: rotate(360deg); }
                }

                .loading-text {
                    font-size: 13px;
                    color: #5f6b7a;
                }

                .error-box {
                    margin: 60px auto;
                    max-width: 480px;
                    background: #fff2f0;
                    border: 1px solid #ffccc7;
                    color: #cf1322;
                    padding: 20px 24px;
                    border-radius: 8px;
                    font-size: 13px;
                    line-height: 1.8;
                }
            </style>

            <div class="detail-layout">
                <div class="detail-header">
                    <div class="header-top">
                        <span class="header-title" id="graphTitle">知识图谱详情</span>
                        <span class="header-desc" id="graphDesc" title=""></span>
                        <span class="header-meta-item" id="metaNodePath" title=""></span>
                        <span class="header-meta-item" id="metaEdgePath" title=""></span>
                        <span class="header-meta-item" id="metaTime" title=""></span>
                        <span class="header-meta-item" id="breadcrumb" style="color:#4c89ff;display:none;font-weight:600;"></span>
                        <input class="search-input" id="searchInput" type="text" placeholder="搜索节点ID/标签..." />
                        <button class="tool-btn" id="searchBtn" title="搜索定位">搜索</button>
                        <button class="tool-btn" id="edgeLabelBtn" title="显示/隐藏边上的关系类型标签">边标签</button>
                        <button class="tool-btn" id="exportJsonBtn" title="导出当前节点/边为 JSON">导出JSON</button>
                        <button class="tool-btn" id="exportCsvBtn" title="导出当前节点/边为 CSV">导出CSV</button>
                        <button class="tool-btn" id="edgeLevelBtn" hidden title="默认随缩放自动增减边密度（LOD）；点击可锁定精简/均衡/全量三档；全部边始终在 GPU 缓冲中">边: 自适应</button>
                        <div class="header-stats">
                            <span>节点 <strong id="statLoadedNodes">0</strong>/<span id="statTotalNodes">-</span></span>
                            <span>边 <strong id="statEdges">0</strong>/<span id="statTotalEdges">-</span></span>
                        </div>
                    </div>
                    <div class="sql-row">
                        <textarea id="querySql" spellcheck="false" placeholder="SELECT * FROM knowledge_graphs.图谱名.nodes WHERE label = '部件' LIMIT 20000"></textarea>
                        <select class="query-mode-select" id="queryMode" title="结果呈现方式">
                            <option value="graph">出图</option>
                            <option value="table">表格</option>
                        </select>
                        <button type="button" class="tool-btn primary" id="queryRunBtn">运行</button>
                        <span class="query-result-meta" id="queryMeta"></span>
                        <span class="query-quick-chips" id="queryQuickChips"></span>
                        <button type="button" class="query-menu-btn" id="queryMenuBtn">历史 ▾</button>
                    </div>
                    <div class="query-menu-pop" id="queryMenuPop"></div>
                </div>

                <div class="main-area">
                    <div class="query-table-wrap" id="queryTableWrap">
                        <button type="button" class="query-table-close" id="queryTableClose" title="关闭表格">×</button>
                        <div id="queryTableContent"></div>
                    </div>
                    <div class="graph-wrap" data-mode="subgraph">
                        <div id="graphContainer"></div>
                        <div id="overviewContainer"></div>
                        <div class="overview-badge" id="overviewBadge">Sigma.js · WebGL 全图</div>
                        <div class="graph-hint" id="graphHint">滚轮缩放画布；<b>Ctrl+滚轮拉伸画布高度</b>；单击节点展开其邻接关系；悬浮查看属性</div>                        <div class="kg-tooltip" id="kgTooltip"></div>
                        <div class="legend" id="legend"></div>
                        <!-- 右下角小属性面板：展示搜索定位/悬浮到的节点或边属性 -->
                        <div class="props-panel" id="propsPanel">
                            <div class="props-panel-header" id="propsPanelToggle">
                                <span>属性</span>
                                <span class="props-toggle-mark" id="propsToggleMark">−</span>
                            </div>
                            <div class="props-panel-body" id="propsPanelBody">
                                <div class="props-placeholder">搜索定位或悬浮节点/边<br>查看属性</div>
                            </div>
                        </div>
                        <div class="loading-overlay hidden" id="loadingOverlay">
                            <div class="spinner"></div>
                            <div class="loading-text" id="loadingText">正在加载知识图谱...</div>
                        </div>
                        <div class="stream-progress hidden" id="streamProgress">
                            <div class="spinner"></div>
                            <span id="streamProgressText">正在流式加载局部视野...</span>
                        </div>
                        <!-- 画布悬浮操作组：画布右缘垂直居中（缩放/适配/布局/显隐边） -->
                        <div class="canvas-actions">
                            <button class="canvas-act" id="zoomInBtn" title="放大"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><line x1="16.5" y1="16.5" x2="21" y2="21"/><line x1="8" y1="11" x2="14" y2="11"/><line x1="11" y1="8" x2="11" y2="14"/></svg></button>
                            <button class="canvas-act" id="zoomOutBtn" title="缩小"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><line x1="16.5" y1="16.5" x2="21" y2="21"/><line x1="8" y1="11" x2="14" y2="11"/></svg></button>
                            <button class="canvas-act" id="fitBtn" title="适配画布"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9V5a1 1 0 0 1 1-1h4"/><path d="M15 4h4a1 1 0 0 1 1 1v4"/><path d="M20 15v4a1 1 0 0 1-1 1h-4"/><path d="M9 20H5a1 1 0 0 1-1-1v-4"/></svg></button>
                            <button class="canvas-act" id="relayoutBtn" title="重新布局"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10"/><path d="M20.49 15a9 9 0 0 1-14.85 3.36L1 14"/></svg></button>
                            <button class="canvas-act" id="overviewEdgesBtn" hidden title="显示/隐藏边">隐藏边</button>
                        </div>
                    </div>
                </div>
            </div>

            <div class="loading-overlay" id="initOverlay" style="display:none;">
                <div class="spinner"></div>
                <div class="loading-text" id="initLoadingText">正在加载知识图谱...</div>
            </div>
        `;
    }

    initEventListeners() {
        const $ = (id) => this.shadowRoot.querySelector(id);
        // 工具栏按当前视图模式路由：全图概览走 Sigma 相机，力导子图走 G6
        $('#zoomInBtn')?.addEventListener('click', () => {
            if (this.viewMode === 'overview') this.overview && this.overview.zoomIn();
            else if (this.graph) this.graph.zoom(1.2);
        });
        $('#zoomOutBtn')?.addEventListener('click', () => {
            if (this.viewMode === 'overview') this.overview && this.overview.zoomOut();
            else if (this.graph) {
                this.graph.zoom(1 / 1.2);
                this.maybeUpgradeToOverview();
            }
        });
        $('#fitBtn')?.addEventListener('click', () => {
            if (this.viewMode === 'overview') this.overview && this.overview.fit();
            else if (this.graph) {
                this.graph.fitView(30);
                this._fitZoom = this.graph.getZoom();
            }
        });
        $('#relayoutBtn')?.addEventListener('click', () => this.graph && this.graph.layout());
        $('#layoutSelect')?.addEventListener('change', (e) => this.switchLayout(e.target.value));
        $('#edgeLabelBtn')?.addEventListener('click', () => this.toggleEdgeLabels());
        $('#exportJsonBtn')?.addEventListener('click', () => this.exportGraphData('json'));
        $('#exportCsvBtn')?.addEventListener('click', () => this.exportGraphData('csv'));
        // 层级标签 = 手动切换兜底入口（与滚轮自动切换共用同一套入口/阈值/守卫）
        $('#modeLabel')?.addEventListener('click', () => this.toggleViewMode());
        $('#overviewEdgesBtn')?.addEventListener('click', () => {
            if (!this.overview) return;
            const hidden = this.overview.toggleEdges();
            $('#overviewEdgesBtn').textContent = hidden ? '显示边' : '隐藏边';
        });
        $('#edgeLevelBtn')?.addEventListener('click', () => {
            if (!this.overview || this._edgeLevelBusy) return;
            this._edgeLevelBusy = true;
            this.showLoading('正在调整边的显示密度...');
            // 让遮罩先绘制一帧，再做一次性的全量重算（约几百毫秒）
            setTimeout(() => {
                try {
                    this.overview.cycleEdgeMode();
                    this.syncEdgeLevelButton();
                } finally {
                    this.hideLoading();
                    this._edgeLevelBusy = false;
                }
            }, 30);
        });
        // 图例可点击过滤：概览走 Sigma 过滤，力导子图走 G6 显隐过滤
        $('#legend')?.addEventListener('click', (e) => {
            const item = e.target && e.target.closest ? e.target.closest('.legend-item') : null;
            if (!item || !item.dataset || !item.dataset.kind) return;
            if (this.viewMode === 'subgraph') {
                const kind = item.dataset.kind;
                const key = item.dataset.key || '';
                if (kind === 'node') this.toggleSubgraphNodeType(key);
                else if (kind === 'edge') this.toggleSubgraphEdgeType(key);
                this.renderLegend();
                return;
            }
            if (this.viewMode !== 'overview' || !this.overview || this._edgeLevelBusy) return;
            const kind = item.dataset.kind;
            const key = item.dataset.key || '';
            this._edgeLevelBusy = true;
            this.showLoading('正在按图例过滤...');
            setTimeout(() => {
                try {
                    if (kind === 'node') this.overview.toggleNodeType(key);
                    else if (kind === 'edge') this.overview.toggleEdgeRelType(key);
                    this.renderLegend();
                    this.updateOverviewBadge();
                } finally {
                    this.hideLoading();
                    this._edgeLevelBusy = false;
                }
            }, 30);
        });
        // 搜索定位：点击"搜索"按钮或输入框回车
        $('#searchBtn')?.addEventListener('click', () => this.focusSearch());
        $('#searchInput')?.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') this.focusSearch();
        });
        // 仿 Neo4j 查询：输入框常驻显示，Ctrl+Enter 或"运行"执行 IGinX SQL
        $('#queryRunBtn')?.addEventListener('click', () => this.runGraphQuery());
        $('#querySql')?.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                this.runGraphQuery();
            }
        });
        $('#queryTableClose')?.addEventListener('click', () => {
            $('#queryTableWrap')?.classList.remove('open');
        });
        // 顶部图谱选择器：点开时才按需加载全量选项，避免每次进详情页都发 /query
        $('#graphPicker')?.addEventListener('mousedown', () => this.loadGraphPicker(), { once: true });
        $('#graphPicker')?.addEventListener('focus', () => this.loadGraphPicker(), { once: true });
        $('#graphPicker')?.addEventListener('change', (e) => {
            const name = e.target.value;
            if (!name) return;
            this.show({ name });
            if (window.syncKnowledgeGraphTree) window.syncKnowledgeGraphTree(name);
        });
        $('#toggleKgSidebarBtn')?.addEventListener('click', () => {
            if (window.desktopShell && typeof window.desktopShell.switchSidebarPanel === 'function') {
                window.desktopShell.switchSidebarPanel('right', 'knowledge');
            }
            if (window.loadKnowledgeGraphTree) window.loadKnowledgeGraphTree();
        });
        // 查询历史 / 收藏菜单
        $('#queryMenuBtn')?.addEventListener('click', (e) => {
            e.stopPropagation();
            const pop = $('#queryMenuPop');
            if (!pop) return;
            const open = pop.classList.toggle('open');
            if (open) this.renderQueryMenu();
        });
        if (!this._menuDocBound) {
            this._menuDocBound = true;
            document.addEventListener('click', () => {
                this.shadowRoot?.querySelector('#queryMenuPop')?.classList.remove('open');
            });
        }
        // 右下角属性面板折叠/展开
        $('#propsPanelToggle')?.addEventListener('click', () => {
            const panel = $('#propsPanel');
            const mark = $('#propsToggleMark');
            if (panel && mark) {
                panel.classList.toggle('collapsed');
                mark.textContent = panel.classList.contains('collapsed') ? '＋' : '−';
            }
        });

        // Ctrl/Cmd + 滚轮在画布上拉伸/收起画布高度；普通滚轮仍留给 Sigma 缩放。
        // 必须用捕获阶段拦截并阻止传播，否则 Sigma 的滚轮缩放会先吃掉事件。
        const graphWrap = this.shadowRoot.querySelector('.graph-wrap');
        if (graphWrap) {
            graphWrap.addEventListener('wheel', (e) => {
                if (!e.ctrlKey && !e.metaKey) return;
                e.preventDefault();
                e.stopPropagation();
                const cur = graphWrap.getBoundingClientRect().height;
                const step = Math.max(90, Math.round((graphWrap.clientWidth || 800) * 0.12));
                this._applyCanvasHeight(cur + (e.deltaY < 0 ? step : -step));
            }, { capture: true, passive: false });
        }

        // window监听只绑定一次（show会重建shadow DOM，元素级监听随重建自动更新）
        if (!this._windowBound) {
            this._windowBound = true;
            window.addEventListener('resize', () => {
                if (!this.graph || this.graph.get('destroyed') || !this.isShown()) return;
                const container = this.shadowRoot.querySelector('#graphContainer');
                if (!container) return;
                const w = container.clientWidth;
                const h = container.clientHeight;
                if (!w || !h) return;
                // 尺寸没变就完全不动画布：changeSize() 会重置 G6 的 canvas 位图，
                // 无谓调用（例如模式切换间接触发的 resize）会让画布变空白。
                if (w === this.graph.get('width') && h === this.graph.get('height')) return;
                this.graph.changeSize(w, h);
                // changeSize 之后必须重绘，且必须晚于 G6 内部的异步绘制调度：
                // 同步或过早的 refresh() 会被节流吞掉，画布就永久空白。
                // 这里下一帧执行一次，再留一个 120ms 的幂等兜底（rAF 在后台标签页可能不触发）。
                // 注意绝不能调 render()：它会 clear 后再 clear，反而把画布再次清空。
                const graph = this.graph;
                const repaint = () => {
                    if (this.graph !== graph || graph.get('destroyed')) return;
                    try {
                        graph.refresh();
                        graph.paint();
                        graph.fitView(30);
                        this._fitZoom = graph.getZoom();
                    } catch (e) { /* 忽略 */ }
                };
                requestAnimationFrame(() => setTimeout(repaint, 0));
                setTimeout(repaint, 120);
            });
        }
    }

    isShown() {
        return this.hasAttribute('show');
    }

    /**
     * 概览数据按需加载：全图流式已在打开详情时启动（幂等），等首批到位即可渲染。
     */
    async ensureOverviewData() {
        if (this._fullStreamState === 'active' || this._fullStreamState === 'done') {
            return;
        }
        await this.startFullGraphStream(150);
    }

    /**
     * 启动全图流式（幂等，对齐 Neo4j Bolt 推送）：节点表全量 → 边表全量逐行推送，
     * 去重累积进内存；达到内存上限（防 OOM）主动断流。
     * 渲染采用固定全图坐标 + 视口懒加载：首批 ~150 点即锁定局部视野，后台流只累积数据到内存；
     * 只有用户滚轮缩放/平移时，才把新进入视野的节点/边增量灌入画布，绝不一次渲染全图。
     * @param {number} threshold 首批项数：达到即 resolve（首屏 150，供打开详情立即渲染）
     */
    startFullGraphStream(threshold = 150) {
        if (this._fullStreamState === 'active') {
            return this._fullStreamFirstBatch || Promise.resolve();
        }
        if (this._fullStreamState === 'done') {
            return Promise.resolve();
        }
        this._fullStreamState = 'active';
        this._firstBatchThreshold = threshold;
        this._fullStreamCapped = false;
        this._updateStreamProgress(true);
        // 每次启动生成独立世代号：切换面板/图谱时旧流被 abort，其 finally 绝不能
        // 解析新请求的 first-batch Promise，否则新请求会带着空数据提前放行。
        const streamId = (this._fullStreamSeq = (this._fullStreamSeq || 0) + 1);
        let resolveFirst;
        this._fullStreamFirstBatch = new Promise(r => { resolveFirst = r; });
        const firstBatchResolve = () => {
            if (resolveFirst) { const f = resolveFirst; resolveFirst = null; f(); }
        };
        this._fullStreamFirstBatchResolve = firstBatchResolve;
        // 打开详情的统一入口：服务端按图谱规模返回非流式 JSON（≤2万）或 NDJSON 流式（>2万）
        const controller = new AbortController();
        this._fullStreamAbort = controller;

        this.loadFullGraphAuto(controller, streamId).then(done => {
            if (this._fullStreamSeq !== streamId) return;
            this._fullStreamState = 'done';
            this._fullStreamFirstBatchResolve = null;
            console.log(`[知识图谱] 全图流式完成：${done.totalNodes} 节点 / ${done.totalEdges} 边 · ${done.elapsedMs}ms（渲染仍由缩放懒加载驱动）`);
            // 大图渐进式力导向：流结束后补一轮少量 FA2 精化收拢簇团（流式期间只做邻域质心吸附）
            const ov = this.overview;
            if (ov && !ov._fixedLayout && ov.graph && ov.graph.order > 10000) {
                ov.refineForce(6);
            }
            // 缩放累计 loading 必须等已接收的节点/边真正灌入并刷新完才淡出
            if (this._zoomLoading) this._scheduleZoomLoadingHide();
            else this._updateStreamProgress(false);
        }).catch(err => {
            // 切换右侧面板/图谱时 hide()→destroyGraph() 会主动 abort 流式请求，
            // 这是正常取消，不是加载失败，不能弹错误提示
            const aborted = err && (err.name === 'AbortError'
                || /aborted/i.test(String(err.message || ''))
                || (this._fullStreamAbort && this._fullStreamAbort.signal.aborted));
            if (aborted) {
                console.log('[知识图谱] 全图流式已主动中断（切换面板/图谱），不作为错误处理');
                return;
            }
            if (this._fullStreamSeq !== streamId) return;
            this._fullStreamState = 'failed';
            if (this._zoomLoading) this._scheduleZoomLoadingHide();
            else this._updateStreamProgress(false);
            this._fullStreamFirstBatchResolve = null;
            console.error('[知识图谱] 全图流式加载失败:', err);
            this.showMessage('全图流式加载失败: ' + err.message);
        }).finally(() => {
            // 只解析本次启动的 Promise，绝不触碰后来新请求的 resolver
            firstBatchResolve();
            if (this._fullStreamFirstBatchResolve === firstBatchResolve) {
                this._fullStreamFirstBatchResolve = null;
            }
        });
        return this._fullStreamFirstBatch;
    }

    /** 全图固定圆盘半径（由 meta 总节点数决定，加载过程中恒定不变） */
    _fullLayoutRadius() {
        const n = Math.max(Number(this.totalNodes) || 0, (this.allNodes || []).length, 1);
        return KnowledgeGraphDetail.FULL_LAYOUT_SPACING * Math.sqrt(n / Math.PI);
    }

    /**
     * 节点在全图中的固定坐标：按流式到达序号沿黄金角螺旋铺开（Vogel 圆盘）。
     * 前 150 个节点天然聚在中心一小块，后续节点一圈圈向外扩展；坐标一经分配终身不变，
     * 用户拉远相机即是在同一张固定全图上从局部逐步看到全貌。
     */
    _globalPos(node) {
        if (!this._posById) this._posById = new Map();
        const s = String(node.id);
        const cached = this._posById.get(s);
        if (cached) return cached;
        const R = this._fullLayoutRadius();
        // 按流式到达序号沿黄金角螺旋铺开（Vogel 圆盘）：前 150 个节点天然聚在中心一小块，
        // 后续节点一圈圈向外扩展，固定坐标终身不变，缩放拉远即是从局部看全貌
        const total = Math.max(Number(this.totalNodes) || 0, (this.allNodes || []).length, 1);
        const k = this._posSeq || 0;
        this._posSeq = k + 1;
        const rr = R * Math.sqrt((k + 0.5) / total);
        const th = k * 2.399963229728653; // 黄金角，均匀无斜带
        const pos = {
            id: s,
            x: rr * Math.cos(th),
            y: rr * Math.sin(th),
            label: node.label,
            labelType: node.labelType,
            properties: node.properties || {}
        };
        this._posById.set(s, pos);
        return pos;
    }

    /** 概览画布尺寸（用于把「首屏 ~150 节点」换算成 Sigma 相机 ratio） */
    _overviewCanvasSize() {
        const el = this.shadowRoot && this.shadowRoot.querySelector('#overviewContainer');
        const w = (el && el.clientWidth) || 1000;
        const h = (el && el.clientHeight) || 540;
        return { w, h, min: Math.min(w, h) };
    }

    /** 画布高度下限：至少占满工作区可视区（详情页高度减去顶栏），避免收起时缩成一条 */
    _canvasMinHeight() {
        const layout = this.shadowRoot && this.shadowRoot.querySelector('.detail-layout');
        const header = this.shadowRoot && this.shadowRoot.querySelector('.detail-header');
        const avail = layout && header ? layout.clientHeight - header.offsetHeight : 0;
        return Math.max(320, avail);
    }

    /**
     * 设置画布高度：默认正方形（高=宽），Ctrl+滚轮可继续拉伸/收起。
     * 高度变化后让 Sigma 重算尺寸重绘、刷新视口包围盒并按新暴露区域懒加载补点；
     * G6 子图画布通过 window resize 处理器同步 changeSize。
     */
    _applyCanvasHeight(px) {
        const area = this.shadowRoot && this.shadowRoot.querySelector('.main-area');
        const wrap = this.shadowRoot && this.shadowRoot.querySelector('.graph-wrap');
        if (!area || !wrap) return;
        const w = wrap.clientWidth || area.clientWidth || 0;
        const minH = this._canvasMinHeight();
        const maxH = Math.max(minH, Math.min(w * 3, 6000));
        const h = Math.round(Math.min(maxH, Math.max(minH, px)));
        if (!h || Math.round(wrap.getBoundingClientRect().height) === h) return;
        wrap.style.height = h + 'px';
        if (this.overview) {
            this.overview.resume();
            if (this.overview._updateViewBBox) this.overview._updateViewBBox();
            this._lazyAppendInView(true);
        }
        if (this.graph && !this.graph.get('destroyed')) {
            window.dispatchEvent(new Event('resize'));
        }
    }

    /** 首次渲染时的默认画布高度：0.62×宽度，详情页自带整体滚动条可看全画布 */
    _applyDefaultCanvasSize() {
        const wrap = this.shadowRoot && this.shadowRoot.querySelector('.graph-wrap');
        if (!wrap) return;
        const w = wrap.clientWidth || 0;
        if (w > 0) this._applyCanvasHeight(w * 0.62);
    }

    /**
     * 初始近景相机 ratio：R=12*√(n/π) 时节点密度为 1/144（单位²），
     * Sigma ratio=1 视口约 (2R*1.4)²·W·H/min²，故视野内节点数 ≈ 2.5·n·(W·H/min²)·ratio²。
     * 令其等于 OVERVIEW_INIT_NODES，即可稳定首屏只看到约 150 个节点的局部视野。
     */
    _initialViewRatio(visibleNodes) {
        const n = Math.max(Number(this.totalNodes) || 0, 1);
        const { w, h, min } = this._overviewCanvasSize();
        const visibleFactor = 2.495 * (w * h / (min * min));
        const visible = visibleNodes || KnowledgeGraphDetail.OVERVIEW_INIT_NODES;
        return Math.max(0.0005, Math.min(1,
            Math.sqrt(visible / (visibleFactor * n))));
    }

    /**
     * 是否走力导向布局：全图流式与 SQL 查询结果共用同一套规模判断——
     * 总节点数 ≤ FORCE_LAYOUT_MAX_NODES 时做渐进式力导向（Neo4j 式聚簇），
     * 更大的图统一用固定圆盘 + 视口懒加载做规模导航（数万点边到边重排代价过高）。
     */
    _forceLayoutMode() {
        if (this._dataSource !== 'stream' && this._dataSource !== 'query') return false;
        const total = Number(this.totalNodes) || 0;
        return total > 0 && total <= KnowledgeGraphDetail.FORCE_LAYOUT_MAX_NODES;
    }

    /**
     * 初始渲染，两种布局（全图流式与 SQL 查询结果完全共用）：
     * - ≤ FORCE_LAYOUT_MAX_NODES：力导向（邻域松弛 + ForceAtlas2），相连节点聚成簇，
     *   相机 ratio=1 全图适配视野；流式增量由 _queueForceRefine 精化；
     * - > FORCE_LAYOUT_MAX_NODES：固定全图坐标（Vogel 圆盘）锚定中心 ~150 节点局部视野，
     *   之后缩小逐步拉远看全貌（绝不重排、绝不重置相机），增量由 _lazyAppendInView 按视口灌入。
     */
    _renderInitialOverview() {
        if (!this.allNodes || !this.allNodes.length) return;
        // 切换数据源（打开图谱 / 运行 SQL）时重置固定坐标与增量游标，
        // 保证查询结果与全图流式走同一套坐标分配与视口懒加载逻辑
        this._posById = null;
        this._posSeq = 0;
        this._lazyNodeCursor = 0;
        this._lazyEdgeCursor = 0;
        this._lastAppendAt = 0;
        this._capToastShown = false;
        this._applyDefaultCanvasSize(); // 先定画布高度，初始相机 ratio 才按最终画布尺寸计算
        if (this._forceLayoutMode()) {
            this._overviewSub = {
                nodes: this.allNodes.slice(),
                edges: (this.allEdges || []).slice()
            };
            // 非固定布局：概览组件自行计算力导向坐标，Sigma 自动归一化后 ratio=1 即全图适配；
            // sizeHint/totalNodes：流式小图按最终规模定节点大小基准，图长大后不至于糊成一片
            this._overviewOpts = {
                fixedLayout: false,
                sizeHint: this._dataSource === 'stream',
                totalNodes: Math.max(Number(this.totalNodes) || 0, (this.allNodes || []).length)
            };
            this._lastSettleRatio = null;
            this._appendedNodeKeys = new Set(this._overviewSub.nodes.map(n => String(n.id)));
            this._appendedEdgeKeys = new Set(this._overviewSub.edges.map(e =>
                `${e.source}\u0000${e.target}\u0000${e.type || e.label || ''}`));
        } else {
            const R = this._fullLayoutRadius();
            const ratio = this._initialViewRatio();
            // 秒开原则：只处理首批 OVERVIEW_INIT_NODES 条！后台已到达的数万条节点
            // 留待流式/缩放懒加载，绝不在打开瞬间一次性算坐标并排序全量数据。
            const cap = Math.min(KnowledgeGraphDetail.OVERVIEW_INIT_NODES, this.allNodes.length);
            const nodes = this.allNodes.slice(0, cap).map(raw => this._globalPos(raw));
            const inView = new Set(nodes.map(n => String(n.id)));
            const edges = (this.allEdges || []).filter(e =>
                inView.has(String(e.source)) && inView.has(String(e.target)));
            this._overviewSub = { nodes, edges };
            let cx = 0, cy = 0;
            for (const n of nodes) { cx += n.x; cy += n.y; }
            if (nodes.length) { cx /= nodes.length; cy /= nodes.length; }
            this._overviewOpts = {
                fixedLayout: true,
                radius: R,
                viewRatio: ratio,
                viewCenter: { x: cx, y: cy },
                totalNodes: Math.max(Number(this.totalNodes) || 0, (this.allNodes || []).length)
            };
            this._lastSettleRatio = ratio; // 首次拉远即可判定缩放方向（渲染上限提示用）
            this._appendedNodeKeys = new Set(nodes.map(n => String(n.id)));
            this._appendedEdgeKeys = new Set(edges.map(e => `${e.source}\u0000${e.target}\u0000${e.type || e.label || ''}`));
        }
        this.destroyOverview();
        return this.enterOverview({ skipEnsureData: true }).catch(err =>
            console.error('[知识图谱] 初始概览渲染失败:', err));
    }

    /** 流式/缩放过渡提示：非阻塞小胶囊随流实时更新计数，流结束淡出，避免空白到成图的突兀跳变 */
    _updateStreamProgress(visible, text) {
        const el = this.shadowRoot && this.shadowRoot.querySelector('#streamProgress');
        if (!el) return;
        this._zoomLoading = visible && !!text;
        if (visible) {
            el.classList.remove('hidden');
            if (text) {
                const txt = this.shadowRoot.querySelector('#streamProgressText');
                if (txt) txt.textContent = text;
            } else {
                this._updateStreamProgressText();
            }
        } else {
            el.classList.add('hidden');
        }
    }

    _updateStreamProgressText() {
        if (this._zoomLoading) return; // 缩放 loading 期间不被流式计数覆盖
        const txt = this.shadowRoot && this.shadowRoot.querySelector('#streamProgressText');
        if (!txt) return;
        const n = (this.allNodes || []).length, e = (this.allEdges || []).length;
        txt.textContent = e > 0
            ? `正在流式加载局部视野... ${n.toLocaleString('zh-CN')} 节点 / ${e.toLocaleString('zh-CN')} 边`
            : `正在流式加载局部视野... ${n.toLocaleString('zh-CN')} 节点`;
    }

    /**
     * 缩放驱动的视口懒加载 + 流式增量追加：
     * - 固定布局（大图规模导航）：只灌「当前视野内」的新节点/边，绝不提前渲染视野外数据；
     * - 力导向（SQL 结果 / ≤2 万点小图）：不做视野过滤，新到节点/边全部灌入，
     *   随后节流跑 FA2 精化，图随加载逐渐聚簇成形（Neo4j 式）。
     */
    _lazyAppendInView(rescanAll = false) {
        const ov = this.overview;
        if (!ov || this._switching) return;
        const forceMode = !ov._fixedLayout;
        // 概览还在异步分块建图时不能增量追加（与建图竞态），本跳先跳过、下个周期再补
        if (ov._rendering) return;
        if (!forceMode && (!ov._viewBBox)) return;
        const MAX_N = KnowledgeGraphDetail.FULL_STREAM_MAX_NODES;
        const MAX_E = KnowledgeGraphDetail.FULL_STREAM_MAX_EDGES;
        const b = forceMode ? null : ov._viewBBox;
        // 缩放方向（ratio 增大 = 拉远）：渲染上限提示只在「拉远」时给出，放大不提示
        const camRatio = ov.getCameraRatio ? ov.getCameraRatio() : (ov._camRatio || 1);
        const zoomedOut = !forceMode && rescanAll && this._lastSettleRatio != null
            && camRatio > this._lastSettleRatio * 1.02;
        if (rescanAll && !forceMode) this._lastSettleRatio = camRatio;
        const allNodes = this.allNodes || [];
        const allEdges = this.allEdges || [];
        const nodeKeys = this._appendedNodeKeys || new Set();
        const edgeKeys = this._appendedEdgeKeys || new Set();
        const newNodes = [], newEdges = [];
        // append-only 游标：常规流增量只扫新到的行，避免每 400ms 全量重扫 10 万条边
        for (let i = rescanAll ? 0 : (this._lazyNodeCursor || 0); i < allNodes.length; i++) {
            if (nodeKeys.size >= MAX_N) break;
            const raw = allNodes[i];
            const k = String(raw.id);
            if (nodeKeys.has(k)) continue;
            if (forceMode) {
                nodeKeys.add(k);
                newNodes.push(raw);
                continue;
            }
            const n = this._globalPos(raw);
            if (n.x < b.minX || n.x > b.maxX || n.y < b.minY || n.y > b.maxY) continue;
            nodeKeys.add(k);
            newNodes.push(n);
        }
        this._lazyNodeCursor = allNodes.length;
        for (let i = rescanAll ? 0 : (this._lazyEdgeCursor || 0); i < allEdges.length; i++) {
            if (edgeKeys.size >= MAX_E) break;
            const e = allEdges[i];
            const k = `${e.source}\u0000${e.target}\u0000${e.type || e.label || ''}`;
            if (edgeKeys.has(k)) continue;
            if (!nodeKeys.has(String(e.source)) || !nodeKeys.has(String(e.target))) continue;
            edgeKeys.add(k);
            newEdges.push(e);
        }
        this._lazyEdgeCursor = allEdges.length;
        this._appendedNodeKeys = nodeKeys;
        this._appendedEdgeKeys = edgeKeys;
        // 渲染上限（防浏览器崩溃）：触顶后仍有剩余数据、且拉远让「已渲染圆盘之外的空白区域」
        // 暴露进视野时才提示；放大或在已渲染区域内部缩放都不打扰，全图已加载完也不打扰。
        // 几何判定：视口四角离图心最远距离超过已渲染圆盘半径 = 视野内出现空白环。
        const totalForCap = Math.max(Number(this.totalNodes) || 0, allNodes.length, 1);
        const nodeRemaining = totalForCap - nodeKeys.size;
        const edgeRemaining = Math.max(Number(this.totalEdges) || 0, allEdges.length) - edgeKeys.size;
        let capExposed = false;
        if (!forceMode && rescanAll && (nodeRemaining > 0 || edgeRemaining > 0)
            && (nodeKeys.size >= MAX_N || edgeKeys.size >= MAX_E)) {
            const R = this._fullLayoutRadius();
            const renderedRadius = R * Math.sqrt(Math.min(1, nodeKeys.size / totalForCap));
            const cornerDist = Math.max(
                Math.hypot(b.minX, b.minY), Math.hypot(b.minX, b.maxY),
                Math.hypot(b.maxX, b.minY), Math.hypot(b.maxX, b.maxY));
            capExposed = cornerDist > renderedRadius;
        }
        let capMessage = null;
        if (rescanAll && zoomedOut && capExposed) {
            const tn = Math.max(Number(this.totalNodes) || 0, allNodes.length);
            const te = Math.max(Number(this.totalEdges) || 0, allEdges.length);
            capMessage = `已到浏览器渲染上限：${nodeKeys.size.toLocaleString('zh-CN')}/${tn.toLocaleString('zh-CN')} 节点、`
                + `${edgeKeys.size.toLocaleString('zh-CN')}/${te.toLocaleString('zh-CN')} 边（上限 ${MAX_N.toLocaleString('zh-CN')} 节点 / `
                + `${MAX_E.toLocaleString('zh-CN')} 边，防止浏览器崩溃），剩余数据无法继续加载，请用查询圈定范围后查看`;
        }
        // 缩放 loading 只在真有内容要补充（或有上限提示）时出现，放大到已加载区域不闪 loading
        if (rescanAll && (newNodes.length || newEdges.length || capMessage)) {
            clearTimeout(this._zoomHideTimer);
            this._updateStreamProgress(true, forceMode
                ? '正在累计关系并优化布局...'
                : '正在累计关系并补充当前视野...');
        }
        if (!newNodes.length && !newEdges.length) {
            if (capMessage) this.showMessage(capMessage);
            if (this._zoomLoading) this._scheduleZoomLoadingHide();
            return;
        }
        let added = { nodes: 0, edges: 0 };
        try {
            added = ov.appendMore(newNodes, newEdges, { force: forceMode });
        } catch (err) {
            // 单批灌入失败不能拖垮流式接收：回滚本批标记，下个周期按游标重扫
            console.warn('[知识图谱] 增量灌入失败，跳过本批:', err && err.message);
            for (const n of newNodes) nodeKeys.delete(String(n.id));
            for (const e of newEdges) edgeKeys.delete(`${e.source}\u0000${e.target}\u0000${e.type || e.label || ''}`);
            return;
        }
        this.overviewNodeCount = Math.max(0, ov.graph.order - 4); // 减去 4 个隐藏锚点
        this.overviewEdgeCount = ov.graph.size;
        this.updateStats();
        this.syncEdgeLevelButton();
        // 力导向模式：有新增就节流跑一轮 FA2 精化，让布局随流式加载逐渐聚簇收敛
        if (forceMode && (added.nodes || added.edges)) this._queueForceRefine();
        // 统一 loading 生命周期：节点/边灌入后不立刻淡出，等 Sigma 软刷新真正落盘
        if (this._zoomLoading) this._scheduleZoomLoadingHide();
        else if (this.overviewEdgeCount > 0) this._updateStreamProgress(false);
        console.log(`[知识图谱] 缩放懒加载：+${added.nodes} 节点 / +${added.edges} 边`
            + `（画布 ${this.overviewNodeCount} 节点 / ${this.overviewEdgeCount} 边，相机 ratio ${(ov.getCameraRatio ? ov.getCameraRatio() : 1).toFixed(4)}）`);
        if (capMessage) this.showMessage(capMessage);
    }

    /**
     * 统一「正在累计关系并补充当前视野 / 优化布局」loading 生命周期。
     * 旧实现按 900ms 定时器盲关，导致节点渲染完、边还在流式到达或 Sigma 刷新未落盘时
     * loading 提前消失；现在逐项检查：
     *   1. 后台流是否仍在 active；
     *   2. 已接收数据是否已全部灌入 Sigma（游标是否追上 allNodes/allEdges）；
     *   3. 概览是否仍在异步建图 / 有未完成的软刷新；
     *   4. 力导向 FA2 精化是否仍排队。
     * 全部就绪后再短暂稳定一帧才淡出，保证「补完边再结束 loading」。
     */
    _scheduleZoomLoadingHide() {
        if (!this._zoomLoading || this._switching) return;
        clearTimeout(this._zoomHideTimer);
        const stillBusy = () => {
            const ov = this.overview;
            const forceMode = !!(ov && !ov._fixedLayout);
            return this._fullStreamState === 'active'
                || (this._lazyNodeCursor || 0) < (this.allNodes || []).length
                || (this._lazyEdgeCursor || 0) < (this.allEdges || []).length
                || !!(ov && (ov._rendering || (ov.hasPendingRefresh && ov.hasPendingRefresh())))
                || (forceMode && !!this._forceRefineTimer);
        };
        const check = (final) => {
            this._zoomHideTimer = null;
            if (!this._zoomLoading || this._switching) return;
            if (stillBusy()) {
                this._scheduleZoomLoadingHide();
                return;
            }
            if (!final) {
                // 稳定一帧，避免边刚到齐就与下一批刷新竞态
                this._zoomHideTimer = setTimeout(() => check(true), 240);
            } else {
                this._updateStreamProgress(false);
            }
        };
        this._zoomHideTimer = setTimeout(() => check(false), 300);
    }

    /**
     * 渐进式力导向精化：按规模自适应节流与迭代数。
     * 实测 2 万点 10 轮 FA2 约 1.6s，大图改为每 2.4~4s 仅跑 1~2 轮，
     * 配合新节点吸附已入图邻居质心渐进成簇，既保留 Neo4j 式聚簇观感又不卡主线程。
     */
    _queueForceRefine() {
        if (this._forceRefineTimer) return;
        const n = this.overview && this.overview.graph ? this.overview.graph.order : 0;
        const delay = n > 30000 ? 4000 : n > 10000 ? 2400 : 1200;
        const iters = n > 30000 ? 2 : n > 10000 ? 3 : 20;
        this._forceRefineTimer = setTimeout(() => {
            this._forceRefineTimer = null;
            if (this.overview && !this.overview._fixedLayout && !this.overview._destroyed) {
                this.overview.refineForce(iters);
            }
        }, delay);
    }

    /**
     * 打开详情的自动分流加载：按响应 Content-Type 消费非流式 JSON（≤2 万节点）
     * 或 NDJSON 流式（>2 万节点），两条路径最终落到同一份 allNodes/allEdges 与渲染逻辑。
     */
    async loadFullGraphAuto(controller, streamId) {
        const url = window.AppConfig.getApiUrl('knowledgeGraph', 'query-graph-full-auto');
        const res = await fetch(url, {
            method: 'POST',
            headers: { ...window.AppConfig.getAuthHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: this.graphName }),
            signal: controller.signal
        });
        if (this._fullStreamSeq !== streamId) return { totalNodes: 0, totalEdges: 0, canceled: true };
        if (!res.ok) throw new Error('全图加载请求失败: HTTP ' + res.status);
        const ct = res.headers.get('content-type') || '';
        if (ct.includes('application/x-ndjson')) {
            this._fullGraphTransport = 'ndjson';
            // streamFullGraph 只接收一个参数：直接复用 auto 已建立的 Response，绝不二次请求
            return await this.streamFullGraph(res);
        }
        this._fullGraphTransport = 'json';
        const body = await res.json();
        if (body.code !== 200 || !body.data) throw new Error(body.message || '全图加载失败');
        const data = body.data;
        if (this._fullStreamSeq !== streamId) return { totalNodes: 0, totalEdges: 0, canceled: true };
        this._streamGraphInfo = data.graph || {};
        this.totalNodes = Number(data.totalNodes) || (data.nodes || []).length;
        this.totalEdges = Number(data.totalEdges) || (data.edges || []).length;
        this.allNodes = data.nodes || [];
        this.allEdges = data.edges || [];
        const nodeById = new Map();
        const adjacency = new Map();
        for (const n of this.allNodes) nodeById.set(String(n.id), n);
        for (const e of this.allEdges) {
            const s = String(e.source), t = String(e.target);
            if (!adjacency.has(s)) adjacency.set(s, []);
            if (!adjacency.has(t)) adjacency.set(t, []);
            adjacency.get(s).push(e);
            adjacency.get(t).push(e);
        }
        this.nodeById = nodeById;
        this.adjacency = adjacency;
        this.loadedNodeCount = this.allNodes.length;
        this.hasMore = false;
        this._pendingItems = this.allNodes.length + this.allEdges.length;
        if (this._fullStreamFirstBatchResolve) {
            const r = this._fullStreamFirstBatchResolve;
            this._fullStreamFirstBatchResolve = null;
            r();
        }
        this.updateStats();
        if (typeof this.renderLegend === 'function') this.renderLegend();
        console.log(`[知识图谱] 非流式全图加载完成：${this.allNodes.length} 节点 / ${this.allEdges.length} 边 · ${data.elapsedMs}ms`);
        return { totalNodes: this.totalNodes, totalEdges: this.totalEdges, elapsedMs: data.elapsedMs };
    }

    /**
     * 全图流与 SQL 查询结果共用的行摄取器：统一按 id / 边键去重，
     * 维护 allNodes / allEdges / nodeById / adjacency，保证两套流式 endpoint
     * 落地到同一份内存结构与同一套渲染逻辑。
     */
    _createGraphIngest(nodeById, edgeSeen, maxNodes = Infinity) {
        const adjacency = this.adjacency || (this.adjacency = new Map());
        const edgeKey = (e) => `${e.source}\u0000${e.target}\u0000${e.type || e.label || ''}`;
        const ingestNode = (data) => {
            if (nodeById.size >= maxNodes) return false; // 节点满额：跳过剩余节点行，边继续接收
            const k = String(data.id);
            if (nodeById.has(k)) return false;
            nodeById.set(k, data);
            (this.allNodes = this.allNodes || []).push(data);
            this._pendingItems = (this._pendingItems || 0) + 1;
            return true;
        };
        const ingestEdge = (data) => {
            const k = edgeKey(data);
            if (edgeSeen.has(k)) return false;
            edgeSeen.add(k);
            (this.allEdges = this.allEdges || []).push(data);
            const src = String(data.source), dst = String(data.target);
            if (adjacency.has(src)) adjacency.get(src).push(data); else adjacency.set(src, [data]);
            if (adjacency.has(dst)) adjacency.get(dst).push(data); else adjacency.set(dst, [data]);
            this._pendingItems = (this._pendingItems || 0) + 1;
            return true;
        };
        return { edgeKey, ingestNode, ingestEdge };
    }

    /**
     * 全图流式接收（NDJSON）：节点表全量 → 边表全量，去重累积进内存并维护邻接索引。
     * @returns {Promise<{totalNodes:number,totalEdges:number,elapsedMs:number}>}
     */
    async streamFullGraph(existingRes = null) {
        const MAX_NODES = KnowledgeGraphDetail.FULL_STREAM_MAX_NODES;
        const MAX_EDGES = KnowledgeGraphDetail.FULL_STREAM_MAX_EDGES;
        if (!existingRes) {
            // 打开详情统一走 /query-graph-full-auto；若此处仍被无参调用说明存在旧调用路径，
            // 阻断 fallback 请求，避免重复拉取全图数据（首屏 NDJSON 会被白白丢弃）。
            console.warn('[知识图谱] 检测到 full-auto 路径下误触发 full-stream，已阻断', new Error().stack);
            return { totalNodes: 0, totalEdges: 0, canceled: true };
        }
        const controller = this._fullStreamAbort || new AbortController();
        const streamId = this._fullStreamSeq;
        const stale = () => controller.signal.aborted || this._fullStreamSeq !== streamId;
        const res = existingRes;
        if (stale()) return { totalNodes: 0, totalEdges: 0, canceled: true };
        if (!res.ok) throw new Error('全图流式请求失败: HTTP ' + res.status);
        if (!res.body) throw new Error('当前浏览器不支持流式响应（response.body 为空）');

        const nodeById = this.nodeById || new Map();
        const edgeSeen = new Set();
        this.nodeById = nodeById;
        const { edgeKey, ingestNode, ingestEdge } = this._createGraphIngest(nodeById, edgeSeen, MAX_NODES);

        const reader = res.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let buffer = '', done = null, metaTotals = null;
        const handle = (row) => {
            if (stale()) return; // 旧流残留缓冲行绝不能污染新请求的数据与状态
            if (row.type === 'meta') {
                metaTotals = { totalNodes: Number(row.totalNodes) || 0, totalEdges: Number(row.totalEdges) || 0 };
                this._streamGraphInfo = row.graph || {};
                this.totalNodes = metaTotals.totalNodes;
                this.totalEdges = metaTotals.totalEdges;
            } else if (row.type === 'bootstrap') {
                // 首屏局部小图（单条原子行，来自二级索引倒排表）：完整点边一次到位，
                // 首帧即刻成图；后续全量流仍逐行推送并按 id 去重，不做抽样或截断
                (row.nodes || []).forEach(ingestNode);
                (row.edges || []).forEach(ingestEdge);
                console.log(`[知识图谱] 首屏局部引导：${(row.nodes || []).length} 节点 / ${(row.edges || []).length} 边`);
            } else if (row.type === 'node') {
                ingestNode(row.data);
            } else if (row.type === 'edge') {
                ingestEdge(row.data);
            } else if (row.type === 'done') {
                done = row;
            } else if (row.type === 'error') {
                throw new Error(row.message || '全图流式失败');
            }
            // 首批到位（threshold 项）：放行首屏/概览先行渲染，流继续在后台累积
            if (this._fullStreamFirstBatchResolve && (this._pendingItems || 0) >= (this._firstBatchThreshold || 150)) {
                const r = this._fullStreamFirstBatchResolve;
                this._fullStreamFirstBatchResolve = null;
                r();
            }
            // 内存量级上限：只约束边。节点超档位后跳过剩余节点行（边行必须收全，
            // 否则节点表先推完时正好满额断流 → 边为 0，概览全是孤立点）
            this._skipRestNodes = nodeById.size >= MAX_NODES;
            // 统计栏节流刷新：边表推送可能持续几十秒，期间让用户看到边数在涨
            if ((this._pendingItems % 20000) === 0) this.updateStats();
            // 流式增量只补充「当前视野内」的新节点与已渲染节点之间的新边：
            // 首屏孤立点随边表到达自动长出关系，远处节点仍留待用户缩放懒加载
            const now = Date.now();
            if (now - (this._lastAppendAt || 0) > 1500) {
                this._lastAppendAt = now;
                this._lazyAppendInView();
                this._updateStreamProgressText();
            }
            if (edgeSeen.size >= KnowledgeGraphDetail.FULL_STREAM_LOAD_EDGES) {
                done = done || {
                    totalNodes: nodeById.size,
                    totalEdges: edgeSeen.size,
                    elapsedMs: null,
                    capped: true
                };
                try { controller.abort(); } catch (e) { /* ignore */ }
            }
        };
        let aborted = false;
        let parsedInFrame = 0;
        try {
            for (;;) {
                if (stale()) return { totalNodes: 0, totalEdges: 0, canceled: true };
                const { done: rdDone, value } = await reader.read();
                if (rdDone || stale()) break;
                buffer += decoder.decode(value, { stream: true });
                let idx;
                while ((idx = buffer.indexOf('\n')) >= 0) {
                    const line = buffer.slice(0, idx).trim();
                    buffer = buffer.slice(idx + 1);
                    if (!line) continue;
                    // 节点满额后免解析跳过剩余节点行（服务端行首恒为 {"type":"node"）
                    if (this._skipRestNodes && line.startsWith('{"type":"node"')) continue;
                    handle(JSON.parse(line));
                    // 每解析 1200 行让出主线程：减少 timer 让出次数，提升后端流消费吞吐，
                    // 同时首批 150 点一到就立刻渲染首屏，不把 UI 卡死
                    if (++parsedInFrame >= 1200) {
                        parsedInFrame = 0;
                        await new Promise(r => setTimeout(r, 0));
                    }
                }
            }
        } catch (err) {
            if (controller.signal.aborted || this._fullStreamSeq !== streamId) {
                aborted = true; // 切换面板/渲染上限触发的主动断流，属正常结束
            } else {
                throw err;
            }
        }
        if (stale()) return { totalNodes: 0, totalEdges: 0, canceled: true };
        this.loadedNodeCount = (this.allNodes || []).length;
        this.hasMore = false;
        this._lazyAppendInView();
        this.updateStats();
        if (typeof this.renderLegend === 'function') this.renderLegend();
        if (aborted || (done && done.capped)) {
            this._fullStreamCapped = true;
            const tn = metaTotals ? metaTotals.totalNodes : nodeById.size;
            const te = metaTotals ? metaTotals.totalEdges : edgeSeen.size;
            // 内存上限是后台加载的静默保护；用户可见的提示在缩放扩容触顶时给出
            console.log(`[知识图谱] 全图流式达到内存上限：已加载 ${nodeById.size}/${tn} 节点、${edgeSeen.size}/${te} 边`
                + `（上限 ${MAX_NODES} 节点 / ${MAX_EDGES} 边，防止浏览器崩溃）`);
        }
        if (!done) throw new Error('全图流异常终止（未收到 done 行）');
        return done;
    }

    /**
     * 切换到「全图概览」：把首屏已缓存的全量 nodes/edges 交给 Sigma.js 一次性渲染。
     * G6 实例不销毁，仅隐藏画布，「返回子图」时直接恢复原有布局与展开状态。
     */
    async enterOverview(options = {}) {
        // 注意：不能因 viewMode==='overview' 直接返回——缩放档位重建会先
        // destroyOverview() 再走这里，早退会导致画布永久空白
        if (this._switching) return;
        if (!this.allNodes || !this.allNodes.length) {
            this.showMessage('暂无可概览的图数据');
            return;
        }
        // 固定全局布局：初始只渲染中心视野内 ~150 个节点，
        // 流式增量灌入，用户缩小相机逐步拉远看全貌。
        // SQL 查询结果已是完整结果集，跳过合并以免把全图流数据混入查询结果。
        if (!options.skipEnsureData) {
            try {
                await this.ensureOverviewData();
            } catch (error) {
                console.error('加载全图概览数据失败:', error);
                this.showMessage('加载全图概览数据失败: ' + error.message);
                return;
            }
        }
        const Overview = window.KnowledgeGraphOverview;
        if (!Overview || !Overview.isSupported()) {
            this.showMessage(Overview ? Overview.unsupportedReason() : '全图概览组件未加载');
            return;
        }

        this._switching = true;
        try {
            // 固定全局布局：只渲染中心视野内的初始子集，之后随流式增量追加、随缩放拉远看全貌
            const sub = this._overviewSub;
            if (!sub) return;
            // 「返回子图 → 再次全图概览」：数据未变则直接复用已上传的 GPU 缓冲，瞬时切回
            if (this.overview && this.overview.canReuse(sub.nodes, sub.edges)) {
                this.viewMode = 'overview';
                this.applyViewMode();
                this.overview.resume();
                return;
            }

            // 不弹全局遮罩：缩放扩容是渐进交互，遮罩会遮住画布造成“没图”的错觉
            await new Promise(resolve => {
                let done = false;
                const finish = () => { if (!done) { done = true; resolve(); } };
                requestAnimationFrame(finish);
                setTimeout(finish, 24);
            });
            const container = this.shadowRoot.querySelector('#overviewContainer');
            if (!container) return;
            if (!this.overview) {
                this.overview = new Overview(container, {
                    colorOf: (labelType) => this.labelColorOf(labelType),
                    onHoverNode: (model, x, y) => {
                        this.renderTooltip('节点', model, x, y, true);
                        this.updatePropsPanel('节点', model);
                    },
                    onHoverMove: (model, x, y) => this.renderTooltip('节点', model, x, y),
                    onLeaveNode: () => this.hideTooltip(),
                    onSelectNode: (model) => this.updatePropsPanel('节点', model),
                    onClearSelection: () => {
                        this.hideTooltip();
                        if (this.overview) this.overview.clearSpotlight();
                    },
                    // 单画布：单击节点只展示属性，不再切回力导子图
                    // LOD 档位变化 → 同步按钮文案与角标点亮数
                    onLodChange: () => this.syncEdgeLevelButton(),
                    onEdgeModeChange: () => this.syncEdgeLevelButton(),
                    // 用户缩放/平移停更后：按当前视野懒加载新进入视野的节点/边
                    onCameraSettled: () => this._lazyAppendInView(true),
                    // 单画布模式：不再因放大而下钻到力导子图，放大只减小渲染档位/看细节
                    // 两图共用同一套尺寸阈值（概览侧判定与宿主侧判定不会各算各的）
                    switchThresholds: () => this.switchThresholds(),
                    // 手动切换后短时间内抑制概览侧的自动下钻，避免刚点完就反向切回
                    isSwitchLocked: () => this.isSwitchLocked()
                });
            }

            const result = await this.overview.render(sub.nodes, sub.edges,
                (text) => {
                    console.log('[知识图谱]', text);
                    // 查询结果等异步建图期间同步刷新 loading 文案，不让遮罩停在「正在执行 IGinX 查询...」
                    const overlay = this.shadowRoot && this.shadowRoot.querySelector('#loadingOverlay');
                    const loadingText = this.shadowRoot && this.shadowRoot.querySelector('#loadingText');
                    if (loadingText && overlay && !overlay.classList.contains('hidden')) {
                        loadingText.textContent = text;
                    }
                }, this._overviewOpts);
            this.overviewNodeCount = result.nodes;
            this.overviewEdgeCount = result.edges;
            // 冻结概览「初始视图（ratio=1）」的节点直径。必须在 render 完成后取真实统计值，
            // 且只记这一次：之后概览被缩到多小 / 放到多大都不能改写切换基准。
            this.captureInitialOverviewPx();
            this.viewMode = 'overview';
            this.applyViewMode();
            this.overview.resume();
            container.classList.add('ready');
            // 首屏局部边已在渲染中：无需展示「正在加载」提示，大图余量在后台静默慢加载；
            // 但若缩放累计 loading 正激活，则交给统一生命周期等补充/刷新完成后淡出
            if (this.overviewEdgeCount > 0) {
                if (this._zoomLoading) this._scheduleZoomLoadingHide();
                else this._updateStreamProgress(false);
            }

            // 区分「后端返回截断」与「LOD 边密度/悬空边跳过」，避免误导性提示
            const totalNodes = Number(this.totalNodes || 0);
            const totalEdges = Number(this.totalEdges || 0);
            const skipped = Number(result.skippedEdges || 0);
            const backendNodes = (this.allNodes || []).length;
            const backendEdges = (this.allEdges || []).length;
            if (this._dataSource !== 'query') {
                // 固定全局坐标的渐进加载，不是截断，不弹提示
                console.log(`[知识图谱] 概览初始视野：已加载 ${backendNodes}/${totalNodes} 节点 / ${backendEdges}/${totalEdges} 边`
                    + `（当前渲染 ${result.nodes} 节点 / ${result.edges} 边，初始相机 ratio ${this._initialViewRatio().toFixed(4)}，跳过悬空边 ${skipped}）`);
            } else if ((totalNodes && backendNodes < totalNodes) || (totalEdges && backendEdges < totalEdges)) {
                this.showMessage(`后端返回被截断：${backendNodes}/${totalNodes} 节点、${backendEdges}/${totalEdges} 边`
                    + `（当前渲染 ${result.nodes} 节点 / ${result.edges} 边，跳过悬空边 ${skipped}）`);
            } else if (skipped) {
                this.showMessage(`已跳过 ${skipped} 条悬空边（端点不在返回节点中），当前显示 ${result.edges} 边`);
            }
        } catch (error) {
            console.error('全图概览渲染失败:', error);
            this.destroyOverview();
            this.viewMode = 'overview';
            this.applyViewMode();
            this.showMessage('全图概览渲染失败: ' + error.message);
        } finally {
            this._switching = false;
        }
    }

    /**
     * 仿 Neo4j 查询：把查询框里的 IGinX SQL 交给后端执行，结果用 Sigma WebGL 全图概览渲染。
     * 后端会把单表 SELECT 的命中结果自动补齐关联点/边，前端只需把 nodes/edges 喂给 Overview。
     */
    loadQueryStore(key) {
        try {
            const v = JSON.parse(localStorage.getItem(key) || 'null');
            return Array.isArray(v) ? v : [];
        } catch (e) { return []; }
    }

    saveQueryStore(key, arr) {
        try { localStorage.setItem(key, JSON.stringify(arr.slice(0, 50))); } catch (e) { /* 忽略 */ }
    }

    async loadGraphPicker() {
        if (this._pickerLoaded) return;
        this._pickerLoaded = true;
        try {
            const res = await window.AppConfig.post('knowledgeGraph', 'query', { pageNum: 1, pageSize: 100 });
            if (res.code !== 200 || !res.data) return;
            const list = Array.isArray(res.data) ? res.data : (res.data.list || res.data.records || []);
            this.graphs = list;
            const sel = this.shadowRoot.querySelector('#graphPicker');
            if (!sel) return;
            sel.innerHTML = list.map(g => `<option value="${this.escapeHtml(g.name)}">${this.escapeHtml(g.name)}（${g.nodeCount || 0}/${g.edgeCount || 0}）</option>`).join('');
            if (this.graphName) sel.value = this.graphName;
        } catch (e) {
            this._pickerLoaded = false; // 失败时允许下次点击重试
        }
    }

    renderQuickChips(data) {
        const box = this.shadowRoot.querySelector('#queryQuickChips');
        if (!box || !this.graphName) return;
        const labels = [...new Set((data?.nodes || []).map(n => n.labelType || n.label).filter(Boolean))].slice(0, 6);
        const types = [...new Set((data?.edges || []).map(e => e.label || e.type).filter(Boolean))].slice(0, 5);
        const esc = (s) => this.escapeHtml(s);
        box.innerHTML = labels.map(l =>
            `<button type="button" class="query-chip" data-sql="SELECT * FROM nodes WHERE label = '${esc(l)}' LIMIT 2000;">${esc(l)}</button>`
        ).join('') + types.map(t =>
            `<button type="button" class="query-chip edge" data-sql="SELECT * FROM edges WHERE type = '${esc(t)}' LIMIT 2000;">↳ ${esc(t)}</button>`
        ).join('');
        box.querySelectorAll('[data-sql]').forEach(btn => btn.addEventListener('click', () => {
            const editor = this.shadowRoot.querySelector('#querySql');
            if (editor) editor.value = btn.getAttribute('data-sql');
            this.runGraphQuery();
        }));
    }

    renderQueryMenu() {
        const pop = this.shadowRoot.querySelector('#queryMenuPop');
        if (!pop) return;
        const esc = (s) => this.escapeHtml(String(s).replace(/\s+/g, ' '));
        const hist = this.queryHistory.slice(0, 12).map((s, i) =>
            `<div class="query-menu-item" data-h="${i}" title="${esc(s)}">${esc(s)}</div>`).join('')
            || '<div class="query-menu-empty">暂无历史</div>';
        const saved = this.savedQueries.slice(0, 12).map((s, i) =>
            `<div class="query-menu-item" data-s="${i}" title="${esc(s)}">`
            + `<span class="query-menu-sql">★ ${esc(s)}</span>`
            + `<button type="button" class="query-menu-del" data-unsave="${i}" title="取消收藏">×</button></div>`).join('')
            || '<div class="query-menu-empty">暂无收藏</div>';
        pop.innerHTML = '<div class="query-menu-head"><span>查询历史</span><button type="button" class="query-menu-btn" data-clear="h">清空</button></div>'
            + hist
            + '<div class="query-menu-head"><span>收藏查询</span><span class="query-menu-head-actions">'
            + '<button type="button" class="query-menu-btn" data-save="1">☆ 收藏当前 SQL</button>'
            + '<button type="button" class="query-menu-btn" data-clear="s">清空</button></span></div>'
            + saved;
        pop.querySelectorAll('[data-h]').forEach(el => el.addEventListener('click', () => {
            const editor = this.shadowRoot.querySelector('#querySql');
            if (editor) editor.value = this.queryHistory[Number(el.dataset.h)];
            pop.classList.remove('open');
        }));
        pop.querySelectorAll('[data-s]').forEach(el => el.addEventListener('click', () => {
            const editor = this.shadowRoot.querySelector('#querySql');
            if (editor) editor.value = this.savedQueries[Number(el.dataset.s)];
            pop.classList.remove('open');
        }));
        pop.querySelectorAll('[data-unsave]').forEach(el => el.addEventListener('click', (e) => {
            e.stopPropagation();
            this.savedQueries.splice(Number(el.dataset.unsave), 1);
            this.saveQueryStore('kg_detail_saved_v1', this.savedQueries);
            this.renderQueryMenu();
        }));
        pop.querySelector('[data-clear="h"]')?.addEventListener('click', (e) => {
            e.stopPropagation();
            this.queryHistory = [];
            this.saveQueryStore('kg_detail_history_v1', []);
            this.renderQueryMenu();
        });
        pop.querySelector('[data-clear="s"]')?.addEventListener('click', (e) => {
            e.stopPropagation();
            this.savedQueries = [];
            this.saveQueryStore('kg_detail_saved_v1', []);
            this.renderQueryMenu();
        });
        pop.querySelector('[data-save="1"]')?.addEventListener('click', () => {
            const sql = (this.shadowRoot.querySelector('#querySql')?.value || '').trim();
            if (!sql) return;
            if (!this.savedQueries.includes(sql)) {
                this.savedQueries.unshift(sql);
                this.saveQueryStore('kg_detail_saved_v1', this.savedQueries);
            }
            this.renderQueryMenu();
        });
    }

    /** 从 SQL 表路径解析目标图谱，不限制必须查当前打开的图谱 */
    parseGraphFromSql(q) {
        const m = /knowledge_graphs\.([0-9A-Za-z_\-\u4e00-\u9fa5]+)\.(?:nodes|edges)\b/i.exec(q || '');
        return m ? m[1] : null;
    }

    /** 允许直接写 FROM nodes / FROM edges，执行前展开为当前图谱全路径 */
    expandShortTableNames(sql) {
        if (!this.graphName || sql.includes('knowledge_graphs.')) return sql;
        const prefix = `knowledge_graphs.${this.graphName}.`;
        return sql.replace(/\b(FROM|JOIN)\s+(nodes|edges)\b/gi, (_, kw, tbl) => `${kw} ${prefix}${tbl}`);
    }

    setQuerySql(sql) {
        const el = this.shadowRoot.querySelector('#querySql');
        if (el) el.value = sql;
    }

    setQueryMode(mode) {
        const el = this.shadowRoot.querySelector('#queryMode');
        if (el) el.value = mode === 'table' ? 'table' : 'graph';
    }

    focusQuery() {
        const el = this.shadowRoot.querySelector('#querySql');
        if (el) { el.focus(); el.select(); }
    }

    async runGraphQuery() {
        if (this._queryBusy) return;
        const rawSql = (this.shadowRoot.querySelector('#querySql')?.value || '').trim();
        // SQL 中写明全路径时以 SQL 为准，自动切到目标图谱
        const sqlGraph = this.parseGraphFromSql(rawSql);
        if (sqlGraph && sqlGraph !== this.graphName) {
            this.graphName = sqlGraph;
            const picker = this.shadowRoot.querySelector('#graphPicker');
            if (picker) picker.value = sqlGraph;
            if (window.syncKnowledgeGraphTree) window.syncKnowledgeGraphTree(sqlGraph);
            const sqlBox = this.shadowRoot.querySelector('#querySql');
            if (sqlBox) sqlBox.placeholder = `SELECT * FROM knowledge_graphs.${sqlGraph}.nodes LIMIT 2000`;
        }
        const sql = this.expandShortTableNames(rawSql);
        if (rawSql) {
            this.queryHistory = [rawSql, ...this.queryHistory.filter(s => s !== rawSql)].slice(0, 50);
            this.saveQueryStore('kg_detail_history_v1', this.queryHistory);
        }
        const meta = this.shadowRoot.querySelector('#queryMeta');
        if (!sql) {
            if (meta) { meta.textContent = '请输入查询语句'; meta.className = 'query-result-meta error'; }
            return;
        }
        if (!this.graphName) {
            if (meta) { meta.textContent = '请先打开一张图谱'; meta.className = 'query-result-meta error'; }
            return;
        }

        this._queryBusy = true;
        const btn = this.shadowRoot.querySelector('#queryRunBtn');
        if (btn) { btn.disabled = true; btn.textContent = '运行中'; }
        if (meta) { meta.textContent = '查询中...'; meta.className = 'query-result-meta'; }
        this.showLoading('正在执行 IGinX 查询...');
        await new Promise(resolve => {
            let done = false;
            const finish = () => { if (!done) { done = true; resolve(); } };
            requestAnimationFrame(finish);
            setTimeout(finish, 24);
        });

        try {
            const mode = (this.shadowRoot.querySelector('#queryMode')?.value || 'graph');
            const isCypher = /^\s*(OPTIONAL\s+)?MATCH\b/i.test(sql);
            // 查询结果将替换内存数据：先停掉后台全图流，避免混流
            this._fullStreamSeq = (this._fullStreamSeq || 0) + 1;
            this._fullStreamFirstBatchResolve = null;
            if (this._fullStreamAbort) { try { this._fullStreamAbort.abort(); } catch (e) { /* ignore */ } this._fullStreamAbort = null; }
            this._fullStreamState = 'done';
            this._overviewSub = null;
            this._capToastShown = false;
            this._fullStreamCapped = false;
            const t0 = performance.now();
            let data;
            if (isCypher || mode === 'table') {
                const result = isCypher
                    ? await window.AppConfig.post('knowledgeGraph', 'cypher', {
                        name: this.graphName, sql: sql
                    })
                    : await window.AppConfig.post('knowledgeGraph', 'query-multi', {
                        name: this.graphName, sql: sql
                    });
                if (result.code !== 200 || !result.data) {
                    throw new Error(result.message || '图查询失败');
                }
                data = result.data;
            } else {
                // 统一入口：后端按真实结果规模决定非流式 JSON（≤2万）或 NDJSON 流式（>2万）
                data = await this.queryGraphAuto(sql);
            }
            const wallMs = Math.round(performance.now() - t0);
            const serverMs = Number(data.elapsedMs) || 0;
            const cacheTag = data.cacheHit ? ' · 缓存命中' : (data.translatedSql ? ' · Cypher→SQL' : '');

            // 表格模式：多表 SQL / Cypher 表格投影的原始行列渲染成 HTML 表格
            if (mode === 'table' || (isCypher && Array.isArray(data.rows))) {
                const cols = data.columns || [];
                const rows = data.rows || [];
                if (meta) {
                    meta.textContent = `${rows.length} 行 · 服务端 ${serverMs}ms · 往返 ${wallMs}ms${cacheTag}`;
                    console.log('[知识图谱]', meta.textContent);
                    meta.className = 'query-result-meta ok';
                }
                const esc = (v) => String(v == null ? '' : v)
                    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
                let html = '<table><thead><tr>';
                cols.forEach(c => { html += '<th>' + esc(c) + '</th>'; });
                html += '</tr></thead><tbody>';
                rows.forEach(row => {
                    html += '<tr>';
                    cols.forEach(c => {
                        const v = row[c];
                        html += '<td>' + esc(v instanceof Object ? JSON.stringify(v) : v) + '</td>';
                    });
                    html += '</tr>';
                });
                html += '</tbody></table>';
                const content = this.shadowRoot.querySelector('#queryTableContent');
                if (content) content.innerHTML = html;
                this.shadowRoot.querySelector('#queryTableWrap')?.classList.add('open');
                this.hideLoading();
                return;
            }

            const nodes = data.nodes || [];
            const edges = data.edges || [];

            // 接口层抽样信息：SQL 真实返回 totalNodes/totalEdges，nodes/edges 为抽样后渲染集
            const sampledTag = data.sampled
                ? ` · 接口层抽样（真实 ${data.totalNodes} 点 / ${data.totalEdges} 边，渲染 ${nodes.length} 点 / ${edges.length} 边）`
                : '';

            // 结果元数据：服务端执行耗时 + 端到端耗时（含传输/渲染前）
            if (meta) {
                meta.textContent = `${nodes.length} 点 / ${edges.length} 边 · 服务端 ${serverMs}ms · 往返 ${wallMs}ms${cacheTag}${sampledTag}`;
                console.log('[知识图谱]', meta.textContent);
                meta.className = 'query-result-meta ok';
            }

            if (!nodes.length) {
                this.showMessage('查询未命中任何节点');
                this.hideLoading();
                return;
            }

            // 查询结果替换当前内存数据，之后与全图流式共用 _renderInitialOverview 的规模切换渲染
            this.allNodes = nodes;
            this.allEdges = edges;
            this._dataSource = 'query';
            clearTimeout(this._zoomHideTimer);
            this._zoomHideTimer = null;
            this._zoomLoading = false;
            // 流式查询结果已由 _createGraphIngest 维护 nodeById/adjacency；仅非流式响应需补建
            if (data.nodes !== this.allNodes) {
                this.nodeById = new Map(nodes.map(n => [String(n.id), n]));
                this.adjacency = new Map();
                edges.forEach(e => {
                    const s = String(e.source), t = String(e.target);
                    if (!this.adjacency.has(s)) this.adjacency.set(s, []);
                    if (!this.adjacency.has(t)) this.adjacency.set(t, []);
                    this.adjacency.get(s).push(e);
                    this.adjacency.get(t).push(e);
                });
            }
            this.totalNodes = nodes.length;
            this.totalEdges = edges.length;
            this.updateStats();
            this.renderLegend();

            // 单画布：查询结果一次性力导向建图，await 到渲染完成后再关 loading，
            // 期间由 enterOverview 的 onProgress 实时更新遮罩文案
            this.shadowRoot.querySelector('#queryTableWrap')?.classList.remove('open');
            this.showLoading('正在构建查询结果布局...');
            await this._renderInitialOverview();
            if (meta) {
                meta.textContent = `${nodes.length} 点 / ${edges.length} 边 · 服务端 ${serverMs}ms · 往返 ${wallMs}ms${cacheTag}${sampledTag}`;
                console.log('[知识图谱]', meta.textContent);
                meta.className = 'query-result-meta ok';
            }
        } catch (error) {
            console.error('IGinX 图查询失败:', error);
            if (meta) { meta.textContent = (error.message || '查询失败').slice(0, 120); meta.className = 'query-result-meta error'; console.error('[知识图谱] 查询失败:', error); }
            this.showMessage('查询失败: ' + error.message);
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = '运行'; }
            this._queryBusy = false;
            this.hideLoading();
        }
    }

    /**
     * 按真实结果规模自动分流的图查询：服务端执行一次主查询，
     * ≤2 万行返回非流式 JSON（含缓存与关联补齐），>2 万行返回 NDJSON 流式；
     * 前端按 Content-Type 自适应解析，不看 SQL 有无 LIMIT。
     */
    async queryGraphAuto(sql) {
        const url = window.AppConfig.getApiUrl('knowledgeGraph', 'query-graph-auto');
        const res = await fetch(url, {
            method: 'POST',
            headers: { ...window.AppConfig.getAuthHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: this.graphName, sql })
        });
        if (!res.ok) throw new Error('图查询请求失败: HTTP ' + res.status);
        const ct = res.headers.get('content-type') || '';
        if (ct.includes('application/x-ndjson')) {
            return await this.streamGraphQuery(sql, res);
        }
        const body = await res.json();
        if (body.code !== 200 || !body.data) throw new Error(body.message || '图查询失败');
        return body.data;
    }

    /**
     * 流式图查询（对齐 Neo4j Bolt 推送）：fetch reader 逐行接收 NDJSON，
     * 客户端持有全量结果（服务端不抽样、不截断，结果规模只由 SQL 决定）。
     * @returns {{nodes:Array, edges:Array, totalNodes:number, totalEdges:number, elapsedMs:number, scannedRows:number}}
     */
    async streamGraphQuery(sql, existingRes = null) {
        const url = window.AppConfig.getApiUrl('knowledgeGraph', 'query-graph-stream');
        const res = existingRes || await fetch(url, {
            method: 'POST',
            headers: { ...window.AppConfig.getAuthHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: this.graphName, sql })
        });
        if (!res.ok) {
            throw new Error('流式查询请求失败: HTTP ' + res.status);
        }
        if (!res.body) {
            throw new Error('当前浏览器不支持流式响应（response.body 为空）');
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder('utf-8');
        // 与全图流式共用同一套摄取器与内存结构（allNodes/allEdges/nodeById/adjacency）
        this.nodeById = new Map();
        this.adjacency = new Map();
        this.allNodes = [];
        this.allEdges = [];
        const { ingestNode, ingestEdge } = this._createGraphIngest(this.nodeById, new Set());
        let done = null;
        let buffer = '';
        let lastProgressAt = 0;
        for (;;) {
            const { done: rdDone, value } = await reader.read();
            if (rdDone) break;
            buffer += decoder.decode(value, { stream: true });
            let idx;
            while ((idx = buffer.indexOf('\n')) >= 0) {
                const line = buffer.slice(0, idx).trim();
                buffer = buffer.slice(idx + 1);
                if (!line) continue;
                const row = JSON.parse(line);
                if (row.type === 'bootstrap') {
                    (row.nodes || []).forEach(ingestNode);
                    (row.edges || []).forEach(ingestEdge);
                } else if (row.type === 'node') {
                    ingestNode(row.data);
                } else if (row.type === 'edge') {
                    ingestEdge(row.data);
                } else if (row.type === 'done') {
                    done = row;
                } else if (row.type === 'error') {
                    throw new Error(row.message || '流式查询失败');
                }
                // meta 行仅含结果类型，前端无需单独处理
                const now = Date.now();
                if (now - lastProgressAt > 300) {
                    lastProgressAt = now;
                    const overlay = this.shadowRoot && this.shadowRoot.querySelector('#loadingOverlay');
                    const loadingText = this.shadowRoot && this.shadowRoot.querySelector('#loadingText');
                    if (loadingText && overlay && !overlay.classList.contains('hidden')) {
                        loadingText.textContent = `正在接收查询结果... ${this.allNodes.length.toLocaleString('zh-CN')} 节点 / ${this.allEdges.length.toLocaleString('zh-CN')} 边`;
                    }
                }
            }
        }
        const nodes = this.allNodes;
        const edges = this.allEdges;
        console.log(`[知识图谱] 流式接收完成: ${nodes.length} 点 / ${edges.length} 边`
            + (done ? `（服务端 ${done.elapsedMs}ms，扫描 ${done.scannedRows} 行）` : '（流异常终止）'));
        return {
            nodes,
            edges,
            totalNodes: done ? done.totalNodes : nodes.length,
            totalEdges: done ? done.totalEdges : edges.length,
            elapsedMs: done ? done.elapsedMs : null,
            scannedRows: done ? done.scannedRows : null
        };
    }

    /** 导出当前图数据（SQL 查询结果或首屏抽样）为 JSON / CSV */
    exportGraphData(format) {
        const nodes = this.allNodes || [];
        const edges = this.allEdges || [];
        if (!nodes.length && !edges.length) {
            this.showMessage('暂无可导出的数据');
            return;
        }
        const csvCell = (v) => {
            const s = v == null ? '' : (typeof v === 'object' ? JSON.stringify(v) : String(v));
            return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
        };
        let content, mime, ext;
        if (format === 'csv') {
            const extraKeys = (items) => {
                const keys = new Set();
                items.slice(0, 100).forEach(it => Object.keys(it.properties || {}).forEach(k => keys.add(k)));
                return [...keys].slice(0, 12);
            };
            const nodeCols = ['id', 'label', 'labelType', ...extraKeys(nodes)];
            const edgeCols = ['source', 'target', 'label', ...extraKeys(edges)];
            const rowOf = (item, cols) => cols.map(c => csvCell(
                c in item ? item[c] : (item.properties || {})[c])).join(',');
            const lines = ['# nodes', nodeCols.join(',')];
            nodes.forEach(n => lines.push(rowOf(n, nodeCols)));
            lines.push('', '# edges', edgeCols.join(','));
            edges.forEach(e => lines.push(rowOf(e, edgeCols)));
            content = '\uFEFF' + lines.join('\n');
            mime = 'text/csv;charset=utf-8';
            ext = 'csv';
        } else {
            content = JSON.stringify({ graph: this.graphName, nodes, edges }, null, 2);
            mime = 'application/json;charset=utf-8';
            ext = 'json';
        }
        const blob = new Blob([content], { type: mime });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${this.graphName || 'knowledge-graph'}.${ext}`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        this.showMessage(`已导出 ${nodes.length} 点 / ${edges.length} 边（${ext.toUpperCase()}）`);
    }

    /** SQL 查询结果同步到 G6 力导子图（与概览共享同一份结果数据） */
    async rebuildSubgraphFromResult(nodes, edges) {
        // 首屏档位：只渲染 OVERVIEW_INIT_NODES 个节点，缩放扩容交给概览侧
        const sub = this.buildCappedSubgraph(nodes || [], edges || [],
            KnowledgeGraphDetail.OVERVIEW_INIT_NODES);
        const hideLabels = sub.nodes.length > KnowledgeGraphDetail.LABEL_MAX_NODES;
        this.destroyGraph();
        this.initGraph();
        for (let i = 0; i < sub.nodes.length; i += KnowledgeGraphDetail.RENDER_BATCH_SIZE) {
            await this.appendIncrementally(sub.nodes.slice(i, i + KnowledgeGraphDetail.RENDER_BATCH_SIZE), [],
                { skipLayout: true, hideLabels });
        }
        const edgeBatch = KnowledgeGraphDetail.RENDER_BATCH_SIZE * 5;
        for (let i = 0; i < sub.edges.length; i += edgeBatch) {
            await this.appendIncrementally([], sub.edges.slice(i, i + edgeBatch),
                { skipLayout: true, hideLabels });
        }
        this.loadedNodeCount = sub.nodes.length;
        this.hasMore = sub.nodes.length < (nodes || []).length;
        this.expandedNodeIds = new Set();
        this.updateStats();
        this.renderLegend();
        this.resetPropsPanel();
        if (this.graph) {
            this.graph.layout();
            this.graph.fitView(30);
            this._fitZoom = this.graph.getZoom();
            this.captureInitialSubgraphPx();
        }
    }

    /**
     * 返回力导子图：G6 画布一直在，重新可见后做一次轻量重绘与视图适配。
     * 无论从「手动切换 / 单击概览节点 / 缩放阈下钻」哪条路径回来，相机一律对齐到
     * 子图自己的初始节点大小，不继承概览刚放大到的尺寸；
     * 单击概览节点定位展开时，后续的 focusSearch / focusItem 仍负责平移到目标节点。
     */
    backToSubgraph() {
        if (this.viewMode !== 'overview') return;
        // 单画布模式：不再切回力导子图，仅按节点数量缩放档位
        return;
        this.viewMode = 'subgraph';
        // 返回子图时保留聚光灯：再次进入概览可看到「我刚才在看哪」
        const bc = this.shadowRoot.querySelector('#breadcrumb');
        if (bc) bc.style.display = '';
        this.applyViewMode();
        this.hideTooltip();
        if (!this.graph || this.graph.get('destroyed')) return;

        // 两个画布用 visibility 互斥，容器尺寸从未变化，绝不能调用 changeSize()：
        // 它会重置 G6 的 canvas 位图，配合 enableOptimize 视口裁剪后不会自动重绘，
        // 结果就是「返回子图」一片空白。这里只做一次全量重绘 + fitView（≤1000 节点，开销可忽略）。
        // rAF 在后台标签页可能不触发，加定时器兜底。
        let done = false;
        const restore = () => {
            if (done) return;
            done = true;
            if (this.viewMode !== 'subgraph' || !this.graph || this.graph.get('destroyed')) return;
            try {
                this.graph.refresh();
                this.graph.fitView(30);   // 只用来重绘并把图居中，不作为切换基准
                this._fitZoom = this.graph.getZoom();
                // fitView 只保证「当前数据适应画布」（展开过邻居 / 重建过种子子图后会变），
                // 再按冻结的子图初始尺寸反解 zoom，保证每次回来节点都是同一初始大小。
                const px = this.switchThresholds().entrySubgraphPx;
                const target = Math.max(0.02, Math.min(10,
                    px / KnowledgeGraphDetail.NODE_BASE_PX));
                const w = Number(this.graph.get('width')) || 600;
                const h = Number(this.graph.get('height')) || 400;
                this.graph.zoomTo(target, { x: w / 2, y: h / 2 });
            } catch (e) { /* 忽略切换瞬间的竞态 */ }
            if (this._pendingManualLock) { this._pendingManualLock = false; this._armManualLock(); }
        };
        requestAnimationFrame(restore);
        setTimeout(restore, 24);
    }

    /**
     * 全图概览单击节点 → 返回力导子图，回填搜索框并触发搜索定位到该节点，
     * 再自动触发一次"点击"语义（展开其一跳邻接 + 属性面板，expandNode 幂等）。
     * 子图已含该节点：直接搜索定位；未含：先增量加入再展开定位。
     */
    openInSubgraph(model) {
        const id = String((model && model.id != null) ? model.id : (model || ''));
        if (!id || id === 'null' || id === 'undefined') return;
        const label = (model && (model.rawLabel || model.label)) || id;
        // ⓪ 下钻连贯体验：概览侧聚光灯（该节点+一跳邻域高亮、其余变暗）+ 相机平移到该节点，
        //    250ms 后无缝切子图 —— 概览与子图因此成为同一张图的两级缩放，而非两张独立图
        if (this.viewMode === 'overview' && this.overview) {
            this.overview.setSpotlight(id);
            if (this.overview.cancelDrill) this.overview.cancelDrill();
            this.overview.flyToNode(id);
        }
        // ① 搜索框回填节点 ID：概览单击 = 「按 ID 搜索定位」语义
        //    （节点 label 可能是「部件」这类类别词，ID 才是唯一定位标识）
        const input = this.shadowRoot.querySelector('#searchInput');
        if (input) input.value = id;
        // ⓪.5 面包屑：标识当前子图来自哪次下钻
        this.setBreadcrumb(label);
        if (this.viewMode === 'overview') {
            // 等平移动画播完再切（聚光灯预览成为「起跳」动作）
            setTimeout(() => {
                if (this.viewMode === 'overview') this.backToSubgraph();
                if (this.viewMode === 'subgraph') this.locateAndExpandInSubgraph(id, label);
            }, 380);
            return;
        }
        if (this.viewMode !== 'subgraph') return;
        this.locateAndExpandInSubgraph(id, label);
    }

    /** 子图内定位指定节点：增量加入（如未含）→ 展开一跳邻接 → 聚焦 + 属性面板 */
    locateAndExpandInSubgraph(id, label) {
        // backToSubgraph 的重绘走 rAF + 24ms 兜底，等它完成后再定位
        setTimeout(() => {
            if (this.viewMode !== 'subgraph' || !this.graph || this.graph.get('destroyed')) return;
            if (!this.nodeById || !this.nodeById.get(id)) {
                this.showMessage(`子图中未找到节点「${label}」`);
                return;
            }
            // 搜索定位：按精确 ID 命中 + focusItem 聚焦 + 属性面板同步
            const searchLocate = () => setTimeout(() => this.focusSearch(id), 350);
            if (this.graph.findById(id)) {
                this.expandNode(id)
                    .then(searchLocate)
                    .catch((e) => console.warn('子图定位失败:', e));
            } else {
                this.appendIncrementally([this.nodeById.get(id)], [], { skipLayout: true, hideLabels: false })
                    .then(() => this.expandNode(id))
                    .then(searchLocate)
                    .catch((e) => console.warn('子图定位失败:', e));
            }
        }, 80);
    }

    /** 面包屑：标识当前子图的来源（全图概览 › 节点名） */
    setBreadcrumb(label) {
        const bc = this.shadowRoot.querySelector('#breadcrumb');
        if (!bc) return;
        if (label) {
            bc.textContent = '全图 › ' + label;
            bc.style.display = '';
        } else {
            bc.style.display = 'none';
        }
    }

    // ---------- 语义缩放：以「两张图初始视图的节点大小」为固定基准 ----------

    /** 把节点直径钳到安全区间，避免空图 / 极端布局算出 0 或几百 px 的阈值 */
    static clampNodePx(v) {
        const n = Number(v);
        if (!(n > 0)) return KnowledgeGraphDetail.SWITCH_MIN_PX;
        return Math.max(KnowledgeGraphDetail.SWITCH_MIN_PX,
            Math.min(KnowledgeGraphDetail.SWITCH_MAX_PX, n));
    }

    /**
     * 冻结子图初始节点直径：只在首张「有节点、已完成首次 fitView」的子图上记一次。
     * 旧实现把 _fitZoom（每次 fitView 都重算）当基准：返回子图、下钻重建种子子图、
     * 窗口 resize、点「适应画布」都会改写它，而且力导布局未收敛时的 fitView 会虚高，
     * 于是阈值一轮一轮往下漂，用户必须把图缩得非常小才够得到切换点。
     */
    captureInitialSubgraphPx() {
        if (this._baseSubgraphPx != null) return;
        if (!this.graph || this.graph.get('destroyed')) return;
        const nodes = this.graph.getNodes ? this.graph.getNodes() : [];
        if (!nodes || !nodes.length) return;
        const zoom = Number(this.graph.getZoom());
        if (!(zoom > 0)) return;
        this._baseSubgraphPx = KnowledgeGraphDetail.clampNodePx(
            KnowledgeGraphDetail.NODE_BASE_PX * zoom);
        this._switchThresholdsCache = null;
    }

    /** 冻结概览初始节点直径（ratio=1 的默认视图，与当前相机无关） */
    captureInitialOverviewPx() {
        if (this._baseOverviewPx != null) return;
        if (!this.overview || !this.overview.defaultNodeSizePx) return;
        const px = Number(this.overview.defaultNodeSizePx());
        if (!(px > 0)) return;
        this._baseOverviewPx = KnowledgeGraphDetail.clampNodePx(px);
        this._switchThresholdsCache = null;
    }

    /**
     * 子图当前视图下的节点直径。
     * 定位改用「圈定」（只改描边/加圆环，不动 model.size），节点尺寸恒定，
     * 判据天然不会被一次搜索点击带偏。
     */
    subgraphNodePx() {
        const zoom = (this.graph && !this.graph.get('destroyed'))
            ? this.graph.getZoom() : (this._fitZoom || 1);
        return KnowledgeGraphDetail.NODE_BASE_PX * zoom;
    }

    /** 子图初始节点直径：优先用冻结值，冻结前用 fitView 值兜底 */
    subgraphInitialNodePx() {
        if (this._baseSubgraphPx != null) return this._baseSubgraphPx;
        return KnowledgeGraphDetail.clampNodePx(
            KnowledgeGraphDetail.NODE_BASE_PX * (Number(this._fitZoom) || 1));
    }

    /**
     * 概览初始节点直径：冻结值 > 实例真实统计值 > 构建前公式估算。
     * 这些都是 ratio=1 的默认视图尺寸，与用户当前把概览缩到多小 / 放多大无关。
     */
    overviewInitialNodePx() {
        if (this._baseOverviewPx != null) return this._baseOverviewPx;
        if (this.overview && this.overview.defaultNodeSizePx) {
            return KnowledgeGraphDetail.clampNodePx(this.overview.defaultNodeSizePx());
        }
        const O = window.KnowledgeGraphOverview;
        if (!O || !O.nodeSizeOf) return 4;
        const count = (this.allNodes && this.allNodes.length) || 0;
        return KnowledgeGraphDetail.clampNodePx(2 * O.nodeSizeOf(this._medianDegree || 0, count));
    }

    /**
     * 双向切换阈值：只由两张图冻结的「初始大小」推导，与当前相机无关。
     * 交界基准 T = √(ov0 × sub0)；缩小侧 toOverview = T/√H，
     * 放大侧 toSubgraph = T×SWITCH_ZOOM_IN_FACTOR（比缩小侧宽，补偿 Sigma 更大的滚轮步长）。
     * 另给出 entryOverviewPx / entrySubgraphPx（就是两个初始大小）：切换后目标图的落点尺寸，
     * 落点不随阈值调整而变，保证下一轮「缩回概览」的距离仍然恒定。
     */
    switchThresholds() {
        const frozen = this._baseSubgraphPx != null && this._baseOverviewPx != null;
        if (frozen && this._switchThresholdsCache) return this._switchThresholdsCache;
        const clamp = (v) => KnowledgeGraphDetail.clampNodePx(v);
        const ov = clamp(this.overviewInitialNodePx());
        const sub = clamp(this.subgraphInitialNodePx());
        const crossover = Math.sqrt(ov * sub);
        const h = Math.sqrt(KnowledgeGraphDetail.SWITCH_HYSTERESIS);
        const toOverview = clamp(crossover / h);
        const toSubgraph = clamp(crossover * KnowledgeGraphDetail.SWITCH_ZOOM_IN_FACTOR);
        const result = {
            overviewInitial: ov,
            subgraphInitial: sub,
            // 切换后目标图的节点大小 = 它自己的初始大小，绝不继承源图缩放后的尺寸
            entryOverviewPx: ov,
            entrySubgraphPx: sub,
            crossover, toOverview, toSubgraph
        };
        if (frozen) this._switchThresholdsCache = result;
        return result;
    }

    /** 起算「手动切换」的冷却与抑制窗口（切换完成时再调一次，覆盖异步构建耗时） */
    _armManualLock() {
        const now = Date.now();
        this._lastModeSwitch = now;
        this._manualLockUntil = now + KnowledgeGraphDetail.MANUAL_LOCK_MS;
    }

    /** 自动缩放切换是否正处于手动切换后的抑制窗口 */
    isSwitchLocked() {
        return Date.now() < (this._manualLockUntil || 0);
    }

    /**
     * 工具栏层级标签点击 = 手动切换（滚轮自动切换的兜底）。
     * 关键：不新增第二套状态机，只复用 upgradeToOverview / backToSubgraph 两个统一入口；
     * 落点尺寸由 switchThresholds 给出的「目标图初始大小」决定，不看当前缩放状态。
     */
    toggleViewMode() {
        // 单画布模式：不再在力导子图 / 全图概览间切换（渲染量由缩放档位决定）
        return;
    }

    /** 子图节点缩小到全图概览的尺度 → 自动升级（wheel 缩小手势 / 缩小按钮，250ms 节流后判定） */
    maybeUpgradeToOverview() {
        if (!this.graph || this.graph.get('destroyed')) return;
        if (this.viewMode !== 'subgraph' || this._switching) return;
        const now = Date.now();
        if (this.isSwitchLocked()) return;
        if (this._lastModeSwitch && now - this._lastModeSwitch < KnowledgeGraphDetail.SWITCH_COOLDOWN_MS) return;
        const px = this.subgraphNodePx();
        const { toOverview } = this.switchThresholds();
        if (px > toOverview) return;   // 节点还没缩到触发点
        // 切换前清掉定位圈定的描边/圆环，避免带着高亮跨视图（画布隐藏后圈会残留）
        if (this._locateItem) this._clearLocate();
        this._lastModeSwitch = now;
        this.upgradeToOverview();
    }

    /**
     * 升级为全图概览：切过去后概览节点一律是它自己的初始大小（ratio≈1 的默认视图、整图居中），
     * 不继承子图刚缩小到的尺寸。触发点 T/√H 与初始大小只差约 15%，视觉上仍是平滑衔接。
     */
    async upgradeToOverview() {
        if (this.viewMode === 'overview' || this._switching) return;
        try {
            this._preDrillZoom = this.graph ? this.graph.getZoom() : 1;
            await this.enterOverview();
            if (!this.overview) return;
            // 清除下钻时的聚光灯（否则概览里除邻域外全被调暗，看起来像「啥也不显示」）
            this.overview.clearSpotlight();
            this.overview.setCameraForNodeSize(this.switchThresholds().entryOverviewPx);
        } catch (error) {
            console.error('升级全图概览失败:', error);
            this.showMessage('升级全图概览失败: ' + error.message);
        } finally {
            // 首次构建概览可能耗时数秒，锁定窗口从「切换真正完成」起算才有意义
            if (this._pendingManualLock) { this._pendingManualLock = false; this._armManualLock(); }
        }
    }

    /**
     * 全图概览缩放跨过下钻阈值 → 以相机中心最近节点为种子下钻子图（由概览组件检测并回调）
     */
    drillToSubgraph(seedId, _entryPx) {
        const seed = this.nodeById.get(String(seedId));
        if (!seed) return;
        // entryPx 是触发瞬间概览的节点尺寸，只用于回调契约；目标图落点固定为子图初始大小，
        // 不把它透传下去，避免子图带着「放大后的尺寸」开始、下一轮要缩得更小才能切回。
        this._switching = true;
        this._lastModeSwitch = Date.now();   // 与升概览共用冷却，杜绝双向连跳
        this.viewMode = 'subgraph';
        const finish = () => {
            this._switching = false;
        };
        // 切换前先取消待触发的下钻，避免飞入动画再次回调
        if (this.overview) this.overview.cancelDrill();
        // 概览相机只平移到种子（不改 ratio，保持节点尺寸连续），随后切换画布
        this.overview.flyToNode(String(seedId));
        setTimeout(() => {
            try {
                this.renderSeedSubgraph(String(seedId));
            } catch (error) {
                console.error('下钻渲染失败:', error);
                this.showMessage('下钻渲染失败: ' + error.message);
            } finally {
                finish();
            }
        }, 260);
    }

    /**
     * 以种子节点为根 BFS 收集至多 MAX_RENDER_NODES 个节点的邻域子图，
     * 种子置画布中心、按 BFS 层环形摆位（层=扩散圈层，观感即「以该节点为中心逐圈展开」）。
     * 渲染后 fitView，聚光灯设为种子+邻域（返回概览可回看）。
     */
    async renderSeedSubgraph(seedId) {
        const cap = KnowledgeGraphDetail.MAX_RENDER_NODES;
        // BFS 收集（含种子）
        const order = [seedId];
        const seen = new Set([seedId]);
        for (let head = 0; head < order.length && order.length < cap; head++) {
            const cur = order[head];
            const links = (this.adjacency && this.adjacency.get(cur)) || [];
            for (const e of links) {
                const other = cur === String(e.source) ? String(e.target) : String(e.source);
                if (!seen.has(other)) {
                    seen.add(other);
                    order.push(other);
                }
                if (order.length >= cap) break;
            }
            if (order.length >= cap) break;
        }

        // BFS 层深（用于环形摆位）
        const depthOf = new Map([[seedId, 0]]);
        for (let i = 0; i < order.length; i++) {
            const cur = order[i];
            const d = depthOf.get(cur) || 0;
            const links = (this.adjacency && this.adjacency.get(cur)) || [];
            for (const e of links) {
                const other = cur === String(e.source) ? String(e.target) : String(e.source);
                if (!depthOf.has(other)) depthOf.set(other, d + 1);
            }
        }

        const hideLabels = order.length > KnowledgeGraphDetail.LABEL_MAX_NODES;
        const nodeModels = order.map(id => {
            const raw = this.nodeById.get(id);
            if (!raw) return null;
            const label = raw.label || id;
            const color = this.labelColorOf(raw.labelType || '未分类');
            return {
                id: String(id),
                label: hideLabels ? '' : (String(label).length > 16 ? String(label).slice(0, 15) + '…' : String(label)),
                rawLabel: String(label),
                properties: raw.properties || {},
                labelType: raw.labelType || '',
                style: { fill: color }
            };
        }).filter(Boolean);
        const idSet = new Set(nodeModels.map(m => m.id));
        const edgeModels = [];
        this.allEdges.forEach((e, i) => {
            const src = String(e.source), tgt = String(e.target);
            if (idSet.has(src) && idSet.has(tgt)) {
                edgeModels.push({
                    id: 'seed-e-' + i,
                    source: src,
                    target: tgt,
                    label: String(e.label || ''),
                    rawLabel: String(e.label || ''),
                    properties: e.properties || {},
                    style: {}
                });
            }
        });

        this.destroyGraph();
        // 复用 initGraph：创建 G6 画布（含力导布局配置）并绑定事件，单击展开等交互随之可用
        this.initGraph();
        await this.appendIncrementally(nodeModels, edgeModels);

        // 切换画布可见性（概览隐藏、子图显示）——这是"下钻生效"的关键一步
        this.applyViewMode();
        this.overview.clearSpotlight();

        this.renderedIds = new Set(nodeModels.map(m => String(m.id)));
        this.loadedNodeCount = this.renderedIds.size;
        this.renderedEdgeCount = edgeModels.length;
        this.hasMore = this.renderedIds.size < this.allNodes.length;
        this.setBreadcrumb('全图 › ' + seedId);
        this.overview.setSpotlight(seedId);
        this.updateStats();
        // fitView 只负责重绘 + 居中；_fitZoom 记的是「当前种子子图」的 zoom，不再作为切换基准。
        this.graph.fitView(30);
        this._fitZoom = this.graph.getZoom();
        // 下钻后节点直径固定为冻结的「子图初始大小」，而不是概览里刚放大到的尺寸。
        // 放大侧触发点被刻意推后（节点会比初始大小大），落点仍回初始大小：
        // 画布内容从 5 万点全图换成 500 点带标签的力导子图，观感是「换了一级视图」；
        // 更重要的是落点不随放大行程变化，下一轮缩回概览的距离才恒定、不会越滚越远。
        const px = this.switchThresholds().entrySubgraphPx;
        const target = Math.max(0.02, Math.min(10,
            px / KnowledgeGraphDetail.NODE_BASE_PX));
        const w = Number(this.graph.get('width')) || 600;
        const h = Number(this.graph.get('height')) || 400;
        this.graph.zoomTo(target, { x: w / 2, y: h / 2 });
    }

    /** 子图内相机聚焦到指定节点，并同步右下角属性面板 */
    focusGraphNode(id) {
        if (!this.graph || this.graph.get('destroyed')) return false;
        const item = this.graph.findById(String(id));
        if (!item) return false;
        try {
            this.graph.focusItem(item, true, { easing: 'easeCubic', duration: 400 });
        } catch (e) { /* 忽略 */ }
        this.updatePropsPanel('节点', item.getModel());
        return true;
    }

    /** 同步工具栏按钮、提示文案、统计与画布可见性 */
    applyViewMode() {
        const $ = (id) => this.shadowRoot.querySelector(id);
        const overview = true; // 单画布：不再区分力导子图 / 全图概览
        const wrap = this.shadowRoot.querySelector('.graph-wrap');
        if (wrap) wrap.dataset.mode = 'overview';
        const show = (id, visible) => {
            const el = $(id);
            if (el) el.hidden = !visible;
        };
        show('#relayoutBtn', false);   // 单画布无 G6 力导重布局
        show('#layoutSelect', false);  // G6 布局下拉
        show('#edgeLabelBtn', false);  // G6 边标签
        show('#modeLabel', false);     // 单画布无模式切换按钮
        show('#overviewEdgesBtn', true);
        show('#edgeLevelBtn', true);
        const edgeBtn = $('#overviewEdgesBtn');
        if (edgeBtn) {
            edgeBtn.textContent = (this.overview && this.overview.edgesHidden) ? '显示边' : '隐藏边';
        }
        const levelBtn = $('#edgeLevelBtn');
        if (levelBtn && this.overview) levelBtn.textContent = this.overview.edgeLevelLabel();
        const modeBtn = $('#modeLabel');
        if (modeBtn) {
            modeBtn.textContent = overview ? '全图概览 · 规模导航 ⇄' : '力导子图 · G6 ⇄';
            modeBtn.title = overview
                ? '点击返回力导子图（滚轮缩放自动切换仍可用）'
                : '点击切换到全图概览（滚轮缩放自动切换仍可用）';
        }
        if ($('#graphHint')) {
            $('#graphHint').innerHTML = '固定全图坐标：<b>滚轮缩小</b>逐步拉远看全貌，'
                + '<b>滚轮放大</b>看局部细节；<b>Ctrl+滚轮拉伸画布高度</b>；单击节点查看属性；点击层级标签筛选';
        }
        this.updateOverviewBadge();
        this.updateStats();
        this.renderLegend();
    }

    /** 概览角标：总量 + 当前边模式/点亮数，避免"抽样显示"被误认为数据被截断 */
    updateOverviewBadge() {
        const badge = this.shadowRoot.querySelector('#overviewBadge');
        if (!badge) return;
        const lit = this.overview ? this.overview.visibleEdgeCount() : 0;
        badge.textContent = `全图概览 · ${this.overviewNodeCount.toLocaleString('zh-CN')} 节点 / ${this.overviewEdgeCount.toLocaleString('zh-CN')} 边`
            + (this.overview ? ` · ${this.overview.edgeLevelLabel()} · 点亮 ${lit.toLocaleString('zh-CN')}` : '');
    }

    destroyOverview() {
        const el = this.shadowRoot && this.shadowRoot.querySelector('#overviewContainer');
        if (el) el.classList.remove('ready');
        clearTimeout(this._forceRefineTimer);
        clearTimeout(this._zoomHideTimer);
        this._forceRefineTimer = null;
        this._zoomHideTimer = null;
        this._zoomLoading = false;
        if (this.overview) {
            try { this.overview.destroy(); } catch (e) { /* 忽略 */ }
            this.overview = null;
        }
        this.overviewNodeCount = 0;
        this.overviewEdgeCount = 0;
    }

    /**
     * show({name})：工作区显示指定图谱详情（与modelDetail的show(selectedModel)模式一致）
     */
    async show(params) {
        const name = typeof params === 'string' ? params : (params && params.name);
        const skipInitialSample = !!(params && typeof params === 'object' && params.skipInitialSample);
        if (!name) return;

        // 重建DOM（清除上次可能的错误态）并销毁旧图，画布尺寸按当前容器重新计算
        this.destroyOverview();          // 先释放上一张图谱的 WebGL 上下文
        this.render();
        this.initEventListeners();
        this.destroyGraph();
        const showSeq = (this._showSeq = (this._showSeq || 0) + 1);
        // 单画布：始终使用 Sigma 统一画布，仅按节点数量缩放档位
        this.viewMode = 'overview';
        this.graphName = name;
        // 选择器先只填当前图谱，展开时才按需拉取全量列表
        this._pickerLoaded = false;
        const picker = this.shadowRoot.querySelector('#graphPicker');
        if (picker) {
            picker.innerHTML = `<option value="${this.escapeHtml(name)}">${this.escapeHtml(name)}</option>`;
            picker.value = name;
        }
        if (window.syncKnowledgeGraphTree) window.syncKnowledgeGraphTree(name);
        const sqlBox = this.shadowRoot.querySelector('#querySql');
        if (sqlBox) sqlBox.placeholder = `SELECT * FROM knowledge_graphs.${name}.nodes LIMIT 2000`;
        this.loadedNodeCount = 0;
        this.renderedEdgeCount = 0;
        this.totalNodes = 0;
        this.totalEdges = 0;
        this.hasMore = false;
        this._fitZoom = 1;
        this._medianDegree = 0;
        // 换一张图谱 = 换一套初始大小基准，必须清空后重新冻结
        this._baseSubgraphPx = null;
        this._baseOverviewPx = null;
        this._switchThresholdsCache = null;
        this.labelColorMap = {};
        this.expandedNodeIds = new Set();
        this.allNodes = null;
        this.allEdges = null;
        this.nodeById = null;
        this.adjacency = null;   // 已单击展开过的节点
        this._posById = null;    // 每张图谱独立一套固定坐标缓存
        this._posSeq = 0;

        this.style.display = 'flex';
        this.setAttribute('show', '');
        this.renderLegend();
        this.updateStats();
        this.resetPropsPanel();

        try {
            // 从列表页 SQL 查询入口进入时跳过初始抽样，避免大图抽样阻塞用户 SQL
            if (skipInitialSample) {
                this.hideLoading();
                return;
            }
            // 打开详情即启动全图流式（对齐 Neo4j Bolt 推送），不再调用 /sample：
            // 首屏拿到 ~150 点立即渲染固定全图中心视野；后台流继续累积，增量灌入直至全图
            this._dataSource = 'stream';
            await this.startFullGraphStream(150);
            // 切换面板/图谱会 destroyGraph() 并 abort 上一次请求；被取消的旧 show() 不得
            // 继续用空数据渲染、弹「该图谱暂无节点数据」或覆盖新图谱的状态
            if (showSeq !== this._showSeq) return;
            const data = {
                nodes: this.allNodes || [],
                edges: this.allEdges || [],
                graph: this._streamGraphInfo || {},
                totalNodes: this.totalNodes,
                totalEdges: this.totalEdges
            };
            this.renderMeta(data);
            this.renderQuickChips(data);

            // 全量数据与邻接索引已在流式接收中维护（去重 + 邻接索引）
            this.allNodes = this.allNodes || [];
            this.allEdges = this.allEdges || [];
            this.nodeById = this.nodeById || new Map();
            this.adjacency = this.adjacency || new Map();
            // 概览节点 size 由度数决定；抽样统计中位数，供概览构建前估算「切换后图的节点大小」
            const degSamples = [];
            for (let i = 0; i < this.allNodes.length; i += 4) {
                degSamples.push((this.adjacency.get(String(this.allNodes[i].id)) || []).length);
            }
            degSamples.sort((a, b) => a - b);
            this._medianDegree = degSamples.length
                ? degSamples[Math.floor(degSamples.length / 2)] : 0;

            if (!this.totalNodes) {
                this.hideLoading();
                this.showMessage('该图谱暂无节点数据');
                return;
            }

            // 单画布：全图流首批 150 点到齐即取中心视野 ~150 点立刻渲染（不等节点表跑完）；
            // 之后增量灌入剩余节点/边，用户缩小相机在这张固定全图上逐步看全貌。
            // 非流式全图（≤2万节点）返回后需一次性力导向建图，遮罩必须保持到渲染完成，
            // 期间由 enterOverview 的 onProgress 实时更新进度文案
            if (this._fullGraphTransport === 'json') {
                this.showLoading('正在构建图谱布局...');
                await this._renderInitialOverview();
                if (showSeq !== this._showSeq) return;
                this.hideLoading();
            } else {
                this._renderInitialOverview();
            }
        } catch (error) {
            if (showSeq !== this._showSeq) return;
            console.error('加载知识图谱失败:', error);
            this.hideLoading();
            this.shadowRoot.querySelector('.detail-layout').innerHTML =
                `<div class="error-box">⛔ 加载知识图谱失败: ${this.escapeHtml(error.message)}</div>`;
        }
    }

    hide() {
        this.style.display = 'none';
        this.removeAttribute('show');
        this.destroyOverview();
        this.destroyGraph();
    }

    destroyGraph() {
        // 先递增世代号使旧流的所有回调失效，再 abort，避免旧流 finally 误放行新请求
        this._showSeq = (this._showSeq || 0) + 1;
        this._fullStreamSeq = (this._fullStreamSeq || 0) + 1;
        this._fullStreamFirstBatchResolve = null;
        if (this._fullStreamAbort) { try { this._fullStreamAbort.abort(); } catch (e) { /* ignore */ } this._fullStreamAbort = null; }
        this._fullStreamState = null;
        this._fullGraphTransport = null;
        this._pendingItems = 0;
        this._overviewSub = null;
        this._overviewOpts = null;
        this._appendedNodeKeys = null;
        this._appendedEdgeKeys = null;
        this._lazyNodeCursor = 0;
        this._lazyEdgeCursor = 0;
        this._lastAppendAt = 0;
        this._capToastShown = false;
        this._fullStreamCapped = false;
        if (this.graph && !this.graph.get('destroyed')) {
            try {
                this.graph.clear();
                this.graph.destroy();
            } catch (e) { /* 忽略销毁异常 */ }
        }
        this.graph = null;
        // 重建画布时清空子图过滤/标签/布局状态，避免残留的隐藏集影响新数据
        this._hiddenNodeTypes = new Set();
        this._hiddenEdgeTypes = new Set();
        this._showEdgeLabels = false;
    }

    labelColorOf(label) {
        if (!this.labelColorMap[label]) {
            const used = Object.keys(this.labelColorMap).length;
            this.labelColorMap[label] = KnowledgeGraphDetail.PALETTE[used % KnowledgeGraphDetail.PALETTE.length];
            this.renderLegend();
        }
        return this.labelColorMap[label];
    }

    /**
     * 图例：节点类别 + 关系类型。
     * 全图概览模式下可点击过滤（隐藏/显示该类别或关系），并显示每类计数（类别分布）。
     */
    renderLegend() {
        const legendEl = this.shadowRoot.querySelector('#legend');
        if (!legendEl) return;
        const entries = Object.entries(this.labelColorMap);
        // 全图概览下追加「关系类型」图例，明确不同颜色的边各代表什么
        const overviewMode = this.viewMode === 'overview' && this.overview;
        const edgeEntries = overviewMode ? this.overview.getEdgeLegend() : [];
        const nodeStats = overviewMode ? this.overview.getNodeTypeStats() : null;
        if (!entries.length && !edgeEntries.length) {
            legendEl.classList.remove('visible');
            return;
        }
        legendEl.classList.add('visible');
        const zh = (n) => (n || 0).toLocaleString('zh-CN');
        const nodeHtml = entries.map(([label, color]) => {
            if (!overviewMode) {
                const off = this._hiddenNodeTypes && this._hiddenNodeTypes.has(label);
                const count = this.subgraphNodeTypeCount(label);
                return `
            <span class="legend-item clickable${off ? ' off' : ''}" data-kind="node" data-key="${this.escapeHtml(label)}"
                  title="点击显示/隐藏该类别的全部节点">
                <span class="legend-color" style="background:${color}"></span>${this.escapeHtml(label)} <i>${zh(count)}</i>
            </span>
        `;
            }
            const off = this.overview.isNodeTypeFiltered(label);
            const count = nodeStats ? nodeStats.get(label) || 0 : 0;
            return `
            <span class="legend-item clickable${off ? ' off' : ''}" data-kind="node" data-key="${this.escapeHtml(label)}"
                  title="点击显示/隐藏该类别的全部节点">
                <span class="legend-color" style="background:${color}"></span>${this.escapeHtml(label)} <i>${zh(count)}</i>
            </span>
        `;
        }).join('');
        const edgeHtml = overviewMode ? (edgeEntries.length ? `
            <span class="legend-sep">关系</span>
            ${edgeEntries.map(({ type, color, count }) => {
                const off = this.overview.isEdgeTypeFiltered(type);
                return `
                <span class="legend-item clickable${off ? ' off' : ''}" data-kind="edge" data-key="${this.escapeHtml(type)}"
                      title="点击显示/隐藏该类关系">
                    <span class="legend-line" style="background:${color}"></span>${this.escapeHtml(type)} <i>${zh(count)}</i>
                </span>
            `;
            }).join('')}
        ` : '') : this.subgraphEdgeLegendHtml();
        legendEl.innerHTML = nodeHtml + edgeHtml;
    }

    /** 力导子图的关系类型图例（含计数与显隐状态） */
    subgraphEdgeLegendHtml() {
        if (!this.graph) return '';
        const counts = new Map();
        this.graph.getEdges().forEach(e => {
            const type = String(e.getModel().rawLabel || '');
            counts.set(type, (counts.get(type) || 0) + 1);
        });
        if (!counts.size) return '';
        const zh = (n) => (n || 0).toLocaleString('zh-CN');
        const items = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([type, count]) => {
            const off = this._hiddenEdgeTypes && this._hiddenEdgeTypes.has(type);
            return `
                <span class="legend-item clickable${off ? ' off' : ''}" data-kind="edge" data-key="${this.escapeHtml(type)}"
                      title="点击显示/隐藏该类关系">
                    <span class="legend-line" style="background:#6b7c93"></span>${this.escapeHtml(type)} <i>${zh(count)}</i>
                </span>
            `;
        }).join('');
        return `<span class="legend-sep">关系</span>${items}`;
    }

    subgraphNodeTypeCount(label) {
        if (!this.graph) return 0;
        let count = 0;
        this.graph.getNodes().forEach(n => {
            if (String(n.getModel().labelType || '未分类') === String(label)) count++;
        });
        return count;
    }

    /** 子图按节点类别显隐（隐藏节点时同步隐藏其关联边） */
    toggleSubgraphNodeType(label) {
        if (!this.graph) return;
        this._hiddenNodeTypes = this._hiddenNodeTypes || new Set();
        if (this._hiddenNodeTypes.has(label)) this._hiddenNodeTypes.delete(label);
        else this._hiddenNodeTypes.add(label);
        this.applySubgraphFilters();
        this.renderLegend();
        this.updateStats();
    }

    /** 子图按关系类型显隐 */
    toggleSubgraphEdgeType(type) {
        if (!this.graph) return;
        this._hiddenEdgeTypes = this._hiddenEdgeTypes || new Set();
        if (this._hiddenEdgeTypes.has(type)) this._hiddenEdgeTypes.delete(type);
        else this._hiddenEdgeTypes.add(type);
        this.applySubgraphFilters();
        this.renderLegend();
        this.updateStats();
    }

    /** 将节点/边类别过滤落到 G6 元素上 */
    applySubgraphFilters() {
        if (!this.graph) return;
        const hiddenNodes = this._hiddenNodeTypes || new Set();
        const hiddenEdges = this._hiddenEdgeTypes || new Set();
        const visibleNodes = new Set();
        this.graph.getNodes().forEach(item => {
            const m = item.getModel();
            const visible = !hiddenNodes.has(String(m.labelType || '未分类'));
            visibleNodes.add(String(m.id) + '|' + visible);
            if (visible !== item.isVisible()) visible ? item.show() : item.hide();
        });
        this.graph.getEdges().forEach(item => {
            const m = item.getModel();
            const src = this.graph.findById(String(m.source));
            const tgt = this.graph.findById(String(m.target));
            const endpointsVisible = (!src || src.isVisible()) && (!tgt || tgt.isVisible());
            const visible = endpointsVisible && !hiddenEdges.has(String(m.rawLabel || ''));
            if (visible !== item.isVisible()) visible ? item.show() : item.hide();
        });
    }

    /** 边标签开关：G6 子图默认不渲染边标签（性能），按钮一键显隐全部关系类型 */
    toggleEdgeLabels() {
        if (!this.graph) return;
        this._showEdgeLabels = !this._showEdgeLabels;
        const btn = this.shadowRoot.querySelector('#edgeLabelBtn');
        if (btn) {
            btn.textContent = this._showEdgeLabels ? '隐藏标签' : '边标签';
            btn.classList.toggle('primary', this._showEdgeLabels);
        }
        this.graph.getEdges().forEach(item => {
            const m = item.getModel();
            this.graph.updateItem(item, { label: this._showEdgeLabels ? String(m.rawLabel || '') : '' });
        });
    }

    /** 子图布局切换：力导 / 环形 / 层次（dagre） */
    switchLayout(type) {
        if (!this.graph) return;
        this._layoutType = type;
        const configs = {
            force: {
                type: 'force',
                preventOverlap: true,
                nodeSpacing: 30,
                linkDistance: 110,
                nodeStrength: -300,
                edgeStrength: 0.1,
                alphaDecay: 0.028,
                alphaMin: 0.001
            },
            circular: {
                type: 'circular',
                radius: null,
                startAngle: 0,
                divisions: 1,
                ordering: 'topology'
            },
            dagre: {
                type: 'dagre',
                rankdir: 'LR',
                nodesep: 20,
                ranksep: 70
            }
        };
        try {
            this.graph.updateLayout(configs[type] || configs.force);
            this.graph.fitView(30);
            this._fitZoom = this.graph.getZoom();
        } catch (e) {
            console.warn('切换布局失败:', e);
            this.showMessage('切换布局失败: ' + e.message);
        }
    }

    /** 同步「边: 自适应/手动档」按钮文案与角标点亮数（LOD 跨档 / 切换模式 / 图例过滤后调用） */
    syncEdgeLevelButton() {
        const btn = this.shadowRoot.querySelector('#edgeLevelBtn');
        if (btn && this.overview) btn.textContent = this.overview.edgeLevelLabel();
        this.updateOverviewBadge();
    }

    updateStats() {
        const $ = (id) => this.shadowRoot.querySelector(id);
        if (!$('#statLoadedNodes')) return;
        const overview = this.viewMode === 'overview';
        const shownNodes = overview ? this.overviewNodeCount : this.loadedNodeCount;
        const shownEdges = overview ? this.overviewEdgeCount : this.renderedEdgeCount;
        $('#statLoadedNodes').textContent = shownNodes.toLocaleString('zh-CN');
        $('#statTotalNodes').textContent = this.totalNodes ? this.totalNodes.toLocaleString('zh-CN') : '-';
        $('#statEdges').textContent = shownEdges.toLocaleString('zh-CN');
        $('#statTotalEdges').textContent = this.totalEdges ? this.totalEdges.toLocaleString('zh-CN') : '-';
    }

    initGraph() {
        const container = this.shadowRoot.querySelector('#graphContainer');
        const width = container.clientWidth || 600;
        const height = container.clientHeight || 400;

        this.graph = new G6.Graph({
            container: container,
            width,
            height,
            // 增量渲染：初始不放入数据，后续通过addItem逐批加入
            modes: {
                default: ['drag-canvas', 'zoom-canvas', 'drag-node']
            },
            layout: {
                type: 'force',
                preventOverlap: true,
                nodeSpacing: 30,
                linkDistance: 110,
                nodeStrength: -300,
                edgeStrength: 0.1,
                alphaDecay: 0.028,
                alphaMin: 0.001
            },
            animate: false,
            // G6 只承载 ≤1000 节点的力导子图（全量图已交给 Sigma WebGL），不需要视口裁剪。
            // 不能开 enableOptimize：画布被隐藏或 changeSize 后它会清空位图却不重绘，
            // 导致「返回子图」/窗口缩放后出现空白画布。
            enableOptimize: false,
            defaultNode: {
                size: KnowledgeGraphDetail.NODE_BASE_PX,
                style: {
                    lineWidth: 1
                },
                labelCfg: {
                    position: 'bottom',
                    offset: 4,
                    style: { fontSize: 11, fill: '#4b5563' }
                }
            },
            // 搜索/下钻定位的「圈定」状态：金色粗描边。
            // 只保留 stroke/lineWidth 两个常规属性（G6 撤销状态时能干净还原），
            // 发光放在自建圆环上，环移除即彻底消失；全程不动 size，尺寸判据不受影响。
            nodeStateStyles: {
                locate: { stroke: '#ff9500', lineWidth: 4 }
            },
            defaultEdge: {
                type: 'line',
                style: {
                    stroke: '#b8c4d6',
                    lineWidth: 1.2,
                    endArrow: {
                        path: G6.Arrow.triangle(7, 8, 0),
                        fill: '#b8c4d6'
                    }
                },
                // 大图优化：边不渲染独立标签文本（几千个text shape严重拖慢交互），类型经悬浮窗查看
                labelCfg: {
                    style: { opacity: 0 }
                }
            }
        });

        // 属性悬浮窗：悬浮到节点/边上跟随鼠标展示，不影响图谱视野
        // 单击节点展开一跳邻接（Neo4j Browser的expand交互）
        this.graph.on('node:click', (evt) => {
            const model = evt.item.getModel();
            this.expandNode(String(model.id));
        });
        // 缩小手势 → 按节点屏幕尺寸判定是否升级全图概览（250ms 节流）。
        // 放大手势不参与判定，避免刚从概览下钻回来又被反向检查。
        const graphContainer = this.shadowRoot.querySelector('#graphContainer');
        if (graphContainer) {
            graphContainer.addEventListener('wheel', (e) => {
                if (e.deltaY <= 0) return;
                clearTimeout(this._zoomCheckTimer);
                this._zoomCheckTimer = setTimeout(() => this.maybeUpgradeToOverview(), 250);
            }, { passive: true });
        }
        this.graph.on('node:mousemove', (evt) => this.showTooltip('节点', evt));
        this.graph.on('edge:mousemove', (evt) => this.showTooltip('边', evt));
        // 右下角属性面板：悬浮时同步更新
        this.graph.on('node:mouseenter', (evt) => {
            this._tooltipForcePos = true;
            this.updatePropsPanel('节点', evt.item.getModel());
            // 仅"可展开"（存在未显示的邻居）的节点悬浮变手指，可展开与否一目了然
            const model = evt.item.getModel();
            const links = (this.adjacency && this.adjacency.get(String(model.id))) || [];
            const expandable = links.some(e => {
                const other = String(model.id) === String(e.source) ? String(e.target) : String(e.source);
                return !this.graph.findById(other);
            });
            try {
                this.graph.updateItem(evt.item, { style: { cursor: expandable ? 'pointer' : 'default' } });
            } catch (ignore) { /* 元素可能已销毁 */ }
        });
        this.graph.on('edge:mouseenter', (evt) => {
            this._tooltipForcePos = true;
            this.updatePropsPanel('边', evt.item.getModel());
        });
        this.graph.on('node:mouseleave', (evt) => {
            this.hideTooltip();
            try {
                this.graph.updateItem(evt.item, { style: { cursor: 'default' } });
            } catch (ignore) { /* 元素可能已销毁 */ }
        });
        this.graph.on('edge:mouseleave', () => this.hideTooltip());
        this.graph.on('canvas:mousemove', () => this.hideTooltip());
        this.graph.on('canvas:click', () => this.hideTooltip());

        // 同步工具栏与子图状态（新建画布总是回到默认布局/隐藏边标签）
        this._layoutType = 'force';
        const layoutSelect = this.shadowRoot.querySelector('#layoutSelect');
        if (layoutSelect) layoutSelect.value = 'force';
        const labelBtn = this.shadowRoot.querySelector('#edgeLabelBtn');
        if (labelBtn) {
            labelBtn.textContent = '边标签';
            labelBtn.classList.remove('primary');
        }
    }

    /**
     * 增量渲染：分批addItem，避免大图一次性渲染阻塞主线程
     */
    async appendIncrementally(newNodes, newEdges, opts) {
        opts = opts || {};
        const hideLabels = !!opts.hideLabels;
        const nodeModels = newNodes.map(n => {
            const label = n.label || n.id;
            const color = this.labelColorOf(n.labelType || '未分类');
            return {
                id: String(n.id),
                // 全图概览模式不显示标签（缩略下不可读，悬浮/属性面板可查），保持rawLabel供搜索与悬浮
                label: hideLabels ? '' : (String(label).length > 16 ? String(label).slice(0, 15) + '…' : String(label)),
                rawLabel: String(label),
                properties: n.properties || {},
                style: { fill: color },
                labelType: n.labelType || ''
            };
        });

        const knownEdges = new Set();
        this.graph.getEdges().forEach(e => {
            const m = e.getModel();
            knownEdges.add(m.source + '\u0000' + m.target + '\u0000' + (m.rawLabel || ''));
        });

        const loadingText = this.shadowRoot.querySelector('#loadingText');
        for (let i = 0; i < nodeModels.length; i += KnowledgeGraphDetail.RENDER_BATCH_SIZE) {
            const batch = nodeModels.slice(i, i + KnowledgeGraphDetail.RENDER_BATCH_SIZE);
            this.graph.setAutoPaint(false);
            batch.forEach(m => {
                if (!this.graph.findById(m.id)) {
                    this.graph.add('node', m);
                }
            });
            this.graph.paint();
            this.graph.setAutoPaint(true);
            const overlay = this.shadowRoot.querySelector('#loadingOverlay');
            if (loadingText && overlay && !overlay.classList.contains('hidden')) {
                loadingText.textContent = `正在增量渲染节点 ${Math.min(i + KnowledgeGraphDetail.RENDER_BATCH_SIZE, nodeModels.length)}/${nodeModels.length} ...`;
            }
            // 让出主线程，保持页面可响应
            await new Promise(resolve => setTimeout(resolve, 0));
        }

        // 加入两端点已存在的边（服务端已保证，此处再兜底校验）
        const addedEdges = newEdges.filter(e => {
            const source = String(e.source);
            const target = String(e.target);
            const label = String(e.label || '');
            const key = source + '\u0000' + target + '\u0000' + label;
            if (knownEdges.has(key)) return false;
            if (!this.graph.findById(source) || !this.graph.findById(target)) return false;
            knownEdges.add(key);
            return true;
        });

        this.graph.setAutoPaint(false);
        addedEdges.forEach(e => {
            this.graph.add('edge', {
                source: String(e.source),
                target: String(e.target),
                label: String(e.label || ''),
                rawLabel: String(e.label || ''),
                properties: e.properties || {}
            });
        });
        this.graph.paint();
        this.graph.setAutoPaint(true);

        // 增量完成后重跑力导布局（全量概览模式由调用方统一做最终布局）
        if (!opts.skipLayout && (nodeModels.length || addedEdges.length)) {
            try {
                this.graph.layout();
            } catch (e) {
                console.warn('布局失败:', e);
            }
        }
        this.renderedEdgeCount += addedEdges.length;
    }

    /**
     * 客户端截取连通子图：分层选锚点 + 沿边滚雪球BFS，每节点最多带入8个邻居，
     * 保证子图类别多样、连通、有连线（与服务端sample同思路，作用于已取回的全量数据）
     */
    buildCappedSubgraph(allNodes, allEdges, cap) {
        if (allNodes.length <= cap) {
            return { nodes: allNodes, edges: allEdges };
        }
        const nodeById = new Map();
        const byLabel = new Map();
        allNodes.forEach(n => {
            nodeById.set(String(n.id), n);
            const label = String(n.labelType || '未分类');
            if (!byLabel.has(label)) byLabel.set(label, []);
            byLabel.get(label).push(n);
        });
        const adjacency = new Map();
        allEdges.forEach(e => {
            const src = String(e.source), dst = String(e.target);
            if (!adjacency.has(src)) adjacency.set(src, []);
            if (!adjacency.has(dst)) adjacency.set(dst, []);
            adjacency.get(src).push(e);
            adjacency.get(dst).push(e);
        });

        const selected = new Set();
        const selectedNodes = [];
        // 分层锚点：每类前几个
        const anchorsPerLabel = Math.max(2, Math.ceil(cap / Math.max(1, byLabel.size) / 5));
        byLabel.forEach(queue => {
            for (let i = 0; i < queue.length && i < anchorsPerLabel; i++) {
                const id = String(queue[i].id);
                if (!selected.has(id)) {
                    selected.add(id);
                    selectedNodes.push(queue[i]);
                }
            }
        });
        // 沿边BFS滚雪球
        const perNodeFanout = 8;
        const queue = selectedNodes.map(n => String(n.id));
        while (selectedNodes.length < cap && queue.length) {
            const nodeId = queue.shift();
            const links = adjacency.get(nodeId) || [];
            let brought = 0;
            for (const e of links) {
                if (selectedNodes.length >= cap || brought >= perNodeFanout) break;
                const other = nodeId === String(e.source) ? String(e.target) : String(e.source);
                const otherNode = nodeById.get(other);
                if (otherNode && !selected.has(other)) {
                    selected.add(other);
                    selectedNodes.push(otherNode);
                    queue.push(other);
                    brought++;
                }
            }
        }
        // 补齐：边尚未流式到达或图不连通时，BFS 会停在锚点数（如 32）；
        // 直接补足剩余节点到 cap，保证首屏档位就是准确的 150 个节点
        if (selectedNodes.length < cap) {
            for (const n of allNodes) {
                const id = String(n.id);
                if (!selected.has(id)) {
                    selected.add(id);
                    selectedNodes.push(n);
                    if (selectedNodes.length >= cap) break;
                }
            }
        }
        const selectedEdges = allEdges.filter(e =>
            selected.has(String(e.source)) && selected.has(String(e.target)));
        return { nodes: selectedNodes, edges: selectedEdges };
    }

    /**
     * 邻接扩展：单击节点展开其一跳邻居（增量addItem， Neo4j Browser的expand交互）
     */
    /**
     * 单击展开：直接从内存中的全量数据取一跳邻居（首屏已一次查询缓存），无接口调用
     */
    async expandNode(nodeId) {
        if (!this.graph || this.isLoadingMore) return;
        const links = (this.adjacency && this.adjacency.get(String(nodeId))) || [];
        if (!links.length) {
            this.showMessage(`「${nodeId}」暂无邻接关系`);
            return;
        }
        this.isLoadingMore = true;
        try {
            const neighborIds = [];
            const edges = [];
            for (const e of links) {
                const other = String(nodeId) === String(e.source) ? String(e.target) : String(e.source);
                edges.push(e);
                if (!neighborIds.includes(other)) {
                    neighborIds.push(other);
                }
            }
            // 邻居截断后仅保留两端都保留的边
            const limited = neighborIds.slice(0, KnowledgeGraphDetail.NEIGHBOR_LIMIT);
            const keep = new Set(limited);
            keep.add(String(nodeId));
            const keptEdges = edges.filter(e => keep.has(String(e.source)) && keep.has(String(e.target)));
            const nodes = limited.map(id => this.nodeById.get(id)).filter(Boolean);

            const hideLabels = (this.graph.getNodes().length + nodes.length) > KnowledgeGraphDetail.LABEL_MAX_NODES;
            await this.appendIncrementally(nodes, keptEdges, { hideLabels });
            this.expandedNodeIds.add(String(nodeId));
            // 展开完成后同步右上角统计（节点数以画布实际元素为准）
            this.loadedNodeCount = this.graph.getNodes().length;
            this.updateStats();
        } catch (error) {
            console.error('展开邻接失败:', error);
            this.showMessage('展开邻接失败: ' + error.message);
        } finally {
            this.isLoadingMore = false;
        }
    }

    renderMeta(data) {
        const $ = (id) => this.shadowRoot.querySelector(id);
        const graphInfo = data.graph || {};
        $('#graphTitle').textContent = graphInfo.name || this.graphName;
        $('#graphDesc').textContent = graphInfo.description || '';
        $('#metaNodePath').textContent = '节点路径: ' + (graphInfo.nodePath || '-');
        $('#metaNodePath').title = graphInfo.nodePath || '';
        $('#metaEdgePath').textContent = '边路径: ' + (graphInfo.edgePath || '-');
        $('#metaEdgePath').title = graphInfo.edgePath || '';
        const opTime = graphInfo.createTime
            ? new Date(graphInfo.createTime).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
            : '-';
        $('#metaTime').textContent = '上传时间: ' + opTime;
        const descEl = $('#graphDesc');
        descEl.textContent = graphInfo.description || '';
        descEl.title = graphInfo.description || '';
        this.totalNodes = Number(data.totalNodes || 0);
        this.totalEdges = Number(data.totalEdges || 0);
    }

    /**
     * 搜索定位：按ID/标签匹配已加载节点并聚焦。
     * @param {string} [exactId] 可选精确节点 ID：概览钻取回填时优先按 ID 命中，
     *        避免标签前缀相同（如「节点1」匹配到「节点10」）时定位到错误节点。
     */
    focusSearch(exactId) {
        const input = this.shadowRoot.querySelector('#searchInput');
        const keyword = input ? input.value.trim().toLowerCase() : '';
        if (!keyword) return;
        // 全图概览：在全量节点里定位，命中后只动相机矩阵（GPU），不做重绘
        if (this.viewMode === 'overview') {
            if (!this.overview || !this.overview.focusSearch(keyword)) {
                this.showMessage('全图中未找到匹配的节点');
            }
            return;
        }
        if (!this.graph) return;
        let target = null;
        if (exactId != null) {
            const item = this.graph.findById(String(exactId));
            if (item) target = item;
        }
        if (!target) {
            target = this.graph.getNodes().find(n => {
                const m = n.getModel();
                return String(m.id).toLowerCase().includes(keyword)
                    || String(m.rawLabel || '').toLowerCase().includes(keyword);
            });
        }
        if (target) {
            this.graph.focusItem(target, true, { easing: 'easeCubic', duration: 400 });
            // 金色描边 + 双层圆环「圈定」命中节点，一眼可辨；8 秒后自动消失
            this._markLocate(target);
            // 画布不再强行拉到固定 zoom=0.8：从概览单击节点回子图时，fitView 给出约 0.25，
            // 这段老逻辑会在 430ms 后把节点直径从约 5.5px 抬到 17.6px，
            // 结果要滚近 20 档才够到「升全图概览」的尺寸阈值。
            // 现在只在当前视图节点确实过小（小于稳定带中点）时补到中点，
            // 命中节点已由描边+双层圆环圈定，无需放大整张画布；相机始终落在两条自动切换阈值之间。
            const { crossover } = this.switchThresholds();
            if (this.subgraphNodePx() < crossover) {
                const targetZoom = Math.max(0.02, Math.min(10,
                    crossover / KnowledgeGraphDetail.NODE_BASE_PX));
                setTimeout(() => {
                    if (!this.graph || this.graph.get('destroyed')) return;
                    try {
                        const pos = this.graph.getItemPosition(target);
                        this.graph.zoomTo(targetZoom, this.graph.graphToCanvasPoint(pos));
                    } catch (e) { /* 忽略 */ }
                }, 430);
            }
            // 搜索结果同步到右下角属性面板
            this.updatePropsPanel('节点', target.getModel());
        } else {
            this.showMessage('未找到匹配的已加载节点（可尝试先加载更多节点）');
        }
    }

    /**
     * 圈定命中节点：节点本身金色粗描边 + 外发光，再叠一圈实线金环和一圈虚线大环（靶心式圈定）。
     * 刻意不放大节点：放大既改变视觉尺寸，又会让「缩小回全图概览」看起来遥遥无期，
     * 而且会让基于节点屏幕尺寸的语义缩放判据变得不可信。
     * 只改状态样式 + 额外 shape，不动 model.size；下一次定位先清旧圈，8 秒后自动消失。
     */
    _markLocate(item) {
        if (!this.graph || this.graph.get('destroyed')) return;
        clearTimeout(this._locateTimer);
        this._clearLocate();
        try {
            this._locateItem = item;
            this.graph.setItemState(item, 'locate', true);
            const group = item.getContainer();
            const size = Number(item.getModel().size) || KnowledgeGraphDetail.NODE_BASE_PX;
            const r = size / 2;
            // 环半径均大于节点半径，不会遮挡节点本体；capture:false 保证不拦截单击展开
            this._locateShapes = [
                group.addShape('circle', {
                    attrs: {
                        x: 0, y: 0, r: r + 8,
                        stroke: '#ff9500', lineWidth: 3,
                        shadowColor: 'rgba(255,149,0,0.9)', shadowBlur: 16
                    },
                    name: 'kg-locate-ring', capture: false
                }),
                group.addShape('circle', {
                    attrs: {
                        x: 0, y: 0, r: r + 17,
                        stroke: '#ffb84d', lineWidth: 2, lineDash: [7, 5],
                        opacity: 0.95
                    },
                    name: 'kg-locate-ring', capture: false
                })
            ];
            // 置于节点下层，标签与节点始终可读
            this._locateShapes.forEach((s) => { try { s.toBack(); } catch (e) { /* 忽略 */ } });
        } catch (e) {
            this._clearLocate();
            return;
        }
        this._locateTimer = setTimeout(() => this._clearLocate(), 8000);
    }

    /** 清除圈定：撤掉 locate 状态样式并移除两个圆环（节点尺寸从未改变，无需恢复） */
    _clearLocate() {
        try {
            if (this._locateItem && !this._locateItem.destroyed) {
                this.graph.setItemState(this._locateItem, 'locate', false);
            }
        } catch (e) { /* 项已被移除则忽略 */ }
        (this._locateShapes || []).forEach((s) => {
            try { s.remove(true); } catch (e) { /* group 已重建则忽略 */ }
        });
        this._locateItem = null;
        this._locateShapes = null;
    }

    /**
     * 属性悬浮窗：跟随鼠标位置展示节点/边属性，不遮挡图谱整体视野
     */
    showTooltip(type, evt) {
        this.renderTooltip(type, evt.item.getModel(), evt.canvasX, evt.canvasY, true);
    }

    /**
     * 悬浮窗渲染（G6 与 Sigma 共用）：内容按元素缓存，位置更新约 40ms 节流，
     * 全图概览的高频 mousemove 因此只有少量 DOM 写入，完全不触碰 WebGL 缓冲。
     */
    renderTooltip(type, model, canvasX, canvasY, forcePos) {
        const tooltip = this.shadowRoot.querySelector('#kgTooltip');
        if (!tooltip) return;
        const itemId = type + ':' + String(model.id);
        if (this._tooltipItemId !== itemId) {
            this._tooltipItemId = itemId;
            tooltip.innerHTML = this.buildPropsHtml(type, model);
        }
        tooltip.classList.add('visible');
        const now = Date.now();
        if (!forcePos && this._tooltipMoveTs && now - this._tooltipMoveTs < 40 && !this._tooltipForcePos) {
            return;
        }
        this._tooltipMoveTs = now;

        // 跟随鼠标位置，靠右/靠下时自动翻转避免溢出
        const wrap = this.shadowRoot.querySelector('.graph-wrap');
        const wrapW = wrap ? wrap.clientWidth : 800;
        const wrapH = wrap ? wrap.clientHeight : 600;
        const tipW = 300;
        let x = canvasX + 14;
        if (x + tipW > wrapW) {
            x = Math.max(4, canvasX - tipW - 14);
        }
        let y = canvasY + 14;
        if (y + 260 > wrapH) {
            y = Math.max(4, canvasY - 260 - 14);
        }
        this._tooltipForcePos = false;
        tooltip.style.left = x + 'px';
        tooltip.style.top = y + 'px';
    }

    hideTooltip() {
        const tooltip = this.shadowRoot.querySelector('#kgTooltip');
        if (tooltip) {
            tooltip.classList.remove('visible');
        }
    }

    /**
     * 构建节点/边属性展示HTML（悬浮窗与右下角属性面板共用）
     */
    buildPropsHtml(type, model) {
        const isNode = type === '节点';
        const props = Object.assign({}, model.properties || {});
        let html = isNode
            ? `<div class="props-title">节点 ${this.escapeHtml(model.id)}【${this.escapeHtml(model.rawLabel || '-')}】</div>`
            : `<div class="props-title">边 ${this.escapeHtml(model.source)} → ${this.escapeHtml(model.target)}【${this.escapeHtml(model.rawLabel || '-')}】</div>`;
        const keys = Object.keys(props);
        if (keys.length) {
            html += keys.map(k =>
                `<div class="props-row"><span class="props-key">${this.escapeHtml(k)}:</span><span>${this.escapeHtml(props[k])}</span></div>`
            ).join('');
        } else {
            html += `<div class="props-placeholder">无其他属性</div>`;
        }
        return html;
    }

    /**
     * 右下角属性面板：展示搜索定位/悬浮到的节点或边属性
     */
    updatePropsPanel(type, model) {
        const body = this.shadowRoot.querySelector('#propsPanelBody');
        if (body) {
            body.innerHTML = this.buildPropsHtml(type, model);
        }
        const panel = this.shadowRoot.querySelector('#propsPanel');
        if (panel && panel.classList.contains('collapsed')) {
            panel.classList.remove('collapsed');
            const mark = this.shadowRoot.querySelector('#propsToggleMark');
            if (mark) mark.textContent = '−';
        }
    }

    resetPropsPanel() {
        const body = this.shadowRoot.querySelector('#propsPanelBody');
        if (body) {
            body.innerHTML = '<div class="props-placeholder">搜索定位或悬浮节点/边<br>查看属性</div>';
        }
    }

    showLoading(text) {
        const overlay = this.shadowRoot.querySelector('#loadingOverlay');
        if (!overlay) return;
        this.shadowRoot.querySelector('#loadingText').textContent = text;
        overlay.classList.remove('hidden');
    }

    hideLoading() {
        const overlay = this.shadowRoot.querySelector('#loadingOverlay');
        if (overlay) overlay.classList.add('hidden');
    }

    showMessage(message) {
        // 同步打控制台日志：toast 会自动消失，事后排查只能靠这里
        try { console.log('[知识图谱]', message); } catch (e) { /* ignore */ }
        if (window.CommonUtils && window.CommonUtils.showToast) {
            window.CommonUtils.showToast(message, 'error');
        } else {
            alert(message);
        }
    }

    escapeHtml(str) {
        if (str == null) return '';
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }
}

customElements.define('knowledge-graph-detail', KnowledgeGraphDetail);
