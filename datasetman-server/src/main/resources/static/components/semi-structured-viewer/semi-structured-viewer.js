class SemiStructuredViewer extends HTMLElement {
    constructor() {
        super();
        this.attachShadow({ mode: 'open' });
        this.currentPath = '';
    }

    connectedCallback() {
        this.shadowRoot.innerHTML = `
            <link rel="stylesheet" href="/components/semi-structured-viewer/semi-structured-viewer.css">
            <div class="semi-structured-viewer">
                <div class="ss-toolbar">
                    <div class="breadcrumb" id="breadcrumb"></div>
                    <div class="toolbar-actions">
                        <button class="toolbar-btn green" type="button" id="copyBtn">复制</button>
                        <button class="toolbar-btn blue" type="button" id="refreshBtn">刷新</button>
                    </div>
                </div>
                <div class="ss-content">
                    <div class="ss-list" id="ssList"></div>
                </div>
            </div>

            <div class="modal-mask" id="modalMask" hidden>
                <div class="modal">
                    <div class="modal-header">
                        <span id="modalTitle">提示</span>
                        <button class="modal-close" id="modalClose">×</button>
                    </div>
                    <div class="modal-body" id="modalBody"></div>
                    <div class="modal-footer" id="modalFooter"></div>
                </div>
            </div>
        `;

        this.initEventListeners();
    }

    initEventListeners() {
        const refreshBtn = this.shadowRoot.querySelector('#refreshBtn');
        const copyBtn = this.shadowRoot.querySelector('#copyBtn');
        const modalClose = this.shadowRoot.querySelector('#modalClose');
        const modalMask = this.shadowRoot.querySelector('#modalMask');

        if (refreshBtn) {
            refreshBtn.addEventListener('click', () => this.loadDocuments());
        }

        if (copyBtn) {
            copyBtn.addEventListener('click', () => {
                if (this.currentDocument) {
                    const jsonStr = JSON.stringify(this.currentDocument, null, 2);
                    this.copyToClipboard(jsonStr);
                }
            });
        }

        if (modalClose) {
            modalClose.addEventListener('click', () => this.hideModal());
        }

        if (modalMask) {
            modalMask.addEventListener('click', (e) => {
                if (e.target === modalMask) {
                    this.hideModal();
                }
            });
        }
    }

    setPath(path) {
        this.currentPath = path;
        // 获取当前 path 下的所有子节点路径
        this.childPaths = this.getChildPathsFromTree(path);
        this.loadDocuments();
    }

    getChildPathsFromTree(path) {
        const paths = [];
        const leftSidebarTree = document.querySelector('.left-sidebar .tree');
        if (!leftSidebarTree) return paths;

        // 查找匹配当前 path 的节点（叶子节点）
        const allNodes = leftSidebarTree.querySelectorAll('.tree-node');
        let leafNode = null;
        for (const node of allNodes) {
            const fullPath = node.getAttribute('data-full-path');
            if (fullPath === path) {
                leafNode = node;
                break;
            }
        }

        if (!leafNode) {
            console.log('未找到叶子节点:', path);
            return paths;
        }

        // 获取叶子节点的父节点
        const parentNode = leafNode.closest('.tree-children')?.parentElement;
        if (!parentNode) {
            console.log('未找到父节点');
            return paths;
        }

        // 获取父节点的所有子节点
        const children = parentNode.querySelectorAll('.tree-node');
        children.forEach(child => {
            const childPath = child.getAttribute('data-full-path');
            if (childPath) {
                paths.push(childPath);
            }
        });

        console.log('获取父节点的所有子节点:', path, '子节点:', paths);
        return paths;
    }

    async loadDocuments() {
        console.log('加载半结构化数据:', this.currentPath, '子节点路径:', this.childPaths);
        
        // 调用API获取文档数据，使用所有子节点路径
        if (!this.childPaths || this.childPaths.length === 0) {
            const ssList = this.shadowRoot.querySelector('#ssList');
            if (ssList) {
                ssList.innerHTML = '<div style="padding: 20px; text-align: center; color: #999;">暂无子节点</div>';
            }
            this.renderBreadcrumb();
            return;
        }

        try {
            const result = await window.AppConfig.post('data', 'query', {
                paths: this.childPaths
            });

            if (result.success && result.data) {
                this.renderQueryResult(result.data);
            } else {
                console.error('查询失败:', result.message);
                const ssList = this.shadowRoot.querySelector('#ssList');
                if (ssList) {
                    ssList.innerHTML = '<div style="padding: 20px; text-align: center; color: #999;">查询失败: ' + (result.message || '未知错误') + '</div>';
                }
            }
        } catch (error) {
            console.error('查询文档数据失败:', error);
            const ssList = this.shadowRoot.querySelector('#ssList');
            if (ssList) {
                ssList.innerHTML = '<div style="padding: 20px; text-align: center; color: #999;">网络错误，无法查询数据</div>';
            }
        }

        this.renderBreadcrumb();
    }

    flattenToNested(flatObj) {
        const result = {};
        for (const key in flatObj) {
            if (key === 'key') continue; // Skip the key field
            
            // Remove the prefix 'semi_structured.myDatabase.users.'
            const fieldPath = key.replace(/^semi_structured\.[^.]+\.[^.]+\./, '');
            
            // Split by dots and build nested structure
            const parts = fieldPath.split('.');
            let current = result;
            
            for (let i = 0; i < parts.length; i++) {
                const part = parts[i];
                if (i === parts.length - 1) {
                    // Last part, set the value
                    current[part] = flatObj[key];
                } else {
                    // Not the last part, create or get nested object
                    if (!current[part]) {
                        current[part] = {};
                    }
                    current = current[part];
                }
            }
        }
        return result;
    }

    renderQueryResult(data) {
        const ssList = this.shadowRoot.querySelector('#ssList');
        if (!ssList) return;

        const { header, records } = data;
        if (!records || records.length === 0) {
            ssList.innerHTML = '<div style="padding: 20px; text-align: center; color: #999;">暂无文档数据</div>';
            return;
        }

        // 将查询结果转换为文档格式，并转换为嵌套结构，同时保留key
        const documents = records.map(record => {
            const key = record.key;
            const nestedDoc = this.flattenToNested(record);
            return { key, doc: nestedDoc };
        });

        this.renderDocuments(documents);
    }

    buildJsonTree(data, key = null, isRoot = true) {
        if (data === null) {
            return `<span class="json-null">null</span>`;
        }

        if (typeof data === 'boolean') {
            return `<span class="json-boolean">${data}</span>`;
        }

        if (typeof data === 'number') {
            return `<span class="json-number">${data}</span>`;
        }

        if (typeof data === 'string') {
            return `<span class="json-string">"${this.escapeHtml(data)}"</span>`;
        }

        if (Array.isArray(data)) {
            if (data.length === 0) {
                return `<span class="json-bracket">[]</span>`;
            }

            const nodeId = `node-${Math.random().toString(36).substr(2, 9)}`;
            const preview = this.getArrayPreview(data);

            let html = `
                <div class="json-item">
                    <span class="json-toggle expanded" data-target="${nodeId}"></span>
                    <span class="json-bracket">[</span>
                    <span class="json-preview" id="${nodeId}-preview">${preview}</span>
                    <span class="json-bracket">]</span>
                </div>
                <div class="json-children" id="${nodeId}">
            `;

            data.forEach((item, index) => {
                html += `
                    <div class="json-node">
                        ${this.buildJsonTree(item, index, false)}${index < data.length - 1 ? '<span class="json-comma">,</span>' : ''}
                    </div>
                `;
            });

            html += `</div>`;
            return html;
        }

        if (typeof data === 'object') {
            const keys = Object.keys(data);
            if (keys.length === 0) {
                return `<span class="json-bracket">{}</span>`;
            }

            const nodeId = `node-${Math.random().toString(36).substr(2, 9)}`;
            const preview = this.getObjectPreview(data);

            let html = `
                <div class="json-item">
                    <span class="json-toggle expanded" data-target="${nodeId}"></span>
                    <span class="json-bracket">{</span>
                    <span class="json-preview" id="${nodeId}-preview">${preview}</span>
                    <span class="json-bracket">}</span>
                </div>
                <div class="json-children" id="${nodeId}">
            `;

            keys.forEach((k, index) => {
                html += `
                    <div class="json-node">
                        <span class="json-key">"${this.escapeHtml(k)}"</span>
                        <span class="json-bracket">:</span>
                        ${this.buildJsonTree(data[k], k, false)}${index < keys.length - 1 ? '<span class="json-comma">,</span>' : ''}
                    </div>
                `;
            });

            html += `</div>`;
            return html;
        }

        return `<span class="json-string">"${this.escapeHtml(String(data))}"</span>`;
    }

    getArrayPreview(arr) {
        if (arr.length === 0) return '';
        const preview = arr.slice(0, 3).map(item => {
            if (typeof item === 'string') return `"${item.substring(0, 20)}${item.length > 20 ? '...' : ''}"`;
            if (typeof item === 'object') return '{...}';
            return String(item);
        }).join(', ');
        return arr.length > 3 ? `${preview}...` : preview;
    }

    getObjectPreview(obj) {
        const keys = Object.keys(obj);
        if (keys.length === 0) return '';
        const preview = keys.slice(0, 3).join(', ');
        return keys.length > 3 ? `${preview}...` : preview;
    }

    initToggleListeners() {
        const toggles = this.shadowRoot.querySelectorAll('.json-toggle');
        toggles.forEach(toggle => {
            toggle.addEventListener('click', (e) => {
                e.stopPropagation();
                const targetId = toggle.getAttribute('data-target');
                const children = this.shadowRoot.querySelector(`#${targetId}`);
                const preview = this.shadowRoot.querySelector(`#${targetId}-preview`);

                if (children && preview) {
                    if (toggle.classList.contains('expanded')) {
                        toggle.classList.remove('expanded');
                        toggle.classList.add('collapsed');
                        children.classList.add('collapsed');
                        preview.style.display = 'inline';
                    } else {
                        toggle.classList.remove('collapsed');
                        toggle.classList.add('expanded');
                        children.classList.remove('collapsed');
                        preview.style.display = 'none';
                    }
                }
            });
        });
    }

    renderDocuments(documents) {
        const ssList = this.shadowRoot.querySelector('#ssList');
        if (!ssList) return;

        // 只取第一个文档
        const { key, doc } = documents[0];
        if (!doc) {
            ssList.innerHTML = '<div style="padding: 20px; text-align: center; color: #999;">暂无文档数据</div>';
            return;
        }

        // 存储当前文档用于复制
        this.currentDocument = doc;

        const jsonTree = this.buildJsonTree(doc, null, true);

        ssList.innerHTML = `
            <div class="ss-item" data-id="${key}">
                <div class="ss-header">
                    <div class="ss-id">${key !== undefined ? `Document (${key})` : 'Document'}</div>
                </div>
                <div class="ss-content">
                    <div class="json-tree json-node-root">${jsonTree}</div>
                </div>
            </div>
        `;

        // Initialize toggle listeners
        this.initToggleListeners();
    }

    copyToClipboard(text) {
        navigator.clipboard.writeText(text).then(() => {
            if (window.CommonUtils && window.CommonUtils.showToast) {
                window.CommonUtils.showToast('复制成功', 'success');
            } else {
                alert('复制成功');
            }
        }).catch(err => {
            console.error('复制失败:', err);
            if (window.CommonUtils && window.CommonUtils.showToast) {
                window.CommonUtils.showToast('复制失败', 'error');
            } else {
                alert('复制失败');
            }
        });
    }

    escapeHtml(str) {
        const div = document.createElement('div');
        div.textContent = str;
        return div.innerHTML;
    }

    formatValue(value) {
        if (typeof value === 'string' && value.length > 100) {
            return value.substring(0, 100) + '...';
        }
        if (typeof value === 'object' && value !== null) {
            return JSON.stringify(value).substring(0, 100) + '...';
        }
        return String(value);
    }

    renderBreadcrumb() {
        const breadcrumb = this.shadowRoot.querySelector('#breadcrumb');
        if (!breadcrumb) return;

        const parts = this.currentPath.split('.');
        const breadcrumbHtml = parts.map((part, index) => {
            const isLast = index === parts.length - 1;
            if (isLast) {
                return `<span class="breadcrumb-item">${part}</span>`;
            }
            return `<span class="breadcrumb-item">${part}</span><span class="breadcrumb-separator">/</span>`;
        }).join('');

        breadcrumb.innerHTML = breadcrumbHtml;
    }

    showModal(title, content, buttons = []) {
        const modalMask = this.shadowRoot.querySelector('#modalMask');
        const modalTitle = this.shadowRoot.querySelector('#modalTitle');
        const modalBody = this.shadowRoot.querySelector('#modalBody');
        const modalFooter = this.shadowRoot.querySelector('#modalFooter');

        if (!modalMask || !modalTitle || !modalBody || !modalFooter) return;

        modalTitle.textContent = title;
        modalBody.innerHTML = content;

        modalFooter.innerHTML = buttons.map(btn => `
            <button class="modal-btn ${btn.class}" data-action="${btn.text}">${btn.text}</button>
        `).join('');

        modalFooter.querySelectorAll('.modal-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                const buttonText = btn.getAttribute('data-action');
                const button = buttons.find(b => b.text === buttonText);
                if (button && button.onClick) {
                    button.onClick();
                }
            });
        });

        modalMask.hidden = false;
    }

    hideModal() {
        const modalMask = this.shadowRoot.querySelector('#modalMask');
        if (modalMask) {
            modalMask.hidden = true;
        }
    }

    show(path) {
        this.style.display = 'block';
        if (path) {
            this.setPath(path);
        } else {
            this.loadDocuments();
        }
    }

    /**
     * SQL 快捷查询结果注入：直接渲染外部传入的结果集，不发起查询请求。
     * 每行作为一个文档条目展示。
     */
    showWithData(sql, data) {
        this.currentPath = sql;
        this.childPaths = [];
        this.style.display = 'block';
        this.renderQueryResult({
            header: Array.isArray(data.columns) ? data.columns : [],
            records: (Array.isArray(data.rows) ? data.rows : []).map((r) => {
                const obj = {};
                (data.columns || []).forEach((c, i) => { obj[c] = Array.isArray(r) ? r[i] : null; });
                return obj;
            })
        });
        this.renderBreadcrumb();
    }

    hide() {
        this.style.display = 'none';
    }
}

customElements.define('semi-structured-viewer', SemiStructuredViewer);
