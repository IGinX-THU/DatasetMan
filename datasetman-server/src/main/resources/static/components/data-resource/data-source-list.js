class DataSourceList extends HTMLElement {
    static get HISTORY_KEY() { return 'ds_entry_history_v1'; }
    static get SAVED_KEY() { return 'ds_entry_saved_v1'; }

    constructor() {
        super();
        this.attachShadow({ mode: 'open' });
        this.dataSources = [];
        this.currentPage = 1;
        this.pageSize = 10;
        this.queryHistory = this.loadStore(DataSourceList.HISTORY_KEY);
        this.savedQueries = this.loadStore(DataSourceList.SAVED_KEY);
        this.historyCursor = -1;
        // 记录从本页或 ribbon 执行的 SQL（sql-query.js 发出 data-sql-executed 事件）
        window.addEventListener('data-sql-executed', (e) => this.recordHistory(e.detail?.sql));
    }

    loadStore(key) {
        try { const v = JSON.parse(localStorage.getItem(key) || 'null'); return Array.isArray(v) ? v : []; }
        catch (e) { return []; }
    }

    saveStore(key, arr) {
        try { localStorage.setItem(key, JSON.stringify(arr.slice(0, 50))); } catch (e) { /* 忽略 */ }
    }

    esc(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    recordHistory(sql) {
        if (!sql) return;
        this.queryHistory = [sql, ...this.queryHistory.filter(s => s !== sql)].slice(0, 50);
        this.saveStore(DataSourceList.HISTORY_KEY, this.queryHistory);
        this.historyCursor = -1;
    }

    connectedCallback() {
        this.style.display = 'none'; // 默认隐藏
        
        this.shadowRoot.innerHTML = `
            <link rel="stylesheet" href="./components/data-resource/data-source-list.css">
            <link rel="stylesheet" href="./components/common-pagination/common-pagination.css">
        `;
        
        // 加载HTML内容
        fetch('./components/data-resource/data-source-list.html')
            .then(response => response.text())
            .then(html => {
                this.shadowRoot.innerHTML += html;
                this.initEventListeners();
                // 不在初始化时加载数据，只在显示时加载
            });
    }

    initEventListeners() {
        // 工具栏按钮
        const addDataSourceBtn = this.shadowRoot.querySelector('#addDataSourceBtn');
        const refreshBtn = this.shadowRoot.querySelector('#refreshBtn');

        if (addDataSourceBtn) {
            addDataSourceBtn.addEventListener('click', () => {
                // 显示注册异构数据源弹窗
                this.showRegisterDialog();
            });
        }

        if (refreshBtn) {
            refreshBtn.addEventListener('click', () => {
                this.loadDataSources();
            });
        }

        // SQL 查询栏：与 ribbon SQL 输入共用 sql-query.js 执行链路
        const sqlInput = this.shadowRoot.querySelector('#dsSqlQueryInput');
        const sqlBtn = this.shadowRoot.querySelector('#dsSqlExecuteBtn');
        const modalitySelect = this.shadowRoot.querySelector('#dsModalitySwitch');
        const runSql = () => {
            if (window.sqlQueryState && typeof window.sqlQueryState.execute === 'function') {
                window.sqlQueryState.execute({
                    sql: (sqlInput?.value || ''),
                    mode: modalitySelect?.value
                });
            }
        };
        if (sqlBtn) sqlBtn.addEventListener('click', runSql);
        if (sqlInput) {
            sqlInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    runSql();
                } else if (e.key === 'ArrowUp' && !sqlInput.value.includes('\n') && this.historyCursor < this.queryHistory.length - 1) {
                    e.preventDefault();
                    sqlInput.value = this.queryHistory[++this.historyCursor];
                } else if (e.key === 'ArrowDown' && this.historyCursor >= 0) {
                    e.preventDefault();
                    this.historyCursor--;
                    sqlInput.value = this.historyCursor >= 0 ? this.queryHistory[this.historyCursor] : '';
                }
            });
        }
        if (modalitySelect) {
            modalitySelect.addEventListener('change', () => {
                if (typeof window.handleDataViewModeChange === 'function') {
                    window.handleDataViewModeChange(modalitySelect.value);
                }
            });
        }
        // 查询历史 / 收藏菜单（与知识图谱查询页同款交互）
        const menuBtn = this.shadowRoot.querySelector('#queryMenuBtn');
        if (menuBtn) {
            menuBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                const pop = this.shadowRoot.querySelector('#queryMenuPop');
                if (!pop) return;
                const open = pop.classList.toggle('open');
                if (open) this.renderQueryMenu();
            });
        }
        if (!this._menuDocBound) {
            this._menuDocBound = true;
            document.addEventListener('click', () => {
                this.shadowRoot.querySelector('#queryMenuPop')?.classList.remove('open');
            });
        }
    }

    /** 渲染历史/收藏弹层：点击条目回填查询框（不自动执行），支持清空历史与收藏当前 SQL */
    renderQueryMenu() {
        const pop = this.shadowRoot.querySelector('#queryMenuPop');
        if (!pop) return;
        const esc = (s) => this.esc(String(s == null ? '' : s).replace(/\s+/g, ' '));
        const hist = this.queryHistory.slice(0, 12).map((s, i) =>
            `<div class="ds-menu-item" data-h="${i}" title="${esc(s)}">${esc(s)}</div>`).join('')
            || '<div class="ds-menu-empty">暂无历史（运行过的查询会自动记录）</div>';
        const saved = this.savedQueries.slice(0, 12).map((s, i) =>
            `<div class="ds-menu-item" data-s="${i}" title="${esc(s)}">`
            + `<span class="ds-menu-sql">★ ${esc(s)}</span>`
            + `<button type="button" class="ds-menu-del" data-unsave="${i}" title="取消收藏">×</button></div>`).join('')
            || '<div class="ds-menu-empty">暂无收藏（可收藏当前输入的 SQL）</div>';
        pop.innerHTML = '<div class="ds-menu-head"><span>查询历史</span><button type="button" class="ds-menu-btn" data-clear="h">清空</button></div>'
            + hist
            + '<div class="ds-menu-head"><span>收藏查询</span><span class="ds-menu-head-actions">'
            + '<button type="button" class="ds-menu-btn" data-save="1">☆ 收藏当前 SQL</button>'
            + '<button type="button" class="ds-menu-btn" data-clear="s">清空</button></span></div>'
            + saved;
        pop.querySelectorAll('[data-h]').forEach(el => el.addEventListener('click', (e) => {
            e.stopPropagation();
            const editor = this.shadowRoot.querySelector('#dsSqlQueryInput');
            if (editor) { editor.value = this.queryHistory[Number(el.dataset.h)]; editor.focus(); }
            pop.classList.remove('open');
        }));
        pop.querySelectorAll('[data-s]').forEach(el => el.addEventListener('click', (e) => {
            e.stopPropagation();
            const editor = this.shadowRoot.querySelector('#dsSqlQueryInput');
            if (editor) { editor.value = this.savedQueries[Number(el.dataset.s)]; editor.focus(); }
            pop.classList.remove('open');
        }));
        pop.querySelectorAll('[data-unsave]').forEach(el => el.addEventListener('click', (e) => {
            e.stopPropagation();
            this.savedQueries.splice(Number(el.dataset.unsave), 1);
            this.saveStore(DataSourceList.SAVED_KEY, this.savedQueries);
            this.renderQueryMenu();
        }));
        pop.querySelector('[data-clear="h"]')?.addEventListener('click', (e) => {
            e.stopPropagation();
            this.queryHistory = [];
            this.saveStore(DataSourceList.HISTORY_KEY, []);
            this.historyCursor = -1;
            this.renderQueryMenu();
        });
        pop.querySelector('[data-clear="s"]')?.addEventListener('click', (e) => {
            e.stopPropagation();
            this.savedQueries = [];
            this.saveStore(DataSourceList.SAVED_KEY, []);
            this.renderQueryMenu();
        });
        pop.querySelector('[data-save="1"]')?.addEventListener('click', (e) => {
            e.stopPropagation();
            const editor = this.shadowRoot.querySelector('#dsSqlQueryInput');
            const sql = (editor?.value || '').trim();
            if (!sql) { window.showToast?.('请先在查询框输入要收藏的 SQL', 'warning'); return; }
            if (!this.savedQueries.includes(sql)) {
                this.savedQueries.unshift(sql);
                this.saveStore(DataSourceList.SAVED_KEY, this.savedQueries);
            }
            this.renderQueryMenu();
        });
    }

    async loadDataSources() {
        try {
            // 显示全局loading
            if (window.showGlobalLoading) {
                window.showGlobalLoading('正在加载数据源...');
            }

            // 使用新的API配置
            const result = await window.AppConfig.get('datasource', 'list');
            
            if (result.success && result.data) {
                this.dataSources = result.data;
            } else {
                console.error('获取数据源列表失败:', result.message);
                this.dataSources = [];
            }
        } catch (error) {
            console.error('获取数据源列表异常:', error);
            this.dataSources = [];
        } finally {
            // 隐藏全局loading
            if (window.hideGlobalLoading) {
                window.hideGlobalLoading();
            }
        }

        this.renderTable();
    }

    getMockDataSources() {
        // 模拟数据，与左侧数据源树结构一致
        return [
            {
                id: 1,
                name: 'root.IoTDB',
                type: 'IoTDB',
                host: '192.168.1.100',
                port: 6667,
                username: 'root',
                status: 'connected',
                registerTime: '2024-01-15 10:30:00',
                updateTime: '2024-01-20 14:25:00'
            },
            {
                id: 2,
                name: 'root.test',
                type: 'IoTDB',
                host: '127.0.0.1',
                port: 6667,
                username: 'root',
                status: 'disconnected',
                registerTime: '2024-01-10 09:15:00',
                updateTime: '2024-01-18 16:40:00'
            },
            {
                id: 3,
                name: 'root.mysql_db',
                type: 'MySQL',
                host: '192.168.1.200',
                port: 3306,
                username: 'admin',
                status: 'connected',
                registerTime: '2024-01-08 11:20:00',
                updateTime: '2024-01-19 09:30:00'
            }
        ];
    }

    renderTable() {
        const tbody = this.shadowRoot.querySelector('#tableBody');
        if (!tbody) return;

        // 清除之前的事件监听器
        const newTbody = tbody.cloneNode(true);
        tbody.parentNode.replaceChild(newTbody, tbody);

        const start = (this.currentPage - 1) * this.pageSize;
        const end = start + this.pageSize;
        const pageData = this.dataSources.slice(start, end);

        if (pageData.length === 0) {
            newTbody.innerHTML = `
                <tr>
                    <td colspan="8" style="text-align: center; padding: 40px; color: var(--text-secondary);">
                        暂无数据源
                    </td>
                </tr>
            `;
            return;
        }

        newTbody.innerHTML = pageData.map(dataSource => `
            <tr data-id="${dataSource.id}">
                <td>${dataSource.id}</td>
                <td>${dataSource.ip || '-'}</td>
                <td>${dataSource.port}</td>
                <td>${this.getTypeText(dataSource.type)}</td>
                <td>${dataSource.schemaPrefix || '-'}</td>
                <td>${dataSource.dataPrefix || '-'}</td>
                <td>${this.getModalityText(dataSource.dataModality)}</td>
                <td>
                    <button class="action-btn edit" title="编辑数据模态" data-id="${dataSource.id}">编辑</button>
                    <button class="action-btn delete" title="移除" data-id="${dataSource.id}">卸载</button>
                </td>
            </tr>
        `).join('');

        // 添加事件委托
        newTbody.addEventListener('click', (e) => {
            console.log('Click event on tbody:', e.target);
            if (e.target.classList.contains('delete')) {
                console.log('Delete button clicked, id:', e.target.getAttribute('data-id'));
                const id = parseInt(e.target.getAttribute('data-id'));
                this.removeDataSource(id);
            } else if (e.target.classList.contains('edit')) {
                const id = parseInt(e.target.getAttribute('data-id'));
                this.editModality(id);
            }
        });
    }

    /** 编辑数据模态（保存到数据源档案，与注册时的数据模态同源） */
    editModality(id) {
        const dataSource = this.dataSources.find(ds => ds.id === id);
        if (!dataSource) return;

        const tablePrefix = this.getTablePrefix(dataSource);
        const dialog = document.createElement('div');
        dialog.innerHTML = `
            <div style="
                position: fixed;
                top: 0;
                left: 0;
                width: 100%;
                height: 100%;
                background: rgba(0, 0, 0, 0.5);
                display: flex;
                align-items: center;
                justify-content: center;
                z-index: 2000;
            ">
                <div class="dialog-content" style="
                    background: white;
                    border-radius: 8px;
                    padding: 24px;
                    max-width: 420px;
                    width: 90%;
                    box-shadow: 0 4px 20px rgba(0, 0, 0, 0.15);
                ">
                    <h3 style="margin: 0 0 16px 0; font-size: 18px; color: #1f2329;">编辑数据模态</h3>
                    <p style="margin: 0 0 12px 0; color: #646a73; font-size: 13px; word-break: break-all;">
                        数据源：${tablePrefix}
                    </p>
                    <div style="margin-bottom: 20px;">
                        <label style="display: block; margin-bottom: 8px; color: #1f2329; font-size: 14px;">数据模态</label>
                        <select id="modalitySelect" style="
                            width: 100%;
                            padding: 8px 12px;
                            border: 1px solid #c9cdd4;
                            border-radius: 4px;
                            font-size: 14px;
                            color: #1f2329;
                            background: white;
                            box-sizing: border-box;
                        ">
                            <option value="relational">关系数据</option>
                            <option value="time_series">时序数据</option>
                            <option value="key_value">键值数据</option>
                            <option value="semi_structured">半结构化数据</option>
                            <option value="file_system">文件型数据</option>
                        </select>
                    </div>
                    <div class="dialog-actions" style="display: flex; gap: 12px; justify-content: flex-end;">
                        <button class="cancel-btn" style="
                            padding: 8px 16px;
                            border: 1px solid #c9cdd4;
                            border-radius: 4px;
                            background: white;
                            color: #1f2329;
                            cursor: pointer;
                            font-size: 14px;
                        ">取消</button>
                        <button class="confirm-btn" style="
                            padding: 8px 16px;
                            border: 1px solid #4c89ff;
                            border-radius: 4px;
                            background: #4c89ff;
                            color: white;
                            cursor: pointer;
                            font-size: 14px;
                        ">保存</button>
                    </div>
                </div>
            </div>
        `;
        document.body.appendChild(dialog);

        dialog.querySelector('#modalitySelect').value = dataSource.dataModality || '';

        const closeDialog = () => document.body.removeChild(dialog);
        dialog.querySelector('.cancel-btn').addEventListener('click', closeDialog);

        dialog.querySelector('.confirm-btn').addEventListener('click', async () => {
            const dataModality = dialog.querySelector('#modalitySelect').value;
            try {
                const result = await window.AppConfig.post('datasource', 'archiveUpdate', {
                    name: tablePrefix,
                    dataModality: dataModality
                });

                if (result.success || result.code === 200) {
                    dataSource.dataModality = dataModality;
                    closeDialog();
                    this.renderTable();
                    this.showMessage('数据模态已保存', 'success');
                    // 左侧数据资源树的模态标注与档案同源，同步刷新
                    if (window.loadDataSourceTree) {
                        window.loadDataSourceTree();
                    }
                } else {
                    this.showMessage(result.message || '保存失败，请重试', 'error');
                }
            } catch (error) {
                console.error('保存数据模态失败:', error);
                this.showMessage('保存失败，请稍后重试', 'error');
            }
        });
    }

    /** 数据源档案名：schemaPrefix[.dataPrefix]，与后端tablePrefix规则一致 */
    getTablePrefix(dataSource) {
        if (dataSource.dataPrefix) {
            return dataSource.schemaPrefix + '.' + dataSource.dataPrefix;
        }
        return dataSource.schemaPrefix;
    }

    getTypeText(type) {
        const typeMap = {
            0: 'unknown',
            1: 'iotdb12',
            2: 'influxdb',
            3: 'filesystem',
            4: 'relational',
            5: 'mongodb',
            6: 'redis'
        };
        return typeMap[type] || `类型${type}`;
    }

    /** 数据模态显示文案（与注册表单的数据模态选项一致） */
    getModalityText(modality) {
        const modalityMap = {
            relational: '关系数据',
            time_series: '时序数据',
            key_value: '键值数据',
            semi_structured: '半结构化数据',
            file_system: '文件型数据'
        };
        if (!modality) return '-';
        return modalityMap[modality] || modality;
    }

    viewDataSource(id) {
        const dataSource = this.dataSources.find(ds => ds.id === id);
        if (!dataSource) return;

        // 可以显示数据源详情弹窗，或者跳转到详情页面
        console.log('查看数据源详情:', dataSource);
        this.showMessage(`数据源: ${dataSource.ip}:${dataSource.port} (${this.getTypeText(dataSource.type)})`);
    }

    removeDataSource(id) {
        const dataSource = this.dataSources.find(ds => ds.id === id);
        if (!dataSource) return;

        // 显示确认对话框
        this.showDeleteConfirmDialog(dataSource);
    }

    showRegisterDialog() {
        // 显示注册对话框
        const registerEmbedded = document.getElementById('registerEmbedded');
        if (registerEmbedded) {
            registerEmbedded.show();
        } else {
            console.error('未找到registerEmbedded组件');
        }
    }

    showDeleteConfirmDialog(dataSource) {
        const dialogHtml = `
            <div style="
                position: fixed;
                top: 0;
                left: 0;
                width: 100%;
                height: 100%;
                background: rgba(0, 0, 0, 0.5);
                display: flex;
                align-items: center;
                justify-content: center;
                z-index: 2000;
            ">
                <div class="dialog-content" style="
                    background: white;
                    border-radius: 8px;
                    padding: 24px;
                    max-width: 400px;
                    width: 90%;
                    box-shadow: 0 4px 20px rgba(0, 0, 0, 0.15);
                ">
                    <h3 style="margin: 0 0 16px 0; font-size: 18px; color: #1f2329;">确认删除</h3>
                    <p style="margin: 0 0 24px 0; color: #646a73; line-height: 1.5;">
                        确定要删除数据源 "${dataSource.ip}:${dataSource.port}" 吗？<br><br>
                        <span style="color: #f5222d;">此操作不可恢复！</span>
                    </p>
                    <div class="dialog-actions" style="display: flex; gap: 12px; justify-content: flex-end;">
                        <button class="cancel-btn" style="
                            padding: 8px 16px;
                            border: 1px solid #c9cdd4;
                            border-radius: 4px;
                            background: white;
                            color: #1f2329;
                            cursor: pointer;
                            font-size: 14px;
                        ">取消</button>
                        <button class="confirm-btn" style="
                            padding: 8px 16px;
                            border: 1px solid #f5222d;
                            border-radius: 4px;
                            background: #f5222d;
                            color: white;
                            cursor: pointer;
                            font-size: 14px;
                        ">确认删除</button>
                    </div>
                </div>
            </div>
        `;
        
        // 创建对话框元素
        const dialog = document.createElement('div');
        dialog.innerHTML = dialogHtml;
        document.body.appendChild(dialog);
        
        // 绑定事件
        const cancelBtn = dialog.querySelector('.cancel-btn');
        const confirmBtn = dialog.querySelector('.confirm-btn');
        
        const closeDialog = () => {
            document.body.removeChild(dialog);
        };
        
        cancelBtn.addEventListener('click', closeDialog);
        
        confirmBtn.addEventListener('click', () => {
            closeDialog();
            this.callDeleteApi(dataSource);
        });
        
        // 移除点击遮罩关闭功能，避免误操作
        // dialog.addEventListener('click', (e) => {
        //     if (e.target === dialog) {
        //         closeDialog();
        //     }
        // });
    }

    async callDeleteApi(dataSource) {
        try {
            console.log('删除数据源:', dataSource);
            
            // 使用新的API配置 - 后端接口是POST，需要传JSON body
            const result = await window.AppConfig.post('datasource', 'remove', {
                id: dataSource.id,
                ip: dataSource.ip,
                port: dataSource.port,
                type: dataSource.type,
                schemaPrefix: dataSource.schemaPrefix,
                dataPrefix: dataSource.dataPrefix
            });
            
            if (result.success) {
                this.showMessage('数据源删除成功', 'success');
                
                // 重新加载左侧数据资源库
                console.log('🔄 数据源删除成功，准备调用 loadDataSourceTree');
                if (window.loadDataSourceTree) {
                    console.log('🔄 调用 window.loadDataSourceTree');
                    window.loadDataSourceTree();
                } else {
                    console.error('❌ window.loadDataSourceTree 不存在');
                }
                
                // 重新加载数据
                this.loadDataSources();
            } else {
                this.showMessage(result.message || '删除失败', 'error');
            }
        } catch (error) {
            console.error('删除数据源失败:', error);
            this.showMessage('删除失败，请稍后重试', 'error');
        }
    }

    showMessage(message, type = 'success') {
        // 使用系统一致的消息提示
        if (window.CommonUtils && window.CommonUtils.showToast) {
            window.CommonUtils.showToast(message, type);
        } else {
            console.warn('CommonUtils.showToast not available');
            // 降级到内联提示
            console.log(`${type}: ${message}`);
        }
    }

    show() {
        this.style.display = 'block';
        // 每次显示时刷新数据
        this.loadDataSources();
    }

    hide() {
        this.style.display = 'none';
    }
}

// 注册自定义元素
customElements.define('data-source-list', DataSourceList);
