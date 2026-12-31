/**
 * SQL 快捷查询
 * ribbon-bar 内联 SQL 输入框 / 数据源管理页面 SQL 查询框：输入 SQL（Ctrl+Enter 或点击运行按钮）运行查询，
 * 结果不使用独立面板，而是交给“数据视图”下拉当前选择的视图组件展示：
 *   time_series    -> data-visualization（时序图表）
 *   relational     -> database-table（关系表格）
 *   file_system    -> file-system-browser（文件视图）
 *   key_value      -> key-value-viewer（键值对视图）
 *   semi_structured-> semi-structured-viewer（半结构化视图）
 * 只有「文件数据视图」对 SQL 结果做解析判断：
 *   能解析成文件数据 -> 交给文件视图正常渲染；
 *   解析不了 -> 把后端 printResult 当成「普通文本文件数据」(.txt) 交给同一个文件视图组件，
 *              复用它自带的文本预览（文件名、复制、下载），不额外做独立面板。
 * 其它视图一律按原行为把结果交给各自组件，不参与上述解析。
 * 输入留空时，联动左侧数据资源树：自动使用当前选中节点的路径作为查询路径。
 * 切换“数据视图”下拉时，若 SQL 结果正在展示，则自动用新视图组件重新渲染同一结果。
 */
