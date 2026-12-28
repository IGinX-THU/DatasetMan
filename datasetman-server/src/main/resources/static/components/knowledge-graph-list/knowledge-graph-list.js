/**
 * 知识图谱列表与查询入口页（主工作区，沿用系统原生样式）
 *
 * 与右侧知识图谱栏、图谱详情共用同一套交互与视觉：
 * 顶部直接写 SQL（由 SQL 中的 knowledge_graphs.<图谱名>.nodes/edges 决定目标图谱）；
 * 下方表格列出图谱名称、规模、上传时填写的描述信息，点击「打开详情」进入既有详情页执行与渲染。
 */
class KnowledgeGraphList extends HTMLElement {
    static get HISTORY_KEY() { return 'kg_entry_history_v1'; }

    constructor() {
        super();
        this.graphs = [];
        this.page = 1;
        this.pageSize = 10;
        this.total = 0;
        this.filter = '';
        this.queryHistory = this.loadStore(KnowledgeGraphList.HISTORY_KEY);
        this.historyCursor = -1;
    }

    connectedCallback() {
        this.render();
        this.bind();
    }

    show() {
        this.removeAttribute('hidden');
        this.style.display = 'block';
        this.style.width = '100%';
        this.style.minWidth = '100%';
        if (window.desktopShell && typeof window.desktopShell.switchSidebarPanel === 'function') {
            window.desktopShell.switchSidebarPanel('right', 'knowledge');
        }
        // 右侧知识图谱树已在初始化时加载，这里只刷新本页列表，避免重复 query/count
        this.loadGraphs();
    }

    hide() {
        this.style.display = 'none';
        this.setAttribute('hidden', '');
    }

    loadStore(key) {
        try { const v = JSON.parse(localStorage.getItem(key) || 'null'); return Array.isArray(v) ? v : []; }
        catch (e) { return []; }
    }

    saveStore(key, arr) {
        try { localStorage.setItem(key, JSON.stringify(arr.slice(0, 50))); } catch (e) { /* 忽略 */ }
    }

    render() {
        this.innerHTML = `
            <link rel="stylesheet" href="./components/common-pagination/common-pagination.css">
            <style>
                .kg-list-layout { display:flex; flex-direction:column; width:100%; height:100%; background:#f5f7fa; }
                .kg-list-layout .kg-head {
                    padding:8px 20px; background:#fff; border-bottom:1px solid #e2e6ef;
                    display:flex; align-items:center; gap:12px; flex-shrink:0;
                }
                .kg-list-layout .kg-title { font-size:14px; font-weight:600; color:#1f2329; }
                .kg-list-layout .kg-title small { font-size:11px; color:#8a94a6; font-weight:400; margin-left:8px; }
                .kg-list-layout .kg-spacer { flex:1; }
                .kg-list-layout .kg-query {
                    display:flex; align-items:center; gap:8px; padding:8px 20px;
                    background:#f8fafc; border-bottom:1px solid #e8ecf3; flex-shrink:0;
                }
                .kg-list-layout .kg-query textarea {
                    flex:1; min-width:0; height:76px; min-height:56px; resize:vertical;
                    border:1px solid #d1d5db; border-radius:4px; padding:8px 10px;
                    font-family:Consolas, Monaco, 'Courier New', monospace; font-size:12px;
                    line-height:18px; color:#1f2329; outline:none; white-space:pre-wrap;
                }
                .kg-list-layout .kg-query textarea:focus { border-color:#4c89ff; }
                .kg-list-layout .kg-select {
                    height:34px; border:1px solid #d1d5db; border-radius:4px;
                    font-size:12px; color:#1f2329; background:#fff; padding:0 6px;
                }
                .kg-list-layout .kg-meta {
                    font-size:11px; color:#6b7280; white-space:nowrap;
                    max-width:220px; overflow:hidden; text-overflow:ellipsis;
                }
                .kg-list-layout .kg-meta.ok { color:#16a34a; }
                .kg-list-layout .kg-meta.err { color:#e8684a; }
                .kg-list-layout .kg-card {
                    flex:1; margin:14px 20px; background:#fff;
                    border:1px solid #e8ecf3; border-radius:4px;
                    display:flex; flex-direction:column; min-height:0; overflow:hidden;
                }
                .kg-list-layout .kg-card-bar {
                    padding:10px 14px; border-bottom:1px solid #e8ecf3;
                    display:flex; align-items:center; gap:8px;
                }
                .kg-list-layout .kg-card-bar input {
                    height:30px; padding:0 9px; border:1px solid #d1d5db;
                    border-radius:4px; font-size:12px; outline:none;
                }
                .kg-list-layout .kg-card-bar input:focus { border-color:#4c89ff; }
                .kg-list-layout .kg-table-wrap { flex:1; overflow:auto; }
                .kg-list-layout .kg-card > common-pagination { flex-shrink:0; }
                .kg-list-layout .kg-desc {
                    display:block; max-width:420px; overflow:hidden;
                    text-overflow:ellipsis; white-space:nowrap; color:#4b5563;
                }
                .kg-list-layout .kg-desc.empty { color:#9aa4b2; }
                .kg-list-layout .kg-action { color:#4c89ff; cursor:pointer; }
                .kg-list-layout .kg-action:hover { text-decoration:underline; }
                .kg-list-layout .kg-empty { padding:40px; text-align:center; color:#8a94a6; font-size:12px; }
            </style>
            <div class="kg-list-layout">
                <div class="kg-head">
                    <span class="kg-title">知识图谱<small>列表与查询入口</small></span>
                    <span class="kg-spacer"></span>
                </div>
                <div class="kg-query">
                    <textarea id="quickSql" rows="3" spellcheck="false" placeholder="SELECT * FROM knowledge_graphs.图谱名.nodes WHERE label = 'plm_master' LIMIT 2000;"></textarea>
                    <select class="kg-select" id="queryMode" title="结果呈现方式">
                        <option value="graph">出图</option>
                        <option value="table">表格</option>
                    </select>
                    <button type="button" class="toolbar-btn blue" id="quickRunBtn">运行</button>
                    <span class="kg-meta" id="queryMsg"></span>
                </div>
                <div class="kg-card">
                    <div class="kg-card-bar">
                        <input type="text" id="searchInput" placeholder="搜索图谱名称..." style="width:200px" />
                        <button type="button" class="toolbar-btn" id="refreshBtn">刷新</button>
                        <button type="button" class="toolbar-btn" id="sidebarBtn">右侧图谱栏</button>
                        <span class="kg-spacer"></span>
                        <button type="button" class="toolbar-btn green" id="buildBtn">构建图谱</button>
                    </div>
                    <div class="kg-table-wrap">
                        <table class="data-table">
                            <thead>
                                <tr>
                                    <th>图谱名称</th>
                                    <th>节点数</th>
                                    <th>关系数</th>
                                    <th>描述</th>
                                    <th>操作</th>
                                </tr>
                            </thead>
                            <tbody id="tableBody"></tbody>
                        </table>
                    </div>
                    <common-pagination id="kgPagination"></common-pagination>
                </div>
            </div>
        `;
    }

