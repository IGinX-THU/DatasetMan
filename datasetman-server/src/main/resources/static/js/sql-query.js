/**
 * SQL 快捷查询
 * ribbon-bar 内联 SQL 输入框：输入 SQL（Ctrl+Enter 或点击“执行”）运行查询，
 * 结果不使用独立面板，而是交给“数据视图”下拉当前选择的视图组件展示：
 *   time_series    -> data-visualization（时序图表，{header, records} 注入）
 *   relational     -> database-table（关系表格，showWithData 注入）
 *   file_system    -> database-table（结果集以表格展示）
 *   key_value      -> key-value-viewer（键值对视图，showWithData 注入）
 *   semi_structured-> semi-structured-viewer（半结构化视图，showWithData 注入）
 * 输入留空时，联动左侧数据资源树：自动使用当前选中节点的路径作为查询路径。
 * 切换“数据视图”下拉时，若 SQL 结果正在展示，则自动用新视图组件重新渲染同一结果。
 */
(function () {
    'use strict';

    // 最近一次 SQL 查询结果（用于“数据视图”切换时重新路由展示）
    let lastResult = null; // { sql, data }
    // 当前展示 SQL 结果的组件 id；null 表示工作区没有在展示 SQL 结果
    let activeResultComponentId = null;

    // 获取左侧树当前选中节点的完整路径（联动入口）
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

    function isComponentVisible(el) {
        if (!el) return false;
        return el.hasAttribute('show') || el.style.display === 'block';
    }

    // 把查询结果适配为各视图组件统一消费的 {header, records} 结构
    function toTableData(data) {
        const columns = Array.isArray(data.columns) ? data.columns : [];
        const rows = Array.isArray(data.rows) ? data.rows : [];
        return {
            header: columns,
            records: rows.map((r) => {
                const obj = {};
                columns.forEach((c, i) => { obj[c] = Array.isArray(r) ? r[i] : null; });
                return obj;
            })
        };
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

    // 把 SQL 结果交给指定视图对应的组件展示（hideAllComponents 之后注入，不额外发请求）
    function routeSqlResult(mode, sql, data) {
        if (typeof window.hideAllComponents !== 'function') {
            console.error('window.hideAllComponents 函数未找到');
            return;
        }
        window.hideAllComponents();
        const tableData = toTableData(data);
        const componentId = componentIdForMode(mode);

        switch (componentId) {
            case 'dataVisualization': {
                // data-visualization 是动态组件：hideAllComponents 会把它从工作区移除，找不到时需重建（与 main.js showDataVisualization 一致）
                let viz = document.getElementById('dataVisualization');
                if (!viz) {
                    viz = document.createElement('data-visualization');
                    viz.id = 'dataVisualization';
                    const workspaceContent = document.querySelector('.workspace-content');
                    if (!workspaceContent) {
                        console.error('未找到工作区容器，无法创建数据可视化组件');
                        return;
                    }
                    workspaceContent.appendChild(viz);
                }
                // 组件的图表渲染依赖“已选测点”：把 SQL 结果的列名作为测点集合传入；
                // 首列适配为组件要求的 key（时间轴）列，其余列作为数值序列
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
                    console.error('未找到视图组件:', componentId);
                    return;
                }
                viewer.showWithData(sql, data);
                break;
            }
            case 'databaseTable':
            default: {
                const table = document.getElementById('databaseTable');
                if (!table) {
                    console.error('未找到视图组件: databaseTable');
                    return;
                }
                table.showWithData(sql, data);
                break;
            }
        }
        activeResultComponentId = componentId;
        // 标记工作区当前展示的是 SQL 查询数据；showComponent（左侧节点/菜单展示的唯一入口）
        // 会将其清除，保证“左侧是左侧、SQL 是 SQL”两套状态互不干扰
        if (window.sqlQueryState) {
            window.sqlQueryState._sqlActive = true;
        }
    }

    async function executeSQL() {
        const input = document.getElementById('sqlQueryInput');
        if (!input) return;

        let sql = (input.value || '').trim();
        if (!sql) {
            const path = getSelectedNodePath();
            if (!path) {
                showToast('请先输入 SQL，或在左侧数据资源树中选中一个节点', 'warning');
                return;
            }
            sql = `SELECT * FROM ${path}`;
        }

        // SQL 合法性校验与 SQL 脚本管理保持一致：统一由后端 CommonUtil.validateSql 负责
        // （仅允许 SELECT/SHOW、拦截危险关键字），校验失败时后端以字符串返回错误信息，此处直接展示

        const mode = (document.getElementById('modalitySwitch') || {}).value || 'relational';

        if (typeof window.showGlobalLoading === 'function') {
            window.showGlobalLoading('正在执行 SQL ...');
        }

        try {
            const url = window.AppConfig.getApiUrl('dataset', 'querysql');
            const qs = new URLSearchParams({ sql }).toString();
            const fullUrl = url + (url.includes('?') ? '&' : '?') + qs;
            const result = await window.AppConfig.request(fullUrl, { method: 'POST' });

            if (result && result.success && result.data && typeof result.data === 'object' && Array.isArray(result.data.columns)) {
                lastResult = { sql, data: result.data };
                routeSqlResult(mode, sql, result.data);
            } else if (typeof (result && result.data) === 'string' && result.data) {
                // 后端执行出错：data 是错误消息字符串（如 Parse Error）
                showToast(result.data, 'error');
            } else {
                // 空结果集：不弹提示，照常切换到对应视图，由视图组件展示“暂无数据”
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

        if (btn) btn.addEventListener('click', executeSQL);
        if (input) {
            // Ctrl+Enter 执行；普通回车保留换行
            input.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    executeSQL();
                }
            });
        }
        // 视图切换联动由 main.js 统一编排（见 window.sqlQueryState）：
        // SQL 结果正在展示时重路由本地结果、不调用接口；否则回退到左侧节点加载
    });

    // 暴露 SQL 结果状态给 main.js：切换“数据视图”时区分当前展示的是 SQL 结果还是左侧节点数据。
    // _sqlActive 由 routeSqlResult 置 true、由 showComponent 置 false——完全跟随“工作区最后一次
    // 展示的是谁”，不再依赖 DOM 可见性推断，左侧节点与 SQL 数据互不覆盖。
    window.sqlQueryState = {
        _sqlActive: false,
        // 工作区当前是否正在展示 SQL 查询结果
        isResultActive: function () {
            return this._sqlActive;
        },
        // 用指定视图重新渲染上一次 SQL 结果（纯本地路由，不发任何请求）
        reroute: function (mode) {
            if (!lastResult) return;
            routeSqlResult(mode, lastResult.sql, lastResult.data);
        },
        // 工作区切换为非 SQL 内容（左侧节点/菜单组件）时由 main.js 调用
        clear: function () {
            this._sqlActive = false;
        }
    };

    console.log('🔎 SQL 快捷查询已加载');
})();