(function () {
    'use strict';

    // 最近一次 SQL 查询结果（用于“数据视图”切换时重新路由展示）
    let lastResult = null; // { sql, data }

    function getSelectedNodePath() {
        const node = document.querySelector('#dataSourceTree .tree-node.active');
        if (!node) return null;
        return node.getAttribute('data-full-path') || node.getAttribute('data-dataset-name') || null;
    }

    function showToast(message, type) {
        if (window.CommonUtils && window.CommonUtils.showToast) {
            window.CommonUtils.showToast(message, type || 'error');
        } else {
            console.error(message);
        }
    }

    function componentIdForMode(mode) {
        switch (mode) {
            case 'time_series': return 'dataVisualization';
            case 'key_value': return 'keyValueViewer';
            case 'semi_structured': return 'semiStructuredViewer';
            case 'file_system': return 'fileSystemBrowser';
            case 'relational':
            default: return 'databaseTable';
        }
    }

    // 仅「文件数据视图」使用：判断该 SQL 结果能否被文件视图解析成文件数据。
    // 与 file-system-browser.renderQueryResult 同源：至少一个非 key 列，且首行该列值
    // 是合法 Base64（文件二进制数据）。否则文件视图只会显示“不支持预览”占位，
    // 此时改走下面的普通文本文件数据。
    function canFileViewParse(data) {
        if (!data || data.parseable === false) return false;
        const columns = Array.isArray(data.columns) ? data.columns : [];
        const rows = Array.isArray(data.rows) ? data.rows : [];
        if (!columns.length || !rows.length) return false;
        const idx = columns.findIndex((c) => c !== 'key');
        if (idx < 0) return false;
        const raw = rows[0] && rows[0][idx];
        if (raw == null || raw === '') return false;
        // 只做形态校验，不真正 atob 解码：文件二进制可能很大，完整解码会分配巨大字符串
        const s = String(raw);
        if (s.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(s)) return false;
        return true;
    }

    // 大结果集的 getResultInString 可达数百 MB，直接塞进 DOM 会撑爆页面，
    // 作为普通文本文件内容展示时限制长度并给出截断说明。
    const MAX_PRINT_CHARS = 256 * 1024;

    function utf8ToBase64(text) {
        const bytes = new TextEncoder().encode(text);
        let binary = '';
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        }
        return btoa(binary);
    }

    // 把 IGinX 原始文本输出包装成「普通文本文件数据」：
    // 结构与真实文件查询结果一致（{columns, rows}），列名以 \txt 结尾，
    // 文件视图会按 .txt 文本文件走自身的文本预览渲染。
    function buildTextFileData(data) {
        const full = (data && data.printResult) || '';
        let text = full;
        if (full.length > MAX_PRINT_CHARS) {
            text = full.slice(0, MAX_PRINT_CHARS)
                + '\n\n... [原始输出过大，已截断：仅显示前 ' + MAX_PRINT_CHARS
                + ' 字符，共 ' + full.length + ' 字符] ...\n';
        }
        if (!text) text = '(该语句无原始文本输出)';
        return {
            columns: ['key', 'query_result\\txt'],
            rows: [[0, utf8ToBase64(text)]]
        };
    }

    // 把 SQL 结果交给指定视图对应的组件展示（hideAllComponents 之后注入，不额外发请求）
    function routeSqlResult(mode, sql, data) {
        if (typeof window.hideAllComponents !== 'function') {
            console.error('window.hideAllComponents 函数未找到');
            return;
        }
        const fileMode = mode === 'file_system';
        window.hideAllComponents();
        const componentId = componentIdForMode(mode);

        switch (componentId) {
            case 'dataVisualization': {
                // data-visualization 是动态组件：hideAllComponents 会把它从工作区移除，找不到时需重建
                let viz = document.getElementById('dataVisualization');
                if (!viz) {
                    viz = document.createElement('data-visualization');
                    viz.id = 'dataVisualization';
                    const workspaceContent = document.querySelector('.workspace-content');
                    if (!workspaceContent) {
                        showToast('工作区容器不可用', 'error');
                        return;
                    }
                    workspaceContent.appendChild(viz);
                }
                const columns = Array.isArray(data.columns) ? data.columns : [];
                const rows = Array.isArray(data.rows) ? data.rows : [];
                const seriesColumns = columns.slice(1);
                const header = ['key', ...seriesColumns];
                const records = rows.map((r) => {
                    const obj = { key: Array.isArray(r) ? r[0] : null };
                    seriesColumns.forEach((c, i) => { obj[c] = Array.isArray(r) ? r[i + 1] : null; });
                    return obj;
                });
                viz.show(sql, seriesColumns, { header, records });
                break;
            }
            case 'keyValueViewer':
            case 'semiStructuredViewer':
            case 'fileSystemBrowser': {
                const viewer = document.getElementById(componentId);
                if (!viewer) {
                    showToast('当前视图组件不可用', 'error');
                    return;
                }
                if (fileMode) {
                    // 只有文件数据视图做结果解析：解析不了就把 print 原文当成普通文本文件数据，
                    // 仍交给文件视图组件自己显示（文本预览），不做独立面板
                    viewer.showWithData(sql, canFileViewParse(data) ? data : buildTextFileData(data));
                } else {
                    viewer.showWithData(sql, data);
                }
                break;
            }
            case 'databaseTable':
            default: {
                const table = document.getElementById('databaseTable');
                if (!table) {
                    showToast('当前视图组件不可用', 'error');
                    return;
                }
                table.showWithData(sql, data);
                break;
            }
        }
        // 标记工作区当前展示的是 SQL 查询数据；showComponent（左侧节点/菜单展示的唯一入口）
        // 会将其清除，保证“左侧是左侧、SQL 是 SQL”两套状态互不干扰
        if (window.sqlQueryState) {
            window.sqlQueryState._sqlActive = true;
        }
    }

    // ribbon 与数据源管理页面两处入口保持输入内容与视图选项同步
    function syncSqlInputs(sql) {
        const sidebarInput = document.getElementById('sqlQueryInput');
        if (sidebarInput) sidebarInput.value = sql;
        const dsInput = document.querySelector('data-source-list')?.shadowRoot?.querySelector('#dsSqlQueryInput');
        if (dsInput) dsInput.value = sql;
    }

    function syncModeSelects(mode) {
        const sidebarMode = document.getElementById('modalitySwitch');
        if (sidebarMode) sidebarMode.value = mode;
        const dsMode = document.querySelector('data-source-list')?.shadowRoot?.querySelector('#dsModalitySwitch');
        if (dsMode) dsMode.value = mode;
    }

    async function executeSQL(options) {
        const opts = (options && 'sql' in options) ? options : {};
        const input = document.getElementById('sqlQueryInput');
        if (!input && !('sql' in opts)) return;

        let sql = (opts.sql != null ? String(opts.sql) : (input.value || '')).trim();
        if (!sql) {
            const path = getSelectedNodePath();
            if (!path) {
                showToast('请先输入 SQL，或在左侧数据资源树中选中一个节点', 'warning');
                return;
            }
            sql = `SELECT * FROM ${path}`;
        }
        syncSqlInputs(sql);
        // 通知数据源管理页面记录本次查询历史（ribbons 与本页入口均会触发）
        window.dispatchEvent(new CustomEvent('data-sql-executed', { detail: { sql } }));

        // 与 index.html 中 modalitySwitch 的默认选中项保持一致（文件数据视图）
        const mode = opts.mode || (document.getElementById('modalitySwitch') || {}).value || 'file_system';
        syncModeSelects(mode);

        if (typeof window.showGlobalLoading === 'function') {
            window.showGlobalLoading('正在执行 SQL ...');
        }

        try {
            const url = window.AppConfig.getApiUrl('data', 'querysql');
            const qs = new URLSearchParams({ sql }).toString();
            const fullUrl = url + (url.includes('?') ? '&' : '?') + qs;
            const result = await window.AppConfig.request(fullUrl, { method: 'POST' });
            const d = result && result.data;

            if (d && typeof d === 'object') {
                // 统一交给当前视图渲染；只有「文件数据视图」会在解析不了时把结果当普通文本文件展示
                lastResult = { sql, data: d };
                routeSqlResult(mode, sql, d);
                if (d.parseErrorMsg) showToast('SQL 解析失败', 'error');
            } else if (typeof d === 'string' && d) {
                // 后端执行出错：data 是错误消息字符串（如校验失败信息）
                showToast(d, 'error');
            } else {
                const emptyData = { columns: [], rows: [], truncated: false };
                lastResult = { sql, data: emptyData };
                routeSqlResult(mode, sql, emptyData);
            }
        } catch (error) {
            console.error('SQL 执行失败:', error);
            showToast(error.message || '网络错误', 'error');
        } finally {
            if (typeof window.hideGlobalLoading === 'function') {
                window.hideGlobalLoading();
            }
        }
    }

    document.addEventListener('DOMContentLoaded', () => {
        const input = document.getElementById('sqlQueryInput');
        const btn = document.getElementById('btn-sql-execute');

        if (btn) btn.addEventListener('click', () => executeSQL());
        if (input) {
            // Ctrl+Enter 执行；普通回车保留换行
            input.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    executeSQL();
                }
            });
        }
        // 视图切换联动由 main.js 统一编排（见 window.sqlQueryState）
    });

    window.sqlQueryState = {
        _sqlActive: false,
        isResultActive: function () {
            return this._sqlActive;
        },
        // 数据源管理页面 SQL 查询栏入口
        execute: executeSQL,
        setMode: syncModeSelects,
        // 用指定视图重新渲染上一次 SQL 结果（纯本地路由，不发任何请求）：
        // 只有文件数据视图会做结果解析，其它视图按原样展示
        reroute: function (mode) {
            if (!lastResult) return;
            routeSqlResult(mode, lastResult.sql, lastResult.data);
        },
        clear: function () {
            this._sqlActive = false;
        }
    };

    console.log('🔎 SQL 快捷查询已加载');
})();