    $(id) { return this.querySelector('#' + id); }

    bind() {
        const $ = (id) => this.$(id);
        $('searchInput').addEventListener('input', () => {
            clearTimeout(this._searchTimer);
            this._searchTimer = setTimeout(() => this.loadGraphs(true), 250);
        });
        $('refreshBtn').addEventListener('click', () => this.loadGraphs(true));
        // 与其他列表页共用 common-pagination 分页组件
        const pagination = $('kgPagination');
        if (pagination) {
            pagination.addEventListener('pagination-change', (event) => {
                const { currentPage, pageSize } = event.detail;
                this.page = currentPage;
                this.pageSize = pageSize;
                this.loadGraphs(false);
            });
        }
        $('buildBtn').addEventListener('click', () => window.showComponent('knowledgeGraphUpload'));
        $('sidebarBtn').addEventListener('click', () => {
            if (window.desktopShell && typeof window.desktopShell.switchSidebarPanel === 'function') {
                window.desktopShell.switchSidebarPanel('right', 'knowledge');
            }
            if (window.loadKnowledgeGraphTree) window.loadKnowledgeGraphTree();
        });
        $('quickRunBtn').addEventListener('click', () => this.runQuickQuery());
        $('quickSql').addEventListener('keydown', (e) => {
            const editor = $('quickSql');
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                this.runQuickQuery();
            } else if (e.key === 'ArrowUp' && !editor.value.includes('\n') && this.historyCursor < this.queryHistory.length - 1) {
                e.preventDefault();
                editor.value = this.queryHistory[++this.historyCursor];
            } else if (e.key === 'ArrowDown' && this.historyCursor >= 0) {
                e.preventDefault();
                this.historyCursor--;
                editor.value = this.historyCursor >= 0 ? this.queryHistory[this.historyCursor] : '';
            }
        });
    }

    async loadGraphs(reset = false) {
        if (reset) {
            this.page = 1;
            this.filter = (this.$('searchInput').value || '').trim();
        }
        try {
            const res = await window.AppConfig.post('knowledgeGraph', 'query', {
                pageNum: this.page,
                pageSize: this.pageSize,
                name: this.filter || null
            });
            if (!(res.success || res.code === 200) || !Array.isArray(res.data)) {
                throw new Error(res.message || '加载图谱列表失败');
            }
            this.graphs = res.data;
            if (this.page === 1) {
                try {
                    const countRes = await window.AppConfig.post('knowledgeGraph', 'count', { name: this.filter || null });
                    if (countRes.code === 200 && countRes.data != null) {
                        this.total = Number(countRes.data) || 0;
                    }
                } catch (ignore) { this.total = this.graphs.length; }
            }
            this.updatePagination();
            this.renderTable();
        } catch (e) {
            this.$('tableBody').innerHTML = `<tr><td colspan="5" class="kg-empty">加载图谱列表失败: ${this.esc(e.message)}</td></tr>`;
        }
    }

    updatePagination() {
        const pagination = this.$('kgPagination');
        if (!pagination) return;
        pagination.setAttribute('current-page', String(this.page));
        pagination.setAttribute('page-size', String(this.pageSize));
        pagination.setAttribute('total-records', String(this.total));
        if (typeof pagination.setPagination === 'function') {
            pagination.setPagination(this.page, this.pageSize, this.total);
        }
        // common-pagination 异步加载模板，模板就绪后再同步一次显示
        if (!pagination.shadowRoot?.querySelector('.page-numbers')) {
            setTimeout(() => {
                if (this.isConnected && typeof pagination.setPagination === 'function') {
                    pagination.setPagination(this.page, this.pageSize, this.total);
                }
            }, 120);
        }
    }

    renderTable() {
        const list = this.graphs;
        const body = this.$('tableBody');
        if (!list.length) {
            body.innerHTML = `<tr><td colspan="5" class="kg-empty">${this.filter ? '没有匹配的图谱' : '暂无知识图谱，请点击「构建图谱」导入'}</td></tr>`;
            return;
        }
        body.innerHTML = list.map(g => {
            const desc = (g.description || '').trim();
            return `<tr data-name="${this.esc(g.name)}">
                <td>${this.esc(g.name)}</td>
                <td>${Number(g.nodeCount || 0).toLocaleString()}</td>
                <td>${Number(g.edgeCount || 0).toLocaleString()}</td>
                <td><span class="kg-desc${desc ? '' : ' empty'}" title="${this.esc(desc)}">${desc ? this.esc(desc) : '—'}</span></td>
                <td><span class="kg-action" data-act="detail">打开详情</span></td>
            </tr>`;
        }).join('');
        body.querySelectorAll('tr[data-name]').forEach(tr => {
            const name = tr.dataset.name;
            tr.addEventListener('click', (e) => {
                if (e.target.closest('[data-act="detail"]')) {
                    this.openDetail(name, `SELECT * FROM knowledge_graphs.${name}.nodes LIMIT 2000;`, 'graph');
                } else {
                    if (window.syncKnowledgeGraphTree) window.syncKnowledgeGraphTree(name);
                }
            });
        });
    }

    setMsg(text, ok) {
        const el = this.$('queryMsg');
        el.textContent = text;
        el.title = text;
        el.className = 'kg-meta ' + (ok ? 'ok' : 'err');
    }

    /** 从 SQL 表路径解析目标图谱，不受任何下拉框限制 */
    parseGraphFromSql(q) {
        const m = /knowledge_graphs\.([0-9A-Za-z_\-\u4e00-\u9fa5]+)\.(?:nodes|edges)\b/i.exec(q || '');
        return m ? m[1] : null;
    }

    /** 与右侧栏点击一致：直接打开既有详情页并加载抽样，只预填 SQL，不自动执行 */
    openDetail(name, sql, mode) {
        if (!name) return;
        window.showComponent('knowledgeGraphDetail', { name });
        const detail = document.getElementById('knowledgeGraphDetail');
        if (!detail) return;
        if (sql && typeof detail.setQuerySql === 'function') detail.setQuerySql(sql);
        if (mode && typeof detail.setQueryMode === 'function') detail.setQueryMode(mode);
    }

    /** 列表页 SQL 入口：跳过初始抽样，填充并执行 SQL，复用详情页出图/表格渲染 */
    openQuery(name, sql, mode) {
        if (!name) { this.setMsg('请在 SQL 中写明 knowledge_graphs.图谱名.nodes 或 .edges', false); return; }
        this.queryHistory = [sql, ...this.queryHistory.filter(s => s !== sql)].slice(0, 50);
        this.saveStore(KnowledgeGraphList.HISTORY_KEY, this.queryHistory);
        this.historyCursor = -1;
        if (window.syncKnowledgeGraphTree) window.syncKnowledgeGraphTree(name);
        window.showComponent('knowledgeGraphDetail', { name, skipInitialSample: true });
        setTimeout(() => {
            const detail = document.getElementById('knowledgeGraphDetail');
            if (!detail) return;
            if (typeof detail.setQuerySql === 'function') detail.setQuerySql(sql);
            if (mode && typeof detail.setQueryMode === 'function') detail.setQueryMode(mode);
            if (typeof detail.focusQuery === 'function') detail.focusQuery();
            if (typeof detail.runGraphQuery === 'function') detail.runGraphQuery();
        }, 120);
    }

    runQuickQuery() {
        const sql = (this.$('quickSql').value || '').trim();
        if (!sql) { this.setMsg('请输入 SQL 查询语句', false); return; }
        const target = this.parseGraphFromSql(sql);
        if (!target) { this.setMsg('请在 SQL 中写明 knowledge_graphs.图谱名.nodes 或 .edges', false); return; }
        this.openQuery(target, sql, this.$('queryMode').value);
    }

    esc(v) {
        return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }
}

customElements.define('knowledge-graph-list', KnowledgeGraphList);
